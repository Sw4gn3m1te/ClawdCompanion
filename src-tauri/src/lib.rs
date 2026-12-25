mod attachments;
mod capture;
mod claude;
mod config;
mod models;
mod placement;
mod sessions;
mod tokens;

use claude::Bridge;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

#[tauri::command]
fn send_message(app: AppHandle, bridge: State<Bridge>, text: String, files: Option<Vec<PathBuf>>) -> Result<(), String> {
    bridge.send(&app, &text, &files.unwrap_or_default())
}

#[tauri::command]
fn new_session(app: AppHandle, bridge: State<Bridge>) {
    bridge.reset(&app);
}

#[tauri::command]
fn cancel(app: AppHandle, bridge: State<Bridge>) {
    bridge.cancel(&app);
}

#[derive(Serialize, Clone)]
struct PermissionMode {
    id: &'static str,
    label: &'static str,
}

#[derive(Serialize, Clone)]
struct Settings {
    version: String,
    model: String,
    /// With version, e.g. "Opus 5.6".
    model_label: String,
    /// The one in use: the configured one, or the next lower one the model supports.
    effort: String,
    permission_mode: String,
    chat_size: Option<(u32, u32)>,
    opacity: f64,
    font_size: u32,
    /// "light" or "dark".
    theme: &'static str,
    /// One of config::CLAWD_SIZES.
    clawd_size: &'static str,
    /// "fullscreen", "always" or "never": see capture.rs.
    keyboard_capture: String,
    /// Global shortcuts as configured; empty = off.
    toggle_shortcut: String,
    chat_shortcut: String,
    recent_workspaces: Vec<String>,
    /// Effective workspace folder; `custom_workspace` is false when it's Clawd's default one.
    workspace: String,
    custom_workspace: bool,
    models: Vec<models::ModelInfo>,
    efforts: Vec<&'static str>,
    permission_modes: Vec<PermissionMode>,
    /// Problems to show the user once (shortcut not registered, broken config moved aside).
    notices: Vec<String>,
}

/// Tray check items, keyed by menu id ("model:opus", "effort:medium", "perm:plan", ...).
#[derive(Default)]
struct TrayChecks(Mutex<Vec<(String, CheckMenuItem<tauri::Wry>)>>);

fn settings(app: &AppHandle) -> Settings {
    let cfg = config::load(app);
    let models = models::list();
    let (model, effort) = (config::model(&cfg), config::effort(&cfg));
    Settings {
        version: app.package_info().version.to_string(),
        permission_mode: config::permission_mode(&cfg).into(),
        workspace: config::workspace(app, &cfg).display().to_string(),
        custom_workspace: cfg.workspace.is_some(),
        model: model.into(),
        model_label: models::label(&models, model),
        effort: models::effort(&models, model, effort).unwrap_or_else(|| effort.into()),
        chat_size: cfg.chat_size,
        opacity: cfg.opacity,
        font_size: cfg.font_size,
        theme: config::theme(&cfg.theme),
        clawd_size: config::clawd_size(&cfg.clawd_size).0,
        keyboard_capture: config::keyboard_capture(&cfg).into(),
        toggle_shortcut: cfg.toggle_shortcut.trim().into(),
        chat_shortcut: cfg.chat_shortcut.trim().into(),
        recent_workspaces: cfg.recent_workspaces.iter().map(|p| p.display().to_string()).collect(),
        models,
        efforts: config::EFFORTS.to_vec(),
        permission_modes: config::PERMISSION_MODES.iter().map(|&(id, label)| PermissionMode { id, label }).collect(),
        notices: [app.state::<ShortcutError>().0.lock().unwrap().clone(), config::NOTICE.lock().unwrap().clone()]
            .into_iter()
            .flatten()
            .collect(),
    }
}

/// Without the tray, so from any thread.
fn emit_settings(app: &AppHandle) {
    let _ = app.emit("settings", settings(app));
}

/// "", "default" or None mean "use Clawd's own workspace folder".
fn normalize(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
}

