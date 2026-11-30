use crate::execution::{self, Result, Target};
use cloudcode_core::{Store, Uuid};
use serde_json::{json, Value};
use std::{
    process::Command,
    sync::{atomic::AtomicBool, Arc},
};
pub fn target(store: &Store, workspace: Uuid) -> Result<Option<Target>> {
    let bindings = crate::legacy::bindings(store)?;
    let Some(binding) = bindings.get(workspace.to_string()) else {
        crate::legacy::guard(store, workspace, &Target::Local)?;
        return Ok(None);
    };
    let target = Target::Ssh {
        alias: binding["host"]
            .as_str()
            .ok_or("SSH host binding missing")?
            .into(),
        root: binding["path"]
            .as_str()
            .ok_or("SSH root binding missing")?
            .into(),
        forwards: vec![],
    };
    execution::validate_target(&target)?;
    crate::legacy::guard(store, workspace, &target)?;
    Ok(Some(target))
}
pub fn call(
    target: &Target,
    operation: &str,
    path: &str,
    content: Option<&str>,
    expected: Option<&str>,
) -> Result<Value> {
    execution::validate_target(target)?;
    let Target::Ssh { alias, root, .. } = target else {
        return Err("Remote IDE requires an SSH binding".into());
    };
    let mut cmd = Command::new(execution::ssh_executable());
    cmd.args(execution::ssh_args(alias, false));
    cmd.arg(format!(
        "python3 -c {}",
        execution::quote(include_str!("remote_ide.py"))
    ));
    let input=serde_json::to_vec(&json!({"root":root,"operation":operation,"path":path,"content":content,"expected":expected})).map_err(|e|e.to_string())?;
    let output = crate::git_io::run(cmd, Some(input), Arc::new(AtomicBool::new(false)), 30)?;
    if output.code != 0 {
        return Err(format!(
            "Remote IDE operation failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| "Remote IDE returned invalid or oversized output".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn binding_selects_exact_host_and_root_without_local_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("project");
        std::fs::create_dir(&folder).unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let workspace = store.add_workspace(folder).unwrap();
        assert!(target(&store, workspace.id).unwrap().is_none());
        std::fs::write(store.root().join("remote-workspaces.json"),json!({workspace.id.to_string():{"host":"mini","path":"/company/project","remoteClone":true}}).to_string()).unwrap();
        let selected = target(&store, workspace.id).unwrap().unwrap();
        assert!(
            matches!(selected,Target::Ssh{alias,root,..} if alias=="mini"&&root=="/company/project")
        );
        std::fs::write(
            store.root().join("remote-workspaces.json"),
            json!({workspace.id.to_string():{"host":"mini","path":"~/unknown","remoteClone":true}})
                .to_string(),
        )
        .unwrap();
        assert!(target(&store, workspace.id).is_err());
    }
}
