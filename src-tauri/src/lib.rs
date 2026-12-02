mod claude;
mod config;

use claude::Bridge;
use serde::Deserialize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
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

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show / hide Clawd", true, None::<&str>)?;
    let chat = MenuItem::with_id(app, "chat", "Open chat", true, None::<&str>)?;
    let new = MenuItem::with_id(app, "new", "New chat", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &chat, &new, &quit])?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Clawd")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| {
            let Some(win) = app.get_webview_window("main") else { return };
            match ev.id.as_ref() {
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
        .manage(Bridge::default())
        .manage(HitRegions::default())
        .invoke_handler(tauri::generate_handler![send_message, new_session, cancel, set_hit_regions, save_position])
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
