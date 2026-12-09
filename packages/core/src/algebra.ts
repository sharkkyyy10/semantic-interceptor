import { deepEqual, getOwn, isPlainObject, type Json, setOwn } from "./json.js";
import { int, pick, type Rng } from "./random.js";

/** Algebraic properties an operator declares. Associativity is mandatory. */
export interface OperatorProps {
  readonly assoc: true;
  readonly comm?: boolean;
  readonly idem?: boolean;
}

/**
 * A merge operator: a monoid `(T, combine, identity)` with declared properties.
 *
 * - `lift` turns one raw input (an event field, a state update, a query value) into the carrier.
 * - `act` applies a folded value to a state. The correctness property the library relies on is
 *   `act(act(s, a), b) == act(s, combine(a, b))`: applying a merged update equals applying the
 *   updates one after the other. When `act` is absent, the state is the carrier and `act = combine`.
 * - `eq` is the equality the laws are checked under (exact unless the operator is a sketch).
 * - `sample` generates carrier values for the runtime law check, `sampleState` states for `act`.
 */
export interface Operator<T, In = T> {
  readonly name: string;
  readonly identity: T;
  readonly props: OperatorProps;
  combine(a: T, b: T): T;
  lift(input: In): T;
  /** Fold many raw inputs at once; must equal `inputs.reduce((acc, x) => combine(acc, lift(x)), acc)`. */
  foldMany?(acc: T, inputs: readonly In[]): T;
  act?(state: unknown, value: T): unknown;
  eq?(a: T, b: T): boolean;
  sample(r: Rng): T;
  sampleState?(r: Rng): unknown;
  /** A readable value for reports (mean -> number, sketches -> estimates). */
  finalize?(value: T): unknown;
  /** Compact JSON for transport, and its inverse. */
  encode?(value: T): Json;
  decode?(json: Json): T;
}

// biome-ignore lint/suspicious/noExplicitAny: an operator of any carrier, used only for registries
export type AnyOperator = Operator<any, any>;

/** Fold raw inputs through an operator, using its fast path when it has one. */
export function foldInputs<T, In>(op: Operator<T, In>, acc: T, inputs: readonly In[]): T {
  if (op.foldMany) return op.foldMany(acc, inputs);
  let out = acc;
  for (const x of inputs) out = op.combine(out, op.lift(x));
  return out;
}

/** Apply a folded value to a state through the operator's action (combine by default). */
export function actOn<T>(op: Operator<T, unknown>, state: unknown, value: T): unknown {
  return op.act ? op.act(state, value) : op.combine(state as T, value);
}

/** Equality the laws are checked under. */
export function opEq<T>(op: Operator<T, unknown>, a: T, b: T): boolean {
  return op.eq ? op.eq(a, b) : deepEqual(a, b);
}

const smallInt = (r: Rng): number => int(r, -1000, 1000);

/** Integer addition. Exact on safe integers; floating-point sums are only approximately associative. */
export const sum: Operator<number, number> = {
  name: "sum",
  identity: 0,
  props: { assoc: true, comm: true },
  combine: (a, b) => a + b,
  lift: (x) => x,
  sample: (r) => int(r, -1_000_000, 1_000_000),
  sampleState: (r) => int(r, -1_000_000, 1_000_000),
};

/** Counts inputs: every input lifts to 1, whatever its value. */
export const count: Operator<number, unknown> = {
  name: "count",
  identity: 0,
  props: { assoc: true, comm: true },
  combine: (a, b) => a + b,
  lift: () => 1,
  foldMany: (acc, xs) => acc + xs.length,
  sample: (r) => int(r, 0, 1_000_000),
  sampleState: (r) => int(r, 0, 1_000_000),
};

export const min: Operator<number, number> = {
  name: "min",
  identity: Number.POSITIVE_INFINITY,
  props: { assoc: true, comm: true, idem: true },
  combine: (a, b) => Math.min(a, b),
  lift: (x) => x,
  sample: smallInt,
  sampleState: smallInt,
};

export const max: Operator<number, number> = {
  name: "max",
  identity: Number.NEGATIVE_INFINITY,
  props: { assoc: true, comm: true, idem: true },
  combine: (a, b) => Math.max(a, b),
  lift: (x) => x,
  sample: smallInt,
  sampleState: smallInt,
};

