// The two long scenes shown while subagents run: small Clawds at work, the big one in charge.
import type { Anim } from "./animations";
import { miniClawd, PROPS, type ArmKind, type EyeKind, type Pose, type Stamp } from "./clawd-base";

const within = (i: number, from: number, to: number) => i >= from && i < to;

const put = (grid: string[], x: number, y: number, withBody = false): Stamp => ({
  grid,
  x: Math.round(x),
  y: Math.round(y),
  withBody,
});

/** Props are given in canvas coordinates; undo the pose's own shift. */
const pose = (p: Pose, props: Stamp[]): Pose => ({
  ...p,
  props: props.map((s) => ({ ...s, x: s.x - (p.dx ?? 0), y: s.y - (p.dy ?? 0) })),
});

const scene = (length: number, calm: Anim["calm"], frame: (i: number) => Pose): Anim => ({
  frames: Array.from({ length }, (_, i) => frame(i)),
  fps: 8,
  loop: true,
  calm,
});

// --- small Clawds: 8x6, feet on the last row, 2px a frame ---
const MINI_Y = 26;
const MINI_LEGS = ".o.oo.o.";
const walking = (i: number) => [".oooooo.", ".okooko.", "oooooooo", ".oooooo.", ...miniClawd(i % 2).slice(4)];
const STANDING = [".oooooo.", ".okooko.", "oooooooo", ".oooooo.", MINI_LEGS, MINI_LEGS];
const CHEERING = [...miniClawd(0).slice(0, 4), MINI_LEGS, MINI_LEGS];
const FALLEN = [".oooooo.", "okkookko", "oooooooo"];

const runner = (i: number, x: number, cargo?: string[]): Stamp[] => {
  const y = MINI_Y - (i % 2);
  if (!cargo) return [put(walking(i), x, y)];
  return [put(miniClawd(i % 2), x, y), put(cargo, x + (8 - cargo[0].length) / 2, y - cargo.length)];
};

// --- constructing: a house goes up, gets cheered and is pushed away ---
const HOUSE = [
  ["llllllll", "lllDDlll", "lllDDlll", "lllDDlll"],
  ["hhhhhhhh", "hvghhvgh", "hvghhvgh", "hhhhhhhh"],
  ["vvvvvvvv", "vgyvvgyv", "vgyvvgyv", "vvvvvvvv"],
  ["...yy...", "..yyyy..", ".yyyyyy.", "yyyyyyyy"],
];
const FLAG = ["mGGG", "mGGG", "m...", "m..."];
const HOUSE_X = 24;
// frames within one delivery: next one starts, part is thrown, part lands
const EVERY = 17;
const TOSS = 12;
const LAND = 16;
const DONE = (HOUSE.length - 1) * EVERY + LAND;
const PUSH = DONE + 18;

