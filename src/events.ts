import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Mirrors `ClawdEvent` in src-tauri/src/claude.rs */
export type ClawdEvent =
  | { kind: "ready"; session_id: string }
  | { kind: "thinking" }
  | { kind: "text_delta"; text: string }
  | { kind: "tool_start"; name: string }
  | { kind: "tool_detail"; name: string; command: string | null; file_path: string | null }
  | { kind: "tool_end"; is_error: boolean; found: boolean }
  | { kind: "done"; is_error: boolean; result: string | null }
  | { kind: "error"; message: string }
  | { kind: "reset" };

export type TrayAction = "new_chat" | "toggle_chat";

/** Mirrors `Settings` in src-tauri/src/lib.rs */
export interface Settings {
  model: string | null;
  effort: string | null;
  models: string[];
  efforts: string[];
}

export const onSettings = (fn: (s: Settings) => void) => listen<Settings>("settings", (e) => fn(e.payload));
export const onClawd =(fn: (e: ClawdEvent) => void) => listen<ClawdEvent>("clawd", (e) => fn(e.payload));
export const onTray = (fn: (a: TrayAction) => void) => listen<TrayAction>("tray", (e) => fn(e.payload));

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const api = {
  send: (text: string) => invoke<void>("send_message", { text }),
  newSession: () => invoke<void>("new_session"),
  cancel: () => invoke<void>("cancel"),
  setHitRegions: (rects: Rect[]) => invoke<void>("set_hit_regions", { rects }),
  savePosition: (x: number, y: number) => invoke<void>("save_position", { x, y }),
  showContextMenu: () => invoke<void>("show_context_menu"),
  getSettings: () => invoke<Settings>("get_settings"),
  setModel: (model: string | null) => invoke<Settings>("set_model", { model }),
  setEffort: (effort: string | null) => invoke<Settings>("set_effort", { effort }),
};
