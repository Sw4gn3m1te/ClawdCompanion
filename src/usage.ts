// Plan limits under the chat's header: one bar per rate-limit window. Claude Code only reports
// them along with a reply, so the last known values are kept across restarts.
import type { LimitWindow } from "./events";
import "./usage.css";

const KEY = "clawd.limits";
const WARN = 80;
const CRITICAL = 95;

type WindowId = "five_hour" | "seven_day";
type Known = LimitWindow & { at: number };

const WINDOWS: { id: WindowId; label: string; name: string; dated: boolean }[] = [
  { id: "five_hour", label: "Session", name: "Session limit (5 hours)", dated: false },
  { id: "seven_day", label: "Week", name: "Weekly limit (7 days)", dated: true },
];

function load(): Partial<Record<WindowId, Known>> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

/** "2 h 10 min", "3 d 4 h" */
function span(ms: number) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "less than a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return h % 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${Math.floor(h / 24)} d`;
}

function resetTime(ms: number, dated: boolean) {
  const time: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
  return new Date(ms).toLocaleString(undefined, dated ? { weekday: "short", day: "numeric", month: "short", ...time } : time);
}

export class Limits {
  private known = load();
  /** Windows reported since the app started; the others are "last known". */
  private fresh = new Set<WindowId>();
  private bars = new Map<WindowId, { el: HTMLDivElement; fill: HTMLDivElement; percent: HTMLSpanElement; tip: HTMLDivElement }>();

  constructor(box: HTMLElement) {
    for (const w of WINDOWS) {
      const el = Object.assign(document.createElement("div"), { className: "limit", tabIndex: 0 });
      el.setAttribute("role", "progressbar");
      el.setAttribute("aria-label", w.name);
      el.setAttribute("aria-valuemin", "0");
      el.setAttribute("aria-valuemax", "100");
      const label = Object.assign(document.createElement("span"), { className: "limit-label", textContent: w.label });
      const track = Object.assign(document.createElement("div"), { className: "limit-track" });
      const fill = Object.assign(document.createElement("div"), { className: "limit-fill" });
      const tip = Object.assign(document.createElement("div"), { className: "limit-tip" });
      tip.setAttribute("aria-hidden", "true");
      const percent = Object.assign(document.createElement("span"), { className: "limit-percent" });
      track.append(fill);
      el.append(label, track, percent, tip);
      // relative times go stale between the minute ticks
      el.addEventListener("pointerenter", () => this.render());
      el.addEventListener("focus", () => this.render());
      this.bars.set(w.id, { el, fill, percent, tip });
      box.append(el);
    }
    this.render();
    setInterval(() => this.render(), 30_000);
  }

  update(e: Record<WindowId, LimitWindow | null>) {
    for (const { id } of WINDOWS) {
      const w = e[id];
      if (!w) continue;
      this.known[id] = { utilization: w.utilization, resets_at: w.resets_at, at: Date.now() };
      this.fresh.add(id);
    }
    localStorage.setItem(KEY, JSON.stringify(this.known));
    this.render();
  }

  private render() {
    const now = Date.now();
    for (const { id, dated } of WINDOWS) {
      const { el, fill, percent: percentText, tip } = this.bars.get(id)!;
      const k = this.known[id];
      const expired = !!k && k.resets_at * 1000 <= now;
      const used = k && !expired ? Math.min(100, Math.max(0, k.utilization * 100)) : 0;
      // rounding up would claim "100%" before the limit is actually hit
      const percent = used > 99 ? Math.floor(used) : Math.round(used);
      let hint: string;
      const lines: string[] = [];
      if (!k) {
        lines.push("No data yet", (hint = "Shown after Claude's next reply"), "Claude subscriptions only");
      } else if (expired) {
        lines.push("Reset since the last reply", (hint = "Updates with Claude's next reply"));
      } else {
        const at = k.resets_at * 1000;
        lines.push(`${percent}% used`, (hint = `Resets ${resetTime(at, dated)} (in ${span(at - now)})`));
        const age = now - k.at < 60_000 ? "just now" : `${span(now - k.at)} ago`;
        lines.push(this.fresh.has(id) ? `Updated ${age}` : `Last known value, from ${age}`);
      }
      const known = !!k && !expired;
      el.dataset.state = !known ? "empty" : this.fresh.has(id) ? "fresh" : "stale";
      el.dataset.level = used >= CRITICAL ? "critical" : used >= WARN ? "warn" : "ok";
      fill.style.width = `${used}%`;
      percentText.textContent = known ? `${percent}%` : "–";
      if (known) el.setAttribute("aria-valuenow", String(percent));
      else el.removeAttribute("aria-valuenow");
      el.setAttribute("aria-valuetext", lines.join(". "));
      tip.textContent = hint;
    }
  }
}
