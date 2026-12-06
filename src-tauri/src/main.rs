#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activity;
mod agent;
mod agent_context;
mod autoroute;
mod cli;
mod comfy;
mod compaction;
mod companion;
mod companion_geometry;
mod execution;
mod first_responder;
mod forge;
mod forge_review;
mod git_credential;
mod git_io;
mod ide;
mod image_attachments;
mod issue_tasks;
mod legacy;
mod legacy_recovery;
mod mcp;
mod memory;
mod native_update;
mod profile_validation;
mod providers;
mod rebase;
mod ssh_setup;
mod web;
mod windows_automation;
mod workflow;
include!("task_commands.rs");
mod remote_ide;
mod remote_source;
mod repository;
mod source_control;
mod ssh_clone;
mod tool_output;
mod update_transaction;
include!("runtime_commands.rs");

use cloudcode_core::{
    ChatPage, ChatSummary, DirectoryPage, FileContent, Profile, Store, Uuid, Workspace,
};
use serde::{Deserialize, Serialize};
use std::{io::Write, path::PathBuf, sync::Arc};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

#[derive(Clone)]
struct HealthCheck(Option<PathBuf>);
#[derive(Clone)]
struct MemoryTarget(
    std::sync::Arc<std::sync::atomic::AtomicBool>,
    std::sync::Arc<std::sync::atomic::AtomicU8>,
);
#[cfg(windows)]
fn set_webview_memory_target(view: tauri::webview::PlatformWebview, low: bool) -> bool {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;
    let target = if low {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    unsafe {
        view.controller()
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_19>())
            .and_then(|core| core.SetMemoryUsageTargetLevel(target))
            .is_ok()
    }
}

#[cfg(windows)]
fn reclaim_idle_renderer(view: tauri::webview::PlatformWebview) {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows_core::w;

    let completed = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
    unsafe {
        if let Ok(core) = view.controller().CoreWebView2() {
            // Reclaim unused objects in this renderer without reloading its document.
            let _ = core.CallDevToolsProtocolMethod(
                w!("HeapProfiler.collectGarbage"),
                w!("{}"),
                &completed,
            );
        }
    }
}

#[cfg(windows)]
fn apply_memory_policy(window: &tauri::WebviewWindow) {
    use std::sync::atomic::Ordering;
    let state = window.state::<MemoryTarget>();
    let level = if window.is_visible().unwrap_or(true) && !window.is_minimized().unwrap_or(false) {
        0
    } else {
        1
    };
    if state.1.swap(level, Ordering::SeqCst) == level {
        return;
    }
    let supported = state.0.clone();
    let target = state.1.clone();
    let failed = target.clone();
    if window
        .with_webview(move |view| {
            if set_webview_memory_target(view, level == 1) {
                supported.store(true, Ordering::SeqCst);
            } else {
                target.store(255, Ordering::SeqCst);
            }
        })
        .is_err()
    {
        failed.store(255, Ordering::SeqCst);
    }
}

type Shared = std::result::Result<Arc<Store>, String>;
type Result<T> = std::result::Result<T, String>;
fn id(value: &str) -> Result<Uuid> {
    Uuid::parse_str(value).map_err(|_| "Invalid workspace or chat ID.".into())
}
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap {
    profile: Profile,
    data_directory: String,
    migrated: Vec<&'static str>,
    imported_ssh: serde_json::Value,
}

#[tauri::command]
async fn bootstrap(state: State<'_, Shared>) -> Result<Bootstrap> {
    let store = state.inner().clone()?;
    let directory = store.root().to_path_buf();
    blocking(move || {
        Ok(Bootstrap {
            profile: store.snapshot()?,
            imported_ssh: legacy::bindings(&store)?,
            data_directory: directory.display().to_string(),
            migrated: vec![
                "preferences",
                "local workspaces",
                "text file editor",
                "local chat notes",
            ],
        })
    })
    .await
}

#[tauri::command]
async fn select_workspace(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Shared>,
) -> Result<Option<Workspace>> {
    let store = state.inner().clone()?;
    blocking(move || {
        let Some(folder) = app
            .dialog()
            .file()
            .set_parent(&window)
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        let folder = folder.into_path().map_err(|error| error.to_string())?;
        Ok(Some(store.add_workspace(folder)?))
    })
    .await
}

#[tauri::command]
async fn set_preference(state: State<'_, Shared>, key: String, value: String) -> Result<()> {
    let store = state.inner().clone()?;
    blocking(move || store.set_preference(&key, &value)).await
}

#[tauri::command]
async fn read_directory(
    state: State<'_, Shared>,
    workspace_id: String,
    relative_path: String,
) -> Result<DirectoryPage> {
    let store = state.inner().clone()?;
    let workspace = id(&workspace_id)?;
    blocking(move || {
        if remote_ide::target(&store,workspace)?.is_some(){return Err("Use the remote Explorer tree for this SSH workspace. Local reference directories are not the remote filesystem.".into());}
        store.directory(workspace,&relative_path)
    }).await
}

#[tauri::command]
async fn read_file(
    state: State<'_, Shared>,
    workspace_id: String,
    relative_path: String,
) -> Result<FileContent> {
    let store = state.inner().clone()?;
    let workspace = id(&workspace_id)?;
    blocking(move || {
        if let Some(target) = remote_ide::target(&store, workspace)? {
            return serde_json::from_value(remote_ide::call(
                &target,
                "read",
                &relative_path,
                None,
                None,
            )?)
            .map_err(|e| e.to_string());
        }
        store.read_file(workspace, &relative_path)
    })
    .await
}

#[tauri::command]
async fn write_file(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Shared>,
    workspace_id: String,
    relative_path: String,
    content: String,
    expected: String,
) -> Result<FileContent> {
    if content.len() > 2 * 1024 * 1024 {
        return Err("Text files are limited to 2 MiB in this preview.".into());
    }
    let store = state.inner().clone()?;
    let workspace = id(&workspace_id)?;
    blocking(move || {
        if let Some(target) = remote_ide::target(&store, workspace)? {
            let confirmed = app
                .dialog()
                .message(format!(
                    "Save {} bytes to remote {:?}, relative file {:?}?",
                    content.len(),
                    target,
                    relative_path
                ))
                .title("Approve remote file edit")
                .parent(&window)
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show();
            if !confirmed {
                return Err("File save cancelled. Your editor draft was preserved.".into());
            }
            if serde_json::to_value(remote_ide::target(&store, workspace)?).ok()
                != serde_json::to_value(Some(&target)).ok()
            {
                return Err("SSH binding changed after review; save cancelled.".into());
            }
            return serde_json::from_value(remote_ide::call(
                &target,
                "write",
                &relative_path,
                Some(&content),
                Some(&expected),
            )?)
            .map_err(|e| e.to_string());
        }
        let target = store.resolve(workspace, &relative_path, true)?;
        let confirmed = app
            .dialog()
            .message(format!("Save {} bytes to {:?}?", content.len(), target))
            .title("Approve file edit")
            .parent(&window)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show();
        if !confirmed {
            return Err("File save cancelled. Your editor draft was preserved.".into());
        }
        store.write_file(workspace, &relative_path, &content, &expected)
    })
    .await
}

#[tauri::command]
async fn list_chats(state: State<'_, Shared>, workspace_id: String) -> Result<Vec<ChatSummary>> {
    let store = state.inner().clone()?;
    let workspace = id(&workspace_id)?;
    blocking(move || store.list_chats(workspace)).await
}

