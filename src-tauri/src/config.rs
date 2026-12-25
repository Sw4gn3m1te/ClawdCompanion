use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// Model aliases offered in the tray and `/model` (any full model name also works via `/model`).
pub const MODELS: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];
/// Values accepted by Claude Code's --effort.
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
pub const DEFAULT_MODEL: &str = "opus";
pub const DEFAULT_EFFORT: &str = "medium";
pub const OPACITIES: [u32; 5] = [100, 90, 75, 60, 40];
/// Chat text size in px.
pub const FONT_SIZES: std::ops::RangeInclusive<u32> = 10..=22;
const DEFAULT_FONT_SIZE: u32 = 13;
/// The first is the default.
pub const THEMES: [&str; 2] = ["light", "dark"];
/// `clawd_size` values with their screen px per sprite px (Clawd is drawn on a 32 px grid).
pub const CLAWD_SIZES: [(&str, u32); 5] = [("tiny", 2), ("small", 3), ("normal", 4), ("big", 5), ("large", 6)];
const DEFAULT_CLAWD_SIZE: (&str, u32) = CLAWD_SIZES[2];
const MAX_RECENT: usize = 5;
/// `keyboard_capture` values with their tray labels; the first is the default.
pub const KEYBOARD_CAPTURE: [(&str, &str); 3] = [
    ("fullscreen", "In fullscreen apps"),
    ("always", "Always"),
    ("never", "Never"),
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

/// The latest problem with config.json, for the user.
pub static NOTICE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

const DEFAULT_PROMPT: &str = "You are Clawd, a small pixel-art crab-like desktop companion chatting with the user \
through a tiny speech bubble. Keep replies short, warm and plain-text (minimal markdown, no tables).";

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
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
    /// Chat text size in px, 10-22.
    pub font_size: u32,
    /// "light" or "dark".
    pub theme: String,
    /// One of CLAWD_SIZES.
    pub clawd_size: String,
    /// Recently used custom workspaces, newest first.
    pub recent_workspaces: Vec<PathBuf>,
    /// What Claude Code offers in Clawd's sessions, filled in from its own reports. `false`
    /// switches one off for Clawd only. These lists only restrict: `true` doesn't allow a tool
    /// to run without asking, that's `allowed_tools`.
    #[serde(deserialize_with = "switches")]
    pub tools: Switches,
    #[serde(deserialize_with = "switches")]
    pub skills: Switches,
    /// By "name@marketplace".
    #[serde(deserialize_with = "switches")]
    pub plugins: Switches,
}

pub type Switches = BTreeMap<String, bool>;

/// Anything but `true` ("no", 0, null) switches off: a slip mustn't make something available.
fn switches<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Switches, D::Error> {
    let raw = BTreeMap::<String, Value>::deserialize(d)?;
    Ok(raw.into_iter().map(|(name, on)| (name, on == true)).collect())
}

/// Names switched off. No leading dash: they become command line arguments.
pub fn switched_off(s: &Switches) -> impl Iterator<Item = &String> {
    s.iter().filter(|(name, on)| !**on && !name.is_empty() && !name.starts_with('-')).map(|(name, _)| name)
}

/// Adds newly reported names and drops vanished ones, except those the user switched off (they
/// aren't reported any more) and those `keep` wants.
pub fn merge_switches(s: &mut Switches, reported: &[String], keep: impl Fn(&str) -> bool) {
    s.retain(|name, on| !*on || reported.contains(name) || keep(name));
    for name in reported {
        s.entry(name.clone()).or_insert(true);
    }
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
            font_size: DEFAULT_FONT_SIZE,
            theme: THEMES[0].into(),
            clawd_size: DEFAULT_CLAWD_SIZE.0.into(),
            recent_workspaces: Vec::new(),
            tools: Switches::new(),
            skills: Switches::new(),
            plugins: Switches::new(),
        }
    }
}

pub fn path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .expect("no config dir")
        .join("config.json")
}

/// The latest settings read or saved, for when the file is broken or can't be read.
static LAST_GOOD: std::sync::Mutex<Option<Config>> = std::sync::Mutex::new(None);

/// How config.json was found. Only a sound one is rewritten without the user changing a setting.
#[derive(Clone, Copy, PartialEq, Debug)]
enum File {
    Sound,
    /// Some values were wrong and got replaced.
    Repaired,
    Broken,
    /// Locked by another program, for example. It may be fine, so it's never overwritten.
    Unreadable,
}

pub fn load(app: &AppHandle) -> Config {
    let _guard = LOCK.lock().unwrap();
    load_unlocked(app).0
}

