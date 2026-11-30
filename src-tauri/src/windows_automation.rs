use crate::execution::{self, Result, Target};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{atomic::AtomicBool, Arc},
};

pub struct Settings {
    pub enabled: bool,
    pub limit: usize,
}
impl Settings {
    pub fn read(root: &Path) -> Result<Self> {
        let file = root.join("ide-settings.json");
        let values: Value = match std::fs::metadata(&file) {
            Ok(meta) if meta.len() <= 8 * 1024 * 1024 => serde_json::from_slice(
                &std::fs::read(file).map_err(|_| "Cannot read Windows-Use settings.")?,
            )
            .map_err(|_| "Invalid Windows-Use settings.")?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Value::Null,
            _ => return Err("Windows-Use settings unavailable or oversized.".into()),
        };
        Ok(Self {
            enabled: values["cloudcode-windows-use"] == "true",
            limit: values["cloudcode-windows-use-limit"]
                .as_str()
                .and_then(|value| value.parse::<usize>().ok())
                .filter(|value| (1..=200).contains(value))
                .unwrap_or(200),
        })
    }
    pub fn available(&self, plan: bool, local_only: bool, target: &Target) -> bool {
        cfg!(windows) && self.enabled && !plan && !local_only && matches!(target, Target::Local)
    }
}
pub fn owns(name: &str) -> bool {
    matches!(
        name,
        "app_tool"
            | "click_tool"
            | "type_tool"
            | "scroll_tool"
            | "shortcut_tool"
            | "shell_tool"
            | "file_tool"
            | "vdm_tool"
    )
}
pub fn definitions() -> Vec<Value> {
    let tool = crate::providers::tool;
    vec![
        tool("vdm_tool", "Inspect a window desktop or operate Windows Task View. Create a desktop, switch left or right, or switch by exact desktopName. Supply desktopName without direction or ref. Task View controls also accept fresh refs. Inspect to list desktop names. Rename by exact desktopName and new name. Every action requires approval.", json!({"action":{"type":"string","enum":["status","open","inspect","create","switch","rename"]},"window":{"type":"integer"},"process":{"type":"integer"},"ref":{"type":"string"},"name":{"type":"string"},"desktopName":{"type":"string"},"direction":{"type":"string","enum":["left","right"]}}), &["action"]),
        tool("app_tool", "List windows, inspect an accessibility tree, or launch, switch, resize or close an app. Requires approval.", json!({"action":{"type":"string","enum":["list","inspect","launch","switch","resize","close"]},"app":{"type":"string","enum":["notepad","explorer","calculator"]},"window":{"type":"integer"},"process":{"type":"integer"},"width":{"type":"integer"},"height":{"type":"integer"}}), &["action"]),
        tool("click_tool", "Invoke an accessible element using its fresh ref, window and process. Requires approval.", json!({"window":{"type":"integer"},"process":{"type":"integer"},"ref":{"type":"string"}}), &["window","process","ref"]),
        tool("type_tool", "Replace the value of an accessible non-password field. Requires approval.", json!({"window":{"type":"integer"},"process":{"type":"integer"},"ref":{"type":"string"},"text":{"type":"string"}}), &["window","process","ref","text"]),
        tool("scroll_tool", "Scroll one accessible element vertically. Requires approval.", json!({"window":{"type":"integer"},"process":{"type":"integer"},"ref":{"type":"string"},"direction":{"type":"string","enum":["up","down"]}}), &["window","process","ref","direction"]),
        tool("shortcut_tool", "Send Enter, Escape, Tab or Shift+Tab to a focused, verified window. Requires approval.", json!({"window":{"type":"integer"},"process":{"type":"integer"},"key":{"type":"string","enum":["enter","escape","tab","shift-tab"]}}), &["window","process","key"]),
        tool("shell_tool", "Run PowerShell in the active local workspace using existing command controls. Requires approval.", json!({"command":{"type":"string"}}), &["command"]),
        tool("file_tool", "Read, list, write or delete a reviewed file inside the active workspace using existing file controls. Requires approval.", json!({"action":{"type":"string","enum":["read","list","write","delete"]},"path":{"type":"string"},"content":{"type":"string"},"fingerprint":{"type":"string"},"offset":{"type":"integer"}}), &["action","path"]),
    ]
}
pub fn gui(name: &str, args: Value, cancel: Arc<AtomicBool>) -> Result<Value> {
    use base64::Engine;
    if cancel.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("Windows action cancelled.".into());
    }
    if name == "app_tool" && args["action"] == "launch" {
        let executable = match args["app"].as_str() {
            Some("notepad") => "notepad.exe",
            Some("explorer") => "explorer.exe",
            Some("calculator") => "calc.exe",
            _ => return Err("Choose Notepad, File Explorer, or Calculator.".into()),
        };
        let root = std::env::var_os("SystemRoot").ok_or("Windows system folder unavailable.")?;
        std::process::Command::new(
            std::path::PathBuf::from(root)
                .join("System32")
                .join(executable),
        )
        .spawn()
        .map_err(|_| "Windows could not open the selected app.")?;
        return Ok(json!({"ok":true}));
    }
    // Windows limits process command lines to 32 KiB. Send the bundled script
    // over stdin and pass model input as a separate object, never as script text.
    let bootstrap = r#"$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$envelope = [Console]::In.ReadToEnd() | ConvertFrom-Json
