use crate::{agent::Runtime, execution::Result};
use cloudcode_core::Store;
use serde_json::json;
use std::{io::Write, path::Path, sync::Arc};
pub fn check(report: &Path) -> Result<()> {
    if !report.is_absolute() || report.exists() {
        return Err("Use a new absolute data-check report path.".into());
    }
    let parent = report
        .parent()
        .ok_or("Data-check folder missing.")?
        .canonicalize()
        .map_err(|_| "Data-check folder missing.")?;
    let temp = std::env::temp_dir()
        .canonicalize()
        .map_err(|_| "Temporary folder unavailable.")?;
    if !parent.starts_with(temp)
        || !parent
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("cloudcode-data-check-"))
    {
        return Err("Data validation requires an isolated temporary copy.".into());
    }
    let root = parent
        .join("profile")
        .canonicalize()
        .map_err(|_| "Copied profile missing.")?;
    if !root.starts_with(&parent) {
        return Err("Linked copied profile rejected.".into());
    }
    let result = (|| -> Result<serde_json::Value> {
        let store = Arc::new(Store::open(root).map_err(|_| "Copied profile validation failed.")?);
        let runtime = Runtime::open(store.clone())?;
        crate::ide::Ide::open(store.clone())?;
        let profile = store.snapshot().map_err(|_| "Profile snapshot failed.")?;
        let mut chats = 0;
        let mut runs = 0;
        for w in &profile.workspaces {
            chats += store
                .list_chats(w.id)
                .map_err(|_| "Imported chat metadata failed validation.")?
                .len();
            runs += runtime.records(w.id)?.len();
            crate::legacy_recovery::list(&store, w.id, 0)?;
        }
        let catalog = runtime.context.catalog()?;
        let report = json!({"ok":true,"workspaces":profile.workspaces.len(),"chats":chats,"runs":runs,"providers":runtime.providers()?.len(),"gitProfiles":runtime.forge.list()?.len(),"customSkills":catalog["skills"].as_array().map_or(0,Vec::len),"networkRequests":0,"commandsReplayed":0});
        runtime.mcp.shutdown();
        runtime.comfy.shutdown();
        Ok(report)
    })();
    let (value, success) = match result {
        Ok(value) => (value, true),
        Err(error) => (json!({"ok":false,"error":error}), false),
    };
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(report)
        .map_err(|_| "Cannot create data-check report.")?;
    file.write_all(value.to_string().as_bytes())
        .map_err(|_| "Cannot write data-check report.")?;
    if success {
        Ok(())
    } else {
        Err("Copied data failed native validation; original profile unchanged.".into())
    }
}
