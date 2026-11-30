use crate::execution::Result;
use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::{
    fs,
    path::{Path, PathBuf},
};
fn hash(path: &Path) -> Result<String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "Update file unavailable.")?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > 512 * 1024 * 1024
    {
        return Err("Unsafe update artifact.".into());
    }
    let mut file = fs::File::open(path).map_err(|_| "Cannot read update artifact.")?;
    let mut hasher = Sha256::new();
    let mut buffer = [0; 65536];
    let mut total = 0;
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|_| "Cannot read update artifact.")?;
        if count == 0 {
            break;
        }
        total += count;
        if total > 512 * 1024 * 1024 {
            return Err("Unsafe update artifact.".into());
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Recovery {
    install: PathBuf,
    backup: PathBuf,
    staged: PathBuf,
    expected: String,
    original: String,
    healthy: bool,
    owner_pid: u32,
}
pub fn recover(install: &Path) -> Result<()> {
    let parent = install
        .parent()
        .ok_or("Invalid installation directory.")?
        .canonicalize()
        .map_err(|_| "Installation directory unavailable.")?;
    let install = parent.join(install.file_name().ok_or("Invalid executable name.")?);
    let lock = parent.join(".cloudcode-update.lock");
    let metadata = fs::symlink_metadata(&lock).map_err(|_| "No pending native recovery.")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 16384 {
        return Err("Invalid recovery journal; files preserved.".into());
    }
    let record: Recovery =
        serde_json::from_slice(&fs::read(&lock).map_err(|_| "Cannot read recovery journal.")?)
            .map_err(|_| "Invalid recovery journal; files preserved.")?;
    let managed = |path: &Path, prefix: &str| {
        path.parent() == Some(parent.as_path())
            && path
                .file_name()
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.starts_with(prefix) && v.ends_with(".exe"))
    };
    if owner_active(record.owner_pid) {
        return Err("The native update helper is still active; recovery was not started.".into());
    }
    if record.install != install
        || !managed(&record.backup, ".cloudcode-previous-")
        || !managed(&record.staged, ".cloudcode-next-")
    {
        return Err(
            "Recovery paths are outside the reviewed installation; files preserved.".into(),
        );
    }
    if record.healthy && hash(&install).ok().as_deref() == Some(&record.expected) {
        fs::remove_file(&lock).map_err(|_| "Cannot complete healthy update recovery.")?;
        return Ok(());
    }
    if record.backup.exists() {
        if hash(&record.backup)? != record.original {
            return Err("Previous executable changed; recovery stopped.".into());
        }
        if install.exists() {
            if hash(&install)? != record.expected {
                return Err("Current executable changed; recovery stopped.".into());
            }
            fs::remove_file(&install)
                .map_err(|_| "Candidate is running; close it before recovery.")?;
        }
        fs::rename(&record.backup, &install)
            .map_err(|_| "Cannot restore previous executable; recovery evidence retained.")?;
    }
    if hash(&install)? != record.original {
        return Err(
            "Previous executable could not be verified; recovery evidence retained.".into(),
        );
    }
    if record.staged.exists() && hash(&record.staged).ok().as_deref() == Some(&record.expected) {
        let _ = fs::remove_file(&record.staged);
    }
    fs::remove_file(&lock).map_err(|_| "Executable restored but recovery lock remains.")?;
    Ok(())
}
#[cfg(windows)]
fn owner_active(pid: u32) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER},
        System::Threading::*,
    };
    if pid == 0 {
        return false;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return GetLastError() != ERROR_INVALID_PARAMETER;
        }
        let running = WaitForSingleObject(handle, 0) != 0;
        CloseHandle(handle);
        running
    }
}
#[cfg(not(windows))]
fn owner_active(pid: u32) -> bool {
    pid != 0
}
pub struct Transaction {
    install: PathBuf,
    candidate: PathBuf,
    backup: PathBuf,
    staged: PathBuf,
    lock: PathBuf,
    expected: String,
    original: String,
}
impl Transaction {
    pub fn prepare(install: &Path, candidate: &Path, expected: &str) -> Result<Self> {
        if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid verified artifact hash.".into());
        }
        let install = install
            .canonicalize()
            .map_err(|_| "Installed executable unavailable.")?;
        let candidate = candidate
            .canonicalize()
            .map_err(|_| "Candidate unavailable.")?;
        if install == candidate || hash(&candidate)? != expected {
            return Err("Candidate does not match verified bytes.".into());
        }
        let original = hash(&install)?;
        let parent = install.parent().ok_or("Invalid installation directory.")?;
        let lock = parent.join(".cloudcode-update.lock");
        let guard = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock)
            .map_err(|_| "Another update or recovery is pending. No lock was removed.")?;
        drop(guard);
        let identity = Uuid::new_v4();
        let backup = parent.join(format!(".cloudcode-previous-{identity}.exe"));
        let staged = parent.join(format!(".cloudcode-next-{identity}.exe"));
        if fs::copy(&candidate, &staged).is_err() || hash(&staged).ok().as_deref() != Some(expected)
        {
            let _ = fs::remove_file(&staged);
            let _ = fs::remove_file(&lock);
            return Err("Cannot stage verified update; installation unchanged.".into());
        }
        let record = Recovery {
            install: install.clone(),
            backup: backup.clone(),
            staged: staged.clone(),
            expected: expected.into(),
            original: original.clone(),
            healthy: false,
            owner_pid: std::process::id(),
        };
        if let Err(error) = save_journal(&lock, &record) {
            let _ = fs::remove_file(&staged);
            let _ = fs::remove_file(&lock);
            return Err(error);
        }
        Ok(Self {
            install,
            candidate,
            backup,
            staged,
            lock,
            expected: expected.into(),
            original,
        })
    }
    pub fn activate(mut self, health: impl FnOnce(&Path) -> Result<()>) -> Result<PathBuf> {
        if hash(&self.install)? != self.original
            || hash(&self.candidate)? != self.expected
            || hash(&self.staged)? != self.expected
        {
            return Err("Installation or candidate changed after review; update cancelled.".into());
        }
        fs::rename(&self.install, &self.backup).map_err(|_| {
            "Installed executable is locked; close the app and retry. Installation unchanged."
        })?;
        if fs::rename(&self.staged, &self.install).is_err() {
            return self.restore("Candidate activation failed");
        }
        if health(&self.install).is_err() {
            return self.restore("Candidate startup health failed");
        }
        if hash(&self.install)? != self.expected {
            return self.restore("Installed bytes changed during startup");
        }
        save_journal(
            &self.lock,
            &Recovery {
                install: self.install.clone(),
                backup: self.backup.clone(),
                staged: self.staged.clone(),
                expected: self.expected.clone(),
                original: self.original.clone(),
                healthy: true,
                owner_pid: std::process::id(),
            },
        )?;
        let _ = fs::remove_file(&self.lock);
        self.lock = PathBuf::new();
        Ok(self.backup.clone())
    }
    fn restore(&mut self, reason: &str) -> Result<PathBuf> {
        let failed = self
            .install
            .with_file_name(format!(".cloudcode-failed-{}.exe", Uuid::new_v4()));
        if self.install.exists() && fs::rename(&self.install, &failed).is_err() {
            return Err(format!("{reason}. Candidate is still locked; original backup retained at {} and recovery lock retained.",self.backup.display()));
        }
        if fs::rename(&self.backup, &self.install).is_err() {
            return Err(format!("{reason}. Automatic restore failed; original backup retained at {} and recovery lock retained.",self.backup.display()));
        }
        if hash(&self.install)? != self.original {
            return Err("Rollback verification failed; recovery lock retained.".into());
        }
        let _ = fs::remove_file(&failed);
        let _ = fs::remove_file(&self.lock);
        self.lock = PathBuf::new();
        Err(format!(
            "{reason}. Previous executable restored; user data unchanged."
        ))
    }
}
fn save_journal(path: &Path, record: &Recovery) -> Result<()> {
    let bytes = serde_json::to_vec(record).map_err(|_| "Cannot encode native recovery journal.")?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(path)
        .map_err(|_| "Cannot open native recovery journal.")?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "Cannot flush native recovery journal.")?;
    Ok(())
}
impl Drop for Transaction {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.staged);
        if !self.backup.exists() && !self.lock.as_os_str().is_empty() {
            let _ = fs::remove_file(&self.lock);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf, String) {
        let root = tempfile::tempdir().unwrap();
        let install = root.path().join("CloudCode.exe");
        let candidate = root.path().join("candidate.exe");
        fs::write(&install, b"old executable").unwrap();
        fs::write(&candidate, b"verified candidate").unwrap();
        let expected = hash(&candidate).unwrap();
        (root, install, candidate, expected)
    }
    #[test]
    fn success_retains_backup_and_preserves_data() {
        let (root, install, candidate, expected) = fixture();
        let settings = root.path().join("settings.json");
        fs::write(&settings, b"original preferences and animation settings").unwrap();
        let backup = Transaction::prepare(&install, &candidate, &expected)
            .unwrap()
            .activate(|_| Ok(()))
            .unwrap();
        assert_eq!(fs::read(&install).unwrap(), b"verified candidate");
        assert_eq!(fs::read(backup).unwrap(), b"old executable");
        assert_eq!(
            fs::read(settings).unwrap(),
            b"original preferences and animation settings"
        );
    }
    #[test]
    fn unhealthy_startup_restores_previous_executable() {
        let (_root, install, candidate, expected) = fixture();
        let error = Transaction::prepare(&install, &candidate, &expected)
            .unwrap()
            .activate(|_| Err("unhealthy".into()))
            .unwrap_err();
        assert!(error.contains("restored"));
        assert_eq!(fs::read(install).unwrap(), b"old executable");
    }
    #[test]
    fn interrupted_activation_can_restore_without_overwriting_changed_files() {
        let (_root, install, candidate, expected) = fixture();
        let transaction = Transaction::prepare(&install, &candidate, &expected).unwrap();
        fs::rename(&install, &transaction.backup).unwrap();
        fs::rename(&transaction.staged, &install).unwrap();
        let mut record: Recovery =
            serde_json::from_slice(&fs::read(&transaction.lock).unwrap()).unwrap();
        assert!(recover(&install).is_err());
        record.owner_pid = 0;
        save_journal(&transaction.lock, &record).unwrap();
        std::mem::forget(transaction);
        fs::write(&install, b"unrelated change").unwrap();
        assert!(recover(&install).is_err());
        fs::copy(&candidate, &install).unwrap();
        recover(&install).unwrap();
        assert_eq!(fs::read(install).unwrap(), b"old executable");
    }
    #[test]
    fn interrupted_before_activation_keeps_original() {
        let (_root, install, candidate, expected) = fixture();
        let transaction = Transaction::prepare(&install, &candidate, &expected).unwrap();
        let mut record: Recovery =
            serde_json::from_slice(&fs::read(&transaction.lock).unwrap()).unwrap();
        assert!(recover(&install).is_err());
        record.owner_pid = 0;
        save_journal(&transaction.lock, &record).unwrap();
        std::mem::forget(transaction);
        recover(&install).unwrap();
        assert_eq!(fs::read(install).unwrap(), b"old executable");
    }
    #[test]
    fn corrupt_changed_and_concurrent_candidates_are_rejected() {
        let (_root, install, candidate, expected) = fixture();
        assert!(Transaction::prepare(&install, &candidate, &"0".repeat(64)).is_err());
        let transaction = Transaction::prepare(&install, &candidate, &expected).unwrap();
        assert!(Transaction::prepare(&install, &candidate, &expected).is_err());
        fs::write(&candidate, b"changed").unwrap();
        assert!(transaction.activate(|_| Ok(())).is_err());
        assert_eq!(fs::read(install).unwrap(), b"old executable");
    }
}
