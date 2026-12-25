// The chat window: conversation, permission cards, local commands. Clawd's animations live in
// his own window (main.ts); `brain` below forwards to it.
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Agents } from "./agents";
import { applyAppearance, fontKey, initAppearance } from "./appearance";
import { Chat } from "./chat";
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
  type Theme,
} from "./events";
import { escape } from "./markdown";
import { Menu } from "./menu";
import { renderPrompt, type PromptCard } from "./prompt";
import { activityForTool, isSearchTool, type Activity, type OneShot } from "./state";
import { closeSettingsMenu, initSettingsMenu, updateSettingsMenu } from "./settings-menu";
import { Limits } from "./usage";

/** Default bubble width while it sizes itself to its content. */
const AUTO_WIDTH = 306;

/** Clawd's Brain, in his window. `only`/`unless` check his current activity there. */
const brain = {
  set(a: Activity, cond: { only?: Activity; unless?: Activity } = {}) {
    lastSet = cond.only || cond.unless ? null : a;
    sendBrain({ op: "set", a, ...cond });
  },
  play: (s: OneShot) => sendBrain({ op: "play", s }),
  stopTalking: () => sendBrain({ op: "stopTalking" }),
  /** Text is streaming. Throttled: Clawd keeps talking for 700ms after each one anyway. */
  talk() {
    const now = Date.now();
    if (now - lastTalk < 150) return;
    lastTalk = now;
    lastSet = null;
    sendBrain({ op: "talk" });
  },
};
let lastTalk = 0;
/** The activity Clawd is known to have; null after commands that may or may not change it. */
let lastSet: Activity | null = null;

