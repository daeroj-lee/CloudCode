use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
pub use uuid::Uuid;

pub type Result<T> = std::result::Result<T, String>;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;

fn error(value: impl std::fmt::Display) -> String {
    value.to_string()
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Workspace {
    pub id: Uuid,
    pub name: String,
    pub root: PathBuf,
}

#[derive(Clone, Serialize, Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    pub schema_version: u32,
    pub workspaces: Vec<Workspace>,
    pub preferences: BTreeMap<String, String>,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Chat {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub title: String,
    pub messages: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSummary {
    pub id: Uuid,
    pub title: String,
    pub total: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatPage {
    pub id: Uuid,
    pub title: String,
    pub total: usize,
    pub offset: usize,
    pub messages: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub relative_path: String,
    pub directory: bool,
    pub symlink: bool,
}

#[derive(Serialize)]
pub struct DirectoryPage {
    pub entries: Vec<FileEntry>,
    pub truncated: bool,
}

#[derive(Serialize, Deserialize)]
pub struct FileContent {
    pub content: String,
    pub fingerprint: String,
}

pub struct Store {
    root: PathBuf,
    profile: Mutex<Profile>,
    chats: Mutex<()>,
    writes: Mutex<()>,
}

fn title(value: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > 64 || value.chars().any(char::is_control) {
        return Err("Enter a name of 1 to 64 characters without control characters.".into());
    }
    Ok(value.into())
}

fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>> {
    if !fs::metadata(path).map_err(error)?.is_file() {
        return Err("Only regular files can be read.".into());
    }
    let file = fs::File::open(path).map_err(error)?;
    if file.metadata().map_err(error)?.len() > limit {
        return Err("This file exceeds the supported size limit.".into());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(error)?;
    if bytes.len() as u64 > limit {
        return Err("The file grew beyond the supported size limit.".into());
    }
    Ok(bytes)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("Invalid storage path.")?;
    let temporary = parent.join(format!(".cloudcode-{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(error)?;
        file.write_all(bytes).map_err(error)?;
        file.sync_all().map_err(error)?;
        drop(file);
        fs::rename(&temporary, path).map_err(error)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub fn fingerprint(content: &[u8]) -> String {
    format!("{:x}", Sha256::digest(content))
}

impl Store {
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn open(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root).map_err(error)?;
        let root = root.canonicalize().map_err(error)?;
        let file = root.join("profile.json");
        let profile = match fs::symlink_metadata(&file) {
            Ok(_) => serde_json::from_slice::<Profile>(&read_bounded(&file, MAX_ARCHIVE_BYTES)?)
                .map_err(error)?,
            Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => Profile {
                schema_version: 1,
                ..Profile::default()
            },
            Err(failure) => return Err(error(failure)),
        };
        if profile.schema_version != 1 {
            return Err("Unsupported Rust profile version. Existing data was preserved.".into());
        }
        let mut ids = std::collections::HashSet::new();
        for workspace in &profile.workspaces {
            title(&workspace.name)?;
            if !workspace.root.is_absolute() || !ids.insert(workspace.id) {
                return Err("Invalid or duplicate workspace in the saved profile.".into());
            }
        }
        for (key, value) in &profile.preferences {
            validate_preference(key, value)?;
        }
        Ok(Self {
            root,
            profile: Mutex::new(profile),
            chats: Mutex::new(()),
            writes: Mutex::new(()),
        })
    }

    pub fn snapshot(&self) -> Result<Profile> {
        Ok(self.profile.lock().map_err(error)?.clone())
    }

    pub fn set_preference(&self, key: &str, value: &str) -> Result<()> {
        validate_preference(key, value)?;
        let mut saved = self.profile.lock().map_err(error)?;
        let mut next = saved.clone();
        next.preferences.insert(key.into(), value.into());
        atomic_write(
            &self.root.join("profile.json"),
            &serde_json::to_vec(&next).map_err(error)?,
        )?;
        *saved = next;
        Ok(())
    }

    // Only the native folder dialog calls this method; no renderer command accepts a root path.
    pub fn add_workspace(&self, root: PathBuf) -> Result<Workspace> {
        let root = root.canonicalize().map_err(error)?;
        if !root.is_dir() || root.to_str().is_none() {
            return Err("Select a folder with a Unicode path.".into());
        }
        let mut saved = self.profile.lock().map_err(error)?;
        if let Some(existing) = saved
            .workspaces
            .iter()
            .find(|workspace| workspace.root == root)
        {
            return Ok(existing.clone());
        }
        let workspace = Workspace {
            id: Uuid::new_v4(),
            name: root
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("Workspace")
                .chars()
                .take(64)
                .collect(),
            root,
        };
        let mut next = saved.clone();
        next.workspaces.push(workspace.clone());
        atomic_write(
            &self.root.join("profile.json"),
            &serde_json::to_vec(&next).map_err(error)?,
        )?;
        *saved = next;
        Ok(workspace)
    }

    pub fn rename_workspace(&self, id: Uuid, name: &str) -> Result<Workspace> {
        let name = title(name)?;
        let mut saved = self.profile.lock().map_err(error)?;
        let mut next = saved.clone();
        let workspace = next
            .workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or("Workspace not found.")?;
        workspace.name = name;
        let result = workspace.clone();
        atomic_write(
            &self.root.join("profile.json"),
            &serde_json::to_vec(&next).map_err(error)?,
        )?;
        *saved = next;
        Ok(result)
    }
    pub fn remove_workspace(&self, id: Uuid) -> Result<()> {
        let mut saved = self.profile.lock().map_err(error)?;
        let mut next = saved.clone();
        next.workspaces.retain(|w| w.id != id);
        atomic_write(
            &self.root.join("profile.json"),
            &serde_json::to_vec(&next).map_err(error)?,
        )?;
        *saved = next;
        Ok(())
    }
    pub fn delete_chat(&self, workspace: Uuid, chat: Uuid) -> Result<()> {
        let _guard = self.chats.lock().map_err(error)?;
        let path = self.chat_path(workspace, chat)?;
        fs::remove_file(path).map_err(error)
    }

    fn workspace(&self, id: Uuid) -> Result<Workspace> {
        self.profile
            .lock()
            .map_err(error)?
            .workspaces
            .iter()
            .find(|workspace| workspace.id == id)
            .cloned()
            .ok_or_else(|| "Workspace not found.".into())
    }

    pub fn resolve(&self, workspace: Uuid, relative: &str, writing: bool) -> Result<PathBuf> {
        let root = self
            .workspace(workspace)?
            .root
            .canonicalize()
            .map_err(error)?;
        let relative = Path::new(relative);
        if relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
            || relative.to_string_lossy().contains(':')
            || relative.to_string_lossy().chars().any(char::is_control)
        {
            return Err(
                "Use a relative workspace path without parent traversal or drive prefixes.".into(),
            );
        }
        let target = root.join(relative);
        if !writing {
            let resolved = target.canonicalize().map_err(error)?;
            if !resolved.starts_with(&root) {
                return Err("Path leaves the workspace.".into());
            }
            return Ok(resolved);
        }
        let parent = target
            .parent()
            .ok_or("Invalid file path.")?
            .canonicalize()
            .map_err(error)?;
        if !parent.starts_with(&root) || target == root {
            return Err("Path leaves the workspace.".into());
        }
        if let Ok(metadata) = fs::symlink_metadata(&target) {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err("Writing through links or directories is not allowed.".into());
            }
        }
        Ok(parent.join(target.file_name().ok_or("Choose a file name.")?))
    }

    pub fn directory(&self, workspace: Uuid, relative: &str) -> Result<DirectoryPage> {
        self.directory_checked(workspace, relative, |_| Ok(()))
    }

    pub fn directory_checked(
        &self,
        workspace: Uuid,
        relative: &str,
        check: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<DirectoryPage> {
        let directory = self.resolve(workspace, relative, false)?;
        check(&directory)?;
        let root = self
            .workspace(workspace)?
            .root
            .canonicalize()
            .map_err(error)?;
        let mut entries = Vec::new();
        let mut truncated = false;
        for item in fs::read_dir(directory).map_err(error)?.take(5001) {
            let item = item.map_err(error)?;
            if entries.len() == 5000 {
                truncated = true;
                break;
            }
            let kind = item.file_type().map_err(error)?;
            let absolute = item.path();
            let relative = absolute
                .strip_prefix(&root)
                .map_err(error)?
                .to_str()
                .ok_or("Non-Unicode file name.")?;
            let relative = if cfg!(windows) {
                relative.replace('\\', "/")
            } else {
                relative.to_string()
            };
            entries.push(FileEntry {
                name: item
                    .file_name()
                    .to_str()
                    .ok_or("Non-Unicode file name.")?
                    .into(),
                relative_path: relative,
                directory: kind.is_dir(),
                symlink: kind.is_symlink(),
            });
        }
        entries.sort_by_key(|entry| (!entry.directory, entry.name.to_lowercase()));
        Ok(DirectoryPage { entries, truncated })
    }

    pub fn read_file(&self, workspace: Uuid, relative: &str) -> Result<FileContent> {
        self.read_file_checked(workspace, relative, |_| Ok(()))
    }

    pub fn read_file_checked(
        &self,
        workspace: Uuid,
        relative: &str,
        check: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<FileContent> {
        let resolved = self.resolve(workspace, relative, false)?;
        check(&resolved)?;
        let bytes = read_bounded(&resolved, MAX_FILE_BYTES)?;
        let fingerprint = fingerprint(&bytes);
        let content =
            String::from_utf8(bytes).map_err(|_| "This file is not UTF-8 text.".to_string())?;
        Ok(FileContent {
            content,
            fingerprint,
        })
    }

    pub fn write_file(
        &self,
        workspace: Uuid,
        relative: &str,
        content: &str,
        expected: &str,
    ) -> Result<FileContent> {
        let _guard = self.writes.lock().map_err(error)?;
        if content.len() as u64 > MAX_FILE_BYTES {
            return Err("Text files are limited to 2 MiB in this preview.".into());
        }
        let target = self.resolve(workspace, relative, true)?;
        let previous = if target.exists() {
            fingerprint(&read_bounded(&target, MAX_FILE_BYTES)?)
        } else {
            "missing".into()
        };
        if previous != expected {
            return Err("The file changed. Reload it and review the edit again.".into());
        }
        atomic_write(&target, content.as_bytes())?;
        Ok(FileContent {
            content: content.into(),
            fingerprint: fingerprint(content.as_bytes()),
        })
    }

    pub fn delete_file(&self, workspace: Uuid, relative: &str, expected: &str) -> Result<()> {
        let _guard = self.writes.lock().map_err(error)?;
        let target = self.resolve(workspace, relative, true)?;
        let metadata = fs::symlink_metadata(&target).map_err(error)?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err("Only a regular workspace file can be deleted.".into());
        }
        if fingerprint(&read_bounded(&target, MAX_FILE_BYTES)?) != expected {
            return Err("The file changed. Reload it and review deletion again.".into());
        }
        fs::remove_file(target).map_err(error)
    }

    fn chat_path(&self, workspace: Uuid, chat: Uuid) -> Result<PathBuf> {
        self.workspace(workspace)?;
        let directory = self.root.join("chats").join(workspace.to_string());
        fs::create_dir_all(&directory).map_err(error)?;
        Ok(directory.join(format!("{chat}.json")))
    }

    fn load_chat(&self, workspace: Uuid, chat: Uuid) -> Result<Chat> {
        let data: Chat = serde_json::from_slice(&read_bounded(
            &self.chat_path(workspace, chat)?,
            MAX_ARCHIVE_BYTES,
        )?)
        .map_err(error)?;
        if data.id != chat || data.workspace_id != workspace {
            return Err("Chat does not belong to this workspace.".into());
        }
        title(&data.title)?;
        if data
            .messages
            .iter()
            .any(|message| message.len() > 256 * 1024)
        {
            return Err("Invalid saved message size.".into());
        }
        Ok(data)
    }

    fn save_chat(&self, chat: &Chat) -> Result<()> {
        let bytes = serde_json::to_vec(chat).map_err(error)?;
        if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
            return Err("Chat archive exceeds 64 MiB. Existing history was preserved.".into());
        }
        atomic_write(&self.chat_path(chat.workspace_id, chat.id)?, &bytes)
    }

    pub fn create_chat(&self, workspace: Uuid, name: &str) -> Result<ChatSummary> {
        let _guard = self.chats.lock().map_err(error)?;
        let chat = Chat {
            id: Uuid::new_v4(),
            workspace_id: workspace,
            title: title(name)?,
            messages: Vec::new(),
        };
        self.save_chat(&chat)?;
        Ok(ChatSummary {
            id: chat.id,
            title: chat.title,
            total: 0,
        })
    }

    pub fn list_chats(&self, workspace: Uuid) -> Result<Vec<ChatSummary>> {
        let _guard = self.chats.lock().map_err(error)?;
        let directory = self
            .chat_path(workspace, Uuid::nil())?
            .parent()
            .ok_or("Invalid chat path.")?
            .to_path_buf();
        let mut chats = Vec::new();
        for item in fs::read_dir(directory).map_err(error)?.take(1000) {
            let item = item.map_err(error)?;
            if item.path().extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }
            let id = item
                .path()
                .file_stem()
                .and_then(|value| value.to_str())
                .and_then(|value| Uuid::parse_str(value).ok());
            if let Some(id) = id {
                let chat = self.load_chat(workspace, id)?;
                chats.push(ChatSummary {
                    id,
                    title: chat.title,
                    total: chat.messages.len(),
                });
            }
        }
        chats.sort_by(|first, second| first.title.cmp(&second.title));
        Ok(chats)
    }

    pub fn chat_page(
        &self,
        workspace: Uuid,
        chat: Uuid,
        offset: Option<usize>,
    ) -> Result<ChatPage> {
        let _guard = self.chats.lock().map_err(error)?;
        let chat = self.load_chat(workspace, chat)?;
        let offset = offset.unwrap_or_else(|| chat.messages.len().saturating_sub(100));
        if offset > chat.messages.len() {
            return Err("Invalid history page.".into());
        }
        let messages = chat
            .messages
            .iter()
            .skip(offset)
            .take(100)
            .cloned()
            .collect();
        Ok(ChatPage {
            id: chat.id,
            title: chat.title,
            total: chat.messages.len(),
            offset,
            messages,
        })
    }

    pub fn append_message(&self, workspace: Uuid, chat: Uuid, content: &str) -> Result<ChatPage> {
        if content.trim().is_empty() || content.len() > 256 * 1024 {
            return Err("Enter a note of at most 256 KiB.".into());
        }
        {
            let _guard = self.chats.lock().map_err(error)?;
            let mut data = self.load_chat(workspace, chat)?;
            data.messages.push(content.into());
            self.save_chat(&data)?;
        }
        self.chat_page(workspace, chat, None)
    }

    pub fn rename_chat(&self, workspace: Uuid, chat: Uuid, name: &str) -> Result<()> {
        let _guard = self.chats.lock().map_err(error)?;
        let mut data = self.load_chat(workspace, chat)?;
        data.title = title(name)?;
        self.save_chat(&data)
    }
}

fn validate_preference(key: &str, value: &str) -> Result<()> {
    if !["theme", "explorerVisible"].contains(&key)
        || (key == "theme" && !["dark", "light"].contains(&value))
        || (key == "explorerVisible" && !["true", "false"].contains(&value))
    {
        return Err("Unsupported preference. Credentials cannot be stored here.".into());
    }
    Ok(())
}
