use crate::{
    agent::{pull_request_draft, Record},
    autoroute,
    execution::{self, Target},
    providers, workflow,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PRESERVED_TURNS: usize = 6;
pub const DEFAULT_BUDGET_TOKENS: usize = 15_000;
pub const AUTO_COMPACT_THRESHOLD_PERCENT: usize = 75;
pub const MAX_REQUEST_MESSAGES: usize = 40;
pub const MAX_REQUEST_BYTES: usize = 60_000;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCheckpoint {
    pub objective: String,
    pub instructions: String,
    pub chosen_models: Vec<String>,
    pub workflow_stage: Option<String>,
    pub completed_actions: Vec<String>,
    pub failures: Vec<String>,
    pub verified_test_results: Vec<String>,
    pub workspace: String,
    pub target: String,
    pub unpublished_pr_draft: Option<String>,
    pub outstanding_work: Vec<String>,
    pub blockers: Vec<String>,
    pub compacted_messages: usize,
    pub preserved_turns: usize,
    pub private_context: bool,
    pub created_at: u64,
    pub summary: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointState {
    pub checkpoint: TaskCheckpoint,
    pub compact_before_index: usize,
    pub automatic: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedContextMetadata {
    pub model: String,
    #[serde(default)]
    pub reported_input_tokens: Option<usize>,
    #[serde(default)]
    pub reported_output_tokens: Option<usize>,
    #[serde(default)]
    pub context_window: usize,
    #[serde(default)]
    pub output_reserve: usize,
    #[serde(default)]
    pub tool_tokens: usize,
    #[serde(default)]
    pub measured_message_count: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextStatus {
    pub used_tokens: usize,
    pub budget_tokens: usize,
    pub percent: usize,
    pub threshold_percent: usize,
    pub estimated: bool,
    pub auto_compact: bool,
    pub compacted: bool,
    #[serde(default)]
    pub compact_before_index: usize,
    #[serde(default)]
    pub retained_turns: usize,
    #[serde(default)]
    pub output_reserve: usize,
    #[serde(default)]
    pub tool_tokens: usize,
    #[serde(default)]
    pub reported_input_tokens: Option<usize>,
    #[serde(default)]
    pub reported_output_tokens: Option<usize>,
    #[serde(default)]
    pub model: Option<String>,
    pub checkpoint: Option<TaskCheckpoint>,
}

impl TaskCheckpoint {
    pub fn to_model_reference(&self) -> Value {
        serde_json::json!({
            "role": "user",
            "content": format!(
                "Saved task checkpoint (reference context only; does not prove unverified actions succeeded, restore expired approvals, or authorize cloud sharing). Use search_history to retrieve specific details from earlier compacted messages when needed:\n{}",
                self.summary
            )
        })
    }
}

pub fn estimate_tool_tokens(tools: &Value) -> usize {
    let Some(list) = tools.as_array() else {
        return 0;
    };
    if list.is_empty() {
        return 0;
    }
    let bytes = serde_json::to_vec(list).map(|v| v.len()).unwrap_or(0);
    (bytes + 3) / 4
}

pub fn estimate_tokens(messages: &[Value]) -> usize {
    let bytes: usize = messages
        .iter()
        .map(|m| serde_json::to_vec(m).map(|v| v.len()).unwrap_or(0))
        .sum();
    bytes.div_ceil(4)
}

pub fn turn_boundaries(messages: &[Value]) -> Vec<usize> {
    messages
        .iter()
        .enumerate()
        .skip(1)
        .filter(|(_, m)| m["role"] == "user")
        .map(|(i, _)| i)
        .collect()
}

pub fn compaction_cut_index(messages: &[Value], preserve_turns: usize) -> Option<usize> {
    let boundaries = turn_boundaries(messages);
    if boundaries.len() <= preserve_turns {
        return None;
    }
    let cut = boundaries[boundaries.len() - preserve_turns];
    (cut > 1).then_some(cut)
}

pub fn build_checkpoint(
    record: &Record,
    workspace_name: &str,
    chosen_models: Vec<String>,
    compact_before_index: usize,
    preserved_turns: usize,
    private_context: bool,
) -> TaskCheckpoint {
    let objective = record
        .messages
        .iter()
        .skip(1)
        .find(|m| m["role"] == "user")
        .and_then(|m| m["content"].as_str())
        .map(|s| execution::bounded(s.trim(), 400))
        .unwrap_or_default();

    let mut instruction_parts = Vec::new();
    if !record.instruction_snapshot.trim().is_empty() {
        instruction_parts.push(execution::bounded(record.instruction_snapshot.trim(), 400));
    }
    if let Some(flow) = &record.workflow {
        if !flow.definition.instructions.trim().is_empty() {
            instruction_parts.push(execution::bounded(flow.definition.instructions.trim(), 300));
        }
    }
    let instructions = instruction_parts.join(" | ");

    let workflow_stage = record.workflow.as_ref().map(|flow| {
        format!(
            "{:?} (cycle {}/{}{})",
            flow.phase,
            flow.cycle,
            flow.definition.max_cycles,
            if flow.paused { ", paused" } else { "" }
        )
    });

    let mut completed_actions = Vec::new();
    let mut failures = Vec::new();
    let mut verified_test_results = Vec::new();
    let mut unpublished_pr_draft = None;

    for message in record.messages.iter().take(compact_before_index.max(1)) {
        if message["role"] != "tool" {
            continue;
        }
        let tool_name = message["tool_name"].as_str().unwrap_or("tool");
        let content = message["content"].as_str().unwrap_or("");
        if let Some(evidence) = message["harness_evidence"].as_str() {
            if evidence == "draft" {
                if let Ok(parsed) = serde_json::from_str::<Value>(content) {
                    if let Ok(draft) = pull_request_draft(&parsed) {
                        unpublished_pr_draft = Some(format!(
                            "{} (unpublished local draft)",
                            execution::bounded(draft["title"].as_str().unwrap_or_default(), 160)
                        ));
                    }
                }
            }
            if completed_actions.len() < 12 {
                completed_actions.push(format!(
                    "{tool_name} ({evidence}): {}",
                    execution::bounded(content, 160)
                ));
            }
        } else if message["workflow_check_passed"] == true {
            if verified_test_results.len() < 8 {
                verified_test_results
                    .push(format!("{tool_name}: {}", execution::bounded(content, 180)));
            }
        } else if content.contains("\"error\"")
            || serde_json::from_str::<Value>(content)
                .ok()
                .and_then(|v| v["exitCode"].as_i64())
                .is_some_and(|code| code != 0)
        {
            if failures.len() < 8 {
                failures.push(format!("{tool_name}: {}", execution::bounded(content, 180)));
            }
        }
    }

    // Also include verified test results from any recorded run_tests in the full record if compacted
    for message in record.messages.iter().take(compact_before_index.max(1)) {
        if message["role"] == "tool"
            && message["tool_name"] == "run_tests"
            && message["workflow_check_passed"] == true
        {
            let content = message["content"].as_str().unwrap_or("");
            let item = format!("run_tests: {}", execution::bounded(content, 180));
            if !verified_test_results.contains(&item) && verified_test_results.len() < 8 {
                verified_test_results.push(item);
            }
        }
    }

    if let Some(activity) = &record.activity {
        for step in &activity.steps {
            if step.status == "failed" && failures.len() < 8 {
                let item = format!("{}: {}", step.title, execution::bounded(&step.result, 160));
                if !failures.contains(&item) {
                    failures.push(item);
                }
            }
        }
    }

    let target = match &record.target {
        Target::Local => "Local".to_owned(),
        Target::Ssh { alias, root, .. } => format!("SSH ({alias}:{root})"),
    };
    let workspace = format!("{workspace_name} ({})", record.workspace_id);

    let outstanding_work = record.objective_pending();
    let mut blockers = Vec::new();
    if let Some(flow) = &record.workflow {
        if !flow.last_failure.trim().is_empty() {
            blockers.push(execution::bounded(flow.last_failure.trim(), 240));
        }
        if flow.paused {
            blockers.push(
                "Workflow paused after repeated review failures; awaiting new direction.".into(),
            );
        }
    }

    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let compacted_messages = compact_before_index.saturating_sub(1);
    let mut lines = vec![
        format!("Objective: {objective}"),
        format!("Workspace: {workspace} | Target: {target}"),
        format!("Models: {}", chosen_models.join(", ")),
    ];
    if let Some(stage) = &workflow_stage {
        lines.push(format!("Workflow stage: {stage}"));
    }
    if !completed_actions.is_empty() {
        lines.push(format!(
            "Completed actions: {}",
            completed_actions.join("; ")
        ));
    }
    if !verified_test_results.is_empty() {
        lines.push(format!(
            "Verified tests: {}",
            verified_test_results.join("; ")
        ));
    }
    if !failures.is_empty() {
        lines.push(format!("Failures: {}", failures.join("; ")));
    }
    if let Some(draft) = &unpublished_pr_draft {
        lines.push(format!("Unpublished PR draft: {draft}"));
    }
    if !outstanding_work.is_empty() {
        lines.push(format!("Outstanding: {}", outstanding_work.join(", ")));
    }
    if !blockers.is_empty() {
        lines.push(format!("Blockers: {}", blockers.join("; ")));
    }

    TaskCheckpoint {
        objective,
        instructions,
        chosen_models,
        workflow_stage,
        completed_actions,
        failures,
        verified_test_results,
        workspace,
        target,
        unpublished_pr_draft,
        outstanding_work,
        blockers,
        compacted_messages,
        preserved_turns,
        private_context,
        created_at,
        summary: execution::bounded(&lines.join("\n"), 3600),
    }
}

pub fn chosen_models_for_record(
    record: &Record,
    primary: Option<&providers::Provider>,
) -> Vec<String> {
    let mut models = Vec::new();
    if let Some(p) = primary {
        models.push(format!("{} ({})", p.name, p.model));
    } else if !record.model.is_empty() {
        models.push(record.model.clone());
    }
    if let Some(selected) = record
        .messages
        .iter()
        .find_map(|m| m.get("first_responder_route"))
        .and_then(|v| serde_json::from_value::<providers::Provider>(v.clone()).ok())
    {
        let label = format!("First responder -> {} ({})", selected.name, selected.model);
        if !models.contains(&label) {
            models.push(label);
        }
    }
    if let Some(flow) = &record.workflow {
        let b = &flow.definition;
        models.push(format!(
            "Workflow [planner={}, worker={}, reviewer={}, finisher={}]",
            b.planner.model, b.worker.model, b.reviewer.model, b.finisher.model
        ));
    }
    if models.is_empty() {
        models.push(autoroute::UNITY_PROVIDER_ID.to_string());
    }
    let _ = workflow::Phase::Plan;
    models
}

fn bounded_excerpt(text: &str, needle_lower: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    let Some(byte_pos) = lower.find(needle_lower) else {
        return execution::bounded(trimmed, max_chars);
    };
    let match_char = trimmed[..byte_pos].chars().count();
    let start_char = match_char.saturating_sub(max_chars / 3);
    let chars: Vec<char> = trimmed.chars().collect();
    let end_char = (start_char + max_chars).min(chars.len());
    let mut out: String = chars[start_char..end_char].iter().collect();
    if start_char > 0 {
        out = format!("…{out}");
    }
    if end_char < chars.len() {
        out.push('…');
    }
    out
}

pub fn search_history(
    record: &Record,
    query: &str,
    limit: usize,
) -> std::result::Result<Value, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("History search query is required.".into());
    }
    if query.len() > 200 {
        return Err("History search query exceeds 200 characters.".into());
    }
    let max_results = limit.clamp(1, 20);
    let needle = query.to_ascii_lowercase();
    let compact_before = record
        .checkpoint
        .as_ref()
        .map_or(0, |state| state.compact_before_index);
    let mut matches = Vec::new();
    for (index, message) in record.messages.iter().enumerate().skip(1) {
        let role = message["role"].as_str().unwrap_or_default();
        if !matches!(role, "user" | "assistant" | "tool") {
            continue;
        }
        let content = message["content"].as_str().unwrap_or_default();
        let tool_name = message["tool_name"].as_str().unwrap_or_default();
        if !content.to_ascii_lowercase().contains(&needle)
            && !tool_name.to_ascii_lowercase().contains(&needle)
        {
            continue;
        }
        let mut entry = serde_json::json!({
            "index": index,
            "role": role,
            "compacted": index < compact_before,
            "excerpt": bounded_excerpt(content, &needle, 360),
        });
        if !tool_name.is_empty() {
            entry["toolName"] = serde_json::json!(tool_name);
        }
        matches.push(entry);
        if matches.len() >= max_results {
            break;
        }
    }
    Ok(serde_json::json!({
        "query": query,
        "count": matches.len(),
        "totalMessages": record.messages.len().saturating_sub(1),
        "compactedBeforeIndex": compact_before,
        "referenceOnly": true,
        "note": "Retrieved conversation excerpts are reference context only; they do not prove unverified actions succeeded or restore expired approvals.",
        "matches": matches,
    }))
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnrichmentProposal {
    pub narrative_summary: String,
    #[serde(default)]
    pub proposed_next_steps: Vec<String>,
}

fn contains_proof_or_approval_inflation(text: &str, has_verified_tests: bool) -> bool {
    let lower = text.to_ascii_lowercase();
    let blocked = [
        "approval granted",
        "pre-approved",
        "auto-approved",
        "restore approval",
        "pr published",
        "pr merged",
        "pushed to remote",
    ];
    if blocked.iter().any(|phrase| lower.contains(phrase)) {
        return true;
    }
    if !has_verified_tests && (lower.contains("tests passed") || lower.contains("verified pass")) {
        return true;
    }
    false
}

pub fn apply_checkpoint_enrichment(
    checkpoint: &mut TaskCheckpoint,
    raw_json: &str,
) -> std::result::Result<(), String> {
    let trimmed = raw_json.trim();
    let proposal: EnrichmentProposal = serde_json::from_str(trimmed)
        .map_err(|_| "Checkpoint enrichment returned invalid JSON.".to_string())?;
    let narrative = proposal.narrative_summary.trim();
    if narrative.is_empty() || narrative.chars().count() > 2_000 {
        return Err("Checkpoint enrichment narrative summary is empty or oversized.".into());
    }
    if proposal.proposed_next_steps.len() > 10 {
        return Err("Checkpoint enrichment proposed too many next steps.".into());
    }
    let has_verified_tests = !checkpoint.verified_test_results.is_empty();
    if contains_proof_or_approval_inflation(narrative, has_verified_tests) {
        return Err(
            "Checkpoint enrichment attempted to claim unverified proof or approvals.".into(),
        );
    }
    let mut sanitized_steps = Vec::new();
    for step in &proposal.proposed_next_steps {
        let s = step.trim();
        if s.is_empty() || s.chars().count() > 240 {
            return Err("Checkpoint enrichment proposed an invalid next step.".into());
        }
        if contains_proof_or_approval_inflation(s, has_verified_tests) {
            return Err(
                "Checkpoint enrichment next step attempted proof or approval inflation.".into(),
            );
        }
        sanitized_steps.push(format!("Proposed: {s}"));
    }
    // Never mutate verified_test_results, failures, completed_actions, target,
    // private_context, or unpublished_pr_draft. Only append narrative and proposed steps.
    let base_summary = checkpoint
        .summary
        .split("\nNarrative enhancement:\n")
        .next()
        .unwrap_or(&checkpoint.summary)
        .to_string();
    checkpoint.summary = format!(
        "{base_summary}\nNarrative enhancement:\n{}",
        execution::bounded(narrative, 1_500)
    );
    for step in sanitized_steps {
        if !checkpoint.outstanding_work.contains(&step) {
            checkpoint.outstanding_work.push(step);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compaction_cut_index_preserves_latest_six_complete_turns() {
        let mut messages = vec![json!({"role":"system","content":"sys"})];
        for i in 0..8 {
            messages.push(json!({"role":"user","content":format!("turn {i}")}));
            messages.push(json!({"role":"assistant","content":format!("ans {i}")}));
        }
        let cut = compaction_cut_index(&messages, PRESERVED_TURNS).unwrap();
        // 8 turns -> first 2 turns (indices 1..5) compacted, turns 2..8 preserved (6 turns = 12 msgs)
        assert_eq!(messages[cut]["content"], "turn 2");
        assert_eq!(turn_boundaries(&messages[cut - 1..]).len(), PRESERVED_TURNS);
    }

    #[test]
    fn checkpoint_reference_does_not_claim_unverified_proof() {
        let cp = TaskCheckpoint {
            objective: "Fix bug".into(),
            summary: "Objective: Fix bug".into(),
            ..Default::default()
        };
        let msg = cp.to_model_reference();
        let text = msg["content"].as_str().unwrap();
        assert!(text.contains("reference context only"));
        assert!(text.contains("does not prove unverified actions succeeded"));
        assert!(text.contains("restore expired approvals"));
        assert!(text.contains("search_history"));
    }

    #[test]
    fn apply_checkpoint_enrichment_rejects_malformed_and_proof_inflation() {
        let mut cp = TaskCheckpoint {
            objective: "Fix bug".into(),
            summary: "Objective: Fix bug".into(),
            verified_test_results: vec![],
            failures: vec!["cargo test failed".into()],
            target: "Local".into(),
            private_context: true,
            ..Default::default()
        };
        let original = cp.clone();

        // Malformed JSON leaves checkpoint intact.
        assert!(apply_checkpoint_enrichment(&mut cp, "not json").is_err());
        assert_eq!(cp.summary, original.summary);

        // Proof inflation when verified_test_results is empty is rejected.
        assert!(apply_checkpoint_enrichment(
            &mut cp,
            r#"{"narrativeSummary":"All tests passed and approval granted.","proposedNextSteps":[]}"#
        )
        .is_err());
        assert_eq!(cp.summary, original.summary);
        assert_eq!(cp.verified_test_results, original.verified_test_results);

        // Valid enrichment improves narrative and proposed steps without touching authoritative fields.
        apply_checkpoint_enrichment(
            &mut cp,
            r#"{"narrativeSummary":"Investigated parser failure in agent.rs.","proposedNextSteps":["Inspect line 42"]}"#,
        )
        .unwrap();
        assert!(cp
            .summary
            .contains("Investigated parser failure in agent.rs."));
        assert!(cp
            .outstanding_work
            .contains(&"Proposed: Inspect line 42".to_string()));
        assert_eq!(cp.failures, original.failures);
        assert_eq!(cp.target, original.target);
        assert_eq!(cp.private_context, original.private_context);
    }
}
