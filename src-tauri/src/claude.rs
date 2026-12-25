use crate::config::{self, Config};
use crate::{models, tokens};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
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
    ToolDetail {
        name: String,
        #[serde(flatten)]
        detail: ToolInfo,
    },
    ToolEnd { is_error: bool, found: bool },
    Done { is_error: bool, result: Option<String>, usage: Option<Usage> },
    /// `exited`: the Claude Code process ended (so its turn and agents did too).
    Error { message: String, exited: bool },
    /// Claude Code wants approval for a tool (or answers, for AskUserQuestion / ExitPlanMode).
    PermissionRequest {
        request_id: String,
        tool_name: String,
        input: Value,
        description: Option<String>,
        /// See `session_rules`.
        suggestions: Vec<Value>,
    },
    PermissionCancelled { request_id: String },
    /// Plan usage (absent for API keys).
    Limits { five_hour: Option<LimitWindow>, seven_day: Option<LimitWindow> },
    /// Subagents run in the background by default, so they can outlive the turn's `Done`.
    AgentStarted { id: String, tool_use_id: String, description: String, agent_type: String, prompt: String },
    AgentText { tool_use_id: String, text: String },
    AgentTool { tool_use_id: String, name: String, detail: ToolInfo },
    AgentDone {
        id: String,
        tool_use_id: String,
        /// "completed", "failed" or "stopped".
        status: &'static str,
        summary: String,
        tokens: u64,
        tool_uses: u64,
        duration_ms: u64,
    },
    Reset,
}

/// What a tool call works on.
#[derive(Serialize, Clone, Debug)]
pub struct ToolInfo {
    pub command: Option<String>,
    pub file_path: Option<String>,
}

fn tool_info(input: &Value) -> ToolInfo {
    let s = |k: &str| input[k].as_str().map(String::from);
    ToolInfo { command: s("command"), file_path: s("file_path").or_else(|| s("notebook_path")) }
}

#[derive(Serialize, Clone, Debug)]
pub struct LimitWindow {
    /// Fraction used, 0-1.
    pub utilization: f64,
    /// Unix seconds.
    pub resets_at: u64,
}

/// Tokens and cost of the whole conversation, subagents included.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct Usage {
    /// Uncached input plus cache writes.
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// The same context read again at every step, so not part of `input_tokens`.
    pub cache_read_tokens: u64,
    pub cost_usd: f64,
    /// What was really said and done in the chat, partly estimated: the main agent's output, the
    /// user's messages and the tool results, without Claude Code's own setup.
    pub chat_tokens: u64,
}

impl Usage {
    fn zip(self, o: Self, n: impl Fn(u64, u64) -> u64, f: impl Fn(f64, f64) -> f64) -> Self {
        Self {
            input_tokens: n(self.input_tokens, o.input_tokens),
            output_tokens: n(self.output_tokens, o.output_tokens),
            cache_read_tokens: n(self.cache_read_tokens, o.cache_read_tokens),
            cost_usd: f(self.cost_usd, o.cost_usd),
            chat_tokens: n(self.chat_tokens, o.chat_tokens),
        }
    }
    fn plus(self, o: Self) -> Self {
        self.zip(o, |a, b| a + b, |a, b| a + b)
    }
    fn minus(self, o: Self) -> Self {
        self.zip(o, u64::saturating_sub, |a, b| (a - b).max(0.0))
    }
    fn max(self, o: Self) -> Self {
        self.zip(o, u64::max, f64::max)
    }
}

/// Sums a `modelUsage` object over its models.
fn model_usage(v: &Value) -> Option<Usage> {
    let models = v.as_object()?;
    Some(models.values().fold(Usage::default(), |sum, m| {
        let n = |k: &str| m[k].as_u64().unwrap_or(0);
        sum.plus(Usage {
            input_tokens: n("inputTokens") + n("cacheCreationInputTokens"),
            output_tokens: n("outputTokens"),
            cache_read_tokens: n("cacheReadInputTokens"),
            cost_usd: m["costUSD"].as_f64().unwrap_or(0.0),
            chat_tokens: 0,
        })
    }))
}

/// Keeps the conversation's total across process restarts. Claude Code's own running total can't
/// be used as is: it's saved on a clean exit only, so after a kill `--resume` restores an older
/// one (or none). What each result adds is reliable, though.
#[derive(Default)]
struct Totals {
    total: Usage,
    /// Claude Code's running total at this process's latest result, if it had one yet.
    process: Option<Usage>,
    /// Tokens since the last result (without cost; a subagent's output is estimated, as its
    /// messages arrive without one). Counted only if the process is killed before it can report
    /// them.
    unreported: Usage,
    /// Subagent messages in `unreported`: they arrive one line per block.
    agent_messages: HashSet<String>,
    /// The message being streamed, whose real output count only arrives at its end: bytes so
    /// far, and Claude Code's own estimate of the (hidden) thinking.
    streamed: usize,
    thinking: u64,
}

impl Totals {
    fn result(&mut self, v: &Value) {
        let Some(now) = model_usage(&v["modelUsage"]) else { return };
        let added = model_usage(&v["model_usage_since_last_result"]).or(self.process.map(|p| now.minus(p)));
        self.total = self.total.plus(added.unwrap_or_default());
        if self.process.is_none() {
            // a session resumed from disk: Claude Code may know what it used before
            self.total = self.total.max(now);
        }
        self.process = Some(now);
        self.unreported = Usage::default();
        self.agent_messages.clear();
    }

    fn stream_event(&mut self, e: &Value) {
        let (u, output) = match e["type"].as_str() {
            Some("message_start") => (&e["message"]["usage"], false),
            Some("message_delta") => (&e["usage"], true),
            Some("content_block_delta") => {
                let d = &e["delta"];
                self.streamed += d["text"].as_str().or(d["partial_json"].as_str()).map_or(0, str::len);
                return;
            }
            _ => return,
        };
        self.streamed = 0;
        self.thinking = 0;
        let n = |k: &str| u[k].as_u64().unwrap_or(0);
        if output {
            self.total.chat_tokens += n("output_tokens");
        }
        self.unreported = self.unreported.plus(if output {
            Usage { output_tokens: n("output_tokens"), ..Default::default() }
        } else {
            Usage {
                input_tokens: n("input_tokens") + n("cache_creation_input_tokens"),
                cache_read_tokens: n("cache_read_input_tokens"),
                ..Default::default()
            }
        });
    }

    fn agent_message(&mut self, m: &Value) {
        let n = |k: &str| m["usage"][k].as_u64().unwrap_or(0);
        let output = m["content"].as_array().into_iter().flatten().map(|b| match b["type"].as_str() {
            Some("text") => b["text"].as_str().map_or(0, str::len),
            Some("tool_use") => b["input"].to_string().len(),
            _ => 0,
        });
        self.unreported.output_tokens += tokens::from_len(output.sum());
        if self.agent_messages.insert(m["id"].as_str().unwrap_or_default().into()) {
            self.unreported.input_tokens += n("input_tokens") + n("cache_creation_input_tokens");
            self.unreported.cache_read_tokens += n("cache_read_input_tokens");
        }
    }

