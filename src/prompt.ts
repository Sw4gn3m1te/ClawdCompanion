import { escape, markdownLite } from "./chat";
import type { PermissionRequest, PermissionResponse } from "./events";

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
    card.classList.add("closed");
    card.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input").forEach((b) => (b.disabled = true));
    actions.replaceChildren(h("div", "pnote", escape(note)));
  };
  const answer = (r: PermissionResponse, summary: string) => {
    if (closed) return;
    respond(r, summary);
    close(summary);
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
    card.append(h("div", "ptitle", "Clawd's plan:"), h("div", "pplan", markdownLite(String(input.plan ?? ""))));
    const approve = (mode: "acceptEdits" | "default", summary: string) =>
      answer(
        { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] },
        summary,
      );
    actions.append(
      button("Approve, auto-accept edits", "primary", () => approve("acceptEdits", "Plan approved (edits automatic)")),
      button("Approve, ask before edits", "", () => approve("default", "Plan approved (ask before edits)")),
      button("Keep planning", "", () => deny("The user wants to keep planning. Ask what to change.", "Keep planning")),
    );
  } else {
    const detail = (input.command ?? input.file_path ?? input.notebook_path ?? input.url ?? input.pattern) as string | undefined;
    card.append(h("div", "ptitle", `Allow <b>${escape(req.tool_name)}</b>?`));
    if (req.description && req.description !== detail) card.append(h("div", "pdesc", escape(req.description)));
    if (detail) card.append(h("pre", "pdetail", escape(String(detail))));
    actions.append(
      button("Allow", "primary", () => answer({ behavior: "allow", updatedInput: input }, `Allowed ${req.tool_name}`)),
      button("Deny", "", () => deny("The user denied this action.", `Denied ${req.tool_name}`)),
    );
  }

  card.append(actions);
  return { el: card, close };
}
