import { laptop, paperSheet, PROPS, type Pose } from "./clawd-base";

export type AnimName =
  | "idle"
  | "sleep"
  | "wave"
  | "listening"
  | "thinking"
  | "talking"
  | "reading"
  | "searching"
  | "writing"
  | "coding"
  | "building"
  | "running"
  | "working"
  | "happy"
  | "surprised"
  | "error"
  | "dragged";

export interface Anim {
  frames: Pose[];
  fps: number;
  loop: boolean;
}

const breathe = (i: number, period = 8) => (i % period < period / 2 ? 0 : 1);

const idle: Pose[] = Array.from({ length: 16 }, (_, i) => ({
  bodyDy: breathe(i),
  eyes: i === 13 ? "closed" : "open",
  eyeDx: i >= 8 && i <= 9 ? -1 : i === 10 ? 1 : 0,
  armR: i === 5 || i === 6 ? "front" : "side",
}));

const zPath = [
  { x: 23, y: 8 },
  { x: 24, y: 6 },
  { x: 25, y: 4 },
  { x: 26, y: 2 },
];
const sleep: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  bodyDy: i < 4 ? 1 : 2,
  eyes: "closed",
  props: [
    { grid: PROPS.zz, ...zPath[i % 4] },
    ...(i % 4 >= 2 ? [{ grid: PROPS.zzBig, x: 26, y: (i % 4) - 2 }] : []),
  ],
}));

const wave: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  eyes: "happy",
  armR: i % 2 === 0 ? "up" : "side",
  bodyDy: i % 2,
}));

const listening: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  eyes: i === 6 ? "closed" : "wide",
  eyeDx: -1,
  bodyDy: breathe(i, 4),
  dy: -1,
}));

const thinking: Pose[] = Array.from({ length: 6 }, (_, i) => ({
  eyes: "up",
  eyeDx: 1,
  armR: "chin",
  bodyDy: breathe(i, 6),
  props: [0, 1, 2]
    .filter((d) => d <= i % 3)
    .map((d) => ({ grid: PROPS.dot, x: 21 + d * 3, y: 7 - d })),
}));

const talking: Pose[] = Array.from({ length: 4 }, (_, i) => ({
  eyes: i === 1 ? "happy" : "open",
  armR: i === 3 ? "front" : "side",
  bodyDy: i % 2,
  armL: i === 1 ? "front" : "side",
}));

const reading: Pose[] = Array.from({ length: 12 }, (_, i) => {
  const flip = i === 10;
  return {
    eyes: i === 11 ? "closed" : "down",
    eyeDx: flip ? 1 : [-1, 0, 1][i % 3],
    armL: "hold",
    armR: "hold",
    bodyDy: breathe(i, 12),
    props: [{ grid: flip ? PROPS.bookFlip : PROPS.book, x: 7, y: flip ? 15 : 17, withBody: true }],
  };
});

// Lens sits over the right eye, slightly magnifying it.
const lensPath = [
  { x: 16, y: 11 },
  { x: 17, y: 11 },
  { x: 17, y: 12 },
  { x: 16, y: 12 },
  { x: 15, y: 12 },
  { x: 15, y: 11 },
];
const searching: Pose[] = Array.from({ length: 12 }, (_, i) => ({
  eyes: i === 9 ? "closed" : "open",
  eyeDx: lensPath[i % 6].x - 16,
  armR: "hold",
  props: [{ grid: PROPS.lens, ...lensPath[i % 6] }],
}));

const writing: Pose[] = Array.from({ length: 14 }, (_, i) => {
  const p = Math.min(i * 2, 20);
  const tip = p < 10 ? { x: 10 + p, y: 23 } : { x: 10 + p - 10, y: 25 };
  return {
    eyes: i >= 11 ? "happy" : "down",
    eyeDx: tip.x < 15 ? -1 : 1,
    armL: "hold",
    props: [
      { grid: paperSheet(p), x: 9, y: 20 },
      // pencil tip is at (1,6) in its grid; nudge it sideways on odd frames for a scribble wiggle
      { grid: PROPS.pencil, x: tip.x - 1 - (i % 2), y: tip.y - 6 },
    ],
  };
});

const coding: Pose[] = Array.from({ length: 12 }, (_, i) => ({
  eyes: "down",
  eyeDx: i % 4 === 3 ? 1 : 0,
  armL: i % 2 === 0 ? "type" : "hold",
  armR: i % 2 === 1 ? "type" : "hold",
  props: [{ grid: laptop(Math.floor(i / 2), i % 2 === 0), x: 8, y: 17 }],
}));

