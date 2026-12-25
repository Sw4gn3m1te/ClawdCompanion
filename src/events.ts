import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import type { Activity, OneShot } from "./state";

/**
 * Rules Claude Code suggests so it needn't ask again; always limited to this chat. Send a chosen
 * one back unchanged in `updatedPermissions`: anything else is dropped.
 */
export interface PermissionSuggestion {
  type: "addRules";
  /** Without `ruleContent` a rule covers the whole tool. Written as "Bash(npm test)" or "WebFetch". */
  rules: { toolName: string; ruleContent?: string }[];
  behavior: "allow";
  destination: "session";
}

/** Claude Code asking for approval (or answers, for AskUserQuestion / ExitPlanMode). */
export interface PermissionRequest {
  kind: "permission_request";
  request_id: string;
  tool_name: string;
  input: Record<string, unknown>;
  description: string | null;
  suggestions: PermissionSuggestion[];
}

/** Mirrors `Usage` in src-tauri/src/claude.rs: totals of the whole conversation, so replace, never add. */
export interface Usage {
  /** Uncached input plus cache writes; cache reads are counted separately. */
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
  /** Estimated size of what was really said and done in the chat, without Claude Code's own setup. */
  chat_tokens: number;
}

/** Mirrors `LimitWindow` in src-tauri/src/claude.rs */
export interface LimitWindow {
  /** Fraction used, 0-1. */
  utilization: number;
  /** Unix seconds. */
  resets_at: number;
}

export type AgentStatus = "completed" | "failed" | "stopped";

/** What a tool call works on. */
export interface ToolInfo {
  command: string | null;
  file_path: string | null;
}

/** Mirrors `ClawdEvent` in src-tauri/src/claude.rs */
export type ClawdEvent =
  | { kind: "ready"; session_id: string }
  | { kind: "thinking" }
  | { kind: "text_delta"; text: string }
  | { kind: "tool_start"; name: string }
  | ({ kind: "tool_detail"; name: string } & ToolInfo)
  | { kind: "tool_end"; is_error: boolean; found: boolean }
  | { kind: "done"; is_error: boolean; result: string | null; usage: Usage | null }
  /** `exited`: the Claude Code process ended (so its turn and agents did too). */
  | { kind: "error"; message: string; exited: boolean }
  | PermissionRequest
  | { kind: "permission_cancelled"; request_id: string }
  | { kind: "limits"; five_hour: LimitWindow | null; seven_day: LimitWindow | null }
  | {
      kind: "agent_started";
      id: string;
      tool_use_id: string;
      description: string;
      agent_type: string;
      prompt: string;
    }
  /** One complete text block from a subagent. */
  | { kind: "agent_text"; tool_use_id: string; text: string }
  /** `detail` has the same fields as tool_detail. */
  | { kind: "agent_tool"; tool_use_id: string; name: string; detail: ToolInfo }
  | {
      kind: "agent_done";
      id: string;
      tool_use_id: string;
      status: AgentStatus;
      summary: string;
      tokens: number;
      tool_uses: number;
      duration_ms: number;
    }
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

/** Mirrors `ModelInfo` in src-tauri/src/models.rs */
export interface ModelInfo {
  /** For api.setModel. */
  value: string;
  /** With version, e.g. "Opus 5.6". */
  label: string;
  /** An older model, listed under "More models". */
  more: boolean;
  /** Effort levels it supports; empty = no effort setting. */
  efforts: string[];
}

export type Theme = "light" | "dark";
/** 64, 96, 128, 160 or 192 logical px. */
export type ClawdSize = "tiny" | "small" | "normal" | "big" | "large";

