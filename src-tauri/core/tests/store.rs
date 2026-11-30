use cloudcode_core::{Store, Uuid};
use std::fs;
use tempfile::tempdir;

#[test]
fn isolated_profile_persists_preferences_and_workspace_identity() {
    let profile = tempdir().unwrap();
    let folder = tempdir().unwrap();
    let store = Store::open(profile.path().into()).unwrap();
    assert!(store.snapshot().unwrap().workspaces.is_empty());
    store.set_preference("theme", "dark").unwrap();
    assert!(store.set_preference("apiKey", "secret").is_err());
    let workspace = store.add_workspace(folder.path().into()).unwrap();
    assert_eq!(
        store.add_workspace(folder.path().into()).unwrap().id,
        workspace.id
    );
    drop(store);
    let restored = Store::open(profile.path().into())
        .unwrap()
        .snapshot()
        .unwrap();
    assert_eq!(restored.workspaces[0].id, workspace.id);
    assert_eq!(restored.preferences["theme"], "dark");
}

#[test]
fn paths_are_scoped_and_approved_saves_reject_changed_content() {
    let profile = tempdir().unwrap();
    let folder = tempdir().unwrap();
    fs::write(folder.path().join("example.txt"), "first").unwrap();
    let store = Store::open(profile.path().into()).unwrap();
    let workspace = store.add_workspace(folder.path().into()).unwrap();
    for path in [
        "../outside",
        "/absolute",
        "C:/Windows",
        "example.txt:stream",
        "bad\nname",
    ] {
        assert!(store.resolve(workspace.id, path, false).is_err(), "{path}");
    }
    let original = store.read_file(workspace.id, "example.txt").unwrap();
    store
        .write_file(workspace.id, "example.txt", "second", &original.fingerprint)
        .unwrap();
    assert!(store
        .write_file(
            workspace.id,
            "example.txt",
            "lost update",
            &original.fingerprint
        )
        .is_err());
    assert_eq!(
        fs::read_to_string(folder.path().join("example.txt")).unwrap(),
        "second"
    );
    assert!(store
        .write_file(workspace.id, ".", "bad", "missing")
        .is_err());
    assert!(store.read_file(Uuid::new_v4(), "example.txt").is_err());
}

#[test]
fn link_escapes_are_rejected() {
    let profile = tempdir().unwrap();
    let folder = tempdir().unwrap();
    let outside = tempdir().unwrap();
    fs::write(outside.path().join("secret.txt"), "outside").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside.path(), folder.path().join("escape")).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(outside.path(), folder.path().join("escape")).is_err() {
        let result = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(folder.path().join("escape"))
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "Could not create the junction fixture"
        );
    }
    let store = Store::open(profile.path().into()).unwrap();
    let workspace = store.add_workspace(folder.path().into()).unwrap();
    assert!(store.read_file(workspace.id, "escape/secret.txt").is_err());
    assert!(store
        .write_file(workspace.id, "escape/new.txt", "bad", "missing")
        .is_err());
    assert!(!outside.path().join("new.txt").exists());
}

#[test]
fn chat_pages_bound_renderer_history_and_preserve_the_archive() {
    let profile = tempdir().unwrap();
    let folder = tempdir().unwrap();
    let store = Store::open(profile.path().into()).unwrap();
    let workspace = store.add_workspace(folder.path().into()).unwrap();
    let chat = store.create_chat(workspace.id, "New chat").unwrap();
    for index in 0..350 {
        store
            .append_message(workspace.id, chat.id, &format!("Note {index}"))
            .unwrap();
    }
    let latest = store.chat_page(workspace.id, chat.id, None).unwrap();
    assert_eq!(latest.total, 350);
    assert_eq!(latest.offset, 250);
    assert_eq!(latest.messages.len(), 100);
    assert_eq!(latest.messages[99], "Note 349");
    let earlier = store.chat_page(workspace.id, chat.id, Some(0)).unwrap();
    assert_eq!(earlier.messages[0], "Note 0");
    store
        .rename_chat(workspace.id, chat.id, "Review notes")
        .unwrap();
    assert_eq!(
        store.list_chats(workspace.id).unwrap()[0].title,
        "Review notes"
    );
    assert!(store.chat_page(workspace.id, chat.id, Some(351)).is_err());
    drop(store);
    let restored = Store::open(profile.path().into()).unwrap();
    assert_eq!(
        restored
            .chat_page(workspace.id, chat.id, None)
            .unwrap()
            .total,
        350
    );
}

#[test]
fn corrupt_profiles_are_preserved_instead_of_silently_reset() {
    let profile = tempdir().unwrap();
    fs::write(profile.path().join("profile.json"), b"corrupt").unwrap();
    assert!(Store::open(profile.path().into()).is_err());
    assert_eq!(
        fs::read(profile.path().join("profile.json")).unwrap(),
        b"corrupt"
    );
}
