import { type AnyOperator, decodeCarrier, encodeCarrier, type Json } from "@semantic-interceptor/core";
import { compareStamps, type Stamp } from "./hlc.js";

/**
 * How a path is replicated, read off its operator's declared (and law-checked) properties:
 *
 * - "lattice": commutative and idempotent (setUnion, max, min, hll ...). The carrier is a
 *   join-semilattice, so replicas just combine whatever they receive; the laws already prove it
 *   converges.
 * - "contributions": commutative, not idempotent (sum, count, mean, tdigest ...). A generalised
 *   G-counter: each replica owns a versioned contribution, merges keep the highest version per
 *   replica, and the value folds all contributions. Works for any commutative monoid.
 * - "log": not commutative (listConcat, patch ...). A grow-only set of updates stamped with a hybrid
 *   logical clock, folded in stamp order: every replica folds the same sequence.
 * - "last" / "first": not commutative but idempotent with an obvious winner, so the log compacts
 *   to the single newest (or oldest) entry: a last-writer-wins (or first-writer-wins) register.
 */
export type Strategy = "lattice" | "contributions" | "log" | "last" | "first";

export function deriveStrategy(op: AnyOperator): Strategy {
  if (op.props.comm && op.props.idem) return "lattice";
  if (op.props.comm) return "contributions";
  if (op.name === "last") return "last";
  if (op.name === "first") return "first";
  return "log";
}

interface Entry {
  readonly stamp: Stamp;
  readonly value: unknown;
}

/** The replicated state of one path. */
export type PathState =
  | { kind: "lattice"; value: unknown }
  | { kind: "contributions"; parts: Map<string, { ver: number; value: unknown }> }
  | { kind: "log"; entries: Map<string, Entry> }
  | { kind: "last" | "first"; entry: Entry | undefined };

/** Limits that bound the work a peer's message can cause. */
export const LIMITS = {
  maxReplicas: 1024,
  maxLogEntries: 100_000,
  maxIdLength: 128,
  /** Versions and clock counters stay far below MAX_SAFE_INTEGER, so +1 is always exact. */
  maxCounter: 2 ** 31,
};

const stampKey = (s: Stamp): string => `${s[0]}:${s[1]}:${s[2]}`;

export function emptyState(strategy: Strategy, op: AnyOperator): PathState {
  switch (strategy) {
    case "lattice":
      return { kind: "lattice", value: op.identity };
    case "contributions":
      return { kind: "contributions", parts: new Map() };
    case "log":
      return { kind: "log", entries: new Map() };
    default:
      return { kind: strategy, entry: undefined };
  }
}

/** Apply a local update; returns the delta to broadcast. */
export function localUpdate(
  st: PathState,
  op: AnyOperator,
  input: unknown,
  replica: string,
  stamp: Stamp,
): Json {
  const lifted = op.lift(input);
  switch (st.kind) {
    case "lattice":
      st.value = op.combine(st.value, lifted);
      // A delta-state CRDT: the increment alone is enough, joins are idempotent.
      return { k: "L", v: encodeCarrier(op, lifted) };
    case "contributions": {
      const cur = st.parts.get(replica) ?? { ver: 0, value: op.identity };
      if (cur.ver >= LIMITS.maxCounter) throw new RangeError("contribution version limit reached");
      const next = { ver: cur.ver + 1, value: op.combine(cur.value, lifted) };
      st.parts.set(replica, next);
      return { k: "C", p: [[replica, next.ver, encodeCarrier(op, next.value)]] };
    }
    case "log": {
      if (st.entries.size >= LIMITS.maxLogEntries)
        throw new RangeError("log is full: no more updates on this path");
      st.entries.set(stampKey(stamp), { stamp, value: lifted });
      return { k: "G", e: [[...stamp, encodeCarrier(op, lifted)]] };
    }
    default: {
      const entry = { stamp, value: lifted };
      if (wins(st.kind, entry, st.entry)) st.entry = entry;
      return { k: "R", e: [...stamp, encodeCarrier(op, lifted)] };
    }
  }
}

