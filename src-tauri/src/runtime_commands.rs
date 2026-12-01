#[tauri::command]
async fn runtime_autoroute(state: tauri::State<'_, NativeRuntime>, config: Option<crate::autoroute::Config>) -> Result<crate::autoroute::Config> {
    let runtime=runtime(&state)?;
    if let Some(config)=config { let copy=runtime.clone(); blocking(move||copy.configure_router(config)).await?; }
    runtime.router.config()
}
type NativeRuntime = std::result::Result<std::sync::Arc<agent::Runtime>, String>;
fn runtime(state: &tauri::State<'_, NativeRuntime>) -> Result<std::sync::Arc<agent::Runtime>> { state.inner().clone() }
fn events(window: tauri::WebviewWindow) -> execution::Events {
    use tauri::Emitter;
    std::sync::Arc::new(move |value| { let _ = window.emit_to(window.label(),"rust-runtime", value); })
}
#[tauri::command]
async fn runtime_providers(state: tauri::State<'_, NativeRuntime>) -> Result<Vec<providers::Provider>> { runtime(&state)?.providers() }
#[tauri::command]
async fn runtime_save_provider(state: tauri::State<'_, NativeRuntime>, provider: providers::Provider, key: Option<String>) -> Result<()> {
    let runtime = runtime(&state)?; blocking(move || runtime.save_provider(provider, key)).await
}
#[tauri::command]
async fn runtime_models(state: tauri::State<'_, NativeRuntime>, provider_id: String) -> Result<Vec<String>> {
    let runtime = runtime(&state)?; let provider = runtime.effective_provider(&runtime.provider(id(&provider_id)?)?)?; let key = runtime.key(provider.id)?;
    if provider.kind=="autoroute" { return Ok(vec!["auto/coding".into(),"auto/offline".into()]); }
    if crate::cli::is_cli(&provider.kind) { let root=runtime.store.root().to_path_buf(); blocking(move || crate::cli::models(&root,&provider)).await } else { providers::models(&provider, &key).await }
}
#[tauri::command]
async fn runtime_probe(state: tauri::State<'_, NativeRuntime>, provider_id: String) -> Result<bool> {
    let runtime=runtime(&state)?; let provider=runtime.provider(id(&provider_id)?)?;
    runtime.probe(provider).await
}
#[tauri::command]
async fn runtime_cancel_probe(state: tauri::State<'_, NativeRuntime>, provider_id:String) -> Result<()> { runtime(&state)?.cancel_probe(id(&provider_id)?) }

#[tauri::command]
async fn ssh_config_hosts(window: tauri::WebviewWindow) -> Result<Vec<String>> {
    if window.label() != "main" {
        return Err("SSH setup requires the main window.".into());
    }
    blocking(crate::ssh_setup::config_hosts).await
}

#[tauri::command]
async fn terminal_open(state: tauri::State<'_, NativeRuntime>, app: tauri::AppHandle, window: tauri::WebviewWindow, workspace_id: String, target: execution::Target) -> Result<String> {
    let runtime = runtime(&state)?; let workspace = id(&workspace_id)?;
    execution::validate_target(&target)?;
    let events = events(window.clone());
    blocking(move || {
        if let execution::Target::Ssh { alias, root, forwards } = &target {
            let message = format!("Connect to SSH host {alias} in {root}?\n{} forwarding rule(s). Host keys must already be trusted in OpenSSH. No local API or Git credentials will be forwarded.", forwards.len());
            if !app.dialog().message(message).parent(&window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show() { return Err("SSH connection cancelled.".into()); }
        }
        runtime.terminals.open(&runtime.store, workspace, target, events).map(|id| id.to_string())
    }).await
}
#[tauri::command]
async fn terminal_write(state: tauri::State<'_, NativeRuntime>, session_id: String, data: String) -> Result<()> { runtime(&state)?.terminals.write(id(&session_id)?, &data) }
#[tauri::command]
async fn terminal_resize(state: tauri::State<'_, NativeRuntime>, session_id: String, rows: u16, cols: u16) -> Result<()> { runtime(&state)?.terminals.resize(id(&session_id)?, rows, cols) }
#[tauri::command]
async fn terminal_close(state: tauri::State<'_, NativeRuntime>, session_id: String) -> Result<()> { let runtime = runtime(&state)?; let session = id(&session_id)?; blocking(move || runtime.terminals.close(session)).await }
#[tauri::command]
async fn agent_start(state: tauri::State<'_, NativeRuntime>, window: tauri::WebviewWindow, workspace_id: String, session_id: String, provider_id: String, prompt: String, plan: bool, resume_id: Option<String>, chat_id: Option<String>, images: Option<Vec<crate::image_attachments::Upload>>, context: Option<crate::agent_context::Selection>) -> Result<String> {
    if window.label()!="main"{return Err("Agent setup requires the main window.".into());}
    runtime(&state)?.start_with_context(id(&workspace_id)?, id(&session_id)?, id(&provider_id)?, prompt, plan, resume_id.as_deref().map(id).transpose()?, chat_id.as_deref().map(id).transpose()?, events(window), images.unwrap_or_default(), context).map(|id| id.to_string())
}
#[tauri::command]
async fn agent_cancel(state: tauri::State<'_, NativeRuntime>, run_id: String) -> Result<()> { runtime(&state)?.cancel(id(&run_id)?) }
#[tauri::command]
async fn agent_steer(state: tauri::State<'_, NativeRuntime>, run_id: String, text: String) -> Result<()> { runtime(&state)?.steer(id(&run_id)?, text) }
#[tauri::command]
async fn agent_approve(state: tauri::State<'_, NativeRuntime>, run_id: String, approval_id: String, approved: bool) -> Result<()> { runtime(&state)?.approve(id(&run_id)?, id(&approval_id)?, approved) }
#[derive(serde::Serialize)]
#[serde(untagged)]
enum AgentRecords {
    Records(Vec<agent::Record>),
    Summaries(Vec<agent::RunSummary>),
}

#[tauri::command]
async fn agent_records(
    state: tauri::State<'_, NativeRuntime>,
    workspace_id: String,
    chat_id: Option<String>,
    compact: Option<bool>,
    record_id: Option<String>,
) -> Result<AgentRecords> {
    let runtime = runtime(&state)?;
    let workspace = id(&workspace_id)?;
    let chat = chat_id.as_deref().map(id).transpose()?;
    let record = record_id.as_deref().map(id).transpose()?;
    blocking(move || {
        if let Some(record) = record {
            return runtime.record_for_display(workspace, chat, record)
                .map(|record| AgentRecords::Records(vec![record]));
        }
        if compact.unwrap_or(false) {
            runtime.compact_records_for(workspace, chat).map(AgentRecords::Summaries)
        } else {
            runtime.records_for(workspace, chat).map(AgentRecords::Records)
        }
    }).await
}

#[tauri::command]
async fn terminal_list(state: tauri::State<'_, NativeRuntime>, workspace_id: String) -> Result<Vec<serde_json::Value>> { runtime(&state)?.terminals.list(id(&workspace_id)?) }

#[tauri::command]
async fn runtime_active(state: tauri::State<'_, NativeRuntime>, workspace_id: String) -> Result<Option<serde_json::Value>> { runtime(&state)?.active(id(&workspace_id)?) }

#[tauri::command]
async fn cli_auth_start(state: tauri::State<'_, NativeRuntime>, window: tauri::WebviewWindow, provider_id:String) -> Result<crate::cli::AuthView> { let runtime=runtime(&state)?; let provider=runtime.provider(id(&provider_id)?)?; runtime.auth.start(provider,events(window)) }
#[tauri::command]
async fn cli_auth_state(state: tauri::State<'_, NativeRuntime>, provider_id:String) -> Result<Option<crate::cli::AuthView>> { runtime(&state)?.auth.view(id(&provider_id)?) }
#[tauri::command]
async fn cli_auth_submit(state: tauri::State<'_, NativeRuntime>, provider_id:String, session_id:String, code:String) -> Result<()> { runtime(&state)?.auth.submit(id(&provider_id)?,id(&session_id)?,code) }
#[tauri::command]
async fn cli_auth_cancel(state: tauri::State<'_, NativeRuntime>, provider_id:String, session_id:String) -> Result<()> { runtime(&state)?.auth.cancel(id(&provider_id)?,id(&session_id)?) }
#[tauri::command]
async fn cli_auth_open(state: tauri::State<'_, NativeRuntime>, app:tauri::AppHandle, provider_id:String, session_id:String) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let runtime=runtime(&state)?;let provider=runtime.provider(id(&provider_id)?)?;let auth=runtime.auth.view(provider.id)?.ok_or("Sign-in session expired.")?;
    if auth.session_id!=id(&session_id)? || auth.status!="awaitingUser" || !crate::cli::valid_url(&provider.kind,&auth.url){return Err("This sign-in link is not active.".into());}
    app.opener().open_url(auth.url,None::<&str>).map_err(|_|"The browser could not open the official sign-in page.".into())
}

type NativeIde = std::result::Result<std::sync::Arc<crate::ide::Ide>,String>;
#[tauri::command]
async fn ide_settings(state:tauri::State<'_,NativeIde>)->Result<std::collections::BTreeMap<String,String>>{state.inner().clone()?.snapshot()}
#[tauri::command]
async fn ide_setting_write(state:tauri::State<'_,NativeIde>,runtime_state:tauri::State<'_,NativeRuntime>,key:String,value:Option<String>)->Result<()> {let ide=state.inner().clone()?;let stop=key=="cloudcode-local-only"&&value.as_deref()==Some("true");blocking(move||ide.write(key,value)).await?;if stop{runtime(&runtime_state)?.privacy_changed();}Ok(())}
#[tauri::command]
async fn ide_tree(state:tauri::State<'_,NativeIde>,workspace_id:String)->Result<serde_json::Value>{let ide=state.inner().clone()?;let workspace=id(&workspace_id)?;blocking(move||ide.tree(workspace)).await}
#[tauri::command]
async fn ide_workspace_name(state:tauri::State<'_,Shared>,workspace_id:String,name:String)->Result<cloudcode_core::Workspace>{let store=state.inner().clone()?;let workspace=id(&workspace_id)?;blocking(move||store.rename_workspace(workspace,&name)).await}
#[tauri::command]
async fn ide_workspace_remove(state:tauri::State<'_,Shared>,workspace_id:String)->Result<()>{let store=state.inner().clone()?;let workspace=id(&workspace_id)?;blocking(move||store.remove_workspace(workspace)).await}
#[tauri::command]
async fn ide_chat_delete(state:tauri::State<'_,Shared>,workspace_id:String,chat_id:String)->Result<()>{let store=state.inner().clone()?;let workspace=id(&workspace_id)?;let chat=id(&chat_id)?;blocking(move||store.delete_chat(workspace,chat)).await}

#[tauri::command]
async fn memory_list(state: tauri::State<'_, NativeRuntime>, workspace_id: String) -> Result<Vec<crate::memory::Entry>> {
    let runtime=runtime(&state)?;let workspace=id(&workspace_id)?;execution::local_root(&runtime.store, workspace)?;runtime.memory.list(workspace)
}
#[tauri::command]
async fn memory_save(state: tauri::State<'_, NativeRuntime>, workspace_id: String, draft: crate::memory::Draft) -> Result<crate::memory::Entry> {
    let runtime=runtime(&state)?;let workspace=id(&workspace_id)?;execution::local_root(&runtime.store, workspace)?;
    blocking(move || { let target = runtime.memory.edit_target(workspace, draft.id)?; runtime.memory.save(workspace, &target, draft) }).await
}
#[tauri::command]
async fn memory_delete(state: tauri::State<'_, NativeRuntime>, workspace_id: String, memory_id: String, revision: u64) -> Result<()> {
    let runtime=runtime(&state)?;let workspace=id(&workspace_id)?;let memory=id(&memory_id)?;execution::local_root(&runtime.store, workspace)?;
    blocking(move || runtime.memory.delete(workspace,memory,revision)).await
}

#[tauri::command]
async fn forge_connections(state: tauri::State<'_, NativeRuntime>) -> Result<Vec<crate::forge::Connection>> {runtime(&state)?.forge.list()}
#[tauri::command]
async fn forge_save(state: tauri::State<'_, NativeRuntime>, connection: crate::forge::Connection, token: String) -> Result<crate::forge::Connection> {runtime(&state)?.forge.save(connection,token).await}
#[tauri::command]
async fn forge_status(state: tauri::State<'_, NativeRuntime>, connection_id: String) -> Result<crate::forge::Connection> {runtime(&state)?.forge.status(id(&connection_id)?).await}
#[tauri::command]
async fn forge_disconnect(state: tauri::State<'_, NativeRuntime>, connection_id: String) -> Result<()> {let r=runtime(&state)?;let id=id(&connection_id)?;blocking(move||r.forge.disconnect(id)).await}

#[tauri::command]
async fn forge_read(state: tauri::State<'_, NativeRuntime>, connection_id:String,kind:String,repository:String,number:u64,page:u32)->Result<serde_json::Value>{runtime(&state)?.forge.read(id(&connection_id)?,&kind,&repository,number,page).await}
#[tauri::command]
async fn forge_auth_start(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,connection:crate::forge::Connection)->Result<crate::forge::AuthView>{runtime(&state)?.forge.auth_start(connection,events(window))}
#[tauri::command]
async fn forge_auth_state(state:tauri::State<'_,NativeRuntime>,session_id:String)->Result<crate::forge::AuthView>{runtime(&state)?.forge.auth_view(id(&session_id)?)}
#[tauri::command]
async fn forge_auth_cancel(state:tauri::State<'_,NativeRuntime>,session_id:String)->Result<()>{runtime(&state)?.forge.auth_cancel(id(&session_id)?)}
#[tauri::command]
async fn forge_auth_open(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,session_id:String)->Result<()>{use tauri_plugin_opener::OpenerExt;let url=runtime(&state)?.forge.auth_url(id(&session_id)?)?;app.opener().open_url(url,None::<&str>).map_err(|_|"Could not open the verification page.".into())}

#[tauri::command]
async fn forge_open_new_issue(
    state: tauri::State<'_, NativeRuntime>,
    app: tauri::AppHandle,
    connection_id: String,
    repository: String,
) -> Result<()> {
    use tauri_plugin_opener::OpenerExt;
    let profile = runtime(&state)?.forge.connection(id(&connection_id)?)?;
    let url = profile.new_issue_url(&repository)?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "Could not open GitHub’s new issue form.".into())
}

#[tauri::command]
async fn forge_create_request(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,connection_id:String,input:crate::forge::NewRequest)->Result<serde_json::Value>{
 let runtime=runtime(&state)?;let connection=id(&connection_id)?;let profile=runtime.forge.connection(connection)?;input.validate(&profile)?;
 let message=format!("Create {} request in {} using {} ({}) on {}?\n{} → {}\nTitle: {}\n{}",if input.draft {"draft"}else{"ready-for-review"},input.repository,profile.name,profile.account.as_deref().unwrap_or("Sign-in required"),profile.host,input.source,input.target,input.title,input.body);
 let approved=blocking(move||Ok(app.dialog().message(message).parent(&window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await?;
 if !approved{return Err("Publishing rejected. Your draft was preserved.".into());}
 runtime.forge.create_request(connection,profile,input).await
}

#[tauri::command]
async fn repository_inspect(state:tauri::State<'_,NativeRuntime>,workspace_id:String)->Result<crate::repository::Inspection>{
 let runtime=runtime(&state)?;let root=execution::local_root(&runtime.store,id(&workspace_id)?)?;
 blocking(move||crate::repository::inspect(&root)).await
}

#[tauri::command]
async fn repository_clone(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,operation_id:String,connection_id:String,input:crate::repository::CloneSelection)->Result<Workspace>{
 let runtime=runtime(&state)?;let operation=id(&operation_id)?;let connection=id(&connection_id)?;
 let cancel=runtime.forge.clone_begin(operation,window.label().into())?;
 let outcome=async {
 let profile=runtime.forge.status(connection).await?;crate::repository::validate_selection(&profile,&input)?;
 let parent_window=window.clone();let choose_app=app.clone();
 let parent=blocking(move||choose_app.dialog().file().set_parent(&parent_window).blocking_pick_folder().ok_or("Clone cancelled. No folder selected.".into()).and_then(|f|f.into_path().map_err(|_|"Invalid destination folder.".into()))).await?;
 let message=format!("Clone {} from {} using {} ({})?\nBranch: {}\nNew local folder: {}\nNo other profile will be used. Existing destinations are never overwritten.",input.repository,profile.host,profile.name,profile.account.as_deref().unwrap_or("Unknown"),input.branch,parent.join(&input.folder).display());
 let confirm_window=window.clone();let approved=blocking(move||Ok(app.dialog().message(message).parent(&confirm_window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await?;
 if !approved||cancel.load(std::sync::atomic::Ordering::SeqCst){return Err("Clone cancelled. No files were created.".into());}
 let current=runtime.forge.connection(connection)?;
 if current.host!=profile.host||current.provider!=profile.provider||current.account!=profile.account{return Err("Connection changed. Review the clone again.".into());}
 let token=runtime.forge.credential(connection)?.get_password().map_err(|_|"This exact profile needs sign-in. No other account was used.")?;
 let username=if profile.provider=="gitlab"{"oauth2".into()}else{profile.account.clone().ok_or("This profile needs sign-in.")?};
 let store=runtime.store.clone();let event_target=events(window);let emit:execution::Events=std::sync::Arc::new(move|mut event|{event["operationId"]=serde_json::json!(operation);event_target(event);});
 blocking(move||crate::repository::clone_local(&store,&profile,&input,parent,username,token,cancel,emit)).await
 }.await;
 runtime.forge.clone_finish(operation);outcome
}
#[tauri::command]
async fn repository_clone_cancel(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,operation_id:String)->Result<()>{runtime(&state)?.forge.clone_cancel(id(&operation_id)?,window.label())}

#[tauri::command]
async fn repository_open(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,connection_id:String,input:crate::repository::CloneSelection)->Result<Workspace>{
 let runtime=runtime(&state)?;let connection=id(&connection_id)?;let profile=runtime.forge.status(connection).await?;
 crate::repository::validate_selection(&profile,&input)?;
 runtime.forge.read(connection,"repository",&input.repository,0,1).await?;
 let folder=blocking(move||app.dialog().file().set_parent(&window).blocking_pick_folder().ok_or("Opening repository cancelled.".into()).and_then(|f|f.into_path().map_err(|_|"Invalid folder.".into()))).await?;
 let store=runtime.store.clone();blocking(move||crate::repository::open_local(&store,&profile,&input,folder)).await
}

#[tauri::command]
async fn repository_source(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,workspace_id:String,request:crate::source_control::Request,operation_id:Option<String>,session_id:Option<String>)->Result<serde_json::Value>{
 request.validate()?;let runtime=runtime(&state)?;let workspace=id(&workspace_id)?;let operation=operation_id.as_deref().map(id).transpose()?.unwrap_or_else(Uuid::new_v4);let cancel=runtime.forge.clone_begin(operation,window.label().into())?;
 let result=async{
 let remote=crate::legacy::bindings(&runtime.store)?.get(workspace.to_string()).is_some();
 let target=if remote{let session=id(session_id.as_deref().ok_or("Connect this repository's SSH terminal first.")?)?;let target=runtime.terminals.target(session,workspace)?;crate::legacy::guard(&runtime.store,workspace,&target)?;Some((session,target))}else{if session_id.is_some(){return Err("Local repository operations cannot be rerouted to another SSH host.".into());}None};
 let finished=std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));let _monitor=crate::ssh_clone::Monitor(finished.clone());if let Some((session,_))=&target{let observed=runtime.clone();let stop=cancel.clone();let session=*session;std::thread::spawn(move||{while !finished.load(std::sync::atomic::Ordering::SeqCst)&&!stop.load(std::sync::atomic::Ordering::SeqCst){if observed.terminals.target(session,workspace).is_err(){stop.store(true,std::sync::atomic::Ordering::SeqCst);break;}std::thread::sleep(std::time::Duration::from_millis(200));}});}
 if !crate::source_control::mutation(&request.action){let service=runtime.clone();let stop=cancel.clone();return blocking(move||if let Some((_,target))=target{crate::remote_source::read(&service.store,&service.forge,workspace,target,request,stop)}else{crate::source_control::read_local(&service.store,&service.forge,workspace,&request)}).await;}
 let related=crate::source_control::affected_workspace(&runtime.store,workspace,&request)?;let _lease=runtime.source_lease([Some(workspace),related].into_iter().flatten().collect())?;
 for affected in [Some(workspace),related].into_iter().flatten(){if runtime.active(affected)?.is_some(){return Err("Stop the active agent before changing repository/worktree state.".into());}}
 if let Some((session,target))=target{
 let service=runtime.clone();let stop=cancel.clone();let execution_target=target.clone();let preview=blocking(move||crate::remote_source::prepare(&service.store,&service.forge,workspace,execution_target,request,stop)).await?;
 crate::remote_source::task_state(&runtime.store,&preview,"awaitingApproval")?;let summary=preview.summary.clone();let parent=window.clone();let approved=blocking(move||Ok(app.dialog().message(summary).parent(&parent).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await?;
 if !approved||cancel.load(std::sync::atomic::Ordering::SeqCst){crate::remote_source::task_state(&runtime.store,&preview,"cancelled")?;return Err("Remote operation rejected/cancelled. Existing worktrees and files were preserved.".into());}
 for affected in [Some(workspace),related].into_iter().flatten(){if runtime.active(affected)?.is_some(){crate::remote_source::task_state(&runtime.store,&preview,"failed")?;return Err("An agent became active. Request a new preview after it stops.".into());}}
 let current=runtime.terminals.target(session,workspace)?;if serde_json::to_value(&current).ok()!=serde_json::to_value(&target).ok(){return Err("SSH target changed. Request a new preview.".into());}
 let service=runtime.clone();let prepared=preview.clone();let stop=cancel.clone();let outcome=blocking(move||crate::remote_source::execute(&service.store,&service.forge,&prepared,stop)).await;if outcome.is_err(){crate::remote_source::task_state(&runtime.store,&preview,if cancel.load(std::sync::atomic::Ordering::SeqCst){"cancelled"}else{"failed"})?;}outcome
 }else{
 let service=runtime.clone();let preview=blocking(move||crate::source_control::prepare(&service.store,&service.forge,workspace,request)).await?;crate::source_control::set_task_state(&runtime.store,&preview,"awaitingApproval")?;let summary=preview.summary.clone();let parent=window.clone();let approved=blocking(move||Ok(app.dialog().message(summary).parent(&parent).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await?;
 if !approved||cancel.load(std::sync::atomic::Ordering::SeqCst){crate::source_control::set_task_state(&runtime.store,&preview,"cancelled")?;return Err("Operation rejected/cancelled. Existing worktrees and files were preserved.".into());}
 for affected in [Some(workspace),related].into_iter().flatten(){if runtime.active(affected)?.is_some(){crate::source_control::set_task_state(&runtime.store,&preview,"failed")?;return Err("An agent became active. Request a new preview after it stops.".into());}}
 let service=runtime.clone();let prepared=preview.clone();let stop=cancel.clone();let outcome=blocking(move||crate::source_control::execute_local(&service.store,&service.forge,&prepared,stop)).await;if outcome.is_err(){crate::source_control::set_task_state(&runtime.store,&preview,if cancel.load(std::sync::atomic::Ordering::SeqCst){"cancelled"}else{"failed"})?;}outcome
 }
 }.await;
 runtime.forge.clone_finish(operation);result
}

#[tauri::command]
async fn repository_clone_ssh(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,operation_id:String,workspace_id:String,session_id:String,connection_id:String,input:crate::repository::CloneSelection)->Result<Workspace>{
 let runtime=runtime(&state)?;let operation=id(&operation_id)?;let workspace=id(&workspace_id)?;let session=id(&session_id)?;let connection=id(&connection_id)?;
 let cancel=runtime.forge.clone_begin(operation,window.label().into())?;
 let outcome=async{
 let profile=runtime.forge.status(connection).await?;crate::repository::validate_selection(&profile,&input)?;runtime.forge.read(connection,"repository",&input.repository,0,1).await?;
 let target=runtime.terminals.target(session,workspace)?;crate::legacy::guard(&runtime.store,workspace,&target)?;
 let execution::Target::Ssh{alias,root,..}=&target else{return Err("Choose an active SSH terminal, not a local terminal.".into());};
 let message=format!("Clone {} on SSH host {} under {}/{}?\nBranch: {}\nCloudCode repository profile: {} ({})\nAuthentication uses SSH keys configured on the remote host for {}. Local profile tokens and the local SSH agent are NOT forwarded. The remote key may represent a different account; verify its access before approving. Existing destinations will not be overwritten.",input.repository,alias,root,input.folder,input.branch,profile.name,profile.account.as_deref().unwrap_or("Unknown"),profile.host);
 let parent=window.clone();let approved=blocking(move||Ok(app.dialog().message(message).parent(&parent).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await?;
 if !approved||cancel.load(std::sync::atomic::Ordering::SeqCst){return Err("SSH clone cancelled. No files were created.".into());}
 let current=runtime.terminals.target(session,workspace)?;if serde_json::to_value(&current).map_err(|_|"Invalid terminal target.")?!=serde_json::to_value(&target).map_err(|_|"Invalid terminal target.")?{return Err("SSH connection changed; request a new approval.".into());}
 let current_profile=runtime.forge.connection(connection)?;if current_profile.host!=profile.host||current_profile.account!=profile.account{return Err("Profile changed; request a new approval.".into());}
 let finished=std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));let _monitor=crate::ssh_clone::Monitor(finished.clone());let observed=runtime.clone();let stop=cancel.clone();std::thread::spawn(move||{while !finished.load(std::sync::atomic::Ordering::SeqCst)&&!stop.load(std::sync::atomic::Ordering::SeqCst){if observed.terminals.target(session,workspace).is_err(){stop.store(true,std::sync::atomic::Ordering::SeqCst);break;}std::thread::sleep(std::time::Duration::from_millis(200));}});
 let store=runtime.store.clone();blocking(move||crate::ssh_clone::clone(&store,&profile,&input,&target,cancel)).await
 }.await;
 runtime.forge.clone_finish(operation);outcome
}

#[tauri::command]
async fn mcp_connections(state:tauri::State<'_,NativeRuntime>)->Result<Vec<crate::mcp::View>> { runtime(&state)?.mcp.views().await }
#[tauri::command]
async fn mcp_save(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,server:crate::mcp::Server,token:Option<String>)->Result<()> {
    server.validate()?;
    let runtime=runtime(&state)?;
    let message=format!("Save MCP server {}?\nTransport: {}\nURL: {}\nLocal command: {}\nArguments: {}\nLocal MCP commands run on this computer. External tools always require approval. Existing servers are preserved.",server.name,server.transport,server.url,server.command,serde_json::to_string(&server.args).map_err(|_|"Invalid MCP arguments.")?);
    if !blocking(move||Ok(app.dialog().message(message).parent(&window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await? { return Err("MCP save cancelled; existing connections were preserved.".into()); }
    runtime.mcp.save(server,token).await
}
#[tauri::command]
async fn mcp_connect(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,server_id:String)->Result<()> {
    let runtime=runtime(&state)?;
    let server=runtime.mcp.config()?.servers.into_iter().find(|s|s.id==server_id).ok_or("Choose a saved MCP server.")?;
    let message=format!("Connect to MCP server {}?\nTransport: {}\nURL: {}\nLocal command: {}\nArguments: {}\nThis connection belongs to this computer, even in an SSH workspace. Tool calls require separate approval.",server.name,server.transport,server.url,server.command,serde_json::to_string(&server.args).map_err(|_|"Invalid MCP arguments.")?);
    if !blocking(move||Ok(app.dialog().message(message).parent(&window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await? { return Err("MCP connection cancelled.".into()); }
    runtime.mcp.connect(&server_id).await
}
#[tauri::command]
async fn mcp_disconnect(state:tauri::State<'_,NativeRuntime>,server_id:String)->Result<()> {runtime(&state)?.mcp.disconnect(&server_id).await}
#[tauri::command]
async fn mcp_cancel(state:tauri::State<'_,NativeRuntime>,server_id:String)->Result<()> {runtime(&state)?.mcp.cancel(&server_id)}

#[tauri::command]
async fn comfy_state(state:tauri::State<'_,NativeRuntime>)->Result<serde_json::Value>{let r=runtime(&state)?;Ok(serde_json::json!({"settings":r.comfy.settings()?,"workflows":r.comfy.workflows()?,"jobs":r.comfy.jobs()?}))}
#[tauri::command]
async fn comfy_settings(state:tauri::State<'_,NativeRuntime>,settings:Option<crate::comfy::Settings>)->Result<crate::comfy::Settings>{let r=runtime(&state)?;if let Some(s)=settings{r.comfy.save(s)?;r.comfy.settings()}else{r.comfy.import_settings()}}
#[tauri::command]
async fn comfy_connect(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow)->Result<serde_json::Value>{let r=runtime(&state)?;let s=r.comfy.settings()?;if !s.ssh_alias.is_empty(){let text=format!("Open a ComfyUI SSH tunnel to {}? Local port {}, remote loopback port {}. Existing keys and trusted host configuration are required. No local API tokens are forwarded.",s.ssh_alias,s.local_port,s.remote_port);if !blocking(move||Ok(app.dialog().message(text).parent(&window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await?{return Err("SSH connection cancelled.".into());}}r.comfy.connect().await}
#[tauri::command]
async fn comfy_workflow(state:tauri::State<'_,NativeRuntime>,name:String,graph:serde_json::Value)->Result<crate::comfy::Workflow>{runtime(&state)?.comfy.add_workflow(name,graph)}
#[tauri::command]
async fn comfy_generate(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,workflow_id:String)->Result<crate::comfy::Job>{let r=runtime(&state)?;let workflow=id(&workflow_id)?;let w=r.comfy.workflows()?.into_iter().find(|w|w.id==workflow).ok_or("Workflow unavailable.")?;let s=r.comfy.settings()?;let text=format!("Run ComfyUI workflow {} ({} nodes)? Connection: {}. SSH alias: {}. Custom workflow nodes execute on the ComfyUI server. This submits one generation; it is never replayed automatically.",w.name,w.graph.as_object().map_or(0,|o|o.len()),s.url,s.ssh_alias);if !blocking(move||Ok(app.dialog().message(text).parent(&window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await?{return Err("Generation rejected; workflow preserved.".into());}r.comfy.start(workflow,s)}
#[tauri::command]
async fn comfy_cancel(state:tauri::State<'_,NativeRuntime>,job_id:String)->Result<()>{runtime(&state)?.comfy.cancel(id(&job_id)?)}
#[tauri::command]
async fn comfy_disconnect(state:tauri::State<'_,NativeRuntime>)->Result<()>{runtime(&state)?.comfy.disconnect().await}

#[tauri::command]
async fn comfy_output(state:tauri::State<'_,NativeRuntime>,job_id:String,index:usize)->Result<tauri::ipc::Response>{let r=runtime(&state)?;let job=id(&job_id)?;blocking(move||r.comfy.output(job,index).map(tauri::ipc::Response::new)).await}

#[tauri::command]
async fn companion_settings(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,settings:Option<crate::companion::Settings>)->Result<serde_json::Value>{let r=runtime(&state)?;if let Some(s)=settings{r.companion.save(s)?;r.companion.apply(&app)?;}r.companion.state()}
#[tauri::command]
async fn companion_publish(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,context:Option<crate::companion::Context>)->Result<()>{let r=runtime(&state)?;let mut context=context;if let Some(c)=&mut context{if r.provider(c.provider_id).is_err(){context=None;}else{let p=r.provider(c.provider_id)?;c.provider=p.name;c.model=p.model;let snapshot=r.store.snapshot()?;c.workspace_name=snapshot.workspaces.iter().find(|w|w.id==c.workspace_id).ok_or("Unknown companion workspace.")?.name.clone();}}r.companion.publish(context)?;r.companion.broadcast(&app)}
#[tauri::command]
async fn companion_state(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle)->Result<serde_json::Value>{let mut value=runtime(&state)?.companion.state()?;value["displays"]=serde_json::to_value(app.get_webview_window("companion").map(|w|crate::companion_geometry::displays(&w)).transpose()?.unwrap_or_default()).map_err(|_|"Invalid display state.")?;value["windowVisible"]=serde_json::json!(app.get_webview_window("companion").is_some_and(|w|w.is_visible().unwrap_or(false)));Ok(value)}
#[tauri::command]
async fn companion_action(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,action:String,value:serde_json::Value)->Result<()>{
 if window.label()!="companion"{return Err("This action belongs to the companion window.".into());}
 let r=runtime(&state)?;
 match action.as_str(){
 "open"=>{let main=app.get_webview_window("main").ok_or("Main window unavailable.")?;let _=main.unminimize();main.show().map_err(|_|"Cannot show CloudCode.")?;main.set_focus().map_err(|_|"Cannot focus CloudCode.")?;},
 "hide"=>{window.hide().map_err(|_|"Cannot hide companion.")?;},
 "layout"=>{let bounds:crate::companion_geometry::Rect=serde_json::from_value(value.clone()).map_err(|_|"Invalid companion geometry.")?;let hits:Vec<crate::companion_geometry::Rect>=serde_json::from_value(value["hits"].clone()).map_err(|_|"Invalid hit regions.")?;crate::companion_geometry::apply(&window,bounds,&hits)?;if value["show"]==true{window.show().map_err(|_|"Cannot show companion.")?;}#[cfg(windows)] crate::companion::remove_native_frame(&window)?;},
 "position"=>{let p:crate::companion::Position=serde_json::from_value(value).map_err(|_|"Invalid saved position.")?;let mut s=r.companion.settings()?;s.position=Some(p);r.companion.save(s)?;},
 "stop"=>{let snapshot=r.companion.state()?;let c=snapshot["context"].as_object().ok_or("No active workspace.")?;let workspace=id(c["workspaceId"].as_str().ok_or("Invalid workspace.")?)?;if let Some(active)=r.active(workspace)?{if active["chatId"]==snapshot["context"]["chatId"]{r.cancel(id(active["runId"].as_str().ok_or("Invalid run.")?)?)?;}}},
 "passthrough"=>{window.set_ignore_cursor_events(value.as_bool().ok_or("Invalid pointer state.")?).map_err(|_|"Cannot set companion pointer mode.")?;},
 "memory_target"=>{
    let low=value.as_bool().ok_or("Invalid companion memory target.")?;
    #[cfg(windows)]
    window.with_webview(move |view|{crate::set_webview_memory_target(view,low);}).map_err(|_|"Cannot reach companion WebView.")?;
    #[cfg(not(windows))]
    let _=low;
 },
 "reclaim_idle_preview"=>{
    #[cfg(windows)]
    if r.companion.can_reclaim_idle_preview()?{
        window.with_webview(crate::reclaim_idle_renderer).map_err(|_|"Cannot reach companion WebView.")?;
    }
 },
 _=>return Err("Unknown companion action.".into())}
 Ok(())
}
#[tauri::command]
async fn companion_submit(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow,revision:u64,workspace_id:String,text:String)->Result<String>{
 use tauri::Emitter;
 if window.label()!="companion"{return Err("Only the companion may submit this request.".into());}
 if text.trim().is_empty()||text.len()>8192{return Err("Enter a message up to 8 KiB.".into());}
 let r=runtime(&state)?;let c=r.companion.selected(revision,id(&workspace_id)?)?;
 let main=app.get_webview_window("main").ok_or("Main workspace unavailable.")?;
 let run=r.start_with_context(c.workspace_id,c.session_id,c.provider_id,text,c.plan,None,c.chat_id,events(main.clone()),vec![],c.agent_context)?;
 let _=main.emit_to("main","native-companion-run",serde_json::json!({"runId":run,"workspaceId":c.workspace_id,"chatId":c.chat_id}));
 Ok(run.to_string())
}

#[tauri::command]
async fn companion_subscribe(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,channel:tauri::ipc::Channel<serde_json::Value>)->Result<()>{if window.label()!="companion"{return Err("Only the companion can subscribe.".into());}runtime(&state)?.companion.subscribe(channel)}

#[tauri::command]
async fn native_update_status(state:tauri::State<'_,NativeRuntime>)->Result<serde_json::Value>{let root=runtime(&state)?.store.root().to_path_buf();blocking(move||crate::native_update::status(&root)).await}
#[tauri::command]
async fn native_update_install(state:tauri::State<'_,NativeRuntime>,app:tauri::AppHandle,window:tauri::WebviewWindow)->Result<()>{let r=runtime(&state)?;crate::native_update::verify(r.store.root())?;if !blocking({let a=app.clone();move||Ok(a.dialog().message("Install the verified native build? Close the installed CloudCode app and save your work first. This preview will close. Startup health is checked in an isolated profile; the previous executable is retained for rollback. User settings and animation assets are not deleted.").parent(&window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())}).await?{return Err("Installation cancelled.".into());}let root=r.store.root().to_path_buf();blocking(move||crate::native_update::prepare(&root)).await?;r.shutdown();app.exit(0);Ok(())}

#[tauri::command]
async fn native_update_recover(app:tauri::AppHandle,window:tauri::WebviewWindow)->Result<()>{
    if !blocking(move||Ok(app.dialog().message("Recover an interrupted native update? Close the installed CloudCode app first. The verified previous executable will be restored only when recovery evidence matches. Settings and animations are preserved.").parent(&window).buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel).blocking_show())).await? { return Err("Recovery cancelled.".into()); }
    blocking(crate::native_update::recover_installation).await
}

#[tauri::command]
async fn agent_chat_history(state:tauri::State<'_,NativeRuntime>,workspace_id:String,chat_id:Option<String>,offset:Option<usize>)->Result<serde_json::Value>{let r=runtime(&state)?;let workspace=id(&workspace_id)?;let chat=chat_id.as_deref().map(id).transpose()?;blocking(move||r.history_page(workspace,chat,offset.unwrap_or(0))).await}

#[tauri::command]
async fn agent_context_catalog(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow)->Result<serde_json::Value>{if window.label()!="main"{return Err("Open agent settings in the main window.".into());}runtime(&state)?.context.catalog()}
#[tauri::command]
async fn agent_context_defaults(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,selection:crate::agent_context::Selection)->Result<serde_json::Value>{if window.label()!="main"{return Err("Open agent settings in the main window.".into());}runtime(&state)?.context.defaults(selection)}
#[tauri::command]
async fn agent_skill_save(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,draft:crate::agent_context::Draft)->Result<serde_json::Value>{if window.label()!="main"{return Err("Open skills in the main window.".into());}runtime(&state)?.context.save(draft)}
#[tauri::command]
async fn agent_skill_delete(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,id:String,revision:u64)->Result<serde_json::Value>{if window.label()!="main"{return Err("Open skills in the main window.".into());}runtime(&state)?.context.delete(&id,revision)}

#[tauri::command]
async fn legacy_task_list(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,workspace_id:String,offset:usize)->Result<serde_json::Value>{if window.label()!="main"{return Err("Open recovered tasks in the main window.".into());}crate::legacy_recovery::list(&runtime(&state)?.store,id(&workspace_id)?,offset)}
#[tauri::command]
async fn legacy_task_get(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,workspace_id:String,task_id:String)->Result<serde_json::Value>{if window.label()!="main"{return Err("Open recovered tasks in the main window.".into());}crate::legacy_recovery::get(&runtime(&state)?.store,id(&workspace_id)?,id(&task_id)?)}

#[tauri::command]
async fn agent_distill_skill(state:tauri::State<'_,NativeRuntime>,window:tauri::WebviewWindow,workspace_id:String,chat_id:Option<String>,run_id:String)->Result<crate::agent_context::Draft>{
    if window.label()!="main"{return Err("Open the task in the main window.".into());}
    runtime(&state)?.distill_skill(id(&workspace_id)?,chat_id.as_deref().map(id).transpose()?,id(&run_id)?).await
}
