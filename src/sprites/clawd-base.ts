import { SIZE } from "./palette";

export type EyeKind = "open" | "closed" | "up" | "down" | "wide" | "big" | "happy" | "x" | Spiral;
/** Spiral eyes in four rotations, for a spinning look. */
export type Spiral = "spiral0" | "spiral1" | "spiral2" | "spiral3";
export type ArmKind = "side" | "up" | "half" | "lift" | "hold" | "type" | "tap";
/** "tucked" = lying down (see drawLying) */
export type LegKind = "stand" | "stepA" | "stepB" | "dangle" | "tucked";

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

// Proportions follow example.png: 16x12 body, 2x2 eyes high up, 4x4 arms, 2x4 legs.
const BODY = { x: 8, y: 10, w: 16, h: 12 };
const LEG_XS = [8, 12, 18, 22];
const LEG_H = 4;
const EYE_X = 10;
const EYE_Y = 12;

const rotate = (g: string[]) => g[0].split("").map((_, x) => g.map((row) => row[x]).reverse().join(""));
const SPIRAL = ["kkkkk", "wwwwk", "kkkwk", "kwwwk", "kkkkk"];
const spiral = (turns: number) => ({ grid: Array.from({ length: turns }).reduce<string[]>(rotate, SPIRAL), ox: -1, oy: -1 });

const EYES: Record<EyeKind, { grid: string[]; ox: number; oy: number }> = {
  open: { grid: ["kk", "kk"], ox: 0, oy: 0 },
  closed: { grid: ["kk"], ox: 0, oy: 1 },
  up: { grid: ["kk", "kk"], ox: 0, oy: -1 },
  down: { grid: ["kk", "kk"], ox: 0, oy: 1 },
  wide: { grid: ["wk", "kk"], ox: 0, oy: 0 },
  big: { grid: ["wkk", "kkk", "kkk"], ox: -1, oy: -1 },
  happy: { grid: [".kk.", "k..k"], ox: -1, oy: 0 },
  x: { grid: ["k.k", ".k.", "k.k"], ox: -1, oy: 0 },
  spiral0: spiral(0),
  spiral1: spiral(1),
  spiral2: spiral(2),
  spiral3: spiral(3),
};

export const block = (w: number, h: number, ch = "o") => Array.from({ length: h }, () => ch.repeat(w));

// Left-side arm stamps in absolute coords; right side is mirrored.
const ARMS: Record<ArmKind, Stamp> = {
  side: { grid: block(4, 4), x: 4, y: 14 },
  up: { grid: block(4, 8), x: 4, y: 6 },
  half: { grid: block(4, 4), x: 4, y: 10 },
  lift: { grid: block(4, 4), x: 4, y: 12 },
  hold: { grid: block(6, 4), x: 4, y: 17 },
  type: { grid: block(5, 4), x: 4, y: 19 },
  tap: { grid: block(5, 4), x: 4, y: 20 },
};

const mirrorX = (x: number, w: number) => SIZE - 1 - (x + w - 1);

