//! The models Claude Code offers, with their versions. Asked from the CLI at startup (an
//! `initialize` request: no message, no tokens) and cached next to config.json for the next start.
use crate::{claude, config};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;

/// Mirrors `ModelInfo` in src/events.ts
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ModelInfo {
    /// For --model.
    pub value: String,
    pub label: String,
    /// An older model, listed under "More models".
    pub more: bool,
    /// Supported --effort values; empty = no effort setting.
    pub efforts: Vec<String>,
}

const TIMEOUT: Duration = Duration::from_secs(20);

static LIST: Mutex<Vec<ModelInfo>> = Mutex::new(Vec::new());

/// Until the CLI has answered once: the aliases, without versions.
fn fallback() -> Vec<ModelInfo> {
    let efforts = config::EFFORTS.map(String::from).to_vec();
    config::MODELS
        .iter()
        .map(|m| ModelInfo { value: m.to_string(), label: readable(m), more: false, efforts: efforts.clone() })
        .collect()
}

pub fn list() -> Vec<ModelInfo> {
    let list = LIST.lock().unwrap().clone();
    if list.is_empty() { fallback() } else { list }
}

fn cache_path(app: &AppHandle) -> PathBuf {
    config::path(app).with_file_name("models.json")
}

pub fn load_cache(app: &AppHandle) {
    let cached = std::fs::read_to_string(cache_path(app)).ok().and_then(|s| serde_json::from_str(&s).ok());
    *LIST.lock().unwrap() = cached.unwrap_or_default();
}

/// Asks the CLI in the background; `changed` runs if the list is a new one.
pub fn refresh(app: &AppHandle, changed: impl FnOnce(&AppHandle) + Send + 'static) {
    let app = app.clone();
    std::thread::spawn(move || {
        let cfg = config::load(&app);
        let Some(bin) = claude::find_claude(&cfg) else { return };
        let Some(new) = query(&bin, &config::workspace(&app, &cfg)) else { return };
        if *LIST.lock().unwrap() == new {
            return;
        }
        if let Ok(s) = serde_json::to_string_pretty(&new) {
            let _ = std::fs::write(cache_path(&app), s);
        }
        *LIST.lock().unwrap() = new;
        changed(&app);
    });
}

fn query(bin: &Path, dir: &Path) -> Option<Vec<ModelInfo>> {
    let mut cmd = Command::new(bin);
    cmd.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"])
        // nothing of the user's setup may run for this
        .args(["--no-session-persistence", "--strict-mcp-config", "--settings", r#"{"disableAllHooks":true}"#])
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    claude::hide_window(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(models) = serde_json::from_str(&line).ok().and_then(|v| parse(&v)) {
                let _ = tx.send(models);
            }
        }
    });
    let request = json!({"type": "control_request", "request_id": "models", "request": {"subtype": "initialize"}});
    let sent = writeln!(stdin, "{request}").and_then(|_| stdin.flush()).is_ok();
    let models = if sent { rx.recv_timeout(TIMEOUT).ok() } else { None };
    // it exits by itself once stdin closes; killed only if it doesn't
    drop(stdin);
    let deadline = Instant::now() + Duration::from_secs(5);
    while matches!(child.try_wait(), Ok(None)) {
        if Instant::now() > deadline {
            claude::kill_tree(&mut child);
            let _ = child.wait();
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    models
}

/// The models of an `initialize` answer; None for other lines.
fn parse(v: &Value) -> Option<Vec<ModelInfo>> {
    let models: Vec<_> = v["response"]["response"]["models"]
        .as_array()?
        .iter()
        // "default" is whatever the CLI recommends, which is listed under its own name too
        .filter(|m| m["value"] != "default")
        .filter_map(|m| {
            let value = m["value"].as_str()?;
            let efforts = m["supportedEffortLevels"].as_array().into_iter().flatten();
            Some(ModelInfo {
                value: value.into(),
                label: m["displayName"].as_str().map_or_else(|| readable(value), String::from),
                more: m["overflow"] == true,
                efforts: efforts.filter_map(|e| e.as_str().map(String::from)).collect(),
            })
        })
        .collect();
    (!models.is_empty()).then_some(models)
}

/// "claude-haiku-4-5-20251001" -> "Haiku 4.5"; names of another form stay as they are.
fn readable(value: &str) -> String {
    let name = value.strip_prefix("claude-").unwrap_or(value);
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return value.into();
    }
    let is_number = |p: &&str| p.bytes().all(|b| b.is_ascii_digit());
    let (numbers, words): (Vec<_>, Vec<_>) = name.split('-').filter(|p| !p.is_empty()).partition(is_number);
    let version: Vec<_> = numbers.into_iter().filter(|n| n.len() < 8).collect();
    let mut out: Vec<String> = words.iter().map(|w| w[..1].to_uppercase() + &w[1..]).collect();
    if !version.is_empty() {
        out.push(version.join("."));
    }
    out.join(" ")
}

/// The list's entry for a configured model, which may also be the full name behind an alias.
pub fn find<'a>(list: &'a [ModelInfo], model: &str) -> Option<&'a ModelInfo> {
    list.iter()
        .find(|m| m.value.eq_ignore_ascii_case(model))
        .or_else(|| list.iter().find(|m| m.label == readable(model)))
}

