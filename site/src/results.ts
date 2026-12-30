import { formatBytes } from "./lab/scale";

interface Bench {
  fetch: {
    http2: Array<{
      method: string;
      requests_per_1000: number;
      bytes_per_1000: number;
      p50_ms: number;
      p95_ms: number;
      identical: number;
    }>;
  };
  telemetry: {
    events: number;
    bytes: { perEvent: number; batchedRaw: number; folded: number };
    requests: { perEvent: number; batchedRaw: number; folded: number };
    exact: { count: boolean; sum: boolean; max: boolean };
    quantiles: Array<{ q: number; valueError: number; rankError: number }>;
    distinct: { exact: number; estimate: number; error: number };
  };
  state: {
    browser: Array<{
      scheduler: string;
      updatesPerSecond: number;
      renders: number;
      droppedFrames: number;
      longestFrameMs: number;
      identical: boolean;
    }> | null;
  };
}

const NAMES: Record<string, string> = {
  none: "No interceptor",
  dedupe: "Dedupe only",
  "batch:4ms": "Semantic Interceptor, 4 ms",
  "batch:8ms": "Semantic Interceptor, 8 ms",
  "batch:auto": "Self-tuning window",
};

function fill(id: string, rows: string[][]): void {
  const tbody = document.querySelector(`#${id} tbody`);
  if (!tbody) return;
  tbody.replaceChildren(
    ...rows.map((r) => {
      const tr = document.createElement("tr");
      for (const c of r) {
        const td = document.createElement("td");
        td.textContent = c;
        tr.append(td);
      }
      return tr;
    }),
  );
}

const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

export function renderBench(b: Bench): void {
  fill(
    "h2-table",
    b.fetch.http2.map((r) => [
      NAMES[r.method] ?? r.method,
      formatBytes(r.bytes_per_1000),
      String(r.requests_per_1000),
      String(r.p50_ms),
      String(r.p95_ms),
      `${(r.identical * 100).toFixed(0)}%`,
    ]),
  );
  const t = b.telemetry;
  const yes = (v: boolean) => (v ? "exact ✓" : "differs ✗");
  fill("tel-table", [
    [
      "Bytes, one beacon per event",
      `${formatBytes(t.bytes.perEvent)} (${t.requests.perEvent.toLocaleString("en")} requests)`,
    ],
    ["Bytes, raw events batched", `${formatBytes(t.bytes.batchedRaw)} (${t.requests.batchedRaw} requests)`],
    ["Bytes, folded summaries", `${formatBytes(t.bytes.folded)} (${t.requests.folded} requests)`],
    ["Count, sum and max", `${yes(t.exact.count)} · ${yes(t.exact.sum)} · ${yes(t.exact.max)}`],
    ...t.quantiles.map((q) => [
      `t-digest p${String(q.q * 100).replace(/\.0$/, "")} dwell`,
      `rank error ${pct(q.rankError, 2)} · value error ${pct(q.valueError)}`,
    ]),
    [
      "HyperLogLog distinct users",
      `${Math.round(t.distinct.estimate).toLocaleString("en")} vs ${t.distinct.exact.toLocaleString("en")} exact (${pct(t.distinct.error)})`,
    ],
  ]);
  fill(
    "state-table",
    (b.state.browser ?? []).map((r) => [
      r.scheduler === "sync" ? "sync (no folding)" : r.scheduler,
      r.updatesPerSecond.toLocaleString("en"),
      r.renders.toLocaleString("en"),
      String(r.droppedFrames),
      r.longestFrameMs.toFixed(1),
      r.identical ? "identical ✓" : "differs ✗",
    ]),
  );
}
