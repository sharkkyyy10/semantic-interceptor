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

/** Run one storm of component mounts through the interceptor with the chosen rules. */
export async function runNetwork(
  opts: { dedupe: boolean; batch: boolean },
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
            batch: { param: "ids", op: "setUnion" as const, windowMs: 8, split: splitById() },
          }
        : { match: "GET /api/items", dedupe: opts.dedupe },
    ],
  };
  const f =
    opts.dedupe || opts.batch
      ? createInterceptor(rules, { fetch: api.fetch, baseUrl: "https://api.demo/", mode: "dev" })
      : api.fetch;
  const mounts = storm(seed + run, 60, 120);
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

export function initNetwork(): () => Promise<void> {
  const btn = $<HTMLButtonElement>("net-run");
  const dedupe = $<HTMLInputElement>("net-dedupe");
  const batch = $<HTMLInputElement>("net-batch");
  const go = async (): Promise<void> => {
    btn.disabled = true;
    clearField($("net-in"));
    clearField($("net-out"));
    $("net-stats").textContent = "running…";
    const r = await runNetwork({ dedupe: dedupe.checked, batch: batch.checked });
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
