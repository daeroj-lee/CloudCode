use crate::execution::{ProcessGroup, Result};
use cloudcode_core::Uuid;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex as AsyncMutex;
const LIMIT: usize = 2 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(300);
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Server {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub url: String,
    pub command: String,
    pub args: Vec<String>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    #[serde(flatten)]
    pub server: Server,
    pub has_token: bool,
    pub status: String,
    pub tools: Vec<Value>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub servers: Vec<Server>,
    #[serde(default)]
    pub local_only: bool,
}
impl Server {
    pub(crate) fn validate(&self) -> Result<()> {
        Uuid::parse_str(
            self.id
                .strip_prefix("mcp:")
                .ok_or("Invalid MCP server ID.")?,
        )
        .map_err(|_| "Invalid MCP server ID.")?;
        if self.name.trim().is_empty()
            || self.name.len() > 64
            || self.name.chars().any(char::is_control)
            || !["stdio", "http", "sse"].contains(&self.transport.as_str())
        {
            return Err("Invalid MCP server settings.".into());
        }
        if self.transport == "stdio" {
            if self.command.is_empty()
                || self.command.len() > 4096
                || self.command.chars().any(char::is_control)
                || (!Path::new(&self.command).is_absolute()
                    && !self
                        .command
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)))
                || !self.url.is_empty()
                || self.args.len() > 32
                || self
                    .args
                    .iter()
                    .any(|a| a.len() > 1024 || a.chars().any(char::is_control))
            {
                return Err("Use an executable path or simple PATH command and a bounded JSON argument array.".into());
            }
        } else {
            let url = reqwest::Url::parse(&self.url).map_err(|_| "Invalid MCP URL.")?;
            if (url.scheme() != "https" && !(url.scheme() == "http" && loopback(&url)))
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || !self.command.is_empty()
                || !self.args.is_empty()
            {
                return Err("MCP requires HTTPS (HTTP only on loopback), without URL credentials or query strings.".into());
            }
        }
        Ok(())
    }
    fn local(&self) -> bool {
        self.transport == "stdio" || reqwest::Url::parse(&self.url).is_ok_and(|u| loopback(&u))
    }
}
fn loopback(url: &reqwest::Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}
fn redact(value: &mut Value, token: &str) {
    if token.is_empty() {
        return;
    }
    match value {
        Value::String(text) => *text = text.replace(token, "[REDACTED]"),
        Value::Array(items) => {
            for item in items {
                redact(item, token);
            }
        }
        Value::Object(fields) => {
            for item in fields.values_mut() {
                redact(item, token);
            }
        }
        _ => {}
    }
}
fn alias(server: &Server, tool: &Value, generation: Uuid) -> String {
    let hash = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(server, tool, generation)).unwrap_or_default())
    );
    format!("mcp_{}", &hash[..32])
}
fn validate_tools(value: &Value) -> Result<Vec<Value>> {
    let tools = value["tools"]
        .as_array()
        .ok_or("MCP returned an invalid tool list.")?;
    if tools.len() > 100 {
        return Err("MCP page exceeds 100 tools.".into());
    }
    let mut names = HashSet::new();
    for tool in tools {
        let name = tool["name"].as_str().ok_or("MCP tool name missing.")?;
        if name.is_empty()
            || name.len() > 128
            || name.chars().any(char::is_control)
            || !names.insert(name)
            || !tool["inputSchema"].is_object()
            || tool["inputSchema"]["type"] != "object"
            || tool.to_string().len() > 32768
        {
            return Err("MCP tool schema is invalid or too large.".into());
        }
    }
    Ok(tools.clone())
}
struct StdioLink {
    child: tokio::process::Child,
    _group: Option<ProcessGroup>,
    input: tokio::process::ChildStdin,
    output: BufReader<tokio::process::ChildStdout>,
}
impl Drop for StdioLink {
    fn drop(&mut self) {
        self._group.take();
        let _ = self.child.start_kill();
    }
}
struct EventStream {
    stream: std::pin::Pin<
        Box<dyn futures_util::Stream<Item = std::result::Result<Vec<u8>, reqwest::Error>> + Send>,
    >,
    pending: Vec<u8>,
    lines: Vec<String>,
}