    fn process_ended(&mut self) {
        self.agent_messages.clear();
        self.total.chat_tokens += tokens::from_len(std::mem::take(&mut self.streamed)) + std::mem::take(&mut self.thinking);
        self.total = self.total.plus(std::mem::take(&mut self.unreported));
        self.process = None;
    }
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
    /// Settings changed mid-turn: restart (with --resume) once the turn and its agents finish.
    Restart,
    /// Workspace changed mid-turn: start a fresh session once they finish.
    Reset,
}

/// A subagent that is still running.
struct Agent {
    id: String,
    tool_use_id: String,
    /// Latest progress, for agents that end without reporting their usage.
    tokens: u64,
    tool_uses: u64,
    duration_ms: u64,
    /// Started by the main agent, not by another subagent.
    top_level: bool,
    /// Final status from `task_updated`, held back until `task_notification` brings the summary.
    ended: Option<&'static str>,
}

impl Agent {
    fn progress(&mut self, usage: &Value) {
        let n = |k: &str, old: u64| usage[k].as_u64().unwrap_or(old);
        self.tokens = n("total_tokens", self.tokens);
        self.tool_uses = n("tool_uses", self.tool_uses);
        self.duration_ms = n("duration_ms", self.duration_ms);
    }

    fn done(self, status: &'static str, summary: &str) -> ClawdEvent {
        ClawdEvent::AgentDone {
            id: self.id,
            tool_use_id: self.tool_use_id,
            status,
            summary: summary.into(),
            tokens: self.tokens,
            tool_uses: self.tool_uses,
            duration_ms: self.duration_ms,
        }
    }
}

/// None while the task is still going.
fn final_status(status: &Value) -> Option<&'static str> {
    match status.as_str()? {
        "completed" => Some("completed"),
        "failed" | "error" => Some("failed"),
        "killed" | "stopped" | "cancelled" => Some("stopped"),
        _ => None,
    }
}

const EXIT_WAIT: Duration = Duration::from_secs(3);

