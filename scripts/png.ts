import { deflateSync } from "node:zlib";
import type { Raster } from "../src/sprites/clawd-base";
import { SIZE } from "../src/sprites/palette";
import { toRGBA } from "../src/sprites/pixels";

/** Raster -> filtered RGBA scanlines (filter byte 0 per row), same pixels/grid as the app. */
export function scanlines(raster: Raster, scale: number): Buffer {
  const w = SIZE * scale;
  const rgba = toRGBA(raster, scale);
  const rows: Buffer[] = [];
  for (let y = 0; y < w; y++) {
    rows.push(Buffer.from([0]), Buffer.from(rgba.buffer, y * w * 4, w * 4));
  }
  return Buffer.concat(rows);
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b: Buffer) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const u32 = (...n: number[]) => {
  const b = Buffer.alloc(n.length * 4);
  n.forEach((v, i) => b.writeUInt32BE(v, i * 4));
  return b;
};
const chunk = (type: string, data: Buffer) => {
  const td = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([u32(data.length), td, u32(crc(td))]);
};

/** PNG for one frame, APNG (looping) for several. */
export function encodePng(frames: Buffer[], size: number, fps = 1): Buffer {
  const ihdr = Buffer.concat([u32(size, size), Buffer.from([8, 6, 0, 0, 0])]);
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  const animated = frames.length > 1;
  if (animated) parts.push(chunk("acTL", u32(frames.length, 0)));
  let seq = 0;
  frames.forEach((f, i) => {
    if (animated) {
      // delay = 1/fps s; dispose_op 1 clears to transparent so frames don't smear
      const fctl = Buffer.concat([u32(seq++, size, size, 0, 0), Buffer.from([0, 1, 0, fps, 1, 0])]);
      parts.push(chunk("fcTL", fctl));
    }
    const data = deflateSync(f);
    parts.push(i === 0 ? chunk("IDAT", data) : chunk("fdAT", Buffer.concat([u32(seq++), data])));
  });
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}
