use crate::{
    execution::{self, Target},
    source_control as sc,
};
use cloudcode_core::{Store, Uuid};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
};
type Result<T> = std::result::Result<T, String>;
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    pub oid: String,
    pub action: String,
    pub message: Option<String>,
}
pub fn validate(steps: &[Step], commits: &Value) -> Result<()> {
    let commits = commits.as_array().ok_or("Missing commit preview.")?;
    if steps.is_empty() || steps.len() > 50 || steps.len() != commits.len() {
        return Err("Include every previewed commit exactly once, at most 50 commits.".into());
    }
    if steps
        .iter()
        .map(|s| s.message.as_ref().map(String::len).unwrap_or(0))
        .sum::<usize>()
        > 32768
    {
        return Err("Reword messages exceed the 32 KiB plan budget.".into());
    }
    let mut seen = std::collections::HashSet::new();
    for (i, s) in steps.iter().enumerate() {
        if !["pick", "reword", "squash", "fixup"].contains(&s.action.as_str())
            || !seen.insert(&s.oid)
            || !commits.iter().any(|c| c["oid"] == s.oid)
        {
            return Err("Only validated pick, reorder, reword, squash and fixup are allowed. No drop or exec.".into());
        }
        if i == 0 && ["squash", "fixup"].contains(&s.action.as_str()) {
            return Err("The first commit must be pick or reword.".into());
        }
        if s.action == "reword"
            && !s
                .message
                .as_ref()
                .is_some_and(|m| !m.trim().is_empty() && m.len() <= 8000 && !m.contains('\0'))
        {
            return Err("Reword requires a message of 1–8000 bytes.".into());
        }
    }
    Ok(())
}
fn git(root: &Path, args: &[&str]) -> Result<String> {
    sc::read(root, args)
}
fn marker(root: &Path, name: &str) -> Result<PathBuf> {
    let value = git(root, &["rev-parse", "--git-path", name])?;
    let p = PathBuf::from(value.trim());
    Ok(if p.is_absolute() { p } else { root.join(p) })
}
fn published(root: &Path, commits: &Value) -> Result<()> {
    if git(
        root,
        &["for-each-ref", "--format=%(refname)", "refs/remotes"],
    )?
    .trim()
    .is_empty()
    {
        return Err(
            "Publication status cannot be established: no refreshed remote branches.".into(),
        );
    }
    for c in commits.as_array().ok_or("Missing commits.")? {
        let oid = c["oid"].as_str().ok_or("Invalid commit.")?;
        if !git(
            root,
            &[
                "for-each-ref",
                &format!("--contains={oid}"),
                "--format=%(refname)",
                "refs/remotes",
                "refs/tags",
            ],
        )?
        .trim()
        .is_empty()
        {
            return Err(
                "Rebase blocked: affected commits are reachable from a known remote branch or tag."
                    .into(),
            );
        }
    }
    Ok(())
}
fn stamp(root: &Path) -> Result<String> {
    let mut h = Sha256::new();
    h.update(sc::fingerprint(
        &root
            .canonicalize()
            .map_err(|_| "Repository root unavailable.")?,
        &None,
    )?);
    h.update(git(
        root,
        &[
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/remotes",
            "refs/tags",
        ],
    )?);
    for name in [
        "rebase-merge/done",
        "rebase-merge/git-rebase-todo",
        "rebase-merge/orig-head",
        "rebase-merge/head-name",
    ] {
        let p = marker(root, name)?;
        if p.exists() {
            h.update(fs::read(p).map_err(|_| "Rebase metadata unavailable.")?);
        }
    }
    Ok(format!("{:x}", h.finalize()))
}
pub fn inspect(root: &Path, base: &str) -> Result<Value> {
    let version = git(root, &["--version"])?;
    let numbers: Vec<u32> = version
        .split_whitespace()
        .nth(2)
        .unwrap_or("")
        .split('.')
        .take(2)
        .map(|n| n.parse().unwrap_or(0))
        .collect();
    if numbers.as_slice() < [2, 38].as_slice() {
        return Err("Structured rebase requires Git 2.38 or newer.".into());
    }
    if !sc::branch_ok(base) {
        return Err("Choose a valid base branch.".into());
    }
    if marker(root, "rebase-merge")?.exists()
        || marker(root, "rebase-apply")?.exists()
        || marker(root, "MERGE_HEAD")?.exists()
    {
        return Err("Finish or explicitly abort the active Git operation first.".into());
    }
    if !git(root, &["status", "--porcelain=v1", "--untracked-files=all"])?.is_empty() {
        return Err("Commit or explicitly stash changes before rebase.".into());
    }
    let branch = git(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
    if !sc::branch_ok(branch.trim()) {
        return Err("Checkout a local branch before rebase.".into());
    }
    let base = git(
        root,
        &["rev-parse", "--verify", &format!("{base}^{{commit}}")],
    )?
    .trim()
    .to_owned();
    let onto = base;
    let base = git(root, &["merge-base", &onto, "HEAD"])?.trim().to_owned();
    let range = format!("{base}..HEAD");
    if !git(root, &["rev-list", "--min-parents=2", &range])?
        .trim()
        .is_empty()
    {
        return Err("Merge commits are excluded from structured interactive rebase.".into());
    }
    let log = git(root, &["log", "--reverse", "--format=%H%x00%s", &range])?;
    let commits: Vec<Value> = log
        .lines()
        .filter_map(|line| line.split_once('\0'))
        .map(|(oid, title)| json!({"oid":oid,"title":title.chars().take(300).collect::<String>()}))
        .collect();
    if commits.is_empty() || commits.len() > 50 {
        return Err("Choose a base covering 1–50 unpublished, non-merge commits.".into());
    }
    let commits = json!(commits);
    published(root, &commits)?;
    Ok(
        json!({"root":root,"base":base,"onto":onto,"branch":branch.trim(),"head":git(root,&["rev-parse","HEAD"])?.trim(),"commits":commits,"snapshot":stamp(root)?}),
    )
}
fn op_dir(root: &Path, id: Uuid) -> Result<PathBuf> {
    let common = sc::common(root)?;
    let parent = common.join("cloudcode-rebases");
    fs::create_dir_all(&parent).map_err(|_| "Cannot create rebase recovery directory.")?;
    let parent = parent
        .canonicalize()
        .map_err(|_| "Recovery directory unavailable.")?;
    if !parent.starts_with(&common) {
        return Err("Recovery directory escapes Git metadata.".into());
    }
    Ok(parent.join(id.to_string()))
}
fn load(root: &Path, id: Uuid) -> Result<Value> {
    let file = op_dir(root, id)?.join("plan.json");
    if fs::metadata(&file)
        .map_err(|_| "Rebase recovery plan missing.")?
        .len()
        > 128 * 1024
    {
        return Err("Recovery plan exceeds its limit.".into());
    }
    serde_json::from_slice(&fs::read(file).map_err(|_| "Cannot read rebase plan.")?)
        .map_err(|_| "Invalid rebase plan.".into())
}
fn verify_active(root: &Path, plan: &Value, sequence: bool) -> Result<()> {
    if git(
        root,
        &[
            "show-ref",
            "--verify",
            "--hash",
            plan["recoveryRef"]
                .as_str()
                .ok_or("Missing recovery reference.")?,
        ],
    )?
    .trim()
        != plan["head"].as_str().unwrap_or("")
    {
        return Err("Recovery reference changed; inspect manually.".into());
    }
    let head = fs::read_to_string(marker(root, "rebase-merge/orig-head")?)
        .map_err(|_| "This rebase is not active; no commands were replayed.")?;
    let branch = fs::read_to_string(marker(root, "rebase-merge/head-name")?)
        .map_err(|_| "Rebase branch metadata missing.")?;
    if head.trim() != plan["head"].as_str().unwrap_or("")
        || branch.trim() != format!("refs/heads/{}", plan["branch"].as_str().unwrap_or(""))
    {
        return Err("Another rebase owns this repository.".into());
    }
    if !sequence {
        return Ok(());
    }
    for name in ["rebase-merge/done", "rebase-merge/git-rebase-todo"] {
        let text = fs::read_to_string(marker(root, name)?)
            .map_err(|_| "Cannot inspect pending sequence.")?;
        for line in text
            .lines()
            .filter(|s| !s.trim().is_empty() && !s.trim_start().starts_with('#'))
        {
            let fields: Vec<_> = line.split_whitespace().collect();
            if fields.len() < 2
                || !["pick", "reword", "squash", "fixup"].contains(&fields[0])
                || fields[1].len() < 7
                || !plan["commits"].as_array().unwrap().iter().any(|c| {
                    c["oid"]
                        .as_str()
                        .is_some_and(|oid| oid.starts_with(fields[1]))
                })
            {
                return Err("Pending sequence contains an unauthorized command or commit. Inspect or abort; no exec/drop is allowed.".into());
            }
        }
    }
    Ok(())
}
fn run(root: &Path, id: Uuid, args: &[&str], cancel: Arc<AtomicBool>) -> Result<Value> {
    let directory = op_dir(root, id)?;
    let exe = if cfg!(test) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/debug/cloudcode-rust-preview.exe")
    } else {
        std::env::current_exe().map_err(|_| "Rebase helper unavailable.")?
    };
    let quote = |p: &Path| {
        let text = p.to_string_lossy();
        let text = text
            .strip_prefix(r"\\?\")
            .unwrap_or(&text)
            .replace('\\', "/");
        format!("'{}'", text.replace('\'', "'\"'\"'"))
    };
    let mut command = sc::command(
        root,
        &[
            "-c",
            "rebase.updateRefs=false",
            "-c",
            "rebase.autoSquash=false",
            "-c",
            "rebase.autoStash=false",
        ],
    );
    command.args(args);
    command
        .env(
            "GIT_SEQUENCE_EDITOR",
            format!(
                "{} --cloudcode-rebase-editor {} sequence",
                quote(&exe),
                quote(&directory)
            ),
        )
        .env(
            "GIT_EDITOR",
            format!(
                "{} --cloudcode-rebase-editor {} message",
                quote(&exe),
                quote(&directory)
            ),
        )
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "commit.gpgSign")
        .env("GIT_CONFIG_VALUE_0", "false");
    let result = crate::git_io::run(command, None, cancel, 120)?;
    let active = marker(root, "rebase-merge")?.exists();
    let conflicts = git(root, &["diff", "--name-only", "--diff-filter=U"])?;
    Ok(
        json!({"status":if result.code==0{"completed"}else if active&&!conflicts.trim().is_empty(){"conflicts"}else if active{"interrupted"}else{"failed"},"output":if result.code==0{"Structured rebase completed. Recovery reference retained."}else{"Rebase stopped. Inspect conflicts and recovery state before continuing or aborting."},"conflictingPaths":conflicts.lines().collect::<Vec<_>>(),"recoveryRef":load(root,id)?["recoveryRef"]}),
    )
}
pub fn local(
    root: &Path,
    action: &str,
    id: Uuid,
    data: &Value,
    cancel: Arc<AtomicBool>,
) -> Result<Value> {
    let lock = sc::lock_for(&sc::common(root)?)?;
    let _guard = lock.lock().map_err(|_| "Repository is busy.")?;
    match action {
        "preview" => inspect(root, data["base"].as_str().ok_or("Choose a base branch.")?),
        "apply" => {
            let preview = &data["preview"];
            let current = inspect(
                root,
                preview["onto"]
                    .as_str()
                    .or(preview["base"].as_str())
                    .ok_or("Missing approved base.")?,
            )?;
            if current != *preview {
                return Err("Repository or remote references changed after preview. Refresh and approve again.".into());
            }
            let steps: Vec<Step> = serde_json::from_value(data["steps"].clone())
                .map_err(|_| "Invalid rebase plan.")?;
            validate(&steps, &preview["commits"])?;
            let directory = op_dir(root, id)?;
            fs::create_dir(&directory)
                .map_err(|_| "Rebase operation already exists; no state was overwritten.")?;
            let recovery = format!("refs/cloudcode/recovery/{id}");
            git(
                root,
                &[
                    "update-ref",
                    &recovery,
                    preview["head"].as_str().unwrap(),
                    &"0".repeat(preview["head"].as_str().unwrap().len()),
                ],
            )?;
            let mut plan = preview.clone();
            plan["steps"] = json!(steps);
            plan["recoveryRef"] = json!(recovery);
            sc::atomic(&directory.join("plan.json"), &plan)?;
            run(
                root,
                id,
                &[
                    "rebase",
                    "--interactive",
                    "--no-autostash",
                    "--no-gpg-sign",
                    "--reapply-cherry-picks",
                    "--empty=keep",
                    "--keep-empty",
                    "--onto",
                    preview["onto"]
                        .as_str()
                        .or(preview["base"].as_str())
                        .unwrap(),
                    preview["base"].as_str().unwrap(),
                ],
                cancel,
            )
        }
        "continue_preview" | "abort_preview" => {
            let plan = load(root, id)?;
            verify_active(root, &plan, action != "abort" && action != "abort_preview")?;
            if action != "abort_preview" {
                published(root, &plan["commits"])?;
            }
            Ok(json!({"snapshot":stamp(root)?,"plan":plan}))
        }
        "continue" | "abort" => {
            let plan = load(root, id)?;
            verify_active(root, &plan, action != "abort" && action != "abort_preview")?;
            if action != "abort" {
                published(root, &plan["commits"])?;
            }
            if data["snapshot"] != stamp(root)? {
                return Err(
                    "Resolution or references changed after preview. Approve again.".into(),
                );
            }
            let mut result = run(
                root,
                id,
                &[
                    "rebase",
                    if action == "continue" {
                        "--continue"
                    } else {
                        "--abort"
                    },
                ],
                cancel,
            )?;
            if action == "abort" {
                result["status"] = json!("aborted");
            }
            Ok(result)
        }
        _ => Err("Unsupported rebase operation.".into()),
    }
}
pub fn rpc(
    store: &Store,
    workspace: Uuid,
    target: &Target,
    action: &str,
    id: Uuid,
    data: &Value,
    cancel: Arc<AtomicBool>,
) -> Result<Value> {
    crate::legacy::guard(store, workspace, target)?;
    match target {
        Target::Local => local(
            &execution::local_root(store, workspace)?,
            action,
            id,
            data,
            cancel,
        ),
        Target::Ssh { root, .. } => crate::remote_source::call(
            target,
            &json!({"domain":"rebase","root":root,"action":action,"id":id,"data":data}),
            cancel,
        ),
    }
}
pub fn helper() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    let index = args
        .iter()
        .position(|a| a == "--cloudcode-rebase-editor")
        .ok_or("Missing helper mode.")?;
    let directory = PathBuf::from(args.get(index + 1).ok_or("Missing recovery directory.")?);
    let mode = args.get(index + 2).ok_or("Missing editor mode.")?;
    let destination = PathBuf::from(args.get(index + 3).ok_or("Missing Git editor file.")?);
    let plan: Value = serde_json::from_slice(
        &fs::read(directory.join("plan.json")).map_err(|_| "Missing editor plan.")?,
    )
    .map_err(|_| "Invalid editor plan.")?;
    let root = PathBuf::from(plan["root"].as_str().ok_or("Missing root.")?);
    let expected = if mode == "sequence" {
        marker(&root, "rebase-merge/git-rebase-todo")?
    } else {
        marker(&root, "COMMIT_EDITMSG")?
    };
    if destination.canonicalize().ok() != expected.canonicalize().ok() || !destination.exists() {
        return Err("Unexpected Git editor destination.".into());
    }
    if mode == "sequence" {
        let steps: Vec<Step> =
            serde_json::from_value(plan["steps"].clone()).map_err(|_| "Invalid editor steps.")?;
        validate(&steps, &plan["commits"])?;
        let todo = steps
            .iter()
            .map(|s| format!("{} {}\n", s.action, s.oid))
            .collect::<String>();
        fs::write(destination, todo).map_err(|_| "Cannot write sequence.".into())
    } else if mode == "message" {
        let done = fs::read_to_string(marker(&root, "rebase-merge/done")?)
            .map_err(|_| "Cannot read rebase progress.")?;
        let last = done
            .lines()
            .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
            .last()
            .unwrap_or("");
        let fields: Vec<_> = last.split_whitespace().collect();
        if fields.first() == Some(&"reword") {
            let oid = fields.get(1).ok_or("Missing reword commit.")?;
            let step = plan["steps"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| {
                    s["oid"]
                        .as_str()
                        .is_some_and(|value| value.starts_with(*oid))
                })
                .ok_or("Unknown reword commit.")?;
            fs::write(
                destination,
                step["message"].as_str().ok_or("Missing reword message.")?,
            )
            .map_err(|_| "Cannot write commit message.")?;
        }
        Ok(())
    } else {
        Err("Unknown Git editor mode.".into())
    }
}

#[cfg(test)]
#[path = "rebase_tests.rs"]
mod tests;