fn notice(app: &AppHandle, text: String) {
    let mut n = NOTICE.lock().unwrap();
    if n.as_ref() == Some(&text) {
        return;
    }
    *n = Some(text);
    // later, as reading the settings needs LOCK
    let app = app.clone();
    std::thread::spawn(move || crate::emit_settings(&app));
}

/// None if there is no file.
fn read_bytes(p: &Path) -> std::io::Result<Option<Vec<u8>>> {
    let mut tries = 0;
    loop {
        match std::fs::read(p) {
            Ok(b) => return Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) if tries == 4 => return Err(e),
            Err(_) => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

/// The settings in `bytes`, with the names of values that are wrong; those are taken from `fallback`.
fn parse(bytes: &[u8], fallback: &Config) -> Result<(Config, Vec<String>), String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "it isn't saved as UTF-8".to_string())?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    if text.trim().is_empty() {
        return Ok((Config::default(), vec![]));
    }
    let file: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let Value::Object(file) = file else { return Err("it isn't a JSON object".into()) };
    if let Ok(c) = Config::deserialize(Value::Object(file.clone())) {
        return Ok((c, vec![]));
    }
    let known = |c: &Config| serde_json::to_value(c).ok().and_then(|v| v.as_object().cloned()).unwrap_or_default();
    let (mut good, fallback) = (known(&Config::default()), known(fallback));
    let mut wrong = Vec::new();
    for (key, value) in file {
        let Some(old) = good.insert(key.clone(), value) else {
            good.remove(&key); // not a setting
            continue;
        };
        if Config::deserialize(Value::Object(good.clone())).is_err() {
            good.insert(key.clone(), fallback.get(&key).cloned().unwrap_or(old));
            wrong.push(key);
        }
    }
    Config::deserialize(Value::Object(good)).map(|c| (c, wrong)).map_err(|e| e.to_string())
}

/// "config.json.bak", or "config.json.bak2" and so on: earlier backups are kept.
fn backup_path(p: &Path) -> PathBuf {
    let name = |n: u32| p.with_extension(if n == 1 { "json.bak".into() } else { format!("json.bak{n}") });
    (1..).map(name).find(|b| !b.exists()).unwrap_or_else(|| name(1))
}

/// A copy of the latest good settings on disk: if config.json is broken at the next start, nothing
/// the user switched off comes back on.
fn copy_path(p: &Path) -> PathBuf {
    p.with_file_name("config.last-good.json")
}

fn load_unlocked(app: &AppHandle) -> (Config, File) {
    let p = path(app);
    let mut last = LAST_GOOD.lock().unwrap().clone();
    if last.is_none() {
        last = std::fs::read(copy_path(&p)).ok().and_then(|b| serde_json::from_slice(&b).ok());
    }
    let (cfg, file) = load_from(&p, last, &mut |text| notice(app, text));
    remember(&p, &cfg);
    (cfg, file)
}

fn remember(p: &Path, cfg: &Config) {
    let mut last = LAST_GOOD.lock().unwrap();
    if last.as_ref() != Some(cfg) {
        write(&copy_path(p), cfg);
        *last = Some(cfg.clone());
    }
}

