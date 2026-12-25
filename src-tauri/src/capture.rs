//! Typing into the chat without taking the keyboard from a fullscreen game.
//!
//! Fullscreen games (Minecraft among them) minimize when they lose focus, so focusing the chat
//! over one would throw the user out of the game. Instead, while "capturing", a low-level
//! keyboard hook (`WH_KEYBOARD_LL`) swallows keystrokes before any app sees them, turns them
//! into text and editing keys, and sends those to the chat page, which edits its input itself.
//! The game keeps the focus and never sees the keys.
//!
//! Enter sends and ends capture, Esc ends it, the chat and toggle shortcuts keep working, and
//! the game losing the foreground (Alt+Tab is blocked, but Win key, a click elsewhere, ...) ends
//! it too. Keys already held when capture starts (W while walking) still reach the game until
//! released, so nothing gets stuck. Win-key combos, F-keys, media keys and Print Screen are
//! never captured.

use serde::Serialize;

/// What the chat page gets while capturing: mirrors `CaptureKey` in src/events.ts.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CaptureKey {
    /// Text to insert at the caret, replacing the selection.
    Insert { text: String },
    /// An editing key: enter, backspace, delete, left, right, up, down, home, end, select_all;
    /// or with Ctrl a font size key: "+", "-", "0".
    Key { key: &'static str, shift: bool, ctrl: bool },
}

/// Payload of the "capture" event: mirrors `CaptureState` in src/events.ts.
#[derive(Serialize, Clone, Debug)]
struct CaptureState {
    active: bool,
    error: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
struct Mods {
    ctrl: bool,
    shift: bool,
    alt: bool,
    win: bool,
}

/// Global shortcuts the hook must handle itself: it swallows their keys before Windows'
/// hotkey handling sees them.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Action {
    Chat,
    Toggle,
}

/// `config` shortcut syntax ("ctrl+shift+t", "Alt+KeyC", "super+f9") -> modifiers + virtual key.
/// Keys other than letters, digits, F-keys and a few named ones aren't recognized (None): such a
/// shortcut then doesn't work while capturing, but Esc still ends capture.
fn parse_shortcut(s: &str) -> Option<(Mods, u32)> {
    let mut m = Mods::default();
    let mut key = None;
    for part in s.split('+').map(|p| p.trim().to_ascii_lowercase()) {
        match part.as_str() {
            "ctrl" | "control" | "cmdorctrl" | "cmdorcontrol" | "commandorctrl" | "commandorcontrol" => m.ctrl = true,
            "shift" => m.shift = true,
            "alt" | "option" => m.alt = true,
            "super" | "win" | "meta" | "cmd" | "command" => m.win = true,
            k => key = Some(key_vk(k)?),
        }
    }
    Some((m, key?))
}

fn key_vk(k: &str) -> Option<u32> {
    let k = k.strip_prefix("key").filter(|r| r.len() == 1).unwrap_or(k);
    let k = k.strip_prefix("digit").filter(|r| r.len() == 1).unwrap_or(k);
    if let [c @ (b'a'..=b'z' | b'0'..=b'9')] = k.as_bytes() {
        return Some(c.to_ascii_uppercase() as u32);
    }
    if let Some(n) = k.strip_prefix('f').and_then(|n| n.parse::<u32>().ok()).filter(|n| (1..=24).contains(n)) {
        return Some(0x6F + n);
    }
    Some(match k {
        "space" => 0x20,
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "backspace" => 0x08,
        "delete" => 0x2E,
        "insert" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" => 0x21,
        "pagedown" => 0x22,
        _ => return None,
    })
}

/// Font size keys, by virtual key: VK_OEM_PLUS/MINUS are the +/- keys on every layout (their
/// scan codes differ between German and US), plus the numpad.
fn zoom_key(vk: u32) -> Option<&'static str> {
    Some(match vk {
        0xBB | 0x6B => "+",
        0xBD | 0x6D => "-",
        0x30 | 0x60 => "0",
        _ => return None,
    })
}

#[cfg(windows)]
pub use imp::{class_name, is_active, is_fullscreen, start, stop, target};

