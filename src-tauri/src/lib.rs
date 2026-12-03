mod claude;
mod config;
mod sessions;

use claude::Bridge;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, State, WebviewWindow};

#[derive(Deserialize, Clone, Copy)]
struct Rect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Default)]
struct HitRegions(Arc<Mutex<Vec<Rect>>>);

#[tauri::command]
fn send_message(app: AppHandle, bridge: State<Bridge>, text: String, files: Option<Vec<PathBuf>>) -> Result<(), String> {
    bridge.send(&app, &text, &files.unwrap_or_default())
}

#[tauri::command]
fn new_session(app: AppHandle, bridge: State<Bridge>) {
    bridge.reset(&app);
}

#[tauri::command]
fn cancel(bridge: State<Bridge>) {
    bridge.cancel();
}

#[tauri::command]
fn set_hit_regions(regions: State<HitRegions>, rects: Vec<Rect>) {
    *regions.0.lock().unwrap() = rects;
}

#[tauri::command]
fn save_position(app: AppHandle, x: i32, y: i32) {
    config::update(&app, |c| c.position = Some((x, y)));
}

/// Window size (logical px) for a chat bubble of `w`x`h`: room for the bubble above Clawd.
fn window_size_for(chat: Option<(u32, u32)>) -> LogicalSize<f64> {
    let (w, h) = chat.unwrap_or((0, 0));
    LogicalSize::new((w as f64 + 30.0).max(330.0), (h as f64 + 160.0).max(460.0))
}

/// The default bubble size is the smallest one.
const CHAT_MIN: (u32, u32) = (306, 306);
const CHAT_MAX: (u32, u32) = (900, 1000);

/// Resizes the window for a new bubble size, keeping its bottom-right corner (and Clawd) in place.
#[tauri::command]
fn resize_chat(app: AppHandle, window: WebviewWindow, w: u32, h: u32, save: bool) -> Result<(), String> {
    let size = (w.clamp(CHAT_MIN.0, CHAT_MAX.0), h.clamp(CHAT_MIN.1, CHAT_MAX.1));
    let err = |e: tauri::Error| e.to_string();
    let (pos, old, scale) = (window.outer_position().map_err(err)?, window.outer_size().map_err(err)?, window.scale_factor().map_err(err)?);
    let new = window_size_for(Some(size)).to_physical::<i32>(scale);
    if (new.width as u32, new.height as u32) != (old.width, old.height) {
        let x = pos.x + old.width as i32 - new.width;
        let y = pos.y + old.height as i32 - new.height;
        window.set_size(new).map_err(err)?;
        window.set_position(PhysicalPosition::new(x, y)).map_err(err)?;
    }
    if save {
        config::update(&app, |c| c.chat_size = Some(size));
    }
    Ok(())
}

