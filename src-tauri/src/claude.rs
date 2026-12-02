use crate::config::{self, Config};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::{AppHandle, Emitter};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Mirrors `ClawdEvent` in src/events.ts
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ClawdEvent {
    Ready { session_id: String },
    Thinking,
    TextDelta { text: String },
    ToolStart { name: String },
    ToolDetail { name: String, command: Option<String>, file_path: Option<String> },
    ToolEnd { is_error: bool, found: bool },
    Done { is_error: bool, result: Option<String> },
    Error { message: String },
    Reset,
}

#[derive(Default)]
struct Inner {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    session_id: Option<String>,
    /// Bumped on every spawn/kill so reader threads of a dead process go quiet.
    generation: u64,
    /// A turn is in progress (message sent, no `result` yet).
    busy: bool,
    /// Settings changed mid-turn: restart (with --resume) once the turn finishes.
    restart_pending: bool,
}

#[derive(Default, Clone)]
pub struct Bridge(Arc<Mutex<Inner>>);

fn emit(app: &AppHandle, ev: ClawdEvent) {
    let _ = app.emit("clawd", ev);
}

fn find_claude(cfg: &Config) -> Option<PathBuf> {
    if let Some(p) = &cfg.claude_path {
        return Some(p.clone());
    }
    let mut cmd = Command::new("where");
    cmd.arg("claude");
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let found: Vec<PathBuf> = cmd
        .output()
        .ok()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(|l| PathBuf::from(l.trim()))
                .collect()
        })
        .unwrap_or_default();
    let is = |p: &PathBuf, ext: &str| p.extension().is_some_and(|e| e.eq_ignore_ascii_case(ext));
    found
        .iter()
        .find(|p| is(p, "exe"))
        .or_else(|| found.iter().find(|p| is(p, "cmd")))
        .cloned()
        .or_else(|| {
            let home = std::env::var_os("USERPROFILE")?;
            let p = PathBuf::from(home).join(".local/bin/claude.exe");
            p.exists().then_some(p)
        })
}

fn blocks(v: &Value) -> impl Iterator<Item = &Value> {
    v["message"]["content"].as_array().into_iter().flatten()
}

