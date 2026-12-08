import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkLaws,
  hll,
  hllAdd,
  hllDecode,
  hllEmpty,
  hllEncode,
  hllEstimate,
  hllStdError,
  mulberry32,
  type Operator,
  opEq,
  tdAdd,
  tdApproxEqual,
  tdDecode,
  tdEmpty,
  tdEncode,
  tdigest,
  tdQuantile,
  tdRankTolerance,
} from "../src/index";
import { RUNS } from "./arbitraries";

/** fast-check arbitrary of carrier values built from the operator's seeded sampler. */
const sampled = <T>(op: Operator<T, unknown>) => fc.integer().map((seed) => op.sample(mulberry32(seed)));

function fcLaws<T>(op: Operator<T, unknown>, runs = RUNS): void {
  const arb = sampled(op);
  const eq = (a: T, b: T) => opEq(op, a, b);
  const c = (a: T, b: T) => op.combine(a, b);
  fc.assert(
    fc.property(arb, arb, arb, (a, b, d) => eq(c(c(a, b), d), c(a, c(b, d)))),
    { numRuns: runs },
  );
  fc.assert(
    fc.property(arb, (a) => eq(c(op.identity, a), a) && eq(c(a, op.identity), a)),
    { numRuns: runs },
  );
  if (op.props.comm)
    fc.assert(
      fc.property(arb, arb, (a, b) => eq(c(a, b), c(b, a))),
      { numRuns: runs },
    );
  if (op.props.idem)
    fc.assert(
      fc.property(arb, (a) => eq(c(a, a), a)),
      { numRuns: runs },
    );
}

/** Exact quantile (nearest rank) of sorted values. */
const exactQ = (sorted: readonly number[], q: number): number =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] as number;
/** Fraction of sorted values <= x. */
const rankOf = (sorted: readonly number[], x: number): number => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((sorted[mid] as number) <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo / sorted.length;
};

describe("HyperLogLog", () => {
  it("obeys its laws exactly (fast-check, 1,000 runs)", () => fcLaws(hll()));

  // A single HLL estimate is a random variable with standard error 1.04 / sqrt(4096) = 1.6% at p = 12,
  // so about a fifth of individual sets land beyond 2%. The error of the estimator is its relative
  // standard error over independent sets, which is what this test bounds.
  it("has relative standard error below 2% at 100k distinct items (60 independent sets)", () => {
    const errs: number[] = [];
    for (let t = 0; t < 60; t++) {
      const items = Array.from({ length: 100_000 }, (_, i) => `set${t}:${i}`);
      errs.push((hllEstimate(hllAdd(hllEmpty(12), items)) - 100_000) / 100_000);
    }
    const rse = Math.sqrt(errs.reduce((acc, e) => acc + e * e, 0) / errs.length);
    const bias = errs.reduce((acc, e) => acc + e, 0) / errs.length;
    expect(rse).toBeLessThan(0.02);
    expect(Math.abs(bias)).toBeLessThan(0.006);
    for (const e of errs) expect(Math.abs(e)).toBeLessThan(4 * hllStdError(12));
  });

  it("is exact-ish for small sets (linear counting) and ignores duplicates", () => {
    const s = hllAdd(hllEmpty(), ["a", "b", "c", "a", "b", 1, 1]);
    expect(Math.round(hllEstimate(s))).toBe(4);
  });

  it("merging sketches equals sketching the union", () => {
    const a = hllAdd(
      hllEmpty(),
      Array.from({ length: 5000 }, (_, i) => i),
    );
    const b = hllAdd(
      hllEmpty(),
      Array.from({ length: 5000 }, (_, i) => i + 2500),
    );
    const u = hllAdd(
      hllEmpty(),
      Array.from({ length: 7500 }, (_, i) => i),
    );
    expect(hll().eq?.(hll().combine(a, b), u)).toBe(true);
  });

  it("round-trips through compact JSON, sparse and dense", () => {
    const small = hllAdd(hllEmpty(), ["x", "y"]);
    const big = hllAdd(
      hllEmpty(),
      Array.from({ length: 20_000 }, (_, i) => i),
    );
    const es = hllEncode(small);
    const eb = hllEncode(big);
    expect(es).toHaveProperty("s");
    expect(eb).toHaveProperty("d");
    expect(hll().eq?.(hllDecode(JSON.parse(JSON.stringify(es))), small)).toBe(true);
    expect(hll().eq?.(hllDecode(JSON.parse(JSON.stringify(eb))), big)).toBe(true);
    expect(JSON.stringify(eb).length).toBeLessThan(6000);
  });

  it("rejects merging different precisions", () => {
    expect(() => hll().combine(hllEmpty(12), hllEmpty(10))).toThrow(RangeError);
  });
});