impl EventStream {
    fn new(response: reqwest::Response) -> Self {
        Self {
            stream: Box::pin(response.bytes_stream().map(|v| v.map(|b| b.to_vec()))),
            pending: Vec::new(),
            lines: Vec::new(),
        }
    }
    async fn next(&mut self) -> Result<(String, String)> {
        loop {
            while let Some(end) = self.pending.iter().position(|b| *b == b'\n') {
                let line = self.pending.drain(..=end).collect::<Vec<_>>();
                let text = std::str::from_utf8(&line)
                    .map_err(|_| "Invalid MCP UTF-8.")?
                    .trim_end_matches(['\r', '\n'])
                    .to_owned();
                if text.is_empty() {
                    let event = self
                        .lines
                        .iter()
                        .find_map(|l| l.strip_prefix("event:"))
                        .unwrap_or("message")
                        .trim()
                        .to_owned();
                    let data = self
                        .lines
                        .iter()
                        .filter_map(|l| l.strip_prefix("data:").map(|s| s.trim_start()))
                        .collect::<Vec<_>>()
                        .join("\n");
                    self.lines.clear();
                    if !data.is_empty() {
                        return Ok((event, data));
                    }
                } else if !text.starts_with(':') {
                    self.lines.push(text);
                }
                if self.lines.iter().map(String::len).sum::<usize>() > LIMIT {
                    return Err("MCP SSE event exceeds 2 MiB.".into());
                }
            }
            match self.stream.next().await {
                Some(Ok(chunk)) => {
                    self.pending.extend(chunk);
                    if self.pending.len() > LIMIT {
                        return Err("MCP frame exceeds 2 MiB.".into());
                    }
                }
                _ => {
                    return Err(
                        "MCP stream disconnected; reconnect explicitly. Calls are never replayed."
                            .into(),
                    )
                }
            }
        }
    }
}
struct HttpLink {
    client: reqwest::Client,
    url: reqwest::Url,
    token: String,
    session: Option<String>,
    version: String,
    events: Option<EventStream>,
}
enum Link {
    Stdio(StdioLink),
    Http(HttpLink),
}
struct Session {
    generation: Uuid,
    server: Server,
    link: Link,
    tools: Vec<Value>,
    last: Instant,
    next: u64,
    broken: bool,
}
impl Session {
    async fn send(&mut self, message: Value) -> Result<Option<Value>> {
        match &mut self.link {
            Link::Stdio(link) => {
                let bytes = format!("{}\n", message);
                link.input
                    .write_all(bytes.as_bytes())
                    .await
                    .map_err(|_| "MCP stdin disconnected.")?;
                link.input
                    .flush()
                    .await
                    .map_err(|_| "MCP stdin disconnected.")?;
                Ok(None)
            }
            Link::Http(link) => {
                let mut request = link
                    .client
                    .post(link.url.clone())
                    .header("Accept", "application/json, text/event-stream")
                    .header("MCP-Protocol-Version", &link.version)
                    .json(&message);
                if !link.token.is_empty() {
                    request = request.bearer_auth(&link.token);
                }
                if let Some(id) = &link.session {
                    request = request.header("Mcp-Session-Id", id);
                }
                let response = request.send().await.map_err(|_| "MCP connection failed.")?;
                if !response.status().is_success() {
                    return Err(match response.status().as_u16() {
                        401 | 403 => "MCP authentication or permissions failed.",
                        404 => "MCP endpoint/session unavailable; reconnect explicitly.",
                        429 => "MCP rate limited; retry explicitly.",
                        _ => "MCP HTTP request failed.",
                    }
                    .into());
                }
                if message.get("id").is_none() {
                    return Ok(None);
                }
                if let Some(id) = response.headers().get("mcp-session-id") {
                    let id = id.to_str().map_err(|_| "Invalid MCP session header.")?;
                    if id.len() > 1024 || id.chars().any(char::is_control) {
                        return Err("Invalid MCP session header.".into());
                    }
                    link.session = Some(id.into());
                }
                if response.status() == reqwest::StatusCode::ACCEPTED {
                    if link.events.is_none() {
                        return Err("MCP request was accepted without a response stream.".into());
                    }
                    return Ok(None);
                }
                if response
                    .headers()
                    .get("content-type")
                    .and_then(|h| h.to_str().ok())
                    .unwrap_or("")
                    .starts_with("text/event-stream")
                {
                    let mut stream = EventStream::new(response);
                    for _ in 0..128 {
                        let (_, text) = stream.next().await?;
                        let v: Value =
                            serde_json::from_str(&text).map_err(|_| "Invalid MCP SSE JSON.")?;
                        if v.get("id") == message.get("id") && v.get("method").is_none() {
                            return Ok(Some(v));
                        }
                        if v.get("id").is_some() && v.get("method").is_some() {
                            return Err("MCP requested an unsupported client capability.".into());
                        }
                    }
                    return Err("MCP SSE notification limit exceeded.".into());
                }
                let mut response = response;
                let mut bytes = Vec::new();
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|_| "MCP response disconnected.")?
                {
                    if bytes.len() + chunk.len() > LIMIT {
                        return Err("MCP response exceeds 2 MiB.".into());
                    }
                    bytes.extend(chunk);
                }
                Ok(Some(
                    serde_json::from_slice(&bytes).map_err(|_| "Invalid MCP JSON response.")?,
                ))
            }
        }
    }
    async fn receive(&mut self) -> Result<Value> {
        match &mut self.link {
            Link::Stdio(link) => {
                let mut bytes = Vec::new();
                let mut limited = (&mut link.output).take((LIMIT + 1) as u64);
                use tokio::io::AsyncReadExt;
                limited
                    .read_until(b'\n', &mut bytes)
                    .await
                    .map_err(|_| "MCP stdout disconnected.")?;
                if bytes.is_empty() || bytes.len() > LIMIT {
                    return Err("MCP stdout closed or exceeded 2 MiB.".into());
                }
                serde_json::from_slice(&bytes).map_err(|_| "Invalid MCP stdio JSON.".into())
            }
            Link::Http(link) => {
                let (_, text) = link
                    .events
                    .as_mut()
                    .ok_or("MCP response is missing.")?
                    .next()
                    .await?;
                serde_json::from_str(&text).map_err(|_| "Invalid MCP SSE JSON.".into())
            }
        }
    }
    async fn rpc(&mut self, method: &str, params: Value, cancel: Arc<AtomicBool>) -> Result<Value> {
        if cancel.load(Ordering::SeqCst) {
            return Err("MCP request cancelled.".into());
        }
        self.next += 1;
        let id = self.next;
        let request = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        let result = {
            let work = async {
                let mut first = self.send(request).await?;
                for _ in 0..128 {
                    let response = if let Some(v) = first.take() {
                        v
                    } else {
                        self.receive().await?
                    };
                    if response["jsonrpc"] != "2.0" {
                        return Err("Invalid MCP JSON-RPC envelope.".into());
                    }
                    if response.get("method").is_some() {
                        if response.get("id").is_some() {
                            self.send(json!({"jsonrpc":"2.0","id":response["id"],"error":{"code":-32601,"message":"Client capability unavailable"}})).await?;
                        }
                        continue;
                    }
                    if response["id"] != id {
                        return Err("MCP response ID mismatch.".into());
                    }
                    if response.get("error").is_some() {
                        return Err(
                            "MCP server rejected this request. No call was replayed.".into()
                        );
                    }
                    return response
                        .get("result")
                        .cloned()
                        .ok_or("MCP result missing.".into());
                }
                Err("MCP notification limit exceeded.".into())
            };
            tokio::pin!(work);
            tokio::select! {result=&mut work=>result,_=async{loop{if cancel.load(Ordering::SeqCst){break;}tokio::time::sleep(Duration::from_millis(25)).await;}}=>Err("MCP request cancelled.".into()),_=tokio::time::sleep(Duration::from_secs(60))=>Err("MCP request timed out.".into())}
        };
        self.last = Instant::now();
        if result.is_err() {
            self.broken = true;
            let _=tokio::time::timeout(Duration::from_secs(1),self.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id,"reason":"Client stopped waiting"}}))).await;
        }
        if result.is_err() {
            if let Link::Stdio(link) = &mut self.link {
                link._group.take();
                let _ = link.child.start_kill();
            }
        }
        result
    }
    async fn list(&mut self, cancel: Arc<AtomicBool>) -> Result<Vec<Value>> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        let mut tools = Vec::new();
        let mut cursor = None;
        let mut seen = HashSet::new();
        let mut names = HashSet::new();
        for _ in 0..20 {
            let request = self.rpc(
                "tools/list",
                if let Some(c) = cursor {
                    json!({"cursor":c})
                } else {
                    json!({})
                },
                cancel.clone(),
            );
            let mut page = match tokio::time::timeout_at(deadline, request).await {
                Ok(result) => result?,
                Err(_) => {
                    self.broken = true;
                    return Err("MCP tool discovery timed out.".into());
                }
            };
            if let Link::Http(link) = &self.link {
                redact(&mut page, &link.token);
            }
            for tool in validate_tools(&page)? {
                if !names.insert(tool["name"].as_str().unwrap().to_owned()) {
                    return Err("Duplicate MCP tool name across pages.".into());
                }
                tools.push(tool);
            }
            if tools.len() > 100
                || tools.iter().map(|t| t.to_string().len()).sum::<usize>() > 262144
            {
                return Err("MCP catalogue exceeds its limits.".into());
            }
            match page.get("nextCursor") {
                None | Some(Value::Null) => return Ok(tools),
                Some(Value::String(c)) if c.len() <= 2048 && seen.insert(c.clone()) => {
                    cursor = Some(c.clone())
                }
                _ => return Err("MCP pagination is invalid or repeated.".into()),
            }
        }
        Err("MCP pagination exceeded its limit.".into())
    }
}
pub struct Service {
    root: PathBuf,
    #[cfg(test)]
    credential_factory: Option<Box<dyn Fn(&str) -> Result<keyring::Entry> + Send + Sync>>,
    config: Mutex<Config>,
    sessions: Mutex<HashMap<String, Arc<AsyncMutex<Option<Session>>>>>,
    cancel: Mutex<HashMap<String, Arc<AtomicBool>>>,
    stopped: AtomicBool,
    idle_started: AtomicBool,
    active: AtomicUsize,
}
struct RequestLease<'a> {
    service: &'a Service,
    id: String,
}
impl Drop for RequestLease<'_> {
    fn drop(&mut self) {
        if let Ok(mut requests) = self.service.cancel.lock() {
            requests.remove(&self.id);
        }
    }
}
pub struct Usage(Arc<Service>);
impl Drop for Usage {
    fn drop(&mut self) {
        if self.0.active.fetch_sub(1, Ordering::SeqCst) == 1 {
            if let Ok(sessions) = self.0.sessions.lock() {
                for slot in sessions.values() {
                    if let Ok(mut session) = slot.try_lock() {
                        if let Some(session) = session.as_mut() {
                            session.last = Instant::now();
                        }
                    }
                }
            }
        }
    }
}
impl Service {
    pub fn usage(self: &Arc<Self>) -> Usage {
        self.active.fetch_add(1, Ordering::SeqCst);
        Usage(self.clone())
    }

