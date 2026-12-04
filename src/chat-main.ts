// The chat window: conversation, permission cards, local commands. Clawd's animations live in
// his own window (main.ts); `brain` below forwards to it.
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Chat, escape } from "./chat";
import {
  api,
  onAttach,
  onCapture,
  onCaptureKey,
  onChatFocus,
  onChatLayout,
  onChatOpened,
  onClawd,
  onSettings,
  onTray,
  sendBrain,
  type ClawdEvent,
  type PermissionRequest,
  type SessionInfo,
  type Settings,
} from "./events";
import { renderPrompt, type PromptCard } from "./prompt";
import { activityForTool, isSearchTool, type Activity, type OneShot } from "./state";

/** Default bubble width while it sizes itself to its content. */
const AUTO_WIDTH = 306;

/** Clawd's Brain, in his window. `only`/`unless` check his current activity there. */
const brain = {
  set: (a: Activity, cond: { only?: Activity; unless?: Activity } = {}) => sendBrain({ op: "set", a, ...cond }),
  play: (s: OneShot) => sendBrain({ op: "play", s }),
  stopTalking: () => sendBrain({ op: "stopTalking" }),
  /** Text is streaming. Throttled: Clawd keeps talking for 700ms after each one anyway. */
  talk() {
    const now = Date.now();
    if (now - lastTalk < 150) return;
    lastTalk = now;
    sendBrain({ op: "talk" });
  },
};
let lastTalk = 0;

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
 * `/model [name]`, `/effort [level]`, `/workspace [path]`, `/resume`, `/clear` and
 * `/remote-control` are handled here instead of being sent to Claude. Settings changes are
 * announced by the "settings" event, which tray changes trigger too.
 */
function localCommand(text: string): boolean {
  if (/^\/clear\s*$/i.test(text)) {
    newChat();
    return true;
  }
  if (/^\/(remote-control|rc)\s*$/i.test(text)) {
    chat.system(text);
    remoteControl();
    return true;
  }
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

/** Starts a fresh conversation (⟲ button, `/clear`). */
function newChat() {
  api.newSession();
  closePending("New chat");
  chat.clear();
  brain.set("idle");
  brain.play("wave");
}

/**
 * Remote Control needs an interactive Claude Code, so Rust opens one in a terminal that resumes
 * this conversation; it shows the link for claude.ai/code and the Claude app.
 */
async function remoteControl() {
  try {
    await api.remoteControl();
    chat.system(
      "Opened a terminal with this conversation and Remote Control on. Continue it from claude.ai/code " +
        "or the Claude app.\nClose that terminal before chatting here again (then /resume picks up the latest).",
    );
    brain.play("happy");
  } catch (e) {
    chat.system(String(e), true);
  }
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

// --- permission / question cards ---
const pending = new Map<string, PromptCard>();

function closePending(note: string) {
  pending.forEach((c) => c.close(note));
  pending.clear();
}

function ask(req: PermissionRequest) {
  // shown, not focused: a card popping up must not pull the user out of a game
  api.showChat(false);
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
}

const chat = new Chat({
  send: (text, files) => {
    if (!files.length && localCommand(text)) return;
    listening = false;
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
  reset: newChat,
  hide: () => api.closeChat(),
  reveal: () => api.showChat(false),
  cycleMode: () => {
    if (!settings) return;
    const ids = settings.permission_modes.map((m) => m.id);
    api.setPermissionMode(ids[(ids.indexOf(settings.permission_mode) + 1) % ids.length]).catch((e) => chat.system(String(e), true));
  },
  pickWorkspace: () => api.pickWorkspace(),
  setWorkspace: (path) => api.setWorkspace(path).catch((e) => chat.system(String(e), true)),
  drag: (phase, dx = 0, dy = 0) => {
    if (phase === "start") sendBrain({ op: "drag" });
    api.chatDrag(phase, dx, dy);
  },
  resize: (w, h, done) => {
    pendingSize = [w, h, done || (pendingSize?.[2] ?? false)];
    if (!resizing) flushResize();
  },
});

/** Resize calls run one at a time, always with the latest size; the bubble follows the window. */
let pendingSize: [number, number, boolean] | null = null;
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

api.getSettings().then((s) => {
  applySettings(s, false);
  chat.setSize(s.chat_size);
  s.notices.forEach((n) => chat.system(n, true));
  // Until the user resizes it, the window takes the bubble's natural size (it starts small and
  // grows with the conversation up to the default maximum).
  new ResizeObserver(() => {
    if (chat.autoSized) api.resizeChat(AUTO_WIDTH, Math.ceil(chat.bubble.offsetHeight), false);
  }).observe(chat.bubble);
});
onSettings((s) => applySettings(s, true));
api.chatLayout().then((l) => l && chat.setLayout(l));
onChatLayout((l) => chat.setLayout(l));
onChatOpened((focus) => {
  // opened by the user (click on Clawd, tray): Clawd says hi
  if (focus && !chat.busy) brain.play("wave");
});
onChatFocus(() => chat.input.focus());
onAttach((paths) => chat.attach(paths));

function fail(message: string) {
  closePending("Interrupted");
  api.showChat(false);
  chat.system(message, true);
  chat.setBusy(false);
  brain.stopTalking();
  brain.set("idle");
  brain.play("error");
}

function handle(e: ClawdEvent) {
  switch (e.kind) {
    case "thinking":
      brain.set("thinking", { unless: "talking" });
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
      if (!pending.size) brain.set("thinking", { only: "asking" });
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
  }
});

let listening = false;
chat.input.addEventListener("input", () => {
  if (chat.busy) return;
  const typing = !!chat.input.value.trim();
  if (typing === listening) return;
  listening = typing;
  brain.set(typing ? "listening" : "idle");
});
chat.input.addEventListener("blur", () => {
  listening = false;
  if (!chat.busy) brain.set("idle", { only: "listening" });
});

// Over a fullscreen game the chat captures keystrokes instead of taking the focus (capture.rs)
onCapture((c) => {
  chat.setCapture(c.active);
  if (c.error) chat.system(c.error, true);
  if (!c.active) {
    listening = false;
    if (!chat.busy) brain.set("idle", { only: "listening" });
  }
});
onCaptureKey((k) => chat.captureKey(k));

// files dropped onto the chat get attached to the next message
getCurrentWebview().onDragDropEvent(({ payload }) => {
  if (payload.type === "enter") brain.play("surprised");
  if (payload.type === "drop" && payload.paths.length) chat.attach(payload.paths);
});

// WebView2's browser menu (back, refresh, print, …) makes no sense here
document.addEventListener("contextmenu", (e) => e.preventDefault());
if (!import.meta.env.DEV) {
  window.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === "f5" || ((e.ctrlKey || e.metaKey) && ["r", "p", "s", "u", "f"].includes(k))) e.preventDefault();
  });
}
