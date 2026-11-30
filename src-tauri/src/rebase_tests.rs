use super::*;
struct Fixture {
    _temp: tempfile::TempDir,
    root: PathBuf,
    base: String,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repository with spaces");
        fs::create_dir(&root).unwrap();
        git(&root, &["init", "--initial-branch=main"]).unwrap();
        git(&root, &["config", "user.name", "Fixture"]).unwrap();
        git(&root, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        fs::write(root.join("base.txt"), "base").unwrap();
        git(&root, &["add", "base.txt"]).unwrap();
        git(&root, &["commit", "--no-gpg-sign", "-m", "Base"]).unwrap();
        let base: String = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().into();
        git(&root, &["update-ref", "refs/remotes/origin/main", &base]).unwrap();
        git(&root, &["checkout", "-b", "feature"]).unwrap();
        let result = Self {
            _temp: temp,
            root,
            base,
        };
        for i in 0..3 {
            result.commit(
                &format!("file{i}"),
                &format!("value{i}"),
                &format!("Commit {i}"),
            );
        }
        result
    }
    fn commit(&self, path: &str, value: &str, title: &str) {
        fs::write(self.root.join(path), value).unwrap();
        git(&self.root, &["add", "--", path]).unwrap();
        git(&self.root, &["commit", "--no-gpg-sign", "-m", title]).unwrap();
    }
    fn preview(&self) -> Value {
        inspect(&self.root, &self.base).unwrap()
    }
    fn steps(&self) -> Vec<Step> {
        self.preview()["commits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| Step {
                oid: c["oid"].as_str().unwrap().into(),
                action: "pick".into(),
                message: None,
            })
            .collect()
    }
}
#[test]
fn rejects_drop_exec_duplicates_missing_and_first_fixup() {
    let f = Fixture::new();
    let preview = f.preview();
    let good = f.steps();
    validate(&good, &preview["commits"]).unwrap();
    for action in ["drop", "exec", "fixup"] {
        let mut steps = good.clone();
        steps[0].action = action.into();
        assert!(validate(&steps, &preview["commits"]).is_err());
    }
    let mut duplicate = good.clone();
    duplicate[1].oid = duplicate[0].oid.clone();
    assert!(validate(&duplicate, &preview["commits"]).is_err());
    assert!(validate(&good[..2], &preview["commits"]).is_err());
    let mut reword = good;
    reword[0].action = "reword".into();
    assert!(validate(&reword, &preview["commits"]).is_err());
}
#[test]
fn blocks_published_tags_remote_commits_dirty_and_unknown_publication() {
    let f = Fixture::new();
    let original = git(&f.root, &["rev-parse", "HEAD"]).unwrap();
    git(
        &f.root,
        &[
            "update-ref",
            "refs/remotes/origin/published",
            original.trim(),
        ],
    )
    .unwrap();
    assert!(inspect(&f.root, &f.base).unwrap_err().contains("reachable"));
    git(
        &f.root,
        &["update-ref", "-d", "refs/remotes/origin/published"],
    )
    .unwrap();
    git(&f.root, &["tag", "published"]).unwrap();
    assert!(inspect(&f.root, &f.base).is_err());
    git(&f.root, &["tag", "-d", "published"]).unwrap();
    fs::write(f.root.join("untracked"), "keep").unwrap();
    assert!(inspect(&f.root, &f.base).unwrap_err().contains("stash"));
    fs::remove_file(f.root.join("untracked")).unwrap();
    git(&f.root, &["update-ref", "-d", "refs/remotes/origin/main"]).unwrap();
    assert!(inspect(&f.root, &f.base)
        .unwrap_err()
        .contains("cannot be established"));
}
#[test]
fn rejects_stale_preview_before_creating_recovery_or_rewriting() {
    let f = Fixture::new();
    let preview = f.preview();
    let steps = f.steps();
    let id = Uuid::new_v4();
    f.commit("extra", "change", "Extra");
    assert!(local(
        &f.root,
        "apply",
        id,
        &json!({"preview":preview,"steps":steps}),
        Arc::new(AtomicBool::new(false))
    )
    .unwrap_err()
    .contains("changed"));
    assert!(!op_dir(&f.root, id).unwrap().exists());
}
#[test]
#[ignore = "Requires built native rebase editor helper; no network or live publishing"]
fn native_rebase_editor_reorders_rewords_squashes_and_retains_recovery() {
    let f = Fixture::new();
    let preview = f.preview();
    let mut steps = f.steps();
    steps.swap(0, 1);
    steps[1].action = "reword".into();
    steps[1].message = Some("Reviewed title".into());
    steps[2].action = "squash".into();
    let id = Uuid::new_v4();
    let result = local(
        &f.root,
        "apply",
        id,
        &json!({"preview":preview,"steps":steps}),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    assert_eq!(result["status"], "completed", "{result}");
    assert_eq!(
        git(
            &f.root,
            &["rev-list", "--count", &format!("{}..HEAD", f.base)]
        )
        .unwrap()
        .trim(),
        "2"
    );
    assert!(git(&f.root, &["log", "--format=%s"])
        .unwrap()
        .contains("Reviewed title"));
    assert_eq!(
        git(
            &f.root,
            &["rev-parse", result["recoveryRef"].as_str().unwrap()]
        )
        .unwrap()
        .trim(),
        preview["head"].as_str().unwrap()
    );
}
#[test]
#[ignore = "Requires built native helper; conflict/abort fixture only"]
fn native_rebase_conflicts_tampered_exec_rejected_and_abort_preserves_original() {
    let f = Fixture::new();
    f.commit("same", "one", "One");
    f.commit("same", "two", "Two");
    let preview = f.preview();
    let mut steps = f.steps();
    let n = steps.len();
    steps.swap(n - 1, n - 2);
    let id = Uuid::new_v4();
    let result = local(
        &f.root,
        "apply",
        id,
        &json!({"preview":preview,"steps":steps}),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    assert_eq!(result["status"], "conflicts");
    let todo = marker(&f.root, "rebase-merge/git-rebase-todo").unwrap();
    let mut text = fs::read_to_string(&todo).unwrap();
    text.push_str("\nexec echo forbidden\n");
    fs::write(todo, text).unwrap();
    assert!(local(
        &f.root,
        "continue_preview",
        id,
        &Value::Null,
        Arc::new(AtomicBool::new(false))
    )
    .is_err());
    let approved = local(
        &f.root,
        "abort_preview",
        id,
        &Value::Null,
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let result = local(
        &f.root,
        "abort",
        id,
        &approved,
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    assert_eq!(result["status"], "aborted");
    assert_eq!(
        git(&f.root, &["rev-parse", "HEAD"]).unwrap().trim(),
        preview["head"].as_str().unwrap()
    );
}

#[test]
#[ignore = "Requires built native helper; updated-target fixture only"]
fn native_rebase_moves_unpublished_commits_onto_updated_target() {
    let f = Fixture::new();
    git(&f.root, &["checkout", "main"]).unwrap();
    f.commit("upstream", "updated", "Upstream");
    let target = git(&f.root, &["rev-parse", "HEAD"]).unwrap();
    git(
        &f.root,
        &["update-ref", "refs/remotes/origin/main", target.trim()],
    )
    .unwrap();
    git(&f.root, &["checkout", "feature"]).unwrap();
    let preview = inspect(&f.root, "main").unwrap();
    assert_eq!(preview["onto"], target.trim());
    let steps = f.steps();
    let result = local(
        &f.root,
        "apply",
        Uuid::new_v4(),
        &json!({"preview":preview,"steps":steps}),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    assert_eq!(result["status"], "completed");
    assert!(f.root.join("upstream").exists());
    git(
        &f.root,
        &["merge-base", "--is-ancestor", target.trim(), "HEAD"],
    )
    .unwrap();
}
