use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// Model aliases offered in the tray and `/model` (any full model name also works via `/model`).
pub const MODELS: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];
/// Values accepted by Claude Code's --effort.
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
pub const DEFAULT_MODEL: &str = "opus";
pub const DEFAULT_EFFORT: &str = "medium";
pub const OPACITIES: [u32; 5] = [100, 90, 75, 60, 40];
const MAX_RECENT: usize = 5;
/// `keyboard_capture` values with their tray labels; the first is the default.
pub const KEYBOARD_CAPTURE: [(&str, &str); 3] = [
    ("fullscreen", "Over fullscreen apps"),
    ("always", "Always"),
    ("never", "Never (focus the chat)"),
];
/// Permission modes Clawd cycles through (VS Code's set), with their labels.
pub const PERMISSION_MODES: [(&str, &str); 4] = [
    ("default", "Ask before edits"),
    ("acceptEdits", "Edit automatically"),
    ("auto", "Auto"),
    ("plan", "Plan mode"),
];

/// Always allowed without asking. Edit/Write/Bash are deliberately not here: they go through the
/// permission mode (and Clawd's approval prompt), otherwise "Ask before edits" could never ask.
/// WebFetch isn't either: auto-allowing both reading files and fetching URLs would let a
/// prompt-injected page send file contents anywhere without the user seeing a card.
const DEFAULT_TOOLS: [&str; 8] = ["Read", "Glob", "Grep", "NotebookRead", "WebSearch", "TodoWrite", "Task", "Agent"];
/// allowed_tools defaults written by earlier versions; upgraded to DEFAULT_TOOLS on load.
const OLD_DEFAULT_TOOLS: [&[&str]; 2] = [
    &["Read", "Glob", "Grep", "WebSearch", "WebFetch"],
    &["Read", "Glob", "Grep", "NotebookRead", "WebSearch", "WebFetch", "TodoWrite", "Task", "Agent"],
];

/// Serializes read-modify-write of config.json (a drag ending while a tray setting is saved
/// must not undo one of them).
static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Set once if config.json couldn't be parsed and was moved aside; shown to the user.
pub static NOTICE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

const DEFAULT_PROMPT: &str = "You are Clawd, a small pixel-art crab-like desktop companion chatting with the user \
through a tiny speech bubble. Keep replies short, warm and plain-text (minimal markdown, no tables).";

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Config {
    /// Tools the hidden Claude Code may use without asking.
    pub allowed_tools: Vec<String>,
    /// --permission-mode: one of PERMISSION_MODES; "default" (ask before edits) when unset.
    pub permission_mode: Option<String>,
    /// --model (alias like "opus" or a full model name); DEFAULT_MODEL when unset.
    pub model: Option<String>,
    /// --effort: one of EFFORTS; DEFAULT_EFFORT when unset.
    pub effort: Option<String>,
    /// Working directory for Claude Code; defaults to <app data>/workspace.
    pub workspace: Option<PathBuf>,
    pub system_prompt: String,
    /// Explicit path to the claude binary; auto-detected when unset.
    pub claude_path: Option<PathBuf>,
    /// Global shortcut that shows/hides Clawd (e.g. "ctrl+shift+c"); empty disables it.
    /// Read at startup.
    pub toggle_shortcut: String,
    /// Global shortcut for the chat: shows it (without taking the keyboard), focuses it if
    /// shown, hides it if focused. Empty disables it. Read at startup.
    pub chat_shortcut: String,
    /// When focusing the chat captures keystrokes instead of taking the keyboard (which would
    /// minimize a fullscreen game): "fullscreen" (over fullscreen apps), "always" or "never".
    pub keyboard_capture: String,
    /// Clawd's window position, physical px.
    pub clawd_position: Option<(i32, i32)>,
    /// Chat bubble size in logical px, set by dragging its corner; the window grows to fit.
    pub chat_size: Option<(u32, u32)>,
    /// Window opacity, 0.2-1.0.
    pub opacity: f64,
    /// Recently used custom workspaces, newest first.
    pub recent_workspaces: Vec<PathBuf>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            allowed_tools: DEFAULT_TOOLS.map(String::from).to_vec(),
            permission_mode: None,
            model: Some(DEFAULT_MODEL.into()),
            effort: Some(DEFAULT_EFFORT.into()),
            workspace: None,
            system_prompt: DEFAULT_PROMPT.into(),
            claude_path: None,
            toggle_shortcut: "ctrl+shift+c".into(),
            chat_shortcut: "ctrl+shift+t".into(),
            keyboard_capture: "fullscreen".into(),
            clawd_position: None,
            chat_size: None,
            opacity: 1.0,
            recent_workspaces: Vec::new(),
        }
    }
}

