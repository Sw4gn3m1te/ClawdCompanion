import { laptop, paperSheet, PROPS, speechBubble, terminal, thoughtCloud, type Pose } from "./clawd-base";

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
  | "asking"
  | "dragged";

export interface Anim {
  frames: Pose[];
  fps: number;
  loop: boolean;
}

const breathe = (i: number, period = 8) => (i % period < period / 2 ? 0 : 1);

// 8s loop: two blinks, one glance, and a single small claw lift
const idle: Pose[] = Array.from({ length: 32 }, (_, i) => ({
  bodyDy: breathe(i),
  eyes: i === 13 || i === 29 ? "closed" : "open",
  eyeDx: i >= 8 && i <= 9 ? -1 : i === 10 ? 1 : 0,
  armR: i === 21 || i === 22 ? "lift" : "side",
}));

// Lying "loaf" (see sleep.png) with a single Z slowly floating up above the centre.
const sleep: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  legs: "tucked",
  bodyDy: i < 4 ? 0 : 1,
  props: [{ grid: PROPS.zz, x: 14, y: 6 - Math.floor(i / 2) }],
}));

const wave: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  eyes: "happy",
  armR: i % 2 === 0 ? "up" : "half",
  bodyDy: i % 2,
}));

const listening: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  eyes: i === 6 ? "closed" : "wide",
  eyeDx: -1,
  bodyDy: breathe(i, 4),
  dy: -1,
}));

const thinking: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  eyes: "up",
  eyeDx: 1,
  // tap-tap on the chin, then a pause
  armL: i === 1 || i === 3 ? "lift" : "half",
  bodyDy: breathe(i),
  props: [
    { grid: ["l"], x: 20, y: 8 },
    { grid: ["ll", "ll"], x: 21, y: 6 },
    { grid: thoughtCloud(Math.min(3, Math.floor(i / 2))), x: 20, y: 0 },
  ],
}));

const talking: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  eyes: i === 5 ? "happy" : "open",
  armR: i % 4 < 2 ? "half" : "side",
  bodyDy: i % 2,
  props: [{ grid: speechBubble((i + 1) * 2), x: 20, y: 0 }],
}));

const reading: Pose[] = Array.from({ length: 12 }, (_, i) => {
  const flip = i === 10;
  return {
    eyes: i === 11 ? "closed" : "down",
    eyeDx: flip ? 1 : [-1, 0, 1][i % 3],
    armL: "hold",
    armR: "hold",
    bodyDy: breathe(i, 12),
    props: [{ grid: flip ? PROPS.bookFlip : PROPS.book, x: 7, y: flip ? 14 : 16, withBody: true }],
  };
});

// Lens sits over the right eye, slightly magnifying it.
const lensPath = [
  { x: 16, y: 8 },
  { x: 17, y: 8 },
  { x: 17, y: 9 },
  { x: 16, y: 9 },
  { x: 15, y: 9 },
  { x: 15, y: 8 },
];
const searching: Pose[] = Array.from({ length: 12 }, (_, i) => ({
  eyes: i === 9 ? "closed" : "open",
  eyeDx: lensPath[i % 6].x - 16,
  armR: "hold",
  props: [{ grid: PROPS.lens, ...lensPath[i % 6] }],
}));

const writing: Pose[] = Array.from({ length: 14 }, (_, i) => {
  const p = Math.min(i * 2, 20);
  const tip = p < 10 ? { x: 11 + p, y: 21 } : { x: 11 + p - 10, y: 23 };
  return {
    eyes: i >= 11 ? "happy" : "down",
    eyeDx: tip.x < 16 ? -1 : 1,
    armL: "hold",
    props: [
      { grid: paperSheet(p), x: 10, y: 18 },
      // pencil tip is at (1,6) in its grid; nudge it sideways on odd frames for a scribble wiggle
      { grid: PROPS.pencil, x: tip.x - 1 - (i % 2), y: tip.y - 6 },
    ],
  };
});