& ([ScriptBlock]::Create($envelope.script)) -request $envelope.request"#;
    let utf16: Vec<_> = bootstrap
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    let mut process = std::process::Command::new(execution::shell_executable());
    process.args([
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-EncodedCommand",
        &encoded,
    ]);
    let request = json!({"tool":name,"args":args,"owner":std::process::id()});
    if request.to_string().len() > 8192 {
        return Err("Windows-Use request exceeds its size limit.".into());
    }
    let data = serde_json::to_vec(&json!({
        "script": include_str!("windows_automation.ps1"),
        "request": request,
    }))
    .map_err(|_| "Invalid Windows-Use request.")?;
    let result = execution::run_limited(
        process,
        Some(data),
        cancel,
        Arc::new(|_| {}),
        std::time::Duration::from_secs(12),
    )?;
    if result["exitCode"] != 0 {
        return Err("Windows accessibility request failed or timed out.".into());
    }
    let value: Value = serde_json::from_str(result["output"].as_str().unwrap_or(""))
        .map_err(|_| "Invalid or oversized Windows accessibility response.")?;
    if let Some(error) = value["error"].as_str() {
        return Err(error.into());
    }
    Ok(value)
}

pub fn workspace_tool(name: &str, args: &Value) -> Result<Option<&'static str>> {
    match name {
        "shell_tool" => Ok(Some("execute_command")),
        "file_tool" => match args["action"].as_str() {
            Some("read") => Ok(Some("read_file")),
            Some("list") => Ok(Some("list_directory")),
            Some("write") => Ok(Some("write_file")),
            Some("delete") => Ok(Some("delete_windows_file")),
            _ => Err("Choose read, list, write or delete inside the workspace.".into()),
        },
        _ => Ok(None),
    }
}

pub fn label(name: &str, args: &Value) -> String {
    let action = match name {
        "app_tool" => match args["action"].as_str() {
            Some("list") => "List open apps",
            Some("inspect") => "Inspect app accessibility",
            Some("launch") => "Open app",
            Some("switch") => "Switch app",
            Some("resize") => "Resize app",
            Some("close") => "Close app",
            _ => "App action",
        },
        "click_tool" => "Invoke control",
        "type_tool" => "Set field value",
        "scroll_tool" => "Scroll control",
        "shortcut_tool" => "Send shortcut",
        "shell_tool" => "Run workspace PowerShell",
        "vdm_tool" => match args["action"].as_str() {
            Some("open") => "Open Task View",
            Some("create") => "Create virtual desktop",
            Some("switch") => "Switch virtual desktop",
            Some("rename") => "Rename virtual desktop",
            _ => "Inspect virtual desktop",
        },
        _ => "Access workspace file",
    };
    format!("Windows · {action}")
}
