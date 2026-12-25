// The Markdown subset Claude's replies use. Safe by construction: all text is escaped before any
// markup is added, and tags only ever come from the templates below. Links carry no href, so they
// can't navigate this window; clicking one asks Rust to open the browser.
import { api } from "./events";

const COPY_BTN = `<button class="copy" type="button" title="Copy">⧉</button>`;
/** Deeper list levels are drawn at this one. */
const MAX_DEPTH = 6;
/** Longer lines are shown without inline markup. */
const MAX_INLINE = 20_000;

export function escape(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot);/g, (_, n) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[n as string]!);

// --- inline; everything here works on escaped text ---
const INLINE = new RegExp(
  [
    /(?<!`)(?<ticks>`{1,3})(?<code>[^`](?:.*?[^`])?)\k<ticks>(?!`)/,
    /\[(?<label>[^\[\]]+)\]\((?<url>https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)(?:\s+&quot;[^)]*&quot;)?\)/,
    /(?<!\w)(?<bare>https?:\/\/(?:(?!&(?:lt|gt|quot);)[^\s`])+)/,
    /\*\*(?=\S)(?<bold>.+?)\*\*/,
    /\*(?=[^\s*])(?<star>[^*]*[^\s*])\*/,
    /(?<!\w)_(?=[^\s_])(?<under>[^_]*[^\s_])_(?!\w)/,
  ]
    .map((r) => r.source)
    .join("|"),
  "gi",
);

const DOMAIN = /(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}/gu;

/** Whether a link's label reads like an address on another host than the link's, or may do so. */
function misleads(label: string, host: string) {
  // letters of other alphabets can look like Latin ones
  if (host.includes("xn--") && !label.toLowerCase().includes(host)) return true;
  if (label.length > 500) return true;
  const bare = (h: string) => {
    try {
      return new URL(`https://${h}`).hostname.replace(/^www\./, "");
    } catch {
      return h;
    }
  };
  const shown = label.normalize("NFKC").replace(/[。｡]/g, ".").replace(/[*`\p{Default_Ignorable_Code_Point}]/gu, "");
  // also with the path: a file name there is no host
  return [...shown.replace(/(\w)\/(?!\S*:\/\/)\S*/g, "$1").matchAll(DOMAIN)].some(([d]) => bare(d) !== bare(host));
}

/** `label` is escaped text, `html` the same with its markup. */
function link(url: string, label: string, html: string) {
  let real: URL;
  try {
    real = new URL(unescape(url));
  } catch {
    return null;
  }
  const host = misleads(unescape(label), real.hostname) ? `<span class="link-host"> (${escape(real.host)})</span>` : "";
  return `<a class="link" role="link" tabindex="0" title="${escape(real.href)}">${html}</a>${host}`;
}

/** A URL in running text; punctuation after it belongs to the sentence. */
function bareLink(match: string) {
  let unopened = match.split(")").length - match.split("(").length;
  let end = match.length;
  for (;;) {
    const tail = match.slice(Math.max(0, end - 6), end).match(/(?:&(?:amp|lt|gt|quot);|[.,;:!?*_'~)\]])$/)?.[0];
    if (!tail || (tail === ")" && unopened-- <= 0)) break;
    end -= tail.length;
  }
  const url = match.slice(0, end);
  return (link(url, url, url) ?? url) + match.slice(url.length);
}

function inline(s: string, links = true): string {
  if (s.length > MAX_INLINE) return s;
  return s.replace(INLINE, (all, ...args) => {
    const g = args[args.length - 1] as Record<string, string | undefined>;
    if (g.code !== undefined) return `<span class="code-wrap"><code>${g.code}</code>${COPY_BTN}</span>`;
    if (g.label !== undefined) return (links && link(g.url!, g.label, inline(g.label, false))) || all;
    if (g.bare !== undefined) return links ? bareLink(all) : all;
    if (g.bold !== undefined) return `<b>${inline(g.bold, links)}</b>`;
    return `<i>${inline((g.star ?? g.under)!, links)}</i>`;
  });
}

const text = (raw: string) => inline(escape(raw));

// --- blocks ---
const FENCE = /^(\s*)(`{3,}|~{3,})([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(\S.*)$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_LINE = /^[\s|:-]+$/;
const blank = (l: string) => !l.trim();

const closes = (line: string, fence: string) => {
  const t = line.trim();
  return t.length >= fence.length && t === fence[0].repeat(t.length);
};
const isTable = (lines: string[], i: number) =>
  lines[i].includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && lines[i + 1].includes("-") && TABLE_LINE.test(lines[i + 1]);
const startsBlock = (lines: string[], i: number) =>
  blank(lines[i]) || FENCE.test(lines[i]) || HEADING.test(lines[i]) || RULE.test(lines[i]) || ITEM.test(lines[i]) || isTable(lines, i);

/** "Title ##" -> "Title" */
function headingText(s: string) {
  const t = s.trimEnd();
  let end = t.length;
  while (t[end - 1] === "#") end--;
  return end < t.length && /\s/.test(t[end - 1] ?? "") ? t.slice(0, end).trimEnd() : t;
}

function table(rows: string[]) {
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||(?<!\\)\|$/g, "")
      .split(/(?<!\\)\|/)
      .map((c) => text(c.trim().replaceAll("\\|", "|")));
  const [head, ...body] = rows.map(cells);
  const row = (tag: string, r: string[]) => `<tr>${head.map((_, i) => `<${tag}>${r[i] ?? ""}</${tag}>`).join("")}</tr>`;
  return `<div class="md-table"><table>${row("th", head)}${body.map((r) => row("td", r)).join("")}</table></div>`;
}

function list(items: { indent: number; marker: string; html: string }[]) {
  const open: { indent: number; tag: string }[] = [];
  let out = "";
  const close = () => (out += `</li></${open.pop()!.tag}>`);
  for (const { indent, marker, html } of items) {
    const tag = /\d/.test(marker) ? "ol" : "ul";
    while (open.length > 1 && indent < open[open.length - 1].indent) close();
    const top = open[open.length - 1];
    if (top && (indent < top.indent + 2 || open.length >= MAX_DEPTH) && top.tag === tag) out += "</li>";
    else {
      if (top && indent < top.indent + 2) close();
      open.push({ indent, tag });
      out += tag === "ol" ? `<ol start="${parseInt(marker, 10)}">` : "<ul>";
    }
    out += `<li>${html}`;
  }
  while (open.length) close();
  return out;
}

/**
 * Markdown to HTML. A blank line outside code always ends a block, so rendering a text in pieces
 * cut there (LiveMarkdown) gives the same result as rendering it at once.
 */
export function markdown(src: string): string {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let out = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m: RegExpMatchArray | null;
    if (blank(line)) i++;
    else if ((m = line.match(FENCE))) {
      const [, indent, fence] = m;
      const code: string[] = [];
      for (i++; i < lines.length && !closes(lines[i], fence); i++)
        code.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i].trimStart());
      i++;
      out += `<div class="code-block"><pre>${escape(code.join("\n"))}</pre>${COPY_BTN}</div>`;
    } else if ((m = line.match(HEADING))) {
      out += `<div class="md-h" data-level="${Math.min(3, m[1].length)}" role="heading" aria-level="${m[1].length}">${text(headingText(m[2]))}</div>`;
      i++;
    } else if (RULE.test(line)) {
      out += "<hr>";
      i++;
    } else if (isTable(lines, i)) {
      const rows = [line];
      for (i += 2; i < lines.length && !blank(lines[i]) && lines[i].includes("|"); i++) rows.push(lines[i]);
      out += table(rows);
    } else if (ITEM.test(line)) {
      const items: { indent: number; marker: string; html: string }[] = [];
      for (; i < lines.length; i++) {
        if ((m = lines[i].match(ITEM)) && !RULE.test(lines[i]))
          items.push({ indent: m[1].replaceAll("\t", "    ").length, marker: m[2], html: text(m[3].replace(/^\[( |x)\] /i, (_, x) => (x === " " ? "☐ " : "☑ "))) });
        else if (/^\s/.test(lines[i]) && !startsBlock(lines, i)) items[items.length - 1].html += `<br>${text(lines[i].trim())}`;
        else break;
      }
      out += list(items);
    } else {
      const para = [line];
      for (i++; i < lines.length && !startsBlock(lines, i); i++) para.push(lines[i]);
      out += `<p>${para.map(text).join("<br>")}</p>`;
    }
  }
  return out;
}

