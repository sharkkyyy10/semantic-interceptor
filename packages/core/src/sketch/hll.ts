import type { Operator } from "../algebra.js";
import type { Json } from "../json.js";
import { int, type Rng } from "../random.js";

/** A HyperLogLog sketch: 2^p one-byte registers. Values are immutable; operations copy. */
export interface Hll {
  readonly p: number;
  readonly reg: Uint8Array;
}

const utf8 = new TextEncoder();

/** MurmurHash3 x86 32-bit of a byte string. */
export function murmur3(bytes: Uint8Array, seed: number): number {
  let h = seed >>> 0;
  const n = bytes.length;
  const blocks = n & ~3;
  for (let i = 0; i < blocks; i += 4) {
    let k =
      (bytes[i] as number) |
      ((bytes[i + 1] as number) << 8) |
      ((bytes[i + 2] as number) << 16) |
      ((bytes[i + 3] as number) << 24);
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  let k = 0;
  switch (n & 3) {
    // biome-ignore lint/suspicious/noFallthroughSwitchClause: MurmurHash3 tail handling falls through
    case 3:
      k ^= (bytes[blocks + 2] as number) << 16;
    // biome-ignore lint/suspicious/noFallthroughSwitchClause: MurmurHash3 tail handling falls through
    case 2:
      k ^= (bytes[blocks + 1] as number) << 8;
    case 1:
      k ^= bytes[blocks] as number;
      k = Math.imul(k, 0xcc9e2d51);
      k = (k << 15) | (k >>> 17);
      k = Math.imul(k, 0x1b873593);
      h ^= k;
  }
  h ^= n;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Register index and rank of an item. Two 32-bit hashes give 64 - p bits for the rank. */
function position(item: string | number, p: number): [number, number] {
  const bytes = utf8.encode(typeof item === "number" ? `#${item}` : item);
  const h1 = murmur3(bytes, 0);
  const h2 = murmur3(bytes, 0x9747b28c);
  const idx = h1 >>> (32 - p);
  const rest = (h1 << p) >>> 0;
  const restBits = 32 - p;
  const lead = Math.clz32(rest);
  const rank = lead < restBits ? lead + 1 : restBits + Math.clz32(h2) + 1;
  return [idx, rank];
}

/** An empty sketch with 2^p registers (4 <= p <= 16). */
export function hllEmpty(p = 12): Hll {
  if (!Number.isInteger(p) || p < 4 || p > 16) throw new RangeError("hll precision p must be in 4..16");
  return { p, reg: new Uint8Array(1 << p) };
}

/** Add items to a copy of a sketch. */
export function hllAdd(s: Hll, items: Iterable<string | number>): Hll {
  const reg = new Uint8Array(s.reg);
  for (const it of items) {
    const [i, r] = position(it, s.p);
    if (r > (reg[i] as number)) reg[i] = r;
  }
  return { p: s.p, reg };
}

/** Register-wise maximum: the sketch of the union. */
export function hllMerge(a: Hll, b: Hll): Hll {
  if (a.p !== b.p) throw new RangeError(`cannot merge hll sketches with p=${a.p} and p=${b.p}`);
  const reg = new Uint8Array(a.reg.length);
  for (let i = 0; i < reg.length; i++) {
    const x = a.reg[i] as number;
    const y = b.reg[i] as number;
    reg[i] = Math.max(x, y);
  }
  return { p: a.p, reg };
}

/** Cardinality estimate (HyperLogLog with linear counting for small ranges). */
export function hllEstimate(s: Hll): number {
  const m = s.reg.length;
  let sum = 0;
  let zeros = 0;
  for (let i = 0; i < m; i++) {
    const r = s.reg[i] as number;
    sum += 2 ** -r;
    if (r === 0) zeros++;
  }
  const alpha = 0.7213 / (1 + 1.079 / m);
  const e = (alpha * m * m) / sum;
  if (e <= 2.5 * m && zeros > 0) return m * Math.log(m / zeros);
  return e;
}

/** Standard error of the estimate: 1.04 / sqrt(2^p). */
export function hllStdError(p: number): number {
  return 1.04 / Math.sqrt(1 << p);
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * Compact JSON: sparse `{p, s: [index * 64 + rank, ...]}` when few registers are set,
 * otherwise dense `{p, d: base64}`.
 */
export function hllEncode(s: Hll): Json {
  const sparse: number[] = [];
  for (let i = 0; i < s.reg.length; i++) {
    const r = s.reg[i] as number;
    if (r) sparse.push(i * 64 + r);
  }
  const denseLen = Math.ceil(s.reg.length / 3) * 4;
  const sparseLen = sparse.reduce((acc, v) => acc + String(v).length + 1, 0);
  return sparseLen < denseLen ? { p: s.p, s: sparse } : { p: s.p, d: toBase64(s.reg) };
}

/**
 * Decode compact JSON, strictly: the input may come from an untrusted client. Throws TypeError on
 * anything `hllEncode` could not have produced (bad precision, out-of-range index or rank, wrong length).
 */
export function hllDecode(j: Json): Hll {
  if (j === null || typeof j !== "object" || Array.isArray(j)) throw new TypeError("hll: expected an object");
  const o = j as { p?: unknown; s?: unknown; d?: unknown };
  if (typeof o.p !== "number" || !Number.isInteger(o.p) || o.p < 4 || o.p > 16)
    throw new TypeError("hll: bad precision");
  const out = hllEmpty(o.p);
  const reg = new Uint8Array(out.reg);
  const maxRank = 65 - o.p;
  if ((o.s === undefined) === (o.d === undefined))
    throw new TypeError("hll: expected exactly one of s and d");
  if (o.d !== undefined) {
    if (typeof o.d !== "string") throw new TypeError("hll: d must be base64");
    let bytes: Uint8Array;
    try {
      bytes = fromBase64(o.d);
    } catch {
      throw new TypeError("hll: d is not valid base64");
    }
    if (bytes.length !== reg.length) throw new TypeError("hll: wrong register count");
    if (bytes.some((r) => r > maxRank)) throw new TypeError("hll: register rank out of range");
    reg.set(bytes);
  } else {
    if (!Array.isArray(o.s)) throw new TypeError("hll: s must be an array");
    for (const v of o.s) {
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0)
        throw new TypeError("hll: bad sparse entry");
      const idx = Math.floor(v / 64);
      const rank = v % 64;
      if (idx >= reg.length || rank < 1 || rank > maxRank)
        throw new TypeError("hll: sparse entry out of range");
      reg[idx] = Math.max(reg[idx] as number, rank);
    }
  }
  return { p: out.p, reg };
}

const cache = new Map<number, Operator<Hll, string | number>>();

/** HyperLogLog distinct-count operator. Associative, commutative and idempotent (register-wise max). */
export function hll(p = 12): Operator<Hll, string | number> {
  const hit = cache.get(p);
  if (hit) return hit;
  const empty = hllEmpty(p);
  const op: Operator<Hll, string | number> = {
    name: p === 12 ? "hll" : `hll(${p})`,
    identity: empty,
    props: { assoc: true, comm: true, idem: true },
    combine: hllMerge,
    lift: (x) => hllAdd(empty, [x]),
    foldMany: (acc, xs) => hllAdd(acc, xs),
    eq: (a, b) => a.p === b.p && a.reg.every((v, i) => v === b.reg[i]),
    sample: (r: Rng) =>
      hllAdd(
        empty,
        Array.from({ length: int(r, 0, 40) }, () => int(r, 0, 500)),
      ),
    finalize: hllEstimate,
    encode: hllEncode,
    // A sketch of another precision cannot be merged: reject it at decode time, not at merge time.
    decode: (j) => {
      const h = hllDecode(j);
      if (h.p !== p) throw new TypeError(`hll: expected precision ${p}, got ${h.p}`);
      return h;
    },
  };
  cache.set(p, op);
  return op;
}
