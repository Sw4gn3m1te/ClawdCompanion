// The header's settings menu (gear button, or a click on the model label): looks, model, effort. It stays open while clicking through the options.
import { FONT_MAX, FONT_MIN, onAppearance, setTheme, stepFont } from "./appearance";
import { api, type ClawdSize, type ModelInfo, type Settings, type Theme } from "./events";
import { icons, type IconName } from "./icons";
import "./settings-menu.css";

const SIZES: [ClawdSize, string][] = [
  ["tiny", "XS"],
  ["small", "S"],
  ["normal", "M"],
  ["big", "L"],
  ["large", "XL"],
];
/** Percent, like OPACITIES in src-tauri/src/config.rs. */
const OPACITIES = [40, 60, 75, 90, 100];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const bubble = $("bubble");
const menu = $("settings-menu");
const gear = $("btn-settings");
const label = $("model-label");

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = "") {
  return Object.assign(document.createElement(tag), { className: cls, textContent: text });
}

function button(cls: string, text: string, onClick: () => void) {
  const b = el("button", cls, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function iconButton(icon: IconName, title: string, onClick: () => void) {
  const b = button("icon-btn", "", onClick);
  b.innerHTML = icons[icon];
  b.title = title;
  b.setAttribute("aria-label", title);
  return b;
}

function row(name: string, ...content: HTMLElement[]) {
  const r = el("div", "set-row");
  r.setAttribute("role", "group");
  r.setAttribute("aria-label", name);
  r.append(el("span", "set-name", name), ...content);
  return r;
}

const press = (b: HTMLElement, on: boolean) => b.setAttribute("aria-pressed", String(on));

const body = el("div", "set-body");
const models = el("div", "set-models");
const efforts = el("div", "set-efforts");
const sizes = el("div", "set-line");
const opacities = el("div", "set-line");
const version = el("div", "set-version");
const error = el("div", "set-error");
let settings: Settings | null = null;
let showMore = false;

function save(change: Promise<unknown>) {
  error.textContent = "";
  change.catch((e) => (error.textContent = String(e)));
}

/** One choice of a list; `key` tells it apart when the list is rebuilt. */
function option(key: string, text: string, active: boolean, set: () => Promise<unknown>) {
  const b = button("set-opt", text, () => save(set()));
  b.dataset.key = key;
  press(b, active);
  return b;
}
const modelOption = (m: ModelInfo, active: boolean) => option(m.value, m.label, active, () => api.setModel(m.value));

/** Rebuilds a list, keeping the keyboard focus on the same option. */
function fill(box: HTMLElement, items: HTMLElement[]) {
  const key = box.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
  box.replaceChildren(...items);
  if (key !== undefined) items.find((i) => i.dataset.key === key)?.focus();
}

function render() {
  const s = settings;
  if (!s) return;
  // by label too: a full name typed via /model can be the version an alias stands for
  const current = s.models.find((m) => m.value === s.model) ?? s.models.find((m) => m.label === s.model_label);
  const model = (m: ModelInfo) => modelOption(m, m === current);
  const older = s.models.filter((m) => m.more);
  const items: HTMLElement[] = s.models.filter((m) => !m.more).map(model);
  if (!current) items.unshift(modelOption({ value: s.model, label: s.model_label, more: false, efforts: s.efforts }, true));
  if (older.length) {
    const more = button("set-opt set-more", "More models", () => {
      showMore = !showMore;
      render();
    });
    more.insertAdjacentHTML("afterbegin", icons.chevron);
    more.dataset.key = "";
    more.setAttribute("aria-expanded", String(showMore));
    items.push(more);
    if (showMore) items.push(...older.map(model));
    // the active one stays visible while the rest is folded
    else if (current?.more) items.splice(-1, 0, model(current));
  }
  fill(models, items);

  const supported = current?.efforts ?? s.efforts;
  fill(
    efforts,
    s.efforts.map((e) => {
      const known = supported.includes(e);
      const b = option(e, cap(e), known && e === s.effort, () => api.setEffort(e));
      b.disabled = !known;
      if (!known) b.title = `Not available for ${s.model_label}`;
      return b;
    }),
  );
  fill(
    sizes,
    SIZES.map(([id, short]) => {
      const b = option(id, short, id === s.clawd_size, () => api.setClawdSize(id));
      b.title = cap(id);
      b.setAttribute("aria-label", b.title);
      return b;
    }),
  );
  const percent = Math.round(s.opacity * 100);
  // config.json allows any value; show it among the presets
  const steps = [...new Set([...OPACITIES, percent])].sort((a, b) => a - b);
  fill(
    opacities,
    steps.map((p) => option(String(p), `${p}%`, p === percent, () => api.setOpacity(p))),
  );
  version.textContent = `Clawd Companion ${s.version}`;

  const effort = supported.includes(s.effort) ? s.effort : "";
  label.replaceChildren(el("span", "ml-name", s.model_label), ...(effort ? [el("span", "ml-effort", `\u00a0· ${effort}`)] : []));
  label.title = `Model: ${s.model_label}${effort ? ` · effort: ${effort}` : ""} (click to change)`;
}

function open() {
  showMore = false;
  error.textContent = "";
  render();
  menu.hidden = false;
  gear.setAttribute("aria-expanded", "true");
}

/** True if it was open. */
export function closeSettingsMenu(): boolean {
  if (menu.hidden) return false;
  if (menu.contains(document.activeElement)) gear.focus();
  menu.hidden = true;
  gear.setAttribute("aria-expanded", "false");
  return true;
}

export function updateSettingsMenu(s: Settings) {
  settings = s;
  render();
}

export function initSettingsMenu() {
  document.querySelectorAll<HTMLElement>("[data-icon]").forEach((b) => {
    b.innerHTML = icons[b.dataset.icon as IconName];
    b.setAttribute("aria-label", b.title);
  });

  const smaller = iconButton("minus", "Smaller text (Ctrl -)", () => stepFont(-1));
  const larger = iconButton("plus", "Larger text (Ctrl +)", () => stepFont(1));
  const size = el("span", "set-size");
  const themes = (["light", "dark"] as Theme[]).map((t) => {
    const b = button("set-opt", cap(t), () => setTheme(t));
    b.insertAdjacentHTML("afterbegin", icons[t === "dark" ? "moon" : "sun"]);
    return [t, b] as const;
  });
  const stepper = el("div", "set-stepper");
  stepper.append(smaller, size, larger);
  const themeBox = el("div", "set-line");
  themeBox.append(...themes.map(([, b]) => b));
  body.append(
    row("Text size", stepper),
    row("Theme", themeBox),
    row("Clawd size", sizes),
    row("Opacity", opacities),
    row("Model", models),
    row("Effort", efforts),
    error,
    version,
  );
  menu.append(body);
  onAppearance((font, theme) => {
    size.textContent = String(font);
    smaller.disabled = font <= FONT_MIN;
    larger.disabled = font >= FONT_MAX;
    themes.forEach(([t, b]) => press(b, t === theme));
  });

  // the auto-sized bubble grows to fit the open menu (style.css)
  new ResizeObserver(() => bubble.style.setProperty("--menu-h", `${body.offsetHeight}px`)).observe(body);

  gear.setAttribute("aria-expanded", "false");
  for (const b of [gear, label]) {
    b.addEventListener("click", (e) => {
      if (closeSettingsMenu()) return;
      open();
      // detail 0 = by keyboard: go on inside the menu
      if (e.detail === 0) menu.querySelector<HTMLElement>("button:enabled")?.focus();
    });
  }
  const outside = (t: EventTarget | null) => ![menu, gear, label].some((x) => x.contains(t as Node));
  document.addEventListener("pointerdown", (e) => outside(e.target) && closeSettingsMenu(), true);
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || !closeSettingsMenu()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );
}