export const constructing = scene(PUSH + 21, [[0, 0], [104, 105]], (i) => {
  const party = within(i, DONE, PUSH);
  const p = i - DONE;
  const pushed = Math.max(0, i - PUSH - 2);
  const shift = pushed + Math.max(0, pushed - 8); // faster once the house is out of sight
  const houseX = HOUSE_X + shift;
  const back: Stamp[] = [put(PROPS.crate, 3, 22)];
  const front: Stamp[] = [];
  let entering = false;

  HOUSE.forEach((part, k) => {
    const t = i - k * EVERY;
    const y = 28 - 4 * k;
    if (t < 0) return;
    if (t < TOSS) {
      if (t < 4) entering = true;
      front.push(...runner(i, -8 + 2 * t, part));
    } else if (t < LAND) {
      const u = (t - TOSS + 1) / (LAND - TOSS);
      const arc = 4 * u * (1 - u) * (k === 0 ? 3 : 5);
      front.push(put(CHEERING, 15, MINI_Y), put(part, 15 + 9 * u, 22 + (y - 22) * u - arc));
    } else {
      back.push(put(part, houseX, y));
      // the last carrier stays for the party, the others run back behind the one coming in
      if (k < HOUSE.length - 1 && t < LAND + 12) front.unshift(...runner(i, 14 - 2 * (t - LAND)));
    }
  });

  if (party) {
    const up = p % 4 < 2;
    front.push(put(up ? CHEERING : STANDING, 14, MINI_Y - (up ? 2 : 0)));
    const helper = p < 7 ? walking(i) : up ? STANDING : CHEERING;
    front.unshift(put(helper, Math.min(4, -8 + 2 * p), MINI_Y - (p >= 7 && !up ? 2 : 0)));
    const flip = p % 6 < 3;
    back.push(put(PROPS.sparkle, flip ? 0 : 1, flip ? 10 : 6), put(PROPS.sparkle, flip ? 20 : 25, flip ? 1 : 5));
  }
  if (p >= 2) back.push(put(FLAG, houseX + 4, 12 + Math.max(0, 4 - p) * 2));
  if (i >= PUSH) {
    front.push(put(pushed ? walking(i) : STANDING, houseX - (pushed ? 8 : 9), MINI_Y));
    front.unshift(put(walking(i), Math.min(4 + (i - PUSH) * 2, houseX - 17), MINI_Y));
    if (pushed && i % 2) front.push(put(["l", "."], houseX - 10, 31), put(["ll"], houseX + 1, 31));
  }

  const landing = HOUSE.some((_, k) => within(i, k * EVERY + TOSS, k * EVERY + LAND + 2));
  const leaving = i >= PUSH;
  const hop = party && i % 4 < 2 ? 1 : 0;
  let armL: ArmKind = "side";
  let armR: ArmKind = "side";
  if (party) armL = armR = hop ? "up" : "half";
  else if (leaving) armR = i % 4 < 2 ? "up" : "half";
  else if (landing) armR = "up";
  else armL = i % 4 < 2 ? "half" : "lift"; // beckons the next one in
  const watching = landing || leaving;
  return pose(
    {
      dx: -4,
      dy: -4 - hop,
      legs: hop ? "dangle" : "stand",
      bodyDy: party ? 0 : Math.floor(i / 4) % 2,
      eyes: party ? "happy" : watching ? "open" : i % 34 === 7 ? "closed" : "down",
      eyeDx: party ? 0 : watching ? 1 : entering ? -1 : 0,
      armL,
      armR,
    },
    [put(PROPS.hardHat, 4, 2 - hop, true), ...back, ...front],
  );
});

// --- delegating: deliveries are ticked off on a clipboard; the third one is late and trips ---
const CAP = ["...vvvvvvvv.....", "..vvvvyyvvvvv...", "..vvvvyyvvvvv...", "nnnnnnnnnnnnnn.."];
const PEN = ["b", "b", "b", "k"];
const DESK = [
  "hhhhhhhhhhhhhhhhhhhhhh",
  "uuuuuuuuuuuuuuuuuuuuuu",
  ".uDDDDDDDDDDDDDDDDDDu.",
  ".uDDDDDDDhhhhDDDDDDDu.",
  ".uDDDDDDDDDDDDDDDDDDu.",
  ".uDDDDDDDDDDDDDDDDDDu.",
  ".uuuuuuuuuuuuuuuuuuuu.",
];
const CLIP = "..mm...";
const BOARD_END = "uuuuuuu";
/** Clipboard with the first `ticks` of three lines ticked off. */
const clipboard = (ticks: number) => [
  CLIP,
  ...[0, 1, 2].flatMap((k) => (k < ticks ? ["ulppGpu", "upGGppu"] : ["ullllpu", "upppppu"])),
  BOARD_END,
];
const CLIPBOARD_FLIP = [CLIP, "upppppu", "upppppu", BOARD_END, "ullllpu", "upppppu", "ullllpu", BOARD_END];

const DELIVERIES = [
  { cargo: PROPS.cargoPaper, deskX: 7, at: 12 },
  { cargo: PROPS.cargoCode, deskX: 13, at: 36 },
  { cargo: PROPS.cargoBook, deskX: 19, at: 87 },
];
const HOP = 4; // frames from the claws to the desk
const TICKED = HOP + 3;
const LATE = { wait: 49, run: 63, trip: 68, up: 77 };
const CLEAR = 100;