/** An optional value: `[]` is "nothing yet", `[v]` holds v. Lets `undefined` and `null` be real values. */
export type Maybe<T> = readonly [] | readonly [T];

const sampleJson = (r: Rng, depth = 0): Json => {
  const k = int(r, 0, depth > 2 ? 3 : 6);
  if (k === 0) return null;
  if (k === 1) return r() < 0.5;
  if (k === 2) return smallInt(r);
  if (k === 3) return pick(r, ["a", "b", "c", "", "id"]);
  if (k === 4) return Array.from({ length: int(r, 0, 3) }, () => sampleJson(r, depth + 1));
  const o: Record<string, Json> = {};
  for (let i = int(r, 0, 3); i > 0; i--) o[pick(r, ["a", "b", "c", "d"])] = sampleJson(r, depth + 1);
  return o;
};

const sampleMaybe = (r: Rng): Maybe<Json> => (r() < 0.2 ? [] : [sampleJson(r)]);

/** Keeps the latest value. Associative and idempotent, not commutative. */
export const last: Operator<Maybe<unknown>, unknown> = {
  name: "last",
  identity: [],
  props: { assoc: true, comm: false, idem: true },
  combine: (a, b) => (b.length ? b : a),
  lift: (x) => [x],
  act: (state, v) => (v.length ? v[0] : state),
  sample: sampleMaybe,
  sampleState: (r) => sampleJson(r),
  finalize: (v) => v[0],
};

/**
 * Keeps the earliest value. Associative and idempotent, not commutative. As a state action it never
 * overwrites a defined state; `undefined` means "unset", so an `undefined` input carries no value.
 */
export const first: Operator<Maybe<unknown>, unknown> = {
  name: "first",
  identity: [],
  props: { assoc: true, comm: false, idem: true },
  combine: (a, b) => (a.length ? a : b),
  lift: (x) => (x === undefined ? [] : [x]),
  act: (state, v) => (state === undefined && v.length ? v[0] : state),
  sample: sampleMaybe,
  sampleState: (r) => (r() < 0.3 ? undefined : sampleJson(r)),
  // Inputs, not carriers, can be undefined; the law check covers lift through the store test.
  finalize: (v) => v[0],
};

/** Members of a set: strings or numbers. */
export type SetItem = string | number;

