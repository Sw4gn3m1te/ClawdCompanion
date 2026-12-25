import { ANIMS, type AnimName } from "./sprites/animations";
import { rasterize } from "./sprites/clawd-base";
import { SIZE } from "./sprites/palette";
import { toRGBA } from "./sprites/pixels";

export class Renderer {
  private ctx: CanvasRenderingContext2D;
  private current: AnimName = "idle";
  private frame = 0;
  /** When the next frame is due. */
  private due = 0;
  private timer: number | undefined;
  private paused = false;
  private shown = "";
  /** Device px per sprite pixel; 0 until the first fit(). */
  private cell = 0;

  /**
   * pick() returns the animation that should be playing; onFinish fires once
   * when a non-looping animation reaches its last frame.
   */
  constructor(
    private canvas: HTMLCanvasElement,
    private pick: () => AnimName,
    private onFinish: (name: AnimName) => void,
  ) {
    this.ctx = canvas.getContext("2d")!;
    this.wake();
  }

  /**
   * Fills a window of width x height device px with the largest whole number of device px per
   * sprite pixel, so nothing is ever rescaled; a remainder is left free at the sides and the top.
   */
  fit(width: number, height: number) {
    const cell = Math.max(1, Math.floor(Math.min(width, height) / SIZE));
    const px = SIZE * cell;
    const css = (n: number) => `${n / window.devicePixelRatio}px`;
    Object.assign(this.canvas.style, {
      width: css(px),
      height: css(px),
      left: css(Math.floor((width - px) / 2)),
      top: css(height - px),
    });
    if (cell === this.cell) return;
    this.cell = cell;
    this.canvas.width = this.canvas.height = px;
    this.shown = "";
    this.wake();
  }

  /** One long scene lets the other in only at a calm point; everything else switches at once. */
  private mayLeaveFor(want: AnimName) {
    const { calm } = ANIMS[this.current];
    return !calm || !ANIMS[want].calm || calm.some(([from, to]) => this.frame >= from && this.frame <= to);
  }

  /**
   * Shows what pick() wants now; call after anything that may change it. A timer per frame, not
   * requestAnimationFrame: that would wake the CPU at display rate for 2-12 frames a second.
   */
  wake = () => {
    if (this.paused) return;
    const now = performance.now();
    if (!this.follow(now) && now >= this.due) {
      this.advance();
      // one frame at a time: after a pause (hidden window, standby) nothing is skipped or caught up
      const step = this.step();
      this.due = now - this.due < step ? this.due + step : now + step;
      this.follow(now);
    }
    this.draw();
    clearTimeout(this.timer);
    this.timer = window.setTimeout(this.wake, Math.max(0, this.due - now));
  };

  /** Stops the clock while nobody can see him. */
  pause(on: boolean) {
    this.paused = on;
    if (on) clearTimeout(this.timer);
    else this.wake();
  }

  private step = () => 1000 / ANIMS[this.current].fps;

  /** Switches to the wanted animation; true if it did. */
  private follow(now: number) {
    const want = this.pick();
    if (want === this.current || !this.mayLeaveFor(want)) return false;
    this.current = want;
    this.frame = 0;
    this.due = now + this.step();
    return true;
  }

  private advance() {
    const anim = ANIMS[this.current];
    if (this.frame + 1 < anim.frames.length) this.frame++;
    else if (anim.loop) this.frame = 0;
    else this.onFinish(this.current);
  }

  private draw() {
    const key = `${this.current}:${this.frame}`;
    if (!this.cell || key === this.shown) return;
    this.shown = key;
    // drawn afresh on every frame change: cheap, and caching long animations would take tens of MB
    const px = SIZE * this.cell;
    const data = toRGBA(rasterize(ANIMS[this.current].frames[this.frame]), this.cell);
    this.ctx.putImageData(new ImageData(data, px, px), 0, 0);
  }
}
