use serde::{Deserialize, Serialize};
use serde_json::Value;
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub duration_ms: u64,
    pub state: String,
    pub steps: Vec<Step>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unity: Option<UnityStatus>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityStatus {
    tier: String,
    paid_turns_used: u64,
    max_paid_turns: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub status: String,
    pub duration_ms: u64,
    #[serde(default)]
    pub result: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip)]
    started: u64,
}
pub struct Timeline {
    pub value: Activity,
    started: u64,
    previous_duration: u64,
    secrets: Vec<String>,
    tier: Option<String>,
    model: Option<String>,
}
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(crate) fn redact(text: &str, secrets: &[String], limit: usize) -> String {
    let mut text = text.to_owned();
    for key in secrets {
        if !key.is_empty() {
            text = text.replace(key, "[redacted]");
        }
    }
    for pattern in [
        r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)",
        r"\b(?:sk-or-v1|sk-proj|sk|gsk|nvapi|ghp|gho|ghs|github_pat|glpat)[-_][A-Za-z0-9_-]{12,}",
        r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{6,}",
        r#"(?i)\b(?:authorization|api[_-]?key|secret|token|password|passwd)\b["']?\s*[:=]\s*["']?[^\s"',;]{3,}"#,
    ] {
        text = regex::Regex::new(pattern)
            .unwrap()
            .replace_all(&text, "[redacted]")
            .into_owned();
    }
    text.replace('\0', "").chars().take(limit).collect()
}
impl Timeline {
    pub fn new(previous: Option<Activity>, secrets: Vec<String>) -> Self {
        let mut value = previous.unwrap_or_default();
        value.state = "working".into();
        let previous_duration = value.duration_ms;
        Self {
            previous_duration,
            value,
            started: now(),
            secrets,
            tier: None,
            model: None,
        }
    }
    fn close(&mut self, status: &str) {
        let time = now();
        for step in &mut self.value.steps {
            if step.status == "running" {
                step.status = status.into();
                step.duration_ms = time.saturating_sub(step.started);
            }
        }
    }
    fn push(&mut self, kind: &str, title: &str, status: &str) {
        if self.value.steps.len() >= 60 {
            self.value.steps.remove(0);
        }
        let time = now();
        self.value.steps.push(Step {
            id: cloudcode_core::Uuid::new_v4().to_string(),
            kind: kind.into(),
            title: redact(title, &self.secrets, 160),
            status: status.into(),
            duration_ms: 0,
            result: String::new(),
            tier: self.tier.clone(),
            model: self.model.clone(),
            started: time,
        });
    }
    pub fn event(&mut self, event: &Value) -> bool {
        let kind = event["kind"].as_str().unwrap_or("");
        match kind {
            "route" => {
                if let Some(tier @ ("Worker" | "Expert")) = event["tier"].as_str() {
                    self.tier = Some(tier.into());
                    self.model = None;
                    if let (Some(paid_turns_used), Some(max_paid_turns)) = (
                        event["paidTurnsUsed"].as_u64(),
                        event["maxPaidTurns"].as_u64(),
                    ) {
                        self.value.unity = Some(UnityStatus {
                            tier: tier.into(),
                            paid_turns_used,
                            max_paid_turns,
                        });
                    }
                }
                if let Some(model) = event["model"].as_str() {
                    self.model = Some(redact(model, &self.secrets, 120));
                    if let Some(step) = self
                        .value
                        .steps
                        .last_mut()
                        .filter(|step| step.kind == "thinking")
                    {
                        step.model = self.model.clone();
                    }
                }
                self.close("done");
                self.push(
                    "note",
                    event["text"].as_str().unwrap_or("Switching selected model"),
                    "done",
                );
            }
            "step" => {
                self.close("done");
                self.push("thinking", "Choosing the next action", "running");
            }
            "harness-continue" => {
                self.close("done");
                self.push("note", "Continuing unfinished work", "done");
            }
            "approval" => {
                self.close("done");
                self.push("note", "Waiting for your approval", "running");
            }
            "approval-closed" => self.close("done"),
            "tool-start" => {
                self.close("done");
                self.push(
                    "tool",
                    event["label"]
                        .as_str()
                        .or(event["tool"].as_str())
                        .unwrap_or("Running tool"),
                    "running",
                );
            }
            "tool-result" => {
                let status = if event["failed"] == true {
                    "failed"
                } else {
                    "done"
                };
                let result = redact(event["text"].as_str().unwrap_or(""), &self.secrets, 1000);
                if let Some(step) = self
                    .value
                    .steps
                    .iter_mut()
                    .rev()
                    .find(|s| s.kind == "tool" && s.status == "running")
                {
                    step.result = result;
                    step.status = status.into();
                    step.duration_ms = now().saturating_sub(step.started);
                } else {
                    self.close("done");
                    self.push(
                        "tool",
                        event["label"]
                            .as_str()
                            .or(event["tool"].as_str())
                            .unwrap_or("Tool result"),
                        status,
                    );
                    self.value.steps.last_mut().unwrap().result = result;
                }
            }
            "error" => {
                self.close("failed");
                self.push(
                    "note",
                    event["text"].as_str().unwrap_or("Task failed"),
                    "failed",
                );
            }
            "state" => {
                let state = event["state"].as_str().unwrap_or("");
                if ["completed", "failed", "cancelled", "interrupted"].contains(&state) {
                    self.finish(state);
                } else {
                    return false;
                }
            }
            "text" => {
                if self
                    .value
                    .steps
                    .iter()
                    .any(|s| s.kind == "thinking" && s.status == "running")
                {
                    self.close("done");
                } else {
                    return false;
                }
            }
            _ => return false,
        }
        self.value.duration_ms = self
            .previous_duration
            .saturating_add(now().saturating_sub(self.started));
        self.bound();
        true
    }
    fn bound(&mut self) {
        while self
            .value
            .steps
            .iter()
            .map(|s| s.title.len() + s.result.len())
            .sum::<usize>()
            > 48000
        {
            if let Some(step) = self.value.steps.iter_mut().find(|s| !s.result.is_empty()) {
                step.result.clear();
            } else {
                self.value.steps.remove(0);
            }
        }
    }
    pub fn snapshot(&self) -> Activity {
        let mut value = self.value.clone();
        if value.state == "working" {
            value.duration_ms = self
                .previous_duration
                .saturating_add(now().saturating_sub(self.started));
            for step in &mut value.steps {
                if step.status == "running" {
                    step.duration_ms = now().saturating_sub(step.started);
                }
            }
        }
        value
    }
    pub fn finish(&mut self, state: &str) {
        self.close(if state == "completed" {
            "done"
        } else if state == "failed" {
            "failed"
        } else {
            "cancelled"
        });
        self.value.state = state.into();
        self.value.duration_ms = self
            .previous_duration
            .saturating_add(now().saturating_sub(self.started));
        self.bound();
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn tool_states_are_bounded_redacted_and_reasoning_is_ignored() {
        let mut t = Timeline::new(None, vec!["known-secret".into()]);
        assert!(!t.event(&json!({"kind":"reasoning","text":"private thoughts"})));
        for _ in 0..80 {
            t.event(
                &json!({"kind":"tool-start","tool":"execute_command","label":"Run known-secret"}),
            );
            t.event(&json!({"kind":"tool-result","text":format!("token=abcdef {}","x".repeat(12000)),"failed":true}));
        }
        t.finish("cancelled");
        let data = serde_json::to_string(&t.value).unwrap();
        assert!(!data.contains("known-secret"));
        assert!(!data.contains("abcdef"));
        assert!(!data.contains("private thoughts"));
        assert!(t.value.steps.len() <= 60);
        assert!(
            t.value
                .steps
                .iter()
                .map(|s| s.title.len() + s.result.len())
                .sum::<usize>()
                <= 48000
        );
        assert!(t.value.steps.iter().all(|s| s.status != "running"));
        let restored: Activity = serde_json::from_str(&data).unwrap();
        assert_eq!(restored.state, "cancelled");
    }
}
