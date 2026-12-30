import { createInterceptor, splitById } from "@semantic-interceptor/fetch";
import { answer, HTTP1, type ServerModel, Sim, server } from "./sim";
import { quantileSorted, rng } from "./stats";

export interface Mount {
  at: number;
  ids: number[];
}

/**
 * 1,000 component mounts in 10 route transitions. Each transition mounts 100 components within
 * 40 ms; each asks for 1-4 items drawn from a Zipf(1.1) popularity over 500 items, so popular
 * items repeat across components (the case dedupe and batching target).
 */
export function workload(seed: number, mounts = 1000): Mount[] {
  const r = rng(seed);
  const N = 500;
  const weights = Array.from({ length: N }, (_, i) => 1 / (i + 1) ** 1.1);
  const total = weights.reduce((a, b) => a + b, 0);
  const cdf: number[] = [];
  let acc = 0;
  for (const w of weights) {
    acc += w / total;
    cdf.push(acc);
  }
  const draw = (): number => {
    const u = r();
    let lo = 0;
    let hi = N - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((cdf[mid] as number) < u) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
  const out: Mount[] = [];
  for (let i = 0; i < mounts; i++) {
    const burst = Math.floor(i / 100);
    const k = 1 + Math.floor(r() * 4);
    const ids: number[] = [];
    while (ids.length < k) {
      const id = draw();
      if (!ids.includes(id)) ids.push(id);
    }
    out.push({ at: burst * 1000 + Math.floor(r() * 40), ids });
  }
  return out.sort((a, b) => a.at - b.at);
}

export type Method = { kind: "none" } | { kind: "dedupe" } | { kind: "batch"; windowMs: number | "auto" };

export interface FetchResult {
  method: string;
  requests: number;
  bytes: number;
  ops: number;
  /** Per operation: 1 when the caller's parsed body equals the direct answer, else 0. */
  identical: number[];
  latencies: number[];
  p50: number;
  p95: number;
}

export async function runFetch(
  method: Method,
  seed: number,
  model: ServerModel = HTTP1,
): Promise<FetchResult> {
  const sim = new Sim();
  const api = server(sim, model);
  const base = "https://api.test";
  const f =
    method.kind === "none"
      ? api.fetch
      : createInterceptor(
          {
            fetch: [
              method.kind === "dedupe"
                ? { match: "GET /api/items" }
                : {
                    match: "GET /api/items",
                    batch: {
                      param: "ids",
                      op: "setUnion",
                      windowMs: method.windowMs,
                      maxSize: 100,
                      split: splitById(),
                    },
                  },
            ],
          },
          {
            fetch: api.fetch,
            baseUrl: base,
            mode: "ci",
            setTimeout: sim.setTimeout,
            clearTimeout: sim.clearTimeout,
            now: () => sim.now,
          },
        );
  const mounts = workload(seed);
  const identical: number[] = [];
  const latencies: number[] = [];
  for (const m of mounts) {
    sim.setTimeout(() => {
      const url = `${base}/api/items?ids=${m.ids.join(",")}`;
      const t0 = sim.now;
      f(url)
        .then((res) => res.json())
        .then((body) => {
          latencies.push(sim.now - t0);
          identical.push(JSON.stringify(body) === answer(new URL(url)) ? 1 : 0);
        })
        .catch(() => {
          latencies.push(sim.now - t0);
          identical.push(0);
        });
    }, m.at);
  }
  await sim.run();
  const sorted = [...latencies].sort((a, b) => a - b);
  const name =
    method.kind === "batch"
      ? method.windowMs === "auto"
        ? "batch:auto"
        : `batch:${method.windowMs}ms`
      : method.kind;
  return {
    method: name,
    requests: api.stats.requests,
    bytes: api.stats.bytes,
    ops: mounts.length,
    identical,
    latencies,
    p50: quantileSorted(sorted, 0.5),
    p95: quantileSorted(sorted, 0.95),
  };
}
