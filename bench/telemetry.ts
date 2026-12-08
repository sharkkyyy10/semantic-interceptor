import { type Hll, hllEstimate, type TDigest, tdQuantile } from "@semantic-interceptor/core";
import { createBatcher, memoryTransport, mergePayloads, type Payload } from "@semantic-interceptor/telemetry";
import { quantileSorted, rng } from "./stats";

/** Header bytes of one beacon POST (request line, headers); responses to beacons are ignored. */
export const BEACON_OVERHEAD = 350;
const enc = new TextEncoder();
const bytes = (s: string): number => enc.encode(s).length;

export interface TelemetryResult {
  events: number;
  flushEvery: number;
  bytes: { perEvent: number; batchedRaw: number; folded: number };
  requests: { perEvent: number; batchedRaw: number; folded: number };
  exact: { count: boolean; sum: boolean; max: boolean };
  quantiles: Array<{ q: number; exact: number; estimate: number; valueError: number; rankError: number }>;
  distinct: { exact: number; estimate: number; error: number };
}

/** 100k scroll events: depth (0-100), dwell (log-normal ms), pixels, and a user id (20k distinct). */
export function runTelemetry(seed: number, n = 100_000, flushEvery = 5000): TelemetryResult {
  const r = rng(seed);
  const gauss = (): number => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const events = Array.from({ length: n }, () => ({
    type: "scroll",
    depth: Math.floor(r() * 101),
    dwell: Math.round(Math.exp(5 + 1.2 * gauss()) * 10) / 10,
    px: Math.floor(r() * 2000),
    user: `u${Math.floor(r() * 20_000)}`,
  }));
  const transport = memoryTransport();
  const b = createBatcher(
    {
      telemetry: [
        { event: "scroll", fold: { count: "count", depth: "max", dwell: "tdigest", px: "sum", user: "hll" } },
      ],
    },
    {
      transport,
      mode: "ci",
      maxEvents: flushEvery,
      document: null,
      setInterval: () => 0,
      clearInterval: () => undefined,
    },
  );
  for (const e of events) b.track(e);
  b.flush();
  const folded = transport.sent.reduce((a, s) => a + bytes(s) + BEACON_OVERHEAD, 0);
  const perEvent = events.reduce((a, e) => a + bytes(JSON.stringify(e)) + BEACON_OVERHEAD, 0);
  let batchedRaw = 0;
  for (let i = 0; i < n; i += flushEvery)
    batchedRaw += bytes(JSON.stringify(events.slice(i, i + flushEvery))) + BEACON_OVERHEAD;

  const summary = [
    ...mergePayloads(
      b.rules,
      transport.sent.map((s) => JSON.parse(s) as Payload),
    ).values(),
  ][0];
  const vals = summary?.values ?? new Map<string, unknown>();
  const dwell = events.map((e) => e.dwell).sort((x, y) => x - y);
  const rankOf = (x: number): number => {
    let lo = 0;
    let hi = dwell.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((dwell[mid] as number) <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo / dwell.length;
  };
  const digest = vals.get("dwell") as TDigest;
  const quantiles = [0.5, 0.9, 0.99, 0.999].map((q) => {
    const exact = quantileSorted(dwell, q);
    const estimate = tdQuantile(digest, q);
    return {
      q,
      exact,
      estimate,
      valueError: Math.abs(estimate - exact) / exact,
      rankError: Math.abs(rankOf(estimate) - q),
    };
  });
  const distinctExact = new Set(events.map((e) => e.user)).size;
  const est = hllEstimate(vals.get("user") as Hll);
  return {
    events: n,
    flushEvery,
    bytes: { perEvent, batchedRaw, folded },
    requests: { perEvent: n, batchedRaw: Math.ceil(n / flushEvery), folded: transport.sent.length },
    exact: {
      count: vals.get("count") === n,
      sum: vals.get("px") === events.reduce((a, e) => a + e.px, 0),
      max: vals.get("depth") === Math.max(...events.map((e) => e.depth)),
    },
    quantiles,
    distinct: { exact: distinctExact, estimate: est, error: Math.abs(est - distinctExact) / distinctExact },
  };
}