const cmpItem = (a: SetItem, b: SetItem): number => {
  if (typeof a !== typeof b) return typeof a === "number" ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** Canonical set: sorted (numbers before strings) and without duplicates. */
export function canonicalSet(items: Iterable<SetItem>): readonly SetItem[] {
  const out = [...new Set(items)].sort(cmpItem);
  return out;
}

const mergeSorted = (a: readonly SetItem[], b: readonly SetItem[]): readonly SetItem[] => {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out: SetItem[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    if (y === undefined || (x !== undefined && cmpItem(x, y) < 0)) {
      out.push(x as SetItem);
      i++;
    } else if (x === undefined || cmpItem(x, y) > 0) {
      out.push(y);
      j++;
    } else {
      out.push(x);
      i++;
      j++;
    }
  }
  return out;
};

const sampleSet = (r: Rng): readonly SetItem[] =>
  canonicalSet(
    Array.from({ length: int(r, 0, 6) }, () => (r() < 0.5 ? int(r, 0, 20) : pick(r, ["a", "b", "c"]))),
  );

/** Set union over canonical sorted arrays. Associative, commutative and idempotent. */
export const setUnion: Operator<readonly SetItem[], SetItem | readonly SetItem[]> = {
  name: "setUnion",
  identity: [],
  props: { assoc: true, comm: true, idem: true },
  combine: mergeSorted,
  lift: (x) => canonicalSet(Array.isArray(x) ? x : [x as SetItem]),
  foldMany: (acc, xs) =>
    mergeSorted(acc, canonicalSet(xs.flatMap((x) => (Array.isArray(x) ? x : [x as SetItem])))),
  act: (state, v) => mergeSorted(Array.isArray(state) ? canonicalSet(state as SetItem[]) : [], v),
  sample: sampleSet,
  sampleState: sampleSet,
};

/** Concatenation. Associative only. */
export const listConcat: Operator<readonly unknown[], unknown> = {
  name: "listConcat",
  identity: [],
  props: { assoc: true },
  combine: (a, b) => (a.length === 0 ? b : b.length === 0 ? a : [...a, ...b]),
  lift: (x) => [x],
  act: (state, v) => [...(Array.isArray(state) ? state : []), ...v],
  sample: (r) => Array.from({ length: int(r, 0, 4) }, () => smallInt(r)),
  sampleState: (r) => Array.from({ length: int(r, 0, 4) }, () => smallInt(r)),
};

/** Running mean stored as an exact sum and count. */
export interface MeanAcc {
  readonly sum: number;
  readonly count: number;
}

export const mean: Operator<MeanAcc, number> = {
  name: "mean",
  identity: { sum: 0, count: 0 },
  props: { assoc: true, comm: true },
  combine: (a, b) => ({ sum: a.sum + b.sum, count: a.count + b.count }),
  lift: (x) => ({ sum: x, count: 1 }),
  sample: (r) => ({ sum: int(r, -10_000, 10_000), count: int(r, 0, 100) }),
  finalize: (v) => (v.count === 0 ? null : v.sum / v.count),
  encode: (v) => [v.sum, v.count],
  decode: (j) => {
    if (!Array.isArray(j) || j.length !== 2) throw new TypeError("mean: expected [sum, count]");
    const [s, c] = j;
    if (
      typeof s !== "number" ||
      !Number.isFinite(s) ||
      typeof c !== "number" ||
      !Number.isInteger(c) ||
      c < 0
    ) {
      throw new TypeError("mean: bad sum or count");
    }
    return { sum: s, count: c };
  },
};

/** Key-wise merge of records through an inner operator. Inherits the inner operator's properties. */
export function mapMerge<T, In>(
  inner: Operator<T, In>,
): Operator<Readonly<Record<string, T>>, Readonly<Record<string, In>>> {
  const merge = (
    a: Readonly<Record<string, T>>,
    b: Readonly<Record<string, T>>,
  ): Readonly<Record<string, T>> => {
    const out: Record<string, T> = {};
    for (const k of Object.keys(a)) setOwn(out, k, a[k]);
    for (const k of Object.keys(b)) {
      const bv = b[k] as T;
      setOwn(out, k, Object.hasOwn(a, k) ? inner.combine(a[k] as T, bv) : bv);
    }
    return out;
  };
  const sampleRec = (r: Rng): Readonly<Record<string, T>> => {
    const o: Record<string, T> = {};
    for (let i = int(r, 0, 3); i > 0; i--) o[pick(r, ["a", "b", "c", "d"])] = inner.sample(r);
    return o;
  };
  return {
    name: `mapMerge(${inner.name})`,
    identity: {},
    props: { assoc: true, comm: inner.props.comm === true, idem: inner.props.idem === true },
    combine: merge,
    lift: (rec) => {
      const o: Record<string, T> = {};
      for (const k of Object.keys(rec)) setOwn(o, k, inner.lift(rec[k] as In));
      return o;
    },
    act: (state, v) => {
      const s: Record<string, unknown> = {};
      if (isPlainObject(state)) for (const k of Object.keys(state)) setOwn(s, k, state[k]);
      for (const k of Object.keys(v)) {
        const own = getOwn(s, k);
        const cur = own === undefined && !inner.act ? inner.identity : own;
        setOwn(s, k, actOn(inner as Operator<T, unknown>, cur, v[k] as T));
      }
      return s;
    },
    eq: (a, b) => {
      const ka = Object.keys(a).sort();
      const kb = Object.keys(b).sort();
      if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
      return ka.every((k) => opEq(inner as Operator<T, unknown>, a[k] as T, b[k] as T));
    },
    sample: sampleRec,
    sampleState: sampleRec,
    finalize: (v) => {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort()) setOwn(o, k, inner.finalize ? inner.finalize(v[k] as T) : v[k]);
      return o;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// JSON merge patch (RFC 7396) as a monoid.
//
// Plain merge patches are not closed under composition: applying `5` and then `{"a":1}` yields
// `{"a":1}` for every target, which no merge patch can express (a patch object merges into the
// target). The carrier is therefore a patch tree with explicit replace and delete nodes. Every
// RFC 7396 patch lifts into it, and composition of trees is exact.
// ---------------------------------------------------------------------------------------------

/** Replace the value at this position. */
export interface PatchReplace {
  readonly $r: unknown;
}
/** Delete the key at this position. */
export interface PatchDelete {
  readonly $d: 1;
}
/** Merge children into the object at this position (a non-object target becomes `{}`). */
export interface PatchMerge {
  readonly $m: Readonly<Record<string, PatchNode>>;
}
/** Leave the value unchanged: the identity of composition. (An empty merge is not one: RFC 7396 turns a non-object target into `{}`.) */
export interface PatchKeep {
  readonly $k: 1;
}
export type PatchNode = PatchReplace | PatchDelete | PatchMerge | PatchKeep;

const isKeep = (n: PatchNode): n is PatchKeep => Object.hasOwn(n, "$k");
const isReplace = (n: PatchNode): n is PatchReplace => Object.hasOwn(n, "$r");
const isDelete = (n: PatchNode): n is PatchDelete => Object.hasOwn(n, "$d");

/** Lift an RFC 7396 merge patch into a patch tree. */
export function liftPatch(patch: unknown): PatchNode {
  if (!isPlainObject(patch)) return { $r: patch };
  const m: Record<string, PatchNode> = {};
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    setOwn(m, k, v === null ? { $d: 1 } : liftPatch(v));
  }
  return { $m: m };
}

/** Apply a patch tree to a target. Pure: the target is never mutated. */
export function applyPatch(target: unknown, node: PatchNode): unknown {
  if (isKeep(node)) return target;
  if (isReplace(node)) return node.$r;
  if (isDelete(node)) return undefined;
  const out: Record<string, unknown> = {};
  if (isPlainObject(target)) for (const k of Object.keys(target)) setOwn(out, k, target[k]);
  for (const k of Object.keys(node.$m)) {
    const child = node.$m[k] as PatchNode;
    if (isKeep(child)) continue;
    if (isDelete(child)) delete out[k];
    else setOwn(out, k, applyPatch(getOwn(out, k), child));
  }
  return out;
}

/** Compose two patch trees: applying the result equals applying `a`, then `b`. */
export function composePatch(a: PatchNode, b: PatchNode): PatchNode {
  if (isKeep(b)) return a;
  if (isKeep(a)) return b;
  if (isReplace(b) || isDelete(b)) return b;
  if (isReplace(a)) return { $r: applyPatch(a.$r, b) };
  if (isDelete(a)) return { $r: applyPatch(undefined, b) };
  const m: Record<string, PatchNode> = {};
  for (const k of Object.keys(a.$m)) setOwn(m, k, a.$m[k]);
  for (const k of Object.keys(b.$m)) {
    const bk = b.$m[k] as PatchNode;
    const ak = getOwn(a.$m, k) as PatchNode | undefined;
    setOwn(m, k, ak === undefined ? bk : composePatch(ak, bk));
  }
  return { $m: m };
}

const samplePatch = (r: Rng, depth = 0): PatchNode => {
  const k = int(r, 0, depth > 1 ? 1 : 4);
  if (k === 4) return { $k: 1 };
  if (k === 0) return { $r: sampleJson(r, 2) };
  if (k === 1) return depth === 0 ? { $r: smallInt(r) } : { $d: 1 };
  const m: Record<string, PatchNode> = {};
  for (let i = int(r, 0, 3); i > 0; i--) m[pick(r, ["a", "b", "c"])] = samplePatch(r, depth + 1);
  return { $m: m };
};

/** JSON merge patch (RFC 7396) composition. Associative and idempotent, not commutative. */
export const patch: Operator<PatchNode, unknown> = {
  name: "patch",
  identity: { $k: 1 },
  props: { assoc: true, comm: false, idem: true },
  combine: composePatch,
  lift: liftPatch,
  act: applyPatch,
  sample: (r) => samplePatch(r),
  sampleState: (r) => sampleJson(r),
};