describe("t-digest", () => {
  const r = mulberry32(42);
  const values = Array.from({ length: 100_000 }, () => -Math.log(1 - r()) * 100);
  const sorted = [...values].sort((a, b) => a - b);

  it("obeys its laws up to the rank tolerance (fast-check, 1,000 runs)", () => fcLaws(tdigest()));

  it("passes the runtime law checker", () => {
    expect(checkLaws(tdigest(), { runs: 500 }).ok).toBe(true);
  });

  it("has p99 quantile (rank) error below 1% on 100k exponential values", () => {
    const d = tdAdd(tdEmpty(100), values);
    const est = tdQuantile(d, 0.99);
    expect(Math.abs(rankOf(sorted, est) - 0.99)).toBeLessThan(0.01);
    // Value-space error is reported by the benchmark; on this heavy tail it is about 1%.
    expect(Math.abs(est - exactQ(sorted, 0.99)) / exactQ(sorted, 0.99)).toBeLessThan(0.02);
  });

  it("stays accurate when built from 100 merged partial digests", () => {
    let d = tdEmpty(100);
    for (let i = 0; i < 100; i++)
      d = tdigest().combine(d, tdAdd(tdEmpty(100), values.slice(i * 1000, i * 1000 + 1000)));
    for (const q of [0.5, 0.9, 0.99, 0.999]) {
      expect(Math.abs(rankOf(sorted, tdQuantile(d, q)) - q)).toBeLessThan(0.01);
    }
    expect(d.means.length).toBeLessThan(200);
  });

  it("stays accurate when folded one value at a time", () => {
    let d = tdEmpty(100);
    for (const v of values.slice(0, 20_000)) d = tdigest().combine(d, tdigest().lift(v));
    const s = values.slice(0, 20_000).sort((a, b) => a - b);
    expect(Math.abs(rankOf(s, tdQuantile(d, 0.99)) - 0.99)).toBeLessThan(0.01);
  });

  it("is exactly commutative when equal means arrive in different weight orders", () => {
    // Regression: compressed digests can hold equal means with descending weights.
    const a = { delta: 100, means: [5, 5, 7], weights: [3, 1, 1], n: 5, min: 5, max: 7 };
    const b = { delta: 100, means: [5, 6], weights: [2, 1], n: 3, min: 5, max: 6 };
    expect(tdigest().combine(a, b)).toEqual(tdigest().combine(b, a));
  });

  it("is exactly commutative", () => {
    const a = tdAdd(tdEmpty(), values.slice(0, 3000));
    const b = tdAdd(tdEmpty(), values.slice(3000, 5000));
    expect(tdigest().combine(a, b)).toEqual(tdigest().combine(b, a));
  });

  it("round-trips through compact JSON", () => {
    const d = tdAdd(tdEmpty(), values.slice(0, 5000));
    const back = tdDecode(JSON.parse(JSON.stringify(tdEncode(d))));
    expect(back).toEqual(d);
    expect(tdApproxEqual(back, d)).toBe(true);
  });

  it("approximate equality still tells different distributions apart", () => {
    // Same count, min and max; the bulk is shifted by a tenth of the range.
    const xs = Array.from({ length: 1000 }, (_, i) => i / 10);
    const ys = xs.map((x) => (x === 0 || x === 99.9 ? x : Math.min(99.8, x + 10)));
    expect(tdApproxEqual(tdAdd(tdEmpty(), xs), tdAdd(tdEmpty(), xs))).toBe(true);
    expect(tdApproxEqual(tdAdd(tdEmpty(), xs), tdAdd(tdEmpty(), ys))).toBe(false);
  });

  it("has monotone quantiles, so every digest equals itself", () => {
    // Regression: interpolating 0.1667 -> 1 rounded to 1.0000000000000002, above the next mean (1).
    fc.assert(
      fc.property(sampled(tdigest()), sampled(tdigest()), (a, b) => {
        const d = tdigest().combine(a, b);
        let prev = Number.NEGATIVE_INFINITY;
        for (let i = 0; i <= 500; i++) {
          const v = tdQuantile(d, i / 500);
          if (v < prev) return false;
          prev = v;
        }
        return tdApproxEqual(d, d);
      }),
      { numRuns: RUNS },
    );
  });

  it("states its rank tolerance", () => {
    expect(tdRankTolerance(100)).toBeCloseTo(0.0314, 3);
  });
});
