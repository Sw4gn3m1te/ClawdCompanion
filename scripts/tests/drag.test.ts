import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { dragEnd } from "../../src/drag";

let ends = 0;
const end = () => void ends++;
/** Advances in small steps so that answers (promises) arrive in between. */
async function pass(ms: number) {
  for (let t = 0; t < ms; t += 10) {
    mock.timers.tick(10);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout"] });
  ends = 0;
});

test("lasts as long as the button is held, then ends once", async () => {
  let down = true;
  dragEnd(async () => down, end)();
  await pass(10_000);
  assert.equal(ends, 0);
  down = false;
  await pass(200);
  assert.equal(ends, 1);
  await pass(5000);
  assert.equal(ends, 1);
});

test("moves keep it going without asking", async () => {
  let asked = 0;
  const moved = dragEnd(async () => (asked++, false), end);
  for (let i = 0; i < 20; i++) {
    moved();
    await pass(200);
  }
  assert.deepEqual([asked, ends], [0, 0]);
  await pass(400);
  assert.deepEqual([asked, ends], [1, 1]);
});

test("an answer older than the last move doesn't count", async () => {
  let answer = (_: boolean) => {};
  const moved = dragEnd(() => new Promise((r) => (answer = r)), end);
  moved();
  await pass(510);
  moved();
  answer(false);
  await pass(400);
  assert.equal(ends, 0);
});

test("ends when asking fails or never gets an answer", async () => {
  dragEnd(() => Promise.reject(new Error("gone")), end)();
  await pass(600);
  assert.equal(ends, 1);
  dragEnd(() => new Promise(() => {}), end)();
  await pass(1600);
  assert.equal(ends, 2);
});
