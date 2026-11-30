use super::*;
use cloudcode_core::Workspace;
struct Fixture {
    _temp: tempfile::TempDir,
    store: Store,
    forge: Forge,
    workspace: Uuid,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repository with spaces");
        fs::create_dir(&root).unwrap();
        read(&root, &["init", "--initial-branch=main"]).unwrap();
        let store = Store::open(temp.path().join("profile")).unwrap();
        let workspace = store.add_workspace(root).unwrap().id;
        let forge = Forge::open(store.root()).unwrap();
        Self {
            _temp: temp,
            store,
            workspace,
            forge,
        }
    }
    fn root(&self) -> PathBuf {
        crate::execution::local_root(&self.store, self.workspace).unwrap()
    }
    fn request(action: &str) -> Request {
        Request {
            action: action.into(),
            ..Default::default()
        }
    }
    fn execute(&self, r: Request) -> Result<Value> {
        let p = prepare(&self.store, &self.forge, self.workspace, r)?;
        execute_local(
            &self.store,
            &self.forge,
            &p,
            Arc::new(AtomicBool::new(false)),
        )
    }
    fn initial(&self) {
        self.execute(Request {
            action: "identity".into(),
            name: Some("Fixture".into()),
            email: Some("fixture@example.invalid".into()),
            ..Default::default()
        })
        .unwrap();
        fs::write(self.root().join("file.txt"), "original\n").unwrap();
        self.execute(Request {
            action: "stage".into(),
            file: Some("file.txt".into()),
            ..Default::default()
        })
        .unwrap();
        self.execute(Request {
            action: "commit".into(),
            message: Some("Initial fixture".into()),
            ..Default::default()
        })
        .unwrap();
    }
}
#[test]
fn request_validation_rejects_unsafe_paths_and_arbitrary_actions() {
    for path in [
        "../secret",
        "/secret",
        "a\\b",
        ".git/config",
        ".cloudcode/worktrees/task",
        "--all",
    ] {
        assert!(Request {
            action: "stage".into(),
            file: Some(path.into()),
            ..Default::default()
        }
        .validate()
        .is_err());
    }
    assert!(Fixture::request("force_push").validate().is_err());
    assert!(Request {
        action: "checkout".into(),
        branch: Some("main;bad".into()),
        ..Default::default()
    }
    .validate()
    .is_err());
}
#[test]
fn stages_unstages_commits_and_checks_local_identity() {
    let f = Fixture::new();
    fs::write(f.root().join("file.txt"), "first").unwrap();
    let stage = Request {
        action: "stage".into(),
        file: Some("file.txt".into()),
        ..Default::default()
    };
    f.execute(stage.clone()).unwrap();
    assert!(f
        .execute(Request {
            action: "commit".into(),
            message: Some("No identity".into()),
            ..Default::default()
        })
        .unwrap_err()
        .contains("name and email"));
    f.execute(Request {
        action: "unstage".into(),
        ..stage
    })
    .unwrap();
    assert_eq!(files(&f.root()).unwrap()[0]["index"], "?");
    f.initial();
    assert!(files(&f.root()).unwrap().is_empty());
}
#[test]
fn stale_approval_rejects_content_changes_even_when_status_is_unchanged() {
    let f = Fixture::new();
    f.initial();
    fs::write(f.root().join("file.txt"), "one").unwrap();
    let p = prepare(
        &f.store,
        &f.forge,
        f.workspace,
        Request {
            action: "stage".into(),
            file: Some("file.txt".into()),
            ..Default::default()
        },
    )
    .unwrap();
    fs::write(f.root().join("file.txt"), "two").unwrap();
    assert!(
        execute_local(&f.store, &f.forge, &p, Arc::new(AtomicBool::new(false)))
            .unwrap_err()
            .contains("state changed")
    );
    assert!(read(&f.root(), &["diff", "--cached"]).unwrap().is_empty());
}
#[test]
fn dirty_checkout_is_blocked_and_stashes_are_retained() {
    let f = Fixture::new();
    f.initial();
    fs::write(f.root().join("file.txt"), "pending").unwrap();
    assert!(f
        .execute(Request {
            action: "branch".into(),
            branch: Some("feature".into()),
            ..Default::default()
        })
        .unwrap_err()
        .contains("dirty"));
    f.execute(Fixture::request("stash_save")).unwrap();
    let oid = read(&f.root(), &["stash", "list", "--format=%H"])
        .unwrap()
        .trim()
        .to_owned();
    f.execute(Request {
        action: "branch".into(),
        branch: Some("feature".into()),
        ..Default::default()
    })
    .unwrap();
    f.execute(Request {
        action: "stash_apply".into(),
        branch: Some(oid.clone()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(
        fs::read_to_string(f.root().join("file.txt")).unwrap(),
        "pending"
    );
    assert!(read(&f.root(), &["stash", "list", "--format=%H"])
        .unwrap()
        .contains(&oid));
}
#[test]
fn diff_pages_are_snapshot_bound() {
    let f = Fixture::new();
    f.initial();
    fs::write(
        f.root().join("file.txt"),
        (0..600).map(|i| format!("line{i}\n")).collect::<String>(),
    )
    .unwrap();
    let mut r = Request {
        action: "diff".into(),
        file: Some("file.txt".into()),
        line_start: Some(1),
        line_end: Some(100),
        ..Default::default()
    };
    let first = read_local(&f.store, &f.forge, f.workspace, &r).unwrap();
    assert!(first["output"].as_str().unwrap().contains(NOTICE));
    r.snapshot = Some(first["snapshot"].as_str().unwrap().into());
    r.line_start = Some(101);
    r.line_end = Some(200);
    assert_eq!(
        read_local(&f.store, &f.forge, f.workspace, &r).unwrap()["lineStart"],
        101
    );
    fs::write(f.root().join("file.txt"), "changed again").unwrap();
    assert!(read_local(&f.store, &f.forge, f.workspace, &r)
        .unwrap_err()
        .contains("Diff changed"));
}
#[test]
fn worktree_is_isolated_reopenable_and_cleanup_retains_branch() {
    let f = Fixture::new();
    f.initial();
    let result = f.execute(Fixture::request("worktree")).unwrap();
    let workspace: Workspace = serde_json::from_value(result["workspace"].clone()).unwrap();
    let task: Uuid = serde_json::from_value(result["task"]["id"].clone()).unwrap();
    let branch = result["task"]["branch"].as_str().unwrap().to_owned();
    assert!(files(&f.root()).unwrap().is_empty());
    let request = Request {
        action: "worktree_resume".into(),
        task_id: Some(task),
        ..Default::default()
    };
    assert!(f
        .execute(request.clone())
        .unwrap()
        .get("workspace")
        .is_some());
    fs::write(workspace.root.join("file.txt"), "worktree edit").unwrap();
    assert_eq!(
        fs::read_to_string(f.root().join("file.txt")).unwrap(),
        "original\n"
    );
    assert!(f
        .execute(Request {
            action: "worktree_cleanup".into(),
            ..request.clone()
        })
        .unwrap_err()
        .contains("uncommitted"));
    fs::write(workspace.root.join("file.txt"), "original\n").unwrap();
    f.execute(Request {
        action: "worktree_cleanup".into(),
        ..request
    })
    .unwrap();
    assert!(!workspace.root.exists());
    assert!(read(&f.root(), &["branch", "--list"])
        .unwrap()
        .contains(&branch));
}
#[test]
fn cancelled_worktree_does_not_run_and_restart_keeps_evidence() {
    let f = Fixture::new();
    f.initial();
    let p = prepare(
        &f.store,
        &f.forge,
        f.workspace,
        Fixture::request("worktree"),
    )
    .unwrap();
    set_task_state(&f.store, &p, "awaitingApproval").unwrap();
    assert!(execute_local(&f.store, &f.forge, &p, Arc::new(AtomicBool::new(true))).is_err());
    recover(&f.store).unwrap();
    let list = worktree_list(&f.store, f.workspace).unwrap();
    assert_eq!(list["worktrees"][0]["state"], "failed");
    assert!(!p.root.join(".cloudcode/worktrees").exists());
}
#[test]
fn binding_change_invalidates_approved_operation() {
    let f = Fixture::new();
    f.initial();
    let p = prepare(
        &f.store,
        &f.forge,
        f.workspace,
        Fixture::request("stash_save"),
    )
    .unwrap();
    atomic(
        &f.store
            .root()
            .join("repository-bindings")
            .join(format!("{}.json", f.workspace)),
        &json!({"connectionId":Uuid::new_v4()}),
    )
    .unwrap();
    assert!(
        execute_local(&f.store, &f.forge, &p, Arc::new(AtomicBool::new(false)))
            .unwrap_err()
            .contains("profile state changed")
    );
}
#[test]
fn networking_without_a_bound_profile_never_uses_default_credentials() {
    let f = Fixture::new();
    f.initial();
    assert!(f
        .execute(Fixture::request("fetch"))
        .unwrap_err()
        .contains("No default account"));
    for action in ["fetch", "pull", "push"] {
        let args = network_arguments(action, "https://example.invalid/repo.git", "main");
        assert!(!args.iter().any(|v| v.starts_with("--force")));
        if action == "pull" {
            assert!(args.iter().any(|v| v == "--ff-only"));
        }
    }
}

#[test]
fn untracked_binary_large_and_deleted_diffs_are_bounded() {
    let f = Fixture::new();
    f.initial();
    fs::write(f.root().join("new.txt"), "new content\n").unwrap();
    let request = |file: &str| Request {
        action: "diff".into(),
        file: Some(file.into()),
        ..Default::default()
    };
    assert!(
        read_local(&f.store, &f.forge, f.workspace, &request("new.txt")).unwrap()["output"]
            .as_str()
            .unwrap()
            .contains("+new content")
    );
    fs::write(f.root().join("binary.bin"), [0, 255, 1]).unwrap();
    assert_eq!(
        read_local(&f.store, &f.forge, f.workspace, &request("binary.bin")).unwrap()["binary"],
        true
    );
    fs::write(f.root().join("large.txt"), vec![b'x'; 3 * 1024 * 1024]).unwrap();
    assert_eq!(
        read_local(&f.store, &f.forge, f.workspace, &request("large.txt")).unwrap()["largeFile"],
        true
    );
    fs::remove_file(f.root().join("file.txt")).unwrap();
    assert!(
        read_local(&f.store, &f.forge, f.workspace, &request("file.txt")).unwrap()["output"]
            .as_str()
            .unwrap()
            .contains("-original")
    );
}
#[test]
fn registered_partial_worktree_can_be_recovered_without_replaying_creation() {
    let f = Fixture::new();
    f.initial();
    let p = prepare(
        &f.store,
        &f.forge,
        f.workspace,
        Fixture::request("worktree"),
    )
    .unwrap();
    set_task_state(&f.store, &p, "provisioning").unwrap();
    let id = p.request.task_id.unwrap();
    let parent = f.root().join(".cloudcode/worktrees");
    fs::create_dir_all(&parent).unwrap();
    let path = parent.join(id.to_string());
    let b = format!("cloudcode/task-{}", &id.to_string()[..8]);
    read(
        &f.root(),
        &["worktree", "add", "-b", &b, &git_path(&path), "HEAD"],
    )
    .unwrap();
    recover(&f.store).unwrap();
    let result = f
        .execute(Request {
            action: "worktree_resume".into(),
            task_id: Some(id),
            ..Default::default()
        })
        .unwrap();
    let workspace: Workspace = serde_json::from_value(result["workspace"].clone()).unwrap();
    assert_eq!(workspace.root, path.canonicalize().unwrap());
    assert_eq!(head(&path), head(&f.root()));
}
#[test]
fn cleanup_approval_is_invalidated_by_worktree_changes() {
    let f = Fixture::new();
    f.initial();
    let result = f.execute(Fixture::request("worktree")).unwrap();
    let id = serde_json::from_value(result["task"]["id"].clone()).unwrap();
    let workspace: Workspace = serde_json::from_value(result["workspace"].clone()).unwrap();
    let p = prepare(
        &f.store,
        &f.forge,
        f.workspace,
        Request {
            action: "worktree_cleanup".into(),
            task_id: Some(id),
            ..Default::default()
        },
    )
    .unwrap();
    fs::write(workspace.root.join("file.txt"), "edited after approval").unwrap();
    assert!(
        execute_local(&f.store, &f.forge, &p, Arc::new(AtomicBool::new(false)))
            .unwrap_err()
            .contains("state changed")
    );
    assert!(workspace.root.exists());
}
#[test]
fn personal_and_work_profiles_remain_exact_even_on_the_same_host() {
    let f = Fixture::new();
    f.initial();
    let personal = crate::forge::Connection {
        id: Uuid::new_v4(),
        name: "Personal".into(),
        host: "github.com".into(),
        provider: "github".into(),
        account: Some("person".into()),
    };
    let work = crate::forge::Connection {
        id: Uuid::new_v4(),
        name: "Work".into(),
        account: Some("company".into()),
        ..personal.clone()
    };
    fs::write(
        f.store.root().join("forge-connections.json"),
        serde_json::to_vec(&vec![personal.clone(), work.clone()]).unwrap(),
    )
    .unwrap();
    let forge = Forge::open(f.store.root()).unwrap();
    let bound = Some(json!({"connectionId":work.id,"provider":"github","host":"github.com"}));
    assert_eq!(profile(&forge, &bound).unwrap().unwrap().id, work.id);
    let ssh = Some(
        json!({"connectionId":work.id,"provider":"github","host":"mini","forgeHost":"github.com","remoteClone":true}),
    );
    assert_eq!(profile(&forge, &ssh).unwrap().unwrap().id, work.id);
    let wrong = Some(
        json!({"connectionId":work.id,"provider":"github","host":"mini","forgeHost":"evil.invalid","remoteClone":true}),
    );
    assert!(profile(&forge, &wrong).is_err());
    let absent =
        Some(json!({"connectionId":Uuid::new_v4(),"provider":"github","host":"github.com"}));
    assert!(profile(&forge, &absent)
        .err()
        .unwrap()
        .contains("another profile"));
}
#[test]
fn fast_forward_pull_and_push_reject_divergence_with_temporary_bare_remote() {
    let f = Fixture::new();
    f.initial();
    let bare = f._temp.path().join("bare.git");
    fs::create_dir(&bare).unwrap();
    read(&bare, &["init", "--bare"]).unwrap();
    let url = git_path(&bare);
    text(
        &f.root(),
        &network_arguments("push", &url, "main")
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let other = f._temp.path().join("other");
    let cloned = std::process::Command::new("git")
        .args(["clone", "--branch", "main", &url, &git_path(&other)])
        .output()
        .unwrap();
    assert!(cloned.status.success());
    read(&other, &["config", "user.name", "Fixture"]).unwrap();
    read(&other, &["config", "user.email", "fixture@example.invalid"]).unwrap();
    fs::write(other.join("remote.txt"), "remote").unwrap();
    read(&other, &["add", "remote.txt"]).unwrap();
    read(&other, &["commit", "--no-gpg-sign", "-m", "Remote change"]).unwrap();
    read(&other, &["push", "origin", "main"]).unwrap();
    let args = network_arguments("pull", &url, "main");
    text(
        &f.root(),
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    assert!(f.root().join("remote.txt").exists());
    fs::write(f.root().join("local.txt"), "local").unwrap();
    read(&f.root(), &["add", "local.txt"]).unwrap();
    read(
        &f.root(),
        &["commit", "--no-gpg-sign", "-m", "Local divergence"],
    )
    .unwrap();
    fs::write(other.join("remote.txt"), "next remote").unwrap();
    read(
        &other,
        &["commit", "--no-gpg-sign", "-am", "Remote divergence"],
    )
    .unwrap();
    read(&other, &["push", "origin", "main"]).unwrap();
    assert!(text(
        &f.root(),
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        Arc::new(AtomicBool::new(false))
    )
    .is_err());
    let args = network_arguments("push", &url, "main");
    assert!(text(
        &f.root(),
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        Arc::new(AtomicBool::new(false))
    )
    .is_err());
    assert!(f.root().join("local.txt").exists());
}

#[test]
fn malformed_task_evidence_does_not_block_runtime_startup() {
    let f = Fixture::new();
    let file = task_file(&f.store, Uuid::new_v4());
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "{broken json").unwrap();
    assert!(recover(&f.store).is_ok());
    assert_eq!(fs::read_to_string(file).unwrap(), "{broken json");
}
#[test]
fn missing_and_mismatched_worktrees_are_not_recreated_or_removed() {
    let f = Fixture::new();
    f.initial();
    let result = f.execute(Fixture::request("worktree")).unwrap();
    let id: Uuid = serde_json::from_value(result["task"]["id"].clone()).unwrap();
    let child: Workspace = serde_json::from_value(result["workspace"].clone()).unwrap();
    read(&child.root, &["checkout", "-b", "fixture/changed"]).unwrap();
    assert!(f
        .execute(Request {
            action: "worktree_resume".into(),
            task_id: Some(id),
            ..Default::default()
        })
        .is_err());
    assert!(child.root.exists());
    read(&f.root(), &["worktree", "remove", &git_path(&child.root)]).unwrap();
    assert!(f
        .execute(Request {
            action: "worktree_resume".into(),
            task_id: Some(id),
            ..Default::default()
        })
        .is_err());
    assert!(!child.root.exists());
}

#[test]
fn task_file_and_command_tools_use_worktree_without_changing_main_files() {
    let f = Fixture::new();
    f.initial();
    let result = f.execute(Fixture::request("worktree")).unwrap();
    let child: Workspace = serde_json::from_value(result["workspace"].clone()).unwrap();
    let stop = || Arc::new(AtomicBool::new(false));
    let events: crate::execution::Events = Arc::new(|_| {});
    let file = crate::agent::tool(
        &f.store,
        child.id,
        &Target::Local,
        "read_file",
        &json!({"path":"file.txt"}),
        true,
        stop(),
        events.clone(),
    )
    .unwrap();
    crate::agent::tool(
        &f.store,
        child.id,
        &Target::Local,
        "write_file",
        &json!({"path":"file.txt","content":"worktree-tool-marker","expected":file["fingerprint"]}),
        false,
        stop(),
        events.clone(),
    )
    .unwrap();
    let command = if cfg!(windows) {
        "Get-Content ./file.txt"
    } else {
        "cat ./file.txt"
    };
    let result = crate::agent::tool(
        &f.store,
        child.id,
        &Target::Local,
        "execute_command",
        &json!({"command":command}),
        false,
        stop(),
        events,
    )
    .unwrap();
    assert!(result["output"]
        .as_str()
        .unwrap()
        .contains("worktree-tool-marker"));
    assert_eq!(
        fs::read_to_string(f.root().join("file.txt")).unwrap(),
        "original\n"
    );
}

#[test]
fn cleanup_preserves_ignored_files_that_git_status_does_not_show() {
    let f = Fixture::new();
    f.initial();
    let result = f.execute(Fixture::request("worktree")).unwrap();
    let id = serde_json::from_value(result["task"]["id"].clone()).unwrap();
    let child: Workspace = serde_json::from_value(result["workspace"].clone()).unwrap();
    let exclude = common(&child.root).unwrap().join("info/exclude");
    let mut content = fs::read_to_string(&exclude).unwrap();
    content.push_str("\nprivate.tmp\n");
    fs::write(exclude, content).unwrap();
    fs::write(child.root.join("private.tmp"), "preserve").unwrap();
    assert!(files(&child.root).unwrap().is_empty());
    assert!(f
        .execute(Request {
            action: "worktree_cleanup".into(),
            task_id: Some(id),
            ..Default::default()
        })
        .unwrap_err()
        .contains("ignored files"));
    assert_eq!(
        fs::read_to_string(child.root.join("private.tmp")).unwrap(),
        "preserve"
    );
}
