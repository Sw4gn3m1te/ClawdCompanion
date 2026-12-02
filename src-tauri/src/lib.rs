mod claude;
mod config;

use claude::Bridge;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri_plugin_opener::OpenerExt;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, State, WebviewWindow};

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
fn send_message(app: AppHandle, bridge: State<Bridge>, text: String) -> Result<(), String> {
    bridge.send(&app, &text)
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
    let mut cfg = config::load(&app);
    cfg.position = Some((x, y));
    config::save(&app, &cfg);
}

fn place_window(app: &AppHandle, win: &WebviewWindow) {
    if let Some((x, y)) = config::load(app).position {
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
struct Settings {
    model: Option<String>,
    effort: Option<String>,
    models: Vec<&'static str>,
    efforts: Vec<&'static str>,
}

/// Tray check items, keyed by menu id ("model:opus", "effort:default", ...).
#[derive(Default)]
struct TrayChecks(Mutex<Vec<(String, CheckMenuItem<tauri::Wry>)>>);

fn settings(app: &AppHandle) -> Settings {
    let cfg = config::load(app);
    Settings { model: cfg.model, effort: cfg.effort, models: config::MODELS.to_vec(), efforts: config::EFFORTS.to_vec() }
}

/// "", "default" or None mean "use Claude Code's default".
fn normalize(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
}

fn sync_tray_checks(app: &AppHandle, s: &Settings) {
    let model_id = format!("model:{}", s.model.as_deref().unwrap_or("default"));
    let effort_id = format!("effort:{}", s.effort.as_deref().unwrap_or("default"));
    for (id, item) in app.state::<TrayChecks>().0.lock().unwrap().iter() {
        let _ = item.set_checked(*id == model_id || *id == effort_id);
    }
}

/// Saves the change, restarts Claude Code (resuming the session) and tells the UI.
fn update_settings(app: &AppHandle, f: impl FnOnce(&mut config::Config)) -> Settings {
    let mut cfg = config::load(app);
    f(&mut cfg);
    config::save(app, &cfg);
    app.state::<Bridge>().restart_when_idle();
    let s = settings(app);
    sync_tray_checks(app, &s);
    let _ = app.emit("settings", s.clone());
    s
}

fn apply_model(app: &AppHandle, model: Option<String>) -> Settings {
    let model = normalize(model);
    update_settings(app, |c| c.model = model)
}

fn apply_effort(app: &AppHandle, effort: Option<String>) -> Result<Settings, String> {
    let effort = normalize(effort).map(|e| e.to_lowercase());
    if let Some(e) = &effort {
        if !config::EFFORTS.contains(&e.as_str()) {
            return Err(format!("Unknown effort \"{e}\". Use one of: default, {}", config::EFFORTS.join(", ")));
        }
    }
    Ok(update_settings(app, |c| c.effort = effort))
}

#[tauri::command]
fn get_settings(app: AppHandle) -> Settings {
    settings(&app)
}

#[tauri::command]
fn set_model(app: AppHandle, model: Option<String>) -> Settings {
    apply_model(&app, model)
}

#[tauri::command]
fn set_effort(app: AppHandle, effort: Option<String>) -> Result<Settings, String> {
    apply_effort(&app, effort)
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
        for v in std::iter::once("default").chain(values.iter().copied()) {
            let id = format!("{kind}:{v}");
            let label = if v == "default" { "Default".to_string() } else { capitalize(v) };
            let item = CheckMenuItem::with_id(app, &id, label, true, false, None::<&str>)?;
            sub.append(&item)?;
            checks.push((id, item));
        }
        Ok(sub)
    };
    let model_menu = check_submenu("Model", "model", &config::MODELS)?;
    let effort_menu = check_submenu("Effort", "effort", &config::EFFORTS)?;
    *app.state::<TrayChecks>().0.lock().unwrap() = checks;
    sync_tray_checks(app, &settings(app));

    let menu = Menu::with_items(
        app,
        &[
            &show, &chat, &new, &sep()?, &model_menu, &effort_menu, &sep()?, &workspace, &config_dir, &config_file,
            &sep()?, &quit,
        ],
    )?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Clawd")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| {
            let id = ev.id.as_ref();
            if let Some(m) = id.strip_prefix("model:") {
                apply_model(app, Some(m.to_string()));
                return;
            }
            if let Some(e) = id.strip_prefix("effort:") {
                let _ = apply_effort(app, Some(e.to_string()));
                return;
            }
            let Some(win) = app.get_webview_window("main") else { return };
            match id {
                "show" => toggle_visible(&win),
                "chat" => {
                    let _ = win.show();
                    let _ = win.set_focus();
                    let _ = app.emit("tray", "toggle_chat");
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
        .manage(Bridge::default())
        .manage(HitRegions::default())
        .manage(TrayChecks::default())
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
            show_context_menu,
            get_settings,
            set_model,
            set_effort
        ])
        .setup(|app| {
            let handle = app.handle().clone();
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
