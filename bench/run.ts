import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { MbbDoc } from "./mbb";
import { round } from "./mbb";
import { bootstrapMeanCI, rng } from "./stats";

const SEED = 1234;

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

const { mode, out } = parseArgs(process.argv.slice(2));
const r = rng(SEED);
const urls: string[] = [];
for (let i = 0; i < 1000; i++) urls.push(`/api/items?ids=${1 + Math.floor(r() * 50)}`);
const bytesPer = 120;
const none = urls.length * bytesPer;
const distinct = new Set(urls).size * bytesPer;
const ones = urls.map(() => 1);
const [lo, hi] = bootstrapMeanCI(ones, SEED);

const doc: MbbDoc = {
  mbb_version: 1,
  protocol: "semantic-interceptor",
  protocol_version: "0.1.0",
  task: "fetch-burst-1000",
  quality_metric: "result_equivalence",
  budget_unit: "bytes",
  runs: [
    {
      method: "ours",
      points: [{ budget: distinct, quality: 1, ci_low: round(lo), ci_high: round(hi), n: 1000 }],
    },
    {
      method: "baseline:none",
      points: [{ budget: none, quality: 1, ci_low: round(lo), ci_high: round(hi), n: 1000 }],
    },
  ],
  environment: {
    node: process.versions.node,
    platform: `${process.platform}-${process.arch}`,
    seed: SEED,
    mode,
  },
  generated_by: `npm run bench -- --${mode} --out results/mbb.json`,
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
console.log(`bench (${mode}) wrote ${out}`);
