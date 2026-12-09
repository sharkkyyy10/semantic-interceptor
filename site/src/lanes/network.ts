import { structuralDiff } from "@semantic-interceptor/core";
import { createInterceptor, splitById } from "@semantic-interceptor/fetch";
import { answer, mockApi } from "../lab/api";
import { formatBytes } from "../lab/scale";
import { storm } from "../lab/storm";
import { $, addDot, clearField, setBadge } from "./dom";

export interface NetworkResult {
  calls: number;
  requests: number;
  bytes: number;
  identical: number;
}

let run = 0;

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
let wrapper: ((f: Fetch) => Fetch) | null = null;

/** Development builds route the lane's fetch through the devtools recorder. */
export function setFetchWrapper(w: (f: Fetch) => Fetch): void {
  wrapper = w;
}

/** What each caller received in the last run, for "replay unmerged". */
let lastRun: Array<{ url: string; body: unknown }> = [];

/** A split that drops each caller's last item: a deliberately broken rule for the demo. */
const brokenSplit = (res: unknown, ids: readonly string[]) => {
  const part = splitById()(res, ids) as unknown[];
  return part.length > 1 ? part.slice(0, -1) : part;
};

/** Run one storm of component mounts through the interceptor with the chosen rules. */
export async function runNetwork(
  opts: { dedupe: boolean; batch: boolean; broken?: boolean },
  seed = 11,
): Promise<NetworkResult> {
  const out = $("net-out");
  const api = mockApi(60, () => addDot(out, 120, "accent"));
  const rules = {
    fetch: [
      opts.batch
        ? {
            match: "GET /api/items",
            dedupe: opts.dedupe,
            batch: {
              param: "ids",
              op: "setUnion" as const,
              windowMs: 8,
              split: opts.broken ? brokenSplit : splitById(),
            },
          }
        : { match: "GET /api/items", dedupe: opts.dedupe },
    ],
  };
  const intercepted =
    opts.dedupe || opts.batch
      ? createInterceptor(rules, { fetch: api.fetch, baseUrl: "https://api.demo/", mode: "dev" })
      : api.fetch;
  const f = wrapper ? wrapper(intercepted) : intercepted;
  const mounts = storm(seed + run, 60, 120);
  lastRun = [];
  run += 1;
  const input = $("net-in");
  let identical = 0;
  await Promise.all(
    mounts.map(
      (m) =>
        new Promise<void>((done) => {
          setTimeout(async () => {
            addDot(input);
            const url = `https://api.demo/api/items?ids=${m.ids.join(",")}`;
            try {
              const body = await (await f(url)).json();
              lastRun.push({ url, body });
              if (JSON.stringify(body) === answer(new URL(url))) identical += 1;
            } finally {
              done();
            }
          }, m.at);
        }),
    ),
  );
  return { calls: mounts.length, requests: api.stats.requests, bytes: api.stats.bytes, identical };
}

/** Re-issue every request of the last run with no interceptor and diff it against what callers got. */
export async function replayUnmerged(): Promise<{ requests: number; differences: number; first?: string }> {
  const direct = mockApi(0);
  let differences = 0;
  let first: string | undefined;
  for (const { url, body } of lastRun) {
    const original = await (await direct.fetch(url)).json();
    const diff = structuralDiff(body, original);
    differences += diff.length;
    if (diff.length && !first) first = `${new URL(url).search}: ${diff[0]?.kind} at ${diff[0]?.path}`;
  }
  return { requests: lastRun.length, differences, ...(first ? { first } : {}) };
}

export function initNetwork(): () => Promise<void> {
  const btn = $<HTMLButtonElement>("net-run");
  const dedupe = $<HTMLInputElement>("net-dedupe");
  const batch = $<HTMLInputElement>("net-batch");
  const broken = document.getElementById("net-broken") as HTMLInputElement | null;
  const replayBtn = document.getElementById("net-replay") as HTMLButtonElement | null;
  const replayOut = document.getElementById("net-replay-out");
  replayBtn?.addEventListener("click", async () => {
    if (!replayOut) return;
    const r = await replayUnmerged();
    replayOut.dataset.differences = String(r.differences);
    replayOut.dataset.ok = String(r.differences === 0);
    replayOut.textContent =
      r.differences === 0
        ? `replayed ${r.requests} requests unmerged: empty diff ✓`
        : `replayed ${r.requests} requests unmerged: ${r.differences} differences ✗ (first: ${r.first})`;
  });
  const go = async (): Promise<void> => {
    btn.disabled = true;
    clearField($("net-in"));
    clearField($("net-out"));
    $("net-stats").textContent = "running…";
    const r = await runNetwork({
      dedupe: dedupe.checked,
      batch: batch.checked,
      broken: broken?.checked ?? false,
    });
    if (replayBtn) replayBtn.disabled = false;
    if (replayOut) replayOut.textContent = "";
    $("net-stats").textContent =
      `${r.calls} calls → ${r.requests} requests · ${formatBytes(r.bytes)} on the wire`;
    $("net-stats").dataset.requests = String(r.requests);
    $("net-stats").dataset.calls = String(r.calls);
    setBadge($("net-badge"), r.identical, r.calls);
    btn.disabled = false;
  };
  btn.addEventListener("click", () => void go());
  return go;
}
