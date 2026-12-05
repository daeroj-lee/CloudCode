use crate::{
    execution::{Events, Result},
    providers::{self, Provider, Reply},
};
use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

// A skipped call is never a new Worker failure.
pub(crate) const ALL_ROUTES_COOLING: &str =
    "All selected Autoroute models are in retry cooldown. Wait briefly, then retry.";
const IDLE: Duration = Duration::from_secs(300);
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    #[serde(default)]
    pub first_responder_enabled: bool,
    #[serde(default)]
    pub first_responder_id: Option<Uuid>,
    pub provider_ids: Vec<Uuid>,
    pub local_only: bool,
    #[serde(default)]
    pub expert_provider_ids: Vec<Uuid>,
    #[serde(default = "default_budget")]
    pub max_escalations_per_task: u8,
    #[serde(default = "default_confirmation")]
    pub confirm_before_escalation: bool,
}
fn default_budget() -> u8 {
    3
}
fn default_confirmation() -> bool {
    true
}
impl Default for Config {
    fn default() -> Self {
        Self {
            first_responder_enabled: false,
            first_responder_id: None,
            provider_ids: Vec::new(),
            local_only: false,
            expert_provider_ids: Vec::new(),
            max_escalations_per_task: default_budget(),
            confirm_before_escalation: default_confirmation(),
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutionTier {
    LocalWorker,
    CloudExpert,
}

pub struct UnityRouterConfig {
    pub max_local_retries: u8,
    pub max_paid_turns: u8,
    pub local_only: bool,
}

impl Default for UnityRouterConfig {
    fn default() -> Self {
        Self {
            max_local_retries: 2,
            max_paid_turns: default_budget(),
            local_only: false,
        }
    }
}

pub struct UnityRouter {
    current_tier: ExecutionTier,
    consecutive_failures: u8,
    pub paid_turns_used: u8,
    pub config: UnityRouterConfig,
    reserved: bool,
}

impl UnityRouter {
    pub fn new(config: UnityRouterConfig, paid_turns_used: u8) -> Self {
        Self {
            current_tier: ExecutionTier::LocalWorker,
            consecutive_failures: 0,
            paid_turns_used,
            config,
            reserved: false,
        }
    }

    pub fn select_tier(
        &mut self,
        is_plan_mode: bool,
        user_forced_expert: bool,
    ) -> Result<ExecutionTier> {
        self.current_tier = ExecutionTier::LocalWorker;
        if self.config.local_only && user_forced_expert {
            return Err("Local-only mode blocks Unity Expert requests.".into());
        }
        if !self.config.local_only
            && (user_forced_expert
                || !is_plan_mode && self.consecutive_failures >= self.config.max_local_retries)
        {
            if self.paid_turns_used >= self.config.max_paid_turns {
                return Err("Unity Expert turn limit reached.".into());
            }
            self.current_tier = ExecutionTier::CloudExpert;
        }
        Ok(self.current_tier)
    }

    pub fn defer_expert(&mut self) {
        self.current_tier = ExecutionTier::LocalWorker;
        self.consecutive_failures = 0;
        self.reserved = false;
    }

    // Charge before dispatch so interruption or restart cannot restore a spent turn.
    pub fn reserve_expert_turn(&mut self) {
        debug_assert_eq!(self.current_tier, ExecutionTier::CloudExpert);
        if !self.reserved {
            self.paid_turns_used += 1;
            self.reserved = true;
        }
    }

    pub fn record_turn_result(&mut self, succeeded: bool) {
        if self.current_tier == ExecutionTier::CloudExpert {
            self.reserve_expert_turn();
        }
        if self.current_tier == ExecutionTier::CloudExpert || succeeded {
            self.defer_expert();
        } else {
            self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        }
    }
}

#[derive(Clone, Copy)]
pub enum Role {
    Worker,
    Expert,
}

pub const UNITY_PROVIDER_ID: Uuid = Uuid::from_u128(0xc10dc0de_0000_4000_8000_000000000001);
pub const UNITY_OFFLINE_PROVIDER_ID: Uuid = Uuid::from_u128(0xc10dc0de_0000_4000_8000_000000000002);

pub fn unity_provider(id: Uuid) -> Option<Provider> {
    let (name, model) = match id {
        UNITY_PROVIDER_ID => ("Unity", "auto/coding"),
        UNITY_OFFLINE_PROVIDER_ID => ("Unity Offline", "auto/offline"),
        _ => return None,
    };
    Some(Provider {
        id,
        name: name.into(),
        kind: "autoroute".into(),
        base_url: String::new(),
        model: model.into(),
    })
}
#[derive(Default)]
struct Health {
    verified: HashMap<String, Instant>,
    failed: HashMap<String, Instant>,
    last_use: Option<Instant>,
}
pub struct Router {
    config: Mutex<Config>,
    health: Mutex<Health>,
    path: PathBuf,
}
pub struct Candidate {
    pub provider: Provider,
    pub key: String,
}
impl Config {
    pub fn validate(&self, profiles: &[Provider]) -> Result<()> {
        if self.first_responder_enabled && self.first_responder_id.is_none() {
            return Err("Choose a local model before enabling the first-responder agent.".into());
        }
        if let Some(id) = self.first_responder_id {
            let responder = profiles
                .iter()
                .find(|p| p.id == id)
                .ok_or("The first-responder connection no longer exists.")?;
            responder.validate()?;
            if !local(responder) || responder.kind == "autoroute" {
                return Err("Choose a local saved model for the first responder.".into());
            }
        }
        let mut seen = HashSet::new();
        if self.max_escalations_per_task > 5 {
            return Err("Unity Agent allows at most five escalations per task.".into());
        }
        if self.provider_ids.len() + self.expert_provider_ids.len() > 12 {
            return Err("Autoroute supports at most 12 selected connections.".into());
        }
        for id in self.provider_ids.iter().chain(&self.expert_provider_ids) {
            if !seen.insert(*id) {
                return Err("Duplicate Autoroute connection.".into());
            }
            let p = profiles
                .iter()
                .find(|p| p.id == *id)
                .ok_or("An Autoroute connection no longer exists.")?;
            p.validate()?;
            if p.kind == "autoroute" || p.model.trim().is_empty() || p.model.starts_with("auto/") {
                return Err("Select a concrete model on each saved connection; routers cannot route to other routers.".into());
            }
        }
        Ok(())
    }
    pub fn candidates_for(
        &self,
        profiles: &[Provider],
        role: Role,
        offline: bool,
    ) -> Vec<Provider> {
        let ids = match role {
            Role::Worker => &self.provider_ids,
            Role::Expert => &self.expert_provider_ids,
        };
        ids.iter()
            .filter_map(|id| profiles.iter().find(|provider| provider.id == *id))
            .filter(|provider| !(offline || self.local_only) || local(provider))
            .cloned()
            .collect()
    }
}
pub fn local(p: &Provider) -> bool {
    if crate::cli::is_cli(&p.kind) {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(&p.base_url) else {
        return false;
    };
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    if host == "localhost" {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            ip.is_loopback()
                || ip.is_private()
                || (ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]))
        }
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00,
        _ => false,
    }
}
fn fingerprint(c: &Candidate) -> Result<String> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&c.provider).map_err(|_| "Invalid connection.")?);
    hash.update(c.key.as_bytes());
    Ok(format!("{:x}", hash.finalize()))
}
fn category(error: &str) -> &'static str {
    let error = error.to_ascii_lowercase();
    if error.contains("authentication")
        || error.contains("permission")
        || error.contains("credential")
        || error.contains("sign in")
        || error.contains("sign-in")
    {
        "authentication or permissions failed"
    } else if error.contains("404") || error.contains("not found") {
        "model unavailable"
    } else if error.contains("quota") || error.contains("rate limit") || error.contains("429") {
        "quota or rate limit reached"
    } else if error.contains("tool check") {
        "agent tool check failed"
    } else {
        "request failed or timed out"
    }
}
fn probe_tools() -> Value {
    json!([providers::tool(
        "cloudcode_probe",
        "Harmless capability check; no side effects.",
        json!({"value":{"type":"string","enum":["ok"]}}),
        &["value"]
    )])
}
fn probe_ok(reply: &Reply) -> bool {
    reply
        .calls
        .iter()
        .any(|c| c.name == "cloudcode_probe" && c.arguments["value"] == "ok")
}
// Translate only protocol fields; never carry UI metadata into a model request.
fn messages_for(messages: &[Value], ollama: bool) -> Result<Vec<Value>> {
    let mut names = HashMap::new();
    let mut result = Vec::new();
    for message in messages {
        let mut item = message.clone();
        if let Some(calls) = item.get_mut("tool_calls").and_then(Value::as_array_mut) {
            for call in calls {
                if let (Some(id), Some(name)) =
                    (call["id"].as_str(), call["function"]["name"].as_str())
                {
                    names.insert(id.to_owned(), name.to_owned());
                }
                let args = call["function"]["arguments"].clone();
                call["function"]["arguments"] = if ollama {
                    if let Some(text) = args.as_str() {
                        serde_json::from_str(text).map_err(|_| "Invalid tool history JSON.")?
                    } else {
                        args
                    }
                } else if args.is_string() {
                    args
                } else {
                    Value::String(args.to_string())
                };
            }
        }
        if ollama && item["role"] == "tool" {
            if let Some(name) = item["tool_call_id"].as_str().and_then(|id| names.get(id)) {
                item["tool_name"] = json!(name);
            }
        }
        result.push(item);
    }
    Ok(result)
}
impl Router {
    pub fn open(root: &Path) -> Result<Self> {
        let path = root.join("autoroute.json");
        let config = match fs::read(&path) {
            Ok(bytes) if bytes.len() <= 16384 => serde_json::from_slice(&bytes)
                .map_err(|_| "Invalid Autoroute settings; existing data was preserved.")?,
            Ok(_) => return Err("Autoroute settings exceed their size limit.".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Config::default(),
            Err(_) => return Err("Cannot read Autoroute settings.".into()),
        };
        Ok(Self {
            config: Mutex::new(config),
            health: Mutex::new(Health::default()),
            path,
        })
    }
    pub fn config(&self) -> Result<Config> {
        Ok(self
            .config
            .lock()
            .map_err(|_| "Autoroute settings unavailable.")?
            .clone())
    }
    pub fn save(&self, config: Config, profiles: &[Provider]) -> Result<()> {
        config.validate(profiles)?;
        let mut current = self
            .config
            .lock()
            .map_err(|_| "Autoroute settings unavailable.")?;
        let temp = self.path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        fs::write(
            &temp,
            serde_json::to_vec(&config).map_err(|_| "Invalid Autoroute settings.")?,
        )
        .map_err(|_| "Cannot save Autoroute settings.")?;
        if fs::rename(&temp, &self.path).is_err() {
            let _ = fs::remove_file(temp);
            return Err("Cannot replace Autoroute settings.".into());
        }
        *current = config;
        self.invalidate();
        Ok(())
    }
    pub fn invalidate(&self) {
        if let Ok(mut health) = self.health.lock() {
            *health = Health::default();
        }
    }
    pub fn candidates(&self, profiles: &[Provider], offline: bool) -> Result<Vec<Provider>> {
        let config = self.config()?;
        config.validate(profiles)?;
        let selected = config.candidates_for(profiles, Role::Worker, offline);
        if selected.is_empty() {
            return Err("No selected connections are eligible. Enable saved connections in Autoroute; local-only routing requires a local server address.".into());
        }
        Ok(selected)
    }
    fn health(&self) -> Result<std::sync::MutexGuard<'_, Health>> {
        let mut health = self
            .health
            .lock()
            .map_err(|_| "Autoroute health unavailable.")?;
        if health.last_use.is_some_and(|last| last.elapsed() >= IDLE) {
            *health = Health::default();
        }
        health.last_use = Some(Instant::now());
        health.verified.retain(|_, at| at.elapsed() < IDLE);
        health
            .failed
            .retain(|_, at| at.elapsed() < Duration::from_secs(30));
        Ok(health)
    }
    #[allow(clippy::too_many_arguments)]
    pub async fn generate(
        &self,
        candidates: Vec<Candidate>,
        messages: &[Value],
        tools: Value,
        cancel: Arc<AtomicBool>,
        emit: Events,
        probe: bool,
        root: PathBuf,
    ) -> Result<Reply> {
        self.generate_with_plan(
            candidates, messages, tools, cancel, emit, probe, root, false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn generate_with_plan(
        &self,
        candidates: Vec<Candidate>,
        messages: &[Value],
        tools: Value,
        cancel: Arc<AtomicBool>,
        emit: Events,
        probe: bool,
        root: PathBuf,
        local_plan: bool,
    ) -> Result<Reply> {
        let started = Instant::now();
        let deadline = started + Duration::from_secs(300);
        let mut failures = Vec::new();
        let mut attempted = false;
        for candidate in candidates {
            if cancel.load(Ordering::SeqCst) {
                return Err("Generation cancelled.".into());
            }
            if started.elapsed() > Duration::from_secs(300) {
                break;
            }
            let signature = fingerprint(&candidate)?;
            let (cooling, verified) = {
                let health = self.health()?;
                (
                    health.failed.contains_key(&signature),
                    health.verified.contains_key(&signature),
                )
            };
            if cooling && !probe {
                failures.push(format!("{}: retry cooldown", candidate.provider.name));
                continue;
            }
            attempted = true;
            emit(
                json!({"kind":"route","text":format!("Checking {} · {}",candidate.provider.name,candidate.provider.model)}),
            );
            let history = messages_for(messages, candidate.provider.kind == "ollama")?;
            let attempt = async {
                if !verified || probe {
                    let check = invoke(
                        &candidate,
                        &[json!({"role":"user","content":"Call cloudcode_probe exactly once with value ok. Do not answer in text."})],
                        probe_tools(),
                        cancel.clone(),
                        None,
                        true,
                        root.clone(),
                        deadline,
                        false,
                    ).await?;
                    if !probe_ok(&check) {
                        return Err("Agent tool check failed.".to_string());
                    }
                    self.health()?.verified.insert(signature.clone(), Instant::now());
                    if probe {
                        return Ok(check);
                    }
                }
                // Failed streams never expose partial text or executable tool calls.
                let reply = invoke(
                    &candidate,
                    &history,
                    tools.clone(),
                    cancel.clone(),
                    Some(&emit),
                    false,
                    root.clone(),
                    deadline,
                    local_plan && candidate.provider.kind == "ollama" && local(&candidate.provider),
                ).await?;
                if reply.content.trim().is_empty() && reply.calls.is_empty() {
                    return Err("Empty model response.".into());
                }
                if cancel.load(Ordering::SeqCst) {
                    return Err("Generation cancelled.".into());
                }
                emit(json!({"kind":"route","model":candidate.provider.model,"providerId":candidate.provider.id,"text":format!("Using {} · {}",candidate.provider.name,candidate.provider.model)}));
                if !reply.content.is_empty() {
                    emit(json!({"kind":"text","text":reply.content}));
                }
                Ok(reply)
            }.await;
            match attempt {
                Ok(reply) => {
                    self.health()?.failed.remove(&signature);
                    return Ok(reply);
                }
                Err(error) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err("Generation cancelled.".into());
                    }
                    if error.contains("tool arguments") || error.contains("JSON") {
                        return Err("The model returned invalid tool arguments.".into());
                    }
                    self.health()?.verified.remove(&signature);
                    self.health()?.failed.insert(signature, Instant::now());
                    let message = format!(
                        "{}: {}; trying the next selected connection",
                        candidate.provider.name,
                        category(&error)
                    );
                    emit(json!({"kind":"route","text":message}));
                    failures.push(format!("{}: {}", candidate.provider.name, category(&error)));
                }
            }
        }
        if !attempted && !failures.is_empty() {
            return Err(ALL_ROUTES_COOLING.into());
        }
        Err(format!("No selected Autoroute model is working. {}. Reconnect or retry the affected connection; no other providers were used.",failures.join("; ")))
    }
}
#[allow(clippy::too_many_arguments)]
async fn invoke(
    candidate: &Candidate,
    messages: &[Value],
    tools: Value,
    cancel: Arc<AtomicBool>,
    heartbeat: Option<&Events>,
    probe: bool,
    root: PathBuf,
    deadline: Instant,
    structured_plan: bool,
) -> Result<Reply> {
    let child = Arc::new(AtomicBool::new(false));
    if cancel.load(Ordering::SeqCst) {
        return Err("Generation cancelled.".into());
    }
    let future = async {
        if structured_plan {
            let wire = crate::image_attachments::wire(&root, messages, &candidate.provider.kind)?;
            return providers::structured_plan(
                &candidate.provider,
                &candidate.key,
                &wire,
                tools,
                child.clone(),
            )
            .await;
        }
        providers::generate(
            &candidate.provider,
            &candidate.key,
            messages,
            tools,
            child.clone(),
            Arc::new(|_| {}),
            probe,
            root,
        )
        .await
    };
    tokio::pin!(future);
    let start = Instant::now();
    let mut next_heartbeat = start + Duration::from_secs(5);
    loop {
        tokio::select! {
            result=&mut future=>return if cancel.load(Ordering::SeqCst) { Err("Generation cancelled.".into()) } else { result },
            _=tokio::time::sleep(Duration::from_millis(25))=>{
                if cancel.load(Ordering::SeqCst)||Instant::now()>=deadline||start.elapsed()>Duration::from_secs(if probe {45} else {120}) {
                    child.store(true,Ordering::SeqCst);
                    let _=future.await;
                    return Err(if cancel.load(Ordering::SeqCst){"Generation cancelled."}else{"Model request timed out."}.into());
                }
                if let Some(emit) = heartbeat.filter(|_| Instant::now() >= next_heartbeat) {
                    next_heartbeat += Duration::from_secs(5);
                    emit(json!({"kind":"route","text":format!(
                        "Waiting on {} · {} ({}s)…",
                        candidate.provider.name,candidate.provider.model,start.elapsed().as_secs()
                    )}));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unity_plan_is_local_and_offline_disallows_explicit_escalation() {
        let mut unity = UnityRouter::new(UnityRouterConfig::default(), 0);
        assert_eq!(
            unity.select_tier(true, false),
            Ok(ExecutionTier::LocalWorker)
        );
        unity.record_turn_result(false);
        unity.record_turn_result(false);
        assert_eq!(
            unity.select_tier(true, false),
            Ok(ExecutionTier::LocalWorker)
        );
        assert_eq!(
            unity.select_tier(true, true),
            Ok(ExecutionTier::CloudExpert)
        );
        unity.config.local_only = true;
        assert!(unity
            .select_tier(false, true)
            .unwrap_err()
            .contains("Local-only"));
        assert_eq!(
            unity.select_tier(false, false),
            Ok(ExecutionTier::LocalWorker)
        );
        assert_eq!(unity.paid_turns_used, 0);
    }

    #[test]
    fn unity_recovers_locally_and_charges_each_expert_turn_once() {
        let mut unity = UnityRouter::new(UnityRouterConfig::default(), 1);
        unity.config.max_paid_turns = 2;
        assert_eq!(
            unity.select_tier(false, false),
            Ok(ExecutionTier::LocalWorker)
        );
        unity.record_turn_result(false);
        assert_eq!(
            unity.select_tier(false, false),
            Ok(ExecutionTier::LocalWorker)
        );
        unity.record_turn_result(false);
        assert_eq!(
            unity.select_tier(false, false),
            Ok(ExecutionTier::CloudExpert)
        );
        unity.reserve_expert_turn();
        unity.record_turn_result(true);
        assert_eq!(unity.paid_turns_used, 2);
        assert_eq!(
            unity.select_tier(false, false),
            Ok(ExecutionTier::LocalWorker)
        );
        assert!(unity
            .select_tier(false, true)
            .unwrap_err()
            .contains("limit"));
        assert_eq!(
            unity.select_tier(true, false),
            Ok(ExecutionTier::LocalWorker)
        );
    }

    fn provider(name: &str, base: &str) -> Provider {
        Provider {
            id: Uuid::new_v4(),
            name: name.into(),
            kind: "compatible".into(),
            base_url: base.into(),
            model: "model".into(),
        }
    }
    #[test]
    fn explicit_membership_and_no_recursive_router() {
        let a = provider("Personal AI", "https://example.com/v1");
        let b = provider("Work AI", "https://example.org/v1");
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        assert!(router.candidates(&[a.clone(), b.clone()], false).is_err());
        router
            .save(
                Config {
                    provider_ids: vec![b.id],
                    local_only: false,
                    ..Default::default()
                },
                &[a.clone(), b.clone()],
            )
            .unwrap();
        assert_eq!(
            router.candidates(&[a.clone(), b.clone()], false).unwrap()[0].id,
            b.id
        );
        assert!(router
            .save(
                Config {
                    provider_ids: vec![a.id, a.id],
                    local_only: false,
                    ..Default::default()
                },
                &[a.clone()]
            )
            .is_err());
        let mut recursive = a.clone();
        recursive.model = "auto/coding".into();
        assert!(Config {
            provider_ids: vec![a.id],
            local_only: false,
            ..Default::default()
        }
        .validate(&[recursive])
        .is_err());
        assert!(router.candidates(&[a], false).is_err());
    }
    #[test]
    fn local_policy_excludes_cloud_and_cli() {
        assert!(local(&provider("loopback", "http://127.0.0.1:11434")));
        assert!(local(&provider("mini", "http://100.80.10.1:11434")));
        assert!(local(&provider("ipv6", "http://[::1]:11434")));
        assert!(!local(&provider("cloud", "https://api.example.com")));
        let mut cli = provider("CLI", "http://localhost");
        cli.kind = "codex".into();
        assert!(!local(&cli));
    }
    #[test]
    fn protocol_history_and_idle_expiry() {
        let history = json!([{"role":"assistant","tool_calls":[{"id":"one","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"a\"}"}}]},{"role":"tool","tool_call_id":"one","content":"result"}]);
        let ollama = messages_for(history.as_array().unwrap(), true).unwrap();
        assert_eq!(
            ollama[0]["tool_calls"][0]["function"]["arguments"]["path"],
            "a"
        );
        assert_eq!(ollama[1]["tool_name"], "read_file");
        let compatible = messages_for(&ollama, false).unwrap();
        assert!(compatible[0]["tool_calls"][0]["function"]["arguments"].is_string());
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        {
            let mut h = router.health().unwrap();
            h.last_use = Some(Instant::now() - IDLE);
            h.verified.insert("stale".into(), Instant::now());
        }
        assert!(router.health().unwrap().verified.is_empty());
    }
    fn server(
        fail: bool,
        expected: usize,
    ) -> (String, Arc<Mutex<Vec<Value>>>, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let copy = requests.clone();
        let thread = std::thread::spawn(move || {
            for _ in 0..expected {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut byte = [0];
                while !bytes.ends_with(b"\r\n\r\n") {
                    stream.read_exact(&mut byte).unwrap();
                    bytes.push(byte[0]);
                }
                let headers = String::from_utf8(bytes).unwrap();
                assert!(
                    headers.to_ascii_lowercase().contains(if fail {
                        "authorization: bearer secret-a"
                    } else {
                        "authorization: bearer secret-b"
                    }),
                    "The request used the wrong profile credential"
                );
                let size = headers
                    .lines()
                    .find_map(|line| {
                        line.to_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|v| v.trim().parse::<usize>().ok())
                    })
                    .unwrap();
                let mut body = vec![0; size];
                stream.read_exact(&mut body).unwrap();
                copy.lock()
                    .unwrap()
                    .push(serde_json::from_slice(&body).unwrap());
                let body = if fail {
                    "unavailable".to_owned()
                } else {
                    format!(
                        "data: {}\n\ndata: [DONE]\n\n",
                        json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"probe","type":"function","function":{"name":"cloudcode_probe","arguments":"{\"value\":\"ok\"}"}}]},"finish_reason":"tool_calls"}]})
                    )
                };
                write!(stream,"HTTP/1.1 {}\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",if fail {"404 Not Found"} else {"200 OK"},body.len(),body).unwrap();
            }
        });
        (format!("http://{address}/v1"), requests, thread)
    }
    #[tokio::test]
    async fn failing_model_falls_back_only_after_capability_check() {
        let (a, requests_a, ta) = server(true, 1);
        let (b, requests_b, tb) = server(false, 2);
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let copy = events.clone();
        let reply = router
            .generate(
                vec![
                    Candidate {
                        provider: provider("broken", &a),
                        key: "secret-a".into(),
                    },
                    Candidate {
                        provider: provider("working", &b),
                        key: "secret-b".into(),
                    },
                ],
                &[json!({"role":"user","content":"PRIVATE TASK"})],
                probe_tools(),
                Arc::new(AtomicBool::new(false)),
                Arc::new(move |v| copy.lock().unwrap().push(v)),
                false,
                dir.path().into(),
            )
            .await
            .unwrap();
        assert!(probe_ok(&reply));
        ta.join().unwrap();
        tb.join().unwrap();
        assert!(!requests_a.lock().unwrap()[0]
            .to_string()
            .contains("PRIVATE TASK"));
        let b = requests_b.lock().unwrap();
        assert!(!b[0].to_string().contains("PRIVATE TASK"));
        assert!(b[1].to_string().contains("PRIVATE TASK"));
        let e = events.lock().unwrap();
        assert!(e
            .iter()
            .any(|v| v["text"].as_str().unwrap_or("").contains("next selected")));
        assert!(!serde_json::to_string(&*e).unwrap().contains("secret-"));
    }
    #[tokio::test]
    async fn cancellation_does_not_contact_any_provider() {
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        let result = router
            .generate(
                vec![Candidate {
                    provider: provider("unused", "http://127.0.0.1:1"),
                    key: String::new(),
                }],
                &[],
                probe_tools(),
                Arc::new(AtomicBool::new(true)),
                Arc::new(|_| {}),
                false,
                dir.path().into(),
            )
            .await;
        assert!(result.err().unwrap().contains("cancelled"));
    }
    fn scripted(responses: Vec<(u16, String)>) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let thread = std::thread::spawn(move || {
            for (status, body) in responses {
                let start = Instant::now();
                let mut stream = loop {
                    match listener.accept() {
                        Ok((s, _)) => break s,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(
                                start.elapsed() < Duration::from_secs(10),
                                "Expected model request did not arrive"
                            );
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(e) => panic!("{e}"),
                    }
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut headers = Vec::new();
                let mut b = [0];
                while !headers.ends_with(b"\r\n\r\n") {
                    stream.read_exact(&mut b).unwrap();
                    headers.push(b[0]);
                }
                let headers = String::from_utf8(headers).unwrap();
                let size = headers
                    .lines()
                    .find_map(|line| {
                        line.to_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|n| n.trim().parse::<usize>().ok())
                    })
                    .unwrap();
                stream.read_exact(&mut vec![0; size]).unwrap();
                let _=write!(stream,"HTTP/1.1 {status} Test\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
            }
        });
        (format!("http://{addr}/v1"), thread)
    }
    fn good() -> String {
        format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"ok","function":{"name":"cloudcode_probe","arguments":"{\"value\":\"ok\"}"}}]}}]})
        )
    }
    #[tokio::test]
    async fn auth_rate_limit_server_and_chat_only_failures_are_bounded_and_redacted() {
        let mut candidates = Vec::new();
        let mut threads = Vec::new();
        for status in [401, 403, 429, 500] {
            let (base, thread) = scripted(vec![(status, "secret-body-must-not-leak".into())]);
            threads.push(thread);
            candidates.push(Candidate {
                provider: provider(&format!("status-{status}"), &base),
                key: String::new(),
            });
        }
        let (base, thread) = scripted(vec![(
            200,
            "data: {\"choices\":[{\"delta\":{\"content\":\"chat only\"}}]}\n\ndata: [DONE]\n\n"
                .into(),
        )]);
        threads.push(thread);
        candidates.push(Candidate {
            provider: provider("chat-only", &base),
            key: String::new(),
        });
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        let error = router
            .generate(
                candidates,
                &[],
                probe_tools(),
                Arc::new(AtomicBool::new(false)),
                Arc::new(|_| {}),
                false,
                dir.path().into(),
            )
            .await
            .err()
            .unwrap();
        for t in threads {
            t.join().unwrap();
        }
        assert!(error.contains("authentication"));
        assert!(error.contains("quota"));
        assert!(error.contains("tool check"));
        assert!(!error.contains("secret-body"));
    }
    #[tokio::test]
    async fn incomplete_stream_is_discarded_before_fallback_and_failed_model_cools_down() {
        let partial =
            "data: {\"choices\":[{\"delta\":{\"content\":\"DISCARD THIS\"}}]}\n\n".to_owned();
        let (a, ta) = scripted(vec![(200, good()), (200, partial)]);
        let (b, tb) = scripted(vec![(200, good()), (200, good()), (200, good())]);
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let copied = events.clone();
        let emit: Events = Arc::new(move |v| copied.lock().unwrap().push(v));
        let pa = provider("partial", &a);
        let pb = provider("good", &b);
        for _ in 0..2 {
            assert!(router
                .generate(
                    vec![
                        Candidate {
                            provider: pa.clone(),
                            key: String::new()
                        },
                        Candidate {
                            provider: pb.clone(),
                            key: String::new()
                        }
                    ],
                    &[json!({"role":"user","content":"harmless"})],
                    probe_tools(),
                    Arc::new(AtomicBool::new(false)),
                    emit.clone(),
                    false,
                    dir.path().into()
                )
                .await
                .is_ok());
        }
        ta.join().unwrap();
        tb.join().unwrap();
        assert!(!serde_json::to_string(&*events.lock().unwrap())
            .unwrap()
            .contains("DISCARD THIS"));
    }
    #[tokio::test]
    async fn cancellation_during_request_never_reaches_next_connection() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let a = format!("http://{}/v1", listener.local_addr().unwrap());
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let c = cancel.clone();
        let ta = std::thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            c.store(true, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(150));
        });
        let emit: Events = Arc::new(|_| {});
        let result = router
            .generate(
                vec![
                    Candidate {
                        provider: provider("cancelled", &a),
                        key: String::new(),
                    },
                    Candidate {
                        provider: provider("must-not-call", "http://127.0.0.1:1"),
                        key: String::new(),
                    },
                ],
                &[],
                probe_tools(),
                cancel,
                emit,
                false,
                dir.path().into(),
            )
            .await;
        assert!(result.err().unwrap().contains("cancelled"));
        ta.join().unwrap();
    }
    #[test]
    fn settings_persist_without_credentials_and_bad_records_are_preserved() {
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        let p = provider("one", "https://example.com");
        router
            .save(
                Config {
                    provider_ids: vec![p.id],
                    local_only: true,
                    ..Default::default()
                },
                &[p.clone()],
            )
            .unwrap();
        let reopened = Router::open(dir.path()).unwrap();
        assert_eq!(reopened.config().unwrap().provider_ids, vec![p.id]);
        assert!(reopened.candidates(&[p], false).is_err());
        fs::write(dir.path().join("autoroute.json"), "invalid").unwrap();
        assert!(Router::open(dir.path()).is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join("autoroute.json")).unwrap(),
            "invalid"
        );
    }
    async fn live_route(name: &str, model: Option<&str>) {
        let root = PathBuf::from(std::env::var_os("APPDATA").unwrap())
            .join("org.cloudcode.rust.preview/profile-v1")
            .canonicalize()
            .unwrap();
        let saved: Vec<Provider> =
            serde_json::from_slice(&fs::read(root.join("providers.json")).unwrap()).unwrap();
        let mut p = saved
            .into_iter()
            .find(|p| p.name == name)
            .expect("Save the connected provider before this opt-in test");
        let namespace = format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()));
        let key = keyring::Entry::new(
            &format!("CloudCode.RustPreview.{}", &namespace[..16]),
            &p.id.to_string(),
        )
        .unwrap()
        .get_password()
        .unwrap_or_default();
        if let Some(model) = model {
            assert!(
                providers::models(&p, &key)
                    .await
                    .unwrap()
                    .iter()
                    .any(|m| m == model),
                "Chosen test model is absent from this connected account"
            );
            p.model = model.into();
        }
        let mut missing = p.clone();
        missing.model = format!("cloudcode-missing-{}", Uuid::new_v4());
        let dir = tempfile::tempdir().unwrap();
        let router = Router::open(dir.path()).unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let copy = events.clone();
        let reply=router.generate(vec![Candidate{provider:missing,key:key.clone()},Candidate{provider:p.clone(),key}],&[json!({"role":"user","content":"Call read_file with path probe.txt exactly once. No text."})],json!([providers::tool("read_file","Read a harmless fixture",json!({"path":{"type":"string","enum":["probe.txt"]}}),&["path"])]),Arc::new(AtomicBool::new(false)),Arc::new(move|v|copy.lock().unwrap().push(v)),false,dir.path().into()).await.expect("Connected route/tool inference failed");
        assert_eq!(reply.calls.len(), 1);
        assert_eq!(reply.calls[0].name, "read_file");
        assert_eq!(reply.calls[0].arguments["path"], "probe.txt");
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|v| v["text"].as_str().unwrap_or("").contains("next selected")));
        let messages = vec![
            json!({"role":"user","content":"Read the fixture and report its exact content."}),
            json!({"role":"assistant","content":reply.content,"tool_calls":[{"id":reply.calls[0].id,"type":"function","function":{"name":"read_file","arguments":"{\"path\":\"probe.txt\"}"}}]}),
            json!({"role":"tool","tool_call_id":reply.calls[0].id,"content":"native-autoroute-fixture-ok"}),
        ];
        let namespace = format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()));
        let key = keyring::Entry::new(
            &format!("CloudCode.RustPreview.{}", &namespace[..16]),
            &p.id.to_string(),
        )
        .unwrap()
        .get_password()
        .unwrap_or_default();
        let final_reply = router
            .generate(
                vec![Candidate { provider: p, key }],
                &messages,
                json!([]),
                Arc::new(AtomicBool::new(false)),
                Arc::new(|_| {}),
                false,
                dir.path().into(),
            )
            .await
            .expect("Follow-up route inference failed");
        assert!(
            final_reply.content.contains("native-autoroute-fixture-ok"),
            "Model did not use actual fixture output"
        );
        eprintln!("Connected live route passed: {name}; unavailable-model fallback, tool call, and follow-up response");
    }
    #[tokio::test]
    #[ignore = "Uses the saved Ollama connection; does not change user data"]
    async fn live_autoroute_ollama() {
        live_route("Imported Ollama", None).await;
    }
    #[tokio::test]
    #[ignore = "Uses the saved Groq account and catalog-verified model; does not change user data"]
    async fn live_autoroute_groq() {
        live_route("Imported Groq", Some("openai/gpt-oss-20b")).await;
    }
}

