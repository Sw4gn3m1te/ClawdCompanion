// Clawd's own window: the sprite, his animation state, click/drag. The chat lives in its own
// window (chat-main.ts), placed next to him by Rust, and drives his animations via "brain" events.
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { dragEnd } from "./drag";
import { api, onBrain, onClawdVisible, onSettings, sendAttach, type Settings } from "./events";
import { Renderer } from "./renderer";
import { ShakeDetector } from "./shake";
import { ANIMS, type AnimName } from "./sprites/animations";
import { Brain } from "./state";

const win = getCurrentWindow();
const canvas = document.getElementById("clawd") as HTMLCanvasElement;
const brain = new Brain();
let debugAnim: AnimName | null = null;

const renderer = new Renderer(canvas, () => debugAnim ?? brain.current(), (n) => brain.oneShotDone(n));
brain.onChange = renderer.wake;
onClawdVisible((visible) => renderer.pause(!visible));

/** Rust sizes the window (config `clawd_size`, monitor scale); the sprite follows. */
const fit = () => win.innerSize().then((s) => renderer.fit(s.width, s.height));
fit();
win.onResized(fit);
// devicePixelRatio may only catch up after the window event when the monitor scale changes
window.addEventListener("resize", fit);

onBrain((c) => {
  switch (c.op) {
    case "set":
      if (c.only && brain.activity !== c.only) return;
      if (c.unless && brain.activity === c.unless) return;
      brain.set(c.a);
      break;
    case "play":
      brain.play(c.s);
      break;
    case "talk":
      brain.talk();
      break;
    case "stopTalking":
      brain.stopTalking();
      break;
    case "drag":
      // dragged by the chat header; ends like a normal drag
      brain.setDragging(true);
      endDragSoon();
      break;
  }
});

const applyOpacity = (s: Settings) => (document.documentElement.style.opacity = String(s.opacity));
api.getSettings().then(applyOpacity);
onSettings(applyOpacity);

// --- click vs drag ---
let down: { x: number; y: number } | null = null;
canvas.addEventListener("mousedown", (e) => {
  if (e.button === 0) down = { x: e.screenX, y: e.screenY };
});
canvas.addEventListener("mousemove", (e) => {
  if (!down || !(e.buttons & 1)) return;
  if (Math.hypot(e.screenX - down.x, e.screenY - down.y) > 4) {
    down = null;
    brain.setDragging(true);
    // the OS drag loop swallows mouseup; if no move event ever arrives, don't stay "dragged"
    endDragSoon();
    win.startDragging();
  }
});
canvas.addEventListener("mouseup", () => {
  if (!down) return;
  down = null;
  brain.poke();
  api.toggleChat();
});

canvas.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  api.showContextMenu();
});
// files dropped onto Clawd get attached to the next chat message
getCurrentWebview().onDragDropEvent(({ payload }) => {
  if (payload.type === "enter") brain.play("surprised");
  if (payload.type === "drop" && payload.paths.length) sendAttach(payload.paths);
});

// WebView2's browser menu (back, refresh, print, …) makes no sense in a desktop pet
document.addEventListener("contextmenu", (e) => e.preventDefault());
if (!import.meta.env.DEV) {
  window.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === "f5" || ((e.ctrlKey || e.metaKey) && ["r", "p", "s", "u", "f"].includes(k))) e.preventDefault();
  });
}

let moved = false;
const shakes = new ShakeDetector();
/** Snaps onto the screen and saves, only after the release; moves by Rust itself don't wait for it. */
const endDragSoon = dragEnd(
  async () => brain.isDragging && (await api.pointerHeld()),
  () => {
    brain.setDragging(false);
    shakes.reset();
    if (moved) api.clawdSettled();
    moved = false;
  },
);
win.onMoved(({ payload: p }) => {
  moved = true;
  const dpr = window.devicePixelRatio;
  if (brain.isDragging && shakes.move(p.x / dpr, p.y / dpr, performance.now())) brain.shake();
  endDragSoon();
});

// --- dev: number keys cycle animations ---
if (import.meta.env.DEV) {
  const names = Object.keys(ANIMS) as AnimName[];
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") debugAnim = null;
    const i = "1234567890qwertyuiopasdf".indexOf(e.key);
    if (i >= 0 && i < names.length) debugAnim = names[i];
    renderer.wake();
  });
}