#[tauri::command]
async fn create_chat(
    state: State<'_, Shared>,
    workspace_id: String,
    title: String,
) -> Result<ChatSummary> {
    let store = state.inner().clone()?;
    let workspace = id(&workspace_id)?;
    blocking(move || store.create_chat(workspace, &title)).await
}

#[tauri::command]
async fn chat_page(
    state: State<'_, Shared>,
    workspace_id: String,
    chat_id: String,
    offset: Option<usize>,
) -> Result<ChatPage> {
    let store = state.inner().clone()?;
    let workspace = id(&workspace_id)?;
    let chat = id(&chat_id)?;
    blocking(move || store.chat_page(workspace, chat, offset)).await
}

#[tauri::command]
async fn append_message(
    state: State<'_, Shared>,
    workspace_id: String,
    chat_id: String,
    content: String,
) -> Result<ChatPage> {
    let store = state.inner().clone()?;
    let workspace = id(&workspace_id)?;
    let chat = id(&chat_id)?;
    blocking(move || store.append_message(workspace, chat, &content)).await
}

#[tauri::command]
async fn rename_chat(
    state: State<'_, Shared>,
    workspace_id: String,
    chat_id: String,
    title: String,
) -> Result<()> {
    let store = state.inner().clone()?;
    let workspace = id(&workspace_id)?;
    let chat = id(&chat_id)?;
    blocking(move || store.rename_chat(workspace, chat, &title)).await
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum WindowAction {
    Minimize,
    ToggleMaximize,
    Close,
    RefreshVisibility,
    ReclaimIdleChat,
}

#[tauri::command]
fn window_action(window: WebviewWindow, action: WindowAction) -> Result<()> {
    if window.label() != "main" {
        return Err("This window cannot control the main app.".into());
    }
    match action {
        WindowAction::Minimize => window.minimize(),
        WindowAction::ToggleMaximize => {
            if window.is_maximized().map_err(|error| error.to_string())? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        WindowAction::Close => window.close(),
        WindowAction::RefreshVisibility => {
            #[cfg(windows)]
            apply_memory_policy(&window);
            Ok(())
        }
        WindowAction::ReclaimIdleChat => {
            #[cfg(windows)]
            return window
                .with_webview(reclaim_idle_renderer)
                .map_err(|error| error.to_string());
            #[cfg(not(windows))]
            Ok(())
        }
    }
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn health_complete(
    app: AppHandle,
    window: WebviewWindow,
    health: State<'_, HealthCheck>,
    store: State<'_, Shared>,
    native: State<'_, NativeRuntime>,
    frontend_ready: bool,
) -> Result<()> {
    let file = health
        .0
        .as_ref()
        .ok_or("Native health checks are disabled.")?;
    if window.label() != "main" || !frontend_ready {
        return Err("Invalid native health request.".into());
    }
    let store = store.inner().clone()?;
    let profile = store.snapshot()?;
    let workspace = profile
        .workspaces
        .first()
        .ok_or("Health workspace missing.")?;
    let chats = store.list_chats(workspace.id)?;
    let chat = chats
        .iter()
        .find(|chat| chat.title == "Native renamed")
        .ok_or("Health chat missing.")?;
    let page = store.chat_page(workspace.id, chat.id, None)?;
    if page.messages != ["Native bridge note"] || page.title != "Native renamed" {
        return Err("Native chat checks did not complete.".into());
    }
    let execution_expected =
        std::env::args().any(|arg| arg.starts_with("--rust-provider-fixture="));
    if execution_expected {
        let runtime = native.inner().clone()?;
        let runs = runtime.records(workspace.id)?;
        let run = runs
            .iter()
            .find(|run| run.status == "completed")
            .ok_or("Native agent did not complete.")?;
        let record: agent::Record = serde_json::from_slice(
            &std::fs::read(store.root().join("runs").join(format!("{}.json", run.id)))
                .map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        if !record.messages.iter().any(|m| {
            m["role"] == "tool"
                && m["content"]
                    .as_str()
                    .is_some_and(|c| c.contains("native-runtime-fixture"))
        }) {
            return Err("Native command result missing.".into());
        }
    }
    let report = serde_json::json!({ "healthNonce":std::env::args().find_map(|a|a.strip_prefix("--native-update-nonce=").map(str::to_owned)), "memoryPolicySupported":app.state::<MemoryTarget>().0.load(std::sync::atomic::Ordering::SeqCst), "memoryTargetLevel":app.state::<MemoryTarget>().1.load(std::sync::atomic::Ordering::SeqCst), "nativeCompanionWindow":!std::env::args().any(|a|a=="--rust-long-session"), "nativeMcpSettings": true, "nativeAutoroute": execution_expected, "nativeExecution": execution_expected, "canonicalIde": true, "ok": true, "nativeBridge": true, "frontendReady": true, "isolatedProfile": true, "chatPersistence": true, "workspaceScoped": true });
    let mut target = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file)
        .map_err(|error| error.to_string())?;
    target
        .write_all(report.to_string().as_bytes())
        .map_err(|error| error.to_string())?;
    target.sync_all().map_err(|error| error.to_string())?;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(150));
        app.exit(0);
    });
    Ok(())
}

#[tauri::command]
fn health_failure(app: AppHandle, health: State<'_, HealthCheck>, error: String) -> Result<()> {
    let file = health.0.as_ref().ok_or("Health diagnostics disabled.")?;
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file)
        .map_err(|e| e.to_string())?;
    output
        .write_all(
            serde_json::json!({"ok":false,"error":execution::bounded(&error, 4000)})
                .to_string()
                .as_bytes(),
        )
        .map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        app.exit(1);
    });
    Ok(())
}

