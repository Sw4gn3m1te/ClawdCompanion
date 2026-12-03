import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Chat, escape } from "./chat";
import { api, onClawd, onSettings, onTray, type ClawdEvent, type PermissionRequest, type Rect, type SessionInfo, type Settings } from "./events";
import { renderPrompt, type PromptCard } from "./prompt";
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

/** Counted noun per activity for the folded tool summary line. */
const TOOL_UNIT: Partial<Record<Activity, [string, string]>> = {
  reading: ["file read", "files read"],
  searching: ["search", "searches"],
  writing: ["edit", "edits"],
  coding: ["edit", "edits"],
  building: ["command", "commands"],
  running: ["command", "commands"],
};

let lastTool: string | null = null;
function showTool(name: string, a: Activity) {
  brain.set(a);
  chat.setStatus(`${TOOL_LABEL[a] ?? "working…"} (${name})`);
}

const describe = (s: Settings) => `model: ${s.model} · effort: ${s.effort}`;
const modeLabel = (s: Settings) => s.permission_modes.find((m) => m.id === s.permission_mode)?.label ?? s.permission_mode;

/**
 * `/model [name]`, `/effort [level]` and `/workspace [path]` are handled here instead of being
 * sent to Claude. Success is announced by the "settings" event, which tray changes trigger too.
 */
