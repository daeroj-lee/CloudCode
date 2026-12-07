use crate::execution::{bounded, Result};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use crate::Uuid;

pub const MAX_RETAINED_OUTPUT_BYTES: usize = 512 * 1024;
pub const MAX_TASK_LOGS: usize = 20;
pub const MAX_TASK_LOG_BYTES: u64 = 4 * 1024 * 1024;
pub const PAGE_CHARS: usize = 3_500;
const MAX_SEARCH_MATCHES: usize = 40;
const MAX_SEARCH_LINE_CHARS: usize = 320;

pub fn retention_policy() -> String {
    format!(
        "Retains up to {} KiB per command, {} logs / {} MiB per task.",
        MAX_RETAINED_OUTPUT_BYTES / 1024,
        MAX_TASK_LOGS,
        MAX_TASK_LOG_BYTES / (1024 * 1024)
    )
}

fn task_dir(root: &Path, task_id: Uuid) -> PathBuf {
    root.join("tool-logs").join(task_id.to_string())
}

fn reject_symlink(path: &Path) -> Result<()> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err("Symlinked tool log paths are rejected.".into());
        }
    }
    Ok(())
}

fn parse_output_id(raw: &str) -> Result<Uuid> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return Err("A valid outputId UUID is required (paths and traversal are rejected).".into());
    }
    Uuid::parse_str(trimmed)
        .map_err(|_| "A valid outputId UUID is required (paths and traversal are rejected).".into())
}

fn prune_task_logs(dir: &Path) -> Result<()> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("log") {
            continue;
        }
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        entries.push((modified, meta.len(), path));
    }
    entries.sort_by_key(|(modified, _, _)| *modified);
    let mut total_bytes: u64 = entries.iter().map(|(_, len, _)| *len).sum();
    let mut remaining = entries.len();
    for (_, len, path) in entries {
        if remaining <= MAX_TASK_LOGS && total_bytes <= MAX_TASK_LOG_BYTES {
            break;
        }
        let _ = fs::remove_file(&path);
        remaining -= 1;
        total_bytes = total_bytes.saturating_sub(len);
    }
    Ok(())
}

pub fn save_task_output(root: &Path, task_id: Uuid, output: &str) -> Result<(String, PathBuf)> {
    let base = root.join("tool-logs");
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    reject_symlink(&base)?;
    let dir = task_dir(root, task_id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    reject_symlink(&dir)?;

    let output_id = Uuid::new_v4();
    let file_name = format!("{output_id}.log");
    let path = dir.join(&file_name);
    let bounded_bytes = bounded(output, MAX_RETAINED_OUTPUT_BYTES);
    fs::write(&path, bounded_bytes.as_bytes()).map_err(|e| e.to_string())?;
    prune_task_logs(&dir)?;
    Ok((output_id.to_string(), path))
}

pub fn read_task_output(
    root: &Path,
    task_id: Uuid,
    output_id: &str,
    offset: usize,
    query: Option<&str>,
) -> Result<Value> {
    let parsed_id = parse_output_id(output_id)?;
    let base = root.join("tool-logs");
    reject_symlink(&base)?;
    let dir = task_dir(root, task_id);
    reject_symlink(&dir)?;
    let path = dir.join(format!("{parsed_id}.log"));
    reject_symlink(&path)?;
    if !path.is_file() {
        return Err(format!(
            "Tool output '{parsed_id}' was not found for this task or has expired ({})",
            retention_policy()
        ));
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("Cannot read tool output: {e}"))?;
    let query = query.map(str::trim).filter(|q| !q.is_empty());

    if let Some(q) = query {
        let needle = q.to_ascii_lowercase();
        let mut matches = Vec::new();
        let mut total_matches = 0usize;
        for (idx, line) in text.lines().enumerate() {
            if line.to_ascii_lowercase().contains(&needle) {
                total_matches += 1;
                if total_matches > offset && matches.len() < MAX_SEARCH_MATCHES {
                    matches.push(json!({
                        "line": idx + 1,
                        "text": bounded(line, MAX_SEARCH_LINE_CHARS),
                    }));
                }
            }
        }
        let next_offset = offset + matches.len();
        return Ok(json!({
            "outputId": parsed_id.to_string(),
            "query": q,
            "offset": offset,
            "totalMatches": total_matches,
            "returnedMatches": matches.len(),
            "hasMore": next_offset < total_matches,
            "nextOffset": if next_offset < total_matches { Some(next_offset) } else { None },
            "matches": matches,
            "retentionPolicy": retention_policy(),
        }));
    }

    let total_chars = text.chars().count();
    let start = offset.min(total_chars);
    let page: String = text.chars().skip(start).take(PAGE_CHARS).collect();
    let returned_chars = page.chars().count();
    let next_offset = start + returned_chars;
    let has_more = next_offset < total_chars;
    Ok(json!({
        "outputId": parsed_id.to_string(),
        "offset": start,
        "totalChars": total_chars,
        "returnedChars": returned_chars,
        "hasMore": has_more,
        "nextOffset": if has_more { Some(next_offset) } else { None },
        "content": page,
        "retentionPolicy": retention_policy(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_tool_output_supports_paging_search_unicode_restart_and_isolates_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let task_a = Uuid::new_v4();
        let task_b = Uuid::new_v4();

        // Build > 16KB output with a hidden failure in the middle and multi-byte Unicode.
        let mut big = String::new();
        for i in 0..160 {
            if i == 80 {
                big.push_str("line 80: 💥 assertion FAILED in module_x\n");
            } else {
                big.push_str(&format!("line {i}: αβγδ padding {}\n", "x".repeat(120)));
            }
        }
        let (output_id, _) = save_task_output(root, task_a, &big).unwrap();

        // Paging across Unicode characters
        let page1 = read_task_output(root, task_a, &output_id, 0, None).unwrap();
        assert_eq!(page1["hasMore"], true);
        let next = page1["nextOffset"].as_u64().unwrap() as usize;
        assert_eq!(next, PAGE_CHARS);
        let page2 = read_task_output(root, task_a, &output_id, next, None).unwrap();
        assert!(!page2["content"].as_str().unwrap().is_empty());

        // Literal-text search finds the failure hidden beyond initial 4000-char excerpt
        let search =
            read_task_output(root, task_a, &output_id, 0, Some("assertion FAILED")).unwrap();
        assert_eq!(search["totalMatches"], 1);
        assert_eq!(search["matches"][0]["line"], 81);
        assert!(search["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("💥 assertion FAILED"));

        // Cross-task access rejected
        let cross = read_task_output(root, task_b, &output_id, 0, None).unwrap_err();
        assert!(cross.contains("not found for this task"));

        // Traversal / arbitrary paths rejected
        for bad in [
            "../other.log",
            "C:\\Windows\\win.ini",
            "not-a-uuid",
            "/etc/passwd",
        ] {
            assert!(read_task_output(root, task_a, bad, 0, None).is_err());
        }

        // Restart simulation (re-reading from the same store root path)
        let after_restart =
            read_task_output(root, task_a, &output_id, 0, Some("module_x")).unwrap();
        assert_eq!(after_restart["totalMatches"], 1);

        // Pruning / expired log disclosure
        let mut ids = vec![output_id.clone()];
        for i in 0..MAX_TASK_LOGS {
            let (id, _) = save_task_output(root, task_a, &format!("log {i}")).unwrap();
            ids.push(id);
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let expired = read_task_output(root, task_a, &ids[0], 0, None).unwrap_err();
        assert!(expired.contains("retention") || expired.contains("expired"));
    }
}
