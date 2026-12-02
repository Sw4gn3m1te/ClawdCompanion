// Renders Clawd's idle frame to src-tauri/icons/source.png for `tauri icon`.
import { mkdirSync, writeFileSync } from "node:fs";
import { ANIMS } from "../src/sprites/animations";
import { rasterize } from "../src/sprites/clawd-base";
import { SIZE } from "../src/sprites/palette";
import { encodePng, scanlines } from "./png";

const SCALE = 16;
const raster = rasterize({ ...ANIMS.idle.frames[0], dy: -4 });
mkdirSync("src-tauri/icons", { recursive: true });
writeFileSync("src-tauri/icons/source.png", encodePng([scanlines(raster, SCALE)], SIZE * SCALE));
console.log("wrote src-tauri/icons/source.png");
