use crate::execution::{self, ProcessGroup, Result};
use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub enabled: bool,
    pub url: String,
    pub ssh_alias: String,
    pub local_port: u16,
    pub remote_port: u16,
    #[serde(default)]
    pub legacy_profile_id: String,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            url: "http://127.0.0.1:8188".into(),
            ssh_alias: String::new(),
            local_port: 8188,
            remote_port: 8188,
            legacy_profile_id: String::new(),
        }
    }
}
impl Settings {
    pub fn validate(&self) -> Result<()> {
        let url = reqwest::Url::parse(&self.url).map_err(|_| "Invalid ComfyUI URL.")?;
        if url.scheme() != "http"
            || !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            || url.port().is_none()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || self.local_port == 0
            || self.remote_port == 0
        {
            return Err("Use a loopback HTTP URL with a port and no credentials or path.".into());
        }
        if !self.ssh_alias.is_empty() {
            execution::validate_target(&execution::Target::Ssh {
                alias: self.ssh_alias.clone(),
                root: "/".into(),
                forwards: vec![],
            })?;
        }
        Ok(())
    }
    fn base(&self) -> String {
        if self.ssh_alias.is_empty() {
            self.url.trim_end_matches('/').into()
        } else {
            format!("http://127.0.0.1:{}", self.local_port)
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub id: Uuid,
    pub name: String,
    pub graph: Value,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: Uuid,
    pub workflow_id: Uuid,
    pub state: String,
    pub note: String,
    pub outputs: Vec<String>,
}
struct Tunnel {
    child: tokio::process::Child,
    _group: ProcessGroup,
    last: Instant,
}
impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}
pub struct Service {
    root: PathBuf,
    settings: Mutex<Settings>,
    jobs: Mutex<Vec<Job>>,
    active: Mutex<Option<(Uuid, Arc<AtomicBool>)>>,
    tunnel: tokio::sync::Mutex<Option<Tunnel>>,
    stopped: AtomicBool,
}
fn write(path: &Path, value: &impl Serialize) -> Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let data = serde_json::to_vec(value).map_err(|_| "Cannot serialize ComfyUI data.")?;
    if let Err(e) = fs::write(&tmp, data).and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(tmp);
        return Err(format!("Cannot persist ComfyUI data: {}", e.kind()));
    }
    Ok(())
}
pub fn validate_graph(graph: &Value) -> Result<()> {
    let nodes = graph
        .as_object()
        .ok_or("Use ComfyUI API-format JSON, exported with Save (API Format).")?;
    if nodes.is_empty() || nodes.len() > 2000 || graph.to_string().len() > 1024 * 1024 {
        return Err("Workflow must contain 1–2000 nodes and fit within 1 MiB.".into());
    }
    for (id, node) in nodes {
        if id.is_empty()
            || id.len() > 100
            || !node["class_type"].is_string()
            || !node["inputs"].is_object()
        {
            return Err("This is not an API-format workflow; original file is unchanged.".into());
        }
    }
    Ok(())
}
impl Service {
    pub fn open(root: &Path) -> Result<Arc<Self>> {
        let dir = root.join("comfy");
        fs::create_dir_all(dir.join("workflows"))
            .map_err(|_| "Cannot create native ComfyUI storage.")?;
        fs::create_dir_all(dir.join("outputs")).map_err(|_| "Cannot create output storage.")?;
        let settings = if dir.join("settings.json").exists() {
            serde_json::from_slice::<Settings>(
                &fs::read(dir.join("settings.json"))
                    .map_err(|_| "Cannot read ComfyUI settings.")?,
            )
            .map_err(|_| "Invalid ComfyUI settings; originals preserved.")?
        } else {
            Settings::default()
        };
        settings.validate()?;
        let mut jobs = if dir.join("jobs.json").exists() {
            serde_json::from_slice::<Vec<Job>>(
                &fs::read(dir.join("jobs.json")).map_err(|_| "Cannot read ComfyUI jobs.")?,
            )
            .map_err(|_| "Invalid ComfyUI job archive.")?
        } else {
            vec![]
        };
        for job in &mut jobs {
            if ["Queued", "Running", "Preparing"].contains(&job.state.as_str()) {
                job.state = "Interrupted".into();
                job.note="App restarted. No generation was replayed; inspect server history before retrying.".into();
            }
        }
        write(&dir.join("jobs.json"), &jobs)?;
        Ok(Arc::new(Self {
            root: dir,
            settings: Mutex::new(settings),
            jobs: Mutex::new(jobs),
            active: Mutex::new(None),
            tunnel: tokio::sync::Mutex::new(None),
            stopped: AtomicBool::new(false),
        }))
    }
    pub fn settings(&self) -> Result<Settings> {
        Ok(self
            .settings
            .lock()
            .map_err(|_| "ComfyUI settings busy.")?
            .clone())
    }
    pub fn save(&self, settings: Settings) -> Result<()> {
        settings.validate()?;
        if self.active.lock().map_err(|_| "ComfyUI busy.")?.is_some() {
            return Err("Cancel or finish generation before changing the connection.".into());
        }
        if self
            .tunnel
            .try_lock()
            .map_err(|_| "Tunnel busy.")?
            .is_some()
        {
            return Err("Disconnect before changing the connection.".into());
        }
        write(&self.root.join("settings.json"), &settings)?;
        *self.settings.lock().map_err(|_| "Settings busy.")? = settings;
        Ok(())
    }
    pub fn import_settings(&self) -> Result<Settings> {
        if self.root.join("settings.json").exists() {
            return Err("Native settings already exist; no settings overwritten.".into());
        }
        let appdata = PathBuf::from(
            std::env::var_os("APPDATA").ok_or("Application data folder unavailable.")?,
        );
        let path = appdata.join("cloudcode-local-companion/workspace-storage.json");
        let data: Value = serde_json::from_slice(
            &fs::read(path).map_err(|_| "Existing Electron settings unavailable.")?,
        )
        .map_err(|_| "Invalid legacy settings.")?;
        let mut s = Settings::default();
        s.enabled = data["cloudcode-comfyui-enabled"] == "true";
        s.url = data["cloudcode-comfyui-url"]
            .as_str()
            .unwrap_or(&s.url)
            .into();
        s.legacy_profile_id = data["cloudcode-comfyui-ssh-profile-id"]
            .as_str()
            .unwrap_or("")
            .into();
        if data["cloudcode-comfyui-connection-mode"] == "ssh" {
            return Err("Existing SSH profile needs an explicit OpenSSH alias. Original settings preserved; select the alias and ports in this panel.".into());
        }
        self.save(s.clone())?;
        Ok(s)
    }
    pub fn workflows(&self) -> Result<Vec<Workflow>> {
        let mut values = Vec::new();
        for entry in
            fs::read_dir(self.root.join("workflows")).map_err(|_| "Cannot list workflows.")?
        {
            let path = entry.map_err(|_| "Cannot inspect workflow.")?.path();
            if path.extension().is_some_and(|v| v == "json") {
                if fs::metadata(&path)
                    .map_err(|_| "Cannot inspect workflow.")?
                    .len()
                    > 1100000
                {
                    return Err("Stored workflow exceeds limit.".into());
                }
                let workflow: Workflow =
                    serde_json::from_slice(&fs::read(path).map_err(|_| "Cannot read workflow.")?)
                        .map_err(|_| "Invalid saved workflow; original preserved.")?;
                values.push(workflow);
                if values.len() > 100 {
                    return Err("Workflow library exceeds 100 entries.".into());
                }
            }
        }
        Ok(values)
    }
    pub fn add_workflow(&self, name: String, graph: Value) -> Result<Workflow> {
        validate_graph(&graph)?;
        if name.trim().is_empty() || name.len() > 100 || self.workflows()?.len() >= 100 {
            return Err("Choose a workflow name up to 100 bytes; library limit is 100.".into());
        }
        let workflow = Workflow {
            id: Uuid::new_v4(),
            name,
            graph,
        };
        write(
            &self
                .root
                .join("workflows")
                .join(format!("{}.json", workflow.id)),
            &workflow,
        )?;
        Ok(workflow)
    }
    fn client() -> Result<reqwest::Client> {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| "Cannot initialize ComfyUI HTTP.".into())
    }
    async fn json(base: &str, path: &str, body: Option<Value>) -> Result<Value> {
        let client = Self::client()?;
        let request = if let Some(body) = body {
            client.post(format!("{base}{path}")).json(&body)
        } else {
            client.get(format!("{base}{path}"))
        };
        let mut response = request
            .send()
            .await
            .map_err(|_| "ComfyUI cannot be reached or timed out.")?;
        if !response.status().is_success() {
            return Err(format!(
                "ComfyUI request failed (HTTP {}).",
                response.status().as_u16()
            ));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "ComfyUI response disconnected.")?
        {
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return Err("ComfyUI response exceeds 1 MiB.".into());
            }
            bytes.extend(chunk);
        }
        if bytes.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_slice(&bytes).map_err(|_| "ComfyUI returned invalid JSON.".into())
    }
    pub async fn connect(self: &Arc<Self>) -> Result<Value> {
        let settings = self.settings()?;
        if !settings.enabled {
            return Err("Enable the ComfyUI connection first.".into());
        }
        if !settings.ssh_alias.is_empty() {
            let mut tunnel = self.tunnel.lock().await;
            if tunnel.is_none() {
                let mut cmd = tokio::process::Command::new(execution::ssh_executable());
                cmd.args([
                    "-N",
                    "-T",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "StrictHostKeyChecking=yes",
                    "-o",
                    "ExitOnForwardFailure=yes",
                    "-o",
                    "ServerAliveInterval=15",
                    "-o",
                    "ServerAliveCountMax=2",
                    "-L",
                    &format!(
                        "127.0.0.1:{}:127.0.0.1:{}",
                        settings.local_port, settings.remote_port
                    ),
                    "--",
                    &settings.ssh_alias,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
                #[cfg(windows)]
                cmd.creation_flags(0x08000000);
                let child = cmd.spawn().map_err(|_| {
                    "Cannot start OpenSSH. Configure keys and trust the host first."
                })?;
                let group = ProcessGroup::attach_tokio(&child)?;
                *tunnel = Some(Tunnel {
                    child,
                    _group: group,
                    last: Instant::now(),
                });
                let weak = Arc::downgrade(self);
                tokio::spawn(async move {
                    loop {
                        tokio::time::sleep(Duration::from_secs(15)).await;
                        let Some(s) = weak.upgrade() else { break };
                        if s.stopped.load(Ordering::SeqCst) {
                            break;
                        }
                        if s.active.lock().is_ok_and(|a| a.is_none()) {
                            if let Ok(mut t) = s.tunnel.try_lock() {
                                if t.as_ref()
                                    .is_some_and(|t| t.last.elapsed() > Duration::from_secs(300))
                                {
                                    *t = None;
                                    break;
                                }
                            }
                        }
                    }
                });
            }
            if let Some(t) = tunnel.as_mut() {
                if t.child
                    .try_wait()
                    .map_err(|_| "Cannot inspect SSH tunnel.")?
                    .is_some()
                {
                    *tunnel = None;
                    return Err(
                        "SSH tunnel exited. Check host trust, keys and port availability.".into(),
                    );
                }
                t.last = Instant::now();
            }
        }
        let mut error = String::new();
        for _ in 0..10 {
            match Self::json(&settings.base(), "/system_stats", None).await {
                Ok(stats) => return Ok(json!({"connected":true,"stats":stats})),
                Err(e) => error = e,
            }
            if settings.ssh_alias.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        Err(error)
    }
    pub fn jobs(&self) -> Result<Vec<Job>> {
        Ok(self.jobs.lock().map_err(|_| "Job state busy.")?.clone())
    }
    fn update(&self, id: Uuid, state: &str, note: &str, outputs: Vec<String>) -> Result<()> {
        let mut jobs = self.jobs.lock().map_err(|_| "Job state busy.")?;
        let job = jobs
            .iter_mut()
            .find(|j| j.id == id)
            .ok_or("Unknown generation.")?;
        job.state = state.into();
        job.note = note.into();
        job.outputs = outputs;
        write(&self.root.join("jobs.json"), &*jobs)
    }
    pub fn start(self: &Arc<Self>, workflow_id: Uuid, expected: Settings) -> Result<Job> {
        let workflow = self
            .workflows()?
            .into_iter()
            .find(|w| w.id == workflow_id)
            .ok_or("Choose a saved workflow.")?;
        let mut active = self.active.lock().map_err(|_| "Generation busy.")?;
        if active.is_some() {
            return Err("A generation is already active.".into());
        }
        if serde_json::to_value(self.settings()?).map_err(|_| "Invalid connection.")?
            != serde_json::to_value(expected).map_err(|_| "Invalid connection.")?
        {
            return Err("Connection changed after approval; review again.".into());
        }
        let job = Job {
            id: Uuid::new_v4(),
            workflow_id,
            state: "Preparing".into(),
            note: "Connecting".into(),
            outputs: vec![],
        };
        let cancel = Arc::new(AtomicBool::new(false));
        *active = Some((job.id, cancel.clone()));
        {
            let mut jobs = self.jobs.lock().map_err(|_| "Jobs busy.")?;
            jobs.push(job.clone());
            if jobs.len() > 100 {
                jobs.remove(0);
            }
            if let Err(error) = write(&self.root.join("jobs.json"), &*jobs) {
                *active = None;
                return Err(error);
            }
        }
        let service = self.clone();
        let id = job.id;
        tokio::spawn(async move {
            let result = service.generate(id, workflow.graph, cancel.clone()).await;
            if let Err(error) = result {
                let _ = service.update(
                    id,
                    if cancel.load(Ordering::SeqCst) {
                        "Cancelled"
                    } else {
                        "Failed"
                    },
                    &error,
                    vec![],
                );
            }
            if let Ok(mut active) = service.active.lock() {
                *active = None;
            }
        });
        Ok(job)
    }
    async fn generate(
        self: &Arc<Self>,
        id: Uuid,
        graph: Value,
        cancel: Arc<AtomicBool>,
    ) -> Result<()> {
        tokio::select! {
            result=self.connect()=>{result?;},
            _=async{while !cancel.load(Ordering::SeqCst){tokio::time::sleep(Duration::from_millis(25)).await;}}=>{return self.update(id,"Cancelled","Cancelled before submission",vec![]);},
        }

        let base = self.settings()?.base();
        if cancel.load(Ordering::SeqCst) {
            return self.update(id, "Cancelled", "Cancelled before submission", vec![]);
        }
        let response = Self::json(
            &base,
            "/prompt",
            Some(json!({"prompt":graph,"client_id":Uuid::new_v4(),"prompt_id":id})),
        )
        .await?;
        if response["prompt_id"] != id.to_string() {
            return Err("Server returned a different prompt ID; submission will not be replayed. Inspect server queue.".into());
        }
        self.update(id, "Queued", "Waiting for this prompt's history", vec![])?;
        let start = Instant::now();
        loop {
            if cancel.load(Ordering::SeqCst) {
                let result =
                    Self::json(&base, &format!("/api/jobs/{id}/cancel"), Some(json!({}))).await;
                let note = if result.is_ok() {
                    "Cancellation requested for this job only"
                } else {
                    let _ = Self::json(&base, "/queue", Some(json!({"delete":[id]}))).await;
                    "Removed this queued prompt where possible. This older server cannot safely cancel an individual running job; it may continue. Other jobs were not interrupted."
                };
                return self.update(id, "Cancelled", note, vec![]);
            }
            if start.elapsed() > Duration::from_secs(1800) {
                return Err("Generation tracking timed out after 30 minutes. No job was replayed; inspect server history.".into());
            }
            let history = Self::json(&base, &format!("/history/{id}"), None).await?;
            if let Some(item) = history.get(id.to_string()) {
                if item["status"]["status_str"] == "error" {
                    return Err("ComfyUI workflow execution failed. Inspect server history for node details.".into());
                }
                if item["status"]["completed"] == true
                    || item["outputs"].as_object().is_some_and(|o| !o.is_empty())
                {
                    let outputs = self
                        .download(&base, id, &item["outputs"], cancel.clone())
                        .await?;
                    return self.update(
                        id,
                        "Completed",
                        "Generation completed; outputs saved in the isolated profile",
                        outputs,
                    );
                }
            }
            self.update(id, "Running", "Waiting for this prompt to complete", vec![])?;
            tokio::select! {_=tokio::time::sleep(Duration::from_secs(1))=>{},_=async{while !cancel.load(Ordering::SeqCst){tokio::time::sleep(Duration::from_millis(25)).await;}}=>{}}
        }
    }
    async fn download(
        &self,
        base: &str,
        id: Uuid,
        outputs: &Value,
        cancel: Arc<AtomicBool>,
    ) -> Result<Vec<String>> {
        let mut files = Vec::new();
        for node in outputs
            .as_object()
            .ok_or("Invalid ComfyUI outputs.")?
            .values()
        {
            for key in ["images", "gifs", "videos"] {
                for descriptor in node[key].as_array().into_iter().flatten() {
                    if files.len() >= 16 {
                        return Err("Generation exceeds 16 outputs.".into());
                    }
                    let name = descriptor["filename"]
                        .as_str()
                        .ok_or("Output filename missing.")?;
                    let sub = descriptor["subfolder"].as_str().unwrap_or("");
                    if name.contains(['/', '\\'])
                        || name.contains("..")
                        || sub.split('/').any(|p| p == "..")
                        || sub.contains('\\')
                        || sub.starts_with('/')
                        || descriptor["type"].as_str().unwrap_or("output") != "output"
                    {
                        return Err("Unsafe output path rejected.".into());
                    }
                    let ext = Path::new(name)
                        .extension()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if !["png", "jpg", "jpeg", "webp", "gif", "mp4", "webm"].contains(&ext.as_str())
                    {
                        continue;
                    }
                    let mut url = reqwest::Url::parse(&format!("{base}/view"))
                        .map_err(|_| "Invalid output URL.")?;
                    url.query_pairs_mut()
                        .append_pair("filename", name)
                        .append_pair("subfolder", sub)
                        .append_pair("type", "output");
                    let mut response = Self::client()?
                        .get(url)
                        .send()
                        .await
                        .map_err(|_| "Output download failed.")?;
                    if !response.status().is_success() {
                        return Err("Output download rejected.".into());
                    }
                    let mut bytes = Vec::new();
                    while let Some(chunk) = response
                        .chunk()
                        .await
                        .map_err(|_| "Output stream disconnected.")?
                    {
                        if cancel.load(Ordering::SeqCst) {
                            return Err("Generation cancelled during output download.".into());
                        }
                        if bytes.len() + chunk.len() > 64 * 1024 * 1024 {
                            return Err("Output exceeds 64 MiB.".into());
                        }
                        bytes.extend(chunk);
                    }
                    if bytes.is_empty() {
                        return Err("Empty output rejected.".into());
                    }
                    let file =
                        self.root
                            .join("outputs")
                            .join(format!("{id}-{}.{}", files.len() + 1, ext));
                    fs::write(&file, bytes).map_err(|_| "Cannot save generated output.")?;
                    files.push(file.to_string_lossy().into_owned());
                }
            }
        }
        Ok(files)
    }
    pub fn cancel(&self, id: Uuid) -> Result<()> {
        if let Some((active, cancel)) = &*self.active.lock().map_err(|_| "Generation busy.")? {
            if *active == id {
                cancel.store(true, Ordering::SeqCst);
                return Ok(());
            }
        }
        Err("This job is not active.".into())
    }
    pub async fn disconnect(&self) -> Result<()> {
        if self
            .active
            .lock()
            .map_err(|_| "Generation busy.")?
            .is_some()
        {
            return Err("Cancel and wait for generation to settle before disconnecting.".into());
        }
        *self.tunnel.lock().await = None;
        Ok(())
    }
    pub fn output(&self, id: Uuid, index: usize) -> Result<Vec<u8>> {
        let jobs = self.jobs()?;
        let job = jobs
            .iter()
            .find(|j| j.id == id)
            .ok_or("Unknown generation.")?;
        let path = PathBuf::from(job.outputs.get(index).ok_or("Unknown generated output.")?);
        let root = self
            .root
            .join("outputs")
            .canonicalize()
            .map_err(|_| "Output storage unavailable.")?;
        let path = path
            .canonicalize()
            .map_err(|_| "Generated output unavailable.")?;
        if !path.starts_with(root)
            || fs::metadata(&path)
                .map_err(|_| "Cannot inspect output.")?
                .len()
                > 64 * 1024 * 1024
        {
            return Err("Output path or size rejected.".into());
        }
        fs::read(path).map_err(|_| "Cannot read generated output.".into())
    }
    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Ok(active) = self.active.lock() {
            if let Some((_, cancel)) = &*active {
                cancel.store(true, Ordering::SeqCst);
            }
        }
        if let Ok(mut t) = self.tunnel.try_lock() {
            *t = None;
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_connections_and_api_workflows() {
        let mut s = Settings::default();
        s.validate().unwrap();
        s.url = "http://example.com:8188".into();
        assert!(s.validate().is_err());
        s = Settings::default();
        s.ssh_alias = "-oProxyCommand=bad".into();
        assert!(s.validate().is_err());
        assert!(validate_graph(&json!({"nodes":[]})).is_err());
        validate_graph(&json!({"1":{"class_type":"SaveImage","inputs":{}}})).unwrap();
    }
    #[test]
    fn workflows_preserve_originals_and_restart_never_replays() {
        let root = tempfile::tempdir().unwrap();
        let s = Service::open(root.path()).unwrap();
        let graph = json!({"1":{"class_type":"SaveImage","inputs":{}}});
        let one = s.add_workflow("Original".into(), graph.clone()).unwrap();
        let two = s.add_workflow("Another".into(), graph).unwrap();
        assert_ne!(one.id, two.id);
        assert_eq!(s.workflows().unwrap().len(), 2);
        write(
            &s.root.join("jobs.json"),
            &vec![Job {
                id: Uuid::new_v4(),
                workflow_id: one.id,
                state: "Running".into(),
                note: String::new(),
                outputs: vec![],
            }],
        )
        .unwrap();
        let reopened = Service::open(root.path()).unwrap();
        assert_eq!(reopened.jobs().unwrap()[0].state, "Interrupted");
        assert_eq!(reopened.workflows().unwrap().len(), 2);
    }
    #[tokio::test]
    async fn generation_and_job_scoped_cancellation_preserve_workflows() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        for mode in ["normal", "slow"] {
            let file = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("tests/fixtures/native-comfy.mjs");
            let mut child = tokio::process::Command::new("node")
                .arg(file)
                .arg(mode)
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let mut url = String::new();
            BufReader::new(child.stdout.take().unwrap())
                .read_line(&mut url)
                .await
                .unwrap();
            let root = tempfile::tempdir().unwrap();
            let service = Service::open(root.path()).unwrap();
            let settings = Settings {
                enabled: true,
                url: url.trim().into(),
                ..Settings::default()
            };
            service.save(settings.clone()).unwrap();
            let workflow = service
                .add_workflow(
                    "Preserved".into(),
                    json!({"1":{"class_type":"SaveImage","inputs":{}}}),
                )
                .unwrap();
            let job = service.start(workflow.id, settings).unwrap();
            if mode == "slow" {
                for _ in 0..100 {
                    if service.jobs().unwrap()[0].state == "Running" {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                service.cancel(job.id).unwrap();
            }
            for _ in 0..200 {
                if service.active.lock().unwrap().is_none() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let result = service.jobs().unwrap().pop().unwrap();
            assert_eq!(
                result.state,
                if mode == "normal" {
                    "Completed"
                } else {
                    "Cancelled"
                }
            );
            assert_eq!(service.workflows().unwrap()[0].id, workflow.id);
            assert!(child.try_wait().unwrap().is_none());
            if mode == "normal" {
                assert_eq!(fs::read(&result.outputs[0]).unwrap(), b"fixture-output");
            }
            service.shutdown();
            child.kill().await.unwrap();
        }
    }
    #[tokio::test]
    #[ignore = "Read-only health check through an explicitly selected trusted SSH host"]
    async fn live_comfy_ssh_connection_and_disconnect() {
        let alias =
            std::env::var("CLOUDCODE_TEST_COMFY_SSH_ALIAS").expect("Choose a trusted SSH alias");
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        service
            .save(Settings {
                enabled: true,
                ssh_alias: alias,
                local_port: port,
                ..Settings::default()
            })
            .unwrap();
        assert_eq!(service.connect().await.unwrap()["connected"], true);
        assert!(service.tunnel.lock().await.is_some());
        service.disconnect().await.unwrap();
        assert!(service.tunnel.lock().await.is_none());
        service.shutdown();
    }
}
