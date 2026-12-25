// Subagents of this conversation: a menu in the toolbar to switch between the main chat and the
// agents, and a view with an agent's transcript, which takes the log's place while open.
import type { AgentStatus, ClawdEvent, ToolInfo } from "./events";
import { escape, markdown } from "./markdown";
import { Menu } from "./menu";
import "./agents.css";

/** Transcript entries kept per agent. */
const MAX_ENTRIES = 300;
const STICK_SLACK = 24;
/** Tools that change something, unlike reading and searching. */
const CHANGING_TOOL = /^(Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell)$/;

type Entry = { text: string } | { tool: string; changes: boolean };
type Status = "running" | AgentStatus;

interface Agent {
  id: string;
  description: string;
  type: string;
  prompt: string;
  status: Status;
  /** Has used a changing tool since it (re)started. */
  building: boolean;
  started: number;
  durationMs: number;
  tokens: number;
  toolUses: number;
  result: string;
  entries: Entry[];
  row: HTMLButtonElement;
}

const STATUS: Record<Status, { icon: string; label: string }> = {
  running: { icon: "●", label: "running" },
  completed: { icon: "✓", label: "done" },
  failed: { icon: "✗", label: "failed" },
  stopped: { icon: "■", label: "stopped" },
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, textContent = ""): HTMLElementTagNameMap[K] {
  return Object.assign(document.createElement(tag), { className, textContent });
}

function duration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

const elapsed = (a: Agent) => duration(a.status === "running" ? Date.now() - a.started : a.durationMs);

function toolLine(name: string, d: ToolInfo) {
  const what = d.command ?? d.file_path?.split(/[\\/]/).pop();
  return what ? `${name}  ${what.replace(/\s+/g, " ")}` : name;
}

function entryEl(e: Entry) {
  if ("tool" in e) return Object.assign(el("div", "tline", e.tool), { title: e.tool });
  const d = el("div", "msg clawd");
  d.innerHTML = markdown(e.text);
  return d;
}

export class Agents {
  private agents: Agent[] = [];
  private byTool = new Map<string, Agent>();
  /** Transcript lines that arrived before their agent's agent_started, by tool_use_id. */
  private early = new Map<string, Entry[]>();
  private timer: number | undefined;

  private menu: Menu;
  private main = el("button", "agent-row");
  private list = el("div", "agents-list");
  private stopItem = el("button", "agents-stop", "■ Stop all agents");
  private chipLabel = el("span", "agents-label");
  private open: { agent: Agent; meta: HTMLElement; body: HTMLElement; log: HTMLElement; result: HTMLElement; stick: boolean } | null = null;

  constructor(
    private ui: {
      chip: HTMLButtonElement;
      menu: HTMLElement;
      view: HTMLElement;
      bubble: HTMLElement;
      /** The view opened or closed: the space the bubble needs changed. */
      resized: () => void;
      stop: () => void;
      /** Back in the main chat: the keyboard goes to its input. */
      focusChat: () => void;
    },
  ) {
    this.menu = new Menu(ui.chip, ui.menu);
    ui.chip.replaceChildren(el("span", "agents-dot", "●"), this.chipLabel);
    this.main.append(el("span", "agent-icon"), el("span", "agent-desc", "Clawd (main chat)"));
    this.main.addEventListener("click", () => {
      this.menu.close();
      this.closeDetail();
      ui.focusChat();
    });
    this.stopItem.title = "Stop all running agents. The chat is kept.";
    this.stopItem.addEventListener("click", () => {
      this.menu.close(true);
      ui.stop();
    });
    for (const b of [this.main, this.stopItem]) b.type = "button";
    this.main.setAttribute("role", "menuitemradio");
    this.stopItem.setAttribute("role", "menuitem");
    ui.menu.replaceChildren(this.main, this.list, this.stopItem);
    this.render();
  }

  get running() {
    return this.agents.filter((a) => a.status === "running").length;
  }

  /** What Clawd shows while agents run: building something, or only gathering. */
  get activity() {
    return this.agents.some((a) => a.status === "running" && a.building) ? "constructing" : "delegating";
  }

