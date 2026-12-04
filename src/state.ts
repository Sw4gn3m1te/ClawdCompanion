import type { AnimName } from "./sprites/animations";

export type Activity =
  | "idle"
  | "listening"
  | "thinking"
  | "talking"
  | "reading"
  | "searching"
  | "writing"
  | "coding"
  | "building"
  | "running"
  | "working"
  | "asking";
export type OneShot = "wave" | "happy" | "surprised" | "error";

const SLEEP_AFTER_MS = 3 * 60 * 1000;
const TALK_QUIET_MS = 700;

const BUILD_CMD =
  /\b(build|compile|make|cmake|msbuild|tsc|webpack|vite build|cargo (build|check|install)|go (build|install)|(npm|pnpm|yarn|bun) (i|ci|install|add|run build)|pip3? install|uv (sync|pip)|docker (build|compose)|gradle|mvn|dotnet (build|publish|restore))\b/i;
const PROSE_EXT = /\.(md|mdx|txt|rst|adoc|org|tex|rtf|log|csv)$/i;
const SEARCH_TOOLS = /^(Grep|Glob|WebSearch|WebFetch|ToolSearch)$/;

export interface ToolDetail {
  command?: string | null;
  file_path?: string | null;
}

export function activityForTool(name: string, d: ToolDetail = {}): Activity {
  if (/^(Read|LS|NotebookRead)$/.test(name)) return "reading";
  if (SEARCH_TOOLS.test(name) || name.startsWith("mcp__")) return "searching";
  if (name === "TodoWrite") return "writing";
  if (/^(Edit|MultiEdit|Write)$/.test(name)) return d.file_path && PROSE_EXT.test(d.file_path) ? "writing" : "coding";
  if (name === "NotebookEdit") return "coding";
  if (/^(Bash|PowerShell)$/.test(name)) return d.command && BUILD_CMD.test(d.command) ? "building" : "running";
  return "working";
}

export const isSearchTool = (name: string) => SEARCH_TOOLS.test(name);

/** Decides which animation plays. Layers: dragged > one-shot > sleep > activity. */
export class Brain {
  activity: Activity = "idle";
  private oneShot: OneShot | null = "wave";
  private dragging = false;
  private lastActive = Date.now();
  private talkTimer: number | undefined;
  private thinkingSince = 0;

  private get asleep() {
    return this.activity === "idle" && Date.now() - this.lastActive > SLEEP_AFTER_MS;
  }

  current(): AnimName {
    if (this.dragging) return "dragged";
    if (this.oneShot) return this.oneShot;
    if (this.asleep) return "sleep";
    return this.activity;
  }

  oneShotDone(name: AnimName) {
    if (name === this.oneShot) this.oneShot = null;
  }

  /** Any interaction; startles Clawd awake if he was sleeping. */
  poke() {
    if (this.asleep && !this.dragging) this.oneShot = "surprised";
    this.lastActive = Date.now();
  }

  set(a: Activity) {
    this.poke();
    if (a === "thinking" && this.activity !== "thinking") this.thinkingSince = Date.now();
    this.activity = a;
  }

  play(s: OneShot) {
    this.poke();
    this.oneShot = s;
  }

  setDragging(d: boolean) {
    this.poke();
    this.dragging = d;
  }

  /** Streaming text: talk while deltas arrive, fall back to thinking when they pause. */
  talk() {
    // an answer after a long think is an "aha!" moment
    if (this.activity === "thinking" && Date.now() - this.thinkingSince > 8000) this.play("surprised");
    this.set("talking");
    clearTimeout(this.talkTimer);
    this.talkTimer = window.setTimeout(() => {
      if (this.activity === "talking") this.set("thinking");
    }, TALK_QUIET_MS);
  }

  stopTalking() {
    clearTimeout(this.talkTimer);
  }
}
