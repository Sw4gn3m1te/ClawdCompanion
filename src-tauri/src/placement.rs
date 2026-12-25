//! Clawd's window and the chat window placed next to him: visibility, keyboard focus, layout.
//!
//! Windows are shown with `SW_SHOWNOACTIVATE`, so Clawd or the chat popping up (a permission
//! card, an error, the chat shortcut) never takes the keyboard from the foreground app, e.g. a
//! fullscreen game. Only an explicit focus (second shortcut press, clicking Clawd, tray "Open
//! chat") activates the chat, and hiding it from there hands the keyboard back. Over a
//! fullscreen game even that doesn't: the chat captures the keystrokes instead (capture.rs).

use crate::{capture, config};
use serde::Serialize;
#[cfg(windows)]
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

pub const CLAWD: &str = "main";
pub const CHAT: &str = "chat";

/// Transparent margin around the bubble inside the chat window (room for its tail and
/// shadow), logical px. Must match `--pad` in style.css.
const PAD: f64 = 12.0;
/// Clawd's sprite grid, and the row his feet stand on (src/sprites).
const SPRITE: u32 = 32;
const FEET: u32 = 26;
/// This close to a screen edge (physical px), Clawd counts as sitting at it.
const AT_EDGE: i32 = 8;
/// Bubble size limits, logical px. The page enforces its own (content-based) minimum height.
const CHAT_MIN: (u32, u32) = (306, 120);
const CHAT_MAX: (u32, u32) = (900, 1000);
/// Until the page reports the bubble's natural size.
const CHAT_DEFAULT: (u32, u32) = (306, 150);

/// Where the bubble sits; mirrors `ChatLayout` in src/events.ts.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Layout {
    /// Relative to Clawd: "above", "below", "left" or "right".
    side: &'static str,
    /// Corner farthest from Clawd, where the resize grip goes: "tl", "tr", "bl" or "br".
    grip: &'static str,
    /// Tail position along the edge facing Clawd, logical px from the bubble's left/top.
    tail: f64,
}

#[derive(Default)]
pub struct ChatState(Mutex<Inner>);

#[derive(Default)]
struct Inner {
    /// Bubble size in logical px: the saved one, or what the auto-sized bubble asked for.
    size: Option<(u32, u32)>,
    /// The chat was open when Clawd was hidden; it comes back with him.
    reopen: bool,
    /// Clawd's and the pointer's position when a drag by the chat header started.
    drag_origin: Option<(PhysicalPosition<i32>, PhysicalPosition<f64>)>,
    home: Option<Home>,
    layout: Option<Layout>,
}

/// Where the user put Clawd. Every size is placed relative to it, so trying sizes and going back
/// ends where it began.
#[derive(Clone, Copy)]
struct Home {
    pos: (i32, i32),
    /// Side of his window there.
    side: u32,
    /// Where he is because of it; found anywhere else, he was moved since.
    placed: (i32, i32),
}

fn state(app: &AppHandle) -> MutexGuard<'_, Inner> {
    app.state::<ChatState>().inner().0.lock().unwrap()
}

fn clamp_size((w, h): (u32, u32)) -> (u32, u32) {
    (w.clamp(CHAT_MIN.0, CHAT_MAX.0), h.clamp(CHAT_MIN.1, CHAT_MAX.1))
}

fn windows(app: &AppHandle) -> Option<(WebviewWindow, WebviewWindow)> {
    Some((app.get_webview_window(CLAWD)?, app.get_webview_window(CHAT)?))
}