/** Mirrors `Settings` in src-tauri/src/lib.rs */
export interface Settings {
  /** Clawd's own, e.g. "0.4.0". */
  version: string;
  /** As configured: an alias ("opus") or a full model name. */
  model: string;
  /** `model` with its version, e.g. "Opus 5.6". */
  model_label: string;
  effort: string;
  permission_mode: string;
  /** Bubble size set by dragging its corner; null = default size. */
  chat_size: [number, number] | null;
  /** 0.2-1.0 */
  opacity: number;
  /** Text size in px, 10-22. */
  font_size: number;
  theme: Theme;
  clawd_size: ClawdSize;
  /** When focusing the chat captures typing instead: "fullscreen", "always" or "never". */
  keyboard_capture: string;
  /** Global shortcuts as configured, e.g. "ctrl+shift+c"; empty = off. */
  toggle_shortcut: string;
  chat_shortcut: string;
  /** Recently used custom workspaces, newest first. */
  recent_workspaces: string[];
  workspace: string;
  custom_workspace: boolean;
  models: ModelInfo[];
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

export interface ResumedSession {
  history: HistoryEntry[];
  /** See `Usage.chat_tokens`; later `done` events count on from here. */
  chat_tokens: number;
}

export const onSettings =(fn: (s: Settings) => void) => listen<Settings>("settings", (e) => fn(e.payload));
export const onClawd = (fn: (e: ClawdEvent) => void) => listen<ClawdEvent>("clawd", (e) => fn(e.payload));
export const onTray = (fn: (a: TrayAction) => void) => listen<TrayAction>("tray", (e) => fn(e.payload));
export const onBrain = (fn: (c: BrainCmd) => void) => listen<BrainCmd>("brain", (e) => fn(e.payload));
export const onChatLayout = (fn: (l: ChatLayout) => void) => listen<ChatLayout>("chat_layout", (e) => fn(e.payload));
/** The chat window was shown; `focus` when the user asked for it (click, tray). */
export const onChatOpened = (fn: (focus: boolean) => void) => listen<boolean>("chat_opened", (e) => fn(e.payload));
/** Clawd's window is about to be shown, or was hidden. Can repeat; nothing arrives for the state at startup. */
export const onClawdVisible = (fn: (visible: boolean) => void) => listen<boolean>("clawd_visible", (e) => fn(e.payload));
export const onChatFocus = (fn: () => void) => listen("chat_focus", () => fn());
/** Mirrors `CaptureKey` in src-tauri/src/capture.rs: a keystroke captured away from a fullscreen game. */
export type CaptureKey =
  | { kind: "insert"; text: string }
  | {
      kind: "key";
      /** "+", "-" and "0" only arrive with ctrl (font size), from the main keys or the numpad. */
      key:
        | "enter" | "backspace" | "delete" | "left" | "right" | "up" | "down" | "home" | "end" | "select_all"
        | "+" | "-" | "0";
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
  /** The primary mouse button is down, whichever window has the pointer. */
  pointerHeld: () => invoke<boolean>("pointer_held"),
  chatDrag: (phase: "start" | "move" | "end") => invoke<void>("chat_drag", { phase }),
  remoteControl: () => invoke<void>("remote_control"),
  showContextMenu: () => invoke<void>("show_context_menu"),
  getSettings: () => invoke<Settings>("get_settings"),
  setModel: (model: string) => invoke<Settings>("set_model", { model }),
  setEffort: (effort: string) => invoke<Settings>("set_effort", { effort }),
  setOpacity: (percent: number) => invoke<Settings>("set_opacity", { percent }),
  setFontSize: (size: number) => invoke<Settings>("set_font_size", { size }),
  setTheme: (theme: Theme) => invoke<Settings>("set_theme", { theme }),
  setClawdSize: (size: ClawdSize) => invoke<Settings>("set_clawd_size", { size }),
  setPermissionMode: (mode: string) => invoke<Settings>("set_permission_mode", { mode }),
  setWorkspace: (path: string | null) => invoke<Settings>("set_workspace", { path }),
  pickWorkspace: () => invoke<void>("pick_workspace"),
  respondPermission: (requestId: string, response: PermissionResponse) =>
    invoke<void>("respond_permission", { requestId, response }),
  listSessions: () => invoke<SessionInfo[]>("list_sessions"),
  resumeSession: (id: string) => invoke<ResumedSession>("resume_session", { id }),
  /**
   * Saves a pasted image to a temp folder and returns its path, for `send`. `ext`: png, jpg, jpeg,
   * gif or webp, and the data must really be that; at most 10 MB.
   */
  savePastedImage: (dataBase64: string, ext: string) => invoke<string>("save_pasted_image", { dataBase64, ext }),
  /** Opens a link in the default browser; rejects anything but http(s). */
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  currentSession: () => invoke<string | null>("current_session"),
};
