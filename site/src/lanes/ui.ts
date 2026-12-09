import { createStore, frame, sync } from "@semantic-interceptor/state";
import { rng } from "../lab/storm";
import { $, addDot, clearField, setBadge, sleep } from "./dom";

const rules = {
  state: [
    { path: "counter", op: "sum" as const },
    { path: "cursor", op: "last" as const },
    { path: "selection", op: "setUnion" as const },
  ],
};

interface S {
  counter: number;
  cursor: number;
  selection: number[];
}

export async function runUi(fold: boolean, seed = 3) {
  const r = rng(seed);
  const init: S = { counter: 0, cursor: 0, selection: [] };
  const store = createStore<S>(init, rules, { mode: "dev", schedule: fold ? frame : sync });
  const naive = createStore<S>(init, rules, { mode: "dev", schedule: sync });
  const view = $("ui-view");
  const out = $("ui-out");
  let renders = 0;
  store.subscribe(() => {
    renders += 1;
    addDot(out, 120, "accent");
    const s = store.getState();
    view.textContent = `counter ${s.counter} · cursor ${s.cursor} · selection [${s.selection.join(", ")}]`;
  });
  const input = $("ui-in");
  for (let i = 0; i < 1000; i++) {
    const k = Math.floor(r() * 3);
    const [path, v] =
      k === 0 ? ["counter", 1] : k === 1 ? ["cursor", i] : ["selection", [Math.floor(r() * 9)]];
    store.update(path as string, v);
    naive.update(path as string, v);
    if (i % 20 === 19) {
      addDot(input);
      await sleep(4);
    }
  }
  await new Promise<void>((res) => requestAnimationFrame(() => res()));
  store.flush();
  return {
    updates: 1000,
    renders,
    identical: JSON.stringify(store.getState()) === JSON.stringify(naive.getState()),
  };
}

export function initUi(): void {
  const btn = $<HTMLButtonElement>("ui-run");
  const fold = $<HTMLInputElement>("ui-fold");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    clearField($("ui-in"));
    clearField($("ui-out"));
    const r = await runUi(fold.checked);
    const stats = $("ui-stats");
    stats.dataset.renders = String(r.renders);
    stats.textContent = `${r.updates} updates → ${r.renders} renders`;
    setBadge($("ui-badge"), r.identical ? 1 : 0, 1, "final state vs one-by-one");
    btn.disabled = false;
  });
}