function mirror(s: Stamp): Stamp {
  return { ...s, x: mirrorX(s.x, s.grid[0].length) };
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

export function rasterize(p: Pose): Raster {
  const buf: Raster = new Array(SIZE * SIZE).fill(".");
  const dx = p.dx ?? 0;
  const dy = p.dy ?? 0;
  const by = dy + (p.bodyDy ?? 0);

  const legs = p.legs ?? "stand";
  if (legs === "tucked") {
    drawLying(buf, p, dx, dy, p.bodyDy ?? 0);
    for (const s of p.props ?? []) stamp(buf, s.grid, s.x + dx, s.y + dy);
    return buf;
  }

  LEG_XS.forEach((lx, i) => {
    let h = LEG_H;
    let x = lx;
    if (legs === "stepA" && i % 2 === 0) h = 3;
    if (legs === "stepB" && i % 2 === 1) h = 3;
    if (legs === "dangle") {
      h = 6;
      x += i < 2 ? -1 : 1;
    }
    stamp(buf, block(2, h), x + dx, BODY.y + BODY.h + dy);
  });

  stamp(buf, block(BODY.w, BODY.h), BODY.x + dx, BODY.y + by);

  // right eye is placed mirrored so wider eye shapes stay symmetric
  const eye = EYES[p.eyes ?? "open"];
  const edx = p.eyeDx ?? 0;
  const lx = EYE_X + eye.ox;
  for (const ex of [lx, mirrorX(lx, eye.grid[0].length)]) stamp(buf, eye.grid, ex + edx + dx, EYE_Y + eye.oy + by);

  const al = ARMS[p.armL ?? "side"];
  const ar = mirror(ARMS[p.armR ?? "side"]);
  stamp(buf, al.grid, al.x + dx, al.y + by);
  stamp(buf, ar.grid, ar.x + dx, ar.y + by);

  for (const s of p.props ?? []) stamp(buf, s.grid, s.x + dx, s.y + (s.withBody ? by : dy));
  return buf;
}

/**
 * Lying-down "loaf" (follows sleep.png): upper body with the four legs poking up as nubs,
 * on a wider strip where the flat claws merge into the body; dash eyes; always asleep.
 * `breath` (0/1) lowers the top of the body so it breathes without leaving the ground.
 */
function drawLying(buf: Raster, p: Pose, dx: number, dy: number, breath: number) {
  const ground = BODY.y + BODY.h + LEG_H; // first row below the feet
  const strip = { x: 5, w: 22, h: 5 };
  const top = ground - strip.h - 6 + breath;
  stamp(buf, block(strip.w, strip.h), strip.x + dx, ground - strip.h + dy);
  stamp(buf, block(BODY.w, ground - strip.h - top), BODY.x + dx, top + dy);
  for (const nx of [10, 13, 17, 20]) stamp(buf, block(2, 2), nx + dx, top - 2 + dy);
  const eyeY = ground - strip.h - 2 + dy;
  for (const ex of [10, mirrorX(10, 3)]) stamp(buf, ["kkk"], ex + (p.eyeDx ?? 0) + dx, eyeY);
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

const TERMINAL_OUTPUT = ["Gnwwwwnnnn", "ncccnccnnn", "nccccnnnnn", "Gnwwwnnnnn", "nccnccccnn", "ncccnnnnnn"];

/** Small terminal window showing 3 output lines, scrolled by `scroll` lines. */
export function terminal(scroll: number): string[] {
  const blank = "nnnnnnnnnnnn";
  const rows = [0, 1, 2].flatMap((r) => [`n${TERMINAL_OUTPUT[(scroll + r) % TERMINAL_OUTPUT.length]}n`, blank]);
  return ["mrmymGmmmmmm", blank, ...rows];
}

/** Thought cloud with `dots` (0-3) dots filled in. */
export function thoughtCloud(dots: number): string[] {
  const inner = [0, 1, 2].map((d) => (d < dots ? "n" : "w")).join("w");
  return ["..lll.lll..", ".lwwwlwwwl.", "lwwwwwwwwwl", `lww${inner}wwl`, ".lwwwwwwwl.", "..lllllll.."];
}

/** Speech bubble with `chars` (0-14) pixels of text over two lines; tail points down-left. */
export function speechBubble(chars: number): string[] {
  const line = (k: number) => "n".repeat(Math.max(0, Math.min(7, k))).padEnd(7, "w");
  return [
    ".lllllllll.",
    "lwwwwwwwwwl",
    `lw${line(chars)}wl`,
    "lwwwwwwwwwl",
    `lw${line(chars - 7)}wl`,
    "lwwwwwwwwwl",
    ".lllllllll.",
    ".ll........",
    "l..........",
  ];
}

const SUBPIXELS = [-0.4, -0.2, 0, 0.2, 0.4];
/** Whether a shape covers at least half of the pixel; sampling only its centre gives ragged edges. */
const covers = (inside: (x: number, y: number) => boolean, x: number, y: number) =>
  SUBPIXELS.flatMap((a) => SUBPIXELS.filter((b) => inside(x + a, y + b))).length >= 13;

/** 13x13 gear with 6 teeth, turned counterclockwise by `turn` (1 = one tooth, looks the same again). */
export function gear(turn: number): string[] {
  const inside = (x: number, y: number) =>
    Math.hypot(x, y) <= (Math.cos(6 * Math.atan2(-y, x) - turn * 2 * Math.PI) > -0.2 ? 6.6 : 4.2);
  return Array.from({ length: 13 }, (_, j) =>
    Array.from({ length: 13 }, (_, i) => {
      const r = Math.hypot(i - 6, j - 6);
      if (r < 1.5) return "n";
      return covers(inside, i - 6, j - 6) ? (r > 3.2 ? "m" : "l") : ".";
    }).join(""),
  );
}

/** Small Clawd (8x6) running with both claws up; `step` alternates the legs. */
export const miniClawd = (step: number): string[] => [
  "oooooooo",
  "ookookoo",
  ".oooooo.",
  ".oooooo.",
  ".o.oo.o.",
  step ? "...o..o." : ".o..o...",
];

export const PROPS = {
  // round bubble with a "?", shown while Clawd waits for the user's answer
  questionBubble: [
    "..lllll..",
    ".lwwwwwl.",
    "lwwnnnwwl",
    "lwnwwwnwl",
    "lwwwwwnwl",
    "lwwwwnwwl",
    "lwwwnwwwl",
    "lwwwnwwwl",
    ".lwwwwwl.",
    "..lllll..",
  ],
  book: [
    ".pppppppllppppppp.",
    "vpllllppllppllllpv",
    "vpppppppllpppppppv",
    "vplllpppllppllllpv",
    "vpppppppllpppppppv",
    "vpllllppllpplllppv",
    "vvvvvvvvvvvvvvvvvv",
  ],
  // two extra rows on top: the right page mid-turn
  bookFlip: [
    "..........pp......",
    "..........ppp.....",
    ".pppppppllppppppp.",
    "vpllllppllpppppppv",
    "vpppppppllpppppppv",
    "vplllpppllpppppppv",
    "vpppppppllpppppppv",
    "vpllllppllpppppppv",
    "vvvvvvvvvvvvvvvvvv",
  ],
  // slightly magnified eye drawn inside the glass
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
  // 5x3 head ('n' = striking face) on a wooden handle: raised, mid-swing (45°), on the nail
  hammerUp: ["nnnnn", "mmmmm", "mmmmm", "..u..", "..u..", "..u.."],
  hammerMid: ["..n....", ".mmn...", "..mmn..", "...mmn.", "..u.mmn", ".u...mm", "u......"],
  hammerDown: ["..mmm", "..mmm", "uummm", "..mmm", "..nnn"],
  swoosh: ["ll...", "..l..", "...l."],
  nail: ["cccc", ".mm.", ".mm."],
  woodBlock: ["DDDDDDDD", "DhhhhhhD", "DuuDuuuD", "DDDDDDDD"],
  impact: ["y.....y", ".......", "y.....y"],
  bangYellow: ["yy", "yy", "yy", "yy", "..", "yy"],
  bang: ["rr", "rr", "rr", "rr", "..", "rr"],
  hardHat: ["......yyyy......", "....yyywwyyy....", "...yyyywwyyyy...", "..yyyyywwyyyyy..", "hhhhhhhhhhhhhhhh"],
  crate: [
    "uuuuuuuuuuuuuuuuuu",
    "uDDDDDDDDDDDDDDDDu",
    "uuuuuuuuuuuuuuuuuu",
    "uDDDDDDDDDDDDDDDDu",
    "uuuuuuuuuuuuuuuuuu",
  ],
  // what the small Clawds carry
  cargoPaper: ["pppppp", "pllllp", "pppppp", "pllllp"],
  cargoCode: ["nnnnnn", "nGGBBn", "nPPPnn", "nnnnnn"],
  cargoBook: ["vvvvvv", "vppppv", "vvyyvv", "vvvvvv"],
  // jaw down, light steel with a dark outline to show on any background
  spanner: [
    "...nnnn...",
    "..nccccn..",
    "..nccccn..",
    "..nccccn..",
    "..nccccn..",
    "...nccn...",
    "...nccn...",
    "...nccn...",
    "...nccn...",
    "..nccccn..",
    ".nccccccn.",
    "ncccnncccn",
    "nccn..nccn",
    "nccn..nccn",
    ".nn....nn.",
  ],
  sparkle: [".y.", "yyy", ".y."],
  zz: ["zzzzz", "...z.", "..z..", ".z...", "zzzzz"],
};
