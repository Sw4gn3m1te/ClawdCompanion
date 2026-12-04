import type { CaptureKey, ChatLayout, Usage } from "./events";

const $ =<T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const MAX_LOG = 200;
const COPY_BTN = `<button class="copy" type="button" title="Copy">⧉</button>`;
const CHAT_MIN = [306, 120];
const CHAT_MAX = [900, 1000];
/** The log's height when empty (min-height + padding): the bubble can shrink back to its starting size. */
const LOG_MIN = 52;
/** How close to the bottom (px) still counts as "at the bottom" for following new output. */
const STICK_SLACK = 24;
const HISTORY_KEY = "clawd.history";
const MAX_HISTORY = 100;

export function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

// caret movement in capture mode (no native editing without the focus)
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const prevChar = (v: string, i: number) => Math.max(0, i - (i >= 2 && isLow(v.charCodeAt(i - 1)) ? 2 : 1));
const nextChar = (v: string, i: number) => Math.min(v.length, i + (isLow(v.charCodeAt(i + 1)) ? 2 : 1));
function wordLeft(v: string, i: number) {
  while (i > 0 && /\s/.test(v[i - 1])) i--;
  while (i > 0 && !/\s/.test(v[i - 1])) i--;
  return i;
}
function wordRight(v: string, i: number) {
  while (i < v.length && !/\s/.test(v[i])) i++;
  while (i < v.length && /\s/.test(v[i])) i++;
  return i;
}
const lineStart = (v: string, i: number) => (i <= 0 ? 0 : v.lastIndexOf("\n", i - 1) + 1);
const lineEnd = (v: string, i: number) => (v.indexOf("\n", i) < 0 ? v.length : v.indexOf("\n", i));

export function markdownLite(src: string): string {
  return src
    .split(/```[^\n]*\n?/)
    .map((part, i) => {
      if (i % 2 === 1) return `<div class="code-block"><pre>${escape(part.replace(/\n$/, ""))}</pre>${COPY_BTN}</div>`;
      return escape(part)
        .replace(/`([^`\n]+)`/g, `<span class="code-wrap"><code>$1</code>${COPY_BTN}</span>`)
        .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
        .replace(/\n/g, "<br>");
    })
    .join("");
}

export class Chat {
  readonly bubble = $<HTMLDivElement>("bubble");
  readonly input = $<HTMLTextAreaElement>("input");
  private log = $<HTMLDivElement>("log");
  private toBottom = $<HTMLButtonElement>("to-bottom");
  /** Following new output; false once the user scrolls up, until they're back at the bottom. */
  private stick = true;
  private layout: ChatLayout = { side: "above", grip: "tl", tail: 250 };
  /** No size saved yet: the bubble takes its content's height, up to the default max. */
  autoSized = true;
  private status = $<HTMLSpanElement>("status");
  private sendBtn = $<HTMLButtonElement>("btn-send");
  private modeChip = $<HTMLButtonElement>("chip-mode");
  private wsChip = $<HTMLButtonElement>("chip-ws");
  private wsMenu = $<HTMLDivElement>("ws-menu");
  private current: { el: HTMLDivElement; text: string } | null = null;
  busy = false;
  /** Sent prompts, oldest first; `historyPos` indexes it while browsing with the arrow keys. */
  private sent: string[] = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
  private historyPos = -1;
  private draft = "";
  private recentWorkspaces: string[] = [];
  private currentWorkspace = "";
  private attachBox = $<HTMLDivElement>("attach");
  /** Dropped file paths waiting to go out with the next message. */
  private files: string[] = [];
  private tokens = $<HTMLSpanElement>("tokens");
  private usage = { input: 0, output: 0, cost: 0 };
  /** Capture mode: keystrokes arrive from Rust (capture.rs) while a fullscreen game keeps the focus. */
  capturing = false;
  private mirror = $<HTMLDivElement>("input-mirror");

