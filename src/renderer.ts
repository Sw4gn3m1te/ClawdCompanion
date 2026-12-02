import { ANIMS, type AnimName } from "./sprites/animations";
import { rasterize } from "./sprites/clawd-base";
import { SIZE } from "./sprites/palette";
import { toRGBA } from "./sprites/pixels";

/**
 * Device px per sprite pixel: the canvas is 4 CSS px per sprite pixel, rendered at native
 * resolution so the 1px grid lines stay crisp (no browser rescaling).
 */
const CELL = Math.max(4, Math.round(4 * window.devicePixelRatio));

const cache = new Map<string, HTMLCanvasElement>();

function frameCanvas(name: AnimName, idx: number): HTMLCanvasElement {
  const key = `${name}:${idx}`;
  let c = cache.get(key);
  if (c) return c;
  const px = SIZE * CELL;
  c = document.createElement("canvas");
  c.width = c.height = px;
  const data = toRGBA(rasterize(ANIMS[name].frames[idx]), CELL);
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(data), px, px), 0, 0);
  cache.set(key, c);
  return c;
}

export class Renderer {
  private ctx: CanvasRenderingContext2D;
  private current: AnimName = "idle";
  private frame = 0;
  private acc = 0;
  private last = performance.now();
  private shown = "";

  /**
   * pick() returns the animation that should be playing; onFinish fires once
   * when a non-looping animation reaches its last frame.
   */
  constructor(
    private canvas: HTMLCanvasElement,
    private pick: () => AnimName,
    private onFinish: (name: AnimName) => void,
  ) {
    canvas.width = canvas.height = SIZE * CELL;
    this.ctx = canvas.getContext("2d")!;
    this.ctx.imageSmoothingEnabled = false;
    requestAnimationFrame(this.tick);
  }

  private tick = (now: number) => {
    const want = this.pick();
    if (want !== this.current) {
      this.current = want;
      this.frame = 0;
      this.acc = 0;
    }
    const anim = ANIMS[this.current];
    this.acc += now - this.last;
    this.last = now;
    const step = 1000 / anim.fps;
    while (this.acc >= step) {
      this.acc -= step;
      if (this.frame + 1 < anim.frames.length) this.frame++;
      else if (anim.loop) this.frame = 0;
      else {
        this.acc = 0;
        this.onFinish(this.current);
        break;
      }
    }
    const key = `${this.current}:${this.frame}`;
    if (key !== this.shown) {
      this.shown = key;
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.ctx.drawImage(frameCanvas(this.current, this.frame), 0, 0, this.canvas.width, this.canvas.height);
    }
    requestAnimationFrame(this.tick);
  };
}