#[cfg(test)]
mod unity_tests {
    use super::*;

    #[test]
    fn offline_never_selects_a_cloud_expert() {
        let cloud = Provider {
            id: Uuid::new_v4(),
            name: "Cloud".into(),
            kind: "compatible".into(),
            base_url: "https://expert.example/v1".into(),
            model: "expert".into(),
        };
        let config = Config {
            expert_provider_ids: vec![cloud.id],
            ..Config::default()
        };
        assert_eq!(
            config
                .candidates_for(std::slice::from_ref(&cloud), Role::Expert, false)
                .len(),
            1
        );
        assert!(config
            .candidates_for(std::slice::from_ref(&cloud), Role::Worker, false)
            .is_empty());
        assert!(config
            .candidates_for(std::slice::from_ref(&cloud), Role::Expert, true)
            .is_empty());
        assert!(Config {
            local_only: true,
            ..config
        }
        .candidates_for(&[cloud], Role::Expert, false)
        .is_empty());
    }

    #[test]
    fn legacy_configuration_defaults_to_worker_only_and_requires_consent() {
        let config: Config =
            serde_json::from_value(json!({"providerIds":[],"localOnly":false})).unwrap();
        assert!(config.expert_provider_ids.is_empty());
        assert_eq!(config.max_escalations_per_task, 3);
        assert!(config.confirm_before_escalation);
        assert!(Config {
            max_escalations_per_task: 6,
            ..config
        }
        .validate(&[])
        .is_err());
    }
}