fn sync_tray_checks(app: &AppHandle, s: &Settings) {
    let model = models::find(&s.models, &s.model);
    let model_id = format!("model:{}", model.map_or(&s.model, |m| &m.value));
    let effort_id = format!("effort:{}", s.effort);
    let perm_id = format!("perm:{}", s.permission_mode);
    let opacity_id = format!("opacity:{}", (s.opacity * 100.0).round() as u32);
    let theme_id = format!("theme:{}", s.theme);
    let size_id = format!("size:{}", s.clawd_size);
    let capture_id = format!("capture:{}", s.keyboard_capture);
    let ws_id = if s.custom_workspace { "" } else { "ws:default" };
    for (id, item) in app.state::<TrayChecks>().0.lock().unwrap().iter() {
        let on = [&model_id, &effort_id, &perm_id, &opacity_id, &theme_id, &size_id, &capture_id].contains(&id) || id == ws_id;
        let _ = item.set_checked(on);
        if let Some(e) = id.strip_prefix("effort:") {
            let _ = item.set_enabled(model.is_none_or(|m| m.efforts.iter().any(|x| x == e)));
        }
    }
}

/// Disabled tray item showing the current workspace path.
#[derive(Default)]
struct WorkspaceLabel(Mutex<Option<MenuItem<tauri::Wry>>>);

/// The tray's Model submenu, refilled when the list of models changes.
#[derive(Default)]
struct ModelMenu(Mutex<Option<Submenu<tauri::Wry>>>);

fn fill_model_menu(app: &AppHandle) -> tauri::Result<()> {
    let Some(menu) = app.state::<ModelMenu>().0.lock().unwrap().clone() else { return Ok(()) };
    while menu.remove_at(0)?.is_some() {}
    let mut items = Vec::new();
    let more = Submenu::with_id(app, "more_models", "More models", true)?;
    for m in models::list() {
        let id = format!("model:{}", m.value);
        let item = CheckMenuItem::with_id(app, &id, &m.label, true, false, None::<&str>)?;
        if m.more { more.append(&item)? } else { menu.append(&item)? }
        items.push((id, item));
    }
    if !more.items()?.is_empty() {
        menu.append_items(&[&PredefinedMenuItem::separator(app)?, &more])?;
    }
    let checks = app.state::<TrayChecks>();
    let mut checks = checks.0.lock().unwrap();
    checks.retain(|(id, _)| !id.starts_with("model:"));
    checks.extend(items);
    Ok(())
}

/// Main thread only: menu calls from other threads wait for it, which could hold up a lock the
/// main thread wants.
fn models_changed(app: &AppHandle) {
    let _ = fill_model_menu(app);
    let s = settings(app);
    sync_tray(app, &s);
    let _ = app.emit("settings", s);
}

#[derive(Default)]
struct ShortcutError(Mutex<Option<String>>);

fn sync_tray(app: &AppHandle, s: &Settings) {
    sync_tray_checks(app, s);
    if let Some(item) = app.state::<WorkspaceLabel>().0.lock().unwrap().as_ref() {
        let _ = item.set_text(format!("Current: {}", s.workspace));
    }
}

/// Saves the change, restarts Claude Code and tells the UI. `new_session` drops the
/// conversation (needed when the workspace changes); otherwise it's resumed.
fn update_settings(app: &AppHandle, new_session: bool, f: impl FnOnce(&mut config::Config)) -> Settings {
    config::update(app, f);
    let bridge = app.state::<Bridge>();
    if new_session {
        bridge.reset_when_idle(app);
    } else {
        bridge.restart_when_idle(app);
    }
    let s = settings(app);
    sync_tray(app, &s);
    let _ = app.emit("settings", s.clone());
    s
}

fn apply_permission_mode(app: &AppHandle, mode: &str) -> Result<Settings, String> {
    let Some(&(id, _)) = config::PERMISSION_MODES.iter().find(|(id, _)| id.eq_ignore_ascii_case(mode)) else {
        let ids: Vec<_> = config::PERMISSION_MODES.iter().map(|(id, _)| *id).collect();
        return Err(format!("Unknown permission mode \"{mode}\". Use one of: {}", ids.join(", ")));
    };
    Ok(update_settings(app, false, |c| c.permission_mode = Some(id.into())))
}

/// `None` (or "default") switches back to Clawd's own workspace folder.
fn apply_workspace(app: &AppHandle, path: Option<String>) -> Result<Settings, String> {
    // stored absolute: the cwd and Claude Code's session folder name both derive from it
    let path = normalize(path).map(|p| config::resolve_dir(&p)).transpose()?;
    Ok(update_settings(app, true, |c| {
        if let Some(p) = &path {
            config::remember_workspace(c, p);
        }
        c.workspace = path;
    }))
}

