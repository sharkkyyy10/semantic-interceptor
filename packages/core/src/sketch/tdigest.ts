import type { Operator } from "../algebra";
import type { Json } from "../json";
import { int, type Rng } from "../random";

/**
 * A merging t-digest (Dunning, k1 scale function). Centroids are kept sorted by mean.
 * Values are immutable; every operation returns a new digest.
 */
export interface TDigest {
  readonly delta: number;
  readonly means: readonly number[];
  readonly weights: readonly number[];
  readonly n: number;
  readonly min: number;
  readonly max: number;
}

export function tdEmpty(delta = 100): TDigest {
  return {
    delta,
    means: [],
    weights: [],
    n: 0,
    min: Number.POSITIVE_INFINITY,
    max: Number.NEGATIVE_INFINITY,
  };
}

const k1 = (q: number, delta: number): number => (delta / (2 * Math.PI)) * Math.asin(2 * q - 1);
const k1Inv = (k: number, delta: number): number => {
  const x = (k * 2 * Math.PI) / delta;
  if (x >= Math.PI / 2) return 1;
  return (Math.sin(x) + 1) / 2;
};

/** One merging pass over centroids sorted by (mean, weight). */
function compress(means: number[], weights: number[], delta: number, n: number): [number[], number[]] {
  const outM: number[] = [];
  const outW: number[] = [];
  if (means.length === 0) return [outM, outW];
  let curM = means[0] as number;
  let curW = weights[0] as number;
  let before = 0;
  let qLimit = k1Inv(k1(0, delta) + 1, delta);
  for (let i = 1; i < means.length; i++) {
    const m = means[i] as number;
    const w = weights[i] as number;
    const proposed = curW + w;
    if ((before + proposed) / n <= qLimit) {
      curM += ((m - curM) * w) / proposed;
      curW = proposed;
    } else {
      outM.push(curM);
      outW.push(curW);
      before += curW;
      qLimit = k1Inv(k1(before / n, delta) + 1, delta);
      curM = m;
      curW = w;
    }
  }
  outM.push(curM);
  outW.push(curW);
  return [outM, outW];
}

/**
 * All centroids of both digests ordered by (mean, weight). A full sort, not a merge of two sorted
 * lists: a compressed digest may hold equal means in any weight order, and only a total order over
 * (mean, weight) makes the result independent of argument order.
 */
function mergeLists(a: TDigest, b: TDigest): [number[], number[]] {
  const idx: Array<[number, number]> = [];
  for (let i = 0; i < a.means.length; i++) idx.push([a.means[i] as number, a.weights[i] as number]);
  for (let i = 0; i < b.means.length; i++) idx.push([b.means[i] as number, b.weights[i] as number]);
  idx.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  return [idx.map((x) => x[0]), idx.map((x) => x[1])];
}

/** Merge two digests (same delta). Commutative exactly; associative up to the digest's rank tolerance. */
export function tdMerge(a: TDigest, b: TDigest): TDigest {
  if (a.delta !== b.delta)
    throw new RangeError(`cannot merge t-digests with delta ${a.delta} and ${b.delta}`);
  if (a.n === 0) return b;
  if (b.n === 0) return a;
  const n = a.n + b.n;
  const [m, w] = mergeLists(a, b);
  const [means, weights] = compress(m, w, a.delta, n);
  return { delta: a.delta, means, weights, n, min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) };
}

/** Add many raw values in one pass (sort once, then merge). */
export function tdAdd(d: TDigest, values: readonly number[]): TDigest {
  const xs = values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (xs.length === 0) return d;
  const fresh: TDigest = {
    delta: d.delta,
    means: xs,
    weights: xs.map(() => 1),
    n: xs.length,
    min: xs[0] as number,
    max: xs[xs.length - 1] as number,
  };
  const [m, w] = d.n === 0 ? [xs, fresh.weights as number[]] : mergeLists(d, fresh);
  const n = d.n + xs.length;
  const [means, weights] = compress(m, w, d.delta, n);
  return {
    delta: d.delta,
    means,
    weights,
    n,
    min: Math.min(d.min, fresh.min),
    max: Math.max(d.max, fresh.max),
  };
}

/** Interpolate from x to y, clamped to [x, y]: rounding must never overshoot, or quantiles stop being monotone. */
function lerp(x: number, y: number, f: number): number {
  const v = x + (y - x) * f;
  return v < x ? x : v > y ? y : v;
}

/** Estimated value at quantile q in [0, 1]. Monotone in q. */
export function tdQuantile(d: TDigest, q: number): number {
  if (d.n === 0) return Number.NaN;
  if (q <= 0) return d.min;
  if (q >= 1) return d.max;
  const t = q * d.n;
  const last = d.means.length - 1;
  const w0 = d.weights[0] as number;
  if (t < w0 / 2) {
    if (w0 === 1) return d.min;
    return lerp(d.min, d.means[0] as number, t / (w0 / 2));
  }
  const wl = d.weights[last] as number;
  if (t > d.n - wl / 2) {
    if (wl === 1) return d.max;
    return lerp(d.means[last] as number, d.max, (t - (d.n - wl / 2)) / (wl / 2));
  }
  let cum = w0 / 2;
  for (let i = 0; i < last; i++) {
    const wi = d.weights[i] as number;
    const wj = d.weights[i + 1] as number;
    const step = (wi + wj) / 2;
    if (t <= cum + step) {
      const mi = d.means[i] as number;
      const mj = d.means[i + 1] as number;
      // Singleton neighbours are exact points: do not interpolate between their halves.
      if (wi === 1 && t - cum < 0.5) return mi;
      if (wj === 1 && cum + step - t <= 0.5) return mj;
      return lerp(mi, mj, (t - cum) / step);
    }
    cum += step;
  }
  return d.means[last] as number;
}