const TOOL_LABEL: Partial<Record<Activity, string>> = {
  reading: "reading…",
  looking: "looking around…",
  delegating: "starting an agent…",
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
  looking: ["search", "searches"],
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

const toolUnit = (name: string): [string, string] =>
  /^(Agent|Task)$/.test(name) ? ["agent", "agents"] : (TOOL_UNIT[activityForTool(name)] ?? ["step", "steps"]);

/** "ctrl+shift+c" -> "Ctrl+Shift+C" */
const keys = (shortcut: string) => shortcut.replace(/(^|[+\s])(\w)/g, (_, sep, c) => sep + c.toUpperCase()) || "off";

const help = (s: Settings) => `**Commands**
- **/clear**: new chat
- **/resume** [number]: list or continue saved chats
- **/model** [name]: show or switch the model
- **/effort** [level]: show or switch the effort
- **/workspace** [path]: show or switch the folder
- **/theme** [light|dark]: show or switch the theme
- **/remote-control**: continue in the Claude app
- Other / commands go to Claude Code

**Keys**
- **Enter**: send, **Shift+Enter**: new line
- **↑ ↓**: earlier messages
- **Ctrl+V**: paste text or an image
- **Ctrl +**, **-**, **0**: text size
- **Esc**: close a menu or agent, else hide the chat

**From anywhere** (can be changed in the config)
- **${keys(s.chat_shortcut)}**: show, focus or hide the chat
- **${keys(s.toggle_shortcut)}**: show or hide Clawd`;

const currentModel = (s: Settings) =>
  s.models.find((m) => m.value === s.model) ?? s.models.find((m) => m.label === s.model_label);
const describe = (s: Settings) =>
  `model: ${s.model_label}` + (currentModel(s)?.efforts.length === 0 ? "" : ` · effort: ${s.effort}`);
const modeLabel = (s: Settings) => s.permission_modes.find((m) => m.id === s.permission_mode)?.label ?? s.permission_mode;

/** What `/model <arg>` means: a model's value, or its label however it is spaced ("opus 5.5"). */
function findModel(s: Settings, arg: string): string | null {
  const plain = (x: string) => x.toLowerCase().replace(/^claude[\s-]+/, "").replace(/[\s-]+/g, "");
  const m = s.models.find((m) => m.value.toLowerCase() === arg.toLowerCase()) ?? s.models.find((m) => plain(m.label) === plain(arg));
  // anything else may be a full model name the list doesn't have
  return m?.value ?? (/\s/.test(arg) ? null : arg);
}

async function modelOrEffort(cmd: "model" | "effort", arg?: string) {
  const s = await api.getSettings();
  const current = currentModel(s);
  if (cmd === "model") {
    if (arg) {
      const value = findModel(s, arg);
      if (!value) return chat.system(`No model "${arg}". Type /model to list them.`, true);
      await api.setModel(value);
    } else {
      const list = s.models.map((m) => `- **${m.label}** (${m.value})${m === current ? " ✓" : ""}`);
      chat.note(`${describe(s)}\n\nUse /model with a name from this list, or a full model name:\n${list.join("\n")}`);
    }
  } else if (arg) await api.setEffort(arg);
  else {
    const efforts = current?.efforts ?? s.efforts;
    chat.system(`${describe(s)}\n${efforts.length ? `effort options: ${efforts.join(", ")}` : "this model has no effort setting"}`);
  }
}

/**
 * `/model [name]`, `/effort [level]`, `/workspace [path]`, `/theme [light|dark]`, `/resume`,
 * `/clear`, `/help` and `/remote-control` are handled here instead of being sent to Claude. Settings changes are
 * announced by the "settings" event, which tray changes trigger too.
 */
function localCommand(text: string): boolean {
  if (/^\/clear\s*$/i.test(text)) {
    newChat();
    return true;
  }
  if (/^\/help\s*$/i.test(text)) {
    chat.system(text);
    api.getSettings().then((s) => chat.note(help(s)));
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
  const th = text.match(/^\/theme(?:\s+(\S+))?\s*$/i);
  if (th) {
    chat.system(text);
    const theme = th[1]?.toLowerCase();
    if (!theme) chat.system(`theme: ${settings?.theme ?? "light"}\ntheme options: light, dark`);
    else if (theme !== "light" && theme !== "dark") chat.system(`No theme "${theme}". Options: light, dark`, true);
    else api.setTheme(theme satisfies Theme).catch((e) => chat.system(String(e), true));
    return true;
  }
  const m = text.match(/^\/(model|effort)(?:\s+(.+?))?\s*$/i);
  if (!m) return false;
  chat.system(text);
  modelOrEffort(m[1].toLowerCase() as "model" | "effort", m[2]).catch((e) => chat.system(String(e), true));
  return true;
}

/** Starts a fresh conversation (⟲ button, `/clear`). */
function newChat() {
  api.newSession();
  cleared();
}

/** The conversation was dropped, here or from the tray. */
function cleared() {
  live = false;
  closePending("New chat");
  agents.clear();
  chat.clear();
  brain.set("idle");
  brain.play("wave");
}

/**
 * Whether a Claude Code process may be talking to us: from a sent message until it is killed.
 * Turns can start without a message, so a straggler event from a killed process would otherwise
 * look like one and leave the chat busy forever.
 */
let live = false;

/** Something new in the main chat needs to be seen: nothing may cover it. */
function showMainChat() {
  Menu.closeAll();
  closeSettingsMenu();
  agents.closeDetail();
}

/** Nothing is being answered: idle, unless background agents or open cards say otherwise. */
function rest() {
  if (chat.busy) return;
  if (pending.size) {
    if (lastSet !== "asking") brain.set("asking");
    return chat.setStatus("waiting for you…");
  }
  const n = agents.running;
  const a = n ? agents.activity : "idle";
  // setting idle again also keeps him awake
  if (!listening && (a === "idle" || a !== lastSet)) brain.set(a);
  chat.setStatus(n ? `${n} ${n === 1 ? "agent" : "agents"} working…` : "");
}

/**
 * Remote Control needs an interactive Claude Code, so Rust opens one in a terminal that resumes
 * this conversation; it shows the link for claude.ai/code and the Claude app.
 */
async function remoteControl() {
  try {
    await api.remoteControl();
    chat.system(
      "Opened a terminal with this chat and Remote Control on. Continue it from claude.ai/code " +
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

/** The list last shown: `/resume 2` means its second entry, even if the order changed since. */
let shownSessions: SessionInfo[] | null = null;

/** `/resume` lists this workspace's saved conversations; `/resume <n|id>` picks one. */
async function resumeCommand(arg?: string) {
  const [list, current] = await Promise.all([api.listSessions(), api.currentSession()]);
  if (!list.length) return chat.system("No saved chats in this workspace yet.");
  if (arg) {
    const n = Number(arg);
    const s = Number.isInteger(n) && n >= 1 ? (shownSessions ?? list)[n - 1] : list.find((x) => x.id.startsWith(arg));
    if (!s) return chat.system(`No chat "${arg}". Type /resume to list them.`, true);
    return resume(s);
  }
  shownSessions = list;
  const card = document.createElement("div");
  card.className = "msg prompt";
  card.innerHTML = `<div class="ptitle">Resume a chat</div>`;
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

/** A saved chat is loading, which would end a turn started meanwhile: messages wait for it. */
let resuming: Promise<void> | null = null;
function resume(s: SessionInfo) {
  const p = loadSession(s).finally(() => {
    if (resuming === p) resuming = null;
  });
  return (resuming = p);
}

async function loadSession(s: SessionInfo) {
  try {
    const { history, chat_tokens } = await api.resumeSession(s.id);
    live = false;
    closePending("Resumed another chat");
    agents.clear();
    chat.history(history, chat_tokens);
    chat.system(`Resumed "${s.title}" (${ago(s.modified)}). Your next message continues it.`);
    brain.set("idle");
    brain.play("wave");
  } catch (e) {
    chat.system(String(e), true);
  }
}

let settings: Settings | null = null;
/** Problems already reported; each settings event repeats them. */
const shownNotices = new Set<string>();

/** Updates the toolbar chips; with `announce`, also reports what changed in the chat. */
function applySettings(s: Settings, announce: boolean) {
  const prev = settings;
  settings = s;
  chat.setMode(s.permission_mode, modeLabel(s));
  chat.setWorkspace(s.workspace, s.custom_workspace, s.recent_workspaces);
  document.documentElement.style.opacity = String(s.opacity);
  applyAppearance(s);
  updateSettingsMenu(s);
  chat.refit();
  fitHeight();
  for (const n of s.notices) {
    if (!shownNotices.has(n)) chat.system(n, true);
    shownNotices.add(n);
  }
  if (!announce || !prev) return;
  const notes: string[] = [];
  if (prev.model !== s.model || prev.effort !== s.effort) notes.push(describe(s));
  if (prev.permission_mode !== s.permission_mode) notes.push(`permissions: ${modeLabel(s)}`);
  if (prev.workspace !== s.workspace) {
    chat.breakMessage();
    shownSessions = null;
    if (!chat.busy && !agents.running) chat.setUsage(0, null);
    notes.push(`workspace: ${s.workspace}\n(new chat)`);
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
  holdOldest();
}

/** The oldest open card is the one to answer first. */
const holdOldest = () => chat.holdCard(pending.values().next().value?.el ?? null);

/** A card came, went or was uncovered, so the open ones may have moved under the pointer. */
const guardCards = () => pending.forEach((c) => c.guard());

function ask(req: PermissionRequest) {
  // shown, not focused: a card popping up must not pull the user out of a game
  api.showChat(false);
  showMainChat();
  brain.stopTalking();
  brain.set("asking");
  chat.setStatus("waiting for you…");
  const card = renderPrompt(req, (response, summary) => {
    pending.delete(req.request_id);
    guardCards();
    holdOldest();
    // the answer sets things going again: follow them
    if (!pending.size) chat.scrollToBottom();
    api.respondPermission(req.request_id, response).catch((e) => fail(String(e)));
    // approving a plan picks the next mode; keep config (and the chip) in sync with Claude Code
    const setMode = response.behavior === "allow" &&
      (response.updatedPermissions as { type: string; mode?: string }[] | undefined)?.find((p) => p.type === "setMode");
    if (setMode && setMode.mode) api.setPermissionMode(setMode.mode).catch((e) => chat.system(String(e), true));
    if (!pending.size && !chat.busy) rest();
    else if (!pending.size) {
      brain.set("thinking");
      chat.setStatus(`thinking… (${summary.toLowerCase()})`);
    }
  });
  pending.set(req.request_id, card);
  chat.card(card.el, true);
  guardCards();
}

function send(text: string, files: string[]) {
  if (resuming) return void resuming.then(() => send(text, files));
  showMainChat();
  if (!files.length && localCommand(text)) return;
  listening = false;
  live = true;
  chat.user(text, files);
  brain.set("thinking");
  chat.setStatus("thinking…");
  api.send(text, files).catch((e) => fail(String(e)));
}

const chat = new Chat({
  send,
  cancel: () => stop("stopped"),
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
  drag: (phase) => {
    if (phase === "start") sendBrain({ op: "drag" });
    api.chatDrag(phase);
  },
  resize: (w, h, done) => {
    pendingSize = [w, h, done || (pendingSize?.[2] ?? false)];
    if (!resizing) flushResize();
  },
});

/** Ends Claude Code, and with it the turn and all agents; the next message resumes the conversation. */
function stop(note: string) {
  api.cancel();
  live = false;
  closePending("Stopped");
  agents.stopAll();
  chat.system(note);
  chat.setBusy(false);
  rest();
}

const agents = new Agents({
  chip: document.getElementById("chip-agents") as HTMLButtonElement,
  menu: document.getElementById("agents-menu")!,
  view: document.getElementById("agents")!,
  bubble: chat.bubble,
  resized: () => fitHeight(),
  stop: () => stop("agents stopped"),
  focusChat: () => chat.input.focus(),
});
Menu.onOpen = closeSettingsMenu;
const limits = new Limits(document.getElementById("limits")!);
initAppearance();
initSettingsMenu();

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
    if (save) savedSize = [w, h];
  }
  resizing = false;
}

/** The size the user chose. Larger text or an agent's view can need more height than that. */
let savedSize: [number, number] | null = null;
function fitHeight() {
  if (!savedSize || resizing) return;
  const h = Math.max(savedSize[1], chat.minHeight());
  // not the measured height: that is less when the screen is too small for it
  if (h === parseFloat(chat.bubble.style.height)) return;
  pendingSize = [savedSize[0], h, false];
  flushResize();
}

// Text size changes show before their settings event arrives. The header's height follows the
// text size only, unlike its width, which also changes while the bubble is being resized.
const head = chat.bubble.querySelector<HTMLElement>(".bubble-head")!;
let headHeight = head.offsetHeight;
new ResizeObserver(() => {
  if (head.offsetHeight === headHeight) return;
  headHeight = head.offsetHeight;
  requestAnimationFrame(() => {
    chat.refit();
    fitHeight();
  });
}).observe(head);

api.getSettings().then((s) => {
  savedSize = s.chat_size;
  chat.setSize(s.chat_size);
  applySettings(s, false);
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
  guardCards();
  // opened by the user (click on Clawd, tray): Clawd says hi
  if (focus && !chat.busy) brain.play("wave");
});
onChatFocus(() => chat.input.focus());
onAttach((paths) => chat.attach(paths));

function fail(message: string) {
  if (!agents.running) closePending("Interrupted");
  showMainChat();
  api.showChat(false);
  chat.system(message, true);
  chat.setBusy(false);
  brain.stopTalking();
  rest();
  brain.play("error");
}

function handle(e: ClawdEvent) {
  if (e.kind === "limits") return limits.update(e);
  if (e.kind === "error" && !e.exited) {
    // Clawd's own trouble (tray actions); Claude Code may well be working on
    api.showChat(false);
    showMainChat();
    return chat.system(e.message, true);
  }
  if (!live) return;
  if (!chat.busy && (e.kind === "ready" || e.kind === "thinking" || e.kind === "text_delta" || e.kind === "tool_start")) {
    chat.autoTurn();
    chat.setStatus("thinking…");
    if (!pending.size) brain.set("thinking");
  }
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
      chat.tool(toolUnit(e.name), e.name);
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
      holdOldest();
      guardCards();
      if (!chat.busy) rest();
      else if (!pending.size) brain.set("thinking", { only: "asking" });
      break;
    case "done":
      // a background agent's question outlives the turn that started the agent
      if (!agents.running) closePending("Expired");
      brain.stopTalking();
      chat.setBusy(false);
      chat.breakMessage();
      if (e.usage) chat.setUsage(e.usage.chat_tokens, e.usage);
      if (e.is_error) return fail(e.result ?? "Claude Code reported an error");
      rest();
      if (!agents.running) brain.play("happy");
      break;
    case "agent_started":
    case "agent_text":
    case "agent_tool":
    case "agent_done":
      agents.handle(e);
      if (e.kind !== "agent_text") rest();
      break;
    case "error":
      live = false;
      agents.stopAll();
      fail(e.message);
      break;
    case "reset":
    case "ready":
      break;
  }
}

onClawd(handle);
onTray((a) => {
  if (a === "new_chat") cleared();
});

let listening = false;
function stopListening() {
  if (!listening) return;
  listening = false;
  rest();
}
chat.input.addEventListener("input", () => {
  if (chat.busy) return;
  const typing = !!chat.input.value.trim();
  if (typing === listening) return;
  listening = typing;
  if (typing) brain.set("listening");
  else rest();
});
chat.input.addEventListener("blur", () => {
  stopListening();
});

// Over a fullscreen game the chat captures keystrokes instead of taking the focus (capture.rs)
onCapture((c) => {
  chat.setCapture(c.active);
  if (c.error) chat.system(c.error, true);
  if (!c.active) {
    stopListening();
  }
});
onCaptureKey((k) => {
  if (k.kind === "key" && fontKey(k.key, k.ctrl)) return;
  chat.captureKey(k);
});

// Menus and the settings menu take their Esc first (capture phase)
window.addEventListener("keydown", (e) => {
  // keyCode 229: the Esc that ends a text composition
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  // held down, it must not go on to hide the chat
  if (e.repeat || Menu.closeAll() || agents.back()) return;
  api.closeChat();
});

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