export const delegating = scene(112, [[0, 4], [57, 63], [108, 111]], (i) => {
  const desk: Stamp[] = [];
  const front: Stamp[] = [];
  const late = DELIVERIES[2];
  DELIVERIES.forEach((d, k) => {
    const t = i - d.at;
    const sunk = Math.max(0, i - CLEAR - k * 2); // swept into the desk one after the other
    if (t >= HOP && sunk < 4) desk.push(put(d.cargo.slice(0, 4 - sunk), d.deskX, 15 + sunk));
    if (within(t, 0, HOP)) {
      const u = (t + 1) / (HOP + 1);
      front.push(put(d.cargo, 5 + (d.deskX - 5) * u, 22 - 7 * u - 12 * u * (1 - u)));
    }
  });
  DELIVERIES.forEach((d) => {
    const t = i - d.at;
    if (d !== late && within(t, -8, 0)) front.push(...runner(i, Math.min(4, 8 + 2 * t), d.cargo));
    else if (within(t, 0, TICKED)) front.push(put(t < 3 ? CHEERING : STANDING, 4, MINI_Y));
    else if (within(t, TICKED, TICKED + 18)) front.push(...runner(i, 4 + 2 * (t - TICKED)));
  });

  const t = i - LATE.trip;
  if (within(i, LATE.run, LATE.trip)) front.push(...runner(i, -8 + 3 * (i - LATE.run), late.cargo));
  const oops = within(i, LATE.trip, LATE.up);
  if (oops) {
    front.push(put(FALLEN, Math.min(8, 6 + t), 29), put(late.cargo, Math.min(19, 12 + 3 * t), [21, 20, 23, 26][t] ?? 28));
    if (t > 2) front.push(put(["y"], 8 + ((t * 3) % 8), 26), put(["y"], 8 + ((t * 3 + 4) % 8), 27));
  }
  const up = i - LATE.up;
  if (within(up, 0, 5)) front.push(...runner(i, Math.min(16, 9 + 2 * up)), put(late.cargo, 19, 28));
  if (up >= 5 && i < late.at) front.push(...runner(i, Math.max(4, 16 - 3 * (up - 4)), late.cargo));

  const during = (from: number, to: number) => DELIVERIES.some((d) => within(i - d.at, from, to));
  const ticking = during(HOP, HOP + 4);
  const praising = during(HOP + 4, HOP + 9);
  const waiting = within(i, LATE.wait - 1, LATE.trip - 2);
  const startled = oops && t < 5;
  const sweeping = within(i, CLEAR, CLEAR + 8);
  let eyes: EyeKind = "open";
  let eyeDx = 0;
  if (ticking || (during(-8, HOP) && !oops)) {
    eyes = "down";
    eyeDx = -1;
  } else if (praising) eyes = "happy";
  else if (waiting) {
    if (i % 8 === 3) eyes = "closed";
    eyeDx = [-1, 0, 1, -1][Math.floor((i - 47) / 5) % 4];
  } else if (oops) eyes = startled ? "big" : "closed";
  else if (sweeping) eyes = "down";

  let armR: ArmKind = "side";
  if (praising) armR = "up";
  else if (ticking) armR = "lift";
  else if (oops && !startled) armR = "half";
  else if (sweeping) armR = i % 2 ? "lift" : "half";

  const bodyDy = Math.floor(i / 4) % 2;
  const ticks = i >= CLEAR + 4 ? 0 : DELIVERIES.filter((d) => i >= d.at + TICKED).length;
  const props = [
    put(CAP, 9, 3, true),
    put(DESK, 5, 19),
    ...desk,
    put(within(i, CLEAR + 2, CLEAR + 4) ? CLIPBOARD_FLIP : clipboard(ticks), 0, 5, true),
  ];
  if (ticking) props.push(put(PEN, 5 + (i % 2), 5 + 2 * ticks + bodyDy));
  if (praising) props.push(put(PROPS.sparkle, 28, i % 4 < 2 ? 1 : 3));
  if (within(i, LATE.wait, LATE.run)) {
    for (let d = 0; d < 3; d++) if (i - LATE.wait >= d * 3) props.push(put(["mm", "mm"], 24 + d * 3, 4));
  }
  if (startled) props.push(put(PROPS.bangYellow, 28, 2));
  return pose({ dy: -4, bodyDy, eyes, eyeDx, armL: "half", armR }, [...props, ...front]);
});