fn load_from(p: &Path, last: Option<Config>, say: &mut dyn FnMut(String)) -> (Config, File) {
    let fallback = last.clone().unwrap_or_default();
    let mut retried = false;
    let (bytes, parsed) = loop {
        let bytes = match read_bytes(p) {
            Ok(b) => b.unwrap_or_default(),
            Err(e) => {
                say(format!("config.json can't be read ({e}). Changed settings aren't saved until it can."));
                return (fallback, File::Unreadable);
            }
        };
        let parsed = parse(&bytes, &fallback);
        // blank or gone means a reset by the user, but not if it only looks like that for a moment
        let blank = last.is_some() && bytes.iter().all(u8::is_ascii_whitespace);
        if (parsed.is_ok() && !blank) || retried {
            break (bytes, parsed);
        }
        // an editor may be in the middle of saving it
        retried = true;
        std::thread::sleep(Duration::from_millis(50));
    };
    let (mut cfg, file) = match parsed {
        Ok((cfg, wrong)) if wrong.is_empty() => (cfg, File::Sound),
        Ok((cfg, wrong)) => {
            let kind = if last.is_some() { "previous" } else { "default" };
            say(format!("config.json has a wrong value for {}. Clawd uses the {kind} one.", wrong.join(", ")));
            (cfg, File::Repaired)
        }
        Err(e) => {
            let kind = if last.is_some() { "keeps the previous" } else { "uses default" };
            say(format!("config.json has an error ({e}). Clawd {kind} settings until it's fixed."));
            return (fallback, File::Broken);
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
    cfg.font_size = font_size(cfg.font_size);
    cfg.opacity = cfg.opacity.clamp(0.2, 1.0);
    // rewrite when new keys are missing, so the file always shows every option
    let raw = String::from_utf8_lossy(&bytes);
    let missing = ["font_size", "theme", "clawd_size", "plugins"].iter().any(|k| !raw.contains(&format!("\"{k}\"")));
    if file == File::Sound && (outdated || unset || !p.exists() || missing) {
        write(p, &cfg);
    }
    (cfg, file)
}

/// Saves settings the user changed; a faulty file is kept under another name first.
fn save_over(p: &Path, cfg: &Config, file: File, say: &mut dyn FnMut(String)) {
    if file == File::Unreadable {
        return;
    }
    if file != File::Sound {
        let backup = backup_path(p);
        if let Err(e) = std::fs::copy(p, &backup) {
            return say(format!("config.json has an error and can't be backed up ({e}), so the change isn't saved."));
        }
        say(format!("config.json was saved anew. The one with the error is now {}.", backup.display()));
    }
    write(p, cfg);
}

/// Loads, changes and saves the config as one step.
pub fn update(app: &AppHandle, f: impl FnOnce(&mut Config)) -> Config {
    let _guard = LOCK.lock().unwrap();
    let (mut cfg, file) = load_unlocked(app);
    f(&mut cfg);
    let p = path(app);
    save_over(&p, &cfg, file, &mut |text| notice(app, text));
    remember(&p, &cfg);
    cfg
}

/// For changes the user didn't ask for. Leaves a config.json with errors alone, since they may be
/// editing it.
pub fn update_quietly(app: &AppHandle, f: impl FnOnce(&mut Config)) {
    let _guard = LOCK.lock().unwrap();
    let (old, file) = load_unlocked(app);
    let mut cfg = old.clone();
    f(&mut cfg);
    if cfg != old {
        let p = path(app);
        if file == File::Sound {
            write(&p, &cfg);
        }
        remember(&p, &cfg);
    }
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

pub fn font_size(px: u32) -> u32 {
    px.clamp(*FONT_SIZES.start(), *FONT_SIZES.end())
}

/// Unknown themes read as the default.
pub fn theme(name: &str) -> &'static str {
    let name = name.trim();
    THEMES.iter().find(|t| t.eq_ignore_ascii_case(name)).unwrap_or(&THEMES[0])
}

/// The size's name and px per sprite px; unknown names read as the default.
pub fn clawd_size(name: &str) -> (&'static str, u32) {
    let name = name.trim();
    CLAWD_SIZES.iter().find(|(id, _)| id.eq_ignore_ascii_case(name)).copied().unwrap_or(DEFAULT_CLAWD_SIZE)
}

pub fn model(cfg: &Config) -> &str {
    cfg.model.as_deref().unwrap_or(DEFAULT_MODEL)
}

pub fn effort(cfg: &Config) -> &str {
    cfg.effort.as_deref().unwrap_or(DEFAULT_EFFORT)
}

fn write(p: &Path, cfg: &Config) {
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_string_pretty(cfg) {
        // write-then-rename so a crash mid-write can't leave a truncated config
        let tmp = p.with_extension("json.tmp");
        if std::fs::write(&tmp, s).is_ok() {
            let _ = std::fs::rename(&tmp, p);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_what_is_right_in_a_faulty_file() {
        let last = Config { font_size: 17, ..Default::default() };
        let read = |s: &str| parse(s.as_bytes(), &last);
        let (c, wrong) = read(r#"{"font_size":"13","theme":null,"claude_path":"C:\\c.exe","tools":{"Bash":false},"nonsense":1}"#).unwrap();
        assert_eq!(wrong, ["font_size", "theme"]);
        assert_eq!((c.font_size, c.theme.as_str()), (17, "light"));
        assert!(c.claude_path.is_some() && c.tools == [("Bash".to_string(), false)].into());
        // a switch that isn't clearly on is off
        let (c, wrong) = read(r#"{"tools":{"Bash":"no","Read":true,"Edit":null}}"#).unwrap();
        assert!(wrong.is_empty());
        assert_eq!(switched_off(&c.tools).collect::<Vec<_>>(), ["Bash", "Edit"]);
        // BOM
        assert_eq!(read("\u{feff}{\"font_size\":20}").unwrap().0.font_size, 20);
        assert_eq!(read(" ").unwrap().0, Config::default());
        assert!(read(r#"{"font_size":20,}"#).is_err());
        assert!(parse(b"{\"workspace\":\"C:\\\\B\xfccher\"}", &last).is_err());
    }

    #[test]
    fn never_loses_a_config_it_cant_read() {
        let dir = std::env::temp_dir().join(format!("clawd-config-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("config.json");
        let last = Config { tools: [("Bash".to_string(), false)].into(), ..Default::default() };
        let mut said = Vec::new();
        // a comma too many: the previous settings, and the file stays as it is
        let broken = r#"{"tools":{"Bash":false,},}"#;
        std::fs::write(&p, broken).unwrap();
        let (cfg, file) = load_from(&p, Some(last.clone()), &mut |s| said.push(s));
        assert!(cfg == last && file == File::Broken && said.len() == 1);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), broken);
        // without any previous settings it isn't overwritten either
        assert_eq!(load_from(&p, None, &mut |_| ()).1, File::Broken);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), broken);
        // changing a setting keeps the faulty file under another name
        save_over(&p, &cfg, file, &mut |_| ());
        assert_eq!(std::fs::read_to_string(dir.join("config.json.bak")).unwrap(), broken);
        assert!(load_from(&p, None, &mut |_| ()) == (last.clone(), File::Sound));
        // a list entry of the wrong kind doesn't switch anything back on
        std::fs::write(&p, r#"{"tools":["Bash"],"font_size":20}"#).unwrap();
        let (cfg, file) = load_from(&p, Some(last.clone()), &mut |_| ());
        assert!(cfg.tools == last.tools && cfg.font_size == 20 && file == File::Repaired);
        // locked by another program
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let before = std::fs::read(&p).unwrap();
            let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&p).unwrap();
            let (cfg, file) = load_from(&p, Some(last.clone()), &mut |_| ());
            assert!(cfg == last && file == File::Unreadable);
            save_over(&p, &cfg, file, &mut |_| ());
            drop(lock);
            assert_eq!(std::fs::read(&p).unwrap(), before);
        }
        // emptied by an editor that is about to write it
        std::fs::write(&p, "").unwrap();
        let (q, text) = (p.clone(), serde_json::to_string(&last).unwrap());
        let editor = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(15));
            std::fs::write(q, text).unwrap();
        });
        assert!(load_from(&p, Some(last.clone()), &mut |_| ()) == (last.clone(), File::Sound));
        editor.join().unwrap();
        // left empty: a reset
        std::fs::write(&p, "").unwrap();
        assert!(load_from(&p, Some(last.clone()), &mut |_| ()).0 == Config::default());
        // no file: the defaults, written out
        std::fs::remove_file(&p).unwrap();
        assert!(load_from(&p, None, &mut |_| ()) == (Config::default(), File::Sound) && p.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn keeps_every_backup() {
        let dir = std::env::temp_dir().join(format!("clawd-backup-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("config.json");
        let mut names = Vec::new();
        for _ in 0..3 {
            let b = backup_path(&p);
            std::fs::write(&b, "x").unwrap();
            names.push(b.file_name().unwrap().to_string_lossy().into_owned());
        }
        assert_eq!(names, ["config.json.bak", "config.json.bak2", "config.json.bak3"]);
        assert!(read_bytes(&p).unwrap().is_none());
        // not a file: an error, not "no settings"
        assert!(read_bytes(&dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn merges_reported_names() {
        let names = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let mut s: Switches = [("Bash", false), ("Old", true), ("OldOff", false), ("mcp__a__x", true), ("Read", true)]
            .map(|(k, v)| (k.to_string(), v))
            .into();
        merge_switches(&mut s, &names(&["Read", "Write"]), |n| n.starts_with("mcp__a__"));
        let want = [("Bash", false), ("OldOff", false), ("Read", true), ("Write", true), ("mcp__a__x", true)];
        assert_eq!(s, want.map(|(k, v)| (k.to_string(), v)).into());
        assert_eq!(switched_off(&s).collect::<Vec<_>>(), ["Bash", "OldOff"]);
    }

    #[test]
    fn reads_clawd_size() {
        assert_eq!(["tiny", "Large", "huge", ""].map(|n| clawd_size(n).1), [2, 6, 4, 4]);
    }

    #[test]
    fn reads_appearance_settings() {
        let old: Config = serde_json::from_str(r#"{"opacity":0.9}"#).unwrap();
        assert_eq!((old.font_size, old.theme.as_str()), (13, "light"));
        assert_eq!([0, 10, 13, 22, 400].map(font_size), [10, 10, 13, 22, 22]);
        assert_eq!(["dark", " Dark ", "light", "solarized", ""].map(theme), ["dark", "dark", "light", "light", "light"]);
    }
}