#[cfg(windows)]
mod win32 {
    #[link(name = "user32")]
    extern "system" {
        pub fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
        pub fn IsWindowVisible(hwnd: isize) -> i32;
        pub fn GetForegroundWindow() -> isize;
        pub fn SetForegroundWindow(hwnd: isize) -> i32;
        pub fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        pub fn GetWindow(hwnd: isize, cmd: u32) -> isize;
        pub fn GetWindowRect(hwnd: isize, r: *mut Rect) -> i32;
        pub fn SetWinEventHook(min: u32, max: u32, module: isize, proc_: WinEventProc, pid: u32, tid: u32, flags: u32) -> isize;
        pub fn GetMessageW(msg: *mut WinMsg, hwnd: isize, min: u32, max: u32) -> i32;
        pub fn SetTimer(hwnd: isize, id: usize, ms: u32, proc_: isize) -> usize;
        pub fn KillTimer(hwnd: isize, id: usize) -> i32;
        pub fn GetAsyncKeyState(vk: i32) -> i16;
        pub fn GetSystemMetrics(index: i32) -> i32;
    }
    #[repr(C)]
    #[derive(Default)]
    pub struct Rect {
        pub left: i32,
        pub top: i32,
        pub right: i32,
        pub bottom: i32,
    }
    pub type WinEventProc = unsafe extern "system" fn(isize, u32, isize, i32, i32, u32, u32);
    #[repr(C)]
    #[derive(Default)]
    pub struct WinMsg {
        pub hwnd: isize,
        pub message: u32,
        pub wparam: usize,
        pub lparam: isize,
        pub time: u32,
        pub x: i32,
        pub y: i32,
        pub private: u32,
    }
    pub const EVENT_SYSTEM_FOREGROUND: u32 = 0x0003;
    pub const WINEVENT_SKIPOWNPROCESS: u32 = 0x0002;
    pub const WM_TIMER: u32 = 0x0113;
    pub const SW_HIDE: i32 = 0;
    pub const VK_LBUTTON: i32 = 0x01;
    pub const VK_RBUTTON: i32 = 0x02;
    pub const SM_SWAPBUTTON: i32 = 23;
    pub const SW_SHOWNOACTIVATE: i32 = 4;
    pub const HWND_TOPMOST: isize = -1;
    pub const SWP_NOSIZE: u32 = 0x0001;
    pub const SWP_NOMOVE: u32 = 0x0002;
    pub const SWP_NOACTIVATE: u32 = 0x0010;
    pub const GW_HWNDNEXT: u32 = 2;

    pub fn hwnd(win: &tauri::WebviewWindow) -> isize {
        win.hwnd().map(|h| h.0 as isize).unwrap_or(0)
    }
}

/// Shows `win` on top without taking the keyboard from whatever has it.
#[cfg(windows)]
fn show_inactive(win: &WebviewWindow) {
    unsafe { win32::ShowWindow(win32::hwnd(win), win32::SW_SHOWNOACTIVATE) };
    raise(win);
}
#[cfg(not(windows))]
fn show_inactive(win: &WebviewWindow) {
    let _ = win.show();
}

/// Puts `win` on top of the other always-on-top windows, without activating it. Fullscreen
/// games (Minecraft/GLFW) make themselves topmost too, and re-raise themselves whenever they get
/// the focus; showing a window doesn't raise it, so without this Clawd stays behind the game.
#[cfg(windows)]
fn raise(win: &WebviewWindow) {
    raise_hwnd(win32::hwnd(win));
}
#[cfg(windows)]
fn raise_hwnd(h: isize) {
    use win32::*;
    unsafe { SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) };
}

/// `fg` is above `h` in the z-order and overlaps it.
#[cfg(windows)]
fn covers(fg: isize, h: isize) -> bool {
    use win32::*;
    let (mut a, mut b) = (Rect::default(), Rect::default());
    let overlap = unsafe { GetWindowRect(fg, &mut a) != 0 && GetWindowRect(h, &mut b) != 0 }
        && a.left < b.right
        && b.left < a.right
        && a.top < b.bottom
        && b.top < a.bottom;
    overlap && !is_above(h, fg)
}

/// `fg` is somewhere below `h` in the z-order (which runs top to bottom).
#[cfg(windows)]
fn is_above(h: isize, fg: isize) -> bool {
    use win32::*;
    let mut next = unsafe { GetWindow(h, GW_HWNDNEXT) };
    while next != 0 {
        if next == fg {
            return true;
        }
        next = unsafe { GetWindow(next, GW_HWNDNEXT) };
    }
    false
}

