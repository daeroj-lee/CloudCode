use crate::execution::{Result, Target};
use cloudcode_core::{Store, Uuid};
use serde_json::{json, Value};
pub fn bindings(store: &Store) -> Result<Value> {
    let mut merged = json!({});
    let path = store.root().join("legacy-import.json");
    if path.exists() {
        if std::fs::metadata(&path).map_err(|e| e.to_string())?.len() > 4 * 1024 * 1024 {
            return Err("Import metadata exceeds its limit.".into());
        }
        let report: Value =
            serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
                .map_err(|_| "Invalid import metadata.")?;
        merged = report.get("sshWorkspaces").cloned().unwrap_or(json!({}));
    }
    let file = store.root().join("remote-workspaces.json");
    if file.exists() {
        if std::fs::metadata(&file).map_err(|e| e.to_string())?.len() > 4 * 1024 * 1024 {
            return Err("Remote workspace metadata exceeds its limit.".into());
        }
        let additional: Value =
            serde_json::from_slice(&std::fs::read(file).map_err(|e| e.to_string())?)
                .map_err(|_| "Invalid remote workspace metadata.")?;
        for (key, value) in additional
            .as_object()
            .ok_or("Invalid remote workspace map.")?
        {
            Uuid::parse_str(key).map_err(|_| "Invalid remote workspace ID.")?;
            merged
                .as_object_mut()
                .ok_or("Invalid import map.")?
                .insert(key.clone(), value.clone());
        }
    }
    Ok(merged)
}

pub fn guard(store: &Store, workspace: Uuid, target: &Target) -> Result<()> {
    let bindings = bindings(store)?;
    if bindings.get(workspace.to_string()).is_none()
        && store
            .resolve(workspace, "", false)?
            .starts_with(store.root().join("remote-repositories"))
    {
        return Err("This remote repository's metadata is incomplete. Local execution is blocked; recover its SSH binding first.".into());
    }
    if let Some(binding) = bindings.get(workspace.to_string()) {
        let host = binding["host"]
            .as_str()
            .ok_or("Imported SSH host metadata is invalid.")?;
        if (binding["remoteClone"] == true || binding["remoteFolder"] == true)
            && !matches!(target,Target::Ssh{alias,root,..} if alias==host && Some(root.as_str())==binding["path"].as_str())
        {
            return Err("This cloned workspace is bound to its exact SSH host and repository path. Reconnect that target; local execution is blocked.".into());
        }
        if !matches!(target, Target::Ssh{alias,..} if alias==host) {
            return Err(format!("This imported workspace belongs to SSH host {host}. Connect its native SSH terminal with an absolute remote directory before running the agent. Imported files are local reference copies, not the remote filesystem."));
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn imported_remote_workspaces_never_execute_locally_or_on_another_host() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("project");
        std::fs::create_dir(&folder).unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let workspace = store.add_workspace(folder).unwrap();
        std::fs::write(
            store.root().join("legacy-import.json"),
            json!({"sshWorkspaces":{workspace.id.to_string():{"host":"mini","path":"~/project"}}})
                .to_string(),
        )
        .unwrap();
        assert!(guard(&store, workspace.id, &Target::Local).is_err());
        assert!(guard(
            &store,
            workspace.id,
            &Target::Ssh {
                alias: "other".into(),
                root: "/project".into(),
                forwards: vec![]
            }
        )
        .is_err());
        assert!(guard(
            &store,
            workspace.id,
            &Target::Ssh {
                alias: "mini".into(),
                root: "/project".into(),
                forwards: vec![]
            }
        )
        .is_ok());
    }
}

#[cfg(test)]
mod clone_binding_tests {
    use super::*;
    #[test]
    fn cloned_remote_workspace_rejects_local_wrong_host_and_wrong_root() {
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("remote");
        std::fs::create_dir(&directory).unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let workspace = store.add_workspace(directory).unwrap();
        std::fs::write(store.root().join("remote-workspaces.json"),json!({workspace.id.to_string():{"host":"mini","path":"/project/repo","remoteClone":true,"connectionId":Uuid::new_v4()}}).to_string()).unwrap();
        assert!(guard(&store, workspace.id, &Target::Local).is_err());
        for (host, root, valid) in [
            ("mini", "/project/repo", true),
            ("other", "/project/repo", false),
            ("mini", "/project/other", false),
        ] {
            assert_eq!(
                guard(
                    &store,
                    workspace.id,
                    &Target::Ssh {
                        alias: host.into(),
                        root: root.into(),
                        forwards: vec![]
                    }
                )
                .is_ok(),
                valid
            );
        }
    }
}