/// Polls `done` for at most `max`; false if it didn't happen.
fn wait_until(max: Duration, mut done: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + max;
    while !done() {
        if Instant::now() > end {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
    true
}

/// How long to wait for a turn that starts by itself before applying a deferred change.
const FOLLOW_UP_WAIT: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Inner {
    child: Option<Child>,
    /// Lines for its stdin, written by a thread of their own: a large message (images) blocks until
    /// Claude Code has read it. Dropping it closes stdin.
    stdin: Option<Sender<String>>,
    /// `config_args` the process was started with.
    config_args: Vec<String>,
    /// The folder `session_id` belongs to, once a process has run there.
    workspace: Option<PathBuf>,
    session_id: Option<String>,
    /// Bumped on every spawn/kill so reader threads of a dead process go quiet.
    generation: u64,
    /// A turn is in progress (message sent or started by itself, no `result` yet).
    busy: bool,
    /// Bumped whenever a turn starts.
    turn: u64,
    /// Another turn probably starts by itself: a background task reported back, or a message was
    /// sent during a turn. Not certain, as the running turn may pick those up too.
    follow_up: bool,
    pending: Pending,
    agents: Vec<Agent>,
    /// Open permission requests: their tool and the rules offered with them.
    offered: HashMap<String, (String, Vec<Value>)>,
    /// Agent id -> the tool_use_id it was first started with. A finished agent continued via
    /// SendMessage starts under a new one, but its lines keep the first as their parent.
    agent_calls: HashMap<String, String>,
    usage: Totals,
}

impl Inner {
    /// Updates the state from one stream-json line and returns the UI events for it.
    fn observe(&mut self, v: &Value) -> Vec<ClawdEvent> {
        // Resuming a killed session starts with an empty turn of its own, about the agents that
        // died with it. The turn for the message that was sent comes right after.
        let about_lost_agents = v["type"] == "result" && v["num_turns"] == 0 && v["origin"]["kind"] == "task-notification";
        if about_lost_agents && self.busy && self.usage.process.is_none() {
            return vec![];
        }
        let mut out = Vec::new();
        let text = |k: &str| v[k].as_str().unwrap_or_default().to_string();
        let agent = self.agents.iter().position(|a| v["task_id"] == a.id.as_str());
        match (v["type"].as_str().unwrap_or_default(), v["subtype"].as_str().unwrap_or_default()) {
            // sent at the start of every turn
            ("system", "init") => {
                if let Some(id) = v["session_id"].as_str() {
                    if self.session_id.as_deref().is_some_and(|old| old != id) {
                        self.usage.total = Usage::default();
                    }
                    self.session_id = Some(id.into());
                }
                self.busy = true;
                self.turn += 1;
                self.follow_up = false;
            }
            ("system", "task_started") if v["task_type"] == "local_agent" && agent.is_none() => {
                let tool_use_id =
                    self.agent_calls.entry(text("task_id")).or_insert_with(|| text("tool_use_id")).clone();
                self.agents.push(Agent {
                    id: text("task_id"),
                    tool_use_id: tool_use_id.clone(),
                    tokens: 0,
                    tool_uses: 0,
                    duration_ms: 0,
                    top_level: v["spawn_depth"].as_u64().unwrap_or(1) <= 1,
                    ended: None,
                });
                out.push(ClawdEvent::AgentStarted {
                    id: text("task_id"),
                    tool_use_id,
                    description: text("description"),
                    agent_type: text("subagent_type"),
                    prompt: text("prompt"),
                });
            }
            ("system", "task_progress") => {
                if let Some(i) = agent {
                    self.agents[i].progress(&v["usage"]);
                }
            }
            ("system", "task_updated") => {
                if let (Some(i), Some(status)) = (agent, final_status(&v["patch"]["status"])) {
                    self.agents[i].ended = Some(status);
                }
            }
            ("system", "task_notification") => {
                self.follow_up = true;
                if let (Some(i), Some(status)) = (agent, final_status(&v["status"])) {
                    let mut a = self.agents.remove(i);
                    a.progress(&v["usage"]);
                    // a background agent's report goes to the main agent as a message; that of
                    // a foreground one comes as the tool's result
                    if a.top_level && v["summary_is_report"] == true {
                        self.usage.total.chat_tokens += tokens::from_len(v["summary"].as_str().map_or(0, str::len));
                    }
                    out.push(a.done(status, v["summary"].as_str().unwrap_or_default()));
                }
            }
            // by now a notification would have arrived
            ("system", "background_tasks_changed") => out.extend(self.take_ended()),
            ("result", _) => {
                out.extend(self.take_ended());
                self.busy = false;
                self.usage.result(v);
            }
            ("system", "thinking_tokens") if v["parent_tool_use_id"].is_null() => {
                self.usage.thinking += v["estimated_tokens_delta"].as_u64().unwrap_or(0);
            }
            ("user", _) if v["parent_tool_use_id"].is_null() => {
                self.usage.total.chat_tokens += tokens::tool_results(&v["message"]["content"]);
            }
            ("assistant", _) if v["parent_tool_use_id"].is_string() => self.usage.agent_message(&v["message"]),
            ("stream_event", _) if v["parent_tool_use_id"].is_null() => self.usage.stream_event(&v["event"]),
            _ => {}
        }
        out.extend(map_line(v));
        for ev in &mut out {
            match ev {
                ClawdEvent::Done { usage, .. } => *usage = Some(self.usage.total).filter(|u| *u != Usage::default()),
                ClawdEvent::PermissionRequest { request_id, tool_name, suggestions, .. } => {
                    self.offered.insert(request_id.clone(), (tool_name.clone(), suggestions.clone()));
                }
                ClawdEvent::PermissionCancelled { request_id } => {
                    self.offered.remove(request_id);
                }
                _ => {}
            }
        }
        out
    }

    fn take_ended(&mut self) -> Vec<ClawdEvent> {
        let (ended, running) = std::mem::take(&mut self.agents).into_iter().partition(|a| a.ended.is_some());
        self.agents = running;
        let ended: Vec<Agent> = ended;
        ended.into_iter().map(|a| (a.ended.unwrap_or("stopped"), a)).map(|(s, a)| a.done(s, "")).collect()
    }

    /// Neither a turn nor a subagent is running.
    fn idle(&self) -> bool {
        !self.busy && self.agents.is_empty()
    }

    fn drop_session(&mut self) {
        self.session_id = None;
        self.workspace = None;
        self.agent_calls.clear();
        self.usage = Totals::default();
    }

    /// The process is gone (or about to be): its agents end with it, and a deferred settings
    /// change needs nothing more, as the next message starts a new process.
    fn process_ended(&mut self) -> Vec<ClawdEvent> {
        self.generation += 1;
        self.stdin = None;
        self.busy = false;
        self.follow_up = false;
        self.usage.process_ended();
        // a deferred workspace switch still has to drop the old folder's session
        if std::mem::take(&mut self.pending) == Pending::Reset {
            self.drop_session();
        }
        // nobody waits for these answers any more
        let mut out: Vec<_> = self.offered.drain().map(|(request_id, _)| ClawdEvent::PermissionCancelled { request_id }).collect();
        out.extend(self.agents.drain(..).map(|a| (a.ended.unwrap_or("stopped"), a)).map(|(s, a)| a.done(s, "")));
        out
    }
}

#[derive(Default, Clone)]
pub struct Bridge(Arc<Mutex<Inner>>);

fn emit(app: &AppHandle, ev: ClawdEvent) {
    let _ = app.emit("clawd", ev);
}

pub fn find_claude(cfg: &Config) -> Option<PathBuf> {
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

pub fn hide_window(cmd: &mut Command) {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Kills Claude Code together with anything it started (e.g. a running Bash tool), so Stop
/// really stops and no orphans keep editing files.
pub fn kill_tree(child: &mut Child) {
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
    if let Some(e) = models::effort(&models::list(), config::model(cfg), config::effort(cfg)) {
        args.extend(["--effort".into(), e]);
    }
    let mut off: Vec<String> = config::switched_off(&cfg.tools).cloned().collect();
    // `skillOverrides` doesn't apply to skills that come with a plugin; this rule blocks them all
    off.extend(config::switched_off(&cfg.skills).map(|s| format!("Skill({s})")));
    if !off.is_empty() {
        args.push("--disallowedTools".into());
        args.extend(off);
    }
    args
}

/// Settings for this session only (--settings), on top of the user's own, which stay untouched.
fn session_settings(cfg: &Config) -> Option<Value> {
    let skills: serde_json::Map<_, _> = config::switched_off(&cfg.skills).map(|s| (s.clone(), json!("off"))).collect();
    let plugins: serde_json::Map<_, _> = config::switched_off(&cfg.plugins).map(|p| (p.clone(), json!(false))).collect();
    let mut s = serde_json::Map::new();
    if !skills.is_empty() {
        s.insert("skillOverrides".into(), skills.into());
    }
    if !plugins.is_empty() {
        s.insert("enabledPlugins".into(), plugins.into());
    }
    (!s.is_empty()).then(|| s.into())
}

/// The arguments that follow from the config; a change needs a new process.
fn config_args(cfg: &Config) -> Vec<String> {
    let mut args = settings_args(cfg);
    if let Some(s) = session_settings(cfg) {
        args.extend(["--settings".into(), s.to_string()]);
    }
    if !cfg.system_prompt.is_empty() {
        args.extend(["--append-system-prompt".into(), cfg.system_prompt.clone()]);
    }
    args
}

/// Puts the tools, skills and plugins an `init` line reports into the config.
fn remember_offer(app: &AppHandle, init: &Value) {
    let names = |k: &str, field: Option<&str>| -> Vec<String> {
        let items = init[k].as_array().into_iter().flatten();
        items.filter_map(|i| field.map_or(i, |f| &i[f]).as_str().map(String::from)).collect()
    };
    let (tools, skills, plugins) = (names("tools", None), names("skills", None), names("plugins", Some("source")));
    if tools.is_empty() {
        return;
    }
    // connectors load in the background, so the first turn may not have their tools yet
    let servers: Vec<String> = names("mcp_servers", Some("name"))
        .iter()
        .map(|s| format!("mcp__{}__", s.replace(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'), "_")))
        .collect();
    let merge = |c: &mut Config| {
        config::merge_switches(&mut c.tools, &tools, |t| servers.iter().any(|s| t.starts_with(s.as_str())));
        config::merge_switches(&mut c.skills, &skills, |_| false);
        config::merge_switches(&mut c.plugins, &plugins, |_| false);
    };
    config::update_quietly(app, merge);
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

fn limit_window(v: &Value) -> Option<LimitWindow> {
    Some(LimitWindow { utilization: v["utilization"].as_f64()?, resets_at: v["resetsAt"].as_u64()? })
}

/// The allow rules among Claude Code's suggestions, limited to the session (it suggests to save
/// them to the project). The others aren't offered: a mode change is the user's own setting, and
/// extra folders open up more than the request at hand.
fn session_rules(suggestions: &Value) -> Vec<Value> {
    let all = suggestions.as_array().into_iter().flatten();
    all.filter(|s| s["type"] == "addRules" && s["behavior"] == "allow" && s["rules"].as_array().is_some_and(|r| !r.is_empty()))
        .map(|s| json!({"type": "addRules", "rules": s["rules"], "behavior": "allow", "destination": "session"}))
        .collect()
}

/// Limits what an answer from the page may change to this session: the rules `offered` with the
/// request, and the mode an approved plan continues in. `tool` is None for an unknown request.
fn limit_response(mut response: Value, tool: Option<&str>, offered: &[Value]) -> Value {
    let Some(r) = response.as_object_mut() else { return response };
    // a plan can ask for commands to run without asking; approving it doesn't include those
    if tool.is_none_or(|t| t == "ExitPlanMode") {
        if let Some(input) = r.get_mut("updatedInput").and_then(Value::as_object_mut) {
            input.remove("allowedPrompts");
        }
    }
    let Some(updates) = r.remove("updatedPermissions") else { return response };
    let updates: Vec<Value> = updates
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|u| {
            let known_mode = || config::PERMISSION_MODES.iter().any(|(id, _)| u["mode"] == *id);
            if u["type"] == "setMode" && known_mode() {
                return Some(json!({"type": "setMode", "mode": u["mode"], "destination": "session"}));
            }
            offered.contains(u).then(|| u.clone())
        })
        .collect();
    if !updates.is_empty() && r.get("behavior").is_some_and(|b| b == "allow") {
        r.insert("updatedPermissions".into(), updates.into());
    }
    response
}

/// Maps one stream-json line from Claude Code to UI events (those that need no state; the rest
/// come from `Inner::observe`).
fn map_line(v: &Value) -> Vec<ClawdEvent> {
    let parent = v["parent_tool_use_id"].as_str();
    let top_level = parent.is_none();
    match v["type"].as_str() {
        Some("system") if v["subtype"] == "init" => v["session_id"]
            .as_str()
            .map(|s| vec![ClawdEvent::Ready { session_id: s.into() }])
            .unwrap_or_default(),
        Some("stream_event") if top_level => {
            let e = &v["event"];
            match e["type"].as_str() {
                Some("content_block_start") => match e["content_block"]["type"].as_str() {
                    Some("tool_use") | Some("server_tool_use") => vec![ClawdEvent::ToolStart {
                        name: e["content_block"]["name"].as_str().unwrap_or("?").into(),
                    }],
                    Some("thinking") => vec![ClawdEvent::Thinking],
                    _ => vec![],
                },
                Some("content_block_delta") if e["delta"]["type"] == "text_delta" => {
                    vec![ClawdEvent::TextDelta {
                        text: e["delta"]["text"].as_str().unwrap_or("").into(),
                    }]
                }
                _ => vec![],
            }
        }
        Some("assistant") => blocks(v)
            .filter_map(|b| {
                let name = || b["name"].as_str().unwrap_or("?").to_string();
                match (b["type"].as_str()?, parent) {
                    ("tool_use", None) => Some(ClawdEvent::ToolDetail { name: name(), detail: tool_info(&b["input"]) }),
                    ("tool_use", Some(id)) => {
                        Some(ClawdEvent::AgentTool { tool_use_id: id.into(), name: name(), detail: tool_info(&b["input"]) })
                    }
                    ("text", Some(id)) => {
                        let text = b["text"].as_str().filter(|t| !t.trim().is_empty())?;
                        Some(ClawdEvent::AgentText { tool_use_id: id.into(), text: text.into() })
                    }
                    _ => None,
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
            usage: None,
        }],
        Some("rate_limit_event") => {
            let w = &v["rate_limit_info"]["unifiedWindows"];
            let (five_hour, seven_day) = (limit_window(&w["five_hour"]), limit_window(&w["seven_day"]));
            if five_hour.is_none() && seven_day.is_none() {
                return vec![];
            }
            vec![ClawdEvent::Limits { five_hour, seven_day }]
        }
        Some("control_request") if v["request"]["subtype"] == "can_use_tool" => {
            let r = &v["request"];
            vec![ClawdEvent::PermissionRequest {
                request_id: v["request_id"].as_str().unwrap_or_default().into(),
                tool_name: r["tool_name"].as_str().unwrap_or("?").into(),
                input: r["input"].clone(),
                description: r["description"].as_str().map(String::from),
                suggestions: session_rules(&r["permission_suggestions"]),
            }]
        }
        Some("control_cancel_request") => vec![ClawdEvent::PermissionCancelled {
            request_id: v["request_id"].as_str().unwrap_or_default().into(),
        }],
        _ => vec![],
    }
}

/// The cmd.exe arguments that `start` a program in a new console. Values come from the config, so
/// everything is quoted to be taken literally.
#[cfg(windows)]
fn start_line(dir: &Path, bin: &Path, args: &[String]) -> Result<String, String> {
    // start runs a .cmd through a second cmd.exe, which would expand %VAR% after all
    let script = !bin.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe"));
    if script && args.iter().any(|a| a.contains('%')) {
        return Err("Remote Control doesn't work with a % in config.json (allowed_tools, model, tools or skills).".into());
    }
    let quote = |s: &str| {
        // cmd expands %VAR% even inside quotes; `%cd:~,%` expands to nothing and splits the
        // name (Rust's own escaping for batch files does the same)
        let s = s.replace(['"', '\r', '\n'], "").replace('%', "%%cd:~,%");
        // a trailing backslash would escape the closing quote
        let slashes = s.len() - s.trim_end_matches('\\').len();
        format!("\"{s}{}\"", "\\".repeat(slashes))
    };
    let (dir, bin) = (dir.to_string_lossy(), bin.to_string_lossy());
    let mut line = format!("/E:ON /V:OFF /D /C start {} /D {} {}", quote("Clawd Remote Control"), quote(&dir), quote(&bin));
    for a in args {
        line += " ";
        line += &quote(a);
    }
    Ok(line)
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
        let config_args = config_args(&cfg);
        args.extend(config_args.iter().cloned());
        if let Some(id) = &inner.session_id {
            args.extend(["--resume".into(), id.clone()]);
        }

        // No `cmd /C` wrapper: Rust escapes .cmd/.bat arguments safely itself (and refuses
        // ones it can't), whereas cmd would interpret & | % in model names or prompts.
        let workspace = config::workspace(app, &cfg);
        let mut cmd = Command::new(&bin);
        cmd.args(&args)
            .current_dir(&workspace)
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
        let mut stdin = child.stdin.take().unwrap();
        let (tx, rx) = channel::<String>();
        thread::spawn(move || {
            for line in rx {
                // the process is gone: its stdout has ended too, which is where that's handled
                if stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).is_err() {
                    break;
                }
            }
        });
        inner.stdin = Some(tx);
        inner.workspace = Some(workspace);
        inner.child = Some(child);
        inner.config_args = config_args;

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
                    let inner = me.0.lock().unwrap();
                    if inner.generation != gen {
                        return;
                    }
                    if let Some(s) = &inner.stdin {
                        let _ = s.send(format!("{reply}\n"));
                    }
                    continue;
                }
                // State changes happen under the lock before the UI hears about them, so a
                // message sent right after "done" can't be killed by a pending restart, and
                // events from a process that was just replaced are dropped. Emitting under the
                // lock keeps an agent's events ahead of the "stopped" a concurrent kill sends.
                let mut inner = me.0.lock().unwrap();
                if inner.generation != gen {
                    return;
                }
                let mut permissions = Vec::new();
                for ev in inner.observe(&v) {
                    if matches!(ev, ClawdEvent::PermissionRequest { .. }) {
                        permissions.push(ev);
                    } else {
                        emit(&app, ev);
                    }
                }
                if v["type"] == "result" || v["type"] == "system" {
                    me.settle_later(&app, &inner);
                }
                drop(inner);
                if v["type"] == "system" && v["subtype"] == "init" {
                    remember_offer(&app, &v);
                }
                for ev in permissions {
                    // Claude Code blocks until answered; a hidden chat would stall forever.
                    // Shown without taking the keyboard from whatever the user is doing.
                    // Not under the lock: this waits for the main thread, which may want it.
                    crate::placement::open_chat(&app, false);
                    // stopped or cancelled in the meantime: nobody waits for the answer
                    let inner = me.0.lock().unwrap();
                    let open = matches!(&ev, ClawdEvent::PermissionRequest { request_id, .. } if inner.offered.contains_key(request_id));
                    if inner.generation == gen && open {
                        emit(&app, ev);
                    }
                }
            }
            let child = {
                let mut inner = me.0.lock().unwrap();
                if inner.generation != gen {
                    return;
                }
                inner.child.take()
            };
            // Without the lock, and neither wait is endless: Claude Code might hang while exiting,
            // and something it started can keep stderr open.
            let code = child.and_then(|mut c| {
                if !wait_until(EXIT_WAIT, || !matches!(c.try_wait(), Ok(None))) {
                    kill_tree(&mut c);
                }
                c.wait().ok()?.code()
            });
            wait_until(Duration::from_millis(500), || err_thread.is_finished());
            let stderr = tail.lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n");
            let mut inner = me.0.lock().unwrap();
            if inner.generation != gen {
                return;
            }
            // from --resume; it would fail the same way every time
            let lost = stderr.contains("No conversation found with session ID");
            for ev in inner.process_ended() {
                emit(&app, ev);
            }
            let message = if lost {
                inner.drop_session();
                "This chat can't be continued, its saved copy is gone. Send again to start a new one.".into()
            } else {
                format!(
                    "Claude Code stopped (exit {}). {}",
                    code.map_or("?".into(), |c| c.to_string()),
                    if stderr.is_empty() { "Send again to resume.".into() } else { stderr }
                )
            };
            drop(inner);
            emit(&app, ClawdEvent::Error { exited: true, message });
        });
        Ok(())
    }

    pub fn send(&self, app: &AppHandle, text: &str, files: &[PathBuf]) -> Result<(), String> {
        let content = user_content(text, files);
        let line = json!({"type": "user", "message": {"role": "user", "content": &content}}).to_string() + "\n";
        let cfg = config::load(app);
        let mut inner = self.0.lock().unwrap();
        // config.json was edited by hand; sessions belong to their workspace
        if inner.pending == Pending::None && inner.workspace.as_ref().is_some_and(|w| *w != config::workspace(app, &cfg)) {
            inner.pending = Pending::Reset;
        }
        // A deferred change waiting only for a possible follow-up turn applies to this message
        // already. A new workspace does even if agents still run in the old one: the message
        // is meant for the new folder.
        let apply = match inner.pending {
            // edited by hand as well
            Pending::None => inner.stdin.is_some() && inner.idle() && !inner.follow_up && inner.config_args != config_args(&cfg),
            Pending::Restart => inner.idle() && !inner.follow_up,
            Pending::Reset => !inner.busy,
        };
        if apply {
            Self::kill(app, &mut inner);
        }
        // the second try is for a process that died without this having been noticed yet
        for _ in 0..2 {
            if inner.stdin.is_none() {
                self.spawn(app, &mut inner)?;
            }
            if inner.stdin.as_ref().is_some_and(|s| s.send(line.clone()).is_ok()) {
                inner.usage.total.chat_tokens += tokens::content(&content);
                inner.follow_up |= inner.busy;
                inner.busy = true;
                inner.turn += 1;
                return Ok(());
            }
            Self::kill(app, &mut inner);
        }
        Err("Couldn't talk to Claude Code.".into())
    }

    fn kill(app: &AppHandle, inner: &mut Inner) {
        for ev in inner.process_ended() {
            emit(app, ev);
        }
        if let Some(mut c) = inner.child.take() {
            kill_tree(&mut c);
            let _ = c.wait();
        }
    }

    /// Stops expecting a follow-up turn after a while, and applies a deferred change unless
    /// another turn or an agent is running by then.
    fn settle_later(&self, app: &AppHandle, inner: &Inner) {
        if !inner.idle() || (inner.pending == Pending::None && !inner.follow_up) {
            return;
        }
        let (me, app, generation, turn) = (self.clone(), app.clone(), inner.generation, inner.turn);
        thread::spawn(move || {
            thread::sleep(FOLLOW_UP_WAIT);
            let mut inner = me.0.lock().unwrap();
            if inner.generation != generation || inner.turn != turn || !inner.idle() {
                return;
            }
            inner.follow_up = false;
            if inner.pending != Pending::None {
                Self::kill(&app, &mut inner);
            }
        });
    }

    /// Picks up new settings (model/effort/permissions): the process restarts with --resume on
    /// the next message. Waits for a running turn and its agents instead of cutting them off.
    pub fn restart_when_idle(&self, app: &AppHandle) {
        self.when_idle(app, Pending::Restart);
    }

    /// Like restart_when_idle, but starts a fresh session (sessions belong to a workspace).
    pub fn reset_when_idle(&self, app: &AppHandle) {
        self.when_idle(app, Pending::Reset);
    }

    fn when_idle(&self, app: &AppHandle, what: Pending) {
        let mut inner = self.0.lock().unwrap();
        // a pending reset must not be downgraded to a restart
        if inner.pending != Pending::Reset {
            inner.pending = what;
        }
        if inner.idle() && !inner.follow_up {
            Self::kill(app, &mut inner);
        } else {
            self.settle_later(app, &inner);
        }
    }

    /// Answers a PermissionRequest. `response` is Claude Code's permission result, e.g.
    /// `{"behavior":"allow","updatedInput":{..}}` or `{"behavior":"deny","message":".."}`.
    pub fn respond(&self, request_id: &str, response: Value) -> Result<(), String> {
        let mut inner = self.0.lock().unwrap();
        let (tool, offered) = inner.offered.remove(request_id).unzip();
        let response = limit_response(response, tool.as_deref(), &offered.unwrap_or_default());
        let line = json!({
            "type": "control_response",
            "response": {"subtype": "success", "request_id": request_id, "response": response},
        })
        .to_string()
            + "\n";
        let sent = inner.stdin.as_ref().is_some_and(|s| s.send(line).is_ok());
        if sent { Ok(()) } else { Err("Claude Code isn't running any more.".into()) }
    }

    /// Switches to a saved session; the next message continues it with --resume. `chat_tokens`
    /// is the estimate from its transcript; returns the one to go on from.
    pub fn resume(&self, app: &AppHandle, session_id: &str, chat_tokens: u64) -> u64 {
        let mut inner = self.0.lock().unwrap();
        Self::kill(app, &mut inner);
        if inner.session_id.as_deref() != Some(session_id) {
            inner.drop_session();
            inner.session_id = Some(session_id.into());
            inner.workspace = Some(config::workspace(app, &config::load(app)));
        }
        let total = &mut inner.usage.total.chat_tokens;
        // the current session's own count is the better one, unless it went on elsewhere
        // (Remote Control)
        *total = chat_tokens.max(*total);
        *total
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
        if !inner.idle() {
            return Err("Clawd is still working. Let him finish (or stop him) first.".into());
        }
        let cfg = config::load(app);
        let bin = find_claude(&cfg).ok_or("Claude Code not found. Set claude_path in config.json.")?;
        let mut args = settings_args(&cfg);
        if let Some(id) = &inner.session_id {
            args.extend(["--resume".into(), id.clone()]);
        }
        if let Some(s) = session_settings(&cfg) {
            // by file: JSON doesn't survive the quoting below
            let file = config::path(app).with_file_name("session-settings.json");
            std::fs::write(&file, s.to_string()).map_err(|e| format!("Couldn't write {}: {e}", file.display()))?;
            args.extend(["--settings".into(), file.to_string_lossy().into()]);
        }
        args.extend(["--remote-control".into(), "Clawd".into()]);
        let dir = config::workspace(app, &cfg);
        Self::kill(app, &mut inner);
        drop(inner);

        #[cfg(windows)]
        let mut cmd = {
            // `start` gives Claude Code a console of its own
            let mut cmd = Command::new("cmd");
            cmd.raw_arg(start_line(&dir, &bin, &args)?).creation_flags(CREATE_NO_WINDOW);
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
    pub fn cancel(&self, app: &AppHandle) {
        Self::kill(app, &mut self.0.lock().unwrap());
    }

    pub fn reset(&self, app: &AppHandle) {
        let mut inner = self.0.lock().unwrap();
        Self::kill(app, &mut inner);
        inner.drop_session();
        emit(app, ClawdEvent::Reset);
    }

    pub fn shutdown(&self, app: &AppHandle) {
        Self::kill(app, &mut self.0.lock().unwrap());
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
        assert!(matches!(&map_line(&detail)[..], [ClawdEvent::ToolDetail { detail: ToolInfo { command: Some(c), .. }, .. }] if c == "npm run build"));
    }

    const AGENT: &str = "abdb6fcc760f7adae";
    const TOOL: &str = "toolu_015ZVGyj63ZcUxLYHhSp2VGW";

    fn init(id: &str) -> Value {
        json!({"type":"system","subtype":"init","session_id":id})
    }
    fn started() -> Value {
        json!({"type":"system","subtype":"task_started","task_id":AGENT,"tool_use_id":TOOL,"description":"Reply with hi",
            "subagent_type":"general-purpose","is_backgrounded":true,"task_type":"local_agent","prompt":"reply with the word hi"})
    }
    fn updated(status: &str) -> Value {
        json!({"type":"system","subtype":"task_updated","task_id":AGENT,"patch":{"status":status,"end_time":1798216711285u64}})
    }
    fn notified() -> Value {
        json!({"type":"system","subtype":"task_notification","task_id":AGENT,"tool_use_id":TOOL,"status":"completed",
            "summary":"hi","usage":{"total_tokens":21315,"tool_uses":0,"duration_ms":927}})
    }
    fn haiku(input: u64, write: u64, read: u64, output: u64, cost: f64) -> Value {
        json!({"claude-haiku-5-5":{"inputTokens":input,"outputTokens":output,"cacheReadInputTokens":read,
            "cacheCreationInputTokens":write,"costUSD":cost}})
    }
    fn result(total: Value, since: Value) -> Value {
        json!({"type":"result","subtype":"success","is_error":false,"result":"ok",
            "modelUsage":total,"model_usage_since_last_result":since})
    }
    fn done_usage(evs: &[ClawdEvent]) -> Usage {
        match evs {
            [ClawdEvent::Done { usage: Some(u), .. }] => *u,
            _ => panic!("{evs:?}"),
        }
    }

    #[test]
    fn maps_limits() {
        let v = json!({"type":"rate_limit_event","rate_limit_info":{"status":"allowed","unifiedWindows":{
            "five_hour":{"utilization":0.01,"resetsAt":1798233600,"status":"allowed"},
            "seven_day":{"utilization":0.17,"resetsAt":1798527600,"status":"allowed"}}}});
        assert_eq!(
            serde_json::to_value(&map_line(&v)[0]).unwrap(),
            json!({"kind":"limits","five_hour":{"utilization":0.01,"resets_at":1798233600},
                "seven_day":{"utilization":0.17,"resets_at":1798527600}})
        );
        assert!(map_line(&json!({"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}})).is_empty());
    }

    #[test]
    fn keeps_subagents_out_of_the_main_log() {
        let ev = json!({"type":"stream_event","parent_tool_use_id":TOOL,"event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"Bash"}}});
        assert!(map_line(&ev).is_empty());
        let result = json!({"type":"user","parent_tool_use_id":TOOL,"message":{"content":[{"type":"tool_result","content":"x"}]}});
        assert!(map_line(&result).is_empty());
        let call = json!({"type":"assistant","parent_tool_use_id":TOOL,"message":{"content":[
            {"type":"text","text":"hi"},{"type":"tool_use","name":"Bash","input":{"command":"ls"}}]}});
        let evs = map_line(&call);
        assert!(matches!(&evs[0], ClawdEvent::AgentText { tool_use_id, text } if tool_use_id == TOOL && text == "hi"));
        assert_eq!(
            serde_json::to_value(&evs[1]).unwrap(),
            json!({"kind":"agent_tool","tool_use_id":TOOL,"name":"Bash","detail":{"command":"ls","file_path":null}})
        );
        // the main agent's text comes from its deltas instead
        let own = json!({"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"hi"}]}});
        assert!(map_line(&own).is_empty());
        // a subagent's approval request still reaches the user
        let ask = json!({"type":"control_request","request_id":"r2","request":{"subtype":"can_use_tool","tool_name":"Bash",
            "input":{"command":"mkdir a"},"agent_id":AGENT}});
        assert!(matches!(&map_line(&ask)[..], [ClawdEvent::PermissionRequest { .. }]));
    }

    #[test]
    fn tracks_agents_past_the_turn() {
        let mut i = Inner::default();
        i.observe(&init("s"));
        assert!(i.busy);
        assert!(matches!(&i.observe(&started())[..], [ClawdEvent::AgentStarted { id, agent_type, .. }] if id == AGENT && agent_type == "general-purpose"));
        i.observe(&json!({"type":"system","subtype":"task_started","task_id":"b1","task_type":"local_bash"}));
        assert_eq!(i.agents.len(), 1);
        i.observe(&result(haiku(1, 0, 0, 1, 0.1), haiku(1, 0, 0, 1, 0.1)));
        assert!(!i.busy && !i.idle());
        assert!(i.observe(&updated("completed")).is_empty());
        assert!(matches!(&i.observe(&notified())[..],
            [ClawdEvent::AgentDone { status: "completed", summary, tokens: 21315, duration_ms: 927, .. }] if summary == "hi"));
        assert!(i.observe(&notified()).is_empty());
        assert!(i.process_ended().is_empty());
        // the turn that follows on its own
        i.observe(&notified());
        assert!(i.idle() && i.follow_up);
        i.observe(&init("s"));
        assert!(i.busy && !i.follow_up);
    }

    #[test]
    fn ends_agents_once() {
        let mut i = Inner::default();
        i.observe(&started());
        i.observe(&json!({"type":"system","subtype":"task_progress","task_id":AGENT,"usage":{"total_tokens":500,"tool_uses":2,"duration_ms":9}}));
        assert!(matches!(&i.process_ended()[..], [ClawdEvent::AgentDone { status: "stopped", tokens: 500, tool_uses: 2, .. }]));
        assert!(i.process_ended().is_empty());
        // no notification after the final update
        i.observe(&started());
        i.observe(&updated("running"));
        let changed = json!({"type":"system","subtype":"background_tasks_changed","tasks":[]});
        assert!(i.observe(&changed).is_empty());
        i.observe(&updated("killed"));
        assert!(matches!(&i.observe(&changed)[..], [ClawdEvent::AgentDone { status: "stopped", .. }]));
        assert!(i.observe(&notified()).is_empty());
    }

    #[test]
    fn continued_agent_keeps_its_tool_use_id() {
        let mut i = Inner::default();
        i.observe(&started());
        i.observe(&notified());
        let mut again = started();
        again["tool_use_id"] = json!("toolu_01Jm3TTwTVterWV9bYep7FML");
        assert!(matches!(&i.observe(&again)[..], [ClawdEvent::AgentStarted { tool_use_id, .. }] if tool_use_id == TOOL));
        let mut end = notified();
        end["tool_use_id"] = again["tool_use_id"].clone();
        assert!(matches!(&i.observe(&end)[..], [ClawdEvent::AgentDone { tool_use_id, .. }] if tool_use_id == TOOL));
    }

    #[test]
    fn switches_off_tools_skills_and_plugins() {
        let mut cfg = Config::default();
        assert!(session_settings(&cfg).is_none() && !settings_args(&cfg).contains(&"--disallowedTools".to_string()));
        cfg.tools = [("Bash".into(), false), ("Read".into(), true), ("--x".into(), false)].into();
        cfg.skills = [("dataviz".into(), false), ("run".into(), true)].into();
        cfg.plugins = [("frontend-design@claude-plugins-official".into(), false)].into();
        let args = settings_args(&cfg);
        let i = args.iter().position(|a| a == "--disallowedTools").unwrap();
        assert_eq!(args[i + 1..], ["Bash", "Skill(dataviz)"]);
        assert_eq!(
            session_settings(&cfg).unwrap(),
            json!({"skillOverrides":{"dataviz":"off"},"enabledPlugins":{"frontend-design@claude-plugins-official":false}})
        );
    }

    #[test]
    fn counts_an_agents_report_once() {
        let mut i = Inner::default();
        let mut note = notified();
        note["summary_is_report"] = json!(true);
        note["summary"] = json!("12345678");
        i.observe(&started());
        i.observe(&note);
        i.observe(&note);
        assert_eq!(i.usage.total.chat_tokens, 2);
        // a nested agent reports to its parent, not to the main chat
        let mut nested = started();
        nested["spawn_depth"] = json!(2);
        i.observe(&nested);
        i.observe(&note);
        assert_eq!(i.usage.total.chat_tokens, 2);
    }

    #[test]
    fn counts_agents_killed_before_a_result() {
        let mut i = Inner::default();
        let line = |b: Value| json!({"type":"assistant","parent_tool_use_id":TOOL,"message":{"id":"m1","content":[b],
            "usage":{"input_tokens":2,"cache_creation_input_tokens":100,"cache_read_input_tokens":50,"output_tokens":1}}});
        i.observe(&line(json!({"type":"thinking","thinking":""})));
        i.observe(&line(json!({"type":"text","text":"12345678"})));
        i.process_ended();
        let t = i.usage.total;
        assert_eq!((t.input_tokens, t.cache_read_tokens, t.output_tokens, t.chat_tokens), (102, 50, 2, 0));
    }

    #[test]
    fn skips_the_turn_about_lost_agents() {
        let mut i = Inner { busy: true, ..Default::default() };
        let mut note = notified();
        note["status"] = json!("stopped");
        assert!(i.observe(&note).is_empty());
        i.observe(&init("s"));
        let empty = json!({"type":"result","subtype":"success","is_error":false,"result":"","num_turns":0,
            "origin":{"kind":"task-notification"},"modelUsage":{}});
        assert!(i.observe(&empty).is_empty() && i.busy);
        i.observe(&init("s"));
        done_usage(&i.observe(&result(haiku(2, 534, 33013, 4, 0.0004), haiku(2, 534, 33013, 4, 0.0004))));
        assert!(!i.busy);
    }

    #[test]
    fn limits_permission_answers_to_the_session() {
        // suggestions of a real request (Claude Code 2.1.358)
        let ask = json!({"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Bash",
            "input":{"command":"mkdir -p d2"},"permission_suggestions":[
            {"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"mkdir -p d2"}],"behavior":"allow","destination":"localSettings"},
            {"type":"addDirectories","directories":["C:\\x"],"destination":"session"},
            {"type":"setMode","mode":"acceptEdits","destination":"session"}]}});
        let mut i = Inner::default();
        i.observe(&ask);
        let (tool, offered) = i.offered["r1"].clone();
        let rule = json!({"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"mkdir -p d2"}],"behavior":"allow","destination":"session"});
        assert_eq!(offered, [rule.clone()]);
        let answer = |updates: Value| {
            let r = limit_response(json!({"behavior":"allow","updatedInput":{},"updatedPermissions":updates}), Some(&tool), &offered);
            r.get("updatedPermissions").cloned().unwrap_or_default()
        };
        assert_eq!(answer(json!([rule])), json!([rule]));
        let mut saved = rule.clone();
        saved["destination"] = json!("userSettings");
        let mut wider = rule.clone();
        wider["rules"] = json!([{"toolName":"Bash"}]);
        let folders = json!({"type":"addDirectories","directories":["C:\\"],"destination":"userSettings"});
        let bypass = json!({"type":"setMode","mode":"bypassPermissions","destination":"session"});
        assert_eq!(answer(json!([saved, wider, folders, bypass])), Value::Null);
        // an approved plan
        assert_eq!(
            answer(json!([{"type":"setMode","mode":"acceptEdits","destination":"userSettings"}])),
            json!([{"type":"setMode","mode":"acceptEdits","destination":"session"}])
        );
        let deny = json!({"behavior":"deny","message":"no"});
        assert_eq!(limit_response(deny.clone(), Some(&tool), &offered), deny);
    }

    #[test]
    fn an_approved_plan_grants_no_commands() {
        let answer = |tool| {
            let input = json!({"plan":"p","allowedPrompts":[{"tool":"Bash","prompt":"run tests"}]});
            limit_response(json!({"behavior":"allow","updatedInput":input}), tool, &[])["updatedInput"].clone()
        };
        assert_eq!(answer(Some("ExitPlanMode")), json!({"plan":"p"}));
        assert_eq!(answer(None), json!({"plan":"p"}));
        // another tool's field of that name is its own business
        assert!(answer(Some("mcp__x__y"))["allowedPrompts"].is_array());
    }

    /// Runs the real cmd.exe, with a program that prints its arguments.
    #[test]
    #[cfg(windows)]
    fn start_passes_arguments_literally() {
        let Ok(out) = Command::new("where").arg("node.exe").output() else { return };
        let Some(node) = String::from_utf8_lossy(&out.stdout).lines().next().map(PathBuf::from) else { return };
        let dir = std::env::temp_dir().join(format!("clawd 100%PATH% & test {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = "require('fs').writeFileSync('out.json',JSON.stringify([process.cwd(),...process.argv.slice(1)]))";
        let given = ["%PATH%", "%USERNAME% & calc", "Bash(echo a|b > c)", "C:\\dir\\", "a^b!PATH!", "x\" & calc \"y", "last"];
        let mut args = vec!["-e".to_string(), script.into(), "--".into()];
        args.extend(given.map(String::from));
        // /WAIT /B: no window, and done when it returns
        let line = start_line(&dir, &node, &args).unwrap().replacen(" /D \"", " /WAIT /B /D \"", 1);
        assert!(Command::new("cmd").raw_arg(line).creation_flags(CREATE_NO_WINDOW).status().unwrap().success());
        let got: Vec<String> = serde_json::from_slice(&std::fs::read(dir.join("out.json")).unwrap()).unwrap();
        std::fs::remove_file(dir.join("out.json")).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        assert_eq!(got[0], dir.to_string_lossy());
        assert_eq!(got[1..], given.map(|a| a.replace('"', "")));
        assert!(start_line(&dir, Path::new("claude.cmd"), &args).is_err());
    }

    #[test]
    fn cancels_open_requests_with_the_process() {
        let mut i = Inner::default();
        i.observe(&json!({"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}}));
        assert!(matches!(&i.process_ended()[..], [ClawdEvent::PermissionCancelled { request_id }] if request_id == "r1"));
        assert!(i.process_ended().is_empty());
    }

    #[test]
    fn deferred_reset_drops_the_session() {
        let mut i = Inner { pending: Pending::Reset, ..Default::default() };
        i.observe(&init("s"));
        i.observe(&result(haiku(5, 0, 0, 5, 0.1), haiku(5, 0, 0, 5, 0.1)));
        i.process_ended();
        assert!(i.session_id.is_none() && i.pending == Pending::None);
        assert_eq!(i.usage.total, Usage::default());
    }

    /// Numbers from real runs of Claude Code 2.1.358.
    #[test]
    fn totals_survive_restarts() {
        let near = |u: Usage, input, output, read, cost: f64| {
            assert_eq!((u.input_tokens, u.output_tokens, u.cache_read_tokens), (input, output, read));
            assert!((u.cost_usd - cost).abs() < 1e-9, "{}", u.cost_usd);
        };
        let mut i = Inner::default();
        i.observe(&init("s"));
        let t = haiku(2, 11903, 17193, 115, 0.00261023);
        near(done_usage(&i.observe(&result(t.clone(), t))), 11905, 115, 17193, 0.00261023);
        let u = done_usage(&i.observe(&result(haiku(4, 13938, 46288, 150, 0.00332588), haiku(2, 2035, 29095, 35, 0.00071565))));
        near(u, 13942, 150, 46288, 0.00332588);
        // clean exit: --resume restored the total
        i.process_ended();
        let u = done_usage(&i.observe(&result(haiku(6, 14403, 77418, 153, 0.00373188), haiku(2, 465, 31130, 3, 0.000406))));
        near(u, 14409, 153, 77418, 0.00373188);
        let u = done_usage(&i.observe(&result(haiku(8, 16280, 109013, 156, 0.00442493), haiku(2, 1877, 31595, 3, 0.00069305))));
        near(u, 16288, 156, 109013, 0.00442493);
        // hard kill: it restored the older total saved by the last clean exit
        i.process_ended();
        let u = done_usage(&i.observe(&result(haiku(6, 14371, 79760, 153, 0.0037489), haiku(2, 433, 33472, 3, 0.00042302))));
        near(u, 16723, 159, 142485, 0.00484795);
        // killed mid-turn: what the stream reported so far counts
        i.observe(&json!({"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start","message":{
            "usage":{"input_tokens":2,"cache_creation_input_tokens":100,"cache_read_input_tokens":50,"output_tokens":1}}}}));
        i.observe(&json!({"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_delta","usage":{"output_tokens":40}}}));
        i.process_ended();
        assert_eq!((i.usage.total.input_tokens, i.usage.total.output_tokens), (16825, 199));
    }

    #[test]
    fn totals_of_a_resumed_old_session() {
        let mut i = Inner { session_id: Some("old".into()), ..Default::default() };
        i.observe(&init("old"));
        let u = done_usage(&i.observe(&result(haiku(6, 14403, 77418, 153, 0.0037), haiku(2, 465, 31130, 3, 0.0004))));
        assert_eq!((u.input_tokens, u.output_tokens), (14409, 153));
        // a different session starts over
        i.observe(&init("new"));
        let u = done_usage(&i.observe(&result(haiku(8, 14503, 77518, 160, 0.004), haiku(2, 100, 100, 7, 0.0003))));
        assert_eq!((u.input_tokens, u.output_tokens), (102, 7));
    }

    #[test]
    fn counts_only_chat_content() {
        let mut i = Inner::default();
        i.usage.total.chat_tokens += tokens::content(&json!("hi"));
        i.observe(&init("s"));
        let event = |e: Value| json!({"type":"stream_event","parent_tool_use_id":null,"event":e});
        let start = event(json!({"type":"message_start","message":{"usage":{"input_tokens":2,"cache_creation_input_tokens":27543,"output_tokens":16}}}));
        let text = |t: &str| event(json!({"type":"content_block_delta","delta":{"type":"text_delta","text":t}}));
        i.observe(&start);
        i.observe(&text("Hi! What would you like to work on?"));
        i.observe(&event(json!({"type":"message_delta","usage":{"output_tokens":14}})));
        let r = result(haiku(2, 27543, 0, 14, 0.1), haiku(2, 27543, 0, 14, 0.1));
        assert_eq!(done_usage(&i.observe(&r)).chat_tokens, 15);
        // tool results count, a subagent's own and injected text don't
        i.observe(&json!({"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","content":"12345678"},{"type":"text","text":"injected"}]}}));
        i.observe(&json!({"type":"user","parent_tool_use_id":TOOL,"message":{"content":[{"type":"tool_result","content":"12345678"}]}}));
        assert_eq!(i.usage.total.chat_tokens, 17);
        // stopped mid-message: estimated once
        i.observe(&start);
        i.observe(&json!({"type":"system","subtype":"thinking_tokens","estimated_tokens":50,"estimated_tokens_delta":50}));
        i.observe(&text("12345678"));
        i.process_ended();
        i.process_ended();
        assert_eq!(i.usage.total.chat_tokens, 69);
        i.drop_session();
        assert_eq!(i.usage.total.chat_tokens, 0);
    }

    #[test]
    fn totals_without_per_result_usage() {
        let mut i = Inner::default();
        let r = |total: Value| json!({"type":"result","is_error":false,"modelUsage":total});
        i.observe(&r(haiku(10, 0, 0, 1, 0.1)));
        assert_eq!(done_usage(&i.observe(&r(haiku(30, 0, 0, 3, 0.3)))).input_tokens, 30);
        i.process_ended();
        assert_eq!(done_usage(&i.observe(&r(haiku(12, 0, 0, 2, 0.1)))).input_tokens, 30);
        assert_eq!(done_usage(&i.observe(&r(haiku(17, 0, 0, 2, 0.1)))).input_tokens, 35);
    }

    #[test]
    fn builds_user_content() {
        assert_eq!(user_content("hi", &[]), json!("hi"));
        let c = user_content("look", &[PathBuf::from("missing.png"), PathBuf::from("notes.txt")]);
        let text = c[0]["text"].as_str().unwrap();
        assert!(text.starts_with("look") && text.contains("missing.png") && text.contains("notes.txt"));
    }
}
