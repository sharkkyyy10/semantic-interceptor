import {
  canonicalJson,
  compile,
  deepEqual,
  foldInputs,
  mulberry32,
  resolveOp,
} from "@semantic-interceptor/core";
import { splitById, withParam } from "@semantic-interceptor/fetch";
import type { BatchCandidate, Candidate, DedupeCandidate, FoldCandidate } from "./propose.js";
import { nameOf } from "./propose.js";

export type Status = "proposed" | "verified" | "rejected";

/** Where a candidate stands after shadow verification. */
export interface Verdict {
  readonly candidate: Candidate;
  status: Status;
  /** Identical comparisons so far. */
  comparisons: number;
  mismatches: number;
  /** The first mismatch, for the report. */
  firstMismatch?: { readonly urls: readonly string[]; readonly detail: string };
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface ShadowOptions {
  /** Identical comparisons needed (with zero mismatches) before a rule is verified. Default 200. */
  readonly required?: number;
  /** Called after every comparison, e.g. to animate progress. */
  readonly onProgress?: (v: Verdict) => void;
}

const record = (
  v: Verdict,
  same: boolean,
  required: number,
  urls: readonly string[],
  detail: string,
): void => {
  if (v.status === "rejected") return;
  if (same) {
    v.comparisons += 1;
    if (v.comparisons >= required && v.mismatches === 0) v.status = "verified";
  } else {
    v.mismatches += 1;
    v.status = "rejected";
    v.firstMismatch ??= { urls, detail };
  }
};

async function readJson(f: Fetch, url: string): Promise<unknown> {
  const res = await f(url);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Shadow-verify a batch candidate: for a group of real requests, send the merged request and every
 * original, split the merged response per caller, and compare each part with the original response
 * by deep equality after a stable JSON sort. Never touches what the application receives.
 */
export async function shadowBatch(
  v: Verdict,
  f: Fetch,
  group: readonly URL[],
  required: number,
): Promise<void> {
  const c = v.candidate as BatchCandidate;
  if (group.length < 2 || v.status === "rejected") return;
  const op = resolveOp("setUnion");
  let acc = op.identity as readonly unknown[];
  const idsOf = (u: URL) =>
    u.searchParams
      .getAll(c.param)
      .flatMap((x) => x.split(","))
      .map((x) => x.trim())
      .filter(Boolean);
  for (const u of group) acc = op.combine(acc, op.lift(idsOf(u))) as readonly unknown[];
  const first = group[0] as URL;
  const mergedUrl = withParam(first, c.param, acc.map(String), c.encode);
  const [merged, ...originals] = await Promise.all([
    readJson(f, mergedUrl.href),
    ...group.map((u) => readJson(f, u.href)),
  ]);
  const split = splitById(c.idField, { order: "response" });
  group.forEach((u, i) => {
    let part: unknown;
    try {
      part = split(merged, idsOf(u));
    } catch (err) {
      record(v, false, required, [mergedUrl.href, u.href], `split failed: ${String(err)}`);
      return;
    }
    const same = canonicalJson(part) === canonicalJson(originals[i]);
    record(
      v,
      same,
      required,
      [mergedUrl.href, u.href],
      same
        ? ""
        : `merged part ${canonicalJson(part).slice(0, 120)} != original ${canonicalJson(originals[i]).slice(0, 120)}`,
    );
  });
}

/** Shadow-verify a dedupe candidate: two identical concurrent GETs must return the same body. */
export async function shadowDedupe(v: Verdict, f: Fetch, url: URL, required: number): Promise<void> {
  if (v.status === "rejected") return;
  const [a, b] = await Promise.all([readJson(f, url.href), readJson(f, url.href)]);
  const same = canonicalJson(a) === canonicalJson(b);
  record(
    v,
    same,
    required,
    [url.href],
    same ? "" : "two identical concurrent requests returned different bodies",
  );
}

/**
 * Verify a fold candidate by replay: fold the recorded events in one go and, for random split
 * points, in two flushes merged afterwards. Exact operators must agree exactly and sketches under
 * their operator's equality. Laws are also checked by compiling the rule.
 */
export function shadowFold(v: Verdict, required: number, seed = 1): void {
  const c = v.candidate as FoldCandidate;
  compile({ telemetry: [{ event: c.event, fold: c.fold }] }, { mode: "ci" });
  const r = mulberry32(seed);
  const fields = Object.entries(c.fold).map(([name, ref]) => [name, resolveOp(ref)] as const);
  const foldAll = (events: ReadonlyArray<Readonly<Record<string, unknown>>>) =>
    fields.map(([name, op]) => {
      const inputs = events
        .map((e) => (op.name === "count" ? 1 : e[name]))
        .filter((x) => x !== undefined && x !== null);
      return foldInputs(op, op.identity, inputs);
    });
  const whole = foldAll(c.samples);
  for (let i = 0; i < required && v.status !== "rejected"; i++) {
    const cut = Math.floor(r() * (c.samples.length + 1));
    const a = foldAll(c.samples.slice(0, cut));
    const b = foldAll(c.samples.slice(cut));
    const same = fields.every(([, op], k) => {
      const merged = op.combine(a[k], b[k]);
      return op.eq ? op.eq(merged, whole[k]) : deepEqual(merged, whole[k]);
    });
    record(v, same, required, [], same ? "" : `split at ${cut} changed the summary`);
  }
}

/**
 * Verify every candidate against a live development or staging API by replaying recorded requests:
 * batch candidates in groups of `groupSize`, dedupe candidates one URL at a time, fold candidates by
 * replay. Stops a candidate at its first mismatch or once it has `required` identical comparisons.
 */
export async function verifyAll(
  candidates: readonly Candidate[],
  f: Fetch,
  requests: readonly URL[],
  options: ShadowOptions & { readonly groupSize?: number; readonly maxRounds?: number } = {},
): Promise<Verdict[]> {
  const required = options.required ?? 200;
  const groupSize = options.groupSize ?? 3;
  const verdicts: Verdict[] = candidates.map((candidate) => ({
    candidate,
    status: "proposed",
    comparisons: 0,
    mismatches: 0,
  }));
  for (const v of verdicts) {
    const c = v.candidate;
    if (c.kind === "fold") {
      shadowFold(v, required);
      options.onProgress?.(v);
      continue;
    }
    const pathMatches = (u: URL) => matchesPath(c, u);
    const pool = requests.filter(pathMatches);
    if (pool.length === 0) continue;
    const maxRounds = options.maxRounds ?? required * 4;
    for (let round = 0; round < maxRounds && v.status === "proposed"; round++) {
      if (c.kind === "batch") {
        const group = Array.from(
          { length: groupSize },
          (_, k) => pool[(round * groupSize + k) % pool.length] as URL,
        );
        await shadowBatch(v, f, group, required);
      } else {
        await shadowDedupe(v, f, pool[round % pool.length] as URL, required);
      }
      options.onProgress?.(v);
    }
  }
  return verdicts;
}

function matchesPath(c: DedupeCandidate | BatchCandidate, u: URL): boolean {
  const pattern = c.match.split(" ")[1] ?? "/";
  const ps = pattern.split("/").filter(Boolean);
  const ss = u.pathname.split("/").filter(Boolean);
  if (ps.length !== ss.length) return false;
  if (!ps.every((p, i) => p.startsWith(":") || p === ss[i])) return false;
  return c.kind === "dedupe" || u.searchParams.has(c.param);
}

export { nameOf };