/// Saves a change that only concerns Clawd's own windows: no Claude Code restart needed.
fn update_ui_settings(app: &AppHandle, f: impl FnOnce(&mut config::Config)) -> Settings {
    config::update(app, f);
    let s = settings(app);
    sync_tray(app, &s);
    let _ = app.emit("settings", s.clone());
    s
}

fn apply_opacity(app: &AppHandle, percent: u32) -> Settings {
    update_ui_settings(app, |c| c.opacity = (percent.clamp(20, 100) as f64) / 100.0)
}

fn apply_font_size(app: &AppHandle, size: u32) -> Settings {
    update_ui_settings(app, |c| c.font_size = config::font_size(size))
}

fn apply_theme(app: &AppHandle, theme: &str) -> Settings {
    update_ui_settings(app, |c| c.theme = config::theme(theme).into())
}

fn apply_clawd_size(app: &AppHandle, size: &str) -> Settings {
    let s = update_ui_settings(app, |c| c.clawd_size = config::clawd_size(size).0.into());
    placement::resize_clawd(app);
    s
}

/// Read whenever the chat is focused.
fn apply_keyboard_capture(app: &AppHandle, mode: &str) -> Settings {
    update_ui_settings(app, |c| c.keyboard_capture = mode.into())
}

fn pick_workspace_dialog(app: &AppHandle) {
    let start = config::workspace(app, &config::load(app));
    let app = app.clone();
    app.dialog().file().set_title("Choose Clawd's workspace").set_directory(start).pick_folder({
        let app = app.clone();
        move |picked| {
            if let Some(Ok(p)) = picked.map(|f| f.into_path()) {
                let _ = apply_workspace(&app, Some(p.display().to_string()));
            }
        }
    });
}

fn apply_model(app: &AppHandle, model: &str) -> Result<Settings, String> {
    let m = model.trim();
    let ok = !m.is_empty() && m.len() <= 100 && m.chars().all(|c| c.is_ascii_alphanumeric() || "._-:[]".contains(c));
    if !ok {
        return Err(format!("\"{m}\" isn't a valid model name. Use one of: {}, or a full model name", config::MODELS.join(", ")));
    }
    let m = m.to_string();
    Ok(update_settings(app, false, |c| c.model = Some(m)))
}

fn apply_effort(app: &AppHandle, effort: &str) -> Result<Settings, String> {
    let e = effort.trim().to_lowercase();
    if !config::EFFORTS.contains(&e.as_str()) {
        return Err(format!("Unknown effort \"{e}\". Use one of: {}", config::EFFORTS.join(", ")));
    }
    Ok(update_settings(app, false, |c| c.effort = Some(e)))
}

#[tauri::command]
fn get_settings(app: AppHandle) -> Settings {
    settings(&app)
}

#[tauri::command]
fn set_model(app: AppHandle, model: String) -> Result<Settings, String> {
    apply_model(&app, &model)
}

#[tauri::command]
fn set_effort(app: AppHandle, effort: String) -> Result<Settings, String> {
    apply_effort(&app, &effort)
}

#[tauri::command]
fn set_opacity(app: AppHandle, percent: u32) -> Settings {
    apply_opacity(&app, percent)
}

#[tauri::command]
fn set_font_size(app: AppHandle, size: u32) -> Settings {
    apply_font_size(&app, size)
}

#[tauri::command]
fn set_theme(app: AppHandle, theme: String) -> Settings {
    apply_theme(&app, &theme)
}

#[tauri::command]
fn set_clawd_size(app: AppHandle, size: String) -> Settings {
    apply_clawd_size(&app, &size)
}

#[tauri::command]
fn set_permission_mode(app: AppHandle, mode: String) -> Result<Settings, String> {
    apply_permission_mode(&app, &mode)
}

#[tauri::command]
fn set_workspace(app: AppHandle, path: Option<String>) -> Result<Settings, String> {
    apply_workspace(&app, path)
}

/// Opens a folder picker; the result arrives as a "settings" event.
#[tauri::command]
fn pick_workspace(app: AppHandle) {
    pick_workspace_dialog(&app);
}

/// Off the main thread: transcripts can be large.
#[tauri::command(async)]
fn list_sessions(app: AppHandle) -> Vec<sessions::SessionInfo> {
    sessions::list(&config::workspace(&app, &config::load(&app)), 10)
}

#[derive(Serialize)]
struct ResumedSession {
    history: Vec<sessions::HistoryEntry>,
    chat_tokens: u64,
}

