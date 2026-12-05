use crate::{
    execution::{self, Target},
    forge::Connection,
    repository::CloneSelection,
};
use cloudcode_core::{Store, Uuid, Workspace};
use serde_json::{json, Value};
use std::{
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
pub(crate) static RECORDS: Mutex<()> = Mutex::new(());

fn read_bindings(file: &std::path::Path) -> execution::Result<serde_json::Map<String, Value>> {
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|_| "Invalid remote workspace metadata; original data preserved.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::Map::new()),
        Err(_) => Err("Cannot read remote workspace metadata.".into()),
    }
}

fn encode_bindings(entries: &serde_json::Map<String, Value>) -> execution::Result<Vec<u8>> {
    serde_json::to_vec(entries).map_err(|_| "Cannot encode remote workspace metadata.".into())
}

fn persist_bindings(file: &std::path::Path, bytes: &[u8]) -> execution::Result<()> {
    let temporary = file.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let result = std::fs::write(&temporary, bytes).and_then(|_| std::fs::rename(&temporary, file));
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
        return Err("Cannot persist remote workspace metadata.".into());
    }
    Ok(())
}

pub(crate) fn open_folder(
    store: &Store,
    name: &str,
    alias: String,
    root: String,
) -> execution::Result<Workspace> {
    let target = Target::Ssh {
        alias: alias.clone(),
        root: root.clone(),
        forwards: vec![],
    };
    let checked = crate::remote_ide::call(&target, "check", "", None, None)
        .map_err(|error| format!("Could not open the remote folder on {alias}: {error}"))?;
    if let Some(error) = checked["error"].as_str() {
        return Err(format!("{error} on {alias}: {root}"));
    }
    if checked["ok"] != true {
        return Err(format!("Could not verify the remote folder on {alias}."));
    }
    register_workspace(
        store,
        json!({"host":alias,"path":root,"remoteFolder":true}),
        Some(name),
    )
}
pub fn clone(
    store: &Store,
    profile: &Connection,
    input: &CloneSelection,
    target: &Target,
    cancel: Arc<AtomicBool>,
) -> Result<Workspace, String> {
    crate::repository::validate_selection(profile, input)?;
    execution::validate_target(target)?;
    let Target::Ssh { alias, root, .. } = target else {
        return Err("Select an active SSH terminal for remote cloning.".into());
    };
    let mut command = Command::new(execution::ssh_executable());
    command.args(execution::ssh_args(alias, false));
    command.arg(format!(
        "python3 -c {}",
        execution::quote(include_str!("remote_clone.py"))
    ));
    let request = json!({"root":root,"host":profile.host,"repository":input.repository,"branch":input.branch,"folder":input.folder});
    let result = execution::run_limited(
        command,
        Some(serde_json::to_vec(&request).map_err(|_| "Invalid clone request.")?),
        cancel.clone(),
        Arc::new(|_| {}),
        Duration::from_secs(320),
    )?;
    let output = result["output"].as_str().unwrap_or("");
    let response:Value=output.lines().rev().find_map(|line|serde_json::from_str::<Value>(line).ok()).ok_or("SSH clone did not return a result. Check Python 3 and SSH connectivity; partial files were preserved.")?;
    if result["exitCode"] != 0 {
        return Err(response["error"]
            .as_str()
            .unwrap_or("Remote clone failed; partial files were preserved.")
            .into());
    }
    let path = response["path"]
        .as_str()
        .ok_or("Remote clone returned no path.")?;
    if !path.starts_with('/')
        || !path.ends_with(&format!("/{}", input.folder))
        || path.len() > 4096
        || path.chars().any(char::is_control)
    {
        return Err("Remote clone returned an invalid path.".into());
    }
    if cancel.load(Ordering::SeqCst) {
        return Err("Clone cancelled; remote files were preserved.".into());
    }
    let binding = json!({"host":alias,"path":path,"remoteClone":true,"connectionId":profile.id,"forgeHost":profile.host,"provider":profile.provider,"repository":input.repository,"branch":input.branch});
    register_workspace(store, binding, None)
}

pub(crate) fn register_workspace(
    store: &Store,
    binding: Value,
    name: Option<&str>,
) -> crate::execution::Result<Workspace> {
    let _guard = RECORDS
        .lock()
        .map_err(|_| "Remote workspace metadata is busy.")?;
    let file = store.root().join("remote-workspaces.json");
    let mut entries = read_bindings(&file)?;
    let directory = store
        .root()
        .join("remote-repositories")
        .join(Uuid::new_v4().to_string());
    std::fs::create_dir_all(&directory)
        .map_err(|_| "Cannot create local workspace metadata directory.")?;
    let workspace = store.add_workspace(directory)?;
    let result = (|| {
        let workspace = match name {
            Some(name) => store.rename_workspace(workspace.id, name)?,
            None => workspace.clone(),
        };
        entries.insert(workspace.id.to_string(), binding);
        persist_bindings(&file, &encode_bindings(&entries)?)?;
        Ok(workspace)
    })();
    if result.is_err() {
        let _ = store.remove_workspace(workspace.id);
    }
    result
}

