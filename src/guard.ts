const GUARD_MS = 500;
const timers = new WeakMap<HTMLElement, number>();

/**
 * Ignores clicks on `el` (and its buttons) for a moment, dimmed by the class "fresh". For things
 * that appear, move or change their meaning on their own: a click already on its way was meant
 * for what was there before. Calling it again starts over.
 */
export function guard(el: HTMLElement) {
  if (!timers.has(el))
    el.addEventListener(
      "click",
      (e) => {
        if (!el.classList.contains("fresh")) return;
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      true,
    );
  clearTimeout(timers.get(el));
  el.classList.add("fresh");
  timers.set(el, window.setTimeout(() => el.classList.remove("fresh"), GUARD_MS));
}
