//! Reads Claude Code's saved sessions (~/.claude/projects/<encoded cwd>/<id>.jsonl) for /resume.
use serde::Serialize;
use crate::tokens;
use serde_json::Value;
use std::collections::HashMap;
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
        .flat_map(|c| {
            let keep = c.is_ascii_alphanumeric();
            // it replaces UTF-16 units: an emoji becomes two dashes
            std::iter::repeat_n(if keep { c } else { '-' }, if keep { 1 } else { c.len_utf16() })
        })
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

/// A "user" line Claude Code wrote itself.
fn injected(v: &Value) -> bool {
    let kind = &v["origin"]["kind"];
    v["isMeta"] == true || v["isCompactSummary"] == true || !(kind.is_null() || kind == "human")
}

/// How Claude Code wraps its notes and slash commands in user messages.
const NOTES: [&str; 8] = [
    "<command-",
    "<local-command-",
    "<bash-",
    "<system-reminder>",
    "<task-notification>",
    "<user-prompt-submit-hook>",
    "<user-memory-input>",
    "<ide_",
];

/// Plain user text of a transcript line, skipping tool results, meta and wrapped notes.
fn user_text(v: &Value) -> Option<String> {
    if v["type"] != "user" || injected(v) || v["isSidechain"] == true {
        return None;
    }
    let text = match &v["message"]["content"] {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => return None,
    };
    let text = text.trim();
    (!text.is_empty() && !NOTES.iter().any(|n| text.starts_with(n))).then(|| text.to_string())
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
/// (the text after its last tool call), matching Clawd's reduced live output. With it, the
/// session's `Usage::chat_tokens`.
pub fn load(workspace: &Path, id: &str, limit: usize) -> Option<(Vec<HistoryEntry>, u64)> {
    let path = project_dir(workspace)?.join(format!("{id}.jsonl"));
    if !path.is_file() || id.contains(['/', '\\', '.']) {
        return None;
    }
    let mut out = Vec::new();
    let mut last_reply: Option<String> = None;
    let mut count = ChatCount::default();
    for v in lines(&path) {
        count.add(&v);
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
    Some((out.split_off(skip), count.total()))
}

#[derive(Default)]
struct ChatCount {
    /// Everything but the replies.
    input: u64,
    /// A message is saved as one line per block, each with the usage of the whole message.
    output: HashMap<String, u64>,
}

impl ChatCount {
    fn add(&mut self, v: &Value) {
        if v["isSidechain"] == true {
            return;
        }
        let content = &v["message"]["content"];
        if v["type"] == "assistant" {
            let n = v["message"]["usage"]["output_tokens"].as_u64().unwrap_or(0);
            let max = self.output.entry(v["message"]["id"].as_str().unwrap_or_default().into()).or_default();
            *max = n.max(*max);
        } else if v["type"] == "user" {
            let results = tokens::tool_results(content);
            if v["origin"]["kind"] == "task-notification" {
                self.input += tokens::notification(content);
            }
            self.input += if results > 0 || injected(v) { results } else { tokens::content(content) };
        }
    }

    fn total(&self) -> u64 {
        self.input + self.output.values().sum::<u64>()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_chat_tokens_of_a_transcript() {
        use serde_json::json;
        let reply = |id: &str, n: u64, b: Value| json!({"type":"assistant","isSidechain":false,"message":{"id":id,"content":[b],
            "usage":{"input_tokens":2,"cache_creation_input_tokens":27543,"output_tokens":n}}});
        let user = |c: Value| json!({"type":"user","isSidechain":false,"message":{"role":"user","content":c}});
        let mut meta = user(json!("<system-reminder>\nx\n</system-reminder>"));
        meta["isMeta"] = json!(true);
        let mut note = user(json!("<task-notification>\n<task-id>a62de147708b40fce</task-id>\\n<result>12345678</result>"));
        note["origin"] = json!({"kind":"task-notification","producer":"session-task"});
        let mut side = reply("m9", 500, json!({"type":"text","text":"subagent"}));
        side["isSidechain"] = json!(true);
        let lines = vec![
            json!({"type":"queue-operation"}),
            user(json!("hi")),
            json!({"type":"attachment","attachment":{"content":"startup text"}}),
            json!({"type":"api-request-blob","message":{"content":[{"type":"text","text":"startup text"}]}}),
            reply("m1", 14, json!({"type":"thinking","thinking":""})),
            reply("m1", 14, json!({"type":"text","text":"Hi!"})),
            meta,
            note,
            side,
            user(json!([{"type":"tool_result","content":"12345678"}])),
            user(json!("whats your name?")),
            reply("m2", 45, json!({"type":"text","text":"Clawd"})),
        ];
        let mut count = ChatCount::default();
        lines.iter().for_each(|v| count.add(v));
        assert_eq!(count.total(), 1 + 14 + 2 + 2 + 4 + 45);
    }

    #[test]
    fn encodes_project_dir_like_claude_code() {
        let d = project_dir(Path::new(r"C:\Users\me\AppData\Roaming\com.clawd.companion\workspace")).unwrap();
        assert!(d.ends_with("C--Users-me-AppData-Roaming-com-clawd-companion-workspace"));
        assert!(project_dir(Path::new("C:\\a_ü\u{1f980}b")).unwrap().ends_with("C--a----b"));
    }

    #[test]
    fn tells_messages_from_notes() {
        use serde_json::json;
        let text = |s: &str| user_text(&json!({"type":"user","message":{"content":s}}));
        assert!(text("<div> isn't closed, why?").is_some());
        assert!(text("<command-name>/clear</command-name>").is_none());
        assert!(user_text(&json!({"type":"user","isCompactSummary":true,"message":{"content":"This session"}})).is_none());
    }
}
