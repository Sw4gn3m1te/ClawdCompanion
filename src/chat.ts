import { api, type CaptureKey, type ChatLayout, type Usage } from "./events";
import { guard } from "./guard";
import { escape, LiveMarkdown, markdown, replyCopyButton, wireContent } from "./markdown";
import { Menu } from "./menu";

const $ =<T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const MAX_LOG = 200;
const CHAT_MIN = [306, 120];
const CHAT_MAX = [900, 1000];
/** The log's height when empty (min-height + padding): the bubble can shrink back to its starting size. */
const LOG_MIN = 52;
const BASE_FONT = 13;
/** Text size relative to the default the pixel constants were made for. */
const textScale = () => (parseFloat(getComputedStyle(document.documentElement).fontSize) || BASE_FONT) / BASE_FONT;
/** How close to the bottom (px) still counts as "at the bottom" for following new output. */
const STICK_SLACK = 24;
const MAX_PASTE = 10 * 1024 * 1024;
/** Space around a card in the log (its padding). */
const CARD_MARGIN = 6;
const HISTORY_KEY = "clawd.history";
const MAX_HISTORY = 100;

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
  private current: { el: HTMLDivElement; md: LiveMarkdown } | null = null;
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
  /** Resumed from disk: Claude Code may not know what the conversation used before. */
  private resumed = false;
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
    /** Dragging the header moves Clawd (the chat follows him). */
    drag: (phase: "start" | "move" | "end") => void;
    /** The bubble is being resized by its corner grip; `done` on release. */
    resize: (w: number, h: number, done: boolean) => void;
  }) {
    // covers the agent view as well
    wireContent(this.bubble, (message) => this.system(message, true));
    this.initGrip(handlers.resize);
    this.initHeaderDrag(handlers.drag);
    this.log.addEventListener("scroll", () => {
      this.stick = this.log.scrollTop + this.log.clientHeight >= this.log.scrollHeight - STICK_SLACK;
      this.toBottom.classList.toggle("hidden", this.stick);
    });
    this.toBottom.addEventListener("click", () => {
      this.scrolled = true;
      this.scrollToBottom();
    });
    this.log.addEventListener("wheel", () => (this.scrolled = true), { passive: true });
    // on the log itself: its scrollbar
    this.log.addEventListener("pointerdown", (e) => (this.scrolled ||= e.target === this.log));
    this.log.addEventListener("keydown", (e) => {
      if (/^(Page|Arrow|Home|End|Tab)/.test(e.key)) this.scrolled = true;
    });
    this.log.addEventListener("click", (e) => {
      // more or less of the text: read on from the top
      if ((e.target as Element).closest(".pmore")) this.scrolled = false;
    });
    // a resized log keeps showing the latest output if it was
    new ResizeObserver(() => this.follow()).observe(this.log);
    this.modeChip.addEventListener("click", () => handlers.cycleMode());
    const wsMenu: Menu = new Menu(this.wsChip, $("ws-menu"), () => this.fillWsMenu(wsMenu, handlers));
    $<HTMLFormElement>("form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (this.busy) return handlers.cancel();
      if (this.pasting) {
        this.sendAfterPaste = true;
        return;
      }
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
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        // while busy the submit button means "stop"; Enter must never cancel by accident
        if (!this.busy) $<HTMLFormElement>("form").requestSubmit();
      } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && this.browseHistory(e.key === "ArrowUp" ? -1 : 1)) {
        e.preventDefault();
      }
    });
    this.input.addEventListener("input", () => this.autosize());
    this.input.addEventListener("paste", (e) => {
      const data = e.clipboardData;
      // copied from Word or Excel, text comes with a picture of itself
      if (!data || data.getData("text/plain")) return;
      const images = [...data.files].filter((f) => f.type.startsWith("image/"));
      if (!images.length) return;
      e.preventDefault();
      this.pasteImages(images);
    });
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

  /** Pasted images still being saved; a message sent meanwhile waits for them. */
  private pasting = 0;
  private sendAfterPaste = false;

  private async pasteImages(images: File[]) {
    this.pasting++;
    try {
      for (const f of images) {
        const ext = f.type.slice("image/".length);
        if (!/^(png|jpeg|gif|webp)$/.test(ext)) throw `Can't paste ${ext} images. Use png, jpg, gif or webp.`;
        if (f.size > MAX_PASTE) throw "This image is too big to paste (at most 10 MB).";
        const url = await new Promise<string>((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(r.result as string);
          r.onerror = () => reject("Couldn't read the pasted image.");
          r.readAsDataURL(f);
        });
        this.attach([await api.savePastedImage(url.slice(url.indexOf(",") + 1), ext)]);
      }
    } catch (e) {
      this.sendAfterPaste = false;
      this.system(String(e), true);
    }
    this.pasting--;
    if (this.pasting || !this.sendAfterPaste) return;
    this.sendAfterPaste = false;
    if (!this.busy) $<HTMLFormElement>("form").requestSubmit();
  }

  /** Scrolls to the newest output and follows it again. */
  scrollToBottom() {
    this.stick = true;
    this.toBottom.classList.add("hidden");
    this.log.scrollTop = this.log.scrollHeight;
  }

  /** Keeps the newest output in view, unless the user scrolled up to read something. */
  private follow() {
    if (this.held) {
      const below = this.log.scrollTop + this.log.clientHeight < this.log.scrollHeight - STICK_SLACK;
      this.toBottom.classList.toggle("hidden", !below);
    } else if (this.stick) this.log.scrollTop = this.log.scrollHeight;
    else this.toBottom.classList.remove("hidden");
  }

  private initHeaderDrag(drag: (phase: "start" | "move" | "end") => void) {
    const head = this.bubble.querySelector<HTMLDivElement>(".bubble-head")!;
    let dragging = false;
    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
      e.preventDefault();
      head.setPointerCapture(e.pointerId);
      dragging = true;
      drag("start");
    });
    head.addEventListener("pointermove", () => {
      if (dragging) drag("move");
    });
    const end = () => {
      if (dragging) drag("end");
      dragging = false;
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

  /** The number of tokens in the chat itself and, once known, what Claude Code processed for it. */
  setUsage(chatTokens: number, u: Usage | null) {
    const k = (n: number) => (n < 1000 ? String(n) : n < 100_000 ? (n / 1000).toFixed(1) + "k" : Math.round(n / 1000) + "k");
    this.tokens.textContent = chatTokens ? `~${k(chatTokens)} tok` : "";
    const lines = [`This chat: about ${chatTokens.toLocaleString()} tokens (messages, replies and tool results)`];
    if (u) {
      lines.push(
        "",
        "Processed in total, including Claude Code's own instructions and agents:",
        `New input: ${u.input_tokens.toLocaleString()} tokens`,
        `Output: ${u.output_tokens.toLocaleString()} tokens`,
        `Cached re-reads: ${u.cache_read_tokens.toLocaleString()} tokens`,
        `Cost: $${u.cost_usd.toFixed(4)}`,
      );
      if (this.resumed) lines.push("Usage before /resume may be missing");
    }
    this.tokens.title = chatTokens || u ? lines.join("\n") : "";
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

  private fillWsMenu(menu: Menu, h: { pickWorkspace: () => void; setWorkspace: (path: string | null) => void }) {
    const item = (label: string, title: string, run: () => void) => {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: label, title });
      b.setAttribute("role", "menuitem");
      b.addEventListener("click", () => {
        menu.close();
        run();
      });
      return b;
    };
    const recents = this.recentWorkspaces.filter((p) => p !== this.currentWorkspace);
    menu.el.replaceChildren(
      ...recents.map((p) => item(`📁 ${baseName(p)}`, p, () => h.setWorkspace(p))),
      ...(recents.length ? [Object.assign(document.createElement("hr"))] : []),
      item("Choose folder…", "Pick any folder", () => h.pickWorkspace()),
      item("Clawd's own folder", "Clawd's default workspace", () => h.setWorkspace(null)),
    );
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
      start = { x: e.screenX, y: e.screenY, w: r.width, h: r.height, sx, sy, minH: this.minHeight() };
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

  /**
   * Smallest usable bubble height: every fixed row plus an empty log (the size the chat starts at)
   * or the agent view replacing it. Summed up, since the rows can already overflow a small bubble.
   */
  minHeight() {
    const logWrap = this.log.parentElement!;
    const agentView = this.bubble.dataset.view === "agent" ? $("agents") : null;
    let h = this.bubble.offsetHeight - this.bubble.clientHeight + (agentView ? 0 : LOG_MIN);
    for (const el of this.bubble.children as Iterable<Element> as Iterable<HTMLElement>) {
      if (el === logWrap || getComputedStyle(el).position === "absolute") continue;
      h += el === agentView ? parseFloat(getComputedStyle(el).minHeight) : el.offsetHeight;
    }
    return Math.ceil(Math.max(CHAT_MIN[1], h));
  }

  /** The text size changed: re-measure what depends on it. */
  refit() {
    this.autosize();
    this.follow();
  }

  /** Bubble outer size in px; null means auto: default width, height from the content. */
  setSize(size: [number, number] | null) {
    this.autoSized = !size;
    this.bubble.style.width = size ? size[0] + "px" : "";
    this.bubble.style.height = size ? size[1] + "px" : "";
    // on a screen smaller than the chosen size the window is cut to fit, and the bubble with it
    this.bubble.style.maxHeight = size ? "calc(100vh - 2 * var(--pad))" : "";
    this.bubble.style.maxWidth = size ? "calc(100vw - 2 * var(--pad))" : "";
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
    this.input.style.height = Math.min(this.input.scrollHeight, 80 * textScale()) + "px";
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
    this.scrolled = true;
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
  history(entries: { role: "user" | "clawd"; text: string }[], chatTokens: number) {
    this.clear();
    this.resumed = true;
    this.setUsage(chatTokens, null);
    for (const e of entries) {
      if (e.role === "user") this.add("user", escape(e.text));
      else this.add("clawd", markdown(e.text)).append(replyCopyButton(() => e.text));
    }
  }

  delta(text: string) {
    if (!this.current) {
      const el = this.add("clawd", "");
      const copy = replyCopyButton(() => md.text);
      const md = new LiveMarkdown(el, copy, () => this.follow());
      el.append(copy);
      this.current = { el, md };
    }
    this.current.md.push(text);
  }

  /** Claude started a turn by himself (a background agent finished): busy, below what's there. */
  autoTurn() {
    this.current = null;
    this.summary = null;
    this.setBusy(true);
  }

  /** Text blocks separated by tool calls render as separate bubbles. */
  breakMessage() {
    this.current = null;
  }

  system(text: string, isError = false) {
    this.add(isError ? "sys err" : "sys", escape(text));
  }

  /** Something longer from the app itself, in Markdown. */
  note(md: string) {
    this.add("clawd", markdown(md));
  }

  /** Appends an interactive element to the log; `hold` for one that needs an answer (holdCard). */
  card(el: HTMLElement, hold = false) {
    this.current = null;
    // tools after the card start a new summary line below it, keeping the order readable
    this.summary = null;
    const following = this.stick;
    this.append(el);
    // an older card is waiting: it stays in view
    if (this.held) return;
    if (hold) this.holdCard(el, following);
    else if (following) this.showCard(el);
  }

  /** The card being kept in view until it is answered; new output doesn't scroll it away. */
  private held: HTMLElement | null = null;
  /** The user scrolled since the held card was shown: it isn't put back in place. */
  private scrolled = false;
  private heldSize = new ResizeObserver(() => {
    if (this.held && !this.scrolled) this.showCard(this.held);
  });

  /** Keeps `el` in view, also when it or the log changes its size; null lets go. */
  holdCard(el: HTMLElement | null, show = true) {
    if (el === this.held) return;
    this.heldSize.disconnect();
    this.held = el;
    if (!el) return this.follow();
    this.scrolled = !show;
    if (show) this.showCard(el);
    this.heldSize.observe(el);
    this.heldSize.observe(this.log);
  }

  /**
   * Scrolls to a card. One too tall for the log shows its top, and following stops: the way to
   * its buttons leads past everything they decide on.
   */
  private showCard(el: HTMLElement) {
    const { log } = this;
    if (el.offsetHeight + 2 * CARD_MARGIN > log.clientHeight) {
      this.stick = false;
      log.scrollTop += el.getBoundingClientRect().top - log.getBoundingClientRect().top - CARD_MARGIN;
      this.follow();
    } else if (el === log.lastElementChild) this.scrollToBottom();
    else el.scrollIntoView({ block: "nearest" });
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
    // a click on its way to Send must not stop a turn that just started by itself, or vice versa
    if (b !== this.busy) guard(this.sendBtn);
    this.busy = b;
    this.bubble.toggleAttribute("data-busy", b);
    this.sendBtn.textContent = b ? "■" : "➤";
    this.sendBtn.title = b ? "Stop" : "Send";
    if (!b) this.setStatus("");
  }

  clear() {
    this.log.innerHTML = "";
    this.scrollToBottom();
    this.current = null;
    this.summary = null;
    this.resumed = false;
    this.setUsage(0, null);
    this.setBusy(false);
  }
}
