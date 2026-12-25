import type { Raster } from "./clawd-base";
import { PALETTE, SIZE } from "./palette";

/** Brightness kept on grid lines; 1 = no grid. Fainter than example.png on purpose. */
const GRID_SHADE = 0.86;

/** Fill and grid line colour per palette char, as little-endian RGBA words. */
const COLORS = Object.fromEntries(
  Object.entries(PALETTE).map(([ch, hex]) => {
    const word = (f: number) =>
      [1, 3, 5].reduce((n, o, i) => n + (Math.round(parseInt(hex.slice(o, o + 2), 16) * f) << (8 * i)), 0) + 0xff000000;
    return [ch, [word(1), word(GRID_SHADE)]];
  }),
);

/**
 * Raster -> RGBA bytes at `scale` px per sprite pixel. Filled pixels get a faint 1px grid line on
 * their top/left edge, and on the bottom/right edge too where they border transparency, so the
 * sprite's outline is closed like in example.png. Grid is skipped below scale 4 (too heavy).
 */
export function toRGBA(raster: Raster, scale: number): Uint8ClampedArray<ArrayBuffer> {
  const w = SIZE * scale;
  const out = new Uint32Array(w * w);
  const filled = (x: number, y: number) => x < SIZE && y < SIZE && raster[y * SIZE + x] !== ".";
  const grid = scale >= 4;
  for (let cy = 0; cy < SIZE; cy++) {
    for (let cx = 0; cx < SIZE; cx++) {
      if (!filled(cx, cy)) continue;
      const [fill, line] = COLORS[raster[cy * SIZE + cx]];
      const start = (cy * w + cx) * scale;
      for (let py = 0; py < scale; py++) out.fill(fill, start + py * w, start + py * w + scale);
      if (!grid) continue;
      out.fill(line, start, start + scale);
      for (let py = 0; py < scale; py++) out[start + py * w] = line;
      if (!filled(cx + 1, cy)) for (let py = 0; py < scale; py++) out[start + py * w + scale - 1] = line;
      if (!filled(cx, cy + 1)) out.fill(line, start + (scale - 1) * w, start + (scale - 1) * w + scale);
    }
  }
  return new Uint8ClampedArray(out.buffer);
}
