// The toolbar's upward menus (folder, agents). One is open at a time; the settings menu in the
// header joins in through `onOpen` (chat-main.ts).

export class Menu {
  private static current: Menu | null = null;
  /** Called whenever one of these menus opens. */
  static onOpen: () => void = () => {};

  /** True if one was open. */
  static closeAll() {
    const open = !!Menu.current;
    Menu.current?.close();
    return open;
  }

  constructor(
    private button: HTMLButtonElement,
    readonly el: HTMLElement,
    /** Fills the menu, right before it opens. */
    private fill: () => void = () => {},
  ) {
    el.setAttribute("role", "menu");
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("click", () => (this.isOpen ? this.close() : this.open()));
  }

  get isOpen() {
    return Menu.current === this;
  }

  open() {
    Menu.closeAll();
    Menu.onOpen();
    this.fill();
    Menu.current = this;
    this.el.classList.remove("hidden");
    this.button.setAttribute("aria-expanded", "true");
    const items = this.items();
    (items.find((x) => x.ariaChecked === "true") ?? items[0])?.focus();
  }

  close(focusButton = false) {
    if (!this.isOpen) return;
    Menu.current = null;
    this.el.classList.add("hidden");
    this.button.setAttribute("aria-expanded", "false");
    if (focusButton) this.button.focus();
  }

  private items() {
    return [...this.el.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.checkVisibility());
  }

  private key(e: KeyboardEvent) {
    if (e.key === "Escape") this.close(true);
    else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      const items = this.items();
      if (!items.length) return;
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const step = e.key === "ArrowDown" ? at + 1 : at < 0 ? -1 : at - 1;
      const to = e.key === "Home" ? 0 : e.key === "End" ? -1 : step % items.length;
      items.at(to)!.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  static {
    // capturing: other buttons may stop their click from bubbling
    document.addEventListener(
      "click",
      (e) => {
        const m = Menu.current;
        if (m && !m.el.contains(e.target as Node) && !m.button.contains(e.target as Node)) m.close();
      },
      true,
    );
    document.addEventListener(
      "keydown",
      (e) => {
        const m = Menu.current;
        const t = e.target as Node;
        // an item can vanish while focused, which leaves the focus on the body
        if (m && (t === document.body || m.el.contains(t) || m.button.contains(t))) m.key(e);
      },
      true,
    );
  }
}
