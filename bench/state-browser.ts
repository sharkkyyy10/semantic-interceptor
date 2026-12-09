import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";

export interface BrowserStateResult {
  scheduler: string;
  seconds: number;
  updates: number;
  updatesPerSecond: number;
  renders: number;
  frames: number;
  droppedFrames: number;
  longestFrameMs: number;
  /** Final state equals applying every update one by one. */
  identical: boolean;
}

const ORIGIN = "http://bench.local";

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<script type="importmap">{"imports":{
  "@semantic-interceptor/core":"${ORIGIN}/pkg/core/index.js",
  "@semantic-interceptor/state":"${ORIGIN}/pkg/state/index.js"}}</script>
</head><body><ul id="list"></ul>
<script type="module">
import { createStore, frame, microtask, sync } from "@semantic-interceptor/state";
const ROWS = 200;
window.runBench = (kind, seconds, rate) => new Promise((done) => {
  const schedule = kind === "sync" ? sync : kind === "frame" ? frame : microtask;
  const rows = {};
  for (let i = 0; i < ROWS; i++) rows["r" + i] = 0;
  const store = createStore({ counter: 0, cursor: 0, selection: [], rows },
    { state: [{ path: "counter", op: "sum" }, { path: "cursor", op: "last" },
              { path: "selection", op: "setUnion" }, { path: "rows", op: "patch" }] },
    { mode: "prod", schedule });
  // The same updates applied one by one, with no subscriber: the reference final state.
  const naive = createStore({ counter: 0, cursor: 0, selection: [], rows: { ...rows } },
    { state: [{ path: "counter", op: "sum" }, { path: "cursor", op: "last" },
              { path: "selection", op: "setUnion" }, { path: "rows", op: "patch" }] },
    { mode: "prod", schedule: sync });
  const both = (path, v) => { store.update(path, v); naive.update(path, v); };
  const list = document.getElementById("list");
  const items = [];
  for (let i = 0; i < ROWS; i++) { const li = document.createElement("li"); list.appendChild(li); items.push(li); }
  let renders = 0;
  store.subscribe(() => {
    renders++;
    const s = store.getState();
    for (let i = 0; i < ROWS; i++) items[i].textContent = "row " + i + ": " + s.rows["r" + i] + " / " + s.counter + " / " + s.cursor;
    list.offsetHeight; // force layout, as a real list render would
  });
  let updates = 0, seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const t0 = performance.now();
  const end = t0 + seconds * 1000;
  const frameTimes = [];
  const onFrame = (t) => { frameTimes.push(t); if (performance.now() < end) requestAnimationFrame(onFrame); };
  requestAnimationFrame(onFrame);
  const ch = new MessageChannel();
  ch.port1.onmessage = () => {
    const now = performance.now();
    if (now >= end) {
      setTimeout(() => {
        // Dropped = frames a 60 Hz display expected over the whole run minus frames delivered.
        let longest = 0;
        for (let i = 1; i < frameTimes.length; i++) longest = Math.max(longest, frameTimes[i] - frameTimes[i - 1]);
        if (frameTimes.length) longest = Math.max(longest, end - frameTimes[frameTimes.length - 1]);
        const expected = Math.round((end - t0) / (1000 / 60));
        const dropped = Math.max(0, expected - frameTimes.length);
        store.flush();
        const identical = JSON.stringify(store.getState()) === JSON.stringify(naive.getState());
        done({ updates, renders, frames: frameTimes.length, droppedFrames: dropped, longestFrameMs: longest, identical });
      }, 100);
      return;
    }
    const due = Math.floor(((now - t0) / 1000) * rate);
    while (updates < due) {
      const k = Math.floor(rnd() * 4);
      if (k === 0) both("counter", 1);
      else if (k === 1) both("selection", [Math.floor(rnd() * 50)]);
      else if (k === 2) both("cursor", updates);
      else both("rows", { ["r" + Math.floor(rnd() * ROWS)]: updates });
      updates++;
    }
    ch.port2.postMessage(0);
  };
  ch.port2.postMessage(0);
});
window.ready = true;
</script></body></html>`;

/**
 * Run the state benchmark in headless Chromium: 10k updates per second against a 200-row list
 * for `seconds`, once per scheduler. Needs `tsc -b` output in packages/{core,state}/dist.
 */
export async function runStateBrowser(
  root: string,
  seconds = 3,
  rate = 10_000,
): Promise<BrowserStateResult[]> {
  const browser = await chromium.launch();
  try {
    const out: BrowserStateResult[] = [];
    for (const kind of ["sync", "microtask", "frame"]) {
      const page = await browser.newPage();
      await page.route(`${ORIGIN}/**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: PAGE });
        const m = /^\/pkg\/(core|state)\/(.+)$/.exec(url.pathname);
        if (!m) return route.fulfill({ status: 404, body: "" });
        const rel = (m[2] as string).endsWith(".js") ? (m[2] as string) : `${m[2]}.js`;
        const body = readFileSync(join(root, "packages", m[1] as string, "dist", rel), "utf8");
        return route.fulfill({ contentType: "text/javascript", body });
      });
      await page.goto(`${ORIGIN}/`);
      await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
      const r = (await page.evaluate(
        ([k, s, rt]) =>
          (window as unknown as { runBench: (k: string, s: number, r: number) => Promise<unknown> }).runBench(
            k as string,
            s as number,
            rt as number,
          ),
        [kind, seconds, rate] as const,
      )) as Omit<BrowserStateResult, "scheduler" | "seconds" | "updatesPerSecond">;
      out.push({ scheduler: kind, seconds, ...r, updatesPerSecond: Math.round(r.updates / seconds) });
      await page.close();
    }
    return out;
  } finally {
    await browser.close();
  }
}
