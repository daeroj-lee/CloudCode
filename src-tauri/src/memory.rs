use crate::execution::{Result, Target};
use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    pub id: Uuid,
    pub topic: String,
    pub content: String,
    pub scope: String,
    pub workspace_id: Option<Uuid>,
    pub location: Option<String>,
    pub updated_at: u64,
    pub revision: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub id: Option<Uuid>,
    pub revision: Option<u64>,
    pub topic: String,
    pub content: String,
    pub scope: String,
}
pub struct Memory {
    path: PathBuf,
    entries: Mutex<Vec<Entry>>,
}
fn location(target: &Target) -> String {
    match target {
        Target::Local => "local".into(),
        Target::Ssh { alias, root, .. } => serde_json::json!([alias, root]).to_string(),
    }
}
fn valid(entry: &Entry) -> bool {
    !entry.topic.trim().is_empty()
        && entry.topic.len() <= 180
        && !entry.content.trim().is_empty()
        && entry.content.len() <= 8192
        && !entry.topic.chars().any(char::is_control)
        && !entry.content.contains('\0')
        && entry.revision > 0
        && match entry.scope.as_str() {
            "global" => entry.workspace_id.is_none() && entry.location.is_none(),
            "workspace-local" => {
                entry.workspace_id.is_some()
                    && entry.location.as_ref().is_some_and(|s| !s.is_empty())
            }
            _ => false,
        }
}
impl Memory {
    pub fn edit_target(&self, workspace: Uuid, id: Option<Uuid>) -> Result<Target> {
        let Some(id) = id else {
            return Ok(Target::Local);
        };
        let entry = self
            .list(workspace)?
            .into_iter()
            .find(|entry| entry.id == id)
            .ok_or("Memory no longer exists in this workspace.")?;
        match entry.location.as_deref() {
            None | Some("local") => Ok(Target::Local),
            Some(location) => {
                let [alias, root]: [String; 2] = serde_json::from_str(location)
                    .map_err(|_| "Memory host metadata is invalid.")?;
                let target = Target::Ssh {
                    alias,
                    root,
                    forwards: vec![],
                };
                crate::execution::validate_target(&target)?;
                Ok(target)
            }
        }
    }
    pub fn open(root: &Path) -> Result<Self> {
        let path = root.join("memory.json");
        if fs::metadata(&path).is_ok_and(|metadata| metadata.len() > 8 * 1024 * 1024) {
            return Err("Memory archive exceeds 8 MiB; existing data preserved.".into());
        }
        let entries: Vec<Entry> = match fs::read(&path) {
            Ok(data) => {
                if data.len() > 8 * 1024 * 1024 {
                    return Err("Memory archive exceeds 8 MiB; existing data preserved.".into());
                }
                serde_json::from_slice(&data)
                    .map_err(|_| "Memory archive is invalid; existing data preserved.")?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error.to_string()),
        };
        let mut seen = std::collections::HashSet::new();
        if entries.len() > 2000
            || entries
                .iter()
                .any(|entry| !valid(entry) || !seen.insert(entry.id))
        {
            return Err("Memory metadata is invalid; existing data preserved.".into());
        }
        Ok(Self {
            path,
            entries: Mutex::new(entries),
        })
    }
    pub fn list(&self, workspace: Uuid) -> Result<Vec<Entry>> {
        Ok(self
            .entries
            .lock()
            .map_err(|e| e.to_string())?
            .iter()
            .filter(|e| e.scope == "global" || e.workspace_id == Some(workspace))
            .cloned()
            .collect())
    }
    fn persist(&self, entries: &[Entry]) -> Result<()> {
        let data = serde_json::to_vec(entries).map_err(|e| e.to_string())?;
        if entries.len() > 2000 || data.len() > 8 * 1024 * 1024 {
            return Err("Memory limit reached. Remove obsolete entries first.".into());
        }
        let temp = self.path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        fs::write(&temp, data).map_err(|e| e.to_string())?;
        fs::rename(&temp, &self.path).map_err(|error| {
            let _ = fs::remove_file(temp);
            error.to_string()
        })
    }
    pub fn save(&self, workspace: Uuid, target: &Target, draft: Draft) -> Result<Entry> {
        let mut entries = self.entries.lock().map_err(|e| e.to_string())?;
        let existing = draft.id.and_then(|id| entries.iter().find(|e| e.id == id));
        if draft.id.is_some() && existing.is_none() {
            return Err("Memory no longer exists. Refresh the list.".into());
        }
        if let Some(entry) = existing {
            if entry.scope != "global"
                && (entry.workspace_id != Some(workspace)
                    || entry.location.as_deref() != Some(location(target).as_str()))
            {
                return Err("This memory belongs to another workspace or host.".into());
            }
            if draft.revision != Some(entry.revision) {
                return Err("Memory changed. Refresh before editing.".into());
            }
        }
        let entry = Entry {
            id: draft.id.unwrap_or_else(Uuid::new_v4),
            topic: draft.topic.trim().into(),
            content: draft.content.trim().into(),
            scope: draft.scope.clone(),
            workspace_id: if draft.scope == "global" {
                None
            } else {
                Some(workspace)
            },
            location: if draft.scope == "global" {
                None
            } else {
                Some(location(target))
            },
            updated_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_secs(),
            revision: match existing {
                Some(entry) => entry
                    .revision
                    .checked_add(1)
                    .ok_or("Memory revision limit reached.")?,
                None => 1,
            },
        };
        if !valid(&entry) {
            return Err(
                "Enter a topic (up to 180 bytes), content (up to 8 KiB), and valid memory scope."
                    .into(),
            );
        }
        let mut next = entries.clone();
        next.retain(|e| e.id != entry.id);
        next.push(entry.clone());
        self.persist(&next)?;
        *entries = next;
        Ok(entry)
    }
    pub fn delete(&self, workspace: Uuid, id: Uuid, revision: u64) -> Result<()> {
        let mut entries = self.entries.lock().map_err(|e| e.to_string())?;
        let entry = entries
            .iter()
            .find(|e| e.id == id)
            .ok_or("Memory no longer exists.")?;
        if entry.scope != "global" && entry.workspace_id != Some(workspace) {
            return Err("Memory belongs to another workspace.".into());
        }
        if entry.revision != revision {
            return Err("Memory changed. Refresh before deleting.".into());
        }
        let mut next = entries.clone();
        next.retain(|e| e.id != id);
        self.persist(&next)?;
        *entries = next;
        Ok(())
    }
    pub fn search(&self, workspace: Uuid, target: &Target, query: &str) -> Result<Vec<Entry>> {
        if query.len() > 2000 {
            return Err("Memory search exceeds 2000 bytes.".into());
        }
        let key = location(target);
        let terms: Vec<_> = query
            .split_whitespace()
            .take(32)
            .map(str::to_lowercase)
            .collect();
        let mut entries: Vec<_> = self
            .list(workspace)?
            .into_iter()
            .filter(|e| e.scope == "global" || e.location.as_ref() == Some(&key))
            .filter_map(|e| {
                let text = format!("{} {}", e.topic, e.content).to_lowercase();
                let score = terms.iter().filter(|t| text.contains(t.as_str())).count();
                if terms.is_empty() || score > 0 {
                    Some((score, e))
                } else {
                    None
                }
            })
            .collect();
        entries.sort_by_key(|(score, e)| std::cmp::Reverse((*score, e.updated_at)));
        let mut bytes = 0;
        Ok(entries
            .into_iter()
            .map(|(_, e)| e)
            .take(20)
            .take_while(|e| {
                bytes += e.content.len() + e.topic.len() + 256;
                bytes <= 12000
            })
            .collect())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn draft(topic: &str, scope: &str) -> Draft {
        Draft {
            id: None,
            revision: None,
            topic: topic.into(),
            content: "Use the project test command".into(),
            scope: scope.into(),
        }
    }
    #[test]
    fn memories_are_persistent_scoped_and_host_bound() {
        let temp = tempfile::tempdir().unwrap();
        let memory = Memory::open(temp.path()).unwrap();
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        memory
            .save(a, &Target::Local, draft("project", "workspace-local"))
            .unwrap();
        memory
            .save(a, &Target::Local, draft("preference", "global"))
            .unwrap();
        assert_eq!(memory.search(a, &Target::Local, "").unwrap().len(), 2);
        assert_eq!(memory.search(b, &Target::Local, "").unwrap().len(), 1);
        let remote = Target::Ssh {
            alias: "mini".into(),
            root: "/project".into(),
            forwards: vec![],
        };
        assert_eq!(memory.search(a, &remote, "").unwrap().len(), 1);
        assert_eq!(Memory::open(temp.path()).unwrap().list(a).unwrap().len(), 2);
    }
    #[test]
    fn stale_edits_and_invalid_archives_preserve_data() {
        let temp = tempfile::tempdir().unwrap();
        let memory = Memory::open(temp.path()).unwrap();
        let workspace = Uuid::new_v4();
        let entry = memory
            .save(workspace, &Target::Local, draft("rules", "workspace-local"))
            .unwrap();
        assert!(memory
            .save(
                workspace,
                &Target::Local,
                Draft {
                    id: Some(entry.id),
                    revision: Some(0),
                    ..draft("changed", "workspace-local")
                }
            )
            .is_err());
        assert!(memory
            .delete(Uuid::new_v4(), entry.id, entry.revision)
            .is_err());
        assert!(memory.delete(workspace, entry.id, 0).is_err());
        memory.delete(workspace, entry.id, entry.revision).unwrap();
        assert!(memory.list(workspace).unwrap().is_empty());
        fs::write(temp.path().join("memory.json"), "broken").unwrap();
        assert!(Memory::open(temp.path()).is_err());
        assert_eq!(
            fs::read_to_string(temp.path().join("memory.json")).unwrap(),
            "broken"
        );
    }
}
