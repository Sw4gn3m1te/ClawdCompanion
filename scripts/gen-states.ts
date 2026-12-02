// Renders every animation to docs/states/<name>.png (animated APNG) for the README.
import { mkdirSync, writeFileSync } from "node:fs";
import { ANIMS, type AnimName } from "../src/sprites/animations";
import { rasterize } from "../src/sprites/clawd-base";
import { SIZE } from "../src/sprites/palette";
import { encodePng, scanlines } from "./png";

const SCALE = 4;
mkdirSync("docs/states", { recursive: true });
for (const [name, anim] of Object.entries(ANIMS) as [AnimName, (typeof ANIMS)[AnimName]][]) {
  const frames = anim.frames.map((p) => scanlines(rasterize(p), SCALE));
  writeFileSync(`docs/states/${name}.png`, encodePng(frames, SIZE * SCALE, anim.fps));
}
console.log(`wrote ${Object.keys(ANIMS).length} previews to docs/states/`);