/// Keeps Clawd and his chat (while shown) above a fullscreen app that comes to the foreground,
/// without activating them: a fullscreen game raises itself above them whenever it gets the
/// focus. Other windows (an always-on-top tool, a menu) are left alone.
/// Windows has no event for z-order changes of top-level windows (EVENT_OBJECT_REORDER doesn't
/// fire for them), so each foreground change starts a short check: every TICK_MS for
/// CHECKS ticks, re-raise if the foreground window covers them, at most MAX_RAISES times so an
/// app that insists on being on top doesn't end up in a tug of war with Clawd.
#[cfg(windows)]
pub fn keep_on_top(app: &AppHandle) {
    let Some((clawd, chat)) = windows(app) else { return };
    let ours = [win32::hwnd(&clawd), win32::hwnd(&chat)];
    std::thread::spawn(move || on_top_thread(ours));
}
#[cfg(not(windows))]
pub fn keep_on_top(_: &AppHandle) {}

#[cfg(windows)]
mod on_top {
    use std::cell::Cell;
    pub const TICK_MS: u32 = 100;
    pub const CHECKS: u32 = 20;
    pub const MAX_RAISES: u32 = 3;
    thread_local! {
        pub static OURS: Cell<[isize; 2]> = const { Cell::new([0; 2]) };
        pub static TIMER: Cell<usize> = const { Cell::new(0) };
        pub static CHECKS_LEFT: Cell<u32> = const { Cell::new(0) };
        pub static RAISES_LEFT: Cell<u32> = const { Cell::new(0) };
    }
}

#[cfg(windows)]
fn on_top_thread(ours: [isize; 2]) {
    use win32::*;
    on_top::OURS.with(|o| o.set(ours));
    let fg = unsafe { GetForegroundWindow() };
    if !ours.contains(&fg) {
        remember_foreground(fg);
    }
    unsafe {
        // out-of-context: the callback runs in this thread's GetMessage below
        if SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, 0, on_foreground, 0, 0, WINEVENT_SKIPOWNPROCESS) == 0 {
            return;
        }
        let mut msg = WinMsg::default();
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {
            if msg.message == WM_TIMER && msg.hwnd == 0 {
                on_top_tick();
            }
        }
    }
}

/// The other app's window that had the keyboard last; gets it back when the chat hides.
#[cfg(windows)]
static LAST_FOREGROUND: AtomicIsize = AtomicIsize::new(0);

#[cfg(windows)]
fn remember_foreground(hwnd: isize) {
    // ways to get to Clawd (taskbar, tray overflow, Alt+Tab), not where the user was
    const SHELL: [&str; 7] = [
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "NotifyIconOverflowWindow",
        "TopLevelWindowForOverflowXamlIsland",
        "XamlExplorerHostIslandWindow",
        "MultitaskingViewFrame",
        "ForegroundStaging",
    ];
    if hwnd != 0 && !SHELL.contains(&capture::class_name(hwnd).as_str()) {
        LAST_FOREGROUND.store(hwnd, Ordering::Relaxed);
    }
}

#[cfg(windows)]
unsafe extern "system" fn on_foreground(_: isize, _: u32, hwnd: isize, _: i32, _: i32, _: u32, _: u32) {
    use on_top::*;
    remember_foreground(hwnd);
    CHECKS_LEFT.with(|c| c.set(CHECKS));
    RAISES_LEFT.with(|r| r.set(MAX_RAISES));
    if TIMER.with(|t| t.get()) == 0 {
        let id = win32::SetTimer(0, 0, TICK_MS, 0);
        TIMER.with(|t| t.set(id));
    }
}

