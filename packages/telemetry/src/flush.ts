import { type AnyOperator, type CompiledRules, getOwn, type Json, setOwn } from "@semantic-interceptor/core";

/** One folded group in a payload: an event type (and optional key) with a value per field. */
export interface PayloadBatch {
  readonly event: string;
  readonly key?: string;
  /** Events folded into this batch. */
  readonly n: number;
  readonly fields: Readonly<Record<string, Json>>;
}

/** What one flush sends. Folded batches plus any events no rule covers, sent unchanged. */
export interface Payload {
  readonly v: 1;
  readonly t0: number;
  readonly t1: number;
  readonly batches: readonly PayloadBatch[];
  readonly raw: readonly Json[];
}

/** JSON has no infinities: numbers that are not finite travel as `{ "$num": "Infinity" }`. */
export function encodeField(op: AnyOperator, value: unknown): Json {
  if (op.encode) return op.encode(value);
  if (typeof value === "number" && !Number.isFinite(value)) return { $num: String(value) };
  return value as Json;
}

export function decodeField(op: AnyOperator, json: Json): unknown {
  if (op.decode) return op.decode(json);
  if (
    json !== null &&
    typeof json === "object" &&
    !Array.isArray(json) &&
    typeof getOwn(json, "$num") === "string"
  ) {
    return Number(getOwn(json, "$num"));
  }
  return json;
}

/** A decoded batch: carrier values, ready to merge or finalize. */
export interface Summary {
  readonly event: string;
  readonly key?: string;
  n: number;
  readonly values: Map<string, unknown>;
}

/** Group id: an undefined key and an empty-string key are different groups. */
export const groupKey = (event: string, key?: string): string =>
  JSON.stringify(key === undefined ? [event] : [event, key]);

/**
 * Merge payloads (from any number of flushes or clients) into one summary per event and key.
 * Because every field operator is a lawful monoid, the order of payloads does not matter for
 * commutative operators, and splitting a stream across flushes never changes the result.
 */
export function mergePayloads(rules: CompiledRules, payloads: readonly Payload[]): Map<string, Summary> {
  const out = new Map<string, Summary>();
  for (const p of payloads) {
    for (const b of p.batches) {
      const rule = rules.telemetry.find((r) => r.rule.event === b.event);
      if (!rule) continue;
      const id = groupKey(b.event, b.key);
      let s = out.get(id);
      if (!s) {
        s = { event: b.event, ...(b.key !== undefined ? { key: b.key } : {}), n: 0, values: new Map() };
        out.set(id, s);
      }
      s.n += b.n;
      for (const [field, op] of rule.fields) {
        const enc = getOwn(b.fields, field) as Json | undefined;
        if (enc === undefined) continue;
        const v = decodeField(op, enc);
        s.values.set(field, s.values.has(field) ? op.combine(s.values.get(field), v) : v);
      }
    }
  }
  return out;
}

/** Readable values of a summary (means as numbers, sketches as estimates). */
export function finalizeSummary(rules: CompiledRules, s: Summary): Record<string, unknown> {
  const rule = rules.telemetry.find((r) => r.rule.event === s.event);
  const o: Record<string, unknown> = {};
  for (const [field, op] of rule?.fields ?? []) {
    if (!s.values.has(field)) continue;
    const v = s.values.get(field);
    setOwn(o, field, op.finalize ? op.finalize(v) : v);
  }
  return o;
}
