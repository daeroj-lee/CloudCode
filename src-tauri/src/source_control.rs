use crate::{
    execution::Target,
    forge::{Connection, Forge},
};
use cloudcode_core::{Store, Uuid};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};
const NOTICE: &str =
    "[OUTPUT TRUNCATED: DO NOT ASSUME MISSING CODE WAS DELETED. USE PAGINATION TO VIEW REST.]";
type Result<T> = std::result::Result<T, String>;
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub action: String,
    pub base: Option<String>,
    pub expected_snapshot: Option<String>,
    pub file: Option<String>,
    pub branch: Option<String>,
    pub message: Option<String>,
    pub name: Option<String>,
    pub email: Option<String>,
    pub task_id: Option<Uuid>,
    pub line_start: Option<usize>,
    pub line_end: Option<usize>,
    pub snapshot: Option<String>,
    #[serde(default)]
    pub staged: bool,
}
pub fn mutation(action: &str) -> bool {
    ![
        "status",
        "diff",
        "log",
        "branches",
        "worktrees",
        "stash_list",
        "review",
    ]
    .contains(&action)
}
fn path_ok(file: &str) -> bool {
    !file.is_empty()
        && file.len() <= 1024
        && !file.starts_with(['-', '/'])
        && !file.contains(['\\', ':', '\0'])
        && !file.chars().any(char::is_control)
        && file.split('/').all(|part| {
            !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".git")
        })
        && !file.starts_with(".cloudcode/worktrees")
}
pub(crate) fn branch_ok(branch: &str) -> bool {
    regex::Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$")
        .unwrap()
        .is_match(branch)
        && !branch.contains("..")
        && !branch.contains("//")
        && !branch.ends_with(['.', '/'])
        && !branch.ends_with(".lock")
        && branch != "HEAD"
}
impl Request {
    pub fn validate(&self) -> Result<()> {
        if self
            .expected_snapshot
            .as_ref()
            .is_some_and(|value| value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err("Invalid review snapshot identifier.".into());
        }
        if ![
            "status",
            "diff",
            "staged_diff",
            "log",
            "branches",
            "stage",
            "unstage",
            "commit",
            "identity",
            "branch",
            "checkout",
            "fetch",
            "publication_refresh",
            "review",
            "pull",
            "push",
            "stash_list",
            "stash_save",
            "stash_apply",
            "abort",
            "worktree",
            "worktrees",
            "worktree_resume",
            "worktree_cleanup",
        ]
        .contains(&self.action.as_str())
        {
            return Err("Unsupported Git operation.".into());
        }
        if ["diff", "stage", "unstage"].contains(&self.action.as_str())
            && !self.file.as_deref().is_some_and(path_ok)
        {
            return Err("Choose one repository-relative file; metadata, escaping paths and directories are not accepted.".into());
        }
        if ["branch", "checkout"].contains(&self.action.as_str())
            && !self.branch.as_deref().is_some_and(branch_ok)
        {
            return Err("Choose a valid branch name.".into());
        }
        if let Some(base) = &self.base {
            if !branch_ok(base) {
                return Err("Choose a valid base branch or commit.".into());
            }
        }
        if self.action == "worktree" && self.branch.as_deref().is_some_and(|b| !branch_ok(b)) {
            return Err("Invalid task branch.".into());
        }
        if self.action == "commit"
            && !self
                .message
                .as_ref()
                .is_some_and(|v| !v.trim().is_empty() && v.len() <= 8000 && !v.contains('\0'))
        {
            return Err("Enter a commit message of at most 8 KiB.".into());
        }
        if self.action == "identity" {
            for (field, value) in [("name", &self.name), ("email", &self.email)] {
                if !value.as_ref().is_some_and(|v| {
                    !v.trim().is_empty() && v.len() < 256 && !v.chars().any(char::is_control)
                }) {
                    return Err(format!("Enter a repository-specific Git {field}."));
                }
            }
            if !self.email.as_ref().unwrap().contains('@') {
                return Err("Enter a valid Git email address.".into());
            }
        }
        if ["worktree_resume", "worktree_cleanup"].contains(&self.action.as_str())
            && self.task_id.is_none()
        {
            return Err("Choose a saved worktree task.".into());
        }
        if self.action == "stash_apply"
            && !self
                .branch
                .as_ref()
                .is_some_and(|v| v.len() == 40 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err("Choose a stash object from the saved list.".into());
        }
        for field in [
            &self.file,
            &self.branch,
            &self.message,
            &self.name,
            &self.email,
        ] {
            if field
                .as_ref()
                .is_some_and(|v| v.len() > 8192 || v.contains('\0'))
            {
                return Err("Repository request field exceeds its limit.".into());
            }
        }
        let start = self.line_start.unwrap_or(1);
        let end = self.line_end.unwrap_or(start.saturating_add(199));
        if start == 0 || end < start || end - start >= 250 {
            return Err("Diff pages must contain 1–250 rendered patch lines.".into());
        }
        Ok(())
    }
}
fn git_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        text.strip_prefix(r"\\?\UNC\")
            .map(|s| format!("//{s}"))
            .unwrap_or_else(|| text.strip_prefix(r"\\?\").unwrap_or(&text).into())
            .replace('\\', "/")
    } else {
        text.into_owned()
    }
}
pub(crate) fn command(root: &Path, args: &[&str]) -> std::process::Command {
    let mut c = crate::repository::base_command(root, &[]);
    c.args(["--literal-pathspecs", "-c", "core.hooksPath=/dev/null"])
        .args(args);
    c
}
fn output(root: &Path, args: &[&str], cancel: Arc<AtomicBool>) -> Result<crate::git_io::Output> {
    crate::git_io::run(command(root, args), None, cancel, 120)
}
fn text(root: &Path, args: &[&str], cancel: Arc<AtomicBool>) -> Result<String> {
    let result = output(root, args, cancel)?;
    if result.code != 0 {
        return Err(git_error(root, &result.stderr));
    }
    String::from_utf8(result.stdout).map_err(|_| {
        "Git returned non-UTF-8 paths or output; inspect this repository in Git.".into()
    })
}
fn git_error(root: &Path, stderr: &[u8]) -> String {
    let lower = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if lower.contains("authentication")
        || lower.contains("permission denied")
        || lower.contains("could not read username")
    {
        return "Authentication failed for the bound connection. No other profile was used.".into();
    }
    if lower.contains("non-fast-forward")
        || lower.contains("not possible to fast-forward")
        || lower.contains("fetch first")
    {
        return "Branches have diverged. Pull uses fast-forward only; no stash, merge or force-push was performed.".into();
    }
    let conflicts = output(
        root,
        &["diff", "--name-only", "--diff-filter=U"],
        Arc::new(AtomicBool::new(false)),
    )
    .ok()
    .filter(|o| o.code == 0)
    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
    .unwrap_or_default();
    if !conflicts.is_empty() {
        return format!(
            "Git confirmed conflicts in: {}. Resolve them or explicitly approve Abort.",
            conflicts.chars().take(1000).collect::<String>()
        );
    }
    if lower.contains("index.lock") || lower.contains("another git process") {
        return "Another Git operation holds the repository lock. Wait for it to finish; no lock file was deleted.".into();
    }
    "Git operation failed. Check branch availability, permissions and repository state. Existing changes and recovery references were preserved.".into()
}
pub(crate) fn read(root: &Path, args: &[&str]) -> Result<String> {
    text(root, args, Arc::new(AtomicBool::new(false)))
}
pub(crate) fn common(root: &Path) -> Result<PathBuf> {
    let name = read(root, &["rev-parse", "--git-common-dir"])?;
    let path = PathBuf::from(name.trim());
    if path.is_absolute() {
        path
    } else {
        root.join(path)
    }
    .canonicalize()
    .map_err(|_| "Git common directory is unavailable.".into())
}
pub(crate) fn lock_for(common: &Path) -> Result<Arc<Mutex<()>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|_| "Repository lock unavailable.")?;
    Ok(locks
        .entry(common.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone())
}
fn head(root: &Path) -> String {
    read(root, &["rev-parse", "--verify", "HEAD"])
        .unwrap_or_else(|_| "unborn".into())
        .trim()
        .into()
}
fn branch(root: &Path) -> String {
    read(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .unwrap_or_default()
        .trim()
        .into()
}
fn files(root: &Path) -> Result<Vec<Value>> {
    let bytes = output(
        root,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        Arc::new(AtomicBool::new(false)),
    )?;
    if bytes.code != 0 {
        return Err("Choose a Git repository root.".into());
    }
    let value =
        String::from_utf8(bytes.stdout).map_err(|_| "Git paths must be UTF-8.".to_string())?;
    let mut entries = value.split('\0').filter(|s| !s.is_empty());
    let mut result = vec![];
    while let Some(entry) = entries.next() {
        if entry.len() < 4 {
            return Err("Git returned invalid status data.".into());
        }
        let status = &entry[..2];
        let path = &entry[3..];
        let original = if status.contains(['R', 'C']) {
            entries.next().map(str::to_owned)
        } else {
            None
        };
        result.push(
            json!({"path":path,"index":&status[..1],"worktree":&status[1..],"original":original}),
        );
        if result.len() > 10000 {
            return Err(
                "More than 10,000 changed files. Narrow the workspace before mutation.".into(),
            );
        }
    }
    Ok(result)
}
pub(crate) fn fingerprint(root: &Path, binding: &Option<Value>) -> Result<String> {
    let mut hash = Sha256::new();
    hash.update(head(root));
    hash.update(serde_json::to_vec(binding).map_err(|_| "Invalid profile binding.")?);
    for key in ["user.name", "user.email"] {
        hash.update(read(root, &["config", "--get", key]).unwrap_or_default());
    }
    if let Ok(path) = common(root) {
        if let Ok(bytes) = fs::read(path.join("config")) {
            hash.update(bytes);
        }
    }
    let status = files(root)?;
    hash.update(serde_json::to_vec(&status).map_err(|_| "Invalid Git status.")?);
    let index = read(root, &["rev-parse", "--git-path", "index"])?;
    let index = PathBuf::from(index.trim());
    let index = if index.is_absolute() {
        index
    } else {
        root.join(index)
    };
    if let Ok(bytes) = fs::read(index) {
        hash.update(bytes);
    }
    let mut total = 0u64;
    for entry in status {
        let path = root.join(entry["path"].as_str().unwrap());
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.file_type().is_symlink() {
                hash.update(
                    fs::read_link(path)
                        .map_err(|_| "Cannot inspect changed link.")?
                        .to_string_lossy()
                        .as_bytes(),
                );
            } else if meta.is_file() {
                let canonical = path
                    .canonicalize()
                    .map_err(|_| "Changed file is unavailable.")?;
                if !canonical.starts_with(root) {
                    return Err("Changed file escapes the repository.".into());
                }
                total += meta.len();
                if total > 1024 * 1024 * 1024 {
                    return Err("Approval snapshot exceeds 1 GiB of changed files. Reduce the pending change set.".into());
                }
                let mut file = fs::File::open(path).map_err(|_| "Cannot inspect changed file.")?;
                let mut buffer = [0; 65536];
                loop {
                    let n = file
                        .read(&mut buffer)
                        .map_err(|_| "Cannot inspect changed file.")?;
                    if n == 0 {
                        break;
                    }
                    hash.update(&buffer[..n]);
                }
            }
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub fn binding(store: &Store, workspace: Uuid) -> Result<Option<Value>> {
    let remote = crate::legacy::bindings(store)?;
    if let Some(value) = remote.get(workspace.to_string()) {
        return Ok(Some(value.clone()));
    }
    let file = store
        .root()
        .join("repository-bindings")
        .join(format!("{workspace}.json"));
    if !file.exists() {
        return Ok(None);
    }
    if fs::metadata(&file)
        .map_err(|_| "Cannot inspect repository binding.")?
        .len()
        > 32768
    {
        return Err("Repository binding is oversized.".into());
    }
    Ok(Some(
        serde_json::from_slice(&fs::read(file).map_err(|_| "Cannot read repository binding.")?)
            .map_err(|_| {
                "Invalid repository binding; choose the original connection.".to_owned()
            })?,
    ))
}
pub(crate) fn profile(forge: &Forge, binding: &Option<Value>) -> Result<Option<Connection>> {
    if let Some(value) = binding {
        let id = Uuid::parse_str(
            value["connectionId"]
                .as_str()
                .ok_or("Repository has no named connection. Reopen it through GitHub/GitLab.")?,
        )
        .map_err(|_| "Invalid connection binding.")?;
        let connection = forge.connection(id)?;
        let forge_host = if value["remoteClone"] == true {
            value.get("forgeHost")
        } else {
            value.get("host")
        };
        if value["provider"] != connection.provider
            || (forge_host.is_none() && value["remoteClone"] != true)
            || forge_host.is_some_and(|host| host != &json!(connection.host))
        {
            return Err("Repository binding does not match its saved connection.".into());
        }
        Ok(Some(connection))
    } else {
        Ok(None)
    }
}
fn dirty(root: &Path) -> Result<bool> {
    Ok(!files(root)?.is_empty())
}
fn valid_file(root: &Path, file: &str) -> Result<()> {
    if !path_ok(file) {
        return Err("Invalid file path.".into());
    }
    let path = root.join(file);
    if path.exists() {
        let metadata = fs::symlink_metadata(&path).map_err(|_| "File unavailable.")?;
        if metadata.is_dir() {
            return Err("Choose one file, not a directory.".into());
        }
        if !metadata.file_type().is_symlink()
            && !path
                .canonicalize()
                .map_err(|_| "File unavailable.")?
                .starts_with(root)
        {
            return Err("File escapes repository.".into());
        }
    }
    Ok(())
}
pub(crate) fn atomic(file: &Path, value: &Value) -> Result<()> {
    fs::create_dir_all(file.parent().ok_or("Invalid record path.")?)
        .map_err(|_| "Cannot create record directory.")?;
    let temp = file.with_extension(format!("{}.tmp", Uuid::new_v4()));
    fs::write(
        &temp,
        serde_json::to_vec(value).map_err(|_| "Invalid record.")?,
    )
    .map_err(|_| "Cannot save repository record.")?;
    fs::rename(&temp, file)
        .map_err(|_| "Cannot commit repository record; files were preserved.".into())
}
#[derive(Clone)]
pub struct Prepared {
    pub workspace: Uuid,
    pub root: PathBuf,
    pub common: PathBuf,
    pub request: Request,
    pub fingerprint: String,
    pub binding: Option<Value>,
    pub connection: Option<Connection>,
    pub summary: String,
}
pub fn prepare(
    store: &Store,
    forge: &Forge,
    workspace: Uuid,
    mut request: Request,
) -> Result<Prepared> {
    request.validate()?;
    let root = crate::execution::local_root(store, workspace)?;
    crate::legacy::guard(store, workspace, &Target::Local)?;
    let common = common(&root)?;
    let lock = lock_for(&common)?;
    let _guard = lock.lock().map_err(|_| "Repository is busy.")?;
    let binding = binding(store, workspace)?;
    let connection = profile(forge, &binding)?;
    if request.action == "worktree" {
        if request.task_id.is_none() {
            request.task_id = Some(Uuid::new_v4());
        }
        if task_file(store, request.task_id.unwrap()).exists() {
            return Err("Duplicate worktree task ID; existing record preserved.".into());
        }
    }
    let fingerprint = if mutation(&request.action) {
        operation_fingerprint(store, &root, &binding, &request)?
    } else {
        String::new()
    };
    let account = connection
        .as_ref()
        .map(|c| {
            format!(
                "{} · {} · {}",
                c.name,
                c.host,
                c.account.as_deref().unwrap_or("Sign-in required")
            )
        })
        .unwrap_or("Unbound local repository; network operations are disabled".into());
    let summary = format!(
        "{} on {}\nConnection: {}\nBranch: {}\nHEAD: {}\nFile: {}\nCommit/message: {}\n{}",
        request.action,
        root.display(),
        account,
        branch(&root),
        head(&root),
        request.file.as_deref().unwrap_or("—"),
        request.message.as_deref().unwrap_or("—"),
        if request.action == "worktree_cleanup" {
            "Remove only the managed clean worktree folder. The branch is retained."
        } else if request.action == "abort" {
            "Discard pending merge/rebase resolution work. Existing stashes remain."
        } else if request.action == "commit" {
            "Create an unsigned commit of staged changes. Repository hooks are disabled."
        } else {
            "Changed repository or account state requires a new approval."
        }
    );
    let details = if request.action == "identity" {
        format!(
            "\nNew repository-only identity: {} <{}>",
            request.name.as_deref().unwrap_or(""),
            request.email.as_deref().unwrap_or("")
        )
    } else if request.action == "commit" {
        format!(
            "\nAuthor: {} <{}>",
            read(&root, &["config", "--get", "user.name"])
                .unwrap_or_default()
                .trim(),
            read(&root, &["config", "--get", "user.email"])
                .unwrap_or_default()
                .trim()
        )
    } else if request.action == "worktree" {
        format!(
            "\nNew branch: {}\nManaged path: {}",
            request.branch.clone().unwrap_or_else(|| format!(
                "cloudcode/task-{}",
                &request.task_id.unwrap().to_string()[..8]
            )),
            root.join(".cloudcode/worktrees")
                .join(request.task_id.unwrap().to_string())
                .display()
        )
    } else if ["worktree_resume", "worktree_cleanup"].contains(&request.action.as_str()) {
        let task: Value = serde_json::from_slice(
            &fs::read(task_file(store, request.task_id.unwrap()))
                .map_err(|_| "Worktree record unavailable.")?,
        )
        .map_err(|_| "Invalid worktree record.")?;
        format!(
            "\nManaged task: {}\nWorktree: {}\nBranch: {}",
            task["id"], task["path"], task["branch"]
        )
    } else if request.action == "stash_save" {
        "\nSave tracked and untracked changes in a new stash; existing stashes remain.".into()
    } else {
        format!(
            "\nRequested branch/stash: {}",
            request.branch.as_deref().unwrap_or("current branch")
        )
    };
    let summary = format!(
        "{summary}{details}\nRequested task branch: {}\nResolved base commit: {}",
        request.branch.as_deref().unwrap_or("default task branch"),
        resolve_base(&root, &request)?
    );
    Ok(Prepared {
        workspace,
        root,
        common,
        request,
        fingerprint,
        binding,
        connection,
        summary,
    })
}
fn operation_fingerprint(
    store: &Store,
    root: &Path,
    binding: &Option<Value>,
    request: &Request,
) -> Result<String> {
    let mut digest = Sha256::new();
    digest.update(fingerprint(root, binding)?);
    if let Some(base) = &request.base {
        digest.update(read(
            root,
            &["rev-parse", "--verify", &format!("{base}^{{commit}}")],
        )?);
    }
    if ["worktree_resume", "worktree_cleanup"].contains(&request.action.as_str()) {
        let id = request.task_id.ok_or("Choose a task.")?;
        let data = fs::read(task_file(store, id)).map_err(|_| "Worktree task unavailable.")?;
        if data.len() > 32768 {
            return Err("Worktree record exceeds its limit.".into());
        }
        let record: Value =
            serde_json::from_slice(&data).map_err(|_| "Invalid worktree record.")?;
        digest.update(&data);
        let original = PathBuf::from(
            record["repositoryRoot"]
                .as_str()
                .ok_or("Missing repository root.")?,
        )
        .canonicalize()
        .map_err(|_| "Repository missing.")?;
        if common(&original)? != common(root)? {
            return Err("Task repository changed.".into());
        }
        let path = PathBuf::from(record["path"].as_str().ok_or("Missing worktree path.")?)
            .canonicalize()
            .map_err(|_| "Worktree missing; it was not recreated.")?;
        let parent = original
            .join(".cloudcode/worktrees")
            .canonicalize()
            .map_err(|_| "Managed directory missing.")?;
        if !parent.starts_with(&original) || path != parent.join(id.to_string()) {
            return Err("Managed worktree path changed.".into());
        }
        digest.update(fingerprint(&path, binding)?);
        digest.update(read(root, &["worktree", "list", "--porcelain"])?);
    }
    Ok(format!("{:x}", digest.finalize()))
}
pub fn read_local(
    store: &Store,
    forge: &Forge,
    workspace: Uuid,
    request: &Request,
) -> Result<Value> {
    let prepared = prepare(store, forge, workspace, request.clone())?;
    let lock = lock_for(&prepared.common)?;
    let _guard = lock.lock().map_err(|_| "Repository is busy.")?;
    let root = &prepared.root;
    match request.action.as_str() {
        "status" => {
            let ahead = read(
                root,
                &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
            )
            .unwrap_or_default();
            let identity = json!({"name":read(root,&["config","--get","user.name"]).unwrap_or_default().trim(),"email":read(root,&["config","--get","user.email"]).unwrap_or_default().trim()});
            Ok(
                json!({"files":files(root)?,"branch":branch(root),"head":head(root),"aheadBehind":ahead.trim(),"identity":identity,"connection":prepared.connection,"snapshot":prepared.fingerprint,"output":"Repository status refreshed."}),
            )
        }
        "branches" => Ok(json!({"output":read(root,&["branch","--format=%(refname:short)"])?})),
        "log" => Ok(json!({"output":read(root,&["log","-20","--format=%h %s"])?})),
        "stash_list" => Ok(json!({"output":read(root,&["stash","list","--format=%H %gd %s"])?})),
        "worktrees" => worktree_list(store, workspace),
        "diff" => diff(root, request),
        "staged_diff" => staged_diff(root),
        "review" => {
            let base = request
                .base
                .as_deref()
                .ok_or("Task base commit is required.")?;
            let changed = read(
                root,
                &["diff", "--no-renames", "--name-only", "-z", base, "--"],
            )?;
            let mut paths: Vec<String> = changed
                .split('\0')
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
            for value in files(root)? {
                if let Some(path) = value["path"].as_str() {
                    if !paths.iter().any(|s| s == path) {
                        paths.push(path.into());
                    }
                }
            }
            if paths.len() > 1000 {
                return Err(
                    "Task changed more than 1,000 files; review a smaller change set.".into(),
                );
            }
            Ok(
                json!({"output":"Task review refreshed","paths":paths,"head":head(root),"branch":branch(root),"snapshot":fingerprint(root,&prepared.binding)?,"files":files(root)?}),
            )
        }
        _ => Err("This action requires explicit approval.".into()),
    }
}
fn diff(root: &Path, request: &Request) -> Result<Value> {
    let file = request.file.as_deref().unwrap();
    valid_file(root, file)?;
    let path = root.join(file);
    let mut bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if let Ok(index) = read(root, &["ls-files", "--stage", "--", file]) {
        if let Some(oid) = index
            .split_whitespace()
            .nth(1)
            .filter(|v| v.len() <= 64 && v.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            bytes = bytes.max(
                read(root, &["cat-file", "-s", oid])
                    .ok()
                    .and_then(|n| n.trim().parse::<u64>().ok())
                    .unwrap_or(0),
            );
        }
    }
    if bytes > 2 * 1024 * 1024 {
        return Ok(
            json!({"output":format!("Large file changed ({bytes} bytes in index or working tree). Patch omitted to keep the review responsive. Inspect this file in the editor."),"largeFile":true,"binary":false}),
        );
    }
    let untracked = !request.staged
        && files(root)?
            .iter()
            .any(|f| f["path"] == file && f["index"] == "?");
    let args = if untracked {
        vec![
            "diff",
            "--no-index",
            "--no-ext-diff",
            "--no-textconv",
            "--",
            "/dev/null",
            file,
        ]
    } else if request.staged {
        vec![
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--",
            file,
        ]
    } else {
        vec!["diff", "--no-ext-diff", "--no-textconv", "--", file]
    };
    let mut args = args;
    if let Some(base) = request.base.as_deref() {
        if !untracked {
            let position = args.iter().position(|a| *a == "--").unwrap();
            args.insert(position, base);
        }
    }
    let result = output(root, &args, Arc::new(AtomicBool::new(false)))?;
    if result.code != 0 && !(untracked && result.code == 1) {
        return Err(git_error(root, &result.stderr));
    }
    let patch = String::from_utf8(result.stdout)
        .map_err(|_| "Git patch is not UTF-8; inspect the file in the editor.")?;
    let snapshot = format!("{:x}", Sha256::digest(patch.as_bytes()));
    if request
        .snapshot
        .as_ref()
        .is_some_and(|old| old != &snapshot)
    {
        return Err("Diff changed between pages. Refresh the diff before continuing.".into());
    }
    let binary = patch.starts_with("Binary files ") || patch.contains("\nBinary files ");
    let lines: Vec<_> = patch.lines().collect();
    let start = request.line_start.unwrap_or(1);
    let end = request.line_end.unwrap_or(start + 199).min(lines.len());
    let body = lines
        .iter()
        .skip(start - 1)
        .take(end.saturating_sub(start - 1))
        .copied()
        .collect::<Vec<_>>()
        .join("\n");
    let more = end < lines.len();
    Ok(
        json!({"output":if more{format!("{body}\n{NOTICE}")}else{body},"snapshot":snapshot,"lineStart":start,"lineEnd":end,"totalLines":lines.len(),"nextLine":if more{Some(end+1)}else{None},"binary":binary}),
    )
}
fn staged_diff(root: &Path) -> Result<Value> {
    let result = output(
        root,
        &["diff", "--cached", "--no-ext-diff", "--no-textconv"],
        Arc::new(AtomicBool::new(false)),
    )?;
    if result.code != 0 {
        return Err(git_error(root, &result.stderr));
    }
    let text = String::from_utf8_lossy(&result.stdout);
    if text.trim().is_empty() {
        return Err("Stage at least one change before generating a commit message.".into());
    }
    Ok(json!({ "output": crate::execution::bounded(&text, 16000) }))
}
fn operation_error(message: &str) -> Result<Value> {
    Err(message.into())
}
pub fn execute_local(
    store: &Store,
    forge: &Forge,
    prepared: &Prepared,
    cancel: Arc<AtomicBool>,
) -> Result<Value> {
    if !mutation(&prepared.request.action) {
        return read_local(store, forge, prepared.workspace, &prepared.request);
    }
    let lock = lock_for(&prepared.common)?;
    let _guard = lock.lock().map_err(|_| "Repository is busy.")?;
    let current_binding = binding(store, prepared.workspace)?;
    if current_binding != prepared.binding
        || operation_fingerprint(store, &prepared.root, &current_binding, &prepared.request)?
            != prepared.fingerprint
    {
        return operation_error(
            "Repository or profile state changed after preview. Review and approve again.",
        );
    }
    if prepared
        .request
        .expected_snapshot
        .as_ref()
        .is_some_and(|expected| {
            fingerprint(&prepared.root, &current_binding).ok().as_ref() != Some(expected)
        })
    {
        return Err("Changes no longer match the reviewed task snapshot. Review again.".into());
    }
    let current = profile(forge, &current_binding)?;
    if serde_json::to_value(&current).ok() != serde_json::to_value(&prepared.connection).ok() {
        return operation_error("Connection account changed. Review and approve again.");
    }
    if cancel.load(Ordering::SeqCst) {
        return operation_error("Operation cancelled.");
    }
    let r = &prepared.request;
    let root = &prepared.root;
    match r.action.as_str() {
        "stage" => {
            let file = r.file.as_deref().unwrap();
            valid_file(root, file)?;
            text(root, &["add", "--", file], cancel)?;
        }
        "unstage" => {
            let file = r.file.as_deref().unwrap();
            valid_file(root, file)?;
            if head(root) == "unborn" {
                text(root, &["rm", "--cached", "--", file], cancel)?;
            } else {
                text(root, &["reset", "HEAD", "--", file], cancel)?;
            }
        }
        "identity" => {
            text(
                root,
                &["config", "--local", "user.name", r.name.as_deref().unwrap()],
                cancel.clone(),
            )?;
            text(
                root,
                &[
                    "config",
                    "--local",
                    "user.email",
                    r.email.as_deref().unwrap(),
                ],
                cancel,
            )?;
        }
        "commit" => {
            for key in ["user.name", "user.email"] {
                if read(root, &["config", "--get", key])
                    .unwrap_or_default()
                    .trim()
                    .is_empty()
                {
                    return operation_error("Set repository-specific Git name and email before committing. Global configuration was not changed.");
                }
            }
            text(
                root,
                &[
                    "commit",
                    "--no-gpg-sign",
                    "-m",
                    r.message.as_deref().unwrap(),
                ],
                cancel,
            )?;
        }
        "branch" | "checkout" => {
            if dirty(root)? {
                return operation_error("Working tree is dirty. Commit or explicitly stash changes before changing branches.");
            }
            let b = r.branch.as_deref().unwrap();
            if r.action == "branch" {
                text(root, &["checkout", "-b", b], cancel)?;
            } else {
                text(root, &["checkout", b], cancel)?;
            }
        }
        "fetch" | "pull" | "push" | "publication_refresh" => {
            return network(store, forge, prepared, cancel)
        }
        "stash_save" => {
            text(
                root,
                &[
                    "stash",
                    "push",
                    "--include-untracked",
                    "-m",
                    r.message.as_deref().unwrap_or("CloudCode saved work"),
                ],
                cancel,
            )?;
        }
        "stash_apply" => {
            if dirty(root)? {
                return operation_error(
                    "Working tree is dirty. Preserve its changes before applying a stash.",
                );
            }
            let oid = r.branch.as_deref().unwrap();
            let list = read(root, &["stash", "list", "--format=%H"])?;
            if !list.lines().any(|v| v == oid) {
                return operation_error("Selected stash is no longer available.");
            }
            text(root, &["stash", "apply", oid], cancel)?;
        }
        "abort" => {
            let merge = read(root, &["rev-parse", "--git-path", "MERGE_HEAD"])?;
            let merge = PathBuf::from(merge.trim());
            let rebase = read(root, &["rev-parse", "--git-path", "rebase-merge"])?;
            let apply = read(root, &["rev-parse", "--git-path", "rebase-apply"])?;
            let exists = |p: &Path| {
                if p.is_absolute() {
                    p.exists()
                } else {
                    root.join(p).exists()
                }
            };
            if exists(&merge) {
                text(root, &["merge", "--abort"], cancel)?;
            } else if exists(Path::new(rebase.trim())) || exists(Path::new(apply.trim())) {
                text(root, &["rebase", "--abort"], cancel)?;
            } else {
                return operation_error(
                    "No merge or rebase operation is active. Nothing was aborted.",
                );
            }
        }
        "worktree" => return create_worktree(store, prepared, cancel),
        "worktree_resume" => return resume_worktree(store, prepared, false, cancel),
        "worktree_cleanup" => return resume_worktree(store, prepared, true, cancel),
        _ => return operation_error("Unsupported mutation."),
    }
    Ok(json!({"output":format!("{} completed. Refresh status to inspect the result.",r.action)}))
}
fn network(store: &Store, forge: &Forge, p: &Prepared, cancel: Arc<AtomicBool>) -> Result<Value> {
    let connection=p.connection.as_ref().ok_or("Bind this workspace through the repository browser before network operations. No default account was selected.")?;
    let binding = p.binding.as_ref().unwrap();
    let repo = binding["repository"]
        .as_str()
        .ok_or("Repository binding has no identity.")?;
    let selection = crate::repository::CloneSelection {
        repository: repo.into(),
        branch: if p.request.action == "publication_refresh" {
            "validation".into()
        } else {
            branch(&p.root)
        },
        folder: "validation".into(),
    };
    let url = crate::repository::validate_selection(connection, &selection)?;
    let origin = read(&p.root, &["config", "--get", "remote.origin.url"])?;
    if origin.trim().strip_suffix(".git").unwrap_or(origin.trim())
        != url.strip_suffix(".git").unwrap_or(&url)
    {
        return operation_error("Origin changed or does not match the bound account/repository. Network operation blocked.");
    }
    let overrides = output(
        &p.root,
        &[
            "config",
            "--local",
            "--includes",
            "--name-only",
            "--get-regexp",
            r"^(url\.|http\.|credential\.|include|core\.sshcommand)",
        ],
        cancel.clone(),
    )?;
    if overrides.code == 0 && !overrides.stdout.is_empty() {
        return operation_error("Repository transport/credential overrides are configured. Remove them or reopen a clean profile-bound clone; account fallback was blocked.");
    }
    if p.request.action == "pull" && dirty(&p.root)? {
        return operation_error(
            "Working tree is dirty. Fast-forward pull was blocked; no auto-stash was performed.",
        );
    }
    let b = branch(&p.root);
    if p.request.action != "publication_refresh" && !branch_ok(&b) {
        return operation_error("Checkout a local branch before fetch, pull or push.");
    }
    let token = forge
        .credential(connection.id)?
        .get_password()
        .map_err(|_| "The exact bound profile needs sign-in. No fallback account was used.")?;
    let bridge = crate::git_credential::Bridge::new(
        connection.host.clone(),
        format!("{repo}.git"),
        if connection.provider == "gitlab" {
            "oauth2".into()
        } else {
            connection
                .account
                .clone()
                .ok_or("Sign in to this profile first.")?
        },
        token,
    )?;
    let exe = std::env::current_exe().map_err(|_| "Credential helper unavailable.")?;
    let helper = format!(
        "!'{}' --cloudcode-git-credential",
        git_path(&exe).replace("'", "'\"'\"'")
    );
    let mut c = command(&p.root, &[]);
    c.args([
        "-c",
        "credential.helper=",
        "-c",
        &format!("credential.helper={helper}"),
        "-c",
        "credential.useHttpPath=true",
        "-c",
        "http.followRedirects=false",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
    ]);
    c.env("CLOUDCODE_GIT_CHANNEL", &bridge.address)
        .env("CLOUDCODE_GIT_NONCE", &bridge.nonce);
    let args = network_arguments(&p.request.action, &url, &b);
    c.args(args);
    let result = crate::git_io::run(c, None, cancel, 120)?;
    if result.code != 0 {
        return Err(git_error(&p.root, &result.stderr));
    }
    let _ = store;
    Ok(json!({"output":format!("{} completed using {} only.",p.request.action,connection.name)}))
}
fn network_arguments(action: &str, url: &str, b: &str) -> Vec<String> {
    if action == "publication_refresh" {
        return vec![
            "fetch",
            "--no-recurse-submodules",
            url,
            "refs/heads/*:refs/remotes/origin/*",
            "refs/tags/*:refs/tags/*",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
    }
    match action {
        "fetch" => vec!["fetch", "--no-tags", "--no-recurse-submodules", url],
        "pull" => vec![
            "pull",
            "--ff-only",
            "--no-rebase",
            "--no-autostash",
            "--no-tags",
            "--no-recurse-submodules",
            url,
            b,
        ],
        _ => vec!["push", "--porcelain", url],
    }
    .into_iter()
    .map(str::to_owned)
    .chain(if action == "fetch" {
        Some(format!("refs/heads/{b}:refs/remotes/origin/{b}"))
    } else if action == "push" {
        Some(format!("HEAD:refs/heads/{b}"))
    } else {
        None
    })
    .collect()
}
pub(crate) fn task_file(store: &Store, id: Uuid) -> PathBuf {
    store
        .root()
        .join("worktree-records")
        .join(format!("{id}.json"))
}
pub fn worktree_list(store: &Store, workspace: Uuid) -> Result<Value> {
    let mut records = vec![];
    let directory = store.root().join("worktree-records");
    if directory.exists() {
        for entry in fs::read_dir(directory).map_err(|_| "Cannot read worktree records.")? {
            let file = entry.map_err(|_| "Cannot read worktree record.")?.path();
            if file.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            if fs::metadata(&file)
                .map_err(|_| "Worktree record unavailable.")?
                .len()
                > 32768
            {
                return Err("Worktree record exceeds its limit.".into());
            }
            let record: Value = serde_json::from_slice(
                &fs::read(file).map_err(|_| "Cannot read worktree record.")?,
            )
            .map_err(|_| "Invalid worktree record; evidence preserved.")?;
            if record["workspaceId"] == workspace.to_string()
                || record["worktreeWorkspaceId"] == workspace.to_string()
            {
                records.push(record);
            }
            if records.len() >= 200 {
                break;
            }
        }
    }
    Ok(json!({"output":format!("{} saved worktree task(s)",records.len()),"worktrees":records}))
}
pub fn set_task_state(store: &Store, p: &Prepared, state: &str) -> Result<()> {
    if p.request.action != "worktree" {
        return Ok(());
    }
    let id = p.request.task_id.ok_or("Missing worktree ID.")?;
    let file = task_file(store, id);
    let mut value = if file.exists() {
        serde_json::from_slice::<Value>(&fs::read(&file).map_err(|_| "Cannot read task record.")?)
            .map_err(|_| "Invalid task record.")?
    } else {
        json!({"id":id,"workspaceId":p.workspace,"baseCommit":resolve_base(&p.root,&p.request)?,"repositoryRoot":p.root,"commonDirectory":p.common,"binding":p.binding,"branch":p.request.branch.clone().unwrap_or_else(||format!("cloudcode/task-{}",&id.to_string()[..8])),"path":p.root.join(".cloudcode/worktrees").join(id.to_string()),"connection":p.connection})
    };
    value["state"] = json!(state);
    atomic(&file, &value)
}
fn resolve_base(root: &Path, request: &Request) -> Result<String> {
    if let Some(base) = &request.base {
        Ok(read(
            root,
            &["rev-parse", "--verify", &format!("{base}^{{commit}}")],
        )?
        .trim()
        .into())
    } else {
        Ok(head(root))
    }
}
fn create_worktree(store: &Store, p: &Prepared, cancel: Arc<AtomicBool>) -> Result<Value> {
    let id = p.request.task_id.unwrap();
    let git_directory = read(&p.root, &["rev-parse", "--git-dir"])?;
    let git_directory = PathBuf::from(git_directory.trim());
    let git_directory = if git_directory.is_absolute() {
        git_directory
    } else {
        p.root.join(git_directory)
    }
    .canonicalize()
    .map_err(|_| "Git directory unavailable.")?;
    if git_directory != p.common {
        return operation_error("Create new worktrees from the primary repository workspace.");
    }
    set_task_state(store, p, "provisioning")?;
    let parent = p.root.join(".cloudcode/worktrees");
    for directory in [p.root.join(".cloudcode"), parent.clone()] {
        match fs::symlink_metadata(&directory) {
            Ok(metadata)
                if !metadata.is_dir()
                    || directory.canonicalize().ok().as_ref() != Some(&directory) =>
            {
                return operation_error("Managed worktree directory is linked or redirected.");
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&directory)
                    .map_err(|_| "Cannot create managed worktree directory.")?;
            }
            Err(_) => return operation_error("Cannot inspect managed worktree directory."),
        }
    }
    let parent = parent
        .canonicalize()
        .map_err(|_| "Cannot resolve worktree directory.")?;
    if !parent.starts_with(&p.root) {
        return operation_error("Worktree directory escapes the repository.");
    }
    let destination = parent.join(id.to_string());
    if fs::symlink_metadata(&destination).is_ok() {
        return operation_error("Worktree destination exists. Existing files were preserved.");
    }
    let branch = p
        .request
        .branch
        .clone()
        .unwrap_or_else(|| format!("cloudcode/task-{}", &id.to_string()[..8]));
    let base = resolve_base(&p.root, &p.request)?;
    if base == "unborn" {
        return operation_error("Create an initial commit before creating a worktree.");
    }
    let info = p.common.join("info");
    fs::create_dir_all(&info).map_err(|_| "Cannot create Git info directory.")?;
    if !info
        .canonicalize()
        .map_err(|_| "Git info directory unavailable.")?
        .starts_with(&p.common)
    {
        return operation_error("Git info directory escapes its common directory.");
    }
    let exclude = info.join("exclude");
    if fs::symlink_metadata(&exclude).is_ok_and(|m| m.file_type().is_symlink()) {
        return operation_error("Git exclude file is a link; worktree provisioning blocked.");
    }
    let mut exclusions = fs::read_to_string(&exclude).unwrap_or_default();
    if !exclusions
        .lines()
        .any(|line| line == "/.cloudcode/worktrees/")
    {
        exclusions.push_str("\n/.cloudcode/worktrees/\n");
        fs::write(exclude, exclusions)
            .map_err(|_| "Cannot exclude managed worktrees from source-control staging.")?;
    }
    text(
        &p.root,
        &[
            "worktree",
            "add",
            "-b",
            &branch,
            &git_path(&destination),
            &base,
        ],
        cancel.clone(),
    )?;
    if cancel.load(Ordering::SeqCst) {
        return operation_error(
            "Worktree creation interrupted; files and branch were preserved for recovery.",
        );
    }
    let workspace = store.add_workspace(destination)?;
    let workspace =
        store.rename_workspace(workspace.id, &format!("Task {}", &id.to_string()[..8]))?;
    if let Some(mut binding) = p.binding.clone() {
        binding["workspaceId"] = json!(workspace.id);
        binding["branch"] = json!(branch);
        atomic(
            &store
                .root()
                .join("repository-bindings")
                .join(format!("{}.json", workspace.id)),
            &binding,
        )?;
    }
    let file = task_file(store, id);
    let mut record: Value = serde_json::from_slice(
        &fs::read(&file).map_err(|_| "Worktree exists but its record is unavailable.")?,
    )
    .map_err(|_| "Invalid worktree record.")?;
    record["binding"] = binding(store, workspace.id)?.unwrap_or(Value::Null);
    record["worktreeWorkspaceId"] = json!(workspace.id);
    record["state"] = json!("prepared");
    record["path"] = json!(workspace.root);
    atomic(&file, &record)?;
    Ok(
        json!({"output":format!("Prepared isolated branch {branch}. Main files were preserved."),"workspace":workspace,"task":record}),
    )
}
fn resume_worktree(
    store: &Store,
    p: &Prepared,
    cleanup: bool,
    cancel: Arc<AtomicBool>,
) -> Result<Value> {
    let id = p.request.task_id.unwrap();
    let file = task_file(store, id);
    let mut record: Value =
        serde_json::from_slice(&fs::read(&file).map_err(|_| "Worktree task not found.")?)
            .map_err(|_| "Invalid task record.")?;
    if record["workspaceId"] != p.workspace.to_string()
        && record["worktreeWorkspaceId"] != p.workspace.to_string()
    {
        return operation_error("Worktree task belongs to another workspace.");
    }
    if record.get("connection").is_some()
        && record["connection"]
            != serde_json::to_value(&p.connection).map_err(|_| "Invalid account snapshot.")?
    {
        return operation_error("The worktree's original connection account changed. Sign in to that exact profile before recovery.");
    }
    let original = PathBuf::from(
        record["repositoryRoot"]
            .as_str()
            .ok_or("Legacy worktree record needs manual review; missing root was not guessed.")?,
    );
    let expected_parent = original
        .join(".cloudcode/worktrees")
        .canonicalize()
        .map_err(|_| "Managed worktree parent is missing.")?;
    if !expected_parent.starts_with(&original) {
        return operation_error("Managed directory escapes its repository.");
    }
    let path = PathBuf::from(record["path"].as_str().ok_or("Missing worktree path.")?)
        .canonicalize()
        .map_err(|_| "Worktree is missing. It was not recreated.")?;
    if path != expected_parent.join(id.to_string())
        || common(&path)? != p.common
        || read(&path, &["symbolic-ref", "--quiet", "--short", "HEAD"])?.trim()
            != record["branch"].as_str().unwrap_or("")
    {
        return operation_error("Worktree registration, branch or common directory changed. Recovery requires inspection.");
    }
    let registered = read(&p.root, &["worktree", "list", "--porcelain"])?;
    if !registered.lines().any(|line| {
        line.strip_prefix("worktree ")
            .is_some_and(|s| PathBuf::from(s).canonicalize().ok().as_ref() == Some(&path))
    }) {
        return operation_error("Git no longer registers this worktree. Nothing was recreated.");
    }
    let workspace_id = if let Some(value) = record["worktreeWorkspaceId"].as_str() {
        Uuid::parse_str(value).map_err(|_| "Invalid worktree workspace ID.")?
    } else {
        if cleanup {
            return Err(
                "Partially provisioned worktree. Verify and reopen it before cleanup.".into(),
            );
        }
        let workspace = store.add_workspace(path.clone())?;
        if let Some(mut value) = p.binding.clone() {
            value["workspaceId"] = json!(workspace.id);
            value["branch"] = record["branch"].clone();
            atomic(
                &store
                    .root()
                    .join("repository-bindings")
                    .join(format!("{}.json", workspace.id)),
                &value,
            )?;
        }
        record["binding"] = binding(store, workspace.id)?.unwrap_or(Value::Null);
        record["worktreeWorkspaceId"] = json!(workspace.id);
        atomic(&file, &record)?;
        workspace.id
    };
    if binding(store, workspace_id)? != record.get("binding").cloned().flatten_binding(workspace_id)
    {
        return operation_error(
            "Worktree connection binding changed. Another profile was not substituted.",
        );
    }
    if cleanup {
        if registered
            .lines()
            .filter_map(|line| line.strip_prefix("worktree "))
            .filter_map(|p| PathBuf::from(p).canonicalize().ok())
            .any(|p| p != path && p.starts_with(&path))
        {
            return Err(
                "Another registered worktree is nested inside this folder. Cleanup blocked.".into(),
            );
        }
        if dirty(&path)? {
            return operation_error("Worktree has uncommitted files. Cleanup blocked; preserve or commit changes first.");
        }
        if !read(
            &path,
            &[
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "-z",
            ],
        )?
        .is_empty()
        {
            return Err("Worktree contains ignored files. Preserve or remove them explicitly before cleanup; no files were deleted.".into());
        }
        text(&original, &["worktree", "remove", &git_path(&path)], cancel)?;
        record["state"] = json!("cleaned");
        atomic(&file, &record)?;
        store.remove_workspace(workspace_id)?;
        Ok(
            json!({"output":"Managed clean worktree removed. Its branch and chat evidence were retained.","removedWorkspaceId":workspace_id}),
        )
    } else {
        record["state"] = json!("prepared");
        atomic(&file, &record)?;
        let workspace = store
            .snapshot()?
            .workspaces
            .into_iter()
            .find(|w| w.id == workspace_id && w.root == path)
            .ok_or("Worktree workspace binding is missing. No path was guessed.")?;
        Ok(
            json!({"output":"Worktree verified. No previous commands were replayed.","workspace":workspace}),
        )
    }
}
trait BindingValue {
    fn flatten_binding(self, workspace: Uuid) -> Option<Value>;
}
impl BindingValue for Option<Value> {
    fn flatten_binding(self, workspace: Uuid) -> Option<Value> {
        self.and_then(|mut v| {
            if v.is_null() {
                return None;
            }
            v["workspaceId"] = json!(workspace);
            Some(v)
        })
    }
}
pub fn recover(store: &Store) -> Result<()> {
    let directory = store.root().join("worktree-records");
    if !directory.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(directory).map_err(|_| "Cannot inspect worktree records.")? {
        let file = entry.map_err(|_| "Cannot inspect task record.")?.path();
        if file.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        if fs::metadata(&file).map(|m| m.len() > 32768).unwrap_or(true) {
            continue;
        }
        let Some(mut record) = fs::read(&file)
            .ok()
            .and_then(|data| serde_json::from_slice::<Value>(&data).ok())
            .filter(|value| value.is_object())
        else {
            continue;
        };
        if ["awaitingApproval", "provisioning", "preparing"]
            .contains(&record["state"].as_str().unwrap_or(""))
        {
            record["state"] = json!("failed");
            record["recoveryNote"]=json!("Interrupted by application restart; inspect registered state and explicitly reopen. No commands were replayed.");
            atomic(&file, &record)?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "source_tests.rs"]
mod tests;

pub fn affected_workspace(
    store: &Store,
    workspace: Uuid,
    request: &Request,
) -> Result<Option<Uuid>> {
    if !["worktree_resume", "worktree_cleanup"].contains(&request.action.as_str()) {
        return Ok(None);
    }
    let file = task_file(store, request.task_id.ok_or("Choose a worktree task.")?);
    if fs::metadata(&file)
        .map_err(|_| "Task record unavailable.")?
        .len()
        > 32768
    {
        return Err("Task record exceeds its limit.".into());
    }
    let record: Value =
        serde_json::from_slice(&fs::read(file).map_err(|_| "Cannot read task record.")?)
            .map_err(|_| "Invalid task record.")?;
    if record["workspaceId"] != workspace.to_string()
        && record["worktreeWorkspaceId"] != workspace.to_string()
    {
        return Err("Task belongs to another workspace.".into());
    }
    Ok(record["worktreeWorkspaceId"]
        .as_str()
        .map(Uuid::parse_str)
        .transpose()
        .map_err(|_| "Invalid worktree workspace ID.")?)
}
