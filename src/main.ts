import { getCurrentWindow } from "@tauri-apps/api/window";
import { Chat } from "./chat";
import { api, onClawd, onSettings, onTray, type ClawdEvent, type Rect, type Settings } from "./events";
import { Renderer } from "./renderer";
import { ANIMS, type AnimName } from "./sprites/animations";
import { activityForTool, Brain, isSearchTool, type Activity } from "./state";

const win = getCurrentWindow();
const canvas = document.getElementById("clawd") as HTMLCanvasElement;
const brain = new Brain();
let debugAnim: AnimName | null = null;

new Renderer(canvas, () => debugAnim ?? brain.current(), (n) => brain.oneShotDone(n));

const TOOL_LABEL: Partial<Record<Activity, string>> = {
  reading: "reading…",
  searching: "searching…",
  writing: "writing…",
  coding: "coding…",
  building: "building…",
  running: "running a command…",
  working: "working…",
};

let lastTool: string | null = null;
function showTool(name: string, a: Activity) {
  brain.set(a);
  chat.setStatus(`${TOOL_LABEL[a] ?? "working…"} (${name})`);
}

const describe = (s: Settings) => `model: ${s.model ?? "default"} · effort: ${s.effort ?? "default"}`;

/** `/model [name]` and `/effort [level]` are handled here instead of being sent to Claude. */
function localCommand(text: string): boolean {
  const m = text.match(/^\/(model|effort)(?:\s+(\S+))?\s*$/i);
  if (!m) return false;
  const [, cmd, arg] = m;
  const isModel = cmd.toLowerCase() === "model";
  chat.system(text);
  if (!arg) {
    api.getSettings().then((s) => {
      const opts = isModel ? [...s.models, "or a full model name"] : s.efforts;
      chat.system(`${describe(s)}\n${cmd} options: default, ${opts.join(", ")}`);
    });
  } else {
    // success is announced by the "settings" event, which tray changes trigger too
    (isModel ? api.setModel(arg) : api.setEffort(arg)).catch((e) => chat.system(String(e), true));
  }
  return true;
}

onSettings((s) => {
  chat.system(`Switched to ${describe(s)}`);
  brain.play("surprised");
});

const chat = new Chat({
  send: (text) => {
    if (localCommand(text)) return;
    chat.user(text);
    brain.set("thinking");
    chat.setStatus("thinking…");
    api.send(text).catch((e) => fail(String(e)));
  },
  cancel: () => {
    api.cancel();
    chat.system("stopped");
    chat.setBusy(false);
    brain.set("idle");
  },
  reset: () => {
    api.newSession();
    chat.clear();
    brain.set("idle");
    brain.play("wave");
  },
  visibility: () => syncHitRegions(),
});

function fail(message: string) {
  chat.toggle(true);
  chat.system(message, true);
  chat.setBusy(false);
  brain.stopTalking();
  brain.set("idle");
  brain.play("error");
  syncHitRegions();
}

function handle(e: ClawdEvent) {
  switch (e.kind) {
    case "thinking":
      if (brain.activity !== "talking") brain.set("thinking");
      break;
    case "text_delta":
      chat.delta(e.text);
      chat.setStatus("");
      brain.talk();
      break;
    case "tool_start":
      chat.breakMessage();
      brain.stopTalking();
      lastTool = e.name;
      showTool(e.name, activityForTool(e.name));
      break;
    case "tool_detail":
      // input arrives after tool_start; refine e.g. Bash -> building, Write .md -> writing
      if (e.name === lastTool) showTool(e.name, activityForTool(e.name, e));
      break;
    case "tool_end":
      brain.set("thinking");
      chat.setStatus("thinking…");
      if (lastTool && isSearchTool(lastTool) && e.found && !e.is_error) brain.play("surprised");
      lastTool = null;
      break;
    case "done":
      brain.stopTalking();
      chat.setBusy(false);
      chat.breakMessage();
      if (e.is_error) return fail(e.result ?? "Claude Code reported an error");
      brain.set("idle");
      brain.play("happy");
      break;
    case "error":
      fail(e.message);
      break;
    case "reset":
    case "ready":
      break;
  }
}

onClawd(handle);
onTray((a) => {
  if (a === "new_chat") {
    chat.clear();
    brain.set("idle");
    brain.play("wave");
  } else chat.toggle();
  syncHitRegions();
});

chat.input.addEventListener("input", () => {
  if (chat.busy) return;
  brain.set(chat.input.value.trim() ? "listening" : "idle");
});
chat.input.addEventListener("blur", () => {
  if (!chat.busy && brain.activity === "listening") brain.set("idle");
});

// --- click vs drag on Clawd ---
let down: { x: number; y: number } | null = null;
canvas.addEventListener("mousedown", (e) => {
  if (e.button === 0) down = { x: e.screenX, y: e.screenY };
});
canvas.addEventListener("mousemove", (e) => {
  if (!down || !(e.buttons & 1)) return;
  if (Math.hypot(e.screenX - down.x, e.screenY - down.y) > 4) {
    down = null;
    brain.setDragging(true);
    win.startDragging();
  }
});
canvas.addEventListener("mouseup", () => {
  if (!down) return;
  down = null;
  brain.poke();
  if (chat.toggle() && !chat.busy) brain.play("wave");
  syncHitRegions();
});

canvas.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  api.showContextMenu();
});

let moveTimer: number | undefined;
win.onMoved(({ payload }) => {
  clearTimeout(moveTimer);
  moveTimer = window.setTimeout(() => {
    brain.setDragging(false);
    api.savePosition(payload.x, payload.y);
  }, 300);
});

// --- click-through: Rust ignores cursor events outside these rects ---
function rectOf(el: HTMLElement): Rect {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}
function syncHitRegions() {
  const rects = [rectOf(canvas)];
  if (chat.open) rects.push(rectOf(chat.bubble));
  api.setHitRegions(rects);
}
new ResizeObserver(syncHitRegions).observe(chat.bubble);
syncHitRegions();

// --- dev: number keys cycle animations ---
if (import.meta.env.DEV) {
  const names = Object.keys(ANIMS) as AnimName[];
  window.addEventListener("keydown", (e) => {
    if (document.activeElement === chat.input) return;
    if (e.key === "Escape") debugAnim = null;
    const i = "1234567890qwertyu".indexOf(e.key);
    if (i >= 0 && i < names.length) debugAnim = names[i];
  });
}