const wins = (kind: "last" | "first", a: Entry, b: Entry | undefined): boolean =>
  b === undefined ||
  (kind === "last" ? compareStamps(a.stamp, b.stamp) > 0 : compareStamps(a.stamp, b.stamp) < 0);

/** The full state of a path, for anti-entropy. */
export function fullState(st: PathState, op: AnyOperator): Json {
  switch (st.kind) {
    case "lattice":
      return { k: "L", v: encodeCarrier(op, st.value) };
    case "contributions":
      return { k: "C", p: [...st.parts].map(([id, p]) => [id, p.ver, encodeCarrier(op, p.value)]) };
    case "log":
      return { k: "G", e: [...st.entries.values()].map((e) => [...e.stamp, encodeCarrier(op, e.value)]) };
    default:
      return { k: "R", e: st.entry ? [...st.entry.stamp, encodeCarrier(op, st.entry.value)] : null };
  }
}

/** A validated delta, ready to merge. */
export type Delta =
  | { k: "L"; v: unknown }
  | { k: "C"; p: Array<[string, number, unknown]> }
  | { k: "G"; e: Entry[] }
  | { k: "R"; e: Entry | null };

const isId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= LIMITS.maxIdLength;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isSmall = (v: unknown): v is number => isCount(v) && v <= LIMITS.maxCounter;

function decodeStamp(a: unknown[], at: number): Stamp {
  const [l, c, id] = [a[at], a[at + 1], a[at + 2]];
  if (!isCount(l) || !isSmall(c) || !isId(id)) throw new TypeError("bad stamp");
  return [l, c, id];
}

/**
 * Decode a peer's delta strictly: wrong shapes, carriers or sizes throw TypeError, so a broken or
 * hostile tab cannot corrupt this replica.
 */
export function decodeDelta(strategy: Strategy, op: AnyOperator, json: unknown): Delta {
  if (json === null || typeof json !== "object" || Array.isArray(json))
    throw new TypeError("delta must be an object");
  const d = json as { k?: unknown; v?: unknown; p?: unknown; e?: unknown };
  const want = { lattice: "L", contributions: "C", log: "G", last: "R", first: "R" }[strategy];
  if (d.k !== want) throw new TypeError(`expected a ${want} delta`);
  switch (d.k) {
    case "L":
      return { k: "L", v: decodeCarrier(op, d.v as Json) };
    case "C": {
      if (!Array.isArray(d.p) || d.p.length > LIMITS.maxReplicas) throw new TypeError("bad contributions");
      return {
        k: "C",
        // Array.from visits holes as undefined, so a sparse array fails validation instead of skipping it.
        p: Array.from(d.p as unknown[], (x) => {
          if (!Array.isArray(x) || x.length !== 3 || !isId(x[0]) || !isSmall(x[1]))
            throw new TypeError("bad contribution");
          return [x[0], x[1], decodeCarrier(op, x[2] as Json)];
        }),
      };
    }
    case "G": {
      if (!Array.isArray(d.e) || d.e.length > LIMITS.maxLogEntries) throw new TypeError("bad log");
      return {
        k: "G",
        e: Array.from(d.e as unknown[], (x) => {
          if (!Array.isArray(x) || x.length !== 4) throw new TypeError("bad log entry");
          return { stamp: decodeStamp(x, 0), value: decodeCarrier(op, x[3] as Json) };
        }),
      };
    }
    default: {
      if (d.e === null) return { k: "R", e: null };
      if (!Array.isArray(d.e) || d.e.length !== 4) throw new TypeError("bad register");
      return { k: "R", e: { stamp: decodeStamp(d.e, 0), value: decodeCarrier(op, d.e[3] as Json) } };
    }
  }
}

/** The stamps a delta carries (the clock advances past them). */
export function stampsOf(d: Delta): Stamp[] {
  if (d.k === "G") return d.e.map((e) => e.stamp);
  if (d.k === "R" && d.e) return [d.e.stamp];
  return [];
}

