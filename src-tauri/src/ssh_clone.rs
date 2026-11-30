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
    let _guard = RECORDS
        .lock()
        .map_err(|_| "Remote workspace metadata is busy.")?;
    let directory = store
        .root()
        .join("remote-repositories")
        .join(Uuid::new_v4().to_string());
    std::fs::create_dir_all(&directory)
        .map_err(|_| "Clone succeeded remotely but metadata could not be saved.")?;
    let workspace = store.add_workspace(directory)?;
    let binding = json!({"host":alias,"path":path,"remoteClone":true,"connectionId":profile.id,"forgeHost":profile.host,"provider":profile.provider,"repository":input.repository,"branch":input.branch});
    let file = store.root().join("remote-workspaces.json");
    let mut map: Value = if file.exists() {
        serde_json::from_slice(
            &std::fs::read(&file).map_err(|_| "Cannot read remote workspace metadata.")?,
        )
        .map_err(|_| "Invalid remote workspace metadata; original data preserved.")?
    } else {
        json!({})
    };
    map.as_object_mut()
        .ok_or("Invalid remote workspace metadata.")?
        .insert(workspace.id.to_string(), binding);
    let temp = store
        .root()
        .join(format!("remote-workspaces-{}.tmp", Uuid::new_v4()));
    std::fs::write(
        &temp,
        serde_json::to_vec(&map).map_err(|_| "Invalid remote workspace metadata.")?,
    )
    .map_err(|_| "Cannot persist remote workspace metadata.")?;
    std::fs::rename(temp, file)
        .map_err(|_| "Remote clone exists but metadata could not be committed.")?;
    Ok(workspace)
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