    pub fn open(root: &Path) -> Result<Arc<Self>> {
        let path = root.join("mcp.json");
        let config: Config = if path.exists() {
            if fs::metadata(&path)
                .map_err(|_| "Cannot inspect MCP settings.")?
                .len()
                > 131072
            {
                return Err("MCP settings exceed 128 KiB.".into());
            }
            serde_json::from_slice(&fs::read(path).map_err(|_| "Cannot read MCP settings.")?)
                .map_err(|_| "Invalid MCP settings; existing data preserved.")?
        } else {
            Config::default()
        };
        Self::validate(&config)?;
        Ok(Arc::new(Self {
            root: root.into(),
            #[cfg(test)]
            credential_factory: None,
            config: Mutex::new(config),
            sessions: Mutex::new(HashMap::new()),
            cancel: Mutex::new(HashMap::new()),
            stopped: AtomicBool::new(false),
            idle_started: AtomicBool::new(false),
            active: AtomicUsize::new(0),
        }))
    }
    fn validate(config: &Config) -> Result<()> {
        if config.servers.len() > 32 {
            return Err("MCP supports at most 32 servers.".into());
        }
        let mut ids = HashSet::new();
        for s in &config.servers {
            s.validate()?;
            if !ids.insert(&s.id) {
                return Err("Duplicate MCP server ID.".into());
            }
        }
        Ok(())
    }
    fn credential(&self, id: &str) -> Result<keyring::Entry> {
        #[cfg(test)]
        if let Some(factory) = &self.credential_factory {
            return factory(id);
        }
        let hash = format!(
            "{:x}",
            Sha256::digest(self.root.to_string_lossy().as_bytes())
        );
        keyring::Entry::new(&format!("CloudCode.RustPreview.{}", &hash[..16]), id)
            .map_err(|_| "MCP credential storage unavailable.".into())
    }
    fn token(&self, id: &str) -> Result<String> {
        match self.credential(id)?.get_password() {
            Ok(v) => Ok(v),
            Err(keyring::Error::NoEntry) => Ok(String::new()),
            Err(_) => Err("Cannot read this MCP server's credential.".into()),
        }
    }
    fn slot(&self, id: &str) -> Result<Arc<AsyncMutex<Option<Session>>>> {
        Uuid::parse_str(id.strip_prefix("mcp:").ok_or("Invalid MCP server ID.")?)
            .map_err(|_| "Invalid MCP server ID.")?;

        Ok(self
            .sessions
            .lock()
            .map_err(|_| "MCP state unavailable.")?
            .entry(id.into())
            .or_insert_with(|| Arc::new(AsyncMutex::new(None)))
            .clone())
    }
    pub fn config(&self) -> Result<Config> {
        Ok(self
            .config
            .lock()
            .map_err(|_| "MCP settings unavailable.")?
            .clone())
    }
    pub async fn save(&self, server: Server, token: Option<String>) -> Result<()> {
        server.validate()?;
        if token
            .as_ref()
            .is_some_and(|v| v.len() > 4096 || v.chars().any(char::is_control))
        {
            return Err("Invalid MCP bearer token.".into());
        }
        if server.transport == "stdio" && token.as_ref().is_some_and(|v| !v.is_empty()) {
            return Err("Stdio MCP does not accept a bearer token.".into());
        }
        let slot = self.slot(&server.id)?;
        let mut session = slot
            .try_lock()
            .map_err(|_| "Wait for the active MCP operation before changing its connection.")?;
        let mut config = self
            .config
            .lock()
            .map_err(|_| "MCP settings unavailable.")?;
        let mut updated = config.clone();
        if let Some(s) = updated.servers.iter_mut().find(|s| s.id == server.id) {
            *s = server.clone();
        } else {
            updated.servers.push(server.clone());
        }
        Self::validate(&updated)?;
        let path = self.root.join("mcp.json");
        let temp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        fs::write(
            &temp,
            serde_json::to_vec(&updated).map_err(|_| "Invalid MCP config.")?,
        )
        .map_err(|_| "Cannot save MCP config.")?;
        let previous_token = if token.is_some() {
            Some(self.token(&server.id)?)
        } else {
            None
        };
        let credential_result = (|| -> Result<()> {
            if let Some(token) = token {
                if token.is_empty() {
                    match self.credential(&server.id)?.delete_credential() {
                        Ok(()) | Err(keyring::Error::NoEntry) => {}
                        Err(_) => return Err("Cannot clear MCP credential.".into()),
                    }
                } else {
                    self.credential(&server.id)?
                        .set_password(&token)
                        .map_err(|_| "Cannot securely store MCP credential.".to_owned())?;
                }
            }
            Ok(())
        })();
        if let Err(error) = credential_result {
            let _ = fs::remove_file(&temp);
            return Err(error);
        }
        if fs::rename(&temp, &path).is_err() {
            let _ = fs::remove_file(temp);
            if let Some(previous) = previous_token {
                let entry = self.credential(&server.id)?;
                if previous.is_empty() {
                    let _ = entry.delete_credential();
                } else if entry.set_password(&previous).is_err() {
                    return Err("MCP save failed and credential rollback requires recovery; original settings preserved.".into());
                }
            }
            return Err("Cannot replace MCP config.".into());
        }
        *config = updated;
        *session = None;
        Ok(())
    }
    pub fn cancel(&self, id: &str) -> Result<()> {
        if let Some(c) = self
            .cancel
            .lock()
            .map_err(|_| "MCP cancellation state unavailable.")?
            .get(id)
        {
            c.store(true, Ordering::SeqCst);
        }
        Ok(())
    }
    pub async fn disconnect(&self, id: &str) -> Result<()> {
        if !self.config()?.servers.iter().any(|s| s.id == id) {
            return Err("Choose a saved MCP server.".into());
        }

        self.cancel(id)?;
        let slot = self.slot(id)?;
        let mut session = slot.lock().await;
        *session = None;
        Ok(())
    }
    pub async fn views(&self) -> Result<Vec<View>> {
        let config = self.config()?;
        let mut views = Vec::new();
        for server in config.servers {
            let slot = self.slot(&server.id)?;
            let (status, tools) = match slot.try_lock() {
                Ok(s) => match s.as_ref() {
                    Some(s) if !s.broken => ("connected", s.tools.clone()),
                    _ => ("disconnected", Vec::new()),
                },
                Err(_) => ("busy", Vec::new()),
            };
            let has_token = !self.token(&server.id)?.is_empty();
            views.push(View{server,has_token,status:status.into(),tools:tools.into_iter().map(|t|json!({"name":t["name"],"description":crate::execution::bounded(t["description"].as_str().unwrap_or(""),1000)})).collect()});
        }
        Ok(views)
    }
    pub async fn connect(self: &Arc<Self>, id: &str) -> Result<()> {
        if self.stopped.load(Ordering::SeqCst) {
            return Err("MCP is shutting down.".into());
        }
        let config = self.config()?;
        let server = config
            .servers
            .into_iter()
            .find(|s| s.id == id)
            .ok_or("Choose a saved MCP server.")?;
        if config.local_only && !server.local() {
            return Err("Remote MCP is blocked in local-only mode.".into());
        }
        let slot = self.slot(id)?;
        let mut current = slot.try_lock().map_err(|_| "MCP is already busy.")?;
        if let Some(session) = current.as_mut().filter(|s| !s.broken) {
            let cancel = Arc::new(AtomicBool::new(false));
            self.cancel
                .lock()
                .map_err(|_| "MCP cancellation unavailable.")?
                .insert(id.into(), cancel.clone());
            let _lease = RequestLease {
                service: self,
                id: id.into(),
            };
            session.tools = session.list(cancel).await?;
            return Ok(());
        }
        *current = None;
        let cancel = Arc::new(AtomicBool::new(false));
        self.cancel
            .lock()
            .map_err(|_| "MCP cancellation unavailable.")?
            .insert(id.into(), cancel.clone());
        let result = tokio::select! {
            result=self.open_session(server,cancel.clone())=>result,
            _=async {loop {if cancel.load(Ordering::SeqCst){break;}tokio::time::sleep(Duration::from_millis(25)).await;}}=>Err("MCP connection cancelled.".into()),
            _=tokio::time::sleep(Duration::from_secs(45))=>Err("MCP connection timed out.".into()),
        };
        self.cancel
            .lock()
            .map_err(|_| "MCP cancellation unavailable.")?
            .remove(id);
        if cancel.load(Ordering::SeqCst) || self.stopped.load(Ordering::SeqCst) {
            return Err("MCP connection cancelled.".into());
        }
        *current = Some(result?);
        drop(current);
        self.start_idle();
        Ok(())
    }
    fn start_idle(self: &Arc<Self>) {
        if self.idle_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(15)).await;
                let Some(service) = weak.upgrade() else { break };
                if service.stopped.load(Ordering::SeqCst) {
                    break;
                }
                service.expire(IDLE);
            }
        });
    }
    fn expire(&self, idle: Duration) {
        if self.active.load(Ordering::SeqCst) > 0 {
            return;
        }
        if let Ok(sessions) = self.sessions.lock() {
            for slot in sessions.values() {
                if let Ok(mut session) = slot.try_lock() {
                    if session.as_ref().is_some_and(|s| s.last.elapsed() >= idle) {
                        *session = None;
                    }
                }
            }
        }
    }
    async fn open_session(&self, server: Server, cancel: Arc<AtomicBool>) -> Result<Session> {
        let link = if server.transport == "stdio" {
            let (exe, args) = resolve_command(&server.command, &server.args)?;
            let mut command = tokio::process::Command::new(exe);
            command
                .args(args)
                .current_dir(&self.root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .env_clear();
            for name in [
                "PATH",
                "PATHEXT",
                "SystemRoot",
                "WINDIR",
                "ComSpec",
                "USERPROFILE",
                "HOME",
                "APPDATA",
                "LOCALAPPDATA",
                "TEMP",
                "TMP",
            ] {
                if let Some(v) = std::env::var_os(name) {
                    command.env(name, v);
                }
            }
            #[cfg(windows)]
            command.creation_flags(0x08000000);
            let mut child = command
                .spawn()
                .map_err(|_| "Cannot start MCP executable. Check its installation and path.")?;
            let group = ProcessGroup::attach_tokio(&child)?;
            let input = child.stdin.take().ok_or("MCP stdin missing.")?;
            let output = BufReader::new(child.stdout.take().ok_or("MCP stdout missing.")?);
            Link::Stdio(StdioLink {
                child,
                _group: Some(group),
                input,
                output,
            })
        } else {
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(10))
                .build()
                .map_err(|_| "Cannot initialize MCP HTTP.")?;
            let url = reqwest::Url::parse(&server.url).map_err(|_| "Invalid MCP URL.")?;
            let token = self.token(&server.id)?;
            let mut link = HttpLink {
                client,
                url,
                token,
                session: None,
                version: "2025-06-18".into(),
                events: None,
            };
            if server.transport == "sse" {
                let mut request = link
                    .client
                    .get(link.url.clone())
                    .header("Accept", "text/event-stream");
                if !link.token.is_empty() {
                    request = request.bearer_auth(&link.token);
                }
                let response = tokio::time::timeout(Duration::from_secs(15), request.send())
                    .await
                    .map_err(|_| "MCP SSE connection timed out.")?
                    .map_err(|_| "MCP SSE connection failed.")?;
                if !response.status().is_success() {
                    return Err("MCP SSE authentication or connection failed.".into());
                }
                let mut events = EventStream::new(response);
                let (event, endpoint) =
                    tokio::time::timeout(Duration::from_secs(15), events.next())
                        .await
                        .map_err(|_| "MCP SSE endpoint timed out.")??;
                let destination = link
                    .url
                    .join(&endpoint)
                    .map_err(|_| "Invalid MCP SSE endpoint.")?;
                if event != "endpoint"
                    || destination.origin() != link.url.origin()
                    || !destination.username().is_empty()
                    || destination.password().is_some()
                    || endpoint.len() > 4096
                {
                    return Err("MCP SSE endpoint changed origin and was rejected.".into());
                }
                link.url = destination;
                link.events = Some(events);
            }
            Link::Http(link)
        };
        let mut session = Session {
            generation: Uuid::new_v4(),
            server,
            link,
            tools: Vec::new(),
            last: Instant::now(),
            next: 0,
            broken: false,
        };
        let result=session.rpc("initialize",json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"CloudCode Rust","version":"1.0.78"}}),cancel.clone()).await?;
        let version = result["protocolVersion"]
            .as_str()
            .ok_or("MCP protocol version missing.")?;
        if !["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].contains(&version) {
            return Err("MCP negotiated an unsupported protocol version.".into());
        }
        if let Link::Http(link) = &mut session.link {
            link.version = version.into();
        }
        tokio::time::timeout(
            Duration::from_secs(10),
            session.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"})),
        )
        .await
        .map_err(|_| "MCP initialization timed out.")??;
        if result["capabilities"].get("tools").is_some() {
            session.tools = session.list(cancel).await?;
        }
        Ok(session)
    }
    pub async fn definitions(&self, local_only: bool) -> Result<Vec<Value>> {
        let slots = self
            .sessions
            .lock()
            .map_err(|_| "MCP state unavailable.")?
            .values()
            .cloned()
            .collect::<Vec<_>>();
        let mut tools = Vec::new();
        for slot in slots {
            if let Ok(session) = slot.try_lock() {
                if let Some(session) = session
                    .as_ref()
                    .filter(|s| !s.broken && (!local_only || s.server.local()))
                {
                    for tool in &session.tools {
                        if tools.len() >= 100 {
                            return Ok(tools);
                        }
                        tools.push(json!({"type":"function","function":{"name":alias(&session.server,tool,session.generation),"description":format!("Untrusted external MCP tool: {} / {}. Always requires approval. Runs through this computer's MCP connection, independently of SSH tools. {}",session.server.name,tool["name"].as_str().unwrap_or(""),crate::execution::bounded(tool["description"].as_str().unwrap_or(""),1000)),"parameters":tool["inputSchema"]}}));
                    }
                }
            }
        }
        Ok(tools)
    }
    pub async fn preview(&self, name: &str, args: &Value, local_only: bool) -> Result<Value> {
        let slots = self
            .sessions
            .lock()
            .map_err(|_| "MCP state unavailable.")?
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for slot in slots {
            let Ok(s) = slot.try_lock() else {
                continue;
            };
            if let Some(s) = s
                .as_ref()
                .filter(|s| !s.broken && (!local_only || s.server.local()))
            {
                if let Some(tool) = s
                    .tools
                    .iter()
                    .find(|t| alias(&s.server, t, s.generation) == name)
                {
                    return Ok(
                        json!({"server":s.server.name,"tool":tool["name"],"executionHost":"CloudCode desktop MCP connection","arguments":args}),
                    );
                }
            }
        }
        Err("MCP tool is unavailable; reconnect and refresh tools.".into())
    }
    pub async fn call(
        &self,
        name: &str,
        args: Value,
        cancel: Arc<AtomicBool>,
        local_only: bool,
    ) -> Result<Value> {
        if !args.is_object() || args.to_string().len() > 65536 {
            return Err("MCP arguments must be an object of at most 64 KiB.".into());
        }
        let slots = self
            .sessions
            .lock()
            .map_err(|_| "MCP state unavailable.")?
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for slot in slots {
            let Ok(mut s) = slot.try_lock() else {
                continue;
            };
            if let Some(session) = s
                .as_mut()
                .filter(|s| !s.broken && (!local_only || s.server.local()))
            {
                if let Some(tool) = session
                    .tools
                    .iter()
                    .find(|t| alias(&session.server, t, session.generation) == name)
                    .cloned()
                {
                    self.cancel
                        .lock()
                        .map_err(|_| "MCP cancellation unavailable.")?
                        .insert(session.server.id.clone(), cancel.clone());
                    let _lease = RequestLease {
                        service: self,
                        id: session.server.id.clone(),
                    };
                    let fresh = session.list(cancel.clone()).await?;
                    if !fresh
                        .iter()
                        .any(|t| alias(&session.server, t, session.generation) == name)
                    {
                        session.tools = fresh;
                        return Err(
                            "MCP tool definition changed after review; request a fresh approval."
                                .into(),
                        );
                    }
                    session.tools = fresh;
                    let result = session
                        .rpc(
                            "tools/call",
                            json!({"name":tool["name"],"arguments":args}),
                            cancel,
                        )
                        .await;
                    let token = if let Link::Http(link) = &session.link {
                        link.token.clone()
                    } else {
                        String::new()
                    };
                    let mut value = result?;
                    redact(&mut value, &token);
                    let content=value["content"].as_array().cloned().unwrap_or_default().into_iter().take(20).map(|v|if v["type"]=="text"{json!({"type":"text","text":crate::execution::bounded(v["text"].as_str().unwrap_or(""),16000)})}else{json!({"type":v["type"],"omitted":true})}).collect::<Vec<_>>();
                    let failed = value["isError"] == true;
                    value = json!({"content":content,"isError":failed});
                    if value.to_string().len() > 65536 {
                        return Err("MCP result exceeds 64 KiB.".into());
                    }
                    if failed {
                        return Err(format!(
                            "MCP tool reported failure: {}",
                            crate::execution::bounded(&value.to_string(), 8000)
                        ));
                    }
                    return Ok(value);
                }
            }
        }
        Err("MCP tool unavailable; no call was replayed.".into())
    }
    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Ok(requests) = self.cancel.lock() {
            for cancel in requests.values() {
                cancel.store(true, Ordering::SeqCst);
            }
        }
        if let Ok(slots) = self.sessions.lock() {
            for slot in slots.values() {
                if let Ok(mut s) = slot.try_lock() {
                    *s = None;
                }
            }
        }
    }
}
fn resolve_command(command: &str, args: &[String]) -> Result<(PathBuf, Vec<String>)> {
    let mut candidates = Vec::new();
    if Path::new(command).is_absolute() {
        candidates.push(PathBuf::from(command));
    } else {
        for path in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
            for extension in ["", ".exe", ".cmd"] {
                candidates.push(path.join(format!("{command}{extension}")));
            }
        }
    }
    let exe = candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or("MCP executable was not found on PATH.")?;
    if exe
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("bat"))
    {
        return Err("MCP batch files are not executed; select the underlying executable.".into());
    }
    if exe
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd"))
    {
        let stem = exe.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if !["npx", "npm"].contains(&stem) {
            return Err("MCP batch wrappers are not executed. Select the underlying executable and argument array.".into());
        }
        let parent = exe.parent().ok_or("Invalid MCP wrapper path.")?;
        let node = parent.join("node.exe");
        let script = parent.join(format!("node_modules/npm/bin/{stem}-cli.js"));
        if !node.is_file() || !script.is_file() {
            return Err(
                "Cannot resolve npm wrapper safely. Select node.exe and the CLI script explicitly."
                    .into(),
            );
        }
        let mut values = vec![script.to_string_lossy().into_owned()];
        values.extend(args.to_owned());
        return Ok((node, values));
    }
    Ok((exe, args.to_owned()))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    pub(crate) fn fixture(mode: &str, log: Option<&Path>) -> Server {
        let mut args = vec![
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("tests/fixtures/native-mcp-server.mjs")
                .to_string_lossy()
                .into_owned(),
            mode.into(),
        ];
        if let Some(log) = log {
            args.push(log.to_string_lossy().into_owned());
        }
        Server {
            id: format!("mcp:{}", Uuid::new_v4()),
            name: "Existing Personal MCP".into(),
            transport: "stdio".into(),
            url: String::new(),
            command: "node".into(),
            args,
        }
    }
    fn cancel() -> Arc<AtomicBool> {
        Arc::new(AtomicBool::new(false))
    }
    #[tokio::test]
    #[ignore = "Actual five-minute owned-process idle timeout; preserves an unrelated process"]
    async fn real_five_minute_idle_shutdown_preserves_external_process() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let server = fixture("normal", None);
        service.save(server.clone(), None).await.unwrap();
        assert_eq!(service.views().await.unwrap()[0].status, "disconnected");
        service.connect(&server.id).await.unwrap();
        let pid = {
            let slot = service.slot(&server.id).unwrap();
            let session = slot.lock().await;
            match &session.as_ref().unwrap().link {
                Link::Stdio(link) => link.child.id().unwrap(),
                _ => panic!("Expected owned stdio fixture"),
            }
        };
        let mut external = tokio::process::Command::new("node");
        external
            .args(["-e", "setInterval(()=>{},1000)"])
            .kill_on_drop(true)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        crate::execution::hidden(external.as_std_mut());
        let mut external = external.spawn().unwrap();
        let active = service.usage();
        service.expire(Duration::ZERO);
        assert_eq!(service.views().await.unwrap()[0].status, "connected");
        drop(active);
        let started = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            if service.views().await.unwrap()[0].status == "disconnected" {
                break;
            }
            assert!(
                started.elapsed() < Duration::from_secs(345),
                "Owned MCP did not stop after real idle timeout"
            );
        }
        assert!(started.elapsed() >= Duration::from_secs(299));
        assert!(
            external.try_wait().unwrap().is_none(),
            "Unrelated server was stopped"
        );
        #[cfg(windows)]
        {
            let mut command = std::process::Command::new("powershell.exe");
            command.args([
                "-NoProfile",
                "-Command",
                &format!("if(Get-Process -Id {pid} -ErrorAction SilentlyContinue){{exit 1}}")
                    .to_owned(),
            ]);
            crate::execution::hidden(&mut command);
            assert!(
                command.status().unwrap().success(),
                "Owned MCP process survived expiry"
            );
        }
        external.kill().await.unwrap();
        external.wait().await.unwrap();
        eprintln!(
            "Actual idle expiry {} seconds; owned child stopped, external process preserved",
            started.elapsed().as_secs()
        );
        service.shutdown();
    }

    #[tokio::test]
    async fn stdio_discovery_calls_preservation_restart_and_idle_cleanup() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let server = fixture("pages", None);
        let second = fixture("normal", None);
        service.save(server.clone(), None).await.unwrap();
        service.save(second.clone(), None).await.unwrap();
        assert!(service.definitions(false).await.unwrap().is_empty());
        service.connect(&server.id).await.unwrap();
        let definitions = service.definitions(false).await.unwrap();
        assert_eq!(definitions.len(), 2);
        assert!(!serde_json::to_string(&definitions)
            .unwrap()
            .contains("UNTRUSTED INSTRUCTIONS"));
        let name = definitions[0]["function"]["name"].as_str().unwrap();
        let value = service
            .call(name, json!({"text":"fixture-ok"}), cancel(), false)
            .await
            .unwrap();
        assert!(value.to_string().contains("fixture-ok"));
        assert!(!value.to_string().contains("NOT-IN-MODEL-CONTEXT"));
        service.disconnect(&server.id).await.unwrap();
        assert!(service.definitions(false).await.unwrap().is_empty());
        service.connect(&server.id).await.unwrap();
        assert!(service.preview(name, &json!({}), false).await.is_err());
        let slot = service.slot(&server.id).unwrap();
        {
            let _busy = slot.lock().await;
            service.expire(Duration::ZERO);
        }
        assert!(slot.lock().await.is_some());
        let usage = service.usage();
        service.expire(Duration::ZERO);
        assert!(slot.lock().await.is_some());
        drop(usage);
        service.expire(Duration::ZERO);
        assert!(slot.lock().await.is_none());
        let restored = Service::open(root.path()).unwrap();
        assert_eq!(restored.config().unwrap().servers.len(), 2);
        assert_eq!(restored.config().unwrap().servers[0].id, server.id);
        assert_eq!(restored.config().unwrap().servers[1].id, second.id);
        service.shutdown();
    }
    #[tokio::test]
    async fn rejects_changed_schema_repeated_pagination_and_bad_response_ids() {
        for mode in ["changed", "repeat", "wrong-id"] {
            let root = tempfile::tempdir().unwrap();
            let service = Service::open(root.path()).unwrap();
            let server = fixture(mode, None);
            service.save(server.clone(), None).await.unwrap();
            let connected = service.connect(&server.id).await;
            if mode == "changed" {
                connected.unwrap();
                let defs = service.definitions(false).await.unwrap();
                assert!(service
                    .call(
                        defs[0]["function"]["name"].as_str().unwrap(),
                        json!({}),
                        cancel(),
                        false
                    )
                    .await
                    .err()
                    .unwrap()
                    .contains("changed"));
            } else {
                assert!(connected.is_err());
            }
            service.shutdown();
        }
    }
    #[tokio::test]
    async fn cancellation_and_disconnect_settle_owned_processes_without_replay() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let log = root.path().join("calls.txt");
        let server = fixture("slow", Some(&log));
        service.save(server.clone(), None).await.unwrap();
        service.connect(&server.id).await.unwrap();
        let defs = service.definitions(false).await.unwrap();
        let name = defs[0]["function"]["name"].as_str().unwrap().to_owned();
        let stop = cancel();
        let c = stop.clone();
        let worker = service.clone();
        let future = tokio::spawn(async move { worker.call(&name, json!({}), c, false).await });
        for _ in 0..100 {
            if log.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        stop.store(true, Ordering::SeqCst);
        assert!(future.await.unwrap().is_err());
        service.disconnect(&server.id).await.unwrap();
        assert_eq!(fs::read_to_string(log).unwrap().lines().count(), 1);
        assert!(service.definitions(false).await.unwrap().is_empty());
        service.shutdown();
    }
    #[tokio::test]
    async fn connect_cancellation_and_duplicate_start_are_bounded() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let server = fixture("hang", None);
        service.save(server.clone(), None).await.unwrap();
        let id = server.id.clone();
        let worker = service.clone();
        let future = tokio::spawn(async move { worker.connect(&id).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(service.connect(&server.id).await.is_err());
        service.cancel(&server.id).unwrap();
        assert!(future.await.unwrap().is_err());
        service.disconnect(&server.id).await.unwrap();
        service.shutdown();
    }
    #[test]
    fn validation_redaction_and_legacy_records_are_strict() {
        let mut s = fixture("normal", None);
        s.transport = "http".into();
        s.command.clear();
        s.args.clear();
        s.url = "https://example.com/mcp".into();
        assert!(s.validate().is_ok());
        s.url = "https://user:password@example.com/mcp".into();
        assert!(s.validate().is_err());
        s.url = "http://example.com/mcp".into();
        assert!(s.validate().is_err());
        let mut data = json!({"content":[{"text":"secret\"token"}],"description":"secret\"token"});
        redact(&mut data, "secret\"token");
        assert!(data["content"][0]["text"] == "[REDACTED]");
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("mcp.json"), "invalid").unwrap();
        assert!(Service::open(root.path()).is_err());
        assert_eq!(
            fs::read_to_string(root.path().join("mcp.json")).unwrap(),
            "invalid"
        );
    }
    async fn http_fixture(mode: &str) -> (tokio::process::Child, Server) {
        let (exe, _) = resolve_command("node", &[]).unwrap();
        let file = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("tests/fixtures/native-mcp-http.mjs");
        let mut child = tokio::process::Command::new(exe)
            .arg(file)
            .arg(mode)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut line = String::new();
        tokio::time::timeout(
            Duration::from_secs(10),
            BufReader::new(child.stdout.take().unwrap()).read_line(&mut line),
        )
        .await
        .unwrap()
        .unwrap();
        (
            child,
            Server {
                id: format!("mcp:{}", Uuid::new_v4()),
                name: format!("HTTP fixture {mode}"),
                transport: if mode == "legacy" || mode == "cross-origin" {
                    "sse"
                } else {
                    "http"
                }
                .into(),
                url: line.trim().into(),
                command: String::new(),
                args: vec![],
            },
        )
    }
    struct SharedTestCredential(Arc<keyring::mock::MockCredential>);
    impl keyring::credential::CredentialApi for SharedTestCredential {
        fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
            keyring::credential::CredentialApi::set_secret(self.0.as_ref(), secret)
        }
        fn get_secret(&self) -> keyring::Result<Vec<u8>> {
            keyring::credential::CredentialApi::get_secret(self.0.as_ref())
        }
        fn delete_credential(&self) -> keyring::Result<()> {
            keyring::credential::CredentialApi::delete_credential(self.0.as_ref())
        }
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }

    fn service_with_fixture_credentials(root: &Path) -> Arc<Service> {
        let mut service = Service::open(root).unwrap();
        let credentials = Mutex::new(HashMap::<String, Arc<keyring::mock::MockCredential>>::new());
        Arc::get_mut(&mut service).unwrap().credential_factory = Some(Box::new(move |id| {
            let credential = credentials
                .lock()
                .map_err(|_| "Fixture credentials unavailable.")?
                .entry(id.to_owned())
                .or_default()
                .clone();
            Ok(keyring::Entry::new_with_credential(Box::new(
                SharedTestCredential(credential),
            )))
        }));
        service
    }

    #[test]
    fn fixture_credentials_persist_per_service_without_changing_the_native_default() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let a = service_with_fixture_credentials(first.path());
        let b = service_with_fixture_credentials(second.path());
        let id = format!("mcp:{}", Uuid::new_v4());
        a.credential(&id)
            .unwrap()
            .set_password("fixture-secret")
            .unwrap();
        assert_eq!(a.token(&id).unwrap(), "fixture-secret");
        assert_eq!(b.token(&id).unwrap(), "");
        a.credential(&id).unwrap().delete_credential().unwrap();
        assert_eq!(a.token(&id).unwrap(), "");
        assert!(Service::open(first.path())
            .unwrap()
            .credential_factory
            .is_none());
    }

    struct TestCredential(keyring::Entry);
    impl Drop for TestCredential {
        fn drop(&mut self) {
            let _ = self.0.delete_credential();
        }
    }
    #[tokio::test]
    async fn http_json_sse_and_legacy_sessions_redact_tokens_and_preserve_external_servers() {
        for mode in ["auth", "sse", "legacy"] {
            let (mut child, server) = http_fixture(mode).await;
            let root = tempfile::tempdir().unwrap();
            let service = service_with_fixture_credentials(root.path());
            let _credential = TestCredential(service.credential(&server.id).unwrap());
            service
                .save(server.clone(), Some("fixture-secret".into()))
                .await
                .unwrap();
            service.connect(&server.id).await.unwrap();
            let defs = service.definitions(false).await.unwrap();
            assert_eq!(defs.len(), 1);
            assert!(!serde_json::to_string(&defs)
                .unwrap()
                .contains("fixture-secret"));
            assert!(!fs::read_to_string(root.path().join("mcp.json"))
                .unwrap()
                .contains("fixture-secret"));
            let result = service
                .call(
                    defs[0]["function"]["name"].as_str().unwrap(),
                    json!({"text":"native-http-ok"}),
                    cancel(),
                    false,
                )
                .await
                .unwrap();
            assert!(result.to_string().contains("native-http-ok"));
            assert!(!result.to_string().contains("fixture-secret"));
            let views = serde_json::to_string(&service.views().await.unwrap()).unwrap();
            assert!(!views.contains("fixture-secret"));
            service.disconnect(&server.id).await.unwrap();
            assert!(child.try_wait().unwrap().is_none());
            service.shutdown();
            child.kill().await.unwrap();
        }
    }

    #[tokio::test]
    #[ignore = "Requires an unlocked native credential store; uses disposable MCP credentials"]
    async fn native_credential_store_retains_and_clears_mcp_tokens_without_plaintext_settings() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let server = Server {
            id: format!("mcp:{}", Uuid::new_v4()),
            name: "Native credential fixture".into(),
            transport: "http".into(),
            url: "http://127.0.0.1:1/mcp".into(),
            command: String::new(),
            args: vec![],
        };
        let _credential = TestCredential(service.credential(&server.id).unwrap());
        service
            .save(server.clone(), Some("native-fixture-secret".into()))
            .await
            .unwrap();
        assert_eq!(service.token(&server.id).unwrap(), "native-fixture-secret");
        assert!(!fs::read_to_string(root.path().join("mcp.json"))
            .unwrap()
            .contains("native-fixture-secret"));
        service
            .save(server.clone(), Some(String::new()))
            .await
            .unwrap();
        assert_eq!(service.token(&server.id).unwrap(), "");
    }
    #[tokio::test]
    async fn rejects_authentication_failures_and_cross_origin_sse_without_leaking_server_bodies() {
        for mode in ["reject", "cross-origin"] {
            let (mut child, server) = http_fixture(mode).await;
            let root = tempfile::tempdir().unwrap();
            let service = Service::open(root.path()).unwrap();
            service.save(server.clone(), None).await.unwrap();
            let error = service.connect(&server.id).await.err().unwrap();
            assert!(!error.contains("SECRET RESPONSE"));
            assert!(service.definitions(false).await.unwrap().is_empty());
            service.shutdown();
            child.kill().await.unwrap();
        }
    }
    #[tokio::test]
    async fn offline_policy_hides_and_blocks_remote_tools_and_save_failure_preserves_records() {
        let root = tempfile::tempdir().unwrap();
        let service = Service::open(root.path()).unwrap();
        let mut server = fixture("normal", None);
        service.save(server.clone(), None).await.unwrap();
        service.connect(&server.id).await.unwrap();
        let slot = service.slot(&server.id).unwrap();
        {
            let mut slot = slot.lock().await;
            let session = slot.as_mut().unwrap();
            session.server.transport = "http".into();
            session.server.url = "https://example.com/mcp".into();
        }
        let defs = service.definitions(false).await.unwrap();
        assert!(service.definitions(true).await.unwrap().is_empty());
        let name = defs[0]["function"]["name"].as_str().unwrap();
        assert!(service.preview(name, &json!({}), true).await.is_err());
        assert!(service.call(name, json!({}), cancel(), true).await.is_err());
        service.disconnect(&server.id).await.unwrap();
        let original = fs::read(root.path().join("mcp.json")).unwrap();
        fs::rename(root.path().join("mcp.json"), root.path().join("saved.json")).unwrap();
        fs::create_dir(root.path().join("mcp.json")).unwrap();
        server.name = "edited".into();
        assert!(service.save(server, None).await.is_err());
        assert_eq!(
            service.config().unwrap().servers[0].name,
            "Existing Personal MCP"
        );
        assert_eq!(fs::read(root.path().join("saved.json")).unwrap(), original);
        service.shutdown();
    }
}
