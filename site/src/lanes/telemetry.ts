import { type Hll, hllEstimate, type TDigest, tdQuantile } from "@semantic-interceptor/core";
import {
  createBatcher,
  finalizeSummary,
  memoryTransport,
  mergePayloads,
  type Payload,
} from "@semantic-interceptor/telemetry";
import { formatBytes } from "../lab/scale";
import { rng } from "../lab/storm";
import { $, addDot, clearField, setBadge, sleep } from "./dom";

const N = 5000;
const FLUSH = 1000;

export async function runTelemetry(fold: boolean, seed = 5) {
  const r = rng(seed);
  const events = Array.from({ length: N }, () => ({
    type: "scroll",
    depth: Math.floor(r() * 101),
    dwell:
      Math.round(Math.exp(5 + 1.2 * Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r())) * 10) /
      10,
    user: `u${Math.floor(r() * 800)}`,
  }));
  const input = $("tel-in");
  const out = $("tel-out");
  const enc = new TextEncoder();
  let bytes = 0;
  let beacons = 0;
  const transport = memoryTransport();
  const b = createBatcher(
    {
      telemetry: [{ event: "scroll", fold: { count: "count", depth: "max", dwell: "tdigest", user: "hll" } }],
    },
    {
      transport,
      mode: "dev",
      maxEvents: FLUSH,
      document: null,
      setInterval: () => 0,
      clearInterval: () => undefined,
    },
  );
  for (let i = 0; i < N; i += 100) {
    addDot(input);
    const chunk = events.slice(i, i + 100);
    if (fold) for (const e of chunk) b.track(e);
    if ((i + 100) % FLUSH === 0) {
      if (fold) b.flush();
      else bytes += enc.encode(JSON.stringify(events.slice(i + 100 - FLUSH, i + 100))).length;
      beacons += 1;
      addDot(out, 50, "accent");
    }
    await sleep(8);
  }
  if (fold) bytes = transport.sent.reduce((a, s) => a + enc.encode(s).length, 0);
  // Compare the merged summary with exact values computed from the raw events.
  const s = [
    ...mergePayloads(
      b.rules,
      transport.sent.map((x) => JSON.parse(x) as Payload),
    ).values(),
  ][0];
  const exactMax = Math.max(...events.map((e) => e.depth));
  const sorted = events.map((e) => e.dwell).sort((x, y) => x - y);
  const exactP99 = sorted[Math.ceil(0.99 * sorted.length) - 1] ?? 0;
  const checks = fold ? [s?.values.get("count") === N, s?.values.get("depth") === exactMax] : [true, true];
  const p99 = fold ? tdQuantile(s?.values.get("dwell") as TDigest, 0.99) : exactP99;
  const distinct = fold ? hllEstimate(s?.values.get("user") as Hll) : new Set(events.map((e) => e.user)).size;
  return {
    events: N,
    beacons,
    bytes,
    exact: checks.filter(Boolean).length,
    checks: checks.length,
    p99,
    exactP99,
    distinct,
    exactDistinct: new Set(events.map((e) => e.user)).size,
    summary: s ? finalizeSummary(b.rules, s) : null,
  };
}

export function initTelemetry(): void {
  const btn = $<HTMLButtonElement>("tel-run");
  const fold = $<HTMLInputElement>("tel-fold");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    clearField($("tel-in"));
    clearField($("tel-out"));
    const r = await runTelemetry(fold.checked);
    const stats = $("tel-stats");
    stats.dataset.bytes = String(r.bytes);
    stats.textContent = `${r.events.toLocaleString("en")} events → ${r.beacons} beacons · ${formatBytes(r.bytes)}${
      fold.checked
        ? ` · p99 dwell ${r.p99.toFixed(0)} ms (exact ${r.exactP99.toFixed(0)}) · distinct users ≈ ${Math.round(r.distinct)} (exact ${r.exactDistinct})`
        : " · raw events, nothing folded"
    }`;
    setBadge(
      $("tel-badge"),
      r.exact,
      r.checks,
      fold.checked ? "count and max exact; sketches approximate" : "",
    );
    btn.disabled = false;
  });
}