/// Switches to a saved session and returns its conversation for the bubble.
#[tauri::command(async)]
fn resume_session(app: AppHandle, bridge: State<Bridge>, id: String) -> Result<ResumedSession, String> {
    let workspace = config::workspace(&app, &config::load(&app));
    let (history, chat_tokens) = sessions::load(&workspace, &id, 30)
        .ok_or_else(|| format!("No saved chat \"{id}\" in this workspace."))?;
    let chat_tokens = bridge.resume(&app, &id, chat_tokens);
    Ok(ResumedSession { history, chat_tokens })
}

#[tauri::command]
fn current_session(bridge: State<Bridge>) -> Option<String> {
    bridge.session_id()
}

fn register_shortcuts(app: &AppHandle) {
    let cfg = config::load(app);
    let shortcuts = [
        ("toggle_shortcut", cfg.toggle_shortcut, placement::toggle_clawd as fn(&AppHandle)),
        ("chat_shortcut", cfg.chat_shortcut, placement::chat_shortcut as fn(&AppHandle)),
    ];
    let mut errors = Vec::new();
    for (key, shortcut, action) in shortcuts {
        if shortcut.trim().is_empty() {
            continue;
        }
        let result = app.global_shortcut().on_shortcut(shortcut.as_str(), move |app, _, ev| {
            if ev.state == ShortcutState::Pressed {
                action(app);
            }
        });
        if let Err(e) = result {
            errors.push(format!("Shortcut \"{shortcut}\" couldn't be registered ({e}). Change {key} in the config."));
        }
    }
    if !errors.is_empty() {
        *app.state::<ShortcutError>().0.lock().unwrap() = Some(errors.join("
"));
    }
}

/// `/remote-control`: continues the conversation in a terminal with Remote Control on.
#[tauri::command]
fn remote_control(app: AppHandle, bridge: State<Bridge>) -> Result<(), String> {
    bridge.remote_control(&app)
}

#[tauri::command]
fn respond_permission(bridge: State<Bridge>, request_id: String, response: serde_json::Value) -> Result<(), String> {
    bridge.respond(&request_id, response)
}

/// Off the main thread: decoding and writing a screenshot takes a moment.
#[tauri::command(async)]
fn save_pasted_image(data_base64: String, ext: String) -> Result<PathBuf, String> {
    attachments::save_pasted_image(&data_base64, &ext)
}

/// Links in replies, i.e. from untrusted text: nothing but web pages may be opened.
fn web_url(url: &str) -> Result<tauri::Url, String> {
    let parsed = tauri::Url::parse(url.trim()).ok();
    parsed
        // "https://bank.com@evil.com" goes to evil.com
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.has_host() && u.username().is_empty() && u.password().is_none())
        .ok_or_else(|| "Only http and https links can be opened.".into())
}

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    // the parsed form: spaces, quotes and the like are escaped
    app.opener().open_url(web_url(&url)?.as_str(), None::<&str>).map_err(|e| format!("Couldn't open the link: {e}"))
}

