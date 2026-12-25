/** Shorter back-and-forth than this (logical px) is positioning, not shaking. */
const MIN_SWING = 40;
const REVERSALS = 4;
const WINDOW_MS = 900;

/** Finds direction reversals along one axis, ignoring wobbles below MIN_SWING. */
class Axis {
  private extreme: number;
  private dir = 0;

  constructor(start: number) {
    this.extreme = start;
  }

  reversed(v: number): boolean {
    const d = v - this.extreme;
    if (d * this.dir > 0) {
      this.extreme = v;
      return false;
    }
    if (Math.abs(d) < MIN_SWING) return false;
    const reversal = this.dir !== 0;
    this.dir = Math.sign(d);
    this.extreme = v;
    return reversal;
  }
}

/** Tells hard shaking (several quick reversals) from ordinary dragging, from window positions. */
export class ShakeDetector {
  private axes: { x: Axis; y: Axis } | null = null;
  private x: number[] = [];
  private y: number[] = [];

  /** Forget everything; call when a drag starts or ends. */
  reset() {
    this.axes = null;
    this.x = [];
    this.y = [];
  }

  /** Feed one position in logical px; true on every reversal that belongs to a shake. */
  move(x: number, y: number, now: number): boolean {
    this.axes ??= { x: new Axis(x), y: new Axis(y) };
    const hit = (axis: Axis, v: number, times: number[]) => {
      if (!axis.reversed(v)) return false;
      times.push(now);
      while (now - times[0] > WINDOW_MS) times.shift();
      return times.length >= REVERSALS;
    };
    const hx = hit(this.axes.x, x, this.x);
    const hy = hit(this.axes.y, y, this.y);
    return hx || hy;
  }
}
