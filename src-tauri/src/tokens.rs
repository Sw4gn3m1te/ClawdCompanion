//! Rough token counts of chat content whose real count Claude Code doesn't report: it only knows
//! the size of whole requests, which are mostly its own setup.
use serde_json::Value;

/// Images are billed by their dimensions, which aren't worth decoding for an estimate.
const IMAGE: u64 = 1500;

pub fn from_len(bytes: usize) -> u64 {
    bytes.div_ceil(4) as u64
}

/// A subagent's report without the frame Claude Code puts around it in the tool result.
fn report(s: &str) -> Option<&str> {
    let start = s.find("[Subagent hand-back]")?;
    let body = &s[start + s[start..].find("The report follows:")? + "The report follows:".len()..];
    Some(body.rfind("\nagentId:").map_or(body, |end| &body[..end]).trim())
}

/// The reports in a `<task-notification>` message, which tells Claude that background agents ended.
pub fn notification(c: &Value) -> u64 {
    let s = c.as_str().unwrap_or_default();
    s.split("<result>").skip(1).filter_map(|r| r.split("</result>").next()).map(|r| from_len(r.len())).sum()
}

/// Without the `<system-reminder>` blocks Claude Code adds to messages and tool results.
fn text(s: &str) -> u64 {
    // the tool result of starting a background agent is a page of instructions to Claude
    if s.starts_with("Async agent launched successfully") {
        return 0;
    }
    if let Some(r) = report(s) {
        return from_len(r.len());
    }
    let mut len = 0;
    let mut rest = s;
    while let Some(start) = rest.find("<system-reminder>") {
        let end = rest[start..].find("</system-reminder>").map(|i| start + i + "</system-reminder>".len());
        let Some(end) = end else { break };
        len += rest[..start].trim().len();
        rest = &rest[end..];
    }
    from_len(len + rest.trim().len())
}

/// Message or tool_result content: a string or a list of blocks.
pub fn content(c: &Value) -> u64 {
    match c {
        Value::String(s) => text(s),
        Value::Array(blocks) => blocks
            .iter()
            .map(|b| match b["type"].as_str() {
                Some("text") => text(b["text"].as_str().unwrap_or_default()),
                Some("image") => IMAGE,
                Some("tool_result") => content(&b["content"]),
                _ => 0,
            })
            .sum(),
        _ => 0,
    }
}

/// Only the tool results of a message (its text, if any, was injected by Claude Code).
pub fn tool_results(c: &Value) -> u64 {
    c.as_array().into_iter().flatten().filter(|b| b["type"] == "tool_result").map(|b| content(&b["content"])).sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn estimates_content() {
        assert_eq!(content(&json!("hi")) + content(&json!("whats your name?")), 5);
        assert_eq!(content(&json!("")), 0);
        assert_eq!(content(&json!("Async agent launched successfully. (This tool result is internal metadata")), 0);
        assert_eq!(content(&json!("abcd\n<system-reminder>\nlong injected text\n</system-reminder>\nefgh")), 2);
        let framed = "[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n  12345678\nagentId: a65f (use SendMessage)\n<usage>subagent_tokens: 25003</usage>";
        assert_eq!(content(&json!(framed)), 2);
        assert_eq!(notification(&json!("<task-notification>\n<summary>x</summary>\n<result>12345678</result>\n</task-notification>")), 2);
        let blocks = json!([{"type":"image","source":{"data":"AAAAAAAAAAAA"}},{"type":"text","text":"look"},
            {"type":"tool_result","content":[{"type":"text","text":"12345678"},{"type":"tool_reference","tool_name":"X"}]}]);
        assert_eq!(content(&blocks), IMAGE + 1 + 2);
        assert_eq!(tool_results(&blocks), 2);
    }
}
