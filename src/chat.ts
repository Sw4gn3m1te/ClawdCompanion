const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function markdownLite(src: string): string {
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
  private current: { el: HTMLDivElement; text: string } | null = null;
  busy = false;

  constructor(handlers: { send: (t: string) => void; cancel: () => void; reset: () => void; visibility: (open: boolean) => void }) {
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
        $<HTMLFormElement>("form").requestSubmit();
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
    this.log.appendChild(el);
    this.log.scrollTop = this.log.scrollHeight;
    return el;
  }

  user(text: string) {
    this.add("user", escape(text));
    this.current = null;
    this.setBusy(true);
  }

  delta(text: string) {
    if (!this.current) this.current = { el: this.add("clawd", ""), text: "" };
    this.current.text += text;
    this.current.el.innerHTML = markdownLite(this.current.text);
    this.log.scrollTop = this.log.scrollHeight;
  }

  /** Text blocks separated by tool calls render as separate bubbles. */
  breakMessage() {
    this.current = null;
  }

  system(text: string, isError = false) {
    this.add(isError ? "sys err" : "sys", escape(text));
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
    this.setBusy(false);
  }
}
