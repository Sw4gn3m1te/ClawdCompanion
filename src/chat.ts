const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const MAX_LOG = 200;

export function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export function markdownLite(src: string): string {
  return src
    .split(/```[^\n]*\n?/)
    .map((part, i) => {
      if (i % 2 === 1) return `<pre>${escape(part.replace(/\n$/, ""))}</pre>`;
      return escape(part)
        .replace(/`([^`\n]+)`/g, "<code>$1</code>")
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
  private current: { el: HTMLDivElement; text: string } | null = null;
  busy = false;

  constructor(handlers: {
    send: (t: string) => void;
    cancel: () => void;
    reset: () => void;
    visibility: (open: boolean) => void;
    cycleMode: () => void;
    pickWorkspace: () => void;
  }) {
    this.modeChip.addEventListener("click", () => handlers.cycleMode());
    this.wsChip.addEventListener("click", () => handlers.pickWorkspace());
    $<HTMLFormElement>("form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (this.busy) return handlers.cancel();
      const t = this.input.value.trim();
      if (!t) return;
      this.input.value = "";
      this.autosize();
      handlers.send(t);
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        // while busy the submit button means "stop"; Enter must never cancel by accident
        if (!this.busy) $<HTMLFormElement>("form").requestSubmit();
      }
    });
    this.input.addEventListener("input", () => this.autosize());
    $("btn-new").addEventListener("click", () => handlers.reset());
    $("btn-close").addEventListener("click", () => {
      this.toggle(false);
      handlers.visibility(false);
    });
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

  user(text: string) {
    this.add("user", escape(text));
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

  setWorkspace(path: string, custom: boolean) {
    const name = custom ? (path.split(/[\\/]/).filter(Boolean).pop() ?? path) : "Clawd's folder";
    this.wsChip.textContent = `📁 ${name}`;
    this.wsChip.title = `Workspace: ${path} (click to choose a folder)`;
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
    this.setBusy(false);
  }
}
