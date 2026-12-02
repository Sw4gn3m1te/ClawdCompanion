use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// Model aliases offered in the tray and `/model` (any full model name also works via `/model`).
pub const MODELS: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];
/// Values accepted by Claude Code's --effort.
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

const DEFAULT_PROMPT: &str = "You are Clawd, a small pixel-art crab-like desktop companion chatting with the user \
through a tiny speech bubble. Keep replies short, warm and plain-text (minimal markdown, no tables).";

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Config {
    /// Tools the hidden Claude Code may use without asking (it can't prompt headless).
    pub allowed_tools: Vec<String>,
    /// Passed as --permission-mode when set (e.g. "acceptEdits").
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
    pub position: Option<(i32, i32)>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            allowed_tools: ["Read", "Glob", "Grep", "WebSearch", "WebFetch"]
                .map(String::from)
                .to_vec(),
            permission_mode: None,
            model: None,
            effort: None,
            workspace: None,
            system_prompt: DEFAULT_PROMPT.into(),
            claude_path: None,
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
    let p = path(app);
    let cfg: Config = std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if !p.exists() {
        save(app, &cfg);
    }
    cfg
}

pub fn save(app: &AppHandle, cfg: &Config) {
    let p = path(app);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string_pretty(cfg) {
        let _ = std::fs::write(p, s);
    }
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
