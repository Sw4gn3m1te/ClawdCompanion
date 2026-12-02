use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// Model aliases offered in the tray and `/model` (any full model name also works via `/model`).
pub const MODELS: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];
/// Values accepted by Claude Code's --effort.
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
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
    /// --model (alias like "opus" or a full model name); Claude Code's default when unset.
    pub model: Option<String>,
    /// --effort: one of EFFORTS; Claude Code's default when unset.
    pub effort: Option<String>,
    /// Working directory for Claude Code; defaults to <app data>/workspace.
    pub workspace: Option<PathBuf>,
    pub system_prompt: String,
    /// Explicit path to the claude binary; auto-detected when unset.
    pub claude_path: Option<PathBuf>,
    /// Global shortcut that shows/hides Clawd (e.g. "ctrl+shift+c"); empty disables it.
    /// Read at startup.
    pub toggle_shortcut: String,
    pub position: Option<(i32, i32)>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            allowed_tools: DEFAULT_TOOLS.map(String::from).to_vec(),
            permission_mode: None,
            model: None,
            effort: None,
            workspace: None,
            system_prompt: DEFAULT_PROMPT.into(),
            claude_path: None,
            toggle_shortcut: "ctrl+shift+c".into(),
            position: None,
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
    // rewrite when new keys are missing, so the file always shows every option
    if outdated || !p.exists() || !raw.contains("\"toggle_shortcut\"") {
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