function localCommand(text: string): boolean {
  const rs = text.match(/^\/resume(?:\s+(\S+))?\s*$/i);
  if (rs) {
    chat.system(text);
    resumeCommand(rs[1]);
    return true;
  }
  const ws = text.match(/^\/workspace(?:\s+(.+?))?\s*$/i);
  if (ws) {
    chat.system(text);
    const arg = ws[1]?.replace(/^["']|["']$/g, "");
    if (!arg) {
      api.getSettings().then((s) =>
        chat.system(`workspace: ${s.workspace}\nuse /workspace <path>, or /workspace default for Clawd's own folder`),
      );
    } else api.setWorkspace(arg).catch((e) => chat.system(String(e), true));
    return true;
  }
  const m = text.match(/^\/(model|effort)(?:\s+(\S+))?\s*$/i);
  if (!m) return false;
  const [, cmd, arg] = m;
  const isModel = cmd.toLowerCase() === "model";
  chat.system(text);
  if (!arg) {
    api.getSettings().then((s) => {
      const opts = isModel ? [...s.models, "or a full model name"] : s.efforts;
      chat.system(`${describe(s)}\n${cmd} options: ${opts.join(", ")}`);
    });
  } else {
    (isModel ? api.setModel(arg) : api.setEffort(arg)).catch((e) => chat.system(String(e), true));
  }
  return true;
}

function ago(unixSecs: number) {
  const s = Date.now() / 1000 - unixSecs;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** `/resume` lists this workspace's saved conversations; `/resume <n|id>` picks one. */
async function resumeCommand(arg?: string) {
  const [list, current] = await Promise.all([api.listSessions(), api.currentSession()]);
  if (!list.length) return chat.system("No saved conversations in this workspace yet.");
  if (arg) {
    const n = Number(arg);
    const s = Number.isInteger(n) && n >= 1 ? list[n - 1] : list.find((x) => x.id.startsWith(arg));
    if (!s) return chat.system(`No conversation "${arg}". Type /resume to list them.`, true);
    return resume(s);
  }
  const card = document.createElement("div");
  card.className = "msg prompt";
  card.innerHTML = `<div class="ptitle">Resume a conversation</div>`;
  const box = document.createElement("div");
  box.className = "sessions";
  list.forEach((s, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pbtn";
    b.title = s.title;
    b.innerHTML = `${i + 1}. <span class="when">${s.id === current ? "current" : ago(s.modified)}</span>${escape(s.title)}`;
    b.addEventListener("click", () => {
      card.classList.add("closed");
      box.querySelectorAll("button").forEach((x) => (x.disabled = true));
      resume(s);
    });
    box.append(b);
  });
  card.append(box);
  chat.card(card);
}

async function resume(s: SessionInfo) {
  try {
    const history = await api.resumeSession(s.id);
    closePending("Resumed another conversation");
    chat.history(history);
    chat.system(`Resumed "${s.title}" (${ago(s.modified)}). Your next message continues it.`);
    brain.set("idle");
    brain.play("wave");
  } catch (e) {
    chat.system(String(e), true);
  }
}

let settings: Settings | null = null;

/** Updates the toolbar chips; with `announce`, also reports what changed in the chat. */
function applySettings(s: Settings, announce: boolean) {
  const prev = settings;
  settings = s;
  chat.setMode(s.permission_mode, modeLabel(s));
  chat.setWorkspace(s.workspace, s.custom_workspace, s.recent_workspaces);
  document.documentElement.style.opacity = String(s.opacity);
  if (!announce || !prev) return;
  const notes: string[] = [];
  if (prev.model !== s.model || prev.effort !== s.effort) notes.push(describe(s));
  if (prev.permission_mode !== s.permission_mode) notes.push(`permissions: ${modeLabel(s)}`);
  if (prev.workspace !== s.workspace) {
    chat.breakMessage();
    notes.push(`workspace: ${s.workspace}\n(new conversation)`);
  }
  if (notes.length) {
    chat.system(`Switched to ${notes.join("\n")}`);
    brain.play("surprised");
  }
}

api.getSettings().then((s) => {
  applySettings(s, false);
  chat.setSize(s.chat_size);
  s.notices.forEach((n) => chat.system(n, true));
});
onSettings((s) => applySettings(s, true));

// --- permission / question cards ---
const pending = new Map<string, PromptCard>();

function closePending(note: string) {
  pending.forEach((c) => c.close(note));
  pending.clear();
}

function ask(req: PermissionRequest) {
  chat.toggle(true);
  brain.stopTalking();
  brain.set("asking");
  chat.setStatus("waiting for you…");
  const card = renderPrompt(req, (response, summary) => {
    pending.delete(req.request_id);
    api.respondPermission(req.request_id, response).catch((e) => fail(String(e)));
    // approving a plan picks the next mode; keep config (and the chip) in sync with Claude Code
    const setMode = response.behavior === "allow" &&
      (response.updatedPermissions as { type: string; mode?: string }[] | undefined)?.find((p) => p.type === "setMode");
    if (setMode && setMode.mode) api.setPermissionMode(setMode.mode).catch((e) => chat.system(String(e), true));
    if (!pending.size) {
      brain.set("thinking");
      chat.setStatus(`thinking… (${summary.toLowerCase()})`);
    }
  });
  pending.set(req.request_id, card);
  chat.card(card.el);
  syncHitRegions();
}

const chat = new Chat({
  send: (text, files) => {
    if (!files.length && localCommand(text)) return;
    chat.user(text, files);
    brain.set("thinking");
    chat.setStatus("thinking…");
    api.send(text, files).catch((e) => fail(String(e)));
  },
  cancel: () => {
    api.cancel();
    closePending("Stopped");
    chat.system("stopped");
    chat.setBusy(false);
    brain.set("idle");
  },
  reset: () => {
    api.newSession();
    closePending("New chat");
    chat.clear();
    brain.set("idle");
    brain.play("wave");
  },
  visibility: () => syncHitRegions(),
  cycleMode: () => {
    if (!settings) return;
    const ids = settings.permission_modes.map((m) => m.id);
    api.setPermissionMode(ids[(ids.indexOf(settings.permission_mode) + 1) % ids.length]).catch((e) => chat.system(String(e), true));
  },
  pickWorkspace: () => api.pickWorkspace(),
  setWorkspace: (path) => api.setWorkspace(path).catch((e) => chat.system(String(e), true)),
  drag: () => {
    brain.setDragging(true);
    endDragSoon();
    win.startDragging();
  },
  resize: (w, h, done) => {
    if (gripDragging === done) {
      gripDragging = !done;
      syncHitRegions();
    }
    pendingSize = [w, h, done || (pendingSize?.[2] ?? false)];
    if (!resizing) flushResize();
  },
});

/** Resize calls run one at a time, always with the latest size; the bubble follows the window. */
let pendingSize: [number, number, boolean] | null = null;
let gripDragging = false;
let resizing = false;
async function flushResize() {
  resizing = true;
  while (pendingSize) {
    const [w, h, save] = pendingSize;
    pendingSize = null;
    await api.resizeChat(w, h, save).catch((e) => chat.system(String(e), true));
    chat.setSize([w, h]);
  }
  resizing = false;
}

function fail(message: string) {
  closePending("Interrupted");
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
    case "tool_start": {
      brain.stopTalking();
      lastTool = e.name;
      const a = activityForTool(e.name);
      chat.tool(TOOL_UNIT[a] ?? ["step", "steps"], e.name);
      showTool(e.name, a);
      break;
    }
    case "tool_detail": {
      // input arrives after tool_start; refine e.g. Bash -> building, Write .md -> writing
      if (e.name !== lastTool) break;
      showTool(e.name, activityForTool(e.name, e));
      const what = e.command ?? e.file_path?.split(/[\\/]/).pop();
      if (what) chat.toolDetail(`${e.name}  ${what.replace(/\s+/g, " ")}`);
      break;
    }
    case "tool_end":
      brain.set("thinking");
      chat.setStatus("thinking…");
      if (lastTool && isSearchTool(lastTool) && e.found && !e.is_error) brain.play("surprised");
      lastTool = null;
      break;
    case "permission_request":
      ask(e);
      break;
    case "permission_cancelled":
      pending.get(e.request_id)?.close("Cancelled");
      pending.delete(e.request_id);
      if (!pending.size && brain.activity === "asking") brain.set("thinking");
      break;
    case "done":
      closePending("Expired");
      brain.stopTalking();
      chat.setBusy(false);
      chat.breakMessage();
      if (e.usage) chat.addUsage(e.usage);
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
    closePending("New chat");
    chat.clear();
    brain.set("idle");
    brain.play("wave");
  } else chat.toggle(true);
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
    // the OS drag loop swallows mouseup; if no move event ever arrives, don't stay "dragged"
    endDragSoon();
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
// files dropped onto Clawd or the chat get attached to the next message
getCurrentWebview().onDragDropEvent(({ payload }) => {
  if (payload.type === "enter") brain.play("surprised");
  if (payload.type === "drop" && payload.paths.length) {
    chat.attach(payload.paths);
    syncHitRegions();
  }
});

// WebView2's browser menu (back, refresh, print, …) makes no sense in a desktop pet
document.addEventListener("contextmenu", (e) => e.preventDefault());
if (!import.meta.env.DEV) {
  window.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === "f5" || ((e.ctrlKey || e.metaKey) && ["r", "p", "s", "u", "f"].includes(k))) e.preventDefault();
  });
}

let moveTimer: number | undefined;
let lastPos: { x: number; y: number } | null = null;
/** Dragging ends once the window has been still for a moment. */
function endDragSoon() {
  clearTimeout(moveTimer);
  moveTimer = window.setTimeout(() => {
    brain.setDragging(false);
    if (lastPos) api.savePosition(lastPos.x, lastPos.y);
    lastPos = null;
  }, 500);
}
win.onMoved(({ payload }) => {
  lastPos = { x: payload.x, y: payload.y };
  endDragSoon();
});

// --- click-through: Rust ignores cursor events outside these rects ---
function rectOf(el: HTMLElement): Rect {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}
function syncHitRegions() {
  const rects = [rectOf(canvas)];
  if (chat.open) rects.push(rectOf(chat.bubble));
  // while resizing, the pointer can run ahead of the bubble; losing it to click-through would end the drag
  if (gripDragging) rects.push({ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight });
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
    const i = "1234567890qwertyui".indexOf(e.key);
    if (i >= 0 && i < names.length) debugAnim = names[i];
  });
}