/** Estimated fraction of values <= x. */
export function tdCdf(d: TDigest, x: number): number {
  if (d.n === 0) return Number.NaN;
  if (x < d.min) return 0;
  if (x >= d.max) return 1;
  const last = d.means.length - 1;
  const m0 = d.means[0] as number;
  const w0 = d.weights[0] as number;
  if (x < m0) return m0 === d.min ? 0 : ((x - d.min) / (m0 - d.min)) * (w0 / 2 / d.n);
  let cum = w0 / 2;
  for (let i = 0; i < last; i++) {
    const mi = d.means[i] as number;
    const mj = d.means[i + 1] as number;
    const step = ((d.weights[i] as number) + (d.weights[i + 1] as number)) / 2;
    if (x < mj) return (cum + (mj === mi ? 0 : (step * (x - mi)) / (mj - mi))) / d.n;
    cum += step;
  }
  const ml = d.means[last] as number;
  const wl = d.weights[last] as number;
  return (cum + (d.max === ml ? 0 : ((x - ml) / (d.max - ml)) * (wl / 2))) / d.n;
}

/** Quantiles probed by the approximate equality. */
const PROBES = [0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99, 0.999];

/**
 * Rank tolerance of one digest: the k1 scale lets one centroid span at most about pi / delta of the
 * rank range (at the median), so a quantile estimate may be off by that much.
 */
export function tdRankTolerance(delta: number): number {
  return Math.PI / delta;
}

/**
 * Approximate equality: same count, min and max, and at every probed quantile q each digest's
 * estimate lies inside the other's quantile band [Q(q - tol), Q(q + tol)], tol = 2 pi / delta + 1 / n.
 * Each digest may be off from the exact quantile by up to one centroid span (pi / delta), so two
 * digests of the same data may disagree by twice that. A band in rank space (rather than comparing
 * ranks) stays well-defined for data with large atoms.
 */
export function tdApproxEqual(a: TDigest, b: TDigest): boolean {
  if (a.delta !== b.delta || a.n !== b.n) return false;
  if (a.n === 0) return true;
  if (!Object.is(a.min, b.min) || !Object.is(a.max, b.max)) return false;
  const tol = 2 * tdRankTolerance(a.delta) + 1 / a.n;
  const within = (x: TDigest, y: TDigest, q: number): boolean => {
    const v = tdQuantile(x, q);
    return tdQuantile(y, Math.max(0, q - tol)) <= v && v <= tdQuantile(y, Math.min(1, q + tol));
  };
  return PROBES.every((q) => within(a, b, q) && within(b, a, q));
}

export function tdEncode(d: TDigest): Json {
  const c: number[] = [];
  for (let i = 0; i < d.means.length; i++) c.push(d.means[i] as number, d.weights[i] as number);
  return d.n === 0 ? { d: d.delta, n: 0, c: [] } : { d: d.delta, n: d.n, lo: d.min, hi: d.max, c };
}

export function tdDecode(j: Json): TDigest {
  const o = j as { d?: number; n?: number; lo?: number; hi?: number; c?: number[] };
  const empty = tdEmpty(o.d ?? 100);
  if (!o.n) return empty;
  const means: number[] = [];
  const weights: number[] = [];
  const c = o.c ?? [];
  for (let i = 0; i + 1 < c.length; i += 2) {
    means.push(c[i] as number);
    weights.push(c[i + 1] as number);
  }
  return { delta: empty.delta, means, weights, n: o.n, min: o.lo ?? Number.NaN, max: o.hi ?? Number.NaN };
}

const cache = new Map<number, Operator<TDigest, number>>();

/** t-digest quantile operator. Laws hold up to `tdRankTolerance(delta)` (see `tdApproxEqual`). */
export function tdigest(delta = 100): Operator<TDigest, number> {
  const hit = cache.get(delta);
  if (hit) return hit;
  const empty = tdEmpty(delta);
  const op: Operator<TDigest, number> = {
    name: delta === 100 ? "tdigest" : `tdigest(${delta})`,
    identity: empty,
    props: { assoc: true, comm: true },
    combine: tdMerge,
    lift: (x) => tdAdd(empty, [x]),
    foldMany: tdAdd,
    eq: tdApproxEqual,
    sample: (r: Rng) => {
      const n = int(r, 0, 300);
      const shape = int(r, 0, 2);
      const xs = Array.from({ length: n }, () => {
        const u = r();
        return shape === 0 ? Math.round(u * 1000) : shape === 1 ? -Math.log(1 - u) * 50 : int(r, 0, 5);
      });
      return tdAdd(empty, xs);
    },
    finalize: (d) => ({
      n: d.n,
      min: d.n ? d.min : null,
      p50: d.n ? tdQuantile(d, 0.5) : null,
      p90: d.n ? tdQuantile(d, 0.9) : null,
      p99: d.n ? tdQuantile(d, 0.99) : null,
      max: d.n ? d.max : null,
    }),
    encode: tdEncode,
    decode: tdDecode,
  };
  cache.set(delta, op);
  return op;
}