#[cfg(windows)]
fn on_top_tick() {
    use on_top::*;
    let ours = OURS.with(|o| o.get());
    let fg = unsafe { win32::GetForegroundWindow() };
    let covered = fg != 0
        && !ours.contains(&fg)
        && ours.iter().any(|&h| unsafe { win32::IsWindowVisible(h) } != 0 && covers(fg, h))
        && capture::is_fullscreen(fg);
    if covered && RAISES_LEFT.with(|r| r.get()) > 0 {
        RAISES_LEFT.with(|r| r.set(r.get() - 1));
        for h in ours.into_iter().filter(|&h| unsafe { win32::IsWindowVisible(h) } != 0) {
            raise_hwnd(h);
        }
    }
    let left = CHECKS_LEFT.with(|c| c.get()).saturating_sub(1);
    CHECKS_LEFT.with(|c| c.set(left));
    if left == 0 || RAISES_LEFT.with(|r| r.get()) == 0 {
        let id = TIMER.with(|t| t.replace(0));
        unsafe { win32::KillTimer(0, id) };
    }
}
#[cfg(not(windows))]
fn raise(_: &WebviewWindow) {}

/// Shown and not covered by the foreground window (a fullscreen game raised above it; a small
/// always-on-top window elsewhere on the screen doesn't count).
#[cfg(windows)]
fn is_seen(win: &WebviewWindow, ours: &[&WebviewWindow]) -> bool {
    use win32::*;
    if !is_shown(win) {
        return false;
    }
    let fg = unsafe { GetForegroundWindow() };
    fg == 0 || ours.iter().any(|w| hwnd(w) == fg) || !covers(fg, hwnd(win))
}
#[cfg(not(windows))]
fn is_seen(win: &WebviewWindow, _: &[&WebviewWindow]) -> bool {
    is_shown(win)
}

/// Tauri's hide too, so its own idea of the window's visibility stays right for a later show().
fn hide(win: &WebviewWindow) {
    let _ = win.hide();
    #[cfg(windows)]
    {
        unsafe { win32::ShowWindow(win32::hwnd(win), win32::SW_HIDE) };
    }
}

#[cfg(windows)]
fn is_shown(win: &WebviewWindow) -> bool {
    unsafe { win32::IsWindowVisible(win32::hwnd(win)) != 0 }
}
#[cfg(not(windows))]
fn is_shown(win: &WebviewWindow) -> bool {
    win.is_visible().unwrap_or(false)
}

/// The window is the foreground one, i.e. it gets the keyboard.
#[cfg(windows)]
fn has_keyboard(win: &WebviewWindow) -> bool {
    unsafe { win32::GetForegroundWindow() == win32::hwnd(win) }
}
#[cfg(not(windows))]
fn has_keyboard(win: &WebviewWindow) -> bool {
    win.is_focused().unwrap_or(false)
}

/// Hides Clawd if you can see him; shows him (on top of a fullscreen game too) if not.
pub fn toggle_clawd(app: &AppHandle) {
    let Some((clawd, chat)) = windows(app) else { return };
    if is_seen(&clawd, &[&clawd, &chat]) {
        hide_clawd(app);
    } else {
        show_clawd(app);
    }
}

/// His page pauses the animation while hidden (it can't tell by itself), so it hears first.
fn show_clawd_window(app: &AppHandle, clawd: &WebviewWindow) {
    let _ = app.emit_to(CLAWD, "clawd_visible", true);
    show_inactive(clawd);
}

/// Hides Clawd and his chat; the chat comes back with him if it was open.
pub fn hide_clawd(app: &AppHandle) {
    let Some((clawd, chat)) = windows(app) else { return };
    let open = is_shown(&chat);
    state(app).reopen = open;
    hide_chat(app);
    hide(&clawd);
    let _ = app.emit_to(CLAWD, "clawd_visible", false);
}

/// Shows Clawd on top (and his chat, if it was open when he was hidden or is still open).
pub fn show_clawd(app: &AppHandle) {
    let Some((clawd, chat)) = windows(app) else { return };
    // the display he was on may be gone
    clamp_clawd(&clawd);
    show_clawd_window(app, &clawd);
    let reopen = std::mem::take(&mut state(app).reopen);
    if is_shown(&chat) {
        raise(&chat);
    } else if reopen {
        open_chat(app, false);
    }
}

/// Shows the chat next to Clawd (and Clawd, if he's hidden). `focus` also gives it the keyboard.
pub fn open_chat(app: &AppHandle, focus: bool) {
    let Some((clawd, chat)) = windows(app) else { return };
    // also when already shown: a fullscreen game may have been raised above them since
    show_clawd_window(app, &clawd);
    state(app).reopen = false;
    let was_open = is_shown(&chat);
    layout(app);
    show_inactive(&chat);
    if focus {
        focus_chat(app);
    }
    if !was_open {
        let _ = app.emit_to(CHAT, "chat_opened", focus);
    }
}