/** Length of the part of `src` that later text can't change: up to the last blank line outside code. */
function settled(src: string): number {
  let fence = "";
  let cut = 0;
  let at = 0;
  for (let end; (end = src.indexOf("\n", at)) >= 0; at = end + 1) {
    const line = src.slice(at, end);
    if (fence) {
      if (closes(line, fence)) fence = "";
    } else if (blank(line)) cut = end + 1;
    else fence = line.match(FENCE)?.[2] ?? "";
  }
  return cut;
}

/** A reply that is still streaming in: finished blocks stay as they are, only the last is redrawn. */
export class LiveMarkdown {
  text = "";
  private done = 0;
  private lastDone: ChildNode | null = null;
  private queued = false;

  /** Draws into `el`, before `end`, its last child. */
  constructor(
    private el: HTMLElement,
    private end: HTMLElement,
    private drawn: () => void,
  ) {}

  push(t: string) {
    this.text += t;
    if (this.queued) return;
    this.queued = true;
    // at most once per frame
    requestAnimationFrame(() => {
      this.queued = false;
      this.draw();
      this.drawn();
    });
  }

  private draw() {
    for (let n; (n = this.lastDone ? this.lastDone.nextSibling : this.el.firstChild) && n !== this.end; ) n.remove();
    const rest = this.text.slice(this.done);
    const cut = settled(rest);
    if (cut) {
      this.end.insertAdjacentHTML("beforebegin", markdown(rest.slice(0, cut)));
      this.lastDone = this.end.previousSibling;
      this.done += cut;
    }
    this.end.insertAdjacentHTML("beforebegin", markdown(rest.slice(cut)));
  }
}

const replies = new WeakMap<Element, () => string>();

/** A button that copies a whole reply, as the Markdown Claude wrote. */
export function replyCopyButton(source: () => string) {
  const b = Object.assign(document.createElement("button"), { type: "button", className: "copy reply-copy", title: "Copy reply", textContent: "⧉" });
  replies.set(b, source);
  return b;
}

async function copy(btn: HTMLElement) {
  const text = replies.get(btn)?.() ?? btn.parentElement?.querySelector("pre, code")?.textContent ?? "";
  let ok = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    ok = false;
  }
  btn.textContent = ok ? "✓" : "✗";
  setTimeout(() => (btn.textContent = "⧉"), 1200);
}

/** Makes the links and copy buttons inside `root` work. */
export function wireContent(root: HTMLElement, failed: (message: string) => void) {
  const openLink = (e: Event) => {
    const a = (e.target as Element).closest<HTMLElement>("a.link");
    if (a) api.openUrl(a.title).catch((err) => failed(String(err)));
    return !!a;
  };
  root.addEventListener("click", (e) => {
    const btn = (e.target as Element).closest<HTMLElement>("button.copy");
    if (btn) copy(btn);
    // selecting text across a link ends in a click, too
    else if (getSelection()?.isCollapsed !== false) openLink(e);
  });
  root.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && openLink(e)) e.preventDefault();
  });
}
