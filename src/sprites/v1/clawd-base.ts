import { SIZE } from "./palette";

export type EyeKind = "open" | "closed" | "up" | "down" | "wide" | "big" | "happy" | "x";
export type ArmKind = "side" | "up" | "front" | "tap" | "chin" | "hold" | "type";
export type LegKind = "stand" | "stepA" | "stepB" | "dangle";

export interface Stamp {
  grid: string[];
  x: number;
  y: number;
  /** moves with breathing (bodyDy) instead of staying on the ground */
  withBody?: boolean;
}

export interface Pose {
  dx?: number;
  dy?: number;
  bodyDy?: number;
  eyes?: EyeKind;
  eyeDx?: number;
  armL?: ArmKind;
  armR?: ArmKind;
  legs?: LegKind;
  props?: Stamp[];
}

export type Raster = string[]; // SIZE*SIZE palette chars, "." = transparent

const BODY = { x: 7, y: 11, w: 18, h: 12 };
const LEG_XS = [8, 12, 18, 22];
const EYE_L = 11;
const EYE_R = 19;
const EYE_Y = 14;

const EYES: Record<EyeKind, { grid: string[]; ox: number; oy: number }> = {
  open: { grid: ["kk", "kk", "kk"], ox: 0, oy: 0 },
  closed: { grid: ["kk"], ox: 0, oy: 2 },
  up: { grid: ["kk", "kk"], ox: 0, oy: -1 },
  down: { grid: ["kk", "kk"], ox: 0, oy: 1 },
  wide: { grid: ["wk", "kk", "kk"], ox: 0, oy: 0 },
  big: { grid: ["wkk", "kkk", "kkk", "kkk"], ox: 0, oy: -1 },
  happy: { grid: [".k.", "k.k"], ox: -1, oy: 1 },
  x: { grid: ["k.k", ".k.", "k.k"], ox: -1, oy: 0 },
};

// Left-side arm stamps in absolute coords; right side is mirrored.
const ARMS: Record<ArmKind, Stamp> = {
  side: { grid: ["ooo", "ooo"], x: 4, y: 15 },
  up: { grid: ["oo", "oo", "oo", "oo", "oo", "oo", "oo"], x: 5, y: 9 },
  front: { grid: ["dddd", "dddd"], x: 8, y: 18 },
  tap: { grid: ["dddd", "dddd"], x: 8, y: 20 },
  chin: { grid: ["ddd", "ddd"], x: 9, y: 18 },
  hold: { grid: ["ooooo", "ooooo"], x: 4, y: 19 },
  type: { grid: ["oooo", "oooo"], x: 6, y: 23 },
};

function mirror(s: Stamp): Stamp {
  const w = s.grid[0].length;
  return { ...s, grid: s.grid.map((r) => [...r].reverse().join("")), x: SIZE - 1 - (s.x + w - 1) };
}

function stamp(buf: Raster, grid: string[], x: number, y: number) {
  grid.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) {
      const ch = row[i];
      const px = x + i;
      const py = y + j;
      if (ch === "." || px < 0 || py < 0 || px >= SIZE || py >= SIZE) continue;
      buf[py * SIZE + px] = ch;
    }
  });
}

function rect(w: number, h: number, ch: string): string[] {
  return Array.from({ length: h }, () => ch.repeat(w));
}

export function rasterize(p: Pose): Raster {
  const buf: Raster = new Array(SIZE * SIZE).fill(".");
  const dx = p.dx ?? 0;
  const dy = p.dy ?? 0;
  const by = dy + (p.bodyDy ?? 0);

  const legs = p.legs ?? "stand";
  LEG_XS.forEach((lx, i) => {
    let h = 3;
    let x = lx;
    if (legs === "stepA" && i % 2 === 0) h = 2;
    if (legs === "stepB" && i % 2 === 1) h = 2;
    if (legs === "dangle") {
      h = 5;
      x += i < 2 ? -1 : 1;
    }
    stamp(buf, rect(2, h, "o"), x + dx, BODY.y + BODY.h + dy);
  });

  stamp(buf, rect(BODY.w, BODY.h - 1, "o"), BODY.x + dx, BODY.y + by);
  stamp(buf, rect(BODY.w, 1, "d"), BODY.x + dx, BODY.y + BODY.h - 1 + by);

  const eye = EYES[p.eyes ?? "open"];
  const edx = p.eyeDx ?? 0;
  for (const ex of [EYE_L, EYE_R]) stamp(buf, eye.grid, ex + eye.ox + edx + dx, EYE_Y + eye.oy + by);

  const al = ARMS[p.armL ?? "side"];
  const ar = mirror(ARMS[p.armR ?? "side"]);
  stamp(buf, al.grid, al.x + dx, al.y + by);
  stamp(buf, ar.grid, ar.x + dx, ar.y + by);

  for (const s of p.props ?? []) stamp(buf, s.grid, s.x + dx, s.y + (s.withBody ? by : dy));
  return buf;
}

