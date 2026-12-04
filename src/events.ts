import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import type { Activity, OneShot } from "./state";

/** Claude Code asking for approval (or answers, for AskUserQuestion / ExitPlanMode). */
export interface PermissionRequest {
  kind: "permission_request";
  request_id: string;
  tool_name: string;
  input: Record<string, unknown>;
  description: string | null;
}

/** Mirrors `Usage` in src-tauri/src/claude.rs */
export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

/** Mirrors `ClawdEvent` in src-tauri/src/claude.rs */
export type ClawdEvent =
  | { kind: "ready"; session_id: string }
  | { kind: "thinking" }
  | { kind: "text_delta"; text: string }
  | { kind: "tool_start"; name: string }
  | { kind: "tool_detail"; name: string; command: string | null; file_path: string | null }
  | { kind: "tool_end"; is_error: boolean; found: boolean }
  | { kind: "done"; is_error: boolean; result: string | null; usage: Usage | null }
  | { kind: "error"; message: string }
  | PermissionRequest
  | { kind: "permission_cancelled"; request_id: string }
  | { kind: "reset" };

/** Claude Code's answer format for a permission request. */
export type PermissionResponse =
  | { behavior: "allow"; updatedInput: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: "deny"; message: string };

export type TrayAction = "new_chat";

/**
 * Animation commands from the chat window to Clawd's (where the Brain lives). `only` / `unless`
 * make a `set` conditional on Clawd's current activity.
 */
export type BrainCmd =
  | { op: "set"; a: Activity; only?: Activity; unless?: Activity }
  | { op: "play"; s: OneShot }
  | { op: "talk" }
  | { op: "stopTalking" }
  | { op: "drag" };

/** Mirrors `Layout` in src-tauri/src/placement.rs: where the chat sits next to Clawd. */
export interface ChatLayout {
  side: "above" | "below" | "left" | "right";
  /** Corner farthest from Clawd, for the resize grip. */
  grip: "tl" | "tr" | "bl" | "br";
  /** Tail position along the edge facing Clawd, px from the bubble's left/top. */
  tail: number;
}

/** Mirrors `Settings` in src-tauri/src/lib.rs */
export interface Settings {
  model: string;
  effort: string;
  permission_mode: string;
  /** Bubble size set by dragging its corner; null = default size. */
  chat_size: [number, number] | null;
  /** 0.2-1.0 */
  opacity: number;
  /** When focusing the chat captures typing instead: "fullscreen", "always" or "never". */
  keyboard_capture: string;
  /** Recently used custom workspaces, newest first. */
  recent_workspaces: string[];
  workspace: string;
  custom_workspace: boolean;
  models: string[];
  efforts: string[];
  permission_modes: { id: string; label: string }[];
  /** Problems to show once (shortcut not registered, broken config moved aside). */
  notices: string[];
}

/** Mirrors sessions.rs */
export interface SessionInfo {
  id: string;
  modified: number;
  title: string;
}
export interface HistoryEntry {
  role: "user" | "clawd";
  text: string;
}

export const onSettings =(fn: (s: Settings) => void) => listen<Settings>("settings", (e) => fn(e.payload));
export const onClawd = (fn: (e: ClawdEvent) => void) => listen<ClawdEvent>("clawd", (e) => fn(e.payload));
export const onTray = (fn: (a: TrayAction) => void) => listen<TrayAction>("tray", (e) => fn(e.payload));
export const onBrain = (fn: (c: BrainCmd) => void) => listen<BrainCmd>("brain", (e) => fn(e.payload));
export const onChatLayout = (fn: (l: ChatLayout) => void) => listen<ChatLayout>("chat_layout", (e) => fn(e.payload));
/** The chat window was shown; `focus` when the user asked for it (click, tray). */
export const onChatOpened = (fn: (focus: boolean) => void) => listen<boolean>("chat_opened", (e) => fn(e.payload));
export const onChatFocus = (fn: () => void) => listen("chat_focus", () => fn());
/** Mirrors `CaptureKey` in src-tauri/src/capture.rs: a keystroke captured away from a fullscreen game. */
export type CaptureKey =
  | { kind: "insert"; text: string }
  | {
      kind: "key";
      key: "enter" | "backspace" | "delete" | "left" | "right" | "up" | "down" | "home" | "end" | "select_all";
      shift: boolean;
      ctrl: boolean;
    };
/** Mirrors `CaptureState` in capture.rs: keystrokes go to the chat without it having the focus. */
export interface CaptureState {
  active: boolean;
  error: string | null;
}
export const onCapture = (fn: (c: CaptureState) => void) => listen<CaptureState>("capture", (e) => fn(e.payload));
export const onCaptureKey = (fn: (k: CaptureKey) => void) => listen<CaptureKey>("capture_key", (e) => fn(e.payload));
/** Files dropped onto Clawd, for the chat to attach. */
export const onAttach = (fn: (paths: string[]) => void) => listen<string[]>("attach", (e) => fn(e.payload));
export const sendAttach = (paths: string[]) => emitTo("chat", "attach", paths);

/** Sent one after another, so Clawd's window sees them in order. */
let brainQueue: Promise<unknown> = Promise.resolve();
export function sendBrain(c: BrainCmd) {
  brainQueue = brainQueue.then(() => emitTo("main", "brain", c)).catch(() => {});
}

export const api = {
  send: (text: string, files: string[] = []) => invoke<void>("send_message", { text, files }),
  newSession: () => invoke<void>("new_session"),
  cancel: () => invoke<void>("cancel"),
  resizeChat: (w: number, h: number, save: boolean) => invoke<void>("resize_chat", { w, h, save }),
  toggleChat: () => invoke<void>("toggle_chat"),
  showChat: (focus: boolean) => invoke<void>("show_chat", { focus }),
  closeChat: () => invoke<void>("close_chat"),
  chatLayout: () => invoke<ChatLayout | null>("chat_layout"),
  clawdSettled: () => invoke<void>("clawd_settled"),
  chatDrag: (phase: "start" | "move" | "end", dx = 0, dy = 0) => invoke<void>("chat_drag", { phase, dx, dy }),
  remoteControl: () => invoke<void>("remote_control"),
  showContextMenu: () => invoke<void>("show_context_menu"),
  getSettings: () => invoke<Settings>("get_settings"),
  setModel: (model: string) => invoke<Settings>("set_model", { model }),
  setEffort: (effort: string) => invoke<Settings>("set_effort", { effort }),
  setOpacity: (percent: number) => invoke<Settings>("set_opacity", { percent }),
  setPermissionMode: (mode: string) => invoke<Settings>("set_permission_mode", { mode }),
  setWorkspace: (path: string | null) => invoke<Settings>("set_workspace", { path }),
  pickWorkspace: () => invoke<void>("pick_workspace"),
  respondPermission: (requestId: string, response: PermissionResponse) =>
    invoke<void>("respond_permission", { requestId, response }),
  listSessions: () => invoke<SessionInfo[]>("list_sessions"),
  resumeSession: (id: string) => invoke<HistoryEntry[]>("resume_session", { id }),
  currentSession: () => invoke<string | null>("current_session"),
};
