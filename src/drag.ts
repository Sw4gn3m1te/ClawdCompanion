/** No movement for this long: ask whether the button is still down. */
const STILL_MS = 500;
const ASK_AGAIN_MS = 100;
const ANSWER_MS = 1000;

/**
 * Finds the end of a drag: neither the OS drag loop nor the chat header tells Clawd's page about
 * the release. Call the returned function when a drag starts and on every move of the window;
 * `end` runs once it is still and `held` says no, fails or doesn't answer in time.
 */
export function dragEnd(held: () => Promise<boolean>, end: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = (delay: number) => {
    clearTimeout(timer);
    const mine = setTimeout(async () => {
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<boolean>((done) => (giveUp = setTimeout(done, ANSWER_MS, false)));
      const down = await Promise.race([held().catch(() => false), late]);
      clearTimeout(giveUp);
      if (timer !== mine) return; // moved on meanwhile
      if (down) check(ASK_AGAIN_MS);
      else end();
    }, delay);
    timer = mine;
  };
  return () => check(STILL_MS);
}