const plankProps = [
  { grid: PROPS.plank, x: 24, y: 24 },
  { grid: PROPS.nail, x: 27, y: 22 },
];
const building: Pose[] = (["up", "up", "mid", "hit", "down", "mid"] as const).map((s) => ({
  eyes: s === "hit" ? "closed" : "down",
  eyeDx: 1,
  armR: s === "up" ? "up" : "side",
  bodyDy: s === "hit" ? 1 : 0,
  props: [
    ...plankProps,
    s === "up"
      ? { grid: PROPS.hammerUp, x: 24, y: 3 }
      : s === "mid"
        ? { grid: PROPS.hammerMid, x: 25, y: 10 }
        : { grid: PROPS.hammerDown, x: 26, y: 18 },
    ...(s === "hit" ? [{ grid: PROPS.impact, x: 25, y: 20 }] : []),
  ],
}));

const surpriseDy = [-3, -2, 0, 0, 0, 0, 0, 0, 0, 0];
const surprised: Pose[] = surpriseDy.map((dy, i) => ({
  dy,
  eyes: "big",
  armL: i < 3 ? "up" : "side",
  armR: i < 3 ? "up" : "side",
  legs: dy < 0 ? "dangle" : "stand",
  props: [{ grid: PROPS.bangYellow, x: 15, y: 2 + (i % 2) }],
}));

const running: Pose[] = Array.from({ length: 4 }, (_, i) => ({
  eyes: "wide",
  legs: i % 2 === 0 ? "stepA" : "stepB",
  dx: i < 2 ? 0 : 1,
  bodyDy: i % 2,
  armL: i % 2 === 0 ? "up" : "side",
  armR: i % 2 === 1 ? "up" : "side",
  props: [{ grid: PROPS.sweat, x: 26, y: 8 + (i % 2), withBody: true }],
}));

const working: Pose[] = Array.from({ length: 4 }, (_, i) => ({
  eyes: "open",
  eyeDx: i < 2 ? -1 : 1,
  legs: i % 2 === 0 ? "stepA" : "stepB",
  armR: "front",
  props: [{ grid: PROPS.sparkle, x: i < 2 ? 3 : 26, y: 6 }],
}));

const hopY = [0, -2, -4, -5, -4, -2, 0, 0];
const happy: Pose[] = hopY.map((y, i) => ({
  dy: y,
  eyes: "happy",
  armL: "up",
  armR: "up",
  legs: y < 0 ? "dangle" : "stand",
  props:
    i % 2 === 0
      ? [
          { grid: PROPS.sparkle, x: 1, y: 6 },
          { grid: PROPS.sparkle, x: 28, y: 4 },
        ]
      : [{ grid: PROPS.sparkle, x: 2, y: 2 }],
}));

const error: Pose[] = Array.from({ length: 16 }, (_, i) => ({
  dx: i < 6 ? [-1, 1][i % 2] : 0,
  eyes: "x",
  props: [{ grid: PROPS.bang, x: 15, y: 4 }],
}));

const dragged: Pose[] = Array.from({ length: 4 }, (_, i) => ({
  eyes: "wide",
  legs: "dangle",
  armL: "up",
  armR: "up",
  dx: [0, 1, 0, -1][i],
}));

export const ANIMS: Record<AnimName, Anim> = {
  idle: { frames: idle, fps: 4, loop: true },
  sleep: { frames: sleep, fps: 2, loop: true },
  wave: { frames: wave, fps: 6, loop: false },
  listening: { frames: listening, fps: 4, loop: true },
  thinking: { frames: thinking, fps: 4, loop: true },
  talking: { frames: talking, fps: 8, loop: true },
  reading: { frames: reading, fps: 4, loop: true },
  searching: { frames: searching, fps: 4, loop: true },
  writing: { frames: writing, fps: 6, loop: true },
  coding: { frames: coding, fps: 6, loop: true },
  building: { frames: building, fps: 8, loop: true },
  running: { frames: running, fps: 10, loop: true },
  working: { frames: working, fps: 6, loop: true },
  happy: { frames: happy, fps: 10, loop: false },
  surprised: { frames: surprised, fps: 8, loop: false },
  error: { frames: error, fps: 10, loop: false },
  dragged: { frames: dragged, fps: 6, loop: true },
};
