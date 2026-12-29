// A clock that moves only when a test moves it.

import { setImmediate as realSetImmediate } from "node:timers";

let now = 1_000_000;
let nextTimer = 1;
const timers: { id: number; at: number; fn: () => void }[] = [];

/** `every`: again and again, for setInterval. */
function start(fn: () => void, ms: number, every?: number, id = nextTimer++): number {
  timers.push({ id, at: now + ms, fn: every === undefined ? fn : () => {
    start(fn, every, every, id);
    fn();
  } });
  return id;
}

function stop(id: number) {
  const index = timers.findIndex((timer) => timer.id === id);
  if (index >= 0) {
    timers.splice(index, 1);
  }
}

(globalThis as any).setTimeout = (fn: () => void, ms = 0) => start(fn, ms);
(globalThis as any).clearTimeout = stop;
(globalThis as any).setInterval = (fn: () => void, ms: number) => start(fn, ms, ms);
(globalThis as any).clearInterval = stop;
Date.now = () => now;
performance.now = () => now;
Math.random = () => 0;

/** Lets promise chains and handlers run. */
export async function flush() {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => realSetImmediate(resolve));
  }
}

/** Moves the clock, running each timer that comes due. */
export async function advance(ms: number) {
  await flush();
  const end = now + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    const timer = timers[0];
    if (!timer || timer.at > end) {
      break;
    }
    timers.shift();
    now = timer.at;
    timer.fn();
    await flush();
  }
  now = end;
  await flush();
}

export function stopTimers() {
  timers.length = 0;
}
