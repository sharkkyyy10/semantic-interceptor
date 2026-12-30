import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type FetchResult, type Method, runFetch } from "./fetch";
import { type MbbDoc, type MbbPoint, round } from "./mbb";
import { HTTP1, HTTP2 } from "./sim";
import { runStateSim } from "./state";
import { bootstrapMeanCI, mean } from "./stats";
import { runTelemetry } from "./telemetry";

const SEED = 1234;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv: string[]): { mode: "quick" | "full"; out: string } {
  let mode: "quick" | "full" = "quick";
  let out = "results/mbb.json";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--quick") mode = "quick";
    else if (a === "--full") mode = "full";
    else if (a === "--out") out = argv[++i] ?? out;
    else throw new Error(`unknown argument: ${a}`);
  }
  return { mode, out };
}

/** Several seeds of the same workload, pooled: one MBB point per method. */
async function pooled(method: Method, seeds: number[], model = HTTP1) {
  const runs: FetchResult[] = [];
  for (const s of seeds) runs.push(await runFetch(method, s, model));
  const ops = runs.reduce((a, r) => a + r.ops, 0);
  const identical = runs.flatMap((r) => r.identical);
  const bytes = runs.reduce((a, r) => a + r.bytes, 0);
  const requests = runs.reduce((a, r) => a + r.requests, 0);
  return {
    name: runs[0]?.method ?? "",
    ops,
    identical,
    bytesPer1000: (bytes / ops) * 1000,
    requestsPer1000: (requests / ops) * 1000,
    p95: mean(runs.map((r) => r.p95)),
    p50: mean(runs.map((r) => r.p50)),
  };
}

function point(p: Awaited<ReturnType<typeof pooled>>, ciSeed: number): MbbPoint {
  const [lo, hi] = bootstrapMeanCI(p.identical, ciSeed);
  return {
    budget: round(p.bytesPer1000, 1),
    quality: round(mean(p.identical)),
    ci_low: round(lo),
    ci_high: round(hi),
    n: p.ops,
    requests_per_1000: round(p.requestsPer1000, 1),
    p50_ms: round(p.p50, 2),
    p95_ms: round(p.p95, 2),
  };
}

async function main(): Promise<void> {
  const { mode, out } = parseArgs(process.argv.slice(2));
  const started = performance.now();
  const seeds = mode === "full" ? Array.from({ length: 10 }, (_, i) => SEED + i) : [SEED, SEED + 1];
  const windows = mode === "full" ? [1, 2, 4, 8, 16, 32] : [2, 8, 16];

  const none = await pooled({ kind: "none" }, seeds);
  const dedupe = await pooled({ kind: "dedupe" }, seeds);
  const ours: Array<Awaited<ReturnType<typeof pooled>>> = [];
  for (const w of windows) ours.push(await pooled({ kind: "batch", windowMs: w }, seeds));
  const auto = await pooled({ kind: "batch", windowMs: "auto" }, seeds);
  const oursPoints = ours.map((p, i) => ({ ...point(p, SEED + i), window_ms: windows[i] as number }));
  oursPoints.sort((a, b) => a.budget - b.budget);
  // Equal budgets cannot form a strictly increasing front: keep the first of any tie.
  const front = oursPoints.filter((p, i) => i === 0 || p.budget > (oursPoints[i - 1] as MbbPoint).budget);

  const h2 = [] as Array<{
    method: string;
    requests_per_1000: number;
    bytes_per_1000: number;
    p50_ms: number;
    p95_ms: number;
    identical: number;
  }>;
  for (const m of [
    { kind: "none" },
    { kind: "dedupe" },
    { kind: "batch", windowMs: 4 },
    { kind: "batch", windowMs: 8 },
    { kind: "batch", windowMs: "auto" },
  ] as Method[]) {
    const p = await pooled(m, seeds, HTTP2);
    h2.push({
      method: p.name,
      requests_per_1000: round(p.requestsPer1000, 1),
      bytes_per_1000: round(p.bytesPer1000, 1),
      p50_ms: round(p.p50, 2),
      p95_ms: round(p.p95, 2),
      identical: round(mean(p.identical)),
    });
  }

  const telemetry = runTelemetry(SEED, mode === "full" ? 100_000 : 20_000);
  const stateSim = (["sync", "microtask", "frame"] as const).map((k) => runStateSim(SEED, k));
  let stateBrowser: unknown = null;
  if (mode === "full") {
    execSync("npx tsc -b", { cwd: ROOT, stdio: "inherit" });
    const { runStateBrowser } = await import("./state-browser");
    stateBrowser = await runStateBrowser(ROOT, 3, 10_000);
  }

  const command = `npm run bench -- --${mode} --out ${out}`;
  const env = {
    node: process.versions.node,
    platform: `${process.platform}-${process.arch}`,
    seed: SEED,
    mode,
  };
  const doc: MbbDoc = {
    mbb_version: 1,
    protocol: "semantic-interceptor",
    protocol_version: "0.1.0",
    task: "fetch-burst-1000",
    quality_metric: "result_equivalence",
    budget_unit: "bytes",
    runs: [
      { method: "ours", points: front },
      { method: "baseline:no-interceptor", points: [point(none, SEED + 100)] },
      { method: "baseline:dedupe-only", points: [point(dedupe, SEED + 101)] },
      { method: "ours:auto-window", points: [point(auto, SEED + 102)] },
    ],
    environment: env,
    generated_by: command,
    notes:
      "Budget is network bytes (request and response, headers included) per 1,000 component mounts on a simulated HTTP/1.1 API " +
      "(6 connections, 30 ms RTT). Quality is the fraction of mounts whose parsed response equals the direct, unmerged answer. " +
      "Points of 'ours' are batch windows (window_ms). Seeds: " +
      seeds.join(", "),
  };
  const details = {
    protocol: "semantic-interceptor",
    generated_by: command,
    environment: env,
    fetch: {
      model: { http1: HTTP1, http2: { ...HTTP2, connections: "unlimited" } },
      seeds,
      http1: [none, dedupe, ...ours, auto].map((p) => ({
        method: p.name,
        requests_per_1000: round(p.requestsPer1000, 1),
        bytes_per_1000: round(p.bytesPer1000, 1),
        identical: round(mean(p.identical)),
        p50_ms: round(p.p50, 2),
        p95_ms: round(p.p95, 2),
      })),
      http2: h2,
    },
    telemetry,
    state: { simulated: stateSim, browser: stateBrowser },
    runtime_s: round((performance.now() - started) / 1000, 1),
  };

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  const detailsOut = join(dirname(out), "bench.json");
  writeFileSync(detailsOut, `${JSON.stringify(details, null, 2)}\n`);
  console.log(`bench (${mode}) wrote ${out} and ${detailsOut} in ${details.runtime_s} s`);
}

await main();
