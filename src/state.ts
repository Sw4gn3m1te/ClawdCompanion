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
  | "looking"
  | "working"
  | "delegating"
  | "constructing"
  | "asking";
export type OneShot = "wave" | "happy" | "surprised" | "error";

const SLEEP_AFTER_MS = 3 * 60 * 1000;
const TALK_QUIET_MS = 700;
const DIZZY_MS = 1500;

/** Only where a command starts, so "cat build.log" or "git log --grep=make" doesn't count. */
const BUILD_CMD =
  /(?:^|[;&|\n(])[^\S\n]*(?:\w+=[^\s;&|]+[^\S\n]+|(?:sudo|time|npx|bunx|pnpm exec|python3? -m|py -m|uv run)[^\S\n]+)*(?:make|cmake|ninja|msbuild|tsc|webpack|(?:vite|tauri|next|bazel) build|cargo (?:build|check|install|tauri build)|go (?:build|install)|(?:npm|pnpm|yarn|bun) (?:i|ci|install|add|build|run build)|pip3? install|uv (?:sync|pip)|docker (?:build|compose)|(?:\.\/|\.\\)?gradlew?|mvn|dotnet (?:build|publish|restore)|(?:\.\/|\.\\)?(?:build|compile)\.(?:sh|bat|cmd|ps1))(?![\w.-])/i;
const PROSE_EXT = /\.(md|mdx|txt|rst|adoc|org|tex|rtf|log|csv)$/i;
const SEARCH_TOOLS = /^(Grep|Glob|WebSearch|WebFetch|ToolSearch)$/;

export interface ToolDetail {
  command?: string | null;
  file_path?: string | null;
}

export function activityForTool(name: string, d: ToolDetail = {}): Activity {
  if (/^(Read|NotebookRead)$/.test(name)) return "reading";
  if (/^(Glob|LS|ToolSearch)$/.test(name)) return "looking";
  if (SEARCH_TOOLS.test(name) || name.startsWith("mcp__")) return "searching";
  if (name === "TodoWrite") return "writing";
  if (/^(Edit|MultiEdit|Write)$/.test(name)) return d.file_path && PROSE_EXT.test(d.file_path) ? "writing" : "coding";
  if (name === "NotebookEdit") return "coding";
  if (/^(Bash|PowerShell)$/.test(name)) return d.command && BUILD_CMD.test(d.command) ? "building" : "running";
  if (/^(Agent|Task)$/.test(name)) return "delegating";
  return "working";
}

export const isSearchTool = (name: string) => SEARCH_TOOLS.test(name);

/** Decides which animation plays. Layers: dizzy > dragged > one-shot > sleep > activity. */
export class Brain {
  activity: Activity = "idle";
  /** Called whenever current() may have changed, except when something merely ran out. */
  onChange = () => {};
  private oneShot: OneShot | null = "wave";
  private dragging = false;
  private dizzyUntil = 0;
  private lastActive = Date.now();
  private talkTimer: number | undefined;
  private thinkingSince = 0;

  private get asleep() {
    return this.activity === "idle" && Date.now() - this.lastActive > SLEEP_AFTER_MS;
  }

  current(): AnimName {
    if (Date.now() < this.dizzyUntil) return this.dragging ? "dizzyDragged" : "dizzy";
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
    this.onChange();
  }

  set(a: Activity) {
    this.poke();
    if (a === "thinking" && this.activity !== "thinking") this.thinkingSince = Date.now();
    this.activity = a;
    this.onChange();
  }

  play(s: OneShot) {
    this.poke();
    this.oneShot = s;
    this.onChange();
  }

  get isDragging() {
    return this.dragging;
  }

  /** Wakes him without the startle, which would only show once he's put down. */
  setDragging(d: boolean) {
    this.lastActive = Date.now();
    this.dragging = d;
    this.onChange();
  }

  /** Shaken; call again while it goes on, it wears off by itself. */
  shake() {
    this.poke();
    this.dizzyUntil = Date.now() + DIZZY_MS;
    this.onChange();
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