  constructor(handlers: {
    send: (t: string, files: string[]) => void;
    cancel: () => void;
    reset: () => void;
    /** Close button: hide the chat window. */
    hide: () => void;
    /** Show the chat window (without taking the keyboard), e.g. when files get attached. */
    reveal: () => void;
    cycleMode: () => void;
    pickWorkspace: () => void;
    setWorkspace: (path: string | null) => void;
    /** Dragging the header moves Clawd (the chat follows him); `dx`/`dy` since the start, screen px. */
    drag: (phase: "start" | "move" | "end", dx?: number, dy?: number) => void;
    /** The bubble is being resized by its corner grip; `done` on release. */
    resize: (w: number, h: number, done: boolean) => void;
  }) {
    this.log.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button.copy");
      if (btn) this.copy(btn);
    });
    this.initGrip(handlers.resize);
    this.initHeaderDrag(handlers.drag);
    this.log.addEventListener("scroll", () => {
      this.stick = this.log.scrollTop + this.log.clientHeight >= this.log.scrollHeight - STICK_SLACK;
      this.toBottom.classList.toggle("hidden", this.stick);
    });
    this.toBottom.addEventListener("click", () => this.scrollToBottom());
    // a resized log keeps showing the latest output if it was
    new ResizeObserver(() => this.follow()).observe(this.log);
    this.modeChip.addEventListener("click", () => handlers.cycleMode());
    this.wsChip.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleWsMenu(handlers);
    });
    document.addEventListener("click", () => this.wsMenu.classList.add("hidden"));
    $<HTMLFormElement>("form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (this.busy) return handlers.cancel();
      const t = this.input.value.trim();
      const files = this.files;
      if (!t && !files.length) return;
      if (t) this.remember(t);
      this.input.value = "";
      this.autosize();
      this.files = [];
      this.renderAttachments();
      handlers.send(t, files);
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        // while busy the submit button means "stop"; Enter must never cancel by accident
        if (!this.busy) $<HTMLFormElement>("form").requestSubmit();
      } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && this.browseHistory(e.key === "ArrowUp" ? -1 : 1)) {
        e.preventDefault();
      }
    });
    this.input.addEventListener("input", () => this.autosize());
    $("btn-new").addEventListener("click", () => handlers.reset());
    $("btn-close").addEventListener("click", () => handlers.hide());
    this.reveal = handlers.reveal;
  }

  private reveal: () => void;

  attach(paths: string[]) {
    for (const p of paths) if (!this.files.includes(p)) this.files.push(p);
    this.renderAttachments();
    this.reveal();
  }

  /** Scrolls to the newest output and follows it again. */
  scrollToBottom() {
    this.stick = true;
    this.toBottom.classList.add("hidden");
    this.log.scrollTop = this.log.scrollHeight;
  }

  /** Keeps the newest output in view, unless the user scrolled up to read something. */
  private follow() {
    if (this.stick) this.log.scrollTop = this.log.scrollHeight;
    else this.toBottom.classList.remove("hidden");
  }

  private initHeaderDrag(drag: (phase: "start" | "move" | "end", dx?: number, dy?: number) => void) {
    const head = this.bubble.querySelector<HTMLDivElement>(".bubble-head")!;
    let start: { x: number; y: number } | null = null;
    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
      e.preventDefault();
      head.setPointerCapture(e.pointerId);
      start = { x: e.screenX, y: e.screenY };
      drag("start");
    });
    head.addEventListener("pointermove", (e) => {
      if (start) drag("move", e.screenX - start.x, e.screenY - start.y);
    });
    const end = () => {
      if (start) drag("end");
      start = null;
    };
    head.addEventListener("pointerup", end);
    head.addEventListener("pointercancel", end);
  }

  /** Where the window sits next to Clawd: puts the tail towards him and the grip away from him. */
  setLayout(l: ChatLayout) {
    this.layout = l;
    this.bubble.dataset.side = l.side;
    this.bubble.dataset.grip = l.grip;
    this.bubble.style.setProperty("--tail", l.tail + "px");
  }

  private renderAttachments() {
    this.attachBox.replaceChildren(
      ...this.files.map((p) => {
        const chip = Object.assign(document.createElement("span"), { className: "file", title: p, textContent: `📎 ${baseName(p)}` });
        const x = Object.assign(document.createElement("button"), { type: "button", textContent: "×", title: "Remove" });
        x.addEventListener("click", () => {
          this.files = this.files.filter((f) => f !== p);
          this.renderAttachments();
        });
        chip.append(x);
        return chip;
      }),
    );
    this.attachBox.classList.toggle("hidden", !this.files.length);
  }

  /** Adds one turn's usage to the header's running total for this conversation. */
  addUsage(u: Usage) {
    this.usage.input += u.input_tokens;
    this.usage.output += u.output_tokens;
    this.usage.cost += u.cost_usd;
    this.renderUsage();
  }

  private renderUsage() {
    const { input, output, cost } = this.usage;
    const k = (n: number) => (n < 1000 ? String(n) : n < 100_000 ? (n / 1000).toFixed(1) + "k" : Math.round(n / 1000) + "k");
    this.tokens.textContent = input + output ? `${k(input + output)} tok` : "";
    this.tokens.title = `This conversation: ${input.toLocaleString()} input · ${output.toLocaleString()} output tokens · $${cost.toFixed(4)}`;
  }

  private remember(t: string) {
    if (this.sent[this.sent.length - 1] !== t) this.sent.push(t);
    this.sent.splice(0, this.sent.length - MAX_HISTORY);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(this.sent));
    this.historyPos = -1;
  }

  /** Steps through sent prompts; only from the first/last line so multi-line editing keeps its arrows. */
  private browseHistory(dir: -1 | 1): boolean {
    const v = this.input.value;
    const caret = this.input.selectionStart;
    const onEdge = dir < 0 ? !v.slice(0, caret).includes("\n") : !v.slice(caret).includes("\n");
    if (!onEdge || !this.sent.length) return false;
    if (this.historyPos < 0) {
      if (dir > 0) return false;
      this.draft = v;
      this.historyPos = this.sent.length;
    }
    const next = this.historyPos + dir;
    if (next < 0) return true;
    this.historyPos = next >= this.sent.length ? -1 : next;
    this.input.value = this.historyPos < 0 ? this.draft : this.sent[this.historyPos];
    this.autosize();
    const end = this.input.value.length;
    this.input.setSelectionRange(end, end);
    return true;
  }

  private toggleWsMenu(h: { pickWorkspace: () => void; setWorkspace: (path: string | null) => void }) {
    if (!this.wsMenu.classList.contains("hidden")) return this.wsMenu.classList.add("hidden");
    const item = (label: string, title: string, run: () => void) => {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: label, title });
      b.addEventListener("click", run);
      return b;
    };
    const recents = this.recentWorkspaces.filter((p) => p !== this.currentWorkspace);
    this.wsMenu.replaceChildren(
      ...recents.map((p) => item(`📁 ${baseName(p)}`, p, () => h.setWorkspace(p))),
      ...(recents.length ? [Object.assign(document.createElement("hr"))] : []),
      item("Choose folder…", "Pick any folder", () => h.pickWorkspace()),
      item("Clawd's own folder", "Clawd's default workspace", () => h.setWorkspace(null)),
    );
    this.wsMenu.classList.remove("hidden");
  }

  private async copy(btn: HTMLButtonElement) {
    const text = btn.parentElement?.querySelector("pre, code")?.textContent ?? "";
    let ok = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      ok = false;
    }
    btn.textContent = ok ? "✓" : "✗";
    setTimeout(() => (btn.textContent = "⧉"), 1200);
  }

  private initGrip(resize: (w: number, h: number, done: boolean) => void) {
    const grip = $<HTMLDivElement>("grip");
    let start: { x: number; y: number; w: number; h: number; sx: number; sy: number; minH: number } | null = null;
    let last: [number, number] | null = null;
    const clamp = (v: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, v)));
    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const r = this.bubble.getBoundingClientRect();
      // the grip sits in the corner away from Clawd; dragging it outwards grows the bubble
      const sx = this.layout.grip.endsWith("l") ? -1 : 1;
      const sy = this.layout.grip.startsWith("t") ? -1 : 1;
      // smallest = everything but the log, plus an empty log: the size the chat starts at
      const logWrap = this.log.parentElement!;
      const minH = Math.max(CHAT_MIN[1], r.height - logWrap.getBoundingClientRect().height + LOG_MIN);
      start = { x: e.screenX, y: e.screenY, w: r.width, h: r.height, sx, sy, minH };
    });
    // screen coordinates: the window moves under the pointer while it grows
    grip.addEventListener("pointermove", (e) => {
      if (!start) return;
      last = [
        clamp(start.w + start.sx * (e.screenX - start.x), CHAT_MIN[0], CHAT_MAX[0]),
        clamp(start.h + start.sy * (e.screenY - start.y), start.minH, CHAT_MAX[1]),
      ];
      resize(...last, false);
    });
    const end = () => {
      if (start && last) resize(...last, true);
      start = last = null;
    };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }

  /** Bubble outer size in px; null means auto: default width, height from the content. */
  setSize(size: [number, number] | null) {
    this.autoSized = !size;
    this.bubble.style.width = size ? size[0] + "px" : "";
    this.bubble.style.height = size ? size[1] + "px" : "";
    this.bubble.style.maxHeight = size ? "none" : "";
  }

  /** Capture mode on/off: the mirror stands in for the textarea, which stays the source of truth. */
  setCapture(active: boolean) {
    this.capturing = active;
    this.bubble.classList.toggle("capturing", active);
    this.input.classList.toggle("hidden", active);
    this.mirror.classList.toggle("hidden", !active);
    if (active) {
      const end = this.input.value.length;
      this.input.setSelectionRange(end, end);
      this.renderMirror();
    } else this.autosize();
  }

  /** Applies a captured keystroke to the textarea, like the browser would if it had the focus. */
  captureKey(k: CaptureKey) {
    if (!this.capturing) return;
    const t = this.input;
    const v = t.value;
    const [s, e] = [t.selectionStart, t.selectionEnd];
    const back = t.selectionDirection === "backward";
    const caret = back ? s : e;
    const anchor = back ? e : s;
    const edit = (text: string, from: number, to: number) => {
      t.setRangeText(text, from, to, "end");
      this.edited();
    };
    const move = (pos: number, extend: boolean) => {
      pos = Math.max(0, Math.min(v.length, pos));
      if (extend) t.setSelectionRange(Math.min(anchor, pos), Math.max(anchor, pos), pos < anchor ? "backward" : "forward");
      else t.setSelectionRange(pos, pos);
      this.renderMirror();
    };
    if (k.kind === "insert") return edit(k.text.replace(/\r\n?/g, "\n"), s, e);
    const { key, shift, ctrl } = k;
    switch (key) {
      case "enter":
        if (shift) return edit("\n", s, e);
        // while busy the submit button means "stop"; Enter must never cancel by accident
        if (!this.busy) $<HTMLFormElement>("form").requestSubmit();
        return;
      case "backspace":
        if (s !== e) return edit("", s, e);
        return edit("", ctrl ? wordLeft(v, s) : prevChar(v, s), s);
      case "delete":
        if (s !== e) return edit("", s, e);
        return edit("", s, ctrl ? wordRight(v, s) : nextChar(v, s));
      case "left":
        if (s !== e && !shift) return move(s, false);
        return move(ctrl ? wordLeft(v, caret) : prevChar(v, caret), shift);
      case "right":
        if (s !== e && !shift) return move(e, false);
        return move(ctrl ? wordRight(v, caret) : nextChar(v, caret), shift);
      case "home":
        return move(ctrl ? 0 : lineStart(v, caret), shift);
      case "end":
        return move(ctrl ? v.length : lineEnd(v, caret), shift);
      case "up":
      case "down": {
        if (!shift && this.browseHistory(key === "up" ? -1 : 1)) return this.edited();
        const start = lineStart(v, caret);
        const col = caret - start;
        if (key === "up") {
          if (!start) return move(0, shift);
          const prev = lineStart(v, start - 1);
          return move(Math.min(prev + col, start - 1), shift);
        }
        const end = lineEnd(v, caret);
        if (end === v.length) return move(v.length, shift);
        return move(Math.min(end + 1 + col, lineEnd(v, end + 1)), shift);
      }
      case "select_all":
        t.setSelectionRange(0, v.length);
        return this.renderMirror();
    }
  }

  /** The textarea's value changed under capture: same follow-ups as typing into it. */
  private edited() {
    this.input.dispatchEvent(new Event("input"));
    this.renderMirror();
  }

  private renderMirror() {
    const t = this.input;
    const v = t.value;
    const [s, e] = [t.selectionStart, t.selectionEnd];
    const caret = Object.assign(document.createElement("span"), { className: "caret" });
    const m = this.mirror;
    if (!v) {
      const hint = Object.assign(document.createElement("span"), {
        className: "placeholder",
        textContent: "Type to Clawd · Enter sends · Esc back to the game",
      });
      m.replaceChildren(caret, hint);
    } else if (s === e) {
      m.replaceChildren(v.slice(0, s), caret, v.slice(s));
    } else {
      const sel = Object.assign(document.createElement("span"), { className: "sel", textContent: v.slice(s, e) });
      const mid = t.selectionDirection === "backward" ? [caret, sel] : [sel, caret];
      m.replaceChildren(v.slice(0, s), ...mid, v.slice(e));
    }
    // keep the caret in view
    if (caret.offsetTop < m.scrollTop) m.scrollTop = caret.offsetTop;
    else if (caret.offsetTop + caret.offsetHeight > m.scrollTop + m.clientHeight)
      m.scrollTop = caret.offsetTop + caret.offsetHeight - m.clientHeight;
  }

  private autosize() {
    this.input.style.height = "auto";
    this.input.style.height = Math.min(this.input.scrollHeight, 80) + "px";
  }

  private add(cls: string, html: string) {
    const el = document.createElement("div");
    el.className = `msg ${cls}`;
    el.innerHTML = html;
    this.append(el);
    return el;
  }

  /** Appends to the log, dropping the oldest entries beyond MAX_LOG (the full session lives on disk). */
  private append(el: HTMLElement) {
    this.log.appendChild(el);
    while (this.log.childElementCount > MAX_LOG) this.log.firstElementChild!.remove();
    this.follow();
  }

  user(text: string, files: string[] = []) {
    const names = files.map((f) => `<span class="file" title="${escape(f)}">📎 ${escape(baseName(f))}</span>`).join("");
    this.add("user", escape(text) + (names ? `<div class="files">${names}</div>` : ""));
    // your own message: back to the bottom, following the reply
    this.scrollToBottom();
    this.current = null;
    this.summary = null;
    this.setBusy(true);
  }

  /**
   * Reduced output: per turn, tool calls and the narration between them fold into one
   * collapsible line ("▸ read 2 files · 3 edits"); only the final answer stays visible.
   */
  private summary: { el: HTMLDivElement; head: HTMLDivElement; details: HTMLDivElement; counts: Map<string, number>; last: HTMLDivElement | null } | null = null;

  /** A tool started. `unit` is the counted noun (singular, plural), e.g. ["edit", "edits"]. */
  tool(unit: [string, string], line: string) {
    const s = this.ensureSummary();
    if (this.current) {
      this.current.el.className = "msg interim";
      s.details.append(this.current.el);
      this.current = null;
    }
    const key = unit.join("|");
    s.counts.set(key, (s.counts.get(key) ?? 0) + 1);
    s.last = Object.assign(document.createElement("div"), { className: "tline", textContent: line });
    s.details.append(s.last);
    while (s.details.childElementCount > MAX_LOG) s.details.firstElementChild!.remove();
    this.renderSummary();
  }

  /** The running tool's input arrived (command, file); refines its line. */
  toolDetail(line: string) {
    if (this.summary?.last) this.summary.last.textContent = line;
  }

  private ensureSummary() {
    if (this.summary) return this.summary;
    const el = document.createElement("div");
    el.className = "msg summary";
    const head = document.createElement("div");
    head.className = "shead";
    const details = document.createElement("div");
    details.className = "sdetails";
    head.addEventListener("click", () => el.classList.toggle("open"));
    el.append(head, details);
    this.append(el);
    this.summary = { el, head, details, counts: new Map(), last: null };
    return this.summary;
  }

  private renderSummary() {
    if (!this.summary) return;
    const parts = [...this.summary.counts].map(([key, n]) => {
      const [one, many] = key.split("|");
      return `${n} ${n === 1 ? one : many}`;
    });
    this.summary.head.textContent = parts.join(" · ");
    this.follow();
  }

  /** Shows a resumed conversation. */
  history(entries: { role: "user" | "clawd"; text: string }[]) {
    this.clear();
    for (const e of entries) this.add(e.role, e.role === "user" ? escape(e.text) : markdownLite(e.text));
  }

  private renderQueued = false;

  delta(text: string) {
    if (!this.current) this.current = { el: this.add("clawd", ""), text: "" };
    this.current.text += text;
    // re-render at most once per frame; per-token re-renders get slow on long replies
    if (this.renderQueued) return;
    this.renderQueued = true;
    const target = this.current;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      target.el.innerHTML = markdownLite(target.text);
      this.follow();
    });
  }

  /** Text blocks separated by tool calls render as separate bubbles. */
  breakMessage() {
    this.current = null;
  }

  system(text: string, isError = false) {
    this.add(isError ? "sys err" : "sys", escape(text));
  }

  /** Appends an interactive element (permission / question card) to the log. */
  card(el: HTMLElement) {
    this.current = null;
    // tools after the card start a new summary line below it, keeping the order readable
    this.summary = null;
    this.append(el);
  }

  setMode(id: string, label: string) {
    const icon: Record<string, string> = { default: "✋", acceptEdits: "⏵⏵", auto: "⚡", plan: "⏸" };
    this.modeChip.textContent = `${icon[id] ?? "•"} ${label}`;
    this.modeChip.dataset.mode = id;
    this.modeChip.title = `Permissions: ${label} (click to switch)`;
  }

  setWorkspace(path: string, custom: boolean, recents: string[]) {
    this.currentWorkspace = path;
    this.recentWorkspaces = recents;
    const name = custom ? baseName(path) : "Clawd's folder";
    this.wsChip.textContent = `📁 ${name}`;
    this.wsChip.title = `Workspace: ${path} (click to switch)`;
  }

  setStatus(s: string) {
    this.status.textContent = s;
  }

  setBusy(b: boolean) {
    this.busy = b;
    this.sendBtn.textContent = b ? "■" : "➤";
    this.sendBtn.title = b ? "Stop" : "Send";
    if (!b) this.setStatus("");
  }

  clear() {
    this.log.innerHTML = "";
    this.scrollToBottom();
    this.current = null;
    this.summary = null;
    this.usage = { input: 0, output: 0, cost: 0 };
    this.renderUsage();
    this.setBusy(false);
  }
}
