import { api, type Settings, type Theme } from "./events";

const FONT_DEFAULT = 13;
export const FONT_MIN = 10;
export const FONT_MAX = 22;
const SAVE_DELAY = 200;

const root = document.documentElement;

/**
 * A setting shown at once and saved a moment later. Until the save is through, incoming settings
 * are ignored for it: they still carry an older value and would make it jump back.
 */
function optimistic<T>(initial: T, show: (v: T) => void, save: (v: T) => Promise<unknown>) {
  let value = initial;
  let saved = initial;
  let dirty = false;
  let saving = false;
  let timer: number | undefined;
  const flush = async () => {
    timer = undefined;
    if (saving) return;
    saving = true;
    const sent = value;
    const ok = await save(sent).then(
      () => true,
      () => false,
    );
    saving = false;
    if (ok) saved = sent;
    if (timer !== undefined) return;
    if (value !== sent) return flush();
    dirty = false;
    if (!ok) show((value = saved));
  };
  return {
    get: () => value,
    set(v: T) {
      if (v === value) return;
      dirty = true;
      show((value = v));
      clearTimeout(timer);
      timer = window.setTimeout(flush, SAVE_DELAY);
    },
    receive(v: T) {
      if (dirty) return;
      saved = v;
      show((value = v));
    },
  };
}

let listener = (_font: number, _theme: Theme) => {};
const changed = () => listener(font.get(), theme.get());

const font = optimistic(
  FONT_DEFAULT,
  (n) => {
    root.style.setProperty("--fs", `${n}px`);
    changed();
  },
  (n) => api.setFontSize(n),
);

const theme = optimistic<Theme>(
  "light",
  (t) => {
    root.dataset.theme = t;
    changed();
  },
  (t) => api.setTheme(t),
);

export const stepFont = (d: number) => font.set(Math.min(FONT_MAX, Math.max(FONT_MIN, font.get() + d)));
export const setTheme = (t: Theme) => theme.set(t);

/** Calls `fn` now and on every change of text size or theme (one listener: the settings menu). */
export function onAppearance(fn: (font: number, theme: Theme) => void) {
  listener = fn;
  changed();
}

export function applyAppearance(s: Settings) {
  font.receive(s.font_size);
  theme.receive(s.theme);
}

/** Ctrl +/-/0; true if the key was one of them. */
export function fontKey(key: string, ctrl: boolean): boolean {
  if (!ctrl) return false;
  if (key === "+" || key === "=") stepFont(1);
  else if (key === "-") stepFont(-1);
  else if (key === "0") font.set(FONT_DEFAULT);
  else return false;
  return true;
}

export function initAppearance() {
  window.addEventListener("keydown", (e) => {
    // AltGr reports ctrl+alt and types characters
    if (fontKey(e.key, e.ctrlKey && !e.altKey)) e.preventDefault();
  });
}
