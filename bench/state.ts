import { createStore, type Scheduler, sync } from "@semantic-interceptor/state";
import { rng } from "./stats";

export interface StateSimResult {
  scheduler: string;
  updates: number;
  renders: number;
  identical: boolean;
}

const rules = {
  state: [
    { path: "counter", op: "sum" as const },
    { path: "selection", op: "setUnion" as const },
    { path: "cursor", op: "last" as const },
    { path: "rows", op: "patch" as const },
  ],
};

/**
 * 10k updates per second for one simulated second on a 200-row list, with a 60 Hz frame clock.
 * Counts renders (subscriber notifications) and checks the final state against applying every
 * update one by one. Node-only and deterministic; the browser run (bench --full) measures frames.
 */
export function runStateSim(seed: number, kind: "sync" | "microtask" | "frame"): StateSimResult {
  const r = rng(seed);
  const frames: Array<() => void> = [];
  const micro: Array<() => void> = [];
  const scheduler: Scheduler =
    kind === "sync" ? sync : kind === "frame" ? (f) => frames.push(f) : (f) => micro.push(f);
  const init = { counter: 0, selection: [] as number[], cursor: 0, rows: {} as Record<string, number> };
  const store = createStore(init, rules, { mode: "ci", schedule: scheduler });
  const naive = createStore(init, rules, { mode: "ci", schedule: sync });
  let renders = 0;
  store.subscribe(() => {
    renders += 1;
  });
  const updates = 10_000;
  // 10 updates per 1 ms task; a frame every 16.67 ms.
  let nextFrame = 1000 / 60;
  for (let i = 0; i < updates; i++) {
    const t = i / 10;
    const k = Math.floor(r() * 4);
    const path = k === 0 ? "counter" : k === 1 ? "selection" : k === 2 ? "cursor" : "rows";
    const input =
      k === 0 ? 1 : k === 1 ? [Math.floor(r() * 50)] : k === 2 ? i : { [`r${Math.floor(r() * 200)}`]: i };
    store.update(path, input);
    naive.update(path, input);
    if (i % 10 === 9) for (const f of micro.splice(0)) f();
    if (t >= nextFrame) {
      for (const f of frames.splice(0)) f();
      nextFrame += 1000 / 60;
    }
  }
  for (const f of [...micro.splice(0), ...frames.splice(0)]) f();
  return {
    scheduler: kind,
    updates,
    renders,
    identical: JSON.stringify(store.getState()) === JSON.stringify(naive.getState()),
  };
}
