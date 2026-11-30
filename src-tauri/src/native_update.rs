use crate::execution::{self, Result};
use crate::update_transaction::Transaction;
use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
const CHECKS: [&str; 7] = [
    "application-verification",
    "rust-verification",
    "packaged-startup",
    "data-preservation",
    "rollback",
    "performance",
    "live-provider",
];
pub fn status(root: &Path) -> Result<Value> {
    let manifest: Value = serde_json::from_str(include_str!("../../rust-migration.json"))
        .map_err(|_| "Invalid embedded migration manifest.")?;
    let pending = manifest["pending"]
        .as_array()
        .ok_or("Invalid migration status.")?;
    let ready = manifest["productionReady"] == true && pending.is_empty();
    let proof = root.join("native-updates/verified.json");
    let checked = if ready {
        verify(root)
    } else {
        Err("Production migration checks still block replacement.".into())
    };
    let installed = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|p| p.join("Programs/CloudCode Local/CloudCode Local.exe"));
    let already = checked.as_ref().ok().is_some_and(|(_, expected)| {
        installed
            .as_ref()
            .is_some_and(|p| digest(p).ok().as_ref() == Some(expected))
    });
    let message = if already {
        "The verified build is already installed.".to_owned()
    } else {
        match &checked {
            Ok(_) => "A verified update is ready to install.".into(),
            Err(error) => error.clone(),
        }
    };
    use std::io::Read;
    let result_path = root.join("native-updates/last-result.json");
    let last_result = (|| -> Option<Value> {
        let metadata = fs::symlink_metadata(&result_path).ok()?;
        if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 16384 {
            return None;
        }
        let mut bytes = Vec::new();
        fs::File::open(result_path)
            .ok()?
            .take(16385)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > 16384 {
            return None;
        }
        let result: Value = serde_json::from_slice(&bytes).ok()?;
        match result["status"].as_str()? {
            "installed" => Some(json!({"status":"installed"})),
            "failed" => Some(
                json!({"status":"failed","error":execution::bounded(result["error"].as_str()?, 1000)}),
            ),
            _ => None,
        }
    })();
    Ok(
        json!({"lastResult":last_result,"version":env!("CARGO_PKG_VERSION"),"eligible":ready,"ready":checked.is_ok()&&!already,"alreadyInstalled":already,"remaining":pending,"proofPresent":proof.is_file(),"developmentBuild":cfg!(debug_assertions),"message":message}),
    )
}
fn digest(path: &Path) -> Result<String> {
    let info = fs::symlink_metadata(path).map_err(|_| "Verified update file missing.")?;
    if !info.is_file() || info.file_type().is_symlink() || info.len() > 512 * 1024 * 1024 {
        return Err("Unsafe verified update file.".into());
    }
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(|_| "Cannot read verified update file.")?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|_| "Cannot hash verified update file.")?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub fn verify(root: &Path) -> Result<(PathBuf, String)> {
    let manifest: Value = serde_json::from_str(include_str!("../../rust-migration.json"))
        .map_err(|_| "Invalid migration manifest.")?;
    if manifest["productionReady"] != true
        || manifest["pending"].as_array().is_none_or(|p| !p.is_empty())
    {
        return Err("Rust production gate is blocked; installation is disabled.".into());
    }
    if cfg!(debug_assertions) {
        return Err("Development builds cannot replace the installed application.".into());
    }
    let dir = root.join("native-updates");
    let file = dir.join("verified.json");
    if fs::metadata(&file)
        .map_err(|_| "No verified native candidate is available.")?
        .len()
        > 131072
    {
        return Err("Invalid update proof size.".into());
    }
    let proof: Value =
        serde_json::from_slice(&fs::read(file).map_err(|_| "Cannot read update proof.")?)
            .map_err(|_| "Invalid update proof.")?;
    validate_proof(&proof, now())?;
    let candidate = dir.join("candidate.exe");
    let expected = proof["candidateSha256"]
        .as_str()
        .ok_or("Candidate hash missing.")?
        .to_owned();
    if digest(&candidate)? != expected {
        return Err("Native candidate changed after verification.".into());
    }
    if proof["migrationSha256"]
        != format!(
            "{:x}",
            Sha256::digest(include_bytes!("../../rust-migration.json"))
        )
    {
        return Err("Update proof belongs to another migration state.".into());
    }
    Ok((candidate, expected))
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn validate_proof(proof: &Value, time: u64) -> Result<()> {
    if proof["scope"] != "rust-production"
        || proof["status"] != "passed"
        || CHECKS.iter().any(|c| proof["checks"][c] != "passed")
    {
        return Err("Mandatory production evidence is missing; preview checks cannot authorize installation.".into());
    }
    let created = proof["verifiedUnixSeconds"]
        .as_u64()
        .ok_or("Verification timestamp missing.")?;
    if created > time + 300 || time.saturating_sub(created) > 7 * 86400 {
        return Err("Production verification has expired.".into());
    }
    let hash = proof["candidateSha256"]
        .as_str()
        .ok_or("Missing candidate hash.")?;
    if hash.len() != 64 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid candidate hash.".into());
    }
    Ok(())
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Plan {
    install: PathBuf,
    candidate: PathBuf,
    expected: String,
    original: String,
    parent_pid: u32,
    nonce: Uuid,
    created: u64,
}
pub fn recover_installation() -> Result<()> {
    let local = PathBuf::from(
        std::env::var_os("LOCALAPPDATA").ok_or("Local application folder unavailable.")?,
    );
    let install = local.join("Programs/CloudCode Local/CloudCode Local.exe");
    crate::update_transaction::recover(&install)
}
fn cleanup_stale_artifacts(dir: &Path) {
    let Ok(directory) = dir.canonicalize() else {
        return;
    };
    let current = std::env::current_exe()
        .ok()
        .and_then(|path| path.canonicalize().ok());
    let Ok(entries) = fs::read_dir(&directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let file_nonce = name
            .strip_prefix("helper-")
            .and_then(|name| name.strip_suffix(".exe"))
            .or_else(|| {
                name.strip_prefix("plan-")
                    .and_then(|name| name.strip_suffix(".json"))
            });
        let folder_nonce = name.strip_prefix("health-");
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink()
            || !meta
                .modified()
                .ok()
                .and_then(|time| time.elapsed().ok())
                .is_some_and(|age| age > Duration::from_secs(600))
            || path.canonicalize().ok().as_ref() != Some(&path)
            || current.as_ref() == Some(&path)
        {
            continue;
        }
        if meta.is_file() && file_nonce.is_some_and(|nonce| Uuid::parse_str(nonce).is_ok()) {
            let _ = fs::remove_file(&path);
        } else if meta.is_dir() && folder_nonce.is_some_and(|nonce| Uuid::parse_str(nonce).is_ok())
        {
            let _ = fs::remove_dir_all(&path);
        }
    }
}
pub fn prepare(root: &Path) -> Result<PathBuf> {
    let (candidate, expected) = verify(root)?;
    let local = PathBuf::from(
        std::env::var_os("LOCALAPPDATA").ok_or("Local application folder unavailable.")?,
    );
    let legacy = local.join("Programs/CloudCode Local/CloudCode Local.exe");
    let install = if legacy.is_file() {
        legacy
    } else {
        std::env::current_exe().map_err(|_| "Cannot locate installed executable.")?
    };
    let install = install
        .canonicalize()
        .map_err(|_| "Installed executable missing.")?;
    let programs = local
        .join("Programs")
        .canonicalize()
        .map_err(|_| "User installation folder unavailable.")?;
    if !install.starts_with(programs) {
        return Err("Only the current user installation can be promoted; source/development folders are excluded.".into());
    }
    if digest(&install)? == expected {
        return Err("The verified build is already installed.".into());
    }
    let dir = root.join("native-updates");
    cleanup_stale_artifacts(&dir);
    let nonce = Uuid::new_v4();
    let helper = dir.join(format!("helper-{nonce}.exe"));
    let current = std::env::current_exe().map_err(|_| "Cannot locate updater executable.")?;
    fs::copy(&current, &helper).map_err(|_| "Cannot prepare native update helper.")?;
    if digest(&current)? != digest(&helper)? {
        return Err("Update helper verification failed.".into());
    }
    let plan = Plan {
        original: digest(&install)?,
        install,
        candidate,
        expected,
        parent_pid: std::process::id(),
        nonce,
        created: now(),
    };
    let path = dir.join(format!("plan-{nonce}.json"));
    fs::write(
        &path,
        serde_json::to_vec(&plan).map_err(|_| "Cannot encode update plan.")?,
    )
    .map_err(|_| "Cannot save update plan.")?;
    let mut cmd = Command::new(helper);
    cmd.arg("--cloudcode-native-update")
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    execution::hidden(&mut cmd);
    cmd.spawn()
        .map_err(|_| "Cannot start native update helper.")?;
    Ok(plan.install)
}
#[cfg(windows)]
fn wait_parent(pid: u32) -> Result<()> {
    use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::*};
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return Ok(());
        }
        let result = WaitForSingleObject(handle, 60000);
        CloseHandle(handle);
        if result != 0 {
            return Err("CloudCode did not close; installation was not changed.".into());
        }
    }
    Ok(())
}
#[cfg(not(windows))]
fn wait_parent(_pid: u32) -> Result<()> {
    Err("Native update helper is currently Windows-only.".into())
}
pub fn probe(executable: &Path, root: &Path) -> Result<()> {
    let nonce = Uuid::new_v4();
    let dir = root.join(format!("health-{nonce}"));
    fs::create_dir(&dir).map_err(|_| "Cannot create isolated startup profile.")?;
    let report = dir.join("health.json");
    let mut cmd = Command::new(executable);
    cmd.arg(format!("--rust-health={}", report.display()))
        .arg(format!("--native-update-nonce={nonce}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    execution::hidden(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|_| "Updated executable did not start.")?;
    let _group = execution::ProcessGroup::attach(&mut child)?;
    let start = Instant::now();
    let result = loop {
        if report.is_file() {
            let data: Value = serde_json::from_slice(
                &fs::read(&report).map_err(|_| "Cannot read startup health.")?,
            )
            .map_err(|_| "Invalid startup health report.")?;
            break if data["ok"] == true && data["healthNonce"] == nonce.to_string() {
                Ok(())
            } else {
                Err("Native startup health rejected the candidate.".into())
            };
        }
        if child
            .try_wait()
            .map_err(|_| "Cannot inspect candidate health process.")?
            .is_some()
            || start.elapsed() > Duration::from_secs(60)
        {
            break Err("Candidate startup did not complete.".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let _ = child.kill();
    let _ = child.wait();
    result
}
pub fn helper(path: &Path) -> Result<()> {
    let file = path
        .canonicalize()
        .map_err(|_| "Update plan unavailable.")?;
    let root = std::env::current_exe()
        .map_err(|_| "Cannot locate update helper.")?
        .parent()
        .ok_or("Invalid helper directory.")?
        .canonicalize()
        .map_err(|_| "Invalid helper directory.")?;
    if file.parent() != Some(root.as_path())
        || fs::metadata(&file)
            .map_err(|_| "Cannot inspect update plan.")?
            .len()
            > 16384
    {
        return Err("Update plan is outside its helper directory.".into());
    }
    let plan: Plan =
        serde_json::from_slice(&fs::read(&file).map_err(|_| "Cannot read update plan.")?)
            .map_err(|_| "Invalid update plan.")?;
    if now().saturating_sub(plan.created) > 300 || plan.created > now() + 30 {
        return Err("Update plan expired.".into());
    }
    let profile = root.parent().ok_or("Invalid update storage.")?;
    let (candidate, expected) = verify(profile)?;
    if candidate.canonicalize().ok() != plan.candidate.canonicalize().ok()
        || expected != plan.expected
        || digest(&plan.install)? != plan.original
    {
        return Err("Reviewed update inputs changed.".into());
    }
    wait_parent(plan.parent_pid)?;
    let local = PathBuf::from(
        std::env::var_os("LOCALAPPDATA").ok_or("Local application folder unavailable.")?,
    );
    let programs = local
        .join("Programs")
        .canonicalize()
        .map_err(|_| "User installation folder unavailable.")?;
    if !plan
        .install
        .canonicalize()
        .map_err(|_| "Installation missing.")?
        .starts_with(programs)
    {
        return Err("Update destination is outside the user installation.".into());
    }
    let result =
        Transaction::prepare(&plan.install, &plan.candidate, &plan.expected)?.activate(|exe| {
            probe(exe, &root)?;
            let mut cmd = Command::new(exe);
            execution::hidden(&mut cmd);
            cmd.spawn()
                .map_err(|_| "Normal application launch failed.".to_string())?;
            Ok(())
        });
    let record = match &result {
        Ok(backup) => json!({"status":"installed","backup":backup,"nonce":plan.nonce}),
        Err(error) => json!({"status":"failed","error":error,"nonce":plan.nonce}),
    };
    fs::write(
        root.join("last-result.json"),
        serde_json::to_vec(&record).map_err(|_| "Cannot encode promotion result.")?,
    )
    .map_err(|_| "Cannot save promotion result.")?;
    cleanup_stale_artifacts(&root);
    result?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn proof_requires_all_checks_and_fresh_identity() {
        let mut proof = json!({"scope":"rust-production","status":"passed","verifiedUnixSeconds":1000,"candidateSha256":"a".repeat(64),"checks":{}});
        assert!(validate_proof(&proof, 1000).is_err());
        for c in CHECKS {
            proof["checks"][c] = json!("passed");
        }
        assert!(validate_proof(&proof, 1000).is_ok());
        assert!(validate_proof(&proof, 1000000).is_err());
        proof["scope"] = json!("preview");
        assert!(validate_proof(&proof, 1000).is_err());
    }
    #[test]
    fn unfinished_migration_never_allows_native_install() {
        let temp = tempfile::tempdir().unwrap();
        assert!(verify(temp.path()).is_err());
        assert_eq!(status(temp.path()).unwrap()["ready"], false);
    }
    #[test]
    #[ignore = "Activates a failed executable only in a disposable installation and verifies rollback"]
    fn native_update_failed_image_restores_physical_executable() {
        let temp = tempfile::tempdir().unwrap();
        let exe =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("target/debug/cloudcode-rust-preview.exe");
        let install = temp.path().join("CloudCode.exe");
        let candidate = temp.path().join("candidate.exe");
        fs::copy(&exe, &install).unwrap();
        fs::write(&candidate, b"not a Windows executable").unwrap();
        let settings = temp.path().join("settings.json");
        fs::write(&settings, b"preserve preferences and animation selection").unwrap();
        let original = digest(&install).unwrap();
        let expected = digest(&candidate).unwrap();
        let error = Transaction::prepare(&install, &candidate, &expected)
            .unwrap()
            .activate(|path| probe(path, temp.path()))
            .unwrap_err();
        assert!(error.contains("restored"));
        assert_eq!(digest(&install).unwrap(), original);
        assert_eq!(
            fs::read(settings).unwrap(),
            b"preserve preferences and animation selection"
        );
        assert!(!temp.path().join(".cloudcode-update.lock").exists());
    }
    #[test]
    #[ignore = "Runs a real isolated startup probe of the built native executable"]
    fn native_update_startup_health_probe() {
        let temp = tempfile::tempdir().unwrap();
        let exe =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("target/debug/cloudcode-rust-preview.exe");
        probe(&exe, temp.path()).unwrap();
    }
}
