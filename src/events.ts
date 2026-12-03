import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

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

export type TrayAction = "new_chat" | "open_chat";

/** Mirrors `Settings` in src-tauri/src/lib.rs */
export interface Settings {
  model: string;
  effort: string;
  permission_mode: string;
  /** Bubble size set by dragging its corner; null = default size. */
  chat_size: [number, number] | null;
  /** 0.2-1.0 */
  opacity: number;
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

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const api = {
  send: (text: string, files: string[] = []) => invoke<void>("send_message", { text, files }),
  newSession: () => invoke<void>("new_session"),
  cancel: () => invoke<void>("cancel"),
  setHitRegions: (rects: Rect[]) => invoke<void>("set_hit_regions", { rects }),
  savePosition: (x: number, y: number) => invoke<void>("save_position", { x, y }),
  resizeChat: (w: number, h: number, save: boolean) => invoke<void>("resize_chat", { w, h, save }),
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
