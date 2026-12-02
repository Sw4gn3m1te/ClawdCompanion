import type { Raster } from "./clawd-base";
import { PALETTE, SIZE } from "./palette";

/** Brightness kept on grid lines; 1 = no grid. Fainter than example.png on purpose. */
const GRID_SHADE = 0.86;

/**
 * Raster -> RGBA bytes at `scale` px per sprite pixel. Filled pixels get a faint 1px grid line on
 * their top/left edge, and on the bottom/right edge too where they border transparency, so the
 * sprite's outline is closed like in example.png. Grid is skipped below scale 4 (too heavy).
 */
export function toRGBA(raster: Raster, scale: number): Uint8ClampedArray {
  const w = SIZE * scale;
  const out = new Uint8ClampedArray(w * w * 4);
  const filled = (x: number, y: number) => x >= 0 && y >= 0 && x < SIZE && y < SIZE && raster[y * SIZE + x] !== ".";
  const grid = scale >= 4;
  for (let cy = 0; cy < SIZE; cy++) {
    for (let cx = 0; cx < SIZE; cx++) {
      if (!filled(cx, cy)) continue;
      const hex = PALETTE[raster[cy * SIZE + cx]];
      const rgb = [1, 3, 5].map((o) => parseInt(hex.slice(o, o + 2), 16));
      const right = !filled(cx + 1, cy);
      const bottom = !filled(cx, cy + 1);
      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          const edge =
            grid && (px === 0 || py === 0 || (right && px === scale - 1) || (bottom && py === scale - 1));
          const f = edge ? GRID_SHADE : 1;
          const i = ((cy * scale + py) * w + cx * scale + px) * 4;
          out[i] = rgb[0] * f;
          out[i + 1] = rgb[1] * f;
          out[i + 2] = rgb[2] * f;
          out[i + 3] = 255;
        }
      }
    }
  }
  return out;
}
