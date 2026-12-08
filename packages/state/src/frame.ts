/** Runs a flush later; returns nothing. Stores coalesce every update made before it runs. */
export type Scheduler = (flush: () => void) => void;

/** Flush at the end of the current task (after every synchronous update). */
export const microtask: Scheduler = (flush) => queueMicrotask(flush);

/** Flush before the next paint (requestAnimationFrame), or after ~16 ms where there is none. */
export const frame: Scheduler = (flush) => {
  const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => unknown }).requestAnimationFrame;
  if (raf) raf(flush);
  else setTimeout(flush, 16);
};

/** Flush immediately: every update notifies (the unbatched baseline). */
export const sync: Scheduler = (flush) => flush();