const coding: Pose[] = Array.from({ length: 12 }, (_, i) => ({
  eyes: "down",
  eyeDx: i % 4 === 3 ? 1 : 0,
  armL: i % 2 === 0 ? "tap" : "type",
  armR: i % 2 === 1 ? "tap" : "type",
  props: [{ grid: laptop(Math.floor(i / 2), i % 2 === 0), x: 8, y: 16 }],
}));

// Clawd steps 3px left (dx) to make room for the swing; prop x values are pre-shift, hence +SHIFT.
const SHIFT = 3;
const at = (grid: string[], x: number, y: number) => ({ grid, x: x + SHIFT, y });
const target = [at(PROPS.woodBlock, 24, 22), at(PROPS.nail, 26, 19)];
// "swing" is the downswing (with motion trail), "lift" the way back up
const building: Pose[] = (["up", "up", "swing", "hit", "down", "lift"] as const).map((s) => ({
  dx: -SHIFT,
  eyes: s === "hit" ? "closed" : "down",
  eyeDx: 1,
  armR: s === "up" ? "up" : s === "swing" || s === "lift" ? "half" : "side",
  bodyDy: s === "hit" ? 1 : 0,
  props: [
    ...target,
    s === "up"
      ? at(PROPS.hammerUp, 21, 0)
      : s === "swing" || s === "lift"
        ? at(PROPS.hammerMid, 25, 4)
        : at(PROPS.hammerDown, 25, 14),
    ...(s === "swing" ? [at(PROPS.swoosh, 26, 1)] : []),
    ...(s === "hit" ? [at(PROPS.impact, 25, 18)] : []),
  ],
}));

// Calmly watching command output scroll by, tapping a foot now and then.
const running: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  eyes: i === 5 ? "closed" : "up",
  eyeDx: 1,
  bodyDy: breathe(i),
  legs: i === 2 || i === 6 ? "stepA" : "stand",
  props: [{ grid: terminal(i), x: 20, y: 0 }],
}));

const working: Pose[] = Array.from({ length: 4 }, (_, i) => ({
  eyes: "open",
  eyeDx: i < 2 ? -1 : 1,
  legs: i % 2 === 0 ? "stepA" : "stepB",
  armR: "half",
  props: [{ grid: PROPS.sparkle, x: i < 2 ? 2 : 27, y: 5 }],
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
          { grid: PROPS.sparkle, x: 0, y: 5 },
          { grid: PROPS.sparkle, x: 29, y: 3 },
        ]
      : [{ grid: PROPS.sparkle, x: 1, y: 1 }],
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

const error: Pose[] = Array.from({ length: 16 }, (_, i) => ({
  dx: i < 6 ? [-1, 1][i % 2] : 0,
  eyes: "x",
  props: [{ grid: PROPS.bang, x: 15, y: 2 }],
}));

// Waiting for the user: claw raised like a hand, "?" bubble, looking up at the chat.
const asking: Pose[] = Array.from({ length: 8 }, (_, i) => ({
  eyes: i === 6 ? "closed" : "wide",
  eyeDx: -1,
  armR: i === 4 || i === 5 ? "half" : "up",
  bodyDy: breathe(i),
  legs: i === 3 || i === 7 ? "stepA" : "stand",
  props: [{ grid: PROPS.questionBubble, x: 1, y: i % 4 < 2 ? 0 : 1 }],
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
  talking: { frames: talking, fps: 6, loop: true },
  reading: { frames: reading, fps: 4, loop: true },
  searching: { frames: searching, fps: 4, loop: true },
  writing: { frames: writing, fps: 6, loop: true },
  coding: { frames: coding, fps: 6, loop: true },
  building: { frames: building, fps: 8, loop: true },
  running: { frames: running, fps: 4, loop: true },
  working: { frames: working, fps: 6, loop: true },
  happy: { frames: happy, fps: 10, loop: false },
  surprised: { frames: surprised, fps: 8, loop: false },
  error: { frames: error, fps: 10, loop: false },
  asking: { frames: asking, fps: 4, loop: true },
  dragged: { frames: dragged, fps: 6, loop: true },
};
