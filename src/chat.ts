import type { Usage } from "./events";

const $ =<T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const MAX_LOG = 200;
const COPY_BTN = `<button class="copy" type="button" title="Copy">⧉</button>`;
const CHAT_MIN = [306, 306];
const CHAT_MAX = [900, 1000];
const HISTORY_KEY = "clawd.history";
const MAX_HISTORY = 100;

export function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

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

  constructor(handlers: {
    send: (t: string, files: string[]) => void;
    cancel: () => void;
    reset: () => void;
    visibility: (open: boolean) => void;
    cycleMode: () => void;
    pickWorkspace: () => void;
    setWorkspace: (path: string | null) => void;
    /** Mouse down on the header: move the whole window. */
    drag: () => void;
    /** The bubble is being resized by its corner grip; `done` on release. */
    resize: (w: number, h: number, done: boolean) => void;
  }) {
    this.log.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button.copy");
      if (btn) this.copy(btn);
    });
    this.initGrip(handlers.resize);
    this.modeChip.addEventListener("click", () => handlers.cycleMode());
    this.wsChip.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleWsMenu(handlers);
    });
    document.addEventListener("click", () => this.wsMenu.classList.add("hidden"));
    this.bubble.querySelector(".bubble-head")!.addEventListener("mousedown", (e) => {
      const me = e as MouseEvent;
      if (me.button !== 0 || (me.target as HTMLElement).closest("button")) return;
      me.preventDefault();
      handlers.drag();
    });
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
    $("btn-close").addEventListener("click", () => {
      this.toggle(false);
      handlers.visibility(false);
    });
  }

  attach(paths: string[]) {
    for (const p of paths) if (!this.files.includes(p)) this.files.push(p);
    this.renderAttachments();
    this.toggle(true);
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
    let start: { x: number; y: number; w: number; h: number } | null = null;
    let last: [number, number] | null = null;
    const clamp = (v: number, i: number) => Math.round(Math.min(CHAT_MAX[i], Math.max(CHAT_MIN[i], v)));
    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const r = this.bubble.getBoundingClientRect();
      start = { x: e.screenX, y: e.screenY, w: r.width, h: r.height };
    });
    // screen coordinates: the window moves under the pointer while it grows up/left
    grip.addEventListener("pointermove", (e) => {
      if (!start) return;
      last = [clamp(start.w + start.x - e.screenX, 0), clamp(start.h + start.y - e.screenY, 1)];
      resize(...last, false);
    });
    const end = () => {
      if (start && last) resize(...last, true);
      start = last = null;
    };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }

  /** Bubble outer size in px; null restores the stylesheet default. */
  setSize(size: [number, number] | null) {
    this.bubble.style.width = size ? size[0] + "px" : "";
    this.bubble.style.height = size ? size[1] + "px" : "";
    this.bubble.style.maxHeight = size ? "none" : "";
  }

  get open() {
    return !this.bubble.classList.contains("hidden");
  }

  toggle(force?: boolean) {
    const show = force ?? !this.open;
    this.bubble.classList.toggle("hidden", !show);
    if (show) this.input.focus();
    return show;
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
    this.log.scrollTop = this.log.scrollHeight;
  }

  user(text: string, files: string[] = []) {
    const names = files.map((f) => `<span class="file" title="${escape(f)}">📎 ${escape(baseName(f))}</span>`).join("");
    this.add("user", escape(text) + (names ? `<div class="files">${names}</div>` : ""));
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
    this.log.scrollTop = this.log.scrollHeight;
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
      this.log.scrollTop = this.log.scrollHeight;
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
    this.current = null;
    this.summary = null;
    this.usage = { input: 0, output: 0, cost: 0 };
    this.renderUsage();
    this.setBusy(false);
  }
}
