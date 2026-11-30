use serde::Serialize;
use std::{path::Path, process::Command};
static BINDINGS: std::sync::Mutex<()> = std::sync::Mutex::new(());
type Result<T> = std::result::Result<T, String>;
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    pub branch: String,
    pub dirty: bool,
    pub remote: String,
}
fn git(root: &Path, args: &[&str]) -> Result<String> {
    let output = crate::execution::run_limited(
        base_command(root, args),
        None,
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        std::sync::Arc::new(|_| {}),
        std::time::Duration::from_secs(30),
    )?;
    if output["exitCode"] != 0 {
        return Err("Git could not inspect this repository. Check Git installation and the selected folder.".into());
    }
    Ok(output["output"].as_str().unwrap_or("").trim().to_owned())
}
fn git_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        text.strip_prefix(r"\\?\UNC\")
            .map(|tail| format!("//{tail}"))
            .unwrap_or_else(|| text.strip_prefix(r"\\?\").unwrap_or(&text).to_string())
            .replace('\\', "/")
    } else {
        text.into_owned()
    }
}
pub(crate) fn base_command(root: &Path, args: &[&str]) -> Command {
    let mut c = Command::new("git");
    c.args(["-c", "core.fsmonitor=false"])
        .current_dir(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GCM_INTERACTIVE", "Never");
    for (key, _) in std::env::vars() {
        if key.starts_with("GIT_")
            || key.starts_with("GH_")
            || key == "GITHUB_TOKEN"
            || key.starts_with("GLAB_")
        {
            c.env_remove(key);
        }
    }
    c.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS", "");
    c
}

pub fn inspect(root: &Path) -> Result<Inspection> {
    let branch = git(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .unwrap_or_else(|_| "Detached HEAD".into());
    let dirty = !git(
        root,
        &["status", "--porcelain=v1", "--untracked-files=normal"],
    )?
    .is_empty();
    let remote = git(root, &["config", "--get", "remote.origin.url"]).unwrap_or_default();
    // Remote URLs may contain embedded credentials; never return them to the renderer.
    let remote = if remote.starts_with("https://") {
        reqwest::Url::parse(&remote)
            .ok()
            .filter(|u| {
                u.username().is_empty()
                    && u.password().is_none()
                    && u.query().is_none()
                    && u.fragment().is_none()
            })
            .map(|u| u.to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok(Inspection {
        branch,
        dirty,
        remote,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inspection_handles_new_repository_and_hides_embedded_credentials() {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init"]).unwrap();
        git(
            dir.path(),
            &[
                "config",
                "remote.origin.url",
                "https://user:secret@example.com/repo.git",
            ],
        )
        .unwrap();
        std::fs::write(dir.path().join("example.txt"), "draft").unwrap();
        let result = inspect(dir.path()).unwrap();
        assert!(result.dirty);
        assert!(result.remote.is_empty());
    }
}

use cloudcode_core::{Store, Uuid, Workspace};
use serde::Deserialize;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloneSelection {
    pub repository: String,
    pub branch: String,
    pub folder: String,
}
pub fn validate_selection(
    connection: &crate::forge::Connection,
    input: &CloneSelection,
) -> Result<String> {
    connection.validate()?;
    let parts: Vec<_> = input.repository.split('/').collect();
    if parts.len() < 2
        || (connection.provider == "github" && parts.len() != 2)
        || parts.iter().any(|p| {
            *p == "."
                || *p == ".."
                || p.is_empty()
                || p.len() > 100
                || !p
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        })
    {
        return Err("Invalid repository identity.".into());
    }
    if !regex::Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$")
        .unwrap()
        .is_match(&input.branch)
        || input.branch.contains("..")
        || input.branch.contains("//")
        || input.branch.ends_with('/')
        || input.branch.ends_with('.')
        || input.branch.ends_with(".lock")
    {
        return Err("Choose a valid branch.".into());
    }
    let reserved = input
        .folder
        .split('.')
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    if !regex::Regex::new(r"^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$")
        .unwrap()
        .is_match(&input.folder)
        || input.folder.ends_with('.')
        || [
            "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
            "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        ]
        .contains(&reserved.as_str())
    {
        return Err("Choose a simple new folder name.".into());
    }
    Ok(format!(
        "https://{}/{}.git",
        connection.host, input.repository
    ))
}
pub fn clone_local(
    store: &Store,
    connection: &crate::forge::Connection,
    input: &CloneSelection,
    parent: PathBuf,
    username: String,
    token: String,
    cancel: Arc<AtomicBool>,
    emit: crate::execution::Events,
) -> Result<Workspace> {
    let url = validate_selection(connection, input)?;
    let parent = parent
        .canonicalize()
        .map_err(|_| "Destination parent is unavailable.")?;
    let destination = parent.join(&input.folder);
    if std::fs::symlink_metadata(&destination).is_ok() {
        return Err(
            "Destination already exists. Choose a new folder; existing data was preserved.".into(),
        );
    }
    let bridge = crate::git_credential::Bridge::new(
        connection.host.clone(),
        format!("{}.git", input.repository),
        username,
        token,
    )?;
    let exe = std::env::current_exe()
        .map_err(|_| "Git credential helper is unavailable.")?
        .to_string_lossy()
        .replace('\\', "/");
    let helper = format!(
        "!'{}' --cloudcode-git-credential",
        exe.replace("'", "'\"'\"'")
    );
    let operations = store.root().join("git-operations");
    std::fs::create_dir_all(&operations)
        .map_err(|_| "Cannot create isolated Git operation directory.")?;
    let operation = OperationDirectory(operations.join(Uuid::new_v4().to_string()));
    std::fs::create_dir(&operation.0).map_err(|_| "Cannot reserve Git operation directory.")?;
    let version = git(&operation.0, &["--version"])?;
    if !supported_version(&version) {
        return Err("Git 2.20 or newer is required. Update Git and retry.".into());
    }
    let run = |args: Vec<String>| -> Result<String> {
        let mut command = base_command(&operation.0, &[]);
        command.env("GIT_CEILING_DIRECTORIES", git_path(store.root()));
        command.args([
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
            "-c",
            "protocol.file.allow=never",
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "core.hooksPath=/dev/null",
        ]);
        command
            .args(args)
            .env("CLOUDCODE_GIT_CHANNEL", &bridge.address)
            .env("CLOUDCODE_GIT_NONCE", &bridge.nonce);
        let output = crate::execution::run_limited(
            command,
            None,
            cancel.clone(),
            Arc::new(|_| {}),
            std::time::Duration::from_secs(300),
        )?;
        if output["exitCode"] != 0 {
            return Err("Git access failed for this selected profile or branch. Check repository permissions, company SSO, and connectivity. No other account was used.".into());
        }
        Ok(output["output"].as_str().unwrap_or("").to_owned())
    };
    materialize(input, &parent, url, &cancel, &run, &emit)?;
    let _binding = BINDINGS.lock().map_err(|_| "Repository binding is busy.")?;
    if cancel.load(Ordering::SeqCst) {
        return Err("Clone cancelled; files were preserved for inspection.".into());
    }
    let workspace = store.add_workspace(destination)?;
    let directory = store.root().join("repository-bindings");
    std::fs::create_dir_all(&directory)
        .map_err(|_| "Clone exists but repository binding could not be saved.")?;
    let binding = serde_json::json!({"workspaceId":workspace.id,"connectionId":connection.id,"provider":connection.provider,"host":connection.host,"repository":input.repository,"branch":input.branch,"executionHost":"local"});
    let file = directory.join(format!("{}.json", workspace.id));
    let temp = directory.join(format!("{}.tmp", Uuid::new_v4()));
    std::fs::write(
        &temp,
        serde_json::to_vec(&binding).map_err(|_| "Invalid binding.")?,
    )
    .map_err(|_| "Cannot persist repository binding.")?;
    std::fs::rename(temp, file).map_err(|_| "Cannot commit repository binding.")?;
    Ok(workspace)
}

pub fn open_local(
    store: &Store,
    connection: &crate::forge::Connection,
    input: &CloneSelection,
    folder: PathBuf,
) -> Result<Workspace> {
    let expected = validate_selection(connection, input)?;
    let folder = folder
        .canonicalize()
        .map_err(|_| "Repository folder unavailable.")?;
    let root = PathBuf::from(git(&folder, &["rev-parse", "--show-toplevel"])?)
        .canonicalize()
        .map_err(|_| "Repository root unavailable.")?;
    if root != folder {
        return Err("Choose the repository root folder, not a nested directory.".into());
    }
    let info = inspect(&root)?;
    if info.remote.strip_suffix(".git").unwrap_or(&info.remote)
        != expected.strip_suffix(".git").unwrap_or(&expected)
    {
        return Err("This folder's HTTPS origin does not match the selected repository and hostname. No binding was changed.".into());
    }
    let _binding = BINDINGS.lock().map_err(|_| "Repository binding is busy.")?;
    let existing = store
        .snapshot()?
        .workspaces
        .into_iter()
        .find(|w| w.root == root);
    if let Some(workspace) = &existing {
        let file = store
            .root()
            .join("repository-bindings")
            .join(format!("{}.json", workspace.id));
        if file.exists() {
            let bytes = std::fs::read(file).map_err(|_| "Cannot read repository binding.")?;
            let value: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|_| "Invalid existing repository binding.")?;
            if value["connectionId"] != connection.id.to_string() {
                return Err("This workspace is bound to another connection profile. Open it through that profile; no account was substituted.".into());
            }
        }
    }
    let workspace = store.add_workspace(root)?;
    let directory = store.root().join("repository-bindings");
    std::fs::create_dir_all(&directory).map_err(|_| "Cannot save repository binding.")?;
    let data = serde_json::json!({"workspaceId":workspace.id,"connectionId":connection.id,"provider":connection.provider,"host":connection.host,"repository":input.repository,"branch":info.branch,"executionHost":"local"});
    let temp = directory.join(format!("{}.tmp", Uuid::new_v4()));
    std::fs::write(
        &temp,
        serde_json::to_vec(&data).map_err(|_| "Invalid binding.")?,
    )
    .map_err(|_| "Cannot save repository binding.")?;
    std::fs::rename(temp, directory.join(format!("{}.json", workspace.id)))
        .map_err(|_| "Cannot save repository binding.")?;
    Ok(workspace)
}

fn materialize(
    input: &CloneSelection,
    parent: &Path,
    url: String,
    cancel: &Arc<AtomicBool>,
    run: &dyn Fn(Vec<String>) -> Result<String>,
    emit: &crate::execution::Events,
) -> Result<()> {
    let destination = parent.join(&input.folder);
    if std::fs::symlink_metadata(&destination).is_ok() {
        return Err("Destination already exists. Existing data was preserved.".into());
    }
    emit(
        serde_json::json!({"kind":"repository-progress","message":"Checking selected profile access"}),
    );
    let refs = run(vec![
        "ls-remote".into(),
        "--exit-code".into(),
        "--heads".into(),
        url.clone(),
        format!("refs/heads/{}", input.branch),
    ])?;
    if refs.trim().is_empty() {
        return Err("The selected remote branch was not found.".into());
    }
    if cancel.load(Ordering::SeqCst) {
        return Err("Clone cancelled.".into());
    }
    // Atomic reservation prevents concurrent clones from overwriting the same destination.
    std::fs::create_dir(&destination)
        .map_err(|_| "Destination could not be reserved. Existing data was preserved.")?;
    emit(
        serde_json::json!({"kind":"repository-progress","message":"Cloning repository; partial files are preserved on cancellation"}),
    );
    run(vec![
        "clone".into(),
        "--no-checkout".into(),
        "--single-branch".into(),
        "--branch".into(),
        input.branch.clone(),
        "--".into(),
        url,
        git_path(&destination),
    ])?;
    if std::fs::symlink_metadata(&destination)
        .map_err(|_| "Clone directory is unavailable.")?
        .file_type()
        .is_symlink()
        || destination
            .canonicalize()
            .map_err(|_| "Clone directory is unavailable.")?
            .parent()
            != Some(parent)
    {
        return Err("Clone destination changed. Checkout was blocked.".into());
    }
    run(vec![
        "-C".into(),
        git_path(&destination),
        "reset".into(),
        "--hard".into(),
        "HEAD".into(),
    ])?;
    if cancel.load(Ordering::SeqCst) {
        return Err("Clone cancelled; files were preserved for inspection.".into());
    }
    Ok(())
}

#[cfg(test)]
mod clone_tests {
    use super::*;
    fn profile() -> crate::forge::Connection {
        crate::forge::Connection {
            id: Uuid::new_v4(),
            name: "Personal".into(),
            provider: "github".into(),
            host: "github.com".into(),
            account: Some("fixture".into()),
        }
    }
    fn selection() -> CloneSelection {
        CloneSelection {
            repository: "company/project".into(),
            branch: "main".into(),
            folder: "cloned".into(),
        }
    }
    #[test]
    fn selections_reject_url_injection_paths_and_reserved_names() {
        let c = profile();
        let mut s = selection();
        assert_eq!(
            validate_selection(&c, &s).unwrap(),
            "https://github.com/company/project.git"
        );
        for folder in ["../escape", "NUL", "con.txt", "trailing.", "a/b"] {
            s.folder = folder.into();
            assert!(validate_selection(&c, &s).is_err());
        }
        s = selection();
        s.repository = "company/project?token=x".into();
        assert!(validate_selection(&c, &s).is_err());
        s = selection();
        s.branch = "main --upload-pack=bad".into();
        assert!(validate_selection(&c, &s).is_err());
    }
    #[test]
    fn temporary_clone_edits_preserve_original_and_collisions() {
        let temp = tempfile::tempdir().unwrap();
        let original = temp.path().join("original");
        std::fs::create_dir(&original).unwrap();
        git(&original, &["init", "--initial-branch=main"]).unwrap();
        std::fs::write(original.join("example.txt"), "original").unwrap();
        git(&original, &["add", "example.txt"]).unwrap();
        git(
            &original,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit",
                "-m",
                "fixture",
            ],
        )
        .unwrap();
        let parent = temp.path().canonicalize().unwrap();
        let input = selection();
        let cancel = Arc::new(AtomicBool::new(false));
        let url = original.to_string_lossy().to_string();
        let run = |args: Vec<String>| {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            git(&parent, &args)
        };
        let emit: crate::execution::Events = Arc::new(|_| {});
        materialize(&input, &parent, url.clone(), &cancel, &run, &emit).unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let workspace = store.add_workspace(parent.join("cloned")).unwrap();
        let before = store.read_file(workspace.id, "example.txt").unwrap();
        store
            .write_file(workspace.id, "example.txt", "edited", &before.fingerprint)
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(original.join("example.txt")).unwrap(),
            "original"
        );
        let inspection = inspect(&parent.join("cloned")).unwrap();
        assert!(inspection.dirty);
        assert_eq!(inspection.branch, "main");
        assert!(materialize(&input, &parent, url, &cancel, &run, &emit).is_err());
        assert_eq!(
            std::fs::read_to_string(parent.join("cloned/example.txt")).unwrap(),
            "edited"
        );
    }
    #[test]
    fn cancellation_and_failure_preserve_partial_directory() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().canonicalize().unwrap();
        let input = selection();
        let cancel = Arc::new(AtomicBool::new(true));
        let emit: crate::execution::Events = Arc::new(|_| {});
        let run = |_: Vec<String>| Ok("refs".into());
        assert!(materialize(&input, &parent, "fixture".into(), &cancel, &run, &emit).is_err());
        assert!(!parent.join("cloned").exists());
        cancel.store(false, Ordering::SeqCst);
        let run = |args: Vec<String>| {
            if args[0] == "ls-remote" {
                Ok("refs".into())
            } else {
                std::fs::write(parent.join("cloned/evidence"), "partial").unwrap();
                Err("Clone failed".into())
            }
        };
        assert!(materialize(&input, &parent, "fixture".into(), &cancel, &run, &emit).is_err());
        assert!(parent.join("cloned/evidence").exists());
    }
    #[test]
    fn existing_repository_binding_never_switches_profiles() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init"]).unwrap();
        git(
            &repo,
            &[
                "config",
                "remote.origin.url",
                "https://github.com/company/project.git",
            ],
        )
        .unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let c = profile();
        let s = selection();
        let first = open_local(&store, &c, &s, repo.clone()).unwrap();
        let mut other = c.clone();
        other.id = Uuid::new_v4();
        other.name = "Work".into();
        assert!(open_local(&store, &other, &s, repo.clone()).is_err());
        assert_eq!(open_local(&store, &c, &s, repo).unwrap().id, first.id);
    }
}

#[cfg(test)]
mod live_git_checks {
    use super::*;
    #[tokio::test]
    #[ignore = "Read-only remote Git access with the existing Personal and Work credentials and built native helper"]
    async fn saved_profiles_access_remote_git_without_fallback() {
        let live = Store::open(
            PathBuf::from(std::env::var_os("APPDATA").unwrap())
                .join("org.cloudcode.rust.preview/profile-v1"),
        )
        .unwrap();
        let forge = crate::forge::Forge::open(live.root()).unwrap();
        let exe = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target/debug/cloudcode-rust-preview.exe");
        let temp = tempfile::tempdir().unwrap();
        for name in ["Personal", "Work"] {
            let profile = forge
                .list()
                .unwrap()
                .into_iter()
                .find(|p| p.name == name)
                .expect("Named profile required");
            let profile = forge
                .status(profile.id)
                .await
                .expect("Named account validation");
            let repository = if name == "Work" {
                std::env::var("CLOUDCODE_TEST_GITHUB_REPOSITORY")
                    .expect("Set CLOUDCODE_TEST_GITHUB_REPOSITORY")
            } else {
                let result = forge
                    .read(profile.id, "repositories", "", 0, 1)
                    .await
                    .unwrap();
                result["items"].as_array().unwrap().first().unwrap()["name"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            };
            let token = forge
                .credential(profile.id)
                .unwrap()
                .get_password()
                .expect("Exact profile credential");
            let bridge = crate::git_credential::Bridge::new(
                profile.host.clone(),
                format!("{repository}.git"),
                profile.account.unwrap(),
                token.clone(),
            )
            .unwrap();
            let helper = format!(
                "!'{}' --cloudcode-git-credential",
                git_path(&exe).replace("'", "'\"'\"'")
            );
            let mut command = base_command(temp.path(), &[]);
            command
                .args([
                    "-c",
                    "credential.helper=",
                    "-c",
                    &format!("credential.helper={helper}"),
                    "-c",
                    "credential.useHttpPath=true",
                    "-c",
                    "http.followRedirects=false",
                    "ls-remote",
                    "--heads",
                    &format!("https://{}/{repository}.git", profile.host),
                ])
                .env("CLOUDCODE_GIT_CHANNEL", &bridge.address)
                .env("CLOUDCODE_GIT_NONCE", &bridge.nonce);
            let result = crate::execution::run_limited(
                command,
                None,
                Arc::new(AtomicBool::new(false)),
                Arc::new(|_| {}),
                std::time::Duration::from_secs(45),
            )
            .unwrap();
            if result["exitCode"] != 0 {
                eprintln!(
                    "Git read diagnostic: {}",
                    result["output"]
                        .as_str()
                        .unwrap_or("")
                        .replace(&token, "[redacted]")
                );
            }
            assert_eq!(
                result["exitCode"], 0,
                "Selected profile failed read-only Git access"
            );
            eprintln!("{name}: read-only Git access passed without credential fallback");
        }
    }
    #[test]
    #[ignore = "Clones a small public repository into a disposable folder, then edits its README through the native store"]
    fn live_public_clone_and_native_edit() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let parent = temp.path().canonicalize().unwrap();
        let input = CloneSelection {
            repository: "octocat/Hello-World".into(),
            branch: "master".into(),
            folder: "hello".into(),
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let emit: crate::execution::Events = Arc::new(|_| {});
        let connection = crate::forge::Connection {
            id: Uuid::new_v4(),
            provider: "github".into(),
            host: "github.com".into(),
            name: "Public clone fixture".into(),
            account: Some("fixture".into()),
        };
        let workspace = clone_local(
            &store,
            &connection,
            &input,
            parent,
            "fixture".into(),
            "fixture-only-not-a-real-token".into(),
            cancel,
            emit,
        )
        .unwrap();
        let file = store.read_file(workspace.id, "README").unwrap();
        store
            .write_file(
                workspace.id,
                "README",
                "Local disposable edit",
                &file.fingerprint,
            )
            .unwrap();
        let status = inspect(&workspace.root).unwrap();
        assert!(status.dirty);
        assert_eq!(status.branch, "master");
    }
}

struct OperationDirectory(PathBuf);
impl Drop for OperationDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.0);
    }
}
fn supported_version(text: &str) -> bool {
    let Some(c) = regex::Regex::new(r"git version ([0-9]+)\.([0-9]+)")
        .unwrap()
        .captures(text)
    else {
        return false;
    };
    let major = c[1].parse::<u32>().unwrap_or(0);
    let minor = c[2].parse::<u32>().unwrap_or(0);
    major > 2 || (major == 2 && minor >= 20)
}
#[cfg(test)]
mod version_tests {
    use super::*;
    #[test]
    fn minimum_git_version() {
        assert!(supported_version("git version 2.55.0.windows.5"));
        assert!(!supported_version("git version 2.19.4"));
        assert!(!supported_version("unknown"));
    }
}