/// Gives the (visible) chat the keyboard. Over a fullscreen game the
/// chat captures the keystrokes instead (capture.rs): taking the focus would minimize the game.
fn focus_chat(app: &AppHandle) {
    let Some((clawd, chat)) = windows(app) else { return };
    #[cfg(windows)]
    {
        if let Some(target) = capture::target(app, &[win32::hwnd(&chat), win32::hwnd(&clawd)]) {
            raise(&clawd);
            raise(&chat);
            capture::start(app, target);
            return;
        }
    }
    #[cfg(not(windows))]
    let _ = clawd;
    // through Tauri, which also syncs its visibility flag and gets past Windows' foreground lock
    let _ = chat.show();
    let _ = chat.set_focus();
    let _ = app.emit_to(CHAT, "chat_focus", ());
}

/// Hides the chat; if it had the keyboard, the app the chat took it from gets it back.
pub fn hide_chat(app: &AppHandle) {
    let Some((clawd, chat)) = windows(app) else { return };
    capture::stop();
    // Clawd has it when a click on him closes the chat
    let had_keyboard = has_keyboard(&chat) || has_keyboard(&clawd);
    // read before hiding, which makes Windows activate some other window
    #[cfg(windows)]
    let prev = LAST_FOREGROUND.load(Ordering::Relaxed);
    hide(&chat);
    #[cfg(windows)]
    {
        if had_keyboard && prev != 0 && unsafe { win32::IsWindowVisible(prev) } != 0 {
            unsafe { win32::SetForegroundWindow(prev) };
        }
    }
    #[cfg(not(windows))]
    let _ = had_keyboard;
}

/// The chat shortcut: shows the chat without focus, focuses it if shown, hides it if focused.
pub fn chat_shortcut(app: &AppHandle) {
    let Some((clawd, chat)) = windows(app) else { return };
    let ours = [&clawd, &chat];
    if !is_seen(&clawd, &ours) || !is_seen(&chat, &ours) {
        open_chat(app, false);
    } else if has_keyboard(&chat) || capture::is_active() {
        hide_chat(app);
    } else {
        focus_chat(app);
    }
}

/// Monitor work area (left, top, right, bottom) for a window, physical px.
fn work_area(win: &WebviewWindow) -> Option<(i32, i32, i32, i32)> {
    let m = win.current_monitor().ok()??;
    let a = m.work_area();
    let (x, y) = (a.position.x, a.position.y);
    Some((x, y, x + a.size.width as i32, y + a.size.height as i32))
}