pub(crate) fn remove_workspace(store: &Store, workspace: Uuid) -> execution::Result<()> {
    let _guard = RECORDS
        .lock()
        .map_err(|_| "Remote workspace metadata is busy.")?;
    let workspaces = store.snapshot()?.workspaces;
    let exists = workspaces.iter().any(|entry| entry.id == workspace);
    if exists && workspaces.len() == 1 {
        return Err("Open another workspace before removing the last one.".into());
    }
    let file = store.root().join("remote-workspaces.json");
    let mut entries = read_bindings(&file)?;
    let staged = if entries.remove(&workspace.to_string()).is_some() {
        Some(encode_bindings(&entries)?)
    } else {
        None
    };
    if exists {
        store.remove_workspace(workspace)?;
    }
    if let Some(bytes) = staged {
        persist_bindings(&file, &bytes)
            .map_err(|_| "Could not clear the saved SSH binding. Retry removal.")?;
    }
    Ok(())
}

pub struct Monitor(pub Arc<AtomicBool>);
impl Drop for Monitor {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;
    #[test]
    #[ignore = "Uses an explicitly supplied disposable SSH folder and an isolated CloudCode profile"]
    fn ssh_workspace_remove_preserves_live_folder() {
        let alias = std::env::var("CLOUDCODE_TEST_SSH_ALIAS").unwrap();
        let root = std::env::var("CLOUDCODE_TEST_SSH_WORKSPACE").unwrap();
        assert!(
            root.starts_with("/private/tmp/cc-ssh-remove-")
                || root.starts_with("/tmp/cc-ssh-remove-")
        );
        let temporary = tempfile::tempdir().unwrap();
        let store = Store::open(temporary.path().join("profile")).unwrap();
        store.add_workspace(temporary.path().to_owned()).unwrap();
        let missing = open_folder(
            &store,
            "Missing path",
            alias.clone(),
            format!("{root}/absent"),
        )
        .unwrap_err();
        assert_eq!(
            missing,
            format!("Remote folder does not exist on {alias}: {root}/absent")
        );
        let workspace = open_folder(
            &store,
            "Disposable SSH removal",
            alias.clone(),
            root.clone(),
        )
        .unwrap();
        let target = crate::remote_ide::target(&store, workspace.id)
            .unwrap()
            .unwrap();
        let before = crate::remote_ide::call(&target, "read", "marker.txt", None, None).unwrap();
        remove_workspace(&store, workspace.id).unwrap();
        remove_workspace(&store, workspace.id).unwrap();
        let reopened = Store::open(store.root().to_owned()).unwrap();
        assert_eq!(reopened.snapshot().unwrap().workspaces.len(), 1);
        assert!(crate::legacy::bindings(&reopened)
            .unwrap()
            .get(workspace.id.to_string())
            .is_none());
        assert_eq!(
            crate::remote_ide::call(&target, "read", "marker.txt", None, None).unwrap(),
            before
        );
    }

    #[test]
    #[ignore = "Creates and removes a disposable clone on the explicitly selected trusted SSH host"]
    fn native_ssh_clone_registers_remote_workspace() {
        let alias = std::env::var("CLOUDCODE_TEST_SSH_ALIAS")
            .expect("Select a trusted SSH alias explicitly");
        let root = format!("/tmp/cloudcode-clone-verification-{}", Uuid::new_v4());
        let operation = |cleanup: bool| {
            let script="import json,pathlib,shutil,sys; r=json.load(sys.stdin); p=pathlib.Path(r['root']); assert p.is_absolute() and p.parent==pathlib.Path('/tmp') and p.name.startswith('cloudcode-clone-verification-') and not p.is_symlink(); shutil.rmtree(p) if r['cleanup'] else p.mkdir(); print(p.resolve())";
            let mut command = Command::new(execution::ssh_executable());
            command.args(execution::ssh_args(&alias, false));
            command.arg(format!("python3 -c {}", execution::quote(script)));
            execution::run_limited(
                command,
                Some(
                    json!({"root":root,"cleanup":cleanup})
                        .to_string()
                        .into_bytes(),
                ),
                Arc::new(AtomicBool::new(false)),
                Arc::new(|_| {}),
                Duration::from_secs(30),
            )
            .unwrap()
        };
        let created = operation(false);
        assert_eq!(created["exitCode"], 0);
        let resolved = created["output"].as_str().unwrap().trim().to_owned();
        let temporary = tempfile::tempdir().unwrap();
        let store = Store::open(temporary.path().join("profile")).unwrap();
        let profile = Connection {
            id: Uuid::new_v4(),
            provider: "github".into(),
            host: "github.com".into(),
            name: "Work fixture".into(),
            account: None,
        };
        let input = CloneSelection {
            repository: "octocat/Hello-World".into(),
            branch: "master".into(),
            folder: "repo".into(),
        };
        let target = Target::Ssh {
            alias: alias.clone(),
            root: root.clone(),
            forwards: vec![],
        };
        let result = clone(
            &store,
            &profile,
            &input,
            &target,
            Arc::new(AtomicBool::new(false)),
        );
        let collision = if result.is_ok() {
            Some(clone(
                &store,
                &profile,
                &input,
                &target,
                Arc::new(AtomicBool::new(false)),
            ))
        } else {
            None
        };
        let cleanup = operation(true);
        assert_eq!(cleanup["exitCode"], 0);
        let workspace = result.expect("Native SSH clone failed");
        assert!(collision.unwrap().is_err());
        let map = crate::legacy::bindings(&store).unwrap();
        let binding = &map[workspace.id.to_string()];
        assert_eq!(binding["connectionId"], profile.id.to_string());
        assert_eq!(binding["host"], alias);
        assert_eq!(binding["path"], format!("{resolved}/repo"));
        assert!(!workspace.root.join("README").exists());
        assert!(crate::legacy::guard(&store, workspace.id, &Target::Local).is_err());
    }
}
