use crate::{
    execution::{self, Target},
    forge::{Connection, Forge},
    source_control::{self, Request},
};
use cloudcode_core::{Store, Uuid, Workspace};
use serde_json::{json, Value};
use std::{
    fs,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
type Result<T> = std::result::Result<T, String>;
use crate::ssh_clone::RECORDS;
#[derive(Clone)]
pub struct Prepared {
    pub workspace: Uuid,
    pub target: Target,
    pub request: Request,
    pub binding: Option<Value>,
    pub connection: Option<Connection>,
    pub snapshot: String,
    pub payload: Value,
    pub preview: Value,
    pub summary: String,
}
pub(crate) fn call(target: &Target, payload: &Value, cancel: Arc<AtomicBool>) -> Result<Value> {
    execution::validate_target(target)?;
    let Target::Ssh { alias, .. } = target else {
        return Err("Choose the exact repository's SSH terminal.".into());
    };
    let mut command = Command::new(execution::ssh_executable());
    let code = if payload["domain"] == "rebase" {
        format!(
            "{}\n{}",
            include_str!("remote_source.py")
                .split("\nif __name__")
                .next()
                .unwrap(),
            include_str!("remote_rebase.py")
        )
    } else {
        include_str!("remote_source.py").into()
    };
    let runner="import json,sys; x=json.load(sys.stdin); n={'__name__':'cloudcode_runner'}; exec(compile(x['code'],'<cloudcode>','exec'),n)\ntry: print(json.dumps(n['handle'](x['data'])))\nexcept Exception as e: print(json.dumps({'error':str(e) if isinstance(e,(ValueError,KeyError,FileNotFoundError)) else 'Remote operation failed; inspect preserved Git state'}));sys.exit(1)";
    command
        .args(execution::ssh_args(alias, false))
        .arg(format!("python3 -c {}", execution::quote(runner)));
    let result = crate::git_io::run(
        command,
        Some(
            serde_json::to_vec(&json!({"code":code,"data":payload}))
                .map_err(|_| "Invalid SSH request.")?,
        ),
        cancel,
        180,
    )?;
    let response:Value=serde_json::from_slice(&result.stdout).map_err(|_|"SSH Git returned invalid/oversized data. Check Python 3, Git and connectivity; existing files were preserved.")?;
    if result.code != 0 || response.get("error").is_some() {
        return Err(response["error"]
            .as_str()
            .unwrap_or("Remote operation failed; inspect Git state before retrying.")
            .chars()
            .take(2000)
            .collect());
    }
    Ok(response)
}
pub fn prepare(
    store: &Store,
    forge: &Forge,
    workspace: Uuid,
    target: Target,
    mut request: Request,
    cancel: Arc<AtomicBool>,
) -> Result<Prepared> {
    request.validate()?;
    crate::legacy::guard(store, workspace, &target)?;
    let Target::Ssh { root, alias, .. } = &target else {
        return Err("SSH repository requires an SSH terminal.".into());
    };
    let binding = source_control::binding(store, workspace)?;
    let connection = if binding
        .as_ref()
        .is_some_and(|b| b.get("connectionId").is_some())
    {
        source_control::profile(forge, &binding)?
    } else {
        None
    };
    if request.action == "worktree" {
        if request.task_id.is_none() {
            request.task_id = Some(Uuid::new_v4());
        }
        if source_control::task_file(store, request.task_id.unwrap()).exists() {
            return Err("Duplicate task ID; existing record preserved.".into());
        }
    }
    let mut remote_request =
        serde_json::to_value(&request).map_err(|_| "Invalid repository request.")?;
    let mut operation_root = root.clone();
    let mut stored = None;
    if ["worktree_resume", "worktree_cleanup"].contains(&request.action.as_str()) {
        let file = source_control::task_file(store, request.task_id.unwrap());
        if fs::metadata(&file)
            .map_err(|_| "Worktree task not found.")?
            .len()
            > 32768
        {
            return Err("Worktree record exceeds its limit.".into());
        }
        let record: Value =
            serde_json::from_slice(&fs::read(file).map_err(|_| "Cannot read worktree record.")?)
                .map_err(|_| "Invalid worktree record.")?;
        if record["executionHost"] != "ssh"
            || record["host"] != alias.as_str()
            || (record["workspaceId"] != workspace.to_string()
                && record["worktreeWorkspaceId"] != workspace.to_string())
        {
            return Err("Worktree belongs to another host/workspace.".into());
        }
        if record["connection"]
            != serde_json::to_value(&connection).map_err(|_| "Invalid account record.")?
        {
            return Err("The worktree's original connection/account changed. Another profile was not substituted.".into());
        }
        operation_root = record["repositoryRoot"]
            .as_str()
            .ok_or("Missing original remote root.")?
            .into();
        remote_request["action"] = json!(if request.action == "worktree_resume" {
            "worktree_verify"
        } else {
            "worktree_cleanup"
        });
        remote_request["managedRoot"] = record["path"].clone();
        remote_request["managedBranch"] = record["branch"].clone();
        stored = Some(record);
    }
    let wire_binding = connection.as_ref().and_then(|c| {
        binding
            .as_ref()
            .map(|b| json!({"forgeHost":c.host,"repository":b["repository"]}))
    });
    let payload = json!({"phase":"preview","root":operation_root,"contextRoot":root,"request":remote_request,"binding":wire_binding});
    let preview = call(&target, &payload, cancel)?;
    let snapshot = preview["snapshot"]
        .as_str()
        .ok_or("Remote preview returned no snapshot.")?
        .into();
    let profile = connection
        .as_ref()
        .map(|c| {
            format!(
                "{} · {} · {}",
                c.name,
                c.host,
                c.account.as_deref().unwrap_or("Sign-in required")
            )
        })
        .unwrap_or("Unbound remote repository; networking disabled".into());
    let summary=format!("{} on SSH host {}\nRepository: {}\nConnection: {}\nHEAD: {}\nBranch: {}\nFile: {}\nMessage: {}\nIdentity: {} <{}>\nAll network operations use SSH keys already configured on this remote host. Local tokens and the local SSH agent are never forwarded. That remote key may represent another account.\n{}",request.action,alias,root,profile,preview["head"].as_str().unwrap_or(""),request.branch.as_deref().unwrap_or(preview["branch"].as_str().unwrap_or("")),request.file.as_deref().unwrap_or("—"),request.message.as_deref().unwrap_or("—"),request.name.as_deref().unwrap_or(preview["authorName"].as_str().unwrap_or("")),request.email.as_deref().unwrap_or(preview["authorEmail"].as_str().unwrap_or("")),if request.action=="worktree_cleanup"{"Remove only this managed clean worktree. Its branch and chat evidence remain."}else if request.action=="abort"{"Discard pending merge/rebase resolution work. Saved stashes remain."}else{"Repository changes after this preview require a new approval."});
    let details = if request.action == "worktree" {
        let task = request.task_id.unwrap();
        format!(
            "\nProposed branch: cloudcode/task-{}\nManaged path: {}/.cloudcode/worktrees/{task}",
            &task.to_string()[..8],
            preview["root"].as_str().unwrap_or(root)
        )
    } else if let Some(record) = &stored {
        format!(
            "\nManaged task: {}\nWorktree: {}\nBranch: {}",
            record["id"], record["path"], record["branch"]
        )
    } else {
        String::new()
    };
    let summary = format!(
        "{summary}{details}\nRequested task branch: {}\nResolved base: {}",
        request.branch.as_deref().unwrap_or("default"),
        preview["baseCommit"]
    );
    let mut payload = payload;
    if let Some(record) = stored {
        payload["record"] = record;
    }
    Ok(Prepared {
        workspace,
        target,
        request,
        binding,
        connection,
        snapshot,
        payload,
        preview,
        summary,
    })
}
pub fn read(
    store: &Store,
    forge: &Forge,
    workspace: Uuid,
    target: Target,
    request: Request,
    cancel: Arc<AtomicBool>,
) -> Result<Value> {
    if request.action == "worktrees" {
        return source_control::worktree_list(store, workspace);
    }
    if source_control::mutation(&request.action) {
        return Err("This operation requires approval.".into());
    }
    let mut p = prepare(store, forge, workspace, target, request, cancel.clone())?;
    p.payload["phase"] = json!("read");
    let mut value = call(&p.target, &p.payload, cancel)?;
    value["connection"] = serde_json::to_value(p.connection).map_err(|_| "Invalid connection.")?;
    Ok(value)
}
pub fn task_state(store: &Store, p: &Prepared, state: &str) -> Result<()> {
    if p.request.action != "worktree" {
        return Ok(());
    }
    let Target::Ssh { alias, root, .. } = &p.target else {
        return Err("Invalid target.".into());
    };
    let id = p.request.task_id.unwrap();
    let file = source_control::task_file(store, id);
    let mut record = if file.exists() {
        serde_json::from_slice(&fs::read(&file).map_err(|_| "Cannot read worktree record.")?)
            .map_err(|_| "Invalid worktree record.")?
    } else {
        json!({"id":id,"workspaceId":p.workspace,"executionHost":"ssh","host":alias,"repositoryRoot":p.preview["root"],"sourceRoot":root,"commonDirectory":p.preview["common"],"baseCommit":p.preview["baseCommit"].as_str().unwrap_or(p.preview["head"].as_str().unwrap_or("")),"branch":p.request.branch.clone().unwrap_or_else(||format!("cloudcode/task-{}",&id.to_string()[..8])),"path":format!("{}/.cloudcode/worktrees/{id}",p.preview["root"].as_str().unwrap_or(root)),"binding":p.binding,"connection":p.connection})
    };
    record["state"] = json!(state);
    source_control::atomic(&file, &record)
}
fn register(store: &Store, p: &Prepared, path: &str, branch: &str) -> Result<Workspace> {
    let _lock = RECORDS
        .lock()
        .map_err(|_| "Remote workspace metadata is busy.")?;
    let Target::Ssh { alias, .. } = &p.target else {
        return Err("Invalid SSH target.".into());
    };
    let directory = store
        .root()
        .join("remote-repositories")
        .join(Uuid::new_v4().to_string());
    fs::create_dir_all(&directory)
        .map_err(|_| "Worktree exists but reference metadata could not be saved.")?;
    let workspace = store.add_workspace(directory)?;
    let workspace = store.rename_workspace(
        workspace.id,
        &format!("Task {}", &p.request.task_id.unwrap().to_string()[..8]),
    )?;
    let mut binding = p.binding.clone().unwrap_or(json!({}));
    binding["host"] = json!(alias);
    binding["path"] = json!(path);
    binding["remoteClone"] = json!(true);
    binding["branch"] = json!(branch);
    binding["worktreeTaskId"] = json!(p.request.task_id);
    let file = store.root().join("remote-workspaces.json");
    let mut map = if file.exists() {
        serde_json::from_slice::<Value>(
            &fs::read(&file).map_err(|_| "Cannot read remote metadata.")?,
        )
        .map_err(|_| "Invalid remote metadata; original preserved.")?
    } else {
        json!({})
    };
    map.as_object_mut()
        .ok_or("Invalid workspace map.")?
        .insert(workspace.id.to_string(), binding);
    source_control::atomic(&file, &map)?;
    Ok(workspace)
}
pub fn execute(
    store: &Store,
    forge: &Forge,
    p: &Prepared,
    cancel: Arc<AtomicBool>,
) -> Result<Value> {
    if source_control::binding(store, p.workspace)? != p.binding {
        return Err("Repository connection changed. Request a new approval.".into());
    }
    let actual = if p
        .binding
        .as_ref()
        .is_some_and(|b| b.get("connectionId").is_some())
    {
        source_control::profile(forge, &p.binding)?
    } else {
        None
    };
    if serde_json::to_value(&actual).ok() != serde_json::to_value(&p.connection).ok() {
        return Err("Connection/account changed; request a new approval.".into());
    }
    if p.request.action == "worktree" {
        task_state(store, p, "provisioning")?;
    }
    let mut payload = p.payload.clone();
    payload["phase"] = json!("execute");
    payload["snapshot"] = json!(p.snapshot);
    let mut result = call(&p.target, &payload, cancel.clone())?;
    if cancel.load(Ordering::SeqCst) {
        return Err(
            "Operation cancelled. Any remote changes and worktrees were preserved for inspection."
                .into(),
        );
    }
    if p.request.action == "worktree" {
        let path = result["path"]
            .as_str()
            .ok_or("Missing remote worktree path.")?;
        let branch = result["branch"].as_str().ok_or("Missing remote branch.")?;
        let workspace = register(store, p, path, branch)?;
        let file = source_control::task_file(store, p.request.task_id.unwrap());
        let mut record: Value = serde_json::from_slice(
            &fs::read(&file).map_err(|_| "Worktree exists but record unavailable.")?,
        )
        .map_err(|_| "Invalid worktree record.")?;
        record["path"] = json!(path);
        record["worktreeWorkspaceId"] = json!(workspace.id);
        record["state"] = json!("prepared");
        source_control::atomic(&file, &record)?;
        result["workspace"] = serde_json::to_value(workspace).map_err(|_| "Invalid workspace.")?;
    }
    if p.request.action == "worktree_resume" {
        let mut record = p.payload["record"].clone();
        let workspace = if let Some(id) = record["worktreeWorkspaceId"]
            .as_str()
            .and_then(|v| Uuid::parse_str(v).ok())
        {
            let expected = crate::legacy::bindings(store)?;
            let reference = &expected[id.to_string()];
            let Target::Ssh { alias, .. } = &p.target else {
                return Err("Invalid target.".into());
            };
            if reference["host"] != alias.as_str()
                || reference["path"] != record["path"]
                || reference.get("connectionId") != record["binding"].get("connectionId")
            {
                return Err(
                    "Remote worktree host/path/profile binding changed. No fallback was used."
                        .into(),
                );
            }
            store
                .snapshot()?
                .workspaces
                .into_iter()
                .find(|w| w.id == id)
                .ok_or("Remote workspace reference is missing; no path was guessed.")?
        } else {
            let workspace = register(
                store,
                p,
                result["path"].as_str().ok_or("Missing remote path.")?,
                record["branch"].as_str().ok_or("Missing branch.")?,
            )?;
            record["worktreeWorkspaceId"] = json!(workspace.id);
            workspace
        };
        record["state"] = json!("prepared");
        source_control::atomic(
            &source_control::task_file(store, p.request.task_id.unwrap()),
            &record,
        )?;
        result["workspace"] = serde_json::to_value(workspace).map_err(|_| "Invalid workspace.")?;
    }
    if p.request.action == "worktree_cleanup" {
        let mut record = p.payload["record"].clone();
        record["state"] = json!("cleaned");
        source_control::atomic(
            &source_control::task_file(store, p.request.task_id.unwrap()),
            &record,
        )?;
        if let Some(id) = record["worktreeWorkspaceId"]
            .as_str()
            .and_then(|v| Uuid::parse_str(v).ok())
        {
            store.remove_workspace(id)?;
            result["removedWorkspaceId"] = json!(id);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    const FIXTURE: &str = r#"import json,pathlib,subprocess,sys,shutil,uuid
x=json.load(sys.stdin);uid=str(uuid.UUID(x['id']));root=(pathlib.Path('/tmp')/('cloudcode-source-'+uid)).resolve()
if root.parent not in (pathlib.Path('/tmp'),pathlib.Path('/private/tmp')) or root.name!='cloudcode-source-'+uid: raise ValueError('Invalid test path')
if x['action']=='create':
 root.mkdir()
 def git(*args): subprocess.run(['git','-c','core.hooksPath=/dev/null','-C',str(root),*args],check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
 git('init','--initial-branch=main');git('config','user.name','CloudCode Fixture');git('config','user.email','fixture@example.invalid')
 (root/'file.txt').write_text('original\n');git('add','file.txt');git('commit','--no-gpg-sign','-m','Fixture')
elif x['action']=='edit':
 with (root/'file.txt').open('a') as file: file.write('fixture edit\n')
elif x['action']=='rebase_setup':
 def git(*args):return subprocess.run(['git','-c','core.hooksPath=/dev/null','-C',str(root),*args],check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE).stdout.decode().strip()
 base=git('rev-parse','HEAD');git('update-ref','refs/remotes/origin/main',base);git('checkout','-b','fixture/rebase')
 for i in range(2):
  (root/('file'+str(i))).write_text('value'+str(i));git('add','file'+str(i));git('commit','--no-gpg-sign','-m','Commit '+str(i))
elif x['action']=='cleanup': shutil.rmtree(root)
else: raise ValueError('Invalid fixture action')
print(json.dumps({'path':str(root)}))
"#;
    fn fixture(alias: &str, id: Uuid, action: &str) -> Result<Value> {
        let mut command = Command::new(execution::ssh_executable());
        command
            .args(execution::ssh_args(alias, false))
            .arg(format!("python3 -c {}", execution::quote(FIXTURE)));
        let result = crate::git_io::run(
            command,
            Some(json!({"id":id,"action":action}).to_string().into_bytes()),
            Arc::new(AtomicBool::new(false)),
            60,
        )?;
        if result.code != 0 {
            return Err("Disposable SSH fixture failed; no company repositories were used.".into());
        }
        serde_json::from_slice(&result.stdout).map_err(|_| "Invalid fixture response".into())
    }
    struct Cleanup(String, Uuid);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            if fixture(&self.0, self.1, "cleanup").is_err() {
                eprintln!(
                    "Disposable SSH test folder needs manual inspection: cloudcode-source-{}",
                    self.1
                );
            }
        }
    }
    #[test]
    #[ignore = "Live SSH test creates and removes only a UUID-named temporary fixture; no remote publishing"]
    fn live_ssh_source_control_and_worktrees() {
        let alias =
            std::env::var("CLOUDCODE_TEST_SSH_ALIAS").expect("Set CLOUDCODE_TEST_SSH_ALIAS");
        let id = Uuid::new_v4();
        let created = fixture(&alias, id, "create").unwrap();
        let _cleanup = Cleanup(alias.clone(), id);
        let root = created["path"].as_str().unwrap().to_owned();
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let directory = store.root().join("remote-repositories/fixture");
        fs::create_dir_all(&directory).unwrap();
        let workspace = store.add_workspace(directory).unwrap();
        let personal = Connection {
            id: Uuid::new_v4(),
            provider: "github".into(),
            host: "github.com".into(),
            name: "Personal".into(),
            account: Some("person-fixture".into()),
        };
        let work = Connection {
            id: Uuid::new_v4(),
            name: "Work".into(),
            account: Some("company-fixture".into()),
            ..personal.clone()
        };
        fs::write(
            store.root().join("forge-connections.json"),
            serde_json::to_vec(&vec![personal, work.clone()]).unwrap(),
        )
        .unwrap();
        let forge = Forge::open(store.root()).unwrap();
        source_control::atomic(&store.root().join("remote-workspaces.json"),&json!({workspace.id.to_string():{"host":alias,"path":root,"remoteClone":true,"forgeHost":"github.com","connectionId":work.id,"provider":"github","repository":"fixture/no-network","branch":"main"}})).unwrap();
        let target = Target::Ssh {
            alias: alias.clone(),
            root: root.clone(),
            forwards: vec![],
        };
        let stop = || Arc::new(AtomicBool::new(false));
        let request = |action: &str| Request {
            action: action.into(),
            ..Default::default()
        };
        let state = read(
            &store,
            &forge,
            workspace.id,
            target.clone(),
            request("status"),
            stop(),
        )
        .unwrap();
        assert_eq!(state["connection"]["name"], "Work");
        assert_eq!(state["branch"], "main");
        std::thread::scope(|scope| {
            let mut pending = vec![];
            for action in ["status", "branches", "stash_list"] {
                let target = target.clone();
                let store = &store;
                let forge = &forge;
                let workspace = workspace.id;
                pending.push(scope.spawn(move || {
                    read(
                        store,
                        forge,
                        workspace,
                        target,
                        Request {
                            action: action.into(),
                            ..Default::default()
                        },
                        Arc::new(AtomicBool::new(false)),
                    )
                }));
            }
            for job in pending {
                job.join().unwrap().unwrap();
            }
        });
        fixture(&alias, id, "edit").unwrap();
        let diff = read(
            &store,
            &forge,
            workspace.id,
            target.clone(),
            Request {
                action: "diff".into(),
                file: Some("file.txt".into()),
                ..Default::default()
            },
            stop(),
        )
        .unwrap();
        assert!(diff["output"].as_str().unwrap().contains("+fixture edit"));
        let run = |request: Request| {
            let p = prepare(
                &store,
                &forge,
                workspace.id,
                target.clone(),
                request,
                stop(),
            )
            .unwrap();
            task_state(&store, &p, "awaitingApproval").unwrap();
            execute(&store, &forge, &p, stop()).unwrap()
        };
        run(Request {
            action: "stage".into(),
            file: Some("file.txt".into()),
            ..Default::default()
        });
        run(Request {
            action: "commit".into(),
            message: Some("Fixture source control commit".into()),
            ..Default::default()
        });
        run(Request {
            action: "branch".into(),
            branch: Some("fixture/topic".into()),
            ..Default::default()
        });
        run(Request {
            action: "checkout".into(),
            branch: Some("main".into()),
            ..Default::default()
        });
        fixture(&alias, id, "edit").unwrap();
        run(Request {
            action: "stash_save".into(),
            message: Some("Fixture recovery".into()),
            ..Default::default()
        });
        let stash = read(
            &store,
            &forge,
            workspace.id,
            target.clone(),
            request("stash_list"),
            stop(),
        )
        .unwrap();
        let oid = stash["output"]
            .as_str()
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .to_owned();
        run(Request {
            action: "stash_apply".into(),
            branch: Some(oid),
            ..Default::default()
        });
        let p = prepare(
            &store,
            &forge,
            workspace.id,
            target.clone(),
            request("worktree"),
            stop(),
        )
        .unwrap();
        task_state(&store, &p, "awaitingApproval").unwrap();
        let task = p.request.task_id.unwrap();
        let result = execute(&store, &forge, &p, stop()).unwrap();
        let child: Workspace = serde_json::from_value(result["workspace"].clone()).unwrap();
        assert_eq!(
            source_control::binding(&store, child.id).unwrap().unwrap()["connectionId"],
            work.id.to_string()
        );
        run(Request {
            action: "worktree_resume".into(),
            task_id: Some(task),
            ..Default::default()
        });
        let child_binding = source_control::binding(&store, child.id).unwrap().unwrap();
        let child_target = Target::Ssh {
            alias: alias.clone(),
            root: child_binding["path"].as_str().unwrap().into(),
            forwards: vec![],
        };
        let child_state = read(
            &store,
            &forge,
            child.id,
            child_target.clone(),
            request("status"),
            stop(),
        )
        .unwrap();
        assert!(child_state["files"].as_array().unwrap().is_empty());
        assert_eq!(child_state["connection"]["name"], "Work");
        let emit: execution::Events = Arc::new(|_| {});
        let file = crate::agent::tool(
            &store,
            child.id,
            &child_target,
            "read_file",
            &json!({"path":"file.txt"}),
            true,
            stop(),
            emit.clone(),
        )
        .unwrap();
        let original = file["content"].as_str().unwrap().to_owned();
        let saved=crate::agent::tool(&store,child.id,&child_target,"write_file",&json!({"path":"file.txt","content":"remote-worktree-tool-marker\n","expected":file["fingerprint"]}),false,stop(),emit.clone()).unwrap();
        let command = crate::agent::tool(
            &store,
            child.id,
            &child_target,
            "execute_command",
            &json!({"command":"cat ./file.txt"}),
            false,
            stop(),
            emit.clone(),
        )
        .unwrap();
        assert!(command["output"]
            .as_str()
            .unwrap()
            .contains("remote-worktree-tool-marker"));
        crate::agent::tool(
            &store,
            child.id,
            &child_target,
            "write_file",
            &json!({"path":"file.txt","content":original,"expected":saved["fingerprint"]}),
            false,
            stop(),
            emit,
        )
        .unwrap();

        run(Request {
            action: "worktree_cleanup".into(),
            task_id: Some(task),
            ..Default::default()
        });
        let record = source_control::worktree_list(&store, workspace.id).unwrap();
        assert_eq!(record["worktrees"][0]["state"], "cleaned");
        eprintln!("Live SSH source control passed: remote status/diff, stage/commit, branches, retained stash, isolated worktree, exact Work binding, reopen and clean removal. No network pushes or live repository mutations.");
    }
    #[test]
    #[ignore = "Live SSH structured rebase in a disposable UUID-named repository; no publishing"]
    fn live_ssh_structured_rebase_preserves_recovery() {
        let alias =
            std::env::var("CLOUDCODE_TEST_SSH_ALIAS").expect("Set CLOUDCODE_TEST_SSH_ALIAS");
        let fixture_id = Uuid::new_v4();
        let created = fixture(&alias, fixture_id, "create").unwrap();
        let _cleanup = Cleanup(alias.clone(), fixture_id);
        fixture(&alias, fixture_id, "rebase_setup").unwrap();
        let root = created["path"].as_str().unwrap();
        let target = Target::Ssh {
            alias,
            root: root.into(),
            forwards: vec![],
        };
        let id = Uuid::new_v4();
        let stop = || Arc::new(AtomicBool::new(false));
        let preview=call(&target,&json!({"domain":"rebase","root":root,"action":"preview","id":id,"data":{"base":"main"}}),stop()).unwrap();
        let mut steps: Vec<Value> = preview["commits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| json!({"oid":c["oid"],"action":"pick","message":null}))
            .collect();
        steps.swap(0, 1);
        steps[1]["action"] = json!("reword");
        steps[1]["message"] = json!("Reviewed SSH title");
        let result=call(&target,&json!({"domain":"rebase","root":root,"action":"apply","id":id,"data":{"preview":preview,"steps":steps}}),stop()).unwrap();
        assert_eq!(result["status"], "completed", "{result}");
        assert_eq!(
            result["recoveryRef"],
            format!("refs/cloudcode/recovery/{id}")
        );
        eprintln!("Live SSH structured reorder/reword and retained recovery reference passed; no published history or company repository changed.");
    }
}