/** The carrier values a delta carries. */
export function carriersOf(d: Delta): unknown[] {
  if (d.k === "L") return [d.v];
  if (d.k === "C") return d.p.map((x) => x[2]);
  if (d.k === "G") return d.e.map((e) => e.value);
  return d.e ? [d.e.value] : [];
}

/** What a merge changed: whether the state moved, and the stamps newly merged (for the clock). */
export interface MergeResult {
  readonly changed: boolean;
  readonly stamps: Stamp[];
}

const sameCarrier = (op: AnyOperator, a: unknown, b: unknown): boolean =>
  op.eq ? op.eq(a, b) : JSON.stringify(encodeCarrier(op, a)) === JSON.stringify(encodeCarrier(op, b));

/**
 * Merge a validated delta, all or nothing: limits are checked before anything changes. `self` is
 * this replica's id: entries about it are skipped. They are echoes of what it already has, or
 * forgeries; it is the only authority on its own entries, so a forged one can never displace them.
 */
export function mergeDelta(st: PathState, op: AnyOperator, d: Delta, self: string): MergeResult {
  if (st.kind === "lattice" && d.k === "L") {
    const next = op.combine(st.value, d.v);
    const changed = !sameCarrier(op, next, st.value);
    if (changed) st.value = next;
    return { changed, stamps: [] };
  }
  if (st.kind === "contributions" && d.k === "C") {
    const best = new Map<string, [number, unknown]>();
    for (const [id, ver, value] of d.p) {
      // Entries about this replica are echoes (or forgeries): it is the authority on its own, so skip them.
      if (id === self) continue;
      if ((st.parts.get(id)?.ver ?? -1) < ver && (best.get(id)?.[0] ?? -1) < ver) best.set(id, [ver, value]);
    }
    const added = [...best.keys()].filter((id) => !st.parts.has(id)).length;
    // One slot stays reserved for this replica's own contribution.
    const reserved = st.parts.has(self) ? 0 : 1;
    if (st.parts.size + added > LIMITS.maxReplicas - reserved) throw new TypeError("too many replicas");
    for (const [id, [ver, value]] of best) st.parts.set(id, { ver, value });
    return { changed: best.size > 0, stamps: [] };
  }
  if (st.kind === "log" && d.k === "G") {
    const fresh = new Map<string, Entry>();
    for (const e of d.e) {
      if (e.stamp[2] === self) continue;
      const key = stampKey(e.stamp);
      if (!st.entries.has(key)) fresh.set(key, e);
    }
    if (st.entries.size + fresh.size > LIMITS.maxLogEntries) throw new TypeError("log is full");
    for (const [key, e] of fresh) st.entries.set(key, e);
    return { changed: fresh.size > 0, stamps: [...fresh.values()].map((e) => e.stamp) };
  }
  if ((st.kind === "last" || st.kind === "first") && d.k === "R") {
    if (d.e && d.e.stamp[2] !== self && wins(st.kind, d.e, st.entry)) {
      st.entry = d.e;
      return { changed: true, stamps: [d.e.stamp] };
    }
    return { changed: false, stamps: [] };
  }
  throw new TypeError("delta does not match the path's strategy");
}

/** The folded carrier of a path: what to act on the initial value with. */
export function foldedValue(st: PathState, op: AnyOperator): unknown {
  switch (st.kind) {
    case "lattice":
      return st.value;
    case "contributions": {
      // Sorted by replica id: the order does not matter algebraically, but floating point and
      // sketches then fold identically on every replica.
      let acc = op.identity;
      for (const id of [...st.parts.keys()].sort()) acc = op.combine(acc, st.parts.get(id)?.value);
      return acc;
    }
    case "log": {
      let acc = op.identity;
      for (const e of [...st.entries.values()].sort((a, b) => compareStamps(a.stamp, b.stamp)))
        acc = op.combine(acc, e.value);
      return acc;
    }
    default:
      return st.entry ? st.entry.value : op.identity;
  }
}