/// tool_result content is either a string or a list of text blocks.
fn result_text(c: &Value) -> String {
    match c {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// Maps one stream-json line from Claude Code to UI events.
fn map_line(v: &Value) -> Vec<ClawdEvent> {
    let top_level = v["parent_tool_use_id"].is_null();
    match v["type"].as_str() {
        Some("system") if v["subtype"] == "init" => v["session_id"]
            .as_str()
            .map(|s| vec![ClawdEvent::Ready { session_id: s.into() }])
            .unwrap_or_default(),
        Some("stream_event") => {
            let e = &v["event"];
            match e["type"].as_str() {
                Some("content_block_start") => match e["content_block"]["type"].as_str() {
                    Some("tool_use") | Some("server_tool_use") => vec![ClawdEvent::ToolStart {
                        name: e["content_block"]["name"].as_str().unwrap_or("?").into(),
                    }],
                    Some("thinking") if top_level => vec![ClawdEvent::Thinking],
                    _ => vec![],
                },
                Some("content_block_delta") if top_level && e["delta"]["type"] == "text_delta" => {
                    vec![ClawdEvent::TextDelta {
                        text: e["delta"]["text"].as_str().unwrap_or("").into(),
                    }]
                }
                _ => vec![],
            }
        }
        Some("assistant") => blocks(v)
            .filter(|b| b["type"] == "tool_use")
            .map(|b| {
                let s = |k: &str| b["input"][k].as_str().map(String::from);
                ClawdEvent::ToolDetail {
                    name: b["name"].as_str().unwrap_or("?").into(),
                    command: s("command"),
                    file_path: s("file_path").or_else(|| s("notebook_path")),
                }
            })
            .collect(),
        Some("user") if top_level => blocks(v)
            .filter(|b| b["type"] == "tool_result")
            .map(|b| ClawdEvent::ToolEnd {
                is_error: b["is_error"].as_bool().unwrap_or(false),
                found: !result_text(&b["content"]).trim_start().starts_with("No "),
            })
            .collect(),
        Some("result") => vec![ClawdEvent::Done {
            is_error: v["is_error"].as_bool().unwrap_or(false),
            result: v["result"].as_str().map(String::from),
        }],
        _ => vec![],
    }
}

impl Bridge {
    fn spawn(&self, app: &AppHandle, inner: &mut Inner) -> Result<(), String> {
        let cfg = config::load(app);
        let bin = find_claude(&cfg).ok_or(
            "Claude Code not found. Install it (claude.ai/code) or set claude_path in config.json.",
        )?;

        let mut args: Vec<String> = [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
        ]
        .map(String::from)
        .to_vec();
        if !cfg.allowed_tools.is_empty() {
            args.push("--allowedTools".into());
            args.push(cfg.allowed_tools.join(" "));
        }
        if let Some(m) = &cfg.permission_mode {
            args.extend(["--permission-mode".into(), m.clone()]);
        }
        if let Some(m) = &cfg.model {
            args.extend(["--model".into(), m.clone()]);
        }
        if let Some(e) = &cfg.effort {
            args.extend(["--effort".into(), e.clone()]);
        }
        if !cfg.system_prompt.is_empty() {
            args.extend(["--append-system-prompt".into(), cfg.system_prompt.clone()]);
        }
        if let Some(id) = &inner.session_id {
            args.extend(["--resume".into(), id.clone()]);
        }

        let is_cmd = bin.extension().is_some_and(|e| !e.eq_ignore_ascii_case("exe"));
        let mut cmd = if is_cmd {
            let mut c = Command::new("cmd");
            c.arg("/C").arg(&bin);
            c
        } else {
            Command::new(&bin)
        };
        cmd.args(&args)
            .current_dir(config::workspace(app, &cfg))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd.spawn().map_err(|e| format!("Failed to start Claude Code: {e}"))?;
        inner.generation += 1;
        let gen = inner.generation;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        inner.stdin = child.stdin.take();
        inner.child = Some(child);

        let tail = Arc::new(Mutex::new(VecDeque::<String>::new()));
        let tail_w = tail.clone();
        let err_thread = thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut t = tail_w.lock().unwrap();
                t.push_back(line);
                if t.len() > 8 {
                    t.pop_front();
                }
            }
        });

        let (app, me) = (app.clone(), self.clone());
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                if me.0.lock().unwrap().generation != gen {
                    return;
                }
                for ev in map_line(&v) {
                    if let ClawdEvent::Ready { session_id } = &ev {
                        me.0.lock().unwrap().session_id = Some(session_id.clone());
                    }
                    let done = matches!(ev, ClawdEvent::Done { .. });
                    emit(&app, ev);
                    if done {
                        let mut inner = me.0.lock().unwrap();
                        inner.busy = false;
                        if inner.restart_pending {
                            inner.restart_pending = false;
                            Self::kill(&mut inner);
                            return;
                        }
                    }
                }
            }
            let _ = err_thread.join();
            let mut inner = me.0.lock().unwrap();
            if inner.generation != gen {
                return;
            }
            let code = inner.child.take().and_then(|mut c| c.wait().ok()).and_then(|s| s.code());
            inner.stdin = None;
            inner.busy = false;
            drop(inner);
            let stderr = tail.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n");
            emit(
                &app,
                ClawdEvent::Error {
                    message: format!(
                        "Claude Code stopped (exit {}). {}",
                        code.map_or("?".into(), |c| c.to_string()),
                        if stderr.is_empty() { "Send again to resume.".into() } else { stderr }
                    ),
                },
            );
        });
        Ok(())
    }

    pub fn send(&self, app: &AppHandle, text: &str) -> Result<(), String> {
        let line = json!({"type": "user", "message": {"role": "user", "content": text}}).to_string() + "\n";
        let mut inner = self.0.lock().unwrap();
        for attempt in 0..2 {
            if inner.stdin.is_none() {
                self.spawn(app, &mut inner)?;
            }
            let ok = inner
                .stdin
                .as_mut()
                .is_some_and(|s| s.write_all(line.as_bytes()).and_then(|_| s.flush()).is_ok());
            if ok {
                inner.busy = true;
                return Ok(());
            }
            Self::kill(&mut inner);
            if attempt == 1 {
                break;
            }
        }
        Err("Couldn't talk to Claude Code.".into())
    }

    fn kill(inner: &mut Inner) {
        inner.generation += 1;
        inner.stdin = None;
        inner.busy = false;
        if let Some(mut c) = inner.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    /// Picks up new settings (model/effort): the process restarts with --resume on the next
    /// message. Waits for a running turn to finish instead of cutting it off.
    pub fn restart_when_idle(&self) {
        let mut inner = self.0.lock().unwrap();
        if inner.child.is_none() {
            return;
        }
        if inner.busy {
            inner.restart_pending = true;
        } else {
            Self::kill(&mut inner);
        }
    }

    /// Stops the current turn; the next message resumes the same session.
    pub fn cancel(&self) {
        Self::kill(&mut self.0.lock().unwrap());
    }

    pub fn reset(&self, app: &AppHandle) {
        let mut inner = self.0.lock().unwrap();
        Self::kill(&mut inner);
        inner.session_id = None;
        emit(app, ClawdEvent::Reset);
    }

    pub fn shutdown(&self) {
        Self::kill(&mut self.0.lock().unwrap());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_stream_lines() {
        let tool = json!({"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"Glob"}}});
        assert!(matches!(&map_line(&tool)[..], [ClawdEvent::ToolStart { name }] if name == "Glob"));
        let delta = json!({"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}});
        assert!(matches!(&map_line(&delta)[..], [ClawdEvent::TextDelta { text }] if text == "hi"));
        let result = json!({"type":"result","is_error":false,"result":"ok"});
        assert!(matches!(&map_line(&result)[..], [ClawdEvent::Done { is_error: false, .. }]));
        let tr = json!({"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","content":"a.md"}]}});
        assert!(matches!(&map_line(&tr)[..], [ClawdEvent::ToolEnd { is_error: false, found: true }]));
        let none = json!({"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","content":[{"type":"text","text":"No files found"}]}]}});
        assert!(matches!(&map_line(&none)[..], [ClawdEvent::ToolEnd { found: false, .. }]));
        let detail = json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"npm run build"}}]}});
        assert!(matches!(&map_line(&detail)[..], [ClawdEvent::ToolDetail { command: Some(c), .. }] if c == "npm run build"));
    }
}