fn place_window(app: &AppHandle, win: &WebviewWindow) {
    let cfg = config::load(app);
    if cfg.chat_size.is_some() {
        let _ = win.set_size(window_size_for(cfg.chat_size));
    }
    if let Some((x, y)) = cfg.position {
        let on_screen = win
            .available_monitors()
            .unwrap_or_default()
            .iter()
            .any(|m| {
                let (p, s) = (m.position(), m.size());
                x >= p.x && y >= p.y && x < p.x + s.width as i32 && y < p.y + s.height as i32
            });
        if on_screen {
            let _ = win.set_position(PhysicalPosition::new(x, y));
            return;
        }
    }
    if let (Ok(Some(m)), Ok(size)) = (win.primary_monitor(), win.outer_size()) {
        let area = m.work_area();
        let x = area.position.x + area.size.width as i32 - size.width as i32;
        let y = area.position.y + area.size.height as i32 - size.height as i32;
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
}

/// The window is mostly transparent; let clicks fall through everywhere except
/// Clawd and the bubble. Ignored windows get no mouse events, so the webview
/// can't detect re-entry itself; we poll the cursor here instead.
fn start_click_through(app: &AppHandle, win: WebviewWindow) {
    let regions = app.state::<HitRegions>().0.clone();
    let app = app.clone();
    std::thread::spawn(move || {
        let mut ignoring: Option<bool> = None;
        loop {
            std::thread::sleep(Duration::from_millis(40));
            if !win.is_visible().unwrap_or(true) {
                // nothing to hit-test while hidden; check back less often
                std::thread::sleep(Duration::from_millis(400));
                continue;
            }
            let (Ok(cur), Ok(pos), Ok(scale)) = (app.cursor_position(), win.outer_position(), win.scale_factor()) else {
                continue;
            };
            let lx = (cur.x - pos.x as f64) / scale;
            let ly = (cur.y - pos.y as f64) / scale;
            let inside = regions
                .lock()
                .unwrap()
                .iter()
                .any(|r| lx >= r.x && ly >= r.y && lx < r.x + r.w && ly < r.y + r.h);
            if ignoring != Some(!inside) {
                ignoring = Some(!inside);
                let _ = win.set_ignore_cursor_events(!inside);
            }
        }
    });
}

fn toggle_visible(win: &WebviewWindow) {
    if win.is_visible().unwrap_or(false) {
        let _ = win.hide();
    } else {
        let _ = win.show();
    }
}

#[derive(Serialize, Clone)]
struct PermissionMode {
    id: &'static str,
    label: &'static str,
}

#[derive(Serialize, Clone)]
struct Settings {
    model: String,
    effort: String,
    permission_mode: String,
    chat_size: Option<(u32, u32)>,
    opacity: f64,
    recent_workspaces: Vec<String>,
    /// Effective workspace folder; `custom_workspace` is false when it's Clawd's default one.
    workspace: String,
    custom_workspace: bool,
    models: Vec<&'static str>,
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
    Settings {
        permission_mode: config::permission_mode(&cfg).into(),
        workspace: config::workspace(app, &cfg).display().to_string(),
        custom_workspace: cfg.workspace.is_some(),
        model: config::model(&cfg).into(),
        effort: config::effort(&cfg).into(),
        chat_size: cfg.chat_size,
        opacity: cfg.opacity,
        recent_workspaces: cfg.recent_workspaces.iter().map(|p| p.display().to_string()).collect(),
        models: config::MODELS.to_vec(),
        efforts: config::EFFORTS.to_vec(),
        permission_modes: config::PERMISSION_MODES.iter().map(|&(id, label)| PermissionMode { id, label }).collect(),
        notices: [app.state::<ShortcutError>().0.lock().unwrap().clone(), config::NOTICE.lock().unwrap().clone()]
            .into_iter()
            .flatten()
            .collect(),
    }
}

/// "", "default" or None mean "use Clawd's own workspace folder".
fn normalize(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
}

fn sync_tray_checks(app: &AppHandle, s: &Settings) {
    let model_id = format!("model:{}", s.model);
    let effort_id = format!("effort:{}", s.effort);
    let perm_id = format!("perm:{}", s.permission_mode);
    let opacity_id = format!("opacity:{}", (s.opacity * 100.0).round() as u32);
    let ws_id = if s.custom_workspace { "" } else { "ws:default" };
    for (id, item) in app.state::<TrayChecks>().0.lock().unwrap().iter() {
        let _ = item.set_checked(*id == model_id || *id == effort_id || *id == perm_id || *id == opacity_id || id == ws_id);
    }
}

/// Disabled tray item showing the current workspace path.
#[derive(Default)]
struct WorkspaceLabel(Mutex<Option<MenuItem<tauri::Wry>>>);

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
        bridge.reset_when_idle();
    } else {
        bridge.restart_when_idle();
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

/// Opacity only restyles the window; no Claude Code restart needed.
fn apply_opacity(app: &AppHandle, percent: u32) -> Settings {
    config::update(app, |c| c.opacity = (percent.clamp(20, 100) as f64) / 100.0);
    let s = settings(app);
    sync_tray(app, &s);
    let _ = app.emit("settings", s.clone());
    s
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

#[tauri::command]
fn list_sessions(app: AppHandle) -> Vec<sessions::SessionInfo> {
    sessions::list(&config::workspace(&app, &config::load(&app)), 10)
}

/// Switches to a saved session and returns its conversation for the bubble.
#[tauri::command]
fn resume_session(app: AppHandle, bridge: State<Bridge>, id: String) -> Result<Vec<sessions::HistoryEntry>, String> {
    let history = sessions::history(&config::workspace(&app, &config::load(&app)), &id, 30)
        .ok_or_else(|| format!("No saved session \"{id}\" in this workspace."))?;
    bridge.resume(&id);
    Ok(history)
}

#[tauri::command]
fn current_session(bridge: State<Bridge>) -> Option<String> {
    bridge.session_id()
}

fn register_toggle_shortcut(app: &AppHandle) {
    let shortcut = config::load(app).toggle_shortcut;
    if shortcut.trim().is_empty() {
        return;
    }
    let result = app.global_shortcut().on_shortcut(shortcut.as_str(), |app, _, ev| {
        if ev.state == ShortcutState::Pressed {
            if let Some(win) = app.get_webview_window("main") {
                toggle_visible(&win);
            }
        }
    });
    if let Err(e) = result {
        *app.state::<ShortcutError>().0.lock().unwrap() =
            Some(format!("Shortcut \"{shortcut}\" couldn't be registered ({e}). Change toggle_shortcut in the config."));
    }
}

#[tauri::command]
fn respond_permission(bridge: State<Bridge>, request_id: String, response: serde_json::Value) -> Result<(), String> {
    bridge.respond(&request_id, response)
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
        let _ = app.emit("clawd", claude::ClawdEvent::Error { message: format!("Couldn't open {}: {e}", path.display()) });
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show / hide Clawd", true, None::<&str>)?;
    let chat = MenuItem::with_id(app, "chat", "Open chat", true, None::<&str>)?;
    let new = MenuItem::with_id(app, "new", "New chat", true, None::<&str>)?;
    let workspace = MenuItem::with_id(app, "open_workspace", "Open Clawd folder", true, None::<&str>)?;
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
    let model_menu = check_submenu("Model", "model", &config::MODELS)?;
    let effort_menu = check_submenu("Effort", "effort", &config::EFFORTS)?;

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

    let ws_menu = Submenu::with_id(app, "ws", "Workspace", true)?;
    let ws_current = MenuItem::with_id(app, "ws:current", "Current: …", false, None::<&str>)?;
    let ws_pick = MenuItem::with_id(app, "ws:pick", "Choose folder…", true, None::<&str>)?;
    let ws_default = CheckMenuItem::with_id(app, "ws:default", "Clawd's own folder", true, false, None::<&str>)?;
    ws_menu.append_items(&[&ws_current, &ws_pick, &ws_default])?;
    checks.push(("ws:default".into(), ws_default));

    *app.state::<TrayChecks>().0.lock().unwrap() = checks;
    *app.state::<WorkspaceLabel>().0.lock().unwrap() = Some(ws_current);
    sync_tray(app, &settings(app));

    // Off unless the user ticks it; its state lives in the OS (registry Run key), not config.
    let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart = CheckMenuItem::with_id(app, "autostart", "Start with Windows", true, autostart_on, None::<&str>)?;
    let autostart_item = autostart.clone();

    let menu = Menu::with_items(
        app,
        &[
            &show, &chat, &new, &sep()?, &perm_menu, &ws_menu, &model_menu, &effort_menu, &opacity_menu, &sep()?, &workspace,
            &config_dir, &config_file, &sep()?, &autostart, &quit,
        ],
    )?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Clawd")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, ev| {
            let id = ev.id.as_ref();
            if id == "autostart" {
                let launcher = app.autolaunch();
                let on = launcher.is_enabled().unwrap_or(false);
                let result = if on { launcher.disable() } else { launcher.enable() };
                if let Err(e) = result {
                    let _ = app.emit("clawd", claude::ClawdEvent::Error { message: format!("Couldn't change autostart: {e}") });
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
            let Some(win) = app.get_webview_window("main") else { return };
            match id {
                "show" => toggle_visible(&win),
                "chat" => {
                    let _ = win.show();
                    let _ = win.set_focus();
                    let _ = app.emit("tray", "open_chat");
                }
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
                if let Some(win) = tray.app_handle().get_webview_window("main") {
                    toggle_visible(&win);
                }
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .manage(Bridge::default())
        .manage(HitRegions::default())
        .manage(TrayChecks::default())
        .manage(WorkspaceLabel::default())
        .manage(ShortcutError::default())
        // popup (context) menu clicks arrive here, tray menu clicks in build_tray
        .on_menu_event(|app, ev| {
            if ev.id.as_ref() == "ctx_hide" {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            send_message,
            new_session,
            cancel,
            set_hit_regions,
            save_position,
            resize_chat,
            show_context_menu,
            get_settings,
            set_model,
            set_effort,
            set_permission_mode,
            set_opacity,
            set_workspace,
            pick_workspace,
            respond_permission,
            list_sessions,
            resume_session,
            current_session
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            register_toggle_shortcut(&handle);
            let win = app.get_webview_window("main").expect("main window");
            place_window(&handle, &win);
            build_tray(&handle)?;
            start_click_through(&handle, win.clone());
            win.show()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Clawd")
        .run(|app, ev| {
            if let tauri::RunEvent::Exit = ev {
                app.state::<Bridge>().shutdown();
            }
        });
}