  handle(e: ClawdEvent) {
    switch (e.kind) {
      case "agent_started":
        return this.start(e);
      case "agent_text":
        return this.log(e.tool_use_id, { text: e.text });
      case "agent_tool":
        return this.log(e.tool_use_id, { tool: toolLine(e.name, e.detail), changes: CHANGING_TOOL.test(e.name) });
      case "agent_done": {
        const a = this.byTool.get(e.tool_use_id) ?? this.agents.find((x) => x.id === e.id);
        if (a) this.finish(a, e.status, e.summary, e);
      }
    }
  }

  private start(e: Extract<ClawdEvent, { kind: "agent_started" }>) {
    // a finished agent that gets another message starts again under the same id; its earlier
    // result joins the transcript
    let a = this.agents.find((x) => x.id === e.id);
    if (a) {
      const result = a.result;
      a.status = "running";
      a.building = false;
      a.started = Date.now();
      a.result = "";
      this.byTool.set(e.tool_use_id, a);
      if (result) this.log(e.tool_use_id, { text: result });
      this.log(e.tool_use_id, { text: `**Follow-up:** ${e.prompt}` });
    } else {
      const row = el("button", "agent-row");
      row.type = "button";
      row.append(el("span", "agent-icon"), el("span", "agent-desc", e.description || e.agent_type), el("span", "agent-time"));
      row.setAttribute("role", "menuitemradio");
      a = {
        id: e.id,
        description: e.description || e.agent_type,
        type: e.agent_type,
        prompt: e.prompt,
        status: "running",
        building: false,
        started: Date.now(),
        durationMs: 0,
        tokens: 0,
        toolUses: 0,
        result: "",
        entries: [],
        row,
      };
      const agent = a;
      row.addEventListener("click", () => {
        this.menu.close();
        this.showDetail(agent);
      });
      this.agents.push(a);
      this.list.prepend(row);
    }
    this.byTool.set(e.tool_use_id, a);
    this.early.get(e.tool_use_id)?.forEach((x) => this.log(e.tool_use_id, x));
    this.early.delete(e.tool_use_id);
    if (this.open?.agent === a) this.renderResult();
    this.timer ??= window.setInterval(() => this.render(), 1000);
    this.render();
  }

  private log(toolUseId: string, entry: Entry) {
    const a = this.byTool.get(toolUseId);
    if (!a) {
      const q = this.early.get(toolUseId) ?? [];
      this.early.set(toolUseId, [...q, entry].slice(-MAX_ENTRIES));
      return;
    }
    a.entries.push(entry);
    // the final count arrives with agent_done
    if ("tool" in entry) {
      a.toolUses++;
      a.building ||= entry.changes;
    }
    const drop = a.entries.length > MAX_ENTRIES;
    if (drop) a.entries.shift();
    if (this.open?.agent !== a) return;
    const { log } = this.open;
    log.append(entryEl(entry));
    if (drop) log.firstElementChild?.remove();
    this.renderMeta();
    this.follow();
  }

  private finish(a: Agent, status: AgentStatus, summary: string, totals?: { tokens: number; tool_uses: number; duration_ms: number }) {
    a.status = status;
    a.result = summary;
    a.durationMs = totals?.duration_ms || Date.now() - a.started;
    a.tokens = totals?.tokens || a.tokens;
    a.toolUses = totals?.tool_uses || a.toolUses;
    // the result repeats the agent's last message
    const last = a.entries[a.entries.length - 1];
    const repeated = !!last && "text" in last && last.text.trim() === summary.trim();
    if (repeated) a.entries.pop();
    if (this.open?.agent === a) {
      if (repeated) this.open.log.lastElementChild?.remove();
      this.renderResult();
      this.follow();
    }
    this.render();
  }

  /** Claude Code is gone, and its agents with it. */
  stopAll() {
    for (const a of this.agents) if (a.status === "running") this.finish(a, "stopped", "");
  }

  clear() {
    this.menu.close();
    this.closeDetail();
    this.agents = [];
    this.byTool.clear();
    this.early.clear();
    this.list.replaceChildren();
    this.render();
  }

  /** "2 agents running · 1 done" */
  private summary() {
    const n = (s: Status) => this.agents.filter((a) => a.status === s).length;
    const running = n("running");
    const parts = (["completed", "failed", "stopped"] as const).filter(n).map((s) => `${n(s)} ${STATUS[s].label}`);
    const noun = (k: number) => (k === 1 ? "agent" : "agents");
    if (running) return [`${running} ${noun(running)} running`, ...parts].join(" · ");
    return `${this.agents.length} ${noun(this.agents.length)}: ${parts.join(" · ")}`;
  }

