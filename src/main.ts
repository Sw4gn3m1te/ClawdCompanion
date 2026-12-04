// Clawd's own window: the sprite, his animation state, click/drag. The chat lives in its own
// window (chat-main.ts), placed next to him by Rust, and drives his animations via "brain" events.
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, onBrain, onSettings, sendAttach, type Settings } from "./events";
import { Renderer } from "./renderer";
import { ANIMS, type AnimName } from "./sprites/animations";
import { Brain } from "./state";

const win = getCurrentWindow();
const canvas = document.getElementById("clawd") as HTMLCanvasElement;
const brain = new Brain();
let debugAnim: AnimName | null = null;

new Renderer(canvas, () => debugAnim ?? brain.current(), (n) => brain.oneShotDone(n));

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
      // dragged by the chat header; ends like a normal drag, once he stops moving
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

let moveTimer: number | undefined;
let moved = false;
/** A drag ends once the window has been still for a moment: snap onto the screen and save. */
function endDragSoon() {
  clearTimeout(moveTimer);
  moveTimer = window.setTimeout(() => {
    brain.setDragging(false);
    if (moved) api.clawdSettled();
    moved = false;
  }, 500);
}
win.onMoved(() => {
  moved = true;
  endDragSoon();
});

// --- dev: number keys cycle animations ---
if (import.meta.env.DEV) {
  const names = Object.keys(ANIMS) as AnimName[];
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") debugAnim = null;
    const i = "1234567890qwertyui".indexOf(e.key);
    if (i >= 0 && i < names.length) debugAnim = names[i];
  });
}
