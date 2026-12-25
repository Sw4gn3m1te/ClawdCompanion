import type { PermissionRequest, PermissionResponse, PermissionSuggestion } from "./events";
import { guard } from "./guard";
import { escape, markdown } from "./markdown";

interface Question {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: { label: string; description?: string }[];
}

export interface PromptCard {
  el: HTMLDivElement;
  /** Disable the card and show how it ended (answered elsewhere, cancelled, ...). */
  close(note: string): void;
  /** The card appeared or moved: clicks don't count for a moment. */
  guard(): void;
}

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, html?: string) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (html !== undefined) el.innerHTML = html;
  return el;
};

function button(label: string, cls: string, onClick: () => void) {
  const b = h("button", `pbtn ${cls}`, escape(label));
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/** Text to decide on: characters that hide or reorder what's shown are spelled out. */
const plain = (s: string) =>
  escape(
    s
      .replaceAll("\r\n", "\n")
      .replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`),
  );

/** Text drawn at first; the rest only once expanded, since a file's content can be huge. */
const PREVIEW = 2000;

/** Content that is visibly cut when long, with a button for all of it. `draw` runs on each change. */
function clipped(content: HTMLElement, all: string, draw: (open: boolean) => boolean) {
  const box = h("div", "pclip");
  const more = Object.assign(h("button", "pmore"), { type: "button" });
  more.addEventListener("click", () => show(!box.hasAttribute("data-open")));
  let long = false;
  const measure = () => {
    if (!box.hasAttribute("data-open")) box.toggleAttribute("data-cut", long || content.scrollHeight > content.clientHeight + 1);
  };
  const show = (open: boolean) => {
    box.toggleAttribute("data-open", open);
    if (open) box.removeAttribute("data-cut");
    long = draw(open);
    more.textContent = open ? "Show less" : all;
    measure();
  };
  box.append(content, more);
  show(false);
  new ResizeObserver(measure).observe(content);
  return box;
}

function clip(text: string) {
  const pre = h("pre", "pdetail");
  const long = text.length > PREVIEW;
  const lines = text.split("\n").length;
  const size = `${lines > 1 ? `${lines.toLocaleString()} lines, ` : ""}${text.length.toLocaleString()} characters`;
  return clipped(pre, `Show all (${size})`, (open) => {
    pre.innerHTML = plain(open || !long ? text : text.slice(0, PREVIEW));
    return long;
  });
}

/** Inputs that switch off a protection. */
const RISKY = /dangerous|bypass|sandbox|skip.?permission|no.?verify/i;
const asText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

function field(name: string, value: string) {
  const el = h("div", "pfield", `<span class="pname">${plain(name)}:</span> `);
  if (value.length > 120 || value.includes("\n")) el.append(clip(value));
  else el.append(h("span", "pvalue", plain(value)));
  return el;
}

/** What a suggestion would allow, one line each. */
const describe = (s: PermissionSuggestion) =>
  s.rules.map((r) => (r.ruleContent === undefined ? `${r.toolName} (every use)` : `${r.toolName}(${r.ruleContent})`));

/**
 * Builds the in-bubble card for a permission request. `respond` sends the answer to Claude Code;
 * `summary` is what the card shows once answered.
 */
export function renderPrompt(req: PermissionRequest, respond: (r: PermissionResponse, summary: string) => void): PromptCard {
  const card = h("div", "msg prompt");
  const actions = h("div", "pactions");
  let closed = false;
  const close = (note: string) => {
    if (closed) return;
    closed = true;
    const focused = card.contains(document.activeElement);
    card.classList.add("closed");
    card.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button:not(.pmore), input").forEach((b) => (b.disabled = true));
    actions.replaceChildren(h("div", "pnote", escape(note)));
    if (focused) document.getElementById("input")!.focus();
  };
  const answer = (r: PermissionResponse, summary: string) => {
    if (closed) return;
    // first, as the next card is scrolled to from respond()
    close(summary);
    respond(r, summary);
  };
  const deny = (message: string, summary: string) => answer({ behavior: "deny", message }, summary);
  const input = req.input;

  if (req.tool_name === "AskUserQuestion") {
    const questions = (input.questions as Question[] | undefined) ?? [];
    const picked = new Map<string, Set<string>>();
    const submit = button("Answer", "primary", () => {
      const answers = Object.fromEntries(questions.map((q) => [q.question, [...(picked.get(q.question) ?? [])].join(", ")]));
      answer({ behavior: "allow", updatedInput: { ...input, answers } }, Object.values(answers).join(" · "));
    });
    const refresh = () => (submit.disabled = !questions.every((q) => (picked.get(q.question)?.size ?? 0) > 0));
    for (const q of questions) {
      const box = h("div", "pquestion");
      box.append(h("div", "ptitle", `${q.header ? `<span class="ptag">${escape(q.header)}</span> ` : ""}${escape(q.question)}`));
      const set = new Set<string>();
      picked.set(q.question, set);
      const opts = h("div", "poptions");
      const optButtons: HTMLButtonElement[] = [];
      for (const o of q.options ?? []) {
        const b = button(o.label, "opt", () => {
          if (!q.multiSelect) {
            set.clear();
            optButtons.forEach((x) => x.classList.remove("on"));
          }
          if (set.has(o.label)) set.delete(o.label);
          else set.add(o.label);
          b.classList.toggle("on", set.has(o.label));
          refresh();
        });
        if (o.description) b.title = o.description;
        optButtons.push(b);
        opts.append(b);
      }
      const other = h("input", "pother");
      other.placeholder = "Other…";
      other.addEventListener("input", () => {
        [...set].filter((v) => !q.options?.some((o) => o.label === v)).forEach((v) => set.delete(v));
        if (other.value.trim()) {
          if (!q.multiSelect) {
            set.clear();
            optButtons.forEach((x) => x.classList.remove("on"));
          }
          set.add(other.value.trim());
        }
        refresh();
      });
      opts.append(other);
      box.append(opts);
      card.append(box);
    }
    refresh();
    actions.append(submit, button("Skip", "", () => deny("The user chose not to answer.", "Skipped")));
  } else if (req.tool_name === "ExitPlanMode") {
    card.append(h("div", "ptitle", "Clawd's plan:"), clipped(h("div", "pplan", markdown(String(input.plan ?? ""))), "Show the whole plan", () => false));
    // it can carry permissions of its own; commands ask as usual instead
    const { allowedPrompts: _allowedPrompts, ...plan } = input;
    const approve = (mode: "acceptEdits" | "default", summary: string) =>
      answer(
        { behavior: "allow", updatedInput: plan, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] },
        summary,
      );
    actions.append(
      button("Approve, auto-accept edits", "primary", () => approve("acceptEdits", "Plan approved (edits automatic)")),
      button("Approve, ask before edits", "", () => approve("default", "Plan approved (ask before edits)")),
      button("Keep planning", "", () => deny("The user wants to keep planning. Ask what to change.", "Keep planning")),
    );
  } else {
    const main = ["command", "file_path", "notebook_path", "url", "pattern"].find((k) => typeof input[k] === "string");
    const detail = main && (input[main] as string);
    const said = req.description && req.description !== detail ? req.description : null;
    const rest = Object.entries(input).filter(([k, v]) => k !== main && v !== undefined && !(k === "description" && v === said));
    const risky = rest.filter(([k, v]) => RISKY.test(k) && v);
    for (const [k, v] of risky) card.append(h("div", "pwarn", `Warning: switches off a protection (${plain(`${k}: ${asText(v)}`)})`));
    card.append(h("div", "ptitle", `Allow <b>${plain(req.tool_name)}</b>?`));
    if (detail) card.append(clip(detail));
    const fields = rest.filter((f) => !risky.includes(f)).map(([k, v]) => field(k, asText(v)));
    if (fields.length) {
      const box = h("div", "pfields");
      box.append(...fields);
      card.append(box);
    }
    // written by the model, so it must not look like Clawd's own words
    if (said) card.append(h("div", "pdesc said", `Claude says: “${plain(said)}”`));
    const { suggestions } = req;
    if (suggestions.length)
      card.append(h("div", "pdesc", "“Allow for this chat” also allows:"), clip(suggestions.flatMap(describe).join("\n")));
    const always = button("Allow for this chat", "", () =>
      answer({ behavior: "allow", updatedInput: input, updatedPermissions: suggestions }, `Allowed ${req.tool_name} for this chat`),
    );
    always.title = "Asks again after Stop, or once the model or the permissions change";
    actions.append(
      button("Allow", "primary", () => answer({ behavior: "allow", updatedInput: input }, `Allowed ${req.tool_name}`)),
      ...(suggestions.length ? [always] : []),
      button("Deny", "", () => deny("The user denied this action.", `Denied ${req.tool_name}`)),
    );
  }

  card.append(actions);
  return { el: card, close, guard: () => guard(card) };
}
