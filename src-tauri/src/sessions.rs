//! Reads Claude Code's saved sessions (~/.claude/projects/<encoded cwd>/<id>.jsonl) for /resume.
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Serialize, Clone)]
pub struct SessionInfo {
    pub id: String,
    /// Last modified, unix seconds.
    pub modified: u64,
    /// First thing the user said.
    pub title: String,
}

#[derive(Serialize, Clone)]
pub struct HistoryEntry {
    /// "user" or "clawd"
    pub role: &'static str,
    pub text: String,
}

fn claude_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        return Some(PathBuf::from(d));
    }
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    Some(PathBuf::from(home).join(".claude"))
}

/// Claude Code names a project's folder after its cwd with every non-alphanumeric char as '-'.
fn project_dir(workspace: &Path) -> Option<PathBuf> {
    let name: String = workspace
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    Some(claude_dir()?.join("projects").join(name))
}

fn lines(path: &Path) -> impl Iterator<Item = Value> {
    fs::File::open(path)
        .ok()
        .into_iter()
        .flat_map(|f| BufReader::new(f).lines().map_while(Result::ok))
        .filter_map(|l| serde_json::from_str::<Value>(&l).ok())
}

/// Plain user text of a transcript line, skipping tool results, meta and `<tag>`-wrapped notes.
fn user_text(v: &Value) -> Option<String> {
    if v["type"] != "user" || v["isMeta"] == true || v["isSidechain"] == true {
        return None;
    }
    let text = match &v["message"]["content"] {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => return None,
    };
    let text = text.trim();
    (!text.is_empty() && !text.starts_with('<')).then(|| text.to_string())
}

fn assistant_text(v: &Value) -> Option<String> {
    if v["type"] != "assistant" || v["isSidechain"] == true {
        return None;
    }
    let text: Vec<_> = v["message"]["content"]
        .as_array()?
        .iter()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .collect();
    (!text.is_empty()).then(|| text.join("\n"))
}

/// Most recent sessions for `workspace`, newest first.
pub fn list(workspace: &Path, limit: usize) -> Vec<SessionInfo> {
    let Some(dir) = project_dir(workspace) else { return vec![] };
    let mut files: Vec<(u64, PathBuf)> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "jsonl"))
        .filter_map(|e| {
            let modified = e.metadata().ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs();
            Some((modified, e.path()))
        })
        .collect();
    // newest first, and only open files until `limit` usable ones are found
    files.sort_by_key(|(m, _)| std::cmp::Reverse(*m));
    files
        .into_iter()
        .filter_map(|(modified, path)| {
            let title = lines(&path).find_map(|v| user_text(&v))?;
            let title = if title.chars().count() > 60 { title.chars().take(57).collect::<String>() + "…" } else { title };
            Some(SessionInfo { id: path.file_stem()?.to_string_lossy().into(), modified, title })
        })
        .take(limit)
        .collect()
}

/// Conversation to show after resuming: each user message plus Claude's final reply to it
/// (the text after its last tool call), matching Clawd's reduced live output.
pub fn history(workspace: &Path, id: &str, limit: usize) -> Option<Vec<HistoryEntry>> {
    let path = project_dir(workspace)?.join(format!("{id}.jsonl"));
    if !path.is_file() || id.contains(['/', '\\', '.']) {
        return None;
    }
    let mut out = Vec::new();
    let mut last_reply: Option<String> = None;
    for v in lines(&path) {
        if let Some(t) = user_text(&v) {
            if let Some(r) = last_reply.take() {
                out.push(HistoryEntry { role: "clawd", text: r });
            }
            out.push(HistoryEntry { role: "user", text: t });
        } else if let Some(t) = assistant_text(&v) {
            last_reply = Some(t);
        }
    }
    if let Some(r) = last_reply {
        out.push(HistoryEntry { role: "clawd", text: r });
    }
    let skip = out.len().saturating_sub(limit);
    Some(out.split_off(skip))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_project_dir_like_claude_code() {
        let d = project_dir(Path::new(r"C:\Users\me\AppData\Roaming\com.clawd.companion\workspace")).unwrap();
        assert!(d.ends_with("C--Users-me-AppData-Roaming-com-clawd-companion-workspace"));
    }
}