pub fn label(list: &[ModelInfo], model: &str) -> String {
    find(list, model).map_or_else(|| readable(model), |m| m.label.clone())
}

/// The effort to use for `model`: the configured one or the next lower one it supports. None if
/// it has no effort setting. The CLI accepts unsupported values silently, without saying what it
/// uses instead.
pub fn effort(list: &[ModelInfo], model: &str, wanted: &str) -> Option<String> {
    let Some(m) = find(list, model) else { return Some(wanted.into()) };
    let rank = |e: &str| config::EFFORTS.iter().position(|x| *x == e);
    let Some(max) = rank(wanted) else { return Some(wanted.into()) };
    let supported = || m.efforts.iter().filter_map(|e| Some((rank(e)?, e)));
    supported().filter(|(r, _)| *r <= max).max().or_else(|| supported().min()).map(|(_, e)| e.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Lines of a real answer (Claude Code 2.1.358), shortened.
    fn answer() -> Value {
        json!({"type":"control_response","response":{"subtype":"success","request_id":"models","response":{"commands":[],"models":[
            {"value":"default","resolvedModel":"claude-opus-5-6","displayName":"Default (recommended)","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
            {"value":"opus","resolvedModel":"claude-opus-5-6","displayName":"Opus 5.6","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
            {"value":"claude-opus-5-5","resolvedModel":"claude-opus-5-5","displayName":"Opus 5.5","overflow":true,"supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
            {"value":"claude-haiku-4-5-20251001","resolvedModel":"claude-haiku-4-5-20251001","displayName":"Haiku 4.5","overflow":true},
            {"value":"claude-opus-4-6","resolvedModel":"claude-opus-4-6","displayName":"Opus 4.6","overflow":true,"supportsEffort":true,"supportedEffortLevels":["low","medium","high","max"]}]}}})
    }

    #[test]
    fn parses_the_list() {
        let list = parse(&answer()).unwrap();
        let got: Vec<_> = list.iter().map(|m| (m.value.as_str(), m.label.as_str(), m.more, m.efforts.len())).collect();
        assert_eq!(
            got,
            [
                ("opus", "Opus 5.6", false, 5),
                ("claude-opus-5-5", "Opus 5.5", true, 5),
                ("claude-haiku-4-5-20251001", "Haiku 4.5", true, 0),
                ("claude-opus-4-6", "Opus 4.6", true, 4),
            ]
        );
        assert_eq!(parse(&json!({"type":"system","subtype":"init"})), None);
        assert_eq!(parse(&json!({"response":{"subtype":"error","error":"x"}})), None);
    }

    #[test]
    fn labels_models() {
        let list = parse(&answer()).unwrap();
        assert_eq!(label(&list, "opus"), "Opus 5.6");
        assert_eq!(find(&list, "claude-opus-5-6").unwrap().value, "opus");
        assert_eq!(label(&list, "claude-3-5-sonnet-20241022"), "Sonnet 3.5");
        assert_eq!(label(&list, "us.anthropic.claude-x:0"), "us.anthropic.claude-x:0");
        assert_eq!(label(&list, "opus[1m]"), "opus[1m]");
        assert_eq!(label(&fallback(), "haiku"), "Haiku");
    }

    #[test]
    fn picks_a_supported_effort() {
        let list = parse(&answer()).unwrap();
        assert_eq!(effort(&list, "opus", "xhigh").as_deref(), Some("xhigh"));
        assert_eq!(effort(&list, "claude-opus-4-6", "xhigh").as_deref(), Some("high"));
        assert_eq!(effort(&list, "claude-haiku-4-5-20251001", "medium"), None);
        assert_eq!(effort(&list, "something-else", "max").as_deref(), Some("max"));
    }

    /// Needs an installed Claude Code: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn asks_the_real_cli() {
        let bin = claude::find_claude(&config::Config::default()).unwrap();
        let dir = std::env::var_os("MODELS_TEST_DIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        let list = query(&bin, &dir).unwrap();
        println!("{list:#?}");
        assert!(list.iter().any(|m| m.value == "opus" && m.label.starts_with("Opus ")));
    }
}