  /** Updates in place: replacing rows would lose the focus and the scroll position. */
  private render() {
    const { chip } = this.ui;
    if (!this.running) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    chip.hidden = !this.agents.length;
    if (!this.agents.length) return;
    const count = this.running || this.agents.length;
    const current = this.open?.agent;
    this.chipLabel.textContent = current?.description ?? `${count} ${count === 1 ? "agent" : "agents"}`;
    chip.title = current ? `${current.description} (${this.summary()})` : this.summary();
    chip.dataset.running = this.ui.menu.dataset.running = String(!!this.running);
    this.main.ariaChecked = String(!current);
    for (const a of this.agents) {
      const [icon, , time] = a.row.children as unknown as HTMLElement[];
      const status = `${STATUS[a.status].label} · ${elapsed(a)}`;
      a.row.dataset.status = a.status;
      a.row.ariaChecked = String(a === current);
      icon.textContent = STATUS[a.status].icon;
      time.textContent = status;
      a.row.title = `${a.description} (${a.type})`;
      a.row.ariaLabel = `${a.description}, ${a.type}, ${status}`;
    }
    this.renderMeta();
  }

  // --- detail view ---
  private showDetail(agent: Agent) {
    const back = el("button", "agent-back", "‹ Back");
    back.type = "button";
    back.title = "Back to the chat (Esc)";
    back.addEventListener("click", () => this.back());
    const top = el("div", "agent-top");
    top.append(back, Object.assign(el("span", "agent-title", agent.description), { title: agent.description }));
    const meta = el("div", "agent-meta");
    const body = el("div", "agent-body");
    body.tabIndex = 0;
    const prompt = el("details", "agent-prompt");
    prompt.append(el("summary", "", "Prompt"), el("div", "agent-prompt-text", agent.prompt));
    const log = el("div", "agent-log");
    log.append(...agent.entries.map(entryEl));
    const result = el("div", "agent-result");
    body.append(prompt, log, result);
    const open = { agent, meta, body, log, result, stick: true };
    body.addEventListener("scroll", () => {
      open.stick = body.scrollTop + body.clientHeight >= body.scrollHeight - STICK_SLACK;
    });
    this.open = open;
    this.ui.view.replaceChildren(top, meta, body);
    this.ui.view.hidden = false;
    this.ui.bubble.dataset.view = "agent";
    this.render();
    this.renderResult();
    this.ui.resized();
    this.follow();
    back.focus({ preventScroll: true });
  }

  /** The user leaves the agent's view; false if none was open. */
  back() {
    if (!this.open) return false;
    this.closeDetail();
    this.ui.focusChat();
    return true;
  }

  /** Back to the main chat. */
  closeDetail() {
    if (!this.open) return;
    this.open = null;
    this.ui.view.hidden = true;
    this.ui.view.replaceChildren();
    delete this.ui.bubble.dataset.view;
    this.render();
    this.ui.resized();
  }

  private renderMeta() {
    if (!this.open) return;
    const { agent: a, meta } = this.open;
    const parts = [a.type, STATUS[a.status].label, elapsed(a), `${a.toolUses} ${a.toolUses === 1 ? "tool use" : "tool uses"}`];
    if (a.tokens) parts.push(`${a.tokens.toLocaleString()} tokens`);
    meta.dataset.status = a.status;
    meta.textContent = parts.join(" · ");
  }

  private renderResult() {
    if (!this.open) return;
    const { agent: a, result } = this.open;
    if (a.status === "running") result.innerHTML = `<div class="agent-wait">working…</div>`;
    else if (a.result) {
      const title = a.status === "completed" ? "Result" : STATUS[a.status].label;
      result.innerHTML = `<div class="agent-h">${escape(title)}</div><div class="msg clawd">${markdown(a.result)}</div>`;
    } else result.innerHTML = `<div class="agent-wait">${escape(STATUS[a.status].label)}, no result</div>`;
    result.dataset.status = a.status;
  }

  private follow() {
    if (this.open?.stick) this.open.body.scrollTop = this.open.body.scrollHeight;
  }
}