const CODE_LINES = ["GGGnBBBBnnnn", "nnPPPnyyyynn", "nnnnBBBBBnnn", "nnGGnPPPPPnn", "GGGGnnnnnnnn"];

/** Laptop facing the viewer; `lines` rows of code typed so far, blinking cursor after. */
export function laptop(lines: number, cursor: boolean): string[] {
  const rows = CODE_LINES.map((l, i) => {
    if (i < lines) return l;
    if (i === lines && cursor) return (l.match(/^n*/)![0] + "w").padEnd(12, "n");
    return "n".repeat(12);
  });
  return [".mmmmmmmmmmmmmm.", ...rows.map((r) => `.m${r}m.`), ".mmmmmmmmmmmmmm.", "cccccccccccccccc"];
}

const WORDS = "kkkpkkpkkk";

/**
 * Sheet of paper with a title and two ruled lines; `progress` (0-20) pixels of words written.
 * Written lines sit low on the sheet so the pencil never crosses Clawd's eyes.
 */
export function paperSheet(progress: number): string[] {
  const line = (n: number) => "p" + WORDS.slice(0, n) + "c".repeat(10 - n) + "p";
  const blank = "pppppppppppp";
  return [blank, "pnnnnnpppppp", blank, line(Math.min(10, progress)), blank, line(Math.max(0, progress - 10)), blank];
}

export const PROPS = {
  book: [
    ".ppppppplppppppp.",
    "vpllllpplppllllpv",
    "vppppppplpppppppv",
    "vplllppplppllllpv",
    "vppppppplpppppppv",
    "vpllllpplpplllppv",
    "vvvvvvvvvvvvvvvvv",
  ],
  // two extra rows on top: the right page mid-turn
  bookFlip: [
    ".........pp......",
    ".........ppp.....",
    ".ppppppplppppppp.",
    "vpllllpplpppppppv",
    "vppppppplpppppppv",
    "vplllppplpppppppv",
    "vppppppplpppppppv",
    "vpllllpplpppppppv",
    "vvvvvvvvvvvvvvvvv",
  ],
  // magnified eye drawn inside the glass
  lens: [
    "..mmmmm.....",
    ".mgggggm....",
    "mgggggggm...",
    "mggwkkggm...",
    "mggkkkggm...",
    "mggkkkggm...",
    "mggggggwm...",
    ".mgggggm....",
    "..mmmmmuu...",
    ".......uuu..",
    "........uuu.",
    ".........uu.",
  ],
  // tip at (1,6); the 'd' pixels are Clawd's claw gripping it
  pencil: [".kPPk", ".kmmk", ".kyyk", "kyykd", "kyykd", "khhk.", ".kk.."],
  hammerUp: ["mmmmm", "mmmmm", "..u..", "..u..", "..u..", "..u.."],
  hammerMid: ["....mm", "...mmm", "..umm.", ".u....", "u....."],
  hammerDown: [".u..", ".u..", "mmmm", "mmmm"],
  nail: ["mmm", ".m."],
  plank: ["uuuuuuuu", "uuuuuuuu"],
  impact: ["y....y", "......", "y....y"],
  bangYellow: ["yy", "yy", "yy", "yy", "..", "yy"],
  sweat: [".b", "bb", "bb"],
  sparkle: [".y.", "yyy", ".y."],
  dot: ["k"],
  bang: ["r", "r", "r", ".", "r"],
  zz: ["zzz", ".z.", "zzz"],
  zzBig: ["zzzz", "..z.", ".z..", "zzzz"],
};