/// Places the chat window next to Clawd, on the first side where it fits on his screen.
pub fn layout(app: &AppHandle) {
    let Some((clawd, chat)) = windows(app) else { return };
    let (Ok(pos), Ok(size), Ok(scale)) = (clawd.outer_position(), clawd.outer_size(), clawd.scale_factor()) else {
        return;
    };
    let (bw, bh) = state(app).size.unwrap_or(CHAT_DEFAULT);
    let (cx, cy) = (pos.x, pos.y);
    let (cr, cb) = (cx + size.width as i32, cy + size.height as i32);
    let (ax, ay, ar, ab) = work_area(&clawd).unwrap_or((i32::MIN / 4, i32::MIN / 4, i32::MAX / 4, i32::MAX / 4));
    // a size saved on a larger display is cut to this one, but stays saved
    let side = |len: u32, max: i32| (((len as f64 + 2.0 * PAD) * scale).round() as i32).min(max);
    let (w, h) = (side(bw, ar - ax), side(bh, ab - ay));
    let fit_x = |x: i32| x.min(ar - w).max(ax);
    let fit_y = |y: i32| y.min(ab - h).max(ay);
    // right-aligned with Clawd like a speech bubble, unless that runs off the left edge
    let hx = fit_x(if cr - w >= ax { cr - w } else { cx });
    let vy = fit_y(cb - h);
    let options = [
        ("above", hx, cy - h, cy - h >= ay),
        ("below", hx, cb, cb + h <= ab),
        ("left", cx - w, vy, cx - w >= ax),
        ("right", cr, vy, cr + w <= ar),
    ];
    let (side, x, y) = match options.iter().find(|o| o.3) {
        Some(&(side, x, y, _)) => (side, x, y),
        // fits nowhere (huge bubble, small screen): overlap Clawd rather than leave the screen
        None if cy - ay >= ab - cb => ("above", hx, fit_y(cy - h)),
        None => ("below", hx, fit_y(cb)),
    };

    let (mx, my) = ((cx + cr) / 2, (cy + cb) / 2);
    let (left_of, above_of) = (x + w / 2 < mx, y + h / 2 < my);
    let grip = match (side, left_of, above_of) {
        ("above", true, _) => "tl",
        ("above", false, _) => "tr",
        ("below", true, _) => "bl",
        ("below", false, _) => "br",
        ("left", _, true) => "tl",
        ("left", _, false) => "bl",
        (_, _, true) => "tr",
        _ => "br",
    };
    let pad = PAD * scale;
    let (along, len) = match side {
        "above" | "below" => ((mx - x) as f64 - pad, w),
        _ => ((my - y) as f64 - pad, h),
    };
    let tail = (along / scale).min(len as f64 / scale - 2.0 * PAD - 16.0).max(16.0).round();

    let new_size = PhysicalSize::new(w as u32, h as u32);
    if chat.outer_size().map_or(true, |s| s != new_size) {
        let _ = chat.set_size(new_size);
    }
    let new_pos = PhysicalPosition::new(x, y);
    if chat.outer_position().map_or(true, |p| p != new_pos) {
        let _ = chat.set_position(new_pos);
    }
    let layout = Layout { side, grip, tail };
    let changed = {
        let mut st = state(app);
        let changed = st.layout.as_ref() != Some(&layout);
        st.layout = Some(layout.clone());
        changed
    };
    if changed {
        let _ = app.emit_to(CHAT, "chat_layout", layout);
    }
}

/// Side of Clawd's window in physical px: a whole number of screen px per sprite px at every
/// display scale, so he stays crisp.
fn clawd_px(per_sprite_px: u32, scale: f64) -> u32 {
    SPRITE * ((per_sprite_px as f64 * scale).round() as u32).max(1)
}

/// Gives Clawd's window its size for the display he's on, feet in place: getting to one with
/// another scale, Windows resizes the window by the exact factor.
pub fn fit_clawd(app: &AppHandle) {
    let Some((clawd, _)) = windows(app) else { return };
    let (Ok(pos), Ok(size), Ok(scale)) = (clawd.outer_position(), clawd.outer_size(), clawd.scale_factor()) else {
        return;
    };
    let px = clawd_px(config::clawd_size(&config::load(app).clawd_size).1, scale);
    if (size.width, size.height) == (px, px) {
        return;
    }
    let (x, y) = keep_feet((pos.x, pos.y), (size.width, size.height), px);
    let _ = clawd.set_size(PhysicalSize::new(px, px));
    let _ = clawd.set_position(PhysicalPosition::new(x, y));
}

/// Applies a new `clawd_size`: he grows and shrinks around his home.
pub fn resize_clawd(app: &AppHandle) {
    let Some((clawd, _)) = windows(app) else { return };
    let (Ok(pos), Ok(size), Ok(scale)) = (clawd.outer_position(), clawd.outer_size(), clawd.scale_factor()) else {
        return;
    };
    let now = (pos.x, pos.y);
    let home = state(app).home.filter(|h| h.placed == now).unwrap_or(Home { pos: now, side: size.width, placed: now });
    let px = clawd_px(config::clawd_size(&config::load(app).clawd_size).1, scale);
    let (x, y) = place_size(home.pos, home.side, px, work_area(&clawd));
    state(app).home = Some(Home { placed: (x, y), ..home });
    let _ = clawd.set_size(PhysicalSize::new(px, px));
    let _ = clawd.set_position(PhysicalPosition::new(x, y));
    config::update(app, |c| c.clawd_position = Some((x, y)));
    layout(app);
}

