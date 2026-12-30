import type { AnyOperator, SetItem } from "./algebra.js";
import { canonicalSet } from "./algebra.js";
import { getOwn, isPlainObject, type Json } from "./json.js";

/** JSON has no infinities: numbers that are not finite travel as `{ "$num": "Infinity" }`. */
export function encodeCarrier(op: AnyOperator, value: unknown): Json {
  if (op.encode) return op.encode(value);
  if (typeof value === "number" && !Number.isFinite(value)) return { $num: String(value) };
  return value as Json;
}

/**
 * Decode one carrier value, strictly: it may come from an untrusted peer or client. Built-in operators have
 * their carrier checked (numbers for count/sum/min/max, canonical lists for setUnion, ...);
 * operators with their own decoder validate in it. Throws TypeError on malformed input.
 */
export function decodeCarrier(op: AnyOperator, json: Json): unknown {
  if (op.decode) return op.decode(json);
  let v: unknown = json;
  if (json !== null && typeof json === "object" && !Array.isArray(json) && Object.hasOwn(json, "$num")) {
    const n = getOwn(json, "$num");
    if (n !== "Infinity" && n !== "-Infinity") throw new TypeError(`${op.name}: bad $num`);
    v = Number(n);
  }
  const isNum = (x: unknown): x is number => typeof x === "number" && !Number.isNaN(x);
  switch (op.name) {
    case "count":
      if (!isNum(v) || !Number.isSafeInteger(v) || v < 0)
        throw new TypeError("count: expected a non-negative integer");
      return v;
    case "sum":
      if (!isNum(v) || !Number.isFinite(v)) throw new TypeError("sum: expected a finite number");
      return v;
    case "min":
    case "max":
      if (!isNum(v)) throw new TypeError(`${op.name}: expected a number`);
      return v;
    case "setUnion":
      if (
        !Array.isArray(v) ||
        !v.every((x) => typeof x === "string" || (typeof x === "number" && Number.isFinite(x)))
      ) {
        throw new TypeError("setUnion: expected a list of strings and numbers");
      }
      return canonicalSet(v as SetItem[]);
    case "listConcat":
      if (!Array.isArray(v)) throw new TypeError("listConcat: expected a list");
      return v;
    case "last":
    case "first":
      if (!Array.isArray(v) || v.length > 1) throw new TypeError(`${op.name}: expected [] or [value]`);
      return v;
    case "patch":
      checkPatch(v, 0, { nodes: 0 });
      return v;
    default:
      if (op.name.startsWith("mapMerge(") && !isPlainObject(v))
        throw new TypeError(`${op.name}: expected an object`);
      return v;
  }
}

const PATCH_LIMITS = { depth: 64, nodes: 100_000 };

/** A patch tree is exactly one of {$r}, {$d: 1}, {$k: 1} or {$m: {key: node}}, bounded in depth and size. */
function checkPatch(v: unknown, depth: number, count: { nodes: number }): void {
  count.nodes += 1;
  if (depth > PATCH_LIMITS.depth || count.nodes > PATCH_LIMITS.nodes)
    throw new TypeError("patch: too deep or too large");
  if (!isPlainObject(v)) throw new TypeError("patch: node must be an object");
  const keys = Object.keys(v);
  if (keys.length !== 1) throw new TypeError("patch: node must have exactly one tag");
  const [tag] = keys;
  if (tag === "$r") return;
  if (tag === "$d" || tag === "$k") {
    if (getOwn(v, tag) !== 1) throw new TypeError(`patch: ${tag} must be 1`);
    return;
  }
  if (tag !== "$m") throw new TypeError("patch: unknown tag");
  const m = getOwn(v, "$m");
  if (!isPlainObject(m)) throw new TypeError("patch: $m must be an object");
  for (const k of Object.keys(m)) checkPatch(getOwn(m, k), depth + 1, count);
}