pub fn path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .expect("no config dir")
        .join("config.json")
}

pub fn load(app: &AppHandle) -> Config {
    let _guard = LOCK.lock().unwrap();
    load_unlocked(app)
}

fn load_unlocked(app: &AppHandle) -> Config {
    let p = path(app);
    let raw = std::fs::read_to_string(&p).unwrap_or_default();
    let mut cfg: Config = match serde_json::from_str(&raw) {
        Ok(c) => c,
        Err(_) if raw.trim().is_empty() => Config::default(),
        Err(e) => {
            // keep the user's broken file instead of silently overwriting it with defaults
            let backup = p.with_extension("json.bak");
            let _ = std::fs::rename(&p, &backup);
            *NOTICE.lock().unwrap() = Some(format!(
                "config.json had an error ({e}) and was moved to {}. Clawd started with default settings.",
                backup.display()
            ));
            Config::default()
        }
    };
    let outdated = OLD_DEFAULT_TOOLS.iter().any(|old| cfg.allowed_tools == *old);
    if outdated {
        cfg.allowed_tools = DEFAULT_TOOLS.map(String::from).to_vec();
    }
    // older versions stored null for "Claude Code's default"; pin real values instead
    let unset = cfg.model.is_none() || cfg.effort.is_none();
    cfg.model.get_or_insert_with(|| DEFAULT_MODEL.into());
    cfg.effort.get_or_insert_with(|| DEFAULT_EFFORT.into());
    // rewrite when new keys are missing, so the file always shows every option
    if outdated || unset || !p.exists() || !raw.contains("\"keyboard_capture\"") {
        save_unlocked(app, &cfg);
    }
    cfg
}

/// Loads, changes and saves the config as one step.
pub fn update(app: &AppHandle, f: impl FnOnce(&mut Config)) -> Config {
    let _guard = LOCK.lock().unwrap();
    let mut cfg = load_unlocked(app);
    f(&mut cfg);
    save_unlocked(app, &cfg);
    cfg
}

pub fn permission_mode(cfg: &Config) -> &str {
    cfg.permission_mode.as_deref().unwrap_or("default")
}

/// Moves `dir` to the front of the recent workspaces list.
pub fn remember_workspace(cfg: &mut Config, dir: &std::path::Path) {
    cfg.recent_workspaces.retain(|p| p != dir);
    cfg.recent_workspaces.insert(0, dir.to_path_buf());
    cfg.recent_workspaces.truncate(MAX_RECENT);
}

/// `keyboard_capture`, with unknown values read as the default (as capture.rs does).
pub fn keyboard_capture(cfg: &Config) -> &'static str {
    let v = cfg.keyboard_capture.trim();
    KEYBOARD_CAPTURE.iter().find(|(id, _)| id.eq_ignore_ascii_case(v)).map_or(KEYBOARD_CAPTURE[0].0, |(id, _)| id)
}

pub fn model(cfg: &Config) -> &str {
    cfg.model.as_deref().unwrap_or(DEFAULT_MODEL)
}

pub fn effort(cfg: &Config) -> &str {
    cfg.effort.as_deref().unwrap_or(DEFAULT_EFFORT)
}

fn save_unlocked(app: &AppHandle, cfg: &Config) {
    let p = path(app);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string_pretty(cfg) {
        // write-then-rename so a crash mid-write can't leave a truncated config
        let tmp = p.with_extension("json.tmp");
        if std::fs::write(&tmp, s).is_ok() {
            let _ = std::fs::rename(&tmp, &p);
        }
    }
}

/// Turns user input into an absolute folder path: expands `~`, resolves relative paths.
pub fn resolve_dir(input: &str) -> Result<PathBuf, String> {
    let input = input.trim();
    let expanded = match input.strip_prefix('~') {
        Some(rest) => {
            let home = PathBuf::from(
                std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).ok_or("No home folder")?,
            );
            // join("") would leave a trailing separator, which changes the session folder name
            match rest.trim_start_matches(['/', '\\']) {
                "" => home,
                rest => home.join(rest),
            }
        }
        None => PathBuf::from(input),
    };
    let abs = std::path::absolute(&expanded).map_err(|e| e.to_string())?;
    if !abs.is_dir() {
        return Err(format!("Not a folder: {}", abs.display()));
    }
    Ok(abs)
}

pub fn workspace(app: &AppHandle, cfg: &Config) -> PathBuf {
    let dir = cfg.workspace.clone().unwrap_or_else(|| {
        app.path()
            .app_data_dir()
            .expect("no data dir")
            .join("workspace")
    });
    let _ = std::fs::create_dir_all(&dir);
    dir
}