/// Top-left of a window of side `px` for a Clawd whose home is `pos` with side `side`: at the
/// screen edges he sits at, else with his feet in the same place.
fn place_size(pos: (i32, i32), side: u32, px: u32, area: Option<(i32, i32, i32, i32)>) -> (i32, i32) {
    if px == side {
        return pos;
    }
    let feet = keep_feet(pos, (side, side), px);
    let Some((ax, ay, ar, ab)) = area else { return feet };
    let (side, px) = (side as i32, px as i32);
    let axis = |at: i32, free: i32, start: i32, end: i32| {
        if at + side >= end - AT_EDGE {
            end - px
        } else if at <= start + AT_EDGE {
            start
        } else {
            free.min(end - px).max(start)
        }
    };
    (axis(pos.0, feet.0, ax, ar), axis(pos.1, feet.1, ay, ab))
}

/// Top-left of a window of side `px` whose feet are where those of the old one are.
fn keep_feet((x, y): (i32, i32), (w, h): (u32, u32), px: u32) -> (i32, i32) {
    let feet = |side: u32| (side * FEET / SPRITE) as i32;
    (x + (w as i32 - px as i32) / 2, y + feet(h) - feet(px))
}

/// Moves Clawd fully onto the screen he's mostly on. Returns where he ends up.
fn clamp_clawd(clawd: &WebviewWindow) -> Option<PhysicalPosition<i32>> {
    let (pos, size) = (clawd.outer_position().ok()?, clawd.outer_size().ok()?);
    let Some((ax, ay, ar, ab)) = work_area(clawd) else { return Some(pos) };
    let p = PhysicalPosition::new(
        pos.x.min(ar - size.width as i32).max(ax),
        pos.y.min(ab - size.height as i32).max(ay),
    );
    if p != pos {
        let _ = clawd.set_position(p);
    }
    Some(p)
}

/// After Clawd was moved: snap him onto the screen, save where he is, bring the chat along.
pub fn settle_clawd(app: &AppHandle) {
    let Some((clawd, _)) = windows(app) else { return };
    if let Some(p) = clamp_clawd(&clawd) {
        config::update_quietly(app, |c| c.clawd_position = Some((p.x, p.y)));
    }
    layout(app);
}

/// Startup: Clawd where he was last time (if that's still on a screen), else bottom-right.
pub fn place(app: &AppHandle) {
    let cfg = config::load(app);
    state(app).size = cfg.chat_size.map(clamp_size);
    let Some((clawd, _)) = windows(app) else { return };
    fit_clawd(app);
    let saved = cfg.clawd_position.filter(|&(x, y)| {
        clawd.available_monitors().unwrap_or_default().iter().any(|m| {
            let (p, s) = (m.position(), m.size());
            x >= p.x && y >= p.y && x < p.x + s.width as i32 && y < p.y + s.height as i32
        })
    });
    if let Some((x, y)) = saved {
        let _ = clawd.set_position(PhysicalPosition::new(x, y));
    } else if let (Ok(Some(m)), Ok(size)) = (clawd.primary_monitor(), clawd.outer_size()) {
        let a = m.work_area();
        let x = a.position.x + a.size.width as i32 - size.width as i32;
        let y = a.position.y + a.size.height as i32 - size.height as i32;
        let _ = clawd.set_position(PhysicalPosition::new(x, y));
    }
    clamp_clawd(&clawd);
    layout(app);
}

/// Click on Clawd: opens and focuses the chat, or closes it.
#[tauri::command]
pub fn toggle_chat(app: AppHandle) {
    let Some((_, chat)) = windows(&app) else { return };
    if is_shown(&chat) {
        hide_chat(&app);
    } else {
        open_chat(&app, true);
    }
}

#[tauri::command]
pub fn show_chat(app: AppHandle, focus: bool) {
    open_chat(&app, focus);
}

#[tauri::command]
pub fn close_chat(app: AppHandle) {
    hide_chat(&app);
}