#[cfg(not(windows))]
pub fn is_active() -> bool {
    false
}
#[cfg(not(windows))]
pub fn stop() {}

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::{config, placement};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::{Mutex, MutexGuard};
    use tauri::{AppHandle, Emitter, Manager};

    #[allow(non_snake_case)]
    mod win32 {
        #[repr(C)]
        pub struct KbdLlHookStruct {
            pub vk: u32,
            pub scan: u32,
            pub flags: u32,
            pub time: u32,
            pub extra: usize,
        }
        #[repr(C)]
        #[derive(Default, Clone, Copy)]
        pub struct Rect {
            pub left: i32,
            pub top: i32,
            pub right: i32,
            pub bottom: i32,
        }
        #[repr(C)]
        #[derive(Default)]
        pub struct MonitorInfo {
            pub size: u32,
            pub monitor: Rect,
            pub work: Rect,
            pub flags: u32,
        }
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
        pub type HookProc = unsafe extern "system" fn(i32, usize, isize) -> isize;

        #[link(name = "user32")]
        extern "system" {
            pub fn SetWindowsHookExW(id: i32, proc_: HookProc, hmod: isize, thread: u32) -> isize;
            pub fn UnhookWindowsHookEx(hook: isize) -> i32;
            pub fn CallNextHookEx(hook: isize, code: i32, w: usize, l: isize) -> isize;
            pub fn GetMessageW(msg: *mut WinMsg, hwnd: isize, min: u32, max: u32) -> i32;
            pub fn PeekMessageW(msg: *mut WinMsg, hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
            pub fn PostThreadMessageW(thread: u32, msg: u32, w: usize, l: isize) -> i32;
            pub fn GetForegroundWindow() -> isize;
            pub fn GetWindowThreadProcessId(hwnd: isize, pid: *mut u32) -> u32;
            pub fn GetKeyboardLayout(thread: u32) -> isize;
            pub fn ToUnicodeEx(vk: u32, scan: u32, state: *const u8, buf: *mut u16, len: i32, flags: u32, hkl: isize) -> i32;
            pub fn GetAsyncKeyState(vk: i32) -> i16;
            pub fn GetKeyState(vk: i32) -> i16;
            pub fn GetWindowRect(hwnd: isize, r: *mut Rect) -> i32;
            pub fn MonitorFromWindow(hwnd: isize, flags: u32) -> isize;
            pub fn GetMonitorInfoW(monitor: isize, info: *mut MonitorInfo) -> i32;
            pub fn GetClassNameW(hwnd: isize, buf: *mut u16, len: i32) -> i32;
            pub fn GetWindowLongW(hwnd: isize, index: i32) -> i32;
            pub fn SetWindowLongW(hwnd: isize, index: i32, value: i32) -> i32;
            pub fn OpenClipboard(owner: isize) -> i32;
            pub fn CloseClipboard() -> i32;
            pub fn GetClipboardData(format: u32) -> isize;
        }
        #[link(name = "kernel32")]
        extern "system" {
            pub fn GetCurrentThreadId() -> u32;
            pub fn GetModuleHandleW(name: *const u16) -> isize;
            pub fn GlobalLock(mem: isize) -> *const u16;
            pub fn GlobalUnlock(mem: isize) -> i32;
        }
        #[link(name = "shell32")]
        extern "system" {
            pub fn SHQueryUserNotificationState(state: *mut i32) -> i32;
        }

        pub const WH_KEYBOARD_LL: i32 = 13;
        pub const WM_QUIT: u32 = 0x0012;
        pub const WM_KEYDOWN: u32 = 0x0100;
        pub const WM_SYSKEYDOWN: u32 = 0x0104;
        pub const PM_NOREMOVE: u32 = 0;
        pub const MONITOR_DEFAULTTONEAREST: u32 = 2;
        pub const GWL_STYLE: i32 = -16;
        pub const GWL_EXSTYLE: i32 = -20;
        pub const WS_EX_NOACTIVATE: u32 = 0x0800_0000;
        pub const WS_CAPTION: u32 = 0x00C0_0000;
        pub const CF_UNICODETEXT: u32 = 13;
        pub const QUNS_RUNNING_D3D_FULL_SCREEN: i32 = 3;
    }
    use win32::*;

    const VK_BACK: u32 = 0x08;
    const VK_TAB: u32 = 0x09;
    const VK_RETURN: u32 = 0x0D;
    const VK_SHIFT: usize = 0x10;
    const VK_CONTROL: usize = 0x11;
    const VK_MENU: usize = 0x12;
    const VK_CAPITAL: u32 = 0x14;
    const VK_ESCAPE: u32 = 0x1B;
    const VK_END: u32 = 0x23;
    const VK_HOME: u32 = 0x24;
    const VK_LEFT: u32 = 0x25;
    const VK_UP: u32 = 0x26;
    const VK_RIGHT: u32 = 0x27;
    const VK_DOWN: u32 = 0x28;
    const VK_DELETE: u32 = 0x2E;
    const VK_LWIN: usize = 0x5B;
    const VK_RWIN: usize = 0x5C;
    const VK_LSHIFT: usize = 0xA0;
    const VK_RSHIFT: usize = 0xA1;
    const VK_LCONTROL: usize = 0xA2;
    const VK_RCONTROL: usize = 0xA3;
    const VK_LMENU: usize = 0xA4;
    const VK_RMENU: usize = 0xA5;

    /// Hook thread -> worker thread (which may block: clipboard, window calls).
    enum Msg {
        Key(CaptureKey),
        Paste,
        Shortcut(Action),
        Failed(String),
    }

    struct Hook {
        active: bool,
        /// Counts captures, so a finished one's worker can't undo the next one's setup.
        generation: u64,
        /// The thread running the hook and its message loop (0 until it has started).
        thread: u32,
        /// The window that had the keyboard when capture started (the game).
        target: isize,
        tx: Option<Sender<Msg>>,
        /// Physical key state as the hook has seen it (left/right-specific VKs for modifiers).
        down: [bool; 256],
        /// Held when capture started: their repeats and key-up go to the game.
        held: [bool; 256],
        /// Key-downs the hook swallowed: their key-ups get swallowed too.
        swallowed: [bool; 256],
        caps: bool,
        shortcuts: Vec<(Mods, u32, Action)>,
    }

    static HOOK: Mutex<Option<Hook>> = Mutex::new(None);

    fn hook_state() -> MutexGuard<'static, Option<Hook>> {
        HOOK.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_active() -> bool {
        hook_state().as_ref().is_some_and(|h| h.active)
    }

    /// Ends capture; the chat page hears about it from the worker thread.
    pub fn stop() {
        if let Some(h) = hook_state().as_mut() {
            stop_locked(h);
        }
    }

    fn stop_locked(h: &mut Hook) {
        if !h.active {
            return;
        }
        h.active = false;
        // dropping the sender ends the worker, which then tells the page
        h.tx = None;
        if h.thread != 0 {
            unsafe { PostThreadMessageW(h.thread, WM_QUIT, 0, 0) };
        }
    }

    /// The window keystrokes should be captured from instead of focusing the chat, if any:
    /// the foreground window when it's fullscreen (or always, per `keyboard_capture`).
    pub fn target(app: &AppHandle, ours: &[isize]) -> Option<isize> {
        let mode = config::keyboard_capture(&config::load(app));
        let fg = unsafe { GetForegroundWindow() };
        if fg == 0 || ours.contains(&fg) {
            return None;
        }
        match mode {
            "never" => None,
            "always" => Some(fg),
            _ => is_fullscreen(fg).then_some(fg),
        }
    }

    pub fn class_name(hwnd: isize) -> String {
        let mut buf = [0u16; 64];
        let n = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    /// Exclusive-fullscreen D3D (per the shell), or a captionless window covering its monitor
    /// (borderless fullscreen, also how GLFW/Minecraft and F11 browsers look). The desktop and
    /// taskbar cover the screen too and are skipped; maximized windows keep their caption.
    pub fn is_fullscreen(hwnd: isize) -> bool {
        let mut state = 0;
        if unsafe { SHQueryUserNotificationState(&mut state) } == 0
            // the other fullscreen state (QUNS_BUSY) may be about a window on another display
            && state == QUNS_RUNNING_D3D_FULL_SCREEN
        {
            return true;
        }
        if matches!(class_name(hwnd).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
            return false;
        }
        let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
        if style & WS_CAPTION == WS_CAPTION {
            return false;
        }
        let mut r = Rect::default();
        let mut info = MonitorInfo { size: std::mem::size_of::<MonitorInfo>() as u32, ..Default::default() };
        unsafe {
            if GetWindowRect(hwnd, &mut r) == 0 || GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut info) == 0 {
                return false;
            }
        }
        let m = info.monitor;
        r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom
    }

    /// Starts capturing keystrokes away from `target` into the chat (the chat must be shown).
    /// Main thread only (see the end of `worker`).
    pub fn start(app: &AppHandle, target: isize) {
        let cfg = config::load(app);
        let shortcuts = [(cfg.chat_shortcut, Action::Chat), (cfg.toggle_shortcut, Action::Toggle)]
            .into_iter()
            .filter_map(|(s, a)| parse_shortcut(&s).map(|(m, vk)| (m, vk, a)))
            .collect();
        let mut down = [false; 256];
        for (vk, d) in down.iter_mut().enumerate().skip(1) {
            *d = unsafe { GetAsyncKeyState(vk as i32) } < 0;
        }
        let (tx, rx) = channel();
        let generation;
        {
            let mut guard = hook_state();
            if let Some(h) = guard.as_mut().filter(|h| h.active) {
                h.target = target;
                return;
            }
            generation = guard.as_ref().map_or(0, |h| h.generation) + 1;
            *guard = Some(Hook {
                active: true,
                generation,
                thread: 0,
                target,
                tx: Some(tx),
                down,
                held: down,
                swallowed: [false; 256],
                caps: unsafe { GetKeyState(VK_CAPITAL as i32) } & 1 != 0,
                shortcuts,
            });
        }
        // clicks on the chat (a permission card's buttons) mustn't activate it either
        set_noactivate(app, true);
        // before the threads start, so a failing hook's "ended" can't overtake it
        let _ = app.emit_to(placement::CHAT, "capture", CaptureState { active: true, error: None });
        let app = app.clone();
        std::thread::spawn(move || worker(app, rx, generation));
        std::thread::spawn(hook_thread);
    }

    /// `WS_EX_NOACTIVATE` on the chat, set directly: Tauri's `set_focusable` re-applies its
    /// own idea of the window's visibility (hiding or activating our `SW_SHOWNOACTIVATE` window).
    fn set_noactivate(app: &AppHandle, on: bool) {
        let Some(hwnd) = app.get_webview_window(placement::CHAT).and_then(|w| w.hwnd().ok()).map(|h| h.0 as isize) else {
            return;
        };
        unsafe {
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            let ex = if on { ex | WS_EX_NOACTIVATE } else { ex & !WS_EX_NOACTIVATE };
            SetWindowLongW(hwnd, GWL_EXSTYLE, ex as i32);
        }
    }

    fn hook_thread() {
        let mut msg = WinMsg::default();
        unsafe {
            // creates this thread's message queue, so stop() can post WM_QUIT to it
            PeekMessageW(&mut msg, 0, 0, 0, PM_NOREMOVE);
            let tid = GetCurrentThreadId();
            match hook_state().as_mut() {
                Some(h) if h.active && h.thread == 0 => h.thread = tid,
                _ => return,
            }
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, hook_proc, GetModuleHandleW(std::ptr::null()), 0);
            if hook == 0 {
                if let Some(h) = hook_state().as_mut().filter(|h| h.thread == tid) {
                    if let Some(tx) = &h.tx {
                        let _ = tx.send(Msg::Failed("Couldn't capture the keyboard; focus the chat with a click instead.".into()));
                    }
                    stop_locked(h);
                }
                return;
            }
            // the hook runs inside this loop's GetMessage
            while GetMessageW(&mut msg, 0, 0, 0) > 0 {}
            UnhookWindowsHookEx(hook);
        }
    }

    unsafe extern "system" fn hook_proc(code: i32, w: usize, l: isize) -> isize {
        if code == 0 && l != 0 {
            let k = &*(l as *const KbdLlHookStruct);
            if handle(w as u32, k) {
                return 1;
            }
        }
        CallNextHookEx(0, code, w, l)
    }

    /// Never captured: Win-key combos, F-keys, media/volume/browser keys, Print Screen,
    /// Num/Scroll Lock, Pause.
    fn passthrough(vk: u32) -> bool {
        matches!(vk, 0x13 | 0x2C | 0x5B | 0x5C | 0x5F | 0x70..=0x87 | 0x90 | 0x91 | 0xA6..=0xB7)
    }

    fn is_modifier(vk: u32) -> bool {
        matches!(vk as usize, VK_SHIFT | VK_CONTROL | VK_MENU | VK_LSHIFT..=VK_RMENU)
    }

    /// Decides one key event; true swallows it. Runs on the hook thread and must be quick
    /// (Windows drops hooks that take too long), so anything slow goes to the worker.
    fn handle(msg: u32, k: &KbdLlHookStruct) -> bool {
        let mut guard = hook_state();
        let Some(h) = guard.as_mut() else { return false };
        if !h.active || h.thread != unsafe { GetCurrentThreadId() } {
            return false;
        }
        let vk = k.vk & 0xFF;
        let i = vk as usize;
        if !(msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) {
            h.down[i] = false;
            h.held[i] = false;
            return std::mem::take(&mut h.swallowed[i]);
        }
        let repeat = h.down[i];
        h.down[i] = true;
        // the game lost the foreground (Start menu, a click elsewhere): typing goes back to normal
        if unsafe { GetForegroundWindow() } != h.target {
            stop_locked(h);
            return false;
        }
        if h.held[i] {
            return false;
        }
        let d = &h.down;
        let shift = d[VK_LSHIFT] || d[VK_RSHIFT];
        let ctrl = d[VK_LCONTROL] || d[VK_RCONTROL];
        let alt = d[VK_LMENU] || d[VK_RMENU];
        let win = d[VK_LWIN] || d[VK_RWIN];
        let mods = Mods { ctrl, shift, alt, win };
        if !repeat {
            if let Some(&(_, _, action)) = h.shortcuts.iter().find(|s| s.0 == mods && s.1 == vk) {
                h.swallowed[i] = true;
                send(h, Msg::Shortcut(action));
                return true;
            }
        }
        if win || passthrough(vk) {
            return false;
        }
        h.swallowed[i] = true;
        if is_modifier(vk) {
            return true;
        }
        // AltGr arrives as LCtrl + RAlt: Ctrl+Alt is text, Ctrl alone is a command
        let command = ctrl && !alt;
        let key = |key| Msg::Key(CaptureKey::Key { key, shift, ctrl: command });
        match vk {
            VK_CAPITAL => {
                if !repeat {
                    h.caps = !h.caps;
                }
            }
            VK_ESCAPE => stop_locked(h),
            VK_RETURN => {
                send(h, key("enter"));
                if !shift {
                    stop_locked(h);
                }
            }
            VK_TAB => {}
            VK_BACK => send(h, key("backspace")),
            VK_DELETE => send(h, key("delete")),
            VK_LEFT => send(h, key("left")),
            VK_RIGHT => send(h, key("right")),
            VK_UP => send(h, key("up")),
            VK_DOWN => send(h, key("down")),
            VK_HOME => send(h, key("home")),
            VK_END => send(h, key("end")),
            0x56 if command => send(h, Msg::Paste),
            0x41 if command => send(h, key("select_all")),
            _ if command => {
                if let Some(k) = zoom_key(vk) {
                    send(h, key(k));
                }
            }
            _ if alt && !ctrl => {}
            _ => {
                if let Some(text) = translate(h, vk, k.scan, shift, ctrl, alt) {
                    send(h, Msg::Key(CaptureKey::Insert { text }));
                }
            }
        }
        true
    }

    fn send(h: &Hook, msg: Msg) {
        if let Some(tx) = &h.tx {
            let _ = tx.send(msg);
        }
    }

    /// The key's text in the game's keyboard layout. Dead keys (^ ´ ` on German layouts) return
    /// nothing and are combined with the next key by Windows.
    fn translate(h: &Hook, vk: u32, scan: u32, shift: bool, ctrl: bool, alt: bool) -> Option<String> {
        let mut state = [0u8; 256];
        for m in [VK_LSHIFT, VK_RSHIFT, VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU] {
            if h.down[m] {
                state[m] = 0x80;
            }
        }
        for (on, m) in [(shift, VK_SHIFT), (ctrl, VK_CONTROL), (alt, VK_MENU)] {
            if on {
                state[m] = 0x80;
            }
        }
        if h.caps {
            state[VK_CAPITAL as usize] = 0x01;
        }
        state[vk as usize] |= 0x80;
        let mut buf = [0u16; 8];
        let n = unsafe {
            let layout = GetKeyboardLayout(GetWindowThreadProcessId(h.target, std::ptr::null_mut()));
            ToUnicodeEx(vk, scan, state.as_ptr(), buf.as_mut_ptr(), buf.len() as i32, 0, layout)
        };
        if n <= 0 {
            return None;
        }
        let text: String = String::from_utf16_lossy(&buf[..n as usize]).chars().filter(|c| !c.is_control()).collect();
        (!text.is_empty()).then_some(text)
    }

    fn clipboard_text() -> Option<String> {
        unsafe {
            // another app may hold the clipboard for a moment
            let mut tries = 0;
            while OpenClipboard(0) == 0 {
                tries += 1;
                if tries == 10 {
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            let mut text = None;
            let mem = GetClipboardData(CF_UNICODETEXT);
            if mem != 0 {
                let p = GlobalLock(mem);
                if !p.is_null() {
                    let mut len = 0;
                    while *p.add(len) != 0 {
                        len += 1;
                    }
                    text = Some(String::from_utf16_lossy(std::slice::from_raw_parts(p, len)));
                    GlobalUnlock(mem);
                }
            }
            CloseClipboard();
            text
        }
    }

    /// Forwards the hook's keys to the page; when capture ends (the hook dropped its sender),
    /// makes the chat focusable again and tells the page.
    fn worker(app: AppHandle, rx: Receiver<Msg>, generation: u64) {
        let mut error = None;
        for msg in rx {
            match msg {
                Msg::Key(k) => {
                    let _ = app.emit_to(placement::CHAT, "capture_key", k);
                }
                Msg::Paste => {
                    if let Some(text) = clipboard_text().filter(|t| !t.is_empty()) {
                        let _ = app.emit_to(placement::CHAT, "capture_key", CaptureKey::Insert { text });
                    }
                }
                Msg::Shortcut(action) => {
                    let a = app.clone();
                    let _ = app.run_on_main_thread(move || match action {
                        Action::Chat => placement::chat_shortcut(&a),
                        Action::Toggle => placement::toggle_clawd(&a),
                    });
                }
                Msg::Failed(e) => error = Some(e),
            }
        }
        // On the main thread, where captures start (shortcuts, tray, commands): a new capture is
        // then either already set up (and owns the chat) or starts after this "ended" is out.
        // Not under the hook's lock: SetWindowLongW waits for the main thread.
        let a = app.clone();
        let _ = app.run_on_main_thread(move || {
            if hook_state().as_ref().is_some_and(|h| h.active || h.generation != generation) {
                return;
            }
            set_noactivate(&a, false);
            let _ = a.emit_to(placement::CHAT, "capture", CaptureState { active: false, error });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_font_size_keys() {
        assert_eq!([0xBB, 0x6B, 0xBD, 0x6D, 0x30, 0x60].map(zoom_key), ["+", "+", "-", "-", "0", "0"].map(Some));
        assert_eq!(zoom_key(0x31), None);
        let k = CaptureKey::Key { key: "+", shift: false, ctrl: true };
        assert_eq!(serde_json::to_value(k).unwrap(), serde_json::json!({"kind": "key", "key": "+", "shift": false, "ctrl": true}));
    }

    #[test]
    fn parses_shortcuts() {
        let ctrl_shift = Mods { ctrl: true, shift: true, ..Default::default() };
        assert_eq!(parse_shortcut("ctrl+shift+t"), Some((ctrl_shift, 0x54)));
        assert_eq!(parse_shortcut("Control+Shift+KeyC"), Some((ctrl_shift, 0x43)));
        assert_eq!(parse_shortcut("alt+Digit1"), Some((Mods { alt: true, ..Default::default() }, 0x31)));
        assert_eq!(parse_shortcut("super+F9"), Some((Mods { win: true, ..Default::default() }, 0x78)));
        assert_eq!(parse_shortcut("ctrl+shift"), None);
        assert_eq!(parse_shortcut("ctrl+ü"), None);
    }
}
