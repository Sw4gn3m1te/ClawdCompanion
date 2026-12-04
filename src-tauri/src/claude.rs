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
    Done { is_error: bool, result: Option<String>, usage: Option<Usage> },
    Error { message: String },
    /// Claude Code wants approval for a tool (or answers, for AskUserQuestion / ExitPlanMode).
    PermissionRequest { request_id: String, tool_name: String, input: Value, description: Option<String> },
    PermissionCancelled { request_id: String },
    Reset,
}

/// Tokens and cost of one turn, from Claude Code's `result` line.
#[derive(Serialize, Clone, Debug, Default)]
pub struct Usage {
    /// Input including cache reads and writes.
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: f64,
}

fn usage(v: &Value) -> Option<Usage> {
    let u = v.get("usage")?;
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    Some(Usage {
        input_tokens: n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens"),
        output_tokens: n("output_tokens"),
        cost_usd: v["total_cost_usd"].as_f64().unwrap_or(0.0),
    })
}

/// Images go inline; other files (and images too big to inline) are referenced by path.
const IMAGE_TYPES: [(&str, &str); 5] =
    [("png", "image/png"), ("jpg", "image/jpeg"), ("jpeg", "image/jpeg"), ("gif", "image/gif"), ("webp", "image/webp")];
const MAX_INLINE_IMAGE: u64 = 5 * 1024 * 1024;

/// Message content for text plus dropped files.
fn user_content(text: &str, files: &[PathBuf]) -> Value {
    if files.is_empty() {
        return json!(text);
    }
    use base64::Engine as _;
    let mut blocks = Vec::new();
    let mut paths = Vec::new();
    for f in files {
        let ext = f.extension().and_then(|e| e.to_str()).unwrap_or_default().to_lowercase();
        let mime = IMAGE_TYPES.iter().find(|(e, _)| *e == ext).map(|(_, m)| *m);
        let small = std::fs::metadata(f).is_ok_and(|m| m.len() <= MAX_INLINE_IMAGE);
        let bytes = mime.filter(|_| small).and_then(|m| std::fs::read(f).ok().map(|b| (m, b)));
        match bytes {
            Some((mime, b)) => blocks.push(json!({"type": "image", "source": {"type": "base64", "media_type": mime,
                "data": base64::engine::general_purpose::STANDARD.encode(b)}})),
            None => paths.push(f.display().to_string()),
        }
    }
    let mut text = text.trim().to_string();
    if !paths.is_empty() {
        text = format!("{text}\n\nAttached files:\n{}", paths.join("\n")).trim().to_string();
    }
    if !text.is_empty() {
        blocks.push(json!({"type": "text", "text": text}));
    }
    Value::Array(blocks)
}

#[derive(Default, PartialEq, Clone, Copy)]
enum Pending {
    #[default]
    None,
    /// Settings changed mid-turn: restart (with --resume) once the turn finishes.
    Restart,
    /// Workspace changed mid-turn: start a fresh session once the turn finishes.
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
    pending: Pending,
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

/// Kills Claude Code together with anything it started (e.g. a running Bash tool), so Stop
/// really stops and no orphans keep editing files.
fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let mut t = Command::new("taskkill");
        t.args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = t.status();
    }
    let _ = child.kill();
}