/// New bubble size (logical px) from the corner grip or the auto-sizing page; `save` remembers it.
#[tauri::command]
pub fn resize_chat(app: AppHandle, w: u32, h: u32, save: bool) {
    let size = clamp_size((w, h));
    state(&app).size = Some(size);
    layout(&app);
    if save {
        config::update(&app, |c| c.chat_size = Some(size));
    }
}

#[tauri::command]
pub fn chat_layout(app: AppHandle) -> Option<Layout> {
    state(&app).layout.clone()
}

/// The primary mouse button is down: a drag goes on even while the pointer rests. The page can't
/// tell, as Windows' own drag loop keeps the mouse events to itself.
#[tauri::command]
pub fn pointer_held() -> bool {
    #[cfg(windows)]
    {
        use win32::*;
        // the state is that of the physical buttons, before Windows swaps them
        let button = if unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0 { VK_RBUTTON } else { VK_LBUTTON };
        unsafe { GetAsyncKeyState(button) < 0 }
    }
    #[cfg(not(windows))]
    false
}

/// Clawd's own drag (or any move) has ended.
#[tauri::command]
pub fn clawd_settled(app: AppHandle) {
    settle_clawd(&app);
}

/// Dragging Clawd by the chat header: `phase` is "start", "move" or "end". The pointer is asked
/// for here, in physical px: the page's coordinates change with the scale of the display it's on.
#[tauri::command]
pub fn chat_drag(app: AppHandle, phase: String) {
    let Some((clawd, _)) = windows(&app) else { return };
    match phase.as_str() {
        "start" => {
            let origin = clawd.outer_position().ok().zip(app.cursor_position().ok());
            state(&app).drag_origin = origin;
        }
        "move" => {
            let origin = state(&app).drag_origin;
            if let (Some((o, from)), Ok(to)) = (origin, app.cursor_position()) {
                let p = PhysicalPosition::new(o.x + (to.x - from.x).round() as i32, o.y + (to.y - from.y).round() as i32);
                let _ = clawd.set_position(p);
            }
        }
        _ => {
            state(&app).drag_origin = None;
            settle_clawd(&app);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_clawd_in_whole_sprite_pixels() {
        assert_eq!([2, 3, 4, 5, 6].map(|k| clawd_px(k, 1.0)), [64, 96, 128, 160, 192]);
        for scale in [1.0, 1.25, 1.5, 1.75, 2.0] {
            let px = [2, 3, 4, 5, 6].map(|k| clawd_px(k, scale));
            assert!(px.iter().all(|p| p % SPRITE == 0) && px.windows(2).all(|w| w[0] < w[1]), "{scale}: {px:?}");
        }
    }

    #[test]
    fn sizes_return_to_where_they_began() {
        let area = Some((0, 0, 3840, 2304));
        let sizes = [128, 192, 256, 320, 384];
        // bottom right corner at 200% scale, as seen in the app
        let home = (3584, 2048);
        for px in sizes {
            assert_eq!(place_size(home, 256, px, area), (3840 - px as i32, 2304 - px as i32));
        }
        // near the edge but not at it: pushed in when large, back in place when normal
        let home = (3560, 1000);
        assert_eq!(place_size(home, 256, 384, area).0, 3840 - 384);
        assert_eq!(place_size(home, 256, 256, area), home);
        // left and top edge
        assert_eq!(place_size((0, 0), 256, 128, area), (0, 0));
        // in the open: around the feet
        assert_eq!(place_size((700, 500), 256, 128, area), (764, 604));
        // a second display left of the main one
        assert_eq!(place_size((-256, 100), 256, 128, Some((-1920, 0, 0, 1040))).0, -128);
    }

    #[test]
    fn resizes_around_the_feet() {
        let (x, y) = keep_feet((1000, 500), (128, 128), 192);
        assert_eq!((x, y + (192 * FEET / SPRITE) as i32), (968, 500 + (128 * FEET / SPRITE) as i32));
        assert_eq!(keep_feet((x, y), (192, 192), 128), (1000, 500));
    }
}
