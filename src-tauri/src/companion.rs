use crate::execution::Result;
use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::Manager;

fn yes() -> bool {
    true
}
fn scale() -> f64 {
    1.0
}
fn character() -> String {
    "duck".into()
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Position {
    pub x: i32,
    pub y: i32,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "yes")]
    pub always_on_top: bool,
    #[serde(default = "character")]
    pub character: String,
    #[serde(default = "scale")]
    pub scale: f64,
    #[serde(default)]
    pub position: Option<Position>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            always_on_top: true,
            character: character(),
            scale: 1.0,
            position: None,
        }
    }
}
impl Settings {
    pub fn validate(&self) -> Result<()> {
        if !["duck", "orange-cat"].contains(&self.character.as_str())
            || ![0.8, 1.0, 1.2].contains(&self.scale)
            || self
                .position
                .as_ref()
                .is_some_and(|p| p.x.unsigned_abs() > 100000 || p.y.unsigned_abs() > 100000)
        {
            return Err("Invalid companion character, size or position.".into());
        }
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Context {
    pub workspace_id: Uuid,
    pub chat_id: Option<Uuid>,
    pub provider_id: Uuid,
    pub session_id: Uuid,
    #[serde(default)]
    pub agent_context: Option<crate::agent_context::Selection>,
    pub workspace_name: String,
    pub provider: String,
    pub model: String,
    pub plan: bool,
    pub busy: bool,
    pub can_send: bool,
    pub approval: bool,
    pub messages: Vec<Value>,
    pub streaming: String,
    pub status: String,
    pub notice: String,
}
impl Context {
    fn validate(&self) -> Result<()> {
        if self.messages.len() > 20
            || serde_json::to_vec(self)
                .map_err(|_| "Invalid companion context.")?
                .len()
                > 65536
        {
            return Err("Companion context exceeds its limits.".into());
        }
        for m in &self.messages {
            if !m["content"].is_string()
                || !["user", "assistant"].contains(&m["role"].as_str().unwrap_or(""))
                || m.as_object()
                    .is_none_or(|o| o.keys().any(|k| !["role", "content"].contains(&k.as_str())))
            {
                return Err("Companion history accepts visible chat text only.".into());
            }
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalReview {
    pub workspace_id: Uuid,
    pub chat_id: Option<Uuid>,
    pub run_id: Uuid,
    pub approval_id: Uuid,
    pub expires_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_target: Option<String>,
}

pub struct Service {
    path: PathBuf,
    settings: Mutex<Settings>,
    snapshot: Mutex<(u64, Option<Context>)>,
    subscriber: Mutex<Option<tauri::ipc::Channel<Value>>>,
}
impl Service {
    pub fn open(root: &Path) -> Result<Self> {
        let path = root.join("companion.json");
        let settings = if path.exists() {
            if fs::metadata(&path)
                .map_err(|_| "Cannot inspect companion settings.")?
                .len()
                > 16384
            {
                return Err("Companion settings exceed limit.".into());
            }
            serde_json::from_slice::<Settings>(
                &fs::read(&path).map_err(|_| "Cannot read companion settings.")?,
            )
            .map_err(|_| "Invalid companion settings; originals preserved.")?
        } else {
            Settings::default()
        };
        settings.validate()?;
        Ok(Self {
            path,
            settings: Mutex::new(settings),
            snapshot: Mutex::new((0, None)),
            subscriber: Mutex::new(None),
        })
    }
    pub fn settings(&self) -> Result<Settings> {
        Ok(self
            .settings
            .lock()
            .map_err(|_| "Companion settings busy.")?
            .clone())
    }
    pub fn save(&self, settings: Settings) -> Result<()> {
        settings.validate()?;
        let tmp = self.path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        let data = serde_json::to_vec(&settings).map_err(|_| "Invalid settings.")?;
        if fs::write(&tmp, data)
            .and_then(|_| fs::rename(&tmp, &self.path))
            .is_err()
        {
            let _ = fs::remove_file(tmp);
            return Err("Cannot save companion settings; existing data preserved.".into());
        }
        *self
            .settings
            .lock()
            .map_err(|_| "Companion settings busy.")? = settings;
        Ok(())
    }
    pub fn state(&self) -> Result<Value> {
        let s = self
            .snapshot
            .lock()
            .map_err(|_| "Companion context busy.")?;
        Ok(json!({"settings":self.settings()?,"context":s.1,"revision":s.0}))
    }
    pub fn publish(&self, context: Option<Context>) -> Result<()> {
        let mut context = context;
        if let Some(c) = &mut context {
            let mut newest_user = true;
            let mut newest_reply = true;
            for message in c.messages.iter_mut().rev() {
                let newest = match message["role"].as_str() {
                    Some("user") => std::mem::take(&mut newest_user),
                    Some("assistant") => std::mem::take(&mut newest_reply),
                    _ => false,
                };
                if let Some(text) = message["content"].as_str() {
                    let mut characters = text.chars();
                    let mut preview: String = characters
                        .by_ref()
                        .take(if newest { 600 } else { 160 })
                        .collect();
                    if !newest && characters.next().is_some() {
                        preview.push('…');
                    }
                    message["content"] = json!(preview);
                }
            }
            if c.busy {
                c.streaming = c.streaming.chars().take(2000).collect();
            } else {
                c.streaming.clear();
            }
            c.notice = c.notice.chars().take(400).collect();
            c.validate()?;
        }
        let mut s = self
            .snapshot
            .lock()
            .map_err(|_| "Companion context busy.")?;
        let changed = match (&s.1, &context) {
            (Some(old), Some(new)) => {
                old.workspace_id != new.workspace_id
                    || old.chat_id != new.chat_id
                    || old.provider_id != new.provider_id
                    || old.agent_context != new.agent_context
                    || old.model != new.model
                    || old.plan != new.plan
                    || old.session_id != new.session_id
                    || old.can_send != new.can_send
                    || old.busy != new.busy
                    || old.approval != new.approval
            }
            (None, None) => false,
            _ => true,
        };
        if changed {
            s.0 += 1;
        }
        s.1 = context;
        Ok(())
    }
    pub fn selected(&self, revision: u64, workspace: Uuid) -> Result<Context> {
        if !self.settings()?.enabled {
            return Err("The companion is disabled.".into());
        }
        let s = self
            .snapshot
            .lock()
            .map_err(|_| "Companion context busy.")?;
        if s.0 != revision {
            return Err("Workspace or model changed. Review the companion and retry.".into());
        }
        let c = s.1.clone().ok_or("Open a workspace and model first.")?;
        if c.workspace_id != workspace || !c.can_send || c.busy {
            return Err("The selected workspace is busy or its model is not ready.".into());
        }
        Ok(c)
    }
    #[cfg(windows)]
    pub fn can_reclaim_idle_preview(&self) -> Result<bool> {
        let snapshot = self
            .snapshot
            .lock()
            .map_err(|_| "Companion context busy.")?;
        Ok(snapshot.1.as_ref().is_some_and(|context| {
            context.messages.is_empty() && !context.busy && !context.approval
        }))
    }
    pub fn subscribe(&self, channel: tauri::ipc::Channel<Value>) -> Result<()> {
        channel
            .send(json!({"kind":"state","state":self.state()?}))
            .map_err(|_| "Cannot initialize companion channel.")?;
        *self
            .subscriber
            .lock()
            .map_err(|_| "Companion channel busy.")? = Some(channel);
        Ok(())
    }
    pub fn displays_changed(&self, window: &tauri::WebviewWindow) {
        if let Ok(displays) = crate::companion_geometry::displays(window) {
            if let Ok(subscriber) = self.subscriber.lock() {
                if let Some(channel) = subscriber.as_ref() {
                    let _ = channel.send(json!({"kind":"displays","displays":displays}));
                }
            }
        }
    }
    pub fn visibility(&self, visible: bool) {
        if let Ok(subscriber) = self.subscriber.lock() {
            if let Some(channel) = subscriber.as_ref() {
                let _ = channel.send(json!({"kind":"visibility","visible":visible}));
            }
        }
    }
    pub fn publish_approval_review(&self, review: Option<ApprovalReview>) {
        if let Ok(subscriber) = self.subscriber.lock() {
            if let Some(channel) = subscriber.as_ref() {
                let _ = channel.send(json!({"kind":"approval-review","review":review}));
            }
        }
    }

    pub fn broadcast(&self, app: &tauri::AppHandle) -> Result<()> {
        let mut subscriber = self
            .subscriber
            .lock()
            .map_err(|_| "Companion channel busy.")?;
        if app.get_webview_window("companion").is_none() {
            *subscriber = None;
            return Ok(());
        }
        if let Some(channel) = subscriber.as_ref() {
            channel
                .send(json!({"kind":"state","state":self.state()?}))
                .map_err(|_| "Cannot refresh companion channel.")?;
        }
        Ok(())
    }
    pub fn apply(&self, app: &tauri::AppHandle) -> Result<()> {
        let settings = self.settings()?;
        if !settings.enabled {
            if let Some(window) = app.get_webview_window("companion") {
                window.close().map_err(|_| "Cannot close companion.")?;
            }
            return Ok(());
        }
        if let Some(window) = app.get_webview_window("companion") {
            window
                .set_always_on_top(settings.always_on_top)
                .map_err(|_| "Cannot update companion window.")?;
            window.show().map_err(|_| "Cannot show companion.")?;
            #[cfg(windows)]
            remove_native_frame(&window)?;
        } else {
            let window = tauri::WebviewWindowBuilder::new(
                app,
                "companion",
                tauri::WebviewUrl::App("index.rust.html?pet=1".into()),
            )
            .title("")
            .inner_size(180.0, 210.0)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .skip_taskbar(true)
            .always_on_top(settings.always_on_top)
            .resizable(false)
            .visible(false)
            .on_navigation(|url| {
                url.path().ends_with("index.rust.html")
                    && url.query() == Some("pet=1")
                    && matches!(url.host_str(), Some("tauri.localhost" | "localhost"))
            })
            .build()
            .map_err(|_| "Cannot create the native companion window.")?;
            #[cfg(windows)]
            if let Err(error) = remove_native_frame(&window) {
                let _ = window.destroy();
                return Err(error);
            }
            #[cfg(not(windows))]
            let _ = window;
        }
        self.broadcast(app)
    }
}
#[cfg(windows)]
pub(crate) fn remove_native_frame(window: &tauri::WebviewWindow) -> Result<()> {
    use windows_sys::Win32::Foundation::{GetLastError, SetLastError};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    let hwnd = window
        .hwnd()
        .map_err(|_| "Companion window handle unavailable.")?
        .0 as _;
    let frame = WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX;
    // The companion provides its own controls. Remove any non-client frame
    // Windows adds to the transparent window before applying its hit regions.
    unsafe {
        SetLastError(0);
        let style = GetWindowLongW(hwnd, GWL_STYLE);
        if style == 0 && GetLastError() != 0 {
            return Err("Cannot read companion window style.".into());
        }
        let frameless = style & !(frame as i32);
        if style != frameless {
            SetLastError(0);
            if SetWindowLongW(hwnd, GWL_STYLE, frameless) == 0 && GetLastError() != 0 {
                return Err("Cannot remove companion window frame.".into());
            }
            if SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            ) == 0
            {
                return Err("Cannot refresh companion window frame.".into());
            }
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_preserve_animation_and_position() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let settings = Settings {
            enabled: true,
            always_on_top: false,
            character: "orange-cat".into(),
            scale: 0.8,
            position: Some(Position { x: -62, y: 810 }),
        };
        service.save(settings).unwrap();
        let reopened = Service::open(root.path()).unwrap();
        let s = reopened.settings().unwrap();
        assert_eq!(s.character, "orange-cat");
        assert_eq!(s.position.unwrap().x, -62);
        assert_eq!(s.scale, 0.8);
        assert!(!s.always_on_top);
    }
    #[test]
    fn invalid_settings_and_private_context_are_rejected() {
        let mut settings = Settings::default();
        settings.scale = 10.;
        assert!(settings.validate().is_err());
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("companion.json"), "broken").unwrap();
        assert!(Service::open(root.path()).is_err());
        assert_eq!(
            fs::read_to_string(root.path().join("companion.json")).unwrap(),
            "broken"
        );
    }
    fn context() -> Context {
        Context {
            workspace_id: Uuid::new_v4(),
            chat_id: Some(Uuid::new_v4()),
            provider_id: Uuid::new_v4(),
            session_id: Uuid::new_v4(),
            agent_context: None,
            workspace_name: "Test".into(),
            provider: "Selected AI".into(),
            model: "model".into(),
            plan: false,
            busy: false,
            can_send: true,
            approval: false,
            messages: vec![json!({"role":"user","content":"visible"})],
            streaming: String::new(),
            status: "Ready".into(),
            notice: String::new(),
        }
    }
    #[cfg(windows)]
    #[test]
    fn idle_reclamation_requires_an_empty_inactive_preview() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        assert!(!service.can_reclaim_idle_preview().unwrap());

        let mut value = context();
        service.publish(Some(value.clone())).unwrap();
        assert!(!service.can_reclaim_idle_preview().unwrap());

        value.messages.clear();
        value.busy = true;
        service.publish(Some(value.clone())).unwrap();
        assert!(!service.can_reclaim_idle_preview().unwrap());

        value.busy = false;
        value.approval = true;
        service.publish(Some(value.clone())).unwrap();
        assert!(!service.can_reclaim_idle_preview().unwrap());

        value.approval = false;
        service.publish(Some(value)).unwrap();
        assert!(service.can_reclaim_idle_preview().unwrap());
    }
    #[test]
    fn stale_context_cannot_cross_workspace_model_or_busy_state() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        service
            .save(Settings {
                enabled: true,
                ..Settings::default()
            })
            .unwrap();
        let mut c = context();
        let workspace = c.workspace_id;
        service.publish(Some(c.clone())).unwrap();
        let rev = service.state().unwrap()["revision"].as_u64().unwrap();
        assert!(service.selected(rev, workspace).is_ok());
        assert!(service.selected(rev, Uuid::new_v4()).is_err());
        c.notice = "Still waiting for the selected model.".into();
        service.publish(Some(c.clone())).unwrap();
        assert_eq!(service.state().unwrap()["revision"], rev);
        assert!(service.selected(rev, workspace).is_ok());
        c.provider_id = Uuid::new_v4();
        service.publish(Some(c.clone())).unwrap();
        assert!(service.selected(rev, workspace).is_err());
        c.busy = true;
        service.publish(Some(c)).unwrap();
        let rev = service.state().unwrap()["revision"].as_u64().unwrap();
        assert!(service.selected(rev, workspace).is_err());
        service.publish(None).unwrap();
        assert!(service.selected(rev, workspace).is_err());
    }
    #[test]
    fn display_context_bounds_unicode_and_rejects_hidden_fields() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let mut c = context();
        c.messages = vec![json!({"role":"assistant","content":"界".repeat(3000)})];
        service.publish(Some(c.clone())).unwrap();
        assert!(service.state().unwrap().to_string().len() < 10000);
        c.messages[0]["apiKey"] = json!("must-not-cross");
        assert!(service.publish(Some(c)).is_err());
    }

    #[test]
    fn older_companion_excerpts_are_compact_and_keep_the_latest_exchange() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let mut value = context();
        let long = "界".repeat(700);
        value.messages = (0..20)
            .map(|index| {
                let role = if index % 2 == 0 { "user" } else { "assistant" };
                json!({"role":role,"content":long})
            })
            .collect();
        value.streaming = "previous response".into();
        service.publish(Some(value)).unwrap();

        let state = service.state().unwrap();
        let messages = state["context"]["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 20);
        assert_eq!(messages[0]["content"], format!("{}…", "界".repeat(160)));
        assert_eq!(messages[18]["content"], "界".repeat(600));
        assert_eq!(messages[19]["content"], "界".repeat(600));
        assert_eq!(state["context"]["streaming"], "");
    }
}
