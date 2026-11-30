use cloudcode_core::{Store, Uuid};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    sync::{Arc, Mutex},
};
type Result<T> = std::result::Result<T, String>;
pub struct Ide {
    store: Arc<Store>,
    settings: Mutex<BTreeMap<String, String>>,
}
impl Ide {
    pub fn open(store: Arc<Store>) -> Result<Self> {
        let file = store.root().join("ide-settings.json");
        let settings = match fs::read(file) {
            Ok(data) => serde_json::from_slice(&data)
                .map_err(|_| "IDE settings are invalid; original data was preserved.")?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e.to_string()),
        };
        Ok(Self {
            store,
            settings: Mutex::new(settings),
        })
    }
    pub fn snapshot(&self) -> Result<BTreeMap<String, String>> {
        Ok(self.settings.lock().map_err(|e| e.to_string())?.clone())
    }
    pub fn write(&self, key: String, value: Option<String>) -> Result<()> {
        if !key.starts_with("cloudcode-")
            || key.len() > 160
            || ["token", "api-key", "secret", "password"]
                .iter()
                .any(|s| key.to_lowercase().contains(s))
            || value.as_ref().is_some_and(|v| v.len() > 4 * 1024 * 1024)
        {
            return Err("Only bounded, non-secret IDE preferences may be stored here.".into());
        }
        let mut saved = self.settings.lock().map_err(|e| e.to_string())?;
        let mut next = saved.clone();
        if let Some(value) = value {
            next.insert(key, value);
        } else {
            next.remove(&key);
        }
        let bytes = serde_json::to_vec(&next).map_err(|e| e.to_string())?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err("IDE preference storage exceeded 8 MiB.".into());
        }
        let file = self.store.root().join("ide-settings.json");
        let temp = self
            .store
            .root()
            .join(format!("ide-settings-{}.tmp", Uuid::new_v4()));
        fs::write(&temp, bytes).map_err(|e| e.to_string())?;
        fs::rename(&temp, file).map_err(|e| {
            let _ = fs::remove_file(temp);
            e.to_string()
        })?;
        *saved = next;
        Ok(())
    }
    pub fn tree(&self, workspace: Uuid) -> Result<Value> {
        if let Some(target) = crate::remote_ide::target(&self.store, workspace)? {
            return crate::remote_ide::call(&target, "tree", "", None, None);
        }
        let mut pending = vec![String::new()];
        let mut entries = Vec::new();
        let mut truncated = false;
        while let Some(path) = pending.pop() {
            let page = self.store.directory(workspace, &path)?;
            truncated |= page.truncated;
            for entry in page.entries {
                if entries.len() >= 5000 {
                    truncated = true;
                    break;
                }
                let directory = entry.directory && !entry.symlink;
                let path = entry.relative_path;
                let size = self
                    .store
                    .resolve(workspace, &path, false)
                    .ok()
                    .and_then(|p| fs::metadata(p).ok())
                    .map(|m| m.len())
                    .unwrap_or(0);
                entries.push(json!({"path":path,"type":if directory{"directory"}else{"file"},"size":size,"symlink":entry.symlink}));
                if directory
                    && !entry.symlink
                    && !entry.name.eq_ignore_ascii_case("node_modules")
                    && !entry.name.eq_ignore_ascii_case(".git")
                    && !entry.name.eq_ignore_ascii_case("target")
                {
                    pending.push(path);
                }
            }
            if entries.len() >= 5000 {
                break;
            }
        }
        entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
        Ok(json!({"entries":entries,"truncated":truncated}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preference_boundary_rejects_secret_fields_and_preserves_values() {
        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(temp.path().join("profile")).unwrap());
        let ide = Ide::open(store.clone()).unwrap();
        ide.write("cloudcode-ui-theme".into(), Some("dark".into()))
            .unwrap();
        assert!(ide
            .write("cloudcode-api-key".into(), Some("not-saved".into()))
            .is_err());
        let restarted = Ide::open(store).unwrap();
        assert_eq!(restarted.snapshot().unwrap()["cloudcode-ui-theme"], "dark");
    }
}