/// Native right-click menu on Clawd (replaces the webview's save/copy/inspect menu).
#[tauri::command]
fn show_context_menu(window: tauri::Window) -> Result<(), String> {
    let app = window.app_handle();
    let hide = MenuItem::with_id(app, "ctx_hide", "Hide Clawd", true, None::<&str>).map_err(|e| e.to_string())?;
    let menu = Menu::with_items(app, &[&hide]).map_err(|e| e.to_string())?;
    window.popup_menu(&menu).map_err(|e| e.to_string())
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

fn open(app: &AppHandle, path: PathBuf) {
    if let Err(e) = app.opener().open_path(path.to_string_lossy(), None::<&str>) {
        let _ = app.emit("clawd", claude::ClawdEvent::Error { message: format!("Couldn't open {}: {e}", path.display()), exited: false });
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show / hide Clawd", true, None::<&str>)?;
    let chat = MenuItem::with_id(app, "chat", "Open chat", true, None::<&str>)?;
    let new = MenuItem::with_id(app, "new", "New chat", true, None::<&str>)?;
    let workspace = MenuItem::with_id(app, "open_workspace", "Open folder", true, None::<&str>)?;
    let config_dir = MenuItem::with_id(app, "open_config_dir", "Open config folder", true, None::<&str>)?;
    let config_file = MenuItem::with_id(app, "open_config", "Open config", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let sep = || PredefinedMenuItem::separator(app);

    let mut checks = Vec::new();
    let mut check_submenu = |title: &str, kind: &str, values: &[&str]| -> tauri::Result<Submenu<tauri::Wry>> {
        let sub = Submenu::with_id(app, kind, title, true)?;
        for v in values {
            let id = format!("{kind}:{v}");
            let item = CheckMenuItem::with_id(app, &id, capitalize(v), true, false, None::<&str>)?;
            sub.append(&item)?;
            checks.push((id, item));
        }
        Ok(sub)
    };
    let model_menu = Submenu::with_id(app, "model", "Model", true)?;
    let effort_menu = check_submenu("Effort", "effort", &config::EFFORTS)?;
    let theme_menu = check_submenu("Theme", "theme", &config::THEMES)?;
    let size_menu = check_submenu("Clawd size", "size", &config::CLAWD_SIZES.map(|(id, _)| id))?;

    let perm_menu = Submenu::with_id(app, "perm", "Permissions", true)?;
    for (id, label) in config::PERMISSION_MODES {
        let menu_id = format!("perm:{id}");
        let item = CheckMenuItem::with_id(app, &menu_id, label, true, false, None::<&str>)?;
        perm_menu.append(&item)?;
        checks.push((menu_id, item));
    }

    let opacity_menu = Submenu::with_id(app, "opacity", "Opacity", true)?;
    for p in config::OPACITIES {
        let id = format!("opacity:{p}");
        let item = CheckMenuItem::with_id(app, &id, format!("{p}%"), true, false, None::<&str>)?;
        opacity_menu.append(&item)?;
        checks.push((id, item));
    }

    let capture_menu = Submenu::with_id(app, "capture", "Keep app in focus", true)?;
    for (id, label) in config::KEYBOARD_CAPTURE {
        let menu_id = format!("capture:{id}");
        let item = CheckMenuItem::with_id(app, &menu_id, label, true, false, None::<&str>)?;
        capture_menu.append(&item)?;
        checks.push((menu_id, item));
    }

    let ws_menu = Submenu::with_id(app, "ws", "Workspace", true)?;
    let ws_current = MenuItem::with_id(app, "ws:current", "Current: …", false, None::<&str>)?;
    let ws_pick = MenuItem::with_id(app, "ws:pick", "Choose folder…", true, None::<&str>)?;
    let ws_default = CheckMenuItem::with_id(app, "ws:default", "Clawd's own folder", true, false, None::<&str>)?;
    ws_menu.append_items(&[&ws_current, &ws_pick, &ws_default, &sep()?, &workspace])?;
    checks.push(("ws:default".into(), ws_default));

    *app.state::<TrayChecks>().0.lock().unwrap() = checks;
    *app.state::<WorkspaceLabel>().0.lock().unwrap() = Some(ws_current);
    *app.state::<ModelMenu>().0.lock().unwrap() = Some(model_menu.clone());
    fill_model_menu(app)?;
    sync_tray(app, &settings(app));

    // Off unless the user ticks it; its state lives in the OS (registry Run key), not config.
    let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart = CheckMenuItem::with_id(app, "autostart", "Start with Windows", true, autostart_on, None::<&str>)?;
    let autostart_item = autostart.clone();

    let claude_menu = Submenu::with_items(app, "Claude", true, &[&model_menu, &effort_menu, &perm_menu])?;
    let look_menu = Submenu::with_items(app, "Appearance", true, &[&theme_menu, &size_menu, &opacity_menu])?;
    let settings_menu =
        Submenu::with_items(app, "Settings", true, &[&capture_menu, &autostart, &sep()?, &config_file, &config_dir])?;
    let menu = Menu::with_items(
        app,
        &[&show, &chat, &new, &sep()?, &claude_menu, &ws_menu, &look_menu, &settings_menu, &sep()?, &quit],
    )?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip(format!("Clawd Companion {}", app.package_info().version))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, ev| {
            let id = ev.id.as_ref();
            if id == "autostart" {
                let launcher = app.autolaunch();
                let on = launcher.is_enabled().unwrap_or(false);
                let result = if on { launcher.disable() } else { launcher.enable() };
                if let Err(e) = result {
                    let _ = app.emit("clawd", claude::ClawdEvent::Error { message: format!("Couldn't change autostart: {e}"), exited: false });
                }
                // the click already toggled the check mark; show the real state instead
                let _ = autostart_item.set_checked(launcher.is_enabled().unwrap_or(false));
                return;
            }
            if let Some(m) = id.strip_prefix("model:") {
                let _ = apply_model(app, m);
                return;
            }
            if let Some(e) = id.strip_prefix("effort:") {
                let _ = apply_effort(app, e);
                return;
            }
            if let Some(p) = id.strip_prefix("opacity:").and_then(|p| p.parse().ok()) {
                apply_opacity(app, p);
                return;
            }
            if let Some(t) = id.strip_prefix("theme:") {
                apply_theme(app, t);
                return;
            }
            if let Some(s) = id.strip_prefix("size:") {
                apply_clawd_size(app, s);
                return;
            }
            if let Some(m) = id.strip_prefix("capture:") {
                apply_keyboard_capture(app, m);
                return;
            }
            if let Some(m) = id.strip_prefix("perm:") {
                let _ = apply_permission_mode(app, m);
                return;
            }
            match id {
                "ws:pick" => return pick_workspace_dialog(app),
                "ws:default" => {
                    let _ = apply_workspace(app, None);
                    return;
                }
                _ => {}
            }
            match id {
                "show" => placement::toggle_clawd(app),
                "chat" => placement::open_chat(app, true),
                "new" => {
                    app.state::<Bridge>().reset(app);
                    let _ = app.emit("tray", "new_chat");
                }
                "open_workspace" => open(app, config::workspace(app, &config::load(app))),
                "open_config_dir" => {
                    let path = config::path(app);
                    config::load(app); // creates the file (and folder) if missing
                    open(app, path.parent().map(PathBuf::from).unwrap_or(path));
                }
                "open_config" => {
                    config::load(app);
                    open(app, config::path(app));
                }
                "quit" => app.exit(0),
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                placement::toggle_clawd(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        // first, so a second start ends before it touches anything
        .plugin(tauri_plugin_single_instance::init(|app, _, _| placement::show_clawd(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .manage(Bridge::default())
        .manage(placement::ChatState::default())
        .manage(TrayChecks::default())
        .manage(WorkspaceLabel::default())
        .manage(ShortcutError::default())
        .manage(ModelMenu::default())
        // popup (context) menu clicks arrive here, tray menu clicks in build_tray
        .on_menu_event(|app, ev| {
            if ev.id.as_ref() == "ctx_hide" {
                placement::hide_clawd(app);
            }
        })
        .invoke_handler(tauri::generate_handler![
            send_message,
            new_session,
            cancel,
            placement::toggle_chat,
            placement::show_chat,
            placement::close_chat,
            placement::resize_chat,
            placement::chat_layout,
            placement::clawd_settled,
            placement::pointer_held,
            placement::chat_drag,
            remote_control,
            show_context_menu,
            get_settings,
            set_model,
            set_effort,
            set_permission_mode,
            set_opacity,
            set_font_size,
            set_theme,
            set_clawd_size,
            set_workspace,
            pick_workspace,
            respond_permission,
            save_pasted_image,
            open_url,
            list_sessions,
            resume_session,
            current_session
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(attachments::clean_up);
            register_shortcuts(&handle);
            placement::place(&handle);
            models::load_cache(&handle);
            build_tray(&handle)?;
            models::refresh(&handle, |app| {
                let a = app.clone();
                let _ = app.run_on_main_thread(move || models_changed(&a));
            });
            // the chat follows Clawd around
            let clawd = app.get_webview_window(placement::CLAWD).expect("Clawd window");
            let h = handle.clone();
            clawd.on_window_event(move |ev| {
                match ev {
                    WindowEvent::Moved(_) => placement::layout(&h),
                    WindowEvent::Resized(_) => {
                        placement::fit_clawd(&h);
                        placement::layout(&h);
                    }
                    _ => {}
                }
            });
            placement::show_clawd(&handle);
            placement::keep_on_top(&handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Clawd")
        .run(|app, ev| {
            if let tauri::RunEvent::Exit = ev {
                app.state::<Bridge>().shutdown(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_only_web_links() {
        assert_eq!(web_url(" https://example.com/a b?q=\"x\" ").unwrap().as_str(), "https://example.com/a%20b?q=%22x%22");
        assert!(web_url("HTTP://localhost:3000").is_ok());
        for bad in ["file:///C:/Windows/System32/calc.exe", "C:\\Windows\\System32\\calc.exe", "calc.exe", "javascript:alert(1)",
            "ms-settings:", "\\\\server\\share", "mailto:a@b.c", "https://bank.com@evil.com/", "https://", ""] {
            assert!(web_url(bad).is_err(), "{bad}");
        }
    }
}