fn main() {
    if let Some(path) =
        std::env::args().find_map(|a| a.strip_prefix("--rust-data-check=").map(str::to_owned))
    {
        if profile_validation::check(std::path::Path::new(&path)).is_err() {
            std::process::exit(1);
        }
        return;
    }

    if let Some(path) = std::env::args()
        .skip_while(|a| a != "--cloudcode-native-update")
        .nth(1)
    {
        if native_update::helper(std::path::Path::new(&path)).is_err() {
            std::process::exit(1);
        }
        return;
    }

    if std::env::args().any(|arg| arg == "--cloudcode-rebase-editor") {
        if rebase::helper().is_err() {
            std::process::exit(1);
        }
        return;
    }

    if std::env::args().any(|arg| arg == "--cloudcode-git-credential") {
        if git_credential::helper().is_err() {
            std::process::exit(1);
        }
        return;
    }
    if std::env::args().any(|arg| arg == "--suppress-auth-browser") {
        return;
    }
    #[cfg(windows)]
    if std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_none() {
        // CloudCode uses a text-first UI; software rendering avoids large GPU surface caches.
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--disable-gpu");
    }
    let health_file =
        std::env::args().find_map(|arg| arg.strip_prefix("--rust-health=").map(PathBuf::from));
    #[cfg(windows)]
    if let Some(file) = &health_file {
        if let Some(parent) = file.parent() {
            std::env::set_var(
                "WEBVIEW2_USER_DATA_FOLDER",
                parent.join(format!("webview-health-{}", Uuid::new_v4())),
            );
        }
    }
    let health_setup = health_file.clone();
    let benchmark_profile = if cfg!(debug_assertions) {
        std::env::args().find_map(|arg| {
            arg.strip_prefix("--rust-benchmark-profile=")
                .map(PathBuf::from)
        })
    } else {
        None
    };
    if let Some(root) = &benchmark_profile {
        let temp = std::env::temp_dir()
            .canonicalize()
            .expect("Temporary directory unavailable");
        let canonical = root
            .canonicalize()
            .expect("Benchmark profile must already exist");
        assert!(
            canonical.starts_with(temp)
                && canonical
                    .file_name()
                    .and_then(|v| v.to_str())
                    .is_some_and(|v| v.starts_with("cloudcode-shell-")),
            "Benchmark profiles must use a temporary cloudcode-shell directory"
        );
        assert!(
            std::fs::read_dir(&canonical)
                .expect("Cannot inspect profile")
                .next()
                .is_none(),
            "Benchmark profile must be empty"
        );
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(HealthCheck(health_file.clone()))
        .manage(MemoryTarget(std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),std::sync::Arc::new(std::sync::atomic::AtomicU8::new(255))))
        .setup(move |app| {
            let root = if let Some(file) = &health_setup {
                if !file.is_absolute() || file.exists() { return Err(std::io::Error::other("Use a new absolute health report path.").into()); }
                file.parent().ok_or_else(|| std::io::Error::other("Invalid health report path."))?.join("profile")
            } else if let Some(root)=&benchmark_profile { root.clone() } else { app.path().app_data_dir()?.join("profile-v1") };
            let store = Store::open(root).map(Arc::new);
            if benchmark_profile.is_some() {
                let store=store.as_ref().map_err(|e|std::io::Error::other(e.clone()))?;
                let fixture=store.root().join("fixture");std::fs::create_dir(&fixture)?;
                store.add_workspace(fixture).map_err(std::io::Error::other)?;
            }
            if health_setup.is_some() {
                let store = store.as_ref().map_err(|error| std::io::Error::other(error.clone()))?;
                let folder = store.root().join("fixture"); std::fs::create_dir_all(&folder)?;
                std::fs::write(folder.join("example.txt"), "Native file fixture")?;
                let git=std::process::Command::new("git").args(["init","--initial-branch=main"]).current_dir(&folder).output()?;
                if !git.status.success(){return Err(std::io::Error::other("Cannot initialize isolated Source Control health fixture").into());}
                let fixture_workspace=store.add_workspace(folder).map_err(std::io::Error::other)?;
                std::fs::write(store.root().join("recovered-tasks.json"),serde_json::to_vec(&serde_json::json!([{"id":"41111111-2222-4333-8444-555555555555","workspaceId":fixture_workspace.id,"state":"RequiresReview","evidence":{"title":"Recovered task fixture","branch":"existing-fixture"},"note":"No commands replayed."}]))?)?;
                if !std::env::args().any(|a|a=="--rust-long-session"){if let Some(window) = app.get_webview_window("main") { window.hide()?; }}
            }
            let runtime = match &store { Ok(store) => agent::Runtime::open(store.clone()).map(Arc::new), Err(error) => Err(error.clone()) };
            if health_setup.is_some() {
                if let Some(url)=std::env::args().find_map(|arg|arg.strip_prefix("--rust-provider-fixture=").map(str::to_owned)).filter(|value|reqwest::Url::parse(value).ok().is_some_and(|url|url.scheme()=="http"&&url.host_str()==Some("127.0.0.1"))) {
                    if let Ok(runtime)=&runtime { runtime.save_provider(providers::Provider { id: Uuid::parse_str("11111111-2222-4333-8444-555555555555").map_err(std::io::Error::other)?,name:"Native fixture".into(),kind:"compatible".into(),base_url:url,model:"fixture".into() },None).map_err(std::io::Error::other)?; }
                }
            }
            let ide=match &store { Ok(store)=>ide::Ide::open(store.clone()).map(Arc::new),Err(error)=>Err(error.clone()) };
            app.manage(ide);
            app.manage(runtime);
            app.manage(store);
            #[cfg(windows)]
            if let Some(window)=app.get_webview_window("main"){apply_memory_policy(&window);}
            if health_setup.is_none(){let state=app.state::<NativeRuntime>();if let Ok(runtime)=state.inner(){runtime.companion.apply(app.handle()).map_err(std::io::Error::other)?;}}
            Ok(())
        })
        .on_window_event(|window,_event| {
            #[cfg(windows)]
            if window.label()=="main"&&matches!(_event,tauri::WindowEvent::Focused(_)|tauri::WindowEvent::Resized(_)){if let Some(webview)=window.app_handle().get_webview_window("main"){apply_memory_policy(&webview);}}
            if window.label()=="main" && matches!(_event,tauri::WindowEvent::CloseRequested{..}) {
                if let Some(pet)=window.app_handle().get_webview_window("companion"){let _=pet.close();}
            }
            if window.label()=="companion" {
                #[cfg(windows)]
                if matches!(_event, tauri::WindowEvent::Focused(_) | tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. }) {
                    if let Some(pet) = window.app_handle().get_webview_window("companion") {
                        let _ = companion::remove_native_frame(&pet);
                    }
                }
                let visible=window.is_visible().unwrap_or(false)&&!window.is_minimized().unwrap_or(true);
                if let Ok(runtime)=window.app_handle().state::<NativeRuntime>().inner(){runtime.companion.visibility(visible);if matches!(_event,tauri::WindowEvent::Moved(_)|tauri::WindowEvent::ScaleFactorChanged{..}|tauri::WindowEvent::Focused(true)){if let Some(webview)=window.app_handle().get_webview_window("companion"){runtime.companion.displays_changed(&webview);}}}
            }
        })
        .on_page_load(move |webview, payload| {
            if health_file.is_none() || payload.event() != tauri::webview::PageLoadEvent::Finished { return; }
            if webview.label()=="companion" {
                let _=webview.eval(r#"(async()=>{
                    const invoke=window.__TAURI_INTERNALS__.invoke;
                    for(let i=0;i<200&&!document.querySelector('.duck-character');i++)await new Promise(r=>setTimeout(r,20));
                    if(!document.querySelector('.duck-character'))return;
                    let visible=false;for(let i=0;i<300;i++){if((await invoke('companion_state')).windowVisible){visible=true;break;}await new Promise(resolve=>setTimeout(resolve,20));}if(!visible)return;
                    await new Promise(resolve=>setTimeout(resolve,100));
                    for(const command of ['bootstrap','runtime_providers','ssh_config_hosts','terminal_open','agent_approve','forge_connections','agent_context_catalog','agent_skill_save','legacy_task_list','agent_chat_history','companion_settings','companion_publish','write_file']){
                        let denied=false;try{await invoke(command,{});}catch{denied=true;}if(!denied)return;
                    }
                    let leaked=false;
                    const handler=window.__TAURI_INTERNALS__.transformCallback(()=>{leaked=true;});
                    let deniedListener=false;try{await invoke('plugin:event|listen',{event:'rust-runtime',target:{kind:'Any'},handler});}catch{deniedListener=true;}if(!deniedListener)return;
                    let context;
                    for(let i=0;i<1000;i++){context=(await invoke('companion_state')).context;if(context?.canSend)break;await new Promise(r=>setTimeout(r,20));}
                    if(!context?.canSend)return;
                    const waitFor=async selector=>{
                        for(let i=0;i<250;i++){
                            const element=document.querySelector(selector);
                            if(element&&!element.disabled)return element;
                            await new Promise(resolve=>setTimeout(resolve,20));
                        }
                        throw new Error('Companion control unavailable: '+selector);
                    };
                    (await waitFor('.duck-status')).click();
                    const field=await waitFor('[aria-label="Message from desktop companion"]');
                    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Native companion fixture prompt');
                    field.dispatchEvent(new Event('input',{bubbles:true}));
                    (await waitFor('[aria-label="Send companion message"]')).click();
                    for(let i=0;i<1000;i++){const c=(await invoke('companion_state')).context;if(c?.messages.some(m=>m.role==='user'&&m.content==='Native companion fixture prompt')&&!c.busy)break;await new Promise(r=>setTimeout(r,20));}
                    if(leaked)return;
                    await invoke('companion_action',{action:'hide',value:null});
                })()"#);
                return;
            }
            let script = r#"(async () => {
                const invoke = window.__TAURI_INTERNALS__.invoke;
                const state = await invoke('bootstrap');
                const workspaceId = state.profile.workspaces[0].id;
                const file = await invoke('read_file', { workspaceId, relativePath: 'example.txt' });
                if (file.content !== 'Native file fixture') throw new Error('Native read failed');
                const gitState=await invoke('repository_source',{workspaceId,request:{action:'status'},operationId:crypto.randomUUID(),sessionId:null});
                if(gitState.branch!=='main'||!gitState.files.some(file=>file.path==='example.txt'))throw new Error('Native Source Control status failed');
                const patch=await invoke('repository_source',{workspaceId,request:{action:'diff',file:'example.txt'},operationId:crypto.randomUUID(),sessionId:null});
                if(!patch.output.includes('+Native file fixture'))throw new Error('Native Source Control patch failed');
                if(!Array.isArray(await invoke('issue_task_list',{workspaceId})))throw new Error('Native issue-task IPC failed');
                if(!Array.isArray(await invoke('repository_rebase_list',{workspaceId})))throw new Error('Native rebase IPC failed');
                let taskBound=false;try{await invoke('issue_task_create',{workspaceId,sessionId:null,connectionId:crypto.randomUUID(),repository:'fixture/unbound',issueNumber:1,providerId:crypto.randomUUID(),baseBranch:'main'});}catch(error){taskBound=String(error).includes('Clone or open');}if(!taskBound)throw new Error('Unbound task was not rejected by the native profile guard');
                let taskForged=false;try{await invoke('issue_task_operation',{workspaceId,taskId:crypto.randomUUID(),input:{action:'push',approved:true}});}catch(error){taskForged=String(error).toLowerCase().includes('unknown field');}if(!taskForged)throw new Error('Task accepted renderer-supplied approval flags');
                let forged=false;try{await invoke('repository_source',{workspaceId,request:{action:'stage',file:'example.txt',approved:true},operationId:crypto.randomUUID()});}catch{forged=true;}if(!forged)throw new Error('Renderer approval flag was accepted');
                let rejected = false;
                try { await invoke('read_file', { workspaceId, relativePath: '../outside' }); } catch { rejected = true; }
                if (!rejected) throw new Error('Traversal was allowed');
                const chat = await invoke('create_chat', { workspaceId, title: 'Native topic' });
                await invoke('append_message', { workspaceId, chatId: chat.id, content: 'Native bridge note' });
                await invoke('rename_chat', { workspaceId, chatId: chat.id, title: 'Native renamed' });
                const page = await invoke('chat_page', { workspaceId, chatId: chat.id });
                if (page.total !== 1 || page.messages[0] !== 'Native bridge note') throw new Error('Native paging failed');
                const fixture = __PROVIDER_FIXTURE__;
                if (fixture) {
                    const longSession=__LONG_SESSION__;
                    const measure=async(stage,recordId='')=>{const id=crypto.randomUUID();await invoke('runtime_save_provider',{provider:{id,name:'Isolated workload '+stage,kind:'compatible',baseUrl:fixture+'/benchmark/'+stage+(recordId?'/'+recordId:''),model:'fixture'},key:null});await invoke('runtime_models',{providerId:id});};
                    const lifecycle=__LIFECYCLE__;if(longSession&&lifecycle){await measure('startup');await new Promise(r=>setTimeout(r,3000));await measure('idle');}
                    const profile = { id: '11111111-2222-4333-8444-555555555555', name: 'Native fixture', kind: 'compatible', baseUrl: fixture, model: 'fixture' };
                    await invoke('runtime_save_provider', { provider: profile, key: null });
                    const models = await invoke('runtime_models', { providerId: profile.id });
                    if (!models.includes('fixture')) throw new Error('Native model discovery failed');
                    if (!await invoke('runtime_probe', { providerId: profile.id })) throw new Error('Native tool probe failed');
                    const broken = { ...profile, id:'21111111-2222-4333-8444-555555555555', name:'Unavailable fixture', model:'missing-fixture' };
                    const route = { id:'31111111-2222-4333-8444-555555555555', name:'Native Autoroute fixture', kind:'autoroute', baseUrl:'', model:'auto/coding' };
                    await invoke('runtime_save_provider',{provider:broken,key:null});
                    await invoke('runtime_save_provider',{provider:route,key:null});
                    await invoke('runtime_autoroute',{config:{providerIds:[broken.id,profile.id],localOnly:false}});
                    const routeModels=await invoke('runtime_models',{providerId:route.id});
                    if(!routeModels.includes('auto/offline'))throw new Error('Native route discovery failed');
                    if(!await invoke('runtime_probe',{providerId:route.id}))throw new Error('Native route fallback check failed');

                    for(let i=0;i<200 && !document.querySelector('.workspace-viewbar');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(!document.querySelector('.workspace-viewbar'))throw new Error('Canonical IDE did not mount');
                    const workspaceButton = [...document.querySelectorAll('.workspace-entry')].find(button=>button.title===state.profile.workspaces[0].name); workspaceButton.click();
                    for (let i=0;i<100 && !document.querySelector('[aria-label="Native interactive terminal"]');i++) await new Promise(resolve=>setTimeout(resolve,20));
                    if (!document.querySelector('[aria-label="Native interactive terminal"]')) throw new Error('Native runtime UI missing');
                    const modelPicker=()=>document.querySelector('[aria-label="Model"]');
                    for(let i=0;i<100 && modelPicker()?.value!=='fixture';i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(modelPicker()?.value!=='fixture')throw new Error('Fixture model did not load');
                    const setup=document.getElementById('native-provider-setup');
                    const configButton=document.querySelector('[aria-controls="native-provider-setup"]');
                    if(!setup?.hidden||configButton?.getAttribute('aria-expanded')!=='false')throw new Error('Saved model should start with setup collapsed');
                    configButton.click();
                    for(let i=0;i<100&&setup.hidden;i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(setup.hidden)throw new Error('Configure did not reveal provider controls');
                    const modelInput=modelPicker();
                    const setModel=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
                    setModel.call(modelInput,'');modelInput.dispatchEvent(new Event('input',{bubbles:true}));
                    for(let i=0;i<100&&!document.getElementById('native-send-block-reason')?.textContent.includes('Choose a model');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(!document.getElementById('native-send-block-reason')?.textContent.includes('Choose a model'))throw new Error('Missing model blocker did not appear');
                    setModel.call(modelInput,'fixture');modelInput.dispatchEvent(new Event('input',{bubbles:true}));
                    for(let i=0;i<100&&document.getElementById('native-send-block-reason');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    const sshSetupButton=[...document.querySelectorAll('button')].find(button=>button.textContent==='Add SSH connection');
                    if(!sshSetupButton)throw new Error('Add SSH connection is missing');
                    sshSetupButton.click();
                    const sshSetup=()=>document.querySelector('dialog[aria-label="Add SSH connection"][open]');
                    for(let i=0;i<100&&!sshSetup();i++)await new Promise(resolve=>setTimeout(resolve,20));
                    const sshForm=sshSetup();
                    if(!sshForm||sshForm.querySelector('[aria-label="SSH alias"]')?.value!=='')throw new Error('SSH setup did not open with a blank destination');
                    sshForm.querySelector('button[type="submit"]').click();
                    for(let i=0;i<100&&!sshForm.querySelector('[role="alert"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(!sshForm.querySelector('[role="alert"]')?.textContent.includes('hostname'))throw new Error('SSH setup did not validate a missing destination');
                    const sshHost=sshForm.querySelector('[aria-label="SSH alias"]');
                    setModel.call(sshHost,'user@example.com');sshHost.dispatchEvent(new Event('input',{bubbles:true}));
                    for(let i=0;i<100&&sshHost.value!=='user@example.com';i++)await new Promise(resolve=>setTimeout(resolve,20));
                    sshForm.querySelector('button[type="submit"]').click();
                    for(let i=0;i<100&&!sshForm.querySelector('[role="alert"]')?.textContent.includes('absolute remote directory');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(!sshForm.querySelector('[role="alert"]')?.textContent.includes('absolute remote directory'))throw new Error('SSH setup did not validate the remote directory');
                    sshForm.dispatchEvent(new Event('cancel',{cancelable:true}));
                    for(let i=0;i<100&&sshSetup();i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(sshSetup())throw new Error('SSH setup did not close without connecting');
                    [...document.querySelectorAll('button')].find(button=>button.textContent==='Fetch models').click();
                    const fetched=()=>document.querySelector('[aria-label="Fetched models"]');
                    for(let i=0;i<100&&!fetched()?.querySelector('option[value="fixture-alternate"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(!fetched()?.querySelector('option[value="fixture-alternate"]'))throw new Error('Fetched models dropdown did not list the alternate model');
                    fetched().value='fixture-alternate';fetched().dispatchEvent(new Event('change',{bubbles:true}));
                    for(let i=0;i<100&&modelPicker()?.value!=='fixture-alternate';i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(modelPicker()?.value!=='fixture-alternate')throw new Error('Fetched model selection did not update the connection');
                    const activeModel=document.querySelector('[role="combobox"][aria-label="Active model"]');
                    activeModel.focus();
                    activeModel.dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}));
                    for(let i=0;i<100&&activeModel.getAttribute('aria-expanded')!=='true';i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(activeModel.getAttribute('aria-expanded')!=='true'||document.activeElement!==activeModel)throw new Error('Keyboard did not open or focus the model list');
                    activeModel.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
                    for(let i=0;i<100&&activeModel.getAttribute('aria-expanded')==='true';i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(activeModel.getAttribute('aria-expanded')!=='false'||document.activeElement!==activeModel)throw new Error('Escape did not close the model list and keep focus');
                    for(let i=0;i<100 && ![...document.querySelectorAll('select option')].some(option=>option.value===route.id);i++)await new Promise(resolve=>setTimeout(resolve,20));
                    const connectionSelect=[...document.querySelectorAll('label')].find(label=>label.textContent.startsWith('Saved connection')).querySelector('select');
                    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(connectionSelect,route.id);connectionSelect.dispatchEvent(new Event('change',{bubbles:true}));
                    for(let i=0;i<100 && !document.querySelector('[aria-label="Autoroute connections"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(!document.querySelector('[aria-label="Autoroute connections"]'))throw new Error('Native routing controls missing');
                    if(!['auto/coding','auto/offline'].every(value=>[...modelPicker().options].some(option=>option.value===value)))throw new Error('Autoroute dropdown did not expose both routes');
                    [...document.querySelectorAll('button')].find(button=>button.textContent==='Check agent tools').click();
                    for (let i=0;i<150 && !document.body.innerText.includes('Ready for agent tools.');i++) await new Promise(resolve=>setTimeout(resolve,20));
                    [...document.querySelectorAll('button')].find(button=>button.textContent==='+ New terminal tab').click();
                    let tabs = [];
                    for (let i=0;i<100;i++) { tabs=await invoke('terminal_list',{workspaceId}); if(tabs.length)break; await new Promise(resolve=>setTimeout(resolve,20)); }
                    if (!tabs.length) throw new Error('Native terminal UI did not create a session');
                    const session = tabs[0].id;
                    await invoke('terminal_write', { sessionId:session, data:'echo native-pty-fixture\r' });
                    const mode = [...document.querySelectorAll('label')].find(label=>label.textContent.includes('Plan Mode (read only)')).querySelector('input'); mode.click();
                    const agentSettings=document.querySelector('[aria-label="Agent and skills"]');if(!agentSettings)throw new Error('Native agent controls missing');agentSettings.open=true;
                    for(let i=0;i<150&&![...agentSettings.querySelectorAll('summary')].some(s=>s.textContent==='Manage custom skills');i++)await new Promise(r=>setTimeout(r,20));
                    const manage=[...agentSettings.querySelectorAll('summary')].find(s=>s.textContent==='Manage custom skills');if(!manage)throw new Error('Agent catalog did not load: '+agentSettings.textContent.slice(0,1200));manage.parentElement.open=true;
                    const tagField=document.querySelector('[aria-label="Custom skill tag"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(tagField,'fixture-review');tagField.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,30));
                    const instructions=document.querySelector('[aria-label="Custom skill instructions"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(instructions,'Verify actual tool results. NATIVE_SKILL_FIXTURE');instructions.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,30));
                    [...agentSettings.querySelectorAll('button')].find(b=>b.textContent==='Add skill').click();
                    for(let i=0;i<100&&!document.querySelector('[aria-label="Use skill fixture-review"]');i++)await new Promise(r=>setTimeout(r,20));
                    const role=document.querySelector('[aria-label="Agent profile"]');role.value='agency-code-reviewer';role.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,30));document.querySelector('[aria-label="Use skill fixture-review"]').click();await new Promise(r=>setTimeout(r,30));
                    const recovered=document.querySelector('[aria-label="Recovered legacy tasks"]');if(!recovered)throw new Error('Recovered task view missing');recovered.open=true;const recoveredButton=[...recovered.querySelectorAll('button')].find(b=>b.textContent==='Recovered task fixture');if(!recoveredButton)throw new Error('Recovered task missing');recoveredButton.click();for(let i=0;i<100&&!recovered.querySelector('pre');i++)await new Promise(r=>setTimeout(r,20));if(!recovered.querySelector('pre')?.textContent.includes('existing-fixture'))throw new Error('Recovered task evidence missing');recovered.open=false;
                    const prompt = document.querySelector('[aria-label="Native agent prompt"]');
                    if(!prompt?.checkVisibility())throw new Error('Native chat composer is hidden');
                    const composer=document.querySelector('.native-chat-composer');
                    const scroller=document.querySelector('.native-chat-scroll');
                    const toolbar=composer?.querySelector('.native-composer-toolbar');
                    if(!toolbar||!scroller||scroller.contains(composer))throw Error('Composer should sit outside the conversation scroll area');
                    const controls=[toolbar.querySelector('.native-attachment-menu button'),...toolbar.querySelectorAll('.native-composer-trigger,.native-composer-send')].filter(b=>b?.checkVisibility());
                    const row=controls[0].getBoundingClientRect().top;
                    if(controls.some(b=>Math.abs(b.getBoundingClientRect().top-row)>2))throw Error('Composer controls are not aligned in a single row');
                    const initialBottom=composer.getBoundingClientRect().bottom;
                    const overflow=document.createElement('div');overflow.style.height='1400px';scroller.append(overflow);scroller.scrollTop=550;
                    if(scroller.scrollTop===0||Math.abs(composer.getBoundingClientRect().bottom-initialBottom)>1)throw Error('Composer moved while scrolling history');
                    overflow.remove();scroller.scrollTop=0;
                    const modelTrigger=toolbar.querySelector('.native-composer-model');
                    modelTrigger.click();await new Promise(r=>setTimeout(r,40));
                    if(modelTrigger.getAttribute('aria-expanded')!=='true'||!document.querySelector('[aria-label="Composer model"]')?.checkVisibility())throw Error('Composer model picker did not open');
                    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
                    await new Promise(r=>setTimeout(r,40));
                    if(document.activeElement!==modelTrigger||modelTrigger.getAttribute('aria-expanded')!=='false')throw Error('Composer menu did not return keyboard focus');
                    composer.style.maxWidth='400px';await new Promise(r=>setTimeout(r,40));
                    if(toolbar.querySelector('.native-composer-agent').checkVisibility()||!toolbar.querySelector('.native-composer-send').checkVisibility())throw Error('Narrow composer overflow did not keep send visible');
                    toolbar.querySelector('.native-composer-more').click();await new Promise(r=>setTimeout(r,40));
                    if(!document.querySelector('.native-overflow-controls')?.checkVisibility()||!document.querySelector('[aria-label="Resume task"]')?.checkVisibility())throw Error('More did not expose overflow controls and Resume');
                    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
                    composer.style.removeProperty('max-width');await new Promise(r=>setTimeout(r,40));
                    const attach=[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='Attach');
                    if(!attach?.checkVisibility()||attach.getAttribute('aria-expanded')!=='false')throw new Error('Attachment menu should start folded');
                    attach.click();await new Promise(resolve=>setTimeout(resolve,50));
                    if(attach.getAttribute('aria-expanded')!=='true')throw new Error('Attachment menu did not open');
                    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
                    await new Promise(resolve=>setTimeout(resolve,50));
                    if(attach.getAttribute('aria-expanded')!=='false'||document.activeElement!==attach)throw new Error('Escape did not close attachment menu and restore focus');
                    const imageCanvas=document.createElement('canvas');imageCanvas.width=20;imageCanvas.height=10;imageCanvas.getContext('2d').fillRect(0,0,20,10);
                    const imageBlob=await new Promise(resolve=>imageCanvas.toBlob(resolve,'image/png'));const transfer=new DataTransfer();transfer.items.add(new File([imageBlob],'native-image.png',{type:'image/png'}));
                    const imageInput=document.querySelector('[aria-label="Attach images"]');if(!imageInput)throw new Error('Image attachment picker missing');imageInput.files=transfer.files;imageInput.dispatchEvent(new Event('change',{bubbles:true}));
                    for(let i=0;i<200&&!document.querySelector('[aria-label="Remove image native-image.png"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(!document.querySelector('[aria-label="Remove image native-image.png"]'))throw new Error('Image attachment chip missing');
                    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(prompt,'Read example.txt and execute the fixture command'); prompt.dispatchEvent(new Event('input',{bubbles:true}));
                    for (let i=0;i<100 && [...document.querySelectorAll('button')].find(button=>button.textContent==='Send task')?.disabled;i++) await new Promise(resolve=>setTimeout(resolve,20));
                    [...document.querySelectorAll('button')].find(button=>button.textContent==='Send task').click();
                    let approved=false, liveChecked=false, runId=''; const heartbeats=new Set();
                    for (let i=0;i<420;i++) {
                        const heartbeat=[...document.querySelectorAll('[role="alert"]')].map(el=>el.textContent).find(text=>text.startsWith('Waiting on '));
                        if(heartbeat)heartbeats.add(heartbeat);
                        const active = await invoke('runtime_active', { workspaceId });
                        if(active)runId=active.runId;
                        const dialog=document.querySelector('[aria-label="Agent action approval"]');
                        if (active?.approval && dialog) {
                            if(active.approval.tool!=='execute_command')throw new Error('Unexpected native action');
                            const activity=document.querySelector('.native-live-activity');
                            const interrupt=activity?.querySelector('[aria-label="Interrupt model generation"]');
                            if(!interrupt?.checkVisibility()||activity.querySelector('details').open||activity.querySelector('.ai-step'))throw new Error('Live activity should be compact with a visible interrupt');
                            const review=(await invoke('companion_state')).approvalReview;
                            if(review?.approvalId!==active.approval.approvalId||review.runId!==runId||review.workspaceId!==workspaceId||'arguments' in review)throw new Error('Companion did not receive the exact pending approval reference');
                            liveChecked=true;
                            [...dialog.querySelectorAll('button')].find(button=>button.textContent==='Approve').click(); approved=true;
                        }
                        if(runId && !active)break;
                        await new Promise(resolve=>setTimeout(resolve,50));
                    }
                    if(!approved||!liveChecked)throw new Error('Native UI approval not observed');
                    if(prompt.value!=='')throw new Error('Accepted task did not clear the composer');
                    if(__TEST_HEARTBEAT__ && ![5,10].every(seconds=>[...heartbeats].some(text=>text.includes('('+seconds+'s)'))))throw new Error('Native Autoroute did not display both waiting updates: '+[...heartbeats].join(', '));
                    for(let i=0;i<200&&!document.querySelector('[aria-label="Agent response"]')?.textContent.includes('Native tools completed');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(!document.querySelector('[aria-label="Agent response"]')?.textContent.includes('Native tools completed'))throw new Error('Native UI response missing');
                    const savedTimeline=()=>document.querySelector('[aria-label="Conversation history"] [aria-label="Saved task activity"] .ai-activity');
                    for(let i=0;i<100&&!savedTimeline();i++)await new Promise(resolve=>setTimeout(resolve,20));
                    const timeline=savedTimeline();if(!timeline||timeline.open||!timeline.textContent.includes('Worked for')||timeline.closest('[aria-label="Saved task activity"]')?.previousElementSibling?.getAttribute('aria-label')!=='Agent response')throw new Error('Saved timeline is not collapsed beside its assistant reply in chat');
                    timeline.querySelector('summary').click();await new Promise(resolve=>setTimeout(resolve,50));if(!timeline.querySelectorAll('.ai-step').length)throw new Error('Saved activity steps cannot be expanded');
                    if((await invoke('companion_state')).approvalReview)throw new Error('Companion kept a completed approval');
                    const evidence=await invoke('agent_records',{workspaceId,chatId:null});if(!evidence.some(run=>run.activity?.steps.some(step=>step.kind==='tool'&&step.status==='done')))throw new Error('Tool timeline was not persisted');

                    const runs = await invoke('agent_records', { workspaceId });
                    if (!runs.some(run=>run.id===runId && run.status==='completed')) throw new Error('Native agent failed');
                    const imageRun=runs.find(run=>run.id===runId);if(imageRun.context?.agent!=='agency-code-reviewer'||!imageRun.context.skills.includes('fixture-review'))throw new Error('Selected native agent/skill was not persisted');if(!imageRun.messages.some(m=>m.imageAttachments?.length))throw new Error('Image reference was not persisted');
                    if(JSON.stringify(imageRun).includes('data:image/jpeg;base64,'))throw new Error('Raw image bytes leaked into chat history');


                    if(!longSession){
                await invoke('companion_settings',{settings:{enabled:true,alwaysOnTop:true,character:'orange-cat',scale:0.8,position:null}});
                let shown=false,hidden=false;
                for(let i=0;i<1000;i++){const pet=await invoke('companion_state');if(pet.windowVisible)shown=true;if(shown&&!pet.windowVisible){hidden=true;break;}await new Promise(r=>setTimeout(r,20));}
                if(!shown||!hidden)throw new Error('Native companion animation/permission boundary smoke failed: shown='+shown+', hidden='+hidden);
                await invoke('companion_settings',{settings:{enabled:false,alwaysOnTop:true,character:'orange-cat',scale:0.8,position:null}});
                    const companionRuns=await invoke('agent_records',{workspaceId});
                    if(!companionRuns.some(r=>r.status==='completed'&&r.messages.some(m=>m.content==='Native companion fixture prompt')))throw new Error('Native companion did not use shared chat');
                    }
                    if(longSession)await measure('provider');
                    [...document.querySelectorAll('.sidebar-shortcuts button')].find(button=>button.textContent==='New chat').click();
                    for(let i=0;i<100 && !document.querySelector('[aria-label="Rename chat New chat"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    const rename=document.querySelector('[aria-label="Rename chat New chat"]');if(!rename)throw new Error('Native New chat failed');rename.click();
                    for(let i=0;i<100 && !document.querySelector('[aria-label="Chat name"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    const title=document.querySelector('[aria-label="Chat name"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(title,'Native conversation renamed');title.dispatchEvent(new Event('input',{bubbles:true}));title.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
                    for(let i=0;i<100;i++){const chats=await invoke('list_chats',{workspaceId});if(chats.some(chat=>chat.title==='Native conversation renamed'))break;await new Promise(resolve=>setTimeout(resolve,20));}
                    if(!(await invoke('list_chats',{workspaceId})).some(chat=>chat.title==='Native conversation renamed'))throw new Error('Native chat rename was not persisted');
                    for(let i=0;i<100 && document.querySelector('[aria-label="Agent response"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    if(document.querySelector('[aria-label="Agent response"]'))throw new Error('Previous conversation leaked into New chat');
                    if(longSession){
                        let terminalDone=false,tail='';
                        const terminalHandler=window.__TAURI_INTERNALS__.transformCallback(event=>{const value=event.payload;if(value?.kind==='terminal-data'&&value.sessionId===session){tail=(tail+(value.bytes?new TextDecoder().decode(new Uint8Array(value.bytes)):(value.text||''))).slice(-4000);if(/(?:\r|\n)CLOUDCODE_LONG_TERMINAL_DONE(?:\r|\n)/.test(tail))terminalDone=true;}});
                        const listener=await invoke('plugin:event|listen',{event:'rust-runtime',target:{kind:'Any'},handler:terminalHandler});
                        try{await invoke('terminal_write',{sessionId:session,data:"1..7000 | ForEach-Object { Write-Output ('RESOURCE_LINE_' + $_) }; Write-Output CLOUDCODE_LONG_TERMINAL_DONE\r"});for(let i=0;i<1000&&!terminalDone;i++)await new Promise(resolve=>setTimeout(resolve,20));if(!terminalDone)throw new Error('Long terminal workload did not finish');}finally{await invoke('plugin:event|unlisten',{event:'rust-runtime',eventId:listener});window.__TAURI_INTERNALS__.unregisterCallback(terminalHandler);}
                        await measure('terminal');
                        await measure('seed',runId);
                        const original=(await invoke('list_chats',{workspaceId})).find(chat=>chat.id===imageRun.chatId);if(!original)throw new Error('Original chat missing');
                        const chatButton=[...document.querySelectorAll('.workspace-chat-entry')].find(button=>button.title===original.title);if(!chatButton)throw new Error('Original chat selector missing');chatButton.click();
                        for(let i=0;i<200&&!document.querySelector('[aria-label="Conversation history"]')?.textContent.includes('Long session message');i++)await new Promise(resolve=>setTimeout(resolve,20));
                        const history=document.querySelector('[aria-label="Conversation history"]');if(!history||!history.textContent.includes('Long session message')||history.querySelectorAll('article').length>100)throw new Error('Long chat was not bounded/rendered');
                        const older=[...history.querySelectorAll('button')].find(button=>button.textContent==='Load older messages');if(!older)throw new Error('Older messages unavailable');older.click();await new Promise(resolve=>setTimeout(resolve,100));
                        if(history.querySelectorAll('article').length>100)throw new Error('Older chat page exceeded mounted limit');
                        const savedHistory=await invoke('agent_chat_history',{workspaceId,chatId:imageRun.chatId,offset:0});if(savedHistory.total<350||savedHistory.messages.length!==100)throw new Error('Full long chat history was not preserved');
                        await measure('chat');
                        const paintedRow=history.querySelector('[data-virtual-row]');if(!paintedRow||getComputedStyle(paintedRow).contentVisibility!=='auto')throw new Error('History paint deferral is not enabled');
                        const visibleRow=()=>[...history.querySelectorAll('article')].find(row=>{const box=row.getBoundingClientRect(),viewport=history.getBoundingClientRect();return box.bottom>viewport.top&&box.top<viewport.bottom;});
                        let article=visibleRow();
                        for(let i=0;i<100&&!article;i++){await new Promise(r=>setTimeout(r,20));article=visibleRow();}
                        if(!article)throw new Error('No visible history row');
                        const range=document.createRange();range.selectNodeContents(article);const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);const selectedText=selection.toString(),oldScroll=history.scrollTop;history.scrollTop+=200;history.dispatchEvent(new Event('scroll'));await new Promise(resolve=>setTimeout(resolve,100));if(!selectedText||selection.toString()!==selectedText||!article.isConnected)throw new Error('History selection lost during virtual scrolling');selection.removeAllRanges();history.scrollTop=oldScroll;history.dispatchEvent(new Event('scroll'));
                        if(lifecycle){await measure('hidden');await new Promise(r=>setTimeout(r,315000));await measure('expiry');}
                    }
                    for(let i=0;i<100 && ![...document.querySelectorAll('[data-panel="explorer"] span')].some(span=>span.textContent==='example.txt');i++)await new Promise(resolve=>setTimeout(resolve,20));
                    const fileSpan=[...document.querySelectorAll('[data-panel="explorer"] span')].find(span=>span.textContent==='example.txt');fileSpan.closest('div.group').click();
                    for(let i=0;i<100 && document.querySelector('[data-panel="editor"] textarea')?.value!=='Native file fixture';i++)await new Promise(resolve=>setTimeout(resolve,20));
                    const editor=document.querySelector('[data-panel="editor"] textarea');if(editor?.value!=='Native file fixture')throw new Error('Native IDE editor did not read the file');
                    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(editor,'Unsaved native draft');editor.dispatchEvent(new Event('input',{bubbles:true}));
                    document.querySelector('[aria-label="Refresh workspace files"]').click();await new Promise(resolve=>setTimeout(resolve,200));
                    if(editor.value!=='Unsaved native draft')throw new Error('Explorer refresh discarded an unsaved edit');
                    await invoke('terminal_close', { sessionId:session });
                }
                document.querySelector('[aria-label="Open settings"]').click();
                for(let i=0;i<100 && !document.querySelector('[aria-label="Native IDE settings"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                [...document.querySelectorAll('button')].find(button=>button.textContent==='AI Memory').click();
                for(let i=0;i<100 && !document.querySelector('[aria-label="Memory topic"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                const input=document.querySelector('[aria-label="Memory topic"]');if(!input?.checkVisibility())throw new Error('Memory settings not visible');
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Native memory fixture');input.dispatchEvent(new Event('input',{bubbles:true}));
                const content=document.querySelector('[aria-label="Memory content"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(content,'Use the project test command');content.dispatchEvent(new Event('input',{bubbles:true}));
                await new Promise(resolve=>setTimeout(resolve,50));[...document.querySelectorAll('button')].find(button=>button.textContent==='Add memory').click();
                let memories=[];for(let i=0;i<100;i++){memories=await invoke('memory_list',{workspaceId});if(memories.length)break;await new Promise(resolve=>setTimeout(resolve,20));}
                if(memories.length!==1||memories[0].topic!=='Native memory fixture')throw new Error('Native memory was not saved');
                for(let i=0;i<100 && ![...document.querySelectorAll('button')].some(button=>button.textContent==='Delete memory');i++)await new Promise(resolve=>setTimeout(resolve,20));
                [...document.querySelectorAll('button')].find(button=>button.textContent==='Delete memory').click();await new Promise(resolve=>setTimeout(resolve,30));[...document.querySelectorAll('button')].find(button=>button.textContent==='Confirm delete').click();
                for(let i=0;i<100;i++){if(!(await invoke('memory_list',{workspaceId})).length)break;await new Promise(resolve=>setTimeout(resolve,20));}
                if((await invoke('memory_list',{workspaceId})).length)throw new Error('Native memory deletion failed');
                [...document.querySelectorAll('button')].find(button=>button.textContent==='Git Connections').click();
                for(let i=0;i<100 && !document.querySelector('[aria-label="Git access token"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                if(!document.querySelector('[aria-label="Git access token"]')?.checkVisibility())throw new Error('Native Git settings are hidden');
                if(document.querySelector('[aria-label="Git access token"]').value)throw new Error('Git credential exposed in renderer');
                [...document.querySelectorAll('button')].find(button=>button.textContent==='MCP Connections').click();
                for(let i=0;i<100 && !document.querySelector('[aria-label="Native MCP connections"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                if(!document.querySelector('[aria-label="Native MCP connections"]')?.checkVisibility())throw new Error('Native MCP settings are hidden');
                [...document.querySelectorAll('button')].find(button=>button.textContent==='ComfyUI').click();
                for(let i=0;i<100 && !document.querySelector('[aria-label="Native ComfyUI"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                if(!document.querySelector('[aria-label="Native ComfyUI"]')?.checkVisibility())throw new Error('Native ComfyUI settings missing');
                const comfy=await invoke('comfy_state');if(comfy.workflows.length||comfy.jobs.length)throw new Error('ComfyUI fixture isolation failed');
                const nativeMcp=await invoke('mcp_connections');if(!Array.isArray(nativeMcp)||nativeMcp.length)throw new Error('MCP fixture isolation failed');
                if(document.querySelector('[aria-label="MCP bearer token"]').value)throw new Error('MCP token exposed to renderer');
                [...document.querySelectorAll('[aria-label="Native IDE settings"] button')].find(button=>button.textContent==='Close').click();
                for(let i=0;i<100 && document.querySelector('[aria-label="Native IDE settings"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                const gitButton=[...document.querySelectorAll('.workspace-viewbar button')].find(button=>button.textContent==='GitHub');
                if(!gitButton||gitButton.disabled)throw new Error('Native repository navigation is disabled');gitButton.click();
                for(let i=0;i<100 && !document.querySelector('[aria-label="Connected repositories"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                if(!document.querySelector('[aria-label="Connected repositories"]')?.checkVisibility())throw new Error('Native repositories page is blank');
                [...document.querySelectorAll('.workspace-viewbar button')].find(button=>button.textContent==='Chat').click();
                for(let i=0;i<100 && !document.querySelector('[aria-label="Native interactive terminal"]');i++)await new Promise(resolve=>setTimeout(resolve,20));
                await invoke('health_complete', { frontendReady: Boolean(document.querySelector('.workspace-viewbar') && document.querySelector('[aria-label="Native interactive terminal"]')) });
            })().catch(error => { console.error('Native smoke failed', error); window.__TAURI_INTERNALS__.invoke('health_failure', { error: String(error) }); });"#;
            let fixture = std::env::args().find_map(|arg| arg.strip_prefix("--rust-provider-fixture=").map(str::to_owned));
            let fixture = fixture.filter(|value| providers::client().is_ok() && reqwest::Url::parse(value).ok().is_some_and(|url| url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.username().is_empty() && url.password().is_none()));
            let script = script.replace("__PROVIDER_FIXTURE__", &serde_json::to_string(&fixture).unwrap_or_else(|_| "null".into()));
            let script=script.replace("__LONG_SESSION__",if std::env::args().any(|arg|arg=="--rust-long-session"){"true"}else{"false"});
            let script=script.replace("__TEST_HEARTBEAT__",if std::env::args().any(|arg|arg=="--rust-test-heartbeat"){"true"}else{"false"});
            let script=script.replace("__LIFECYCLE__",if std::env::args().any(|arg|arg=="--rust-lifecycle"){"true"}else{"false"});
            if let Err(error) = webview.eval(&script) { eprintln!("Native smoke injection failed: {error}"); }
        })
        .invoke_handler(tauri::generate_handler![workflow_get, workflow_propose, workflow_save, workflow_cancel, bootstrap, select_workspace, set_preference, read_directory, read_file, write_file, list_chats, create_chat, chat_page, append_message, rename_chat, window_action, health_complete, health_failure, runtime_providers, runtime_save_provider, runtime_models, runtime_probe, runtime_autoroute, runtime_cancel_probe, mcp_connections, mcp_save, mcp_connect, mcp_disconnect, mcp_cancel, comfy_state, comfy_settings, comfy_connect, comfy_workflow, comfy_generate, comfy_cancel, comfy_disconnect, comfy_output, companion_settings, companion_publish, companion_state, companion_action, companion_submit, companion_subscribe, native_update_status, native_update_install, native_update_recover, ssh_config_hosts, ssh_workspace_create, terminal_open, terminal_write, terminal_resize, terminal_close, agent_start, agent_cancel, agent_steer, agent_approve, agent_records, agent_context_status, agent_compact, agent_chat_history, terminal_list, runtime_active, legacy_task_list, legacy_task_get, agent_context_catalog, agent_context_defaults, agent_distill_skill, agent_skill_save, agent_skill_delete, cli_auth_start, cli_auth_state, cli_auth_submit, cli_auth_cancel, cli_auth_open, ide_settings, ide_setting_write, ide_tree, ide_workspace_name, ide_workspace_remove, ide_chat_delete, memory_list, memory_save, memory_delete, forge_connections, forge_save, forge_status, forge_disconnect, forge_read, forge_auth_start, forge_auth_state, forge_auth_cancel, forge_auth_open, forge_open_new_issue, forge_draft, forge_prepare_publish, forge_confirm_publish, forge_confirm_expert, forge_cancel_review, repository_inspect, repository_clone, repository_clone_cancel, repository_open, repository_source, repository_generate_commit_message, repository_clone_ssh, repository_rebase_list, repository_rebase_preview, repository_rebase_execute, issue_task_list, issue_task_get, issue_task_create, issue_task_resume, issue_task_cancel, issue_task_approve, issue_task_review, issue_task_diff, issue_task_operation])
        .build(tauri::generate_context!())
        .expect("CloudCode Rust preview failed to start")
        .run(|app, event| { if matches!(event, tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit) { if let Some(state) = app.try_state::<NativeRuntime>() { if let Ok(runtime) = state.inner() { runtime.shutdown(); } } } });
}