/// Tools, permission mode, model and effort from the config, as Claude Code arguments.
fn settings_args(cfg: &Config) -> Vec<String> {
    let mut args = Vec::new();
    if !cfg.allowed_tools.is_empty() {
        // one argument per rule: rules like "Bash(npm run build)" contain spaces
        args.push("--allowedTools".into());
        args.extend(cfg.allowed_tools.iter().cloned());
    }
    args.extend(["--permission-mode".into(), config::permission_mode(cfg).into()]);
    args.extend(["--model".into(), config::model(cfg).into()]);
    args.extend(["--effort".into(), config::effort(cfg).into()]);
    args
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
            usage: usage(v),
        }],
        Some("control_request") if v["request"]["subtype"] == "can_use_tool" => {
            let r = &v["request"];
            vec![ClawdEvent::PermissionRequest {
                request_id: v["request_id"].as_str().unwrap_or_default().into(),
                tool_name: r["tool_name"].as_str().unwrap_or("?").into(),
                input: r["input"].clone(),
                description: r["description"].as_str().map(String::from),
            }]
        }
        Some("control_cancel_request") => vec![ClawdEvent::PermissionCancelled {
            request_id: v["request_id"].as_str().unwrap_or_default().into(),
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
            // approvals and AskUserQuestion come back as control_requests on stdout
            "--permission-prompt-tool",
            "stdio",
        ]
        .map(String::from)
        .to_vec();
        args.extend(settings_args(&cfg));
        if !cfg.system_prompt.is_empty() {
            args.extend(["--append-system-prompt".into(), cfg.system_prompt.clone()]);
        }
        if let Some(id) = &inner.session_id {
            args.extend(["--resume".into(), id.clone()]);
        }

        // No `cmd /C` wrapper: Rust escapes .cmd/.bat arguments safely itself (and refuses
        // ones it can't), whereas cmd would interpret & | % in model names or prompts.
        let mut cmd = Command::new(&bin);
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
                if v["type"] == "control_request" && v["request"]["subtype"] != "can_use_tool" {
                    // Claude Code waits for an answer to every control request; refuse the
                    // kinds Clawd doesn't handle instead of leaving it hanging.
                    let reply = json!({"type": "control_response", "response": {
                        "subtype": "error", "request_id": v["request_id"], "error": "Not supported by Clawd"}});
                    let mut inner = me.0.lock().unwrap();
                    if inner.generation != gen {
                        return;
                    }
                    if let Some(s) = inner.stdin.as_mut() {
                        let _ = writeln!(s, "{reply}").and_then(|_| s.flush());
                    }
                    continue;
                }
                for ev in map_line(&v) {
                    // State changes happen under the lock before the UI hears about them, so a
                    // message sent right after "done" can't be killed by a pending restart, and
                    // events from a process that was just replaced are dropped.
                    let mut inner = me.0.lock().unwrap();
                    if inner.generation != gen {
                        return;
                    }
                    if let ClawdEvent::Ready { session_id } = &ev {
                        inner.session_id = Some(session_id.clone());
                    }
                    let mut stop = false;
                    if matches!(ev, ClawdEvent::Done { .. }) {
                        inner.busy = false;
                        if inner.pending != Pending::None {
                            Self::kill(&mut inner);
                            stop = true;
                        }
                    }
                    drop(inner);
                    if matches!(ev, ClawdEvent::PermissionRequest { .. }) {
                        // Claude Code blocks until answered; a hidden chat would stall forever.
                        // Shown without taking the keyboard from whatever the user is doing.
                        crate::placement::open_chat(&app, false);
                    }
                    emit(&app, ev);
                    if stop {
                        return;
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

    pub fn send(&self, app: &AppHandle, text: &str, files: &[PathBuf]) -> Result<(), String> {
        let content = user_content(text, files);
        let line = json!({"type": "user", "message": {"role": "user", "content": content}}).to_string() + "\n";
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
        // a deferred workspace switch still has to drop the old folder's session
        if std::mem::take(&mut inner.pending) == Pending::Reset {
            inner.session_id = None;
        }
        if let Some(mut c) = inner.child.take() {
            kill_tree(&mut c);
            let _ = c.wait();
        }
    }

    /// Picks up new settings (model/effort/permissions): the process restarts with --resume on
    /// the next message. Waits for a running turn to finish instead of cutting it off.
    pub fn restart_when_idle(&self) {
        self.when_idle(Pending::Restart);
    }

    /// Like restart_when_idle, but starts a fresh session (sessions belong to a workspace).
    pub fn reset_when_idle(&self) {
        self.when_idle(Pending::Reset);
    }

    fn when_idle(&self, what: Pending) {
        let mut inner = self.0.lock().unwrap();
        if inner.busy {
            // a pending reset must not be downgraded to a restart
            if inner.pending != Pending::Reset {
                inner.pending = what;
            }
            return;
        }
        Self::kill(&mut inner);
        if what == Pending::Reset {
            inner.session_id = None;
        }
    }

    /// Answers a PermissionRequest. `response` is Claude Code's permission result, e.g.
    /// `{"behavior":"allow","updatedInput":{..}}` or `{"behavior":"deny","message":".."}`.
    pub fn respond(&self, request_id: &str, response: Value) -> Result<(), String> {
        let line = json!({
            "type": "control_response",
            "response": {"subtype": "success", "request_id": request_id, "response": response},
        })
        .to_string()
            + "\n";
        let mut inner = self.0.lock().unwrap();
        let stdin = inner.stdin.as_mut().ok_or("Claude Code isn't running any more.")?;
        stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
    }

    /// Switches to a saved session; the next message continues it with --resume.
    pub fn resume(&self, session_id: &str) {
        let mut inner = self.0.lock().unwrap();
        Self::kill(&mut inner);
        inner.session_id = Some(session_id.into());
    }

    pub fn session_id(&self) -> Option<String> {
        self.0.lock().unwrap().session_id.clone()
    }

    /// Remote Control only works in an interactive Claude Code (headless mode answers "isn't
    /// available in this environment"), so this opens one in a terminal window, resuming Clawd's
    /// conversation with Remote Control on. Clawd's own process stops first: a session must
    /// not have two writers. The next message here resumes it again.
    pub fn remote_control(&self, app: &AppHandle) -> Result<(), String> {
        let mut inner = self.0.lock().unwrap();
        if inner.busy {
            return Err("Clawd is still working. Let him finish (or stop him) first.".into());
        }
        let cfg = config::load(app);
        let bin = find_claude(&cfg).ok_or("Claude Code not found. Set claude_path in config.json.")?;
        let mut args = settings_args(&cfg);
        if let Some(id) = &inner.session_id {
            args.extend(["--resume".into(), id.clone()]);
        }
        args.extend(["--remote-control".into(), "Clawd".into()]);
        let dir = config::workspace(app, &cfg);
        Self::kill(&mut inner);
        drop(inner);

        #[cfg(windows)]
        let mut cmd = {
            // `start` gives Claude Code a console of its own; every argument is quoted so cmd
            // takes & | < > ^ in them literally (values come from the user's own config)
            let q = |s: &str| format!("\"{}\"", s.replace('"', ""));
            let line = std::iter::once(format!("/C start {} /D {} {}", q("Clawd Remote Control"), q(&dir.to_string_lossy()), q(&bin.to_string_lossy())))
                .chain(args.iter().map(|a| q(a)))
                .collect::<Vec<_>>()
                .join(" ");
            let mut cmd = Command::new("cmd");
            cmd.raw_arg(line).creation_flags(CREATE_NO_WINDOW);
            cmd
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut cmd = Command::new(&bin);
            cmd.args(&args).current_dir(&dir);
            cmd
        };
        cmd.spawn().map(drop).map_err(|e| format!("Couldn't start Claude Code: {e}"))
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
        let perm = json!({"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Write","input":{"file_path":"a.txt"},"description":"a.txt"}});
        assert!(matches!(&map_line(&perm)[..], [ClawdEvent::PermissionRequest { request_id, tool_name, .. }] if request_id == "r1" && tool_name == "Write"));
        let detail = json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"npm run build"}}]}});
        assert!(matches!(&map_line(&detail)[..], [ClawdEvent::ToolDetail { command: Some(c), .. }] if c == "npm run build"));
        let paid = json!({"type":"result","is_error":false,"result":"ok","total_cost_usd":0.5,
            "usage":{"input_tokens":10,"cache_read_input_tokens":100,"cache_creation_input_tokens":5,"output_tokens":7}});
        assert!(matches!(&map_line(&paid)[..], [ClawdEvent::Done { usage: Some(Usage { input_tokens: 115, output_tokens: 7, .. }), .. }]));
    }

    #[test]
    fn builds_user_content() {
        assert_eq!(user_content("hi", &[]), json!("hi"));
        let c = user_content("look", &[PathBuf::from("missing.png"), PathBuf::from("notes.txt")]);
        let text = c[0]["text"].as_str().unwrap();
        assert!(text.starts_with("look") && text.contains("missing.png") && text.contains("notes.txt"));
    }
}
