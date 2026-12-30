import {
  type AnyOperator,
  type CompiledRules,
  decodeCarrier,
  encodeCarrier,
  getOwn,
  type Json,
  setOwn,
} from "@semantic-interceptor/core";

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

/** Encode a field's carrier for transport (see encodeCarrier in core). */
export const encodeField = encodeCarrier;

/** Decode a field strictly (see decodeCarrier in core). Throws TypeError on malformed input. */
export const decodeField = decodeCarrier;

/** Why a batch was skipped by mergePayloads. */
export interface InvalidBatch {
  readonly payload: number;
  readonly batch?: number;
  readonly reason: string;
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
export function mergePayloads(
  rules: CompiledRules,
  payloads: readonly unknown[],
  options: {
    onInvalid?: (info: InvalidBatch) => void;
    /** Payloads with more batches than this are rejected whole (bounds work per payload). Default 1,000. */
    maxBatchesPerPayload?: number;
  } = {},
): Map<string, Summary> {
  const out = new Map<string, Summary>();
  const invalid = (info: InvalidBatch): void => {
    try {
      options.onInvalid?.(info);
    } catch {
      // A throwing handler must not stop ingestion.
    }
  };
  payloads.forEach((raw, pi) => {
    const p = raw as Partial<Payload> | null;
    if (p === null || typeof p !== "object" || p.v !== 1 || !Array.isArray(p.batches)) {
      invalid({ payload: pi, reason: "not a version 1 payload" });
      return;
    }
    if (p.batches.length > (options.maxBatchesPerPayload ?? 1000)) {
      invalid({ payload: pi, reason: `more than ${options.maxBatchesPerPayload ?? 1000} batches` });
      return;
    }
    p.batches.forEach((rawBatch, bi) => {
      const b = rawBatch as Partial<PayloadBatch> | null;
      if (
        b === null ||
        typeof b !== "object" ||
        typeof b.event !== "string" ||
        (b.key !== undefined && typeof b.key !== "string") ||
        typeof b.n !== "number" ||
        !Number.isSafeInteger(b.n) ||
        b.n < 0 ||
        b.fields === null ||
        typeof b.fields !== "object" ||
        Array.isArray(b.fields)
      ) {
        invalid({ payload: pi, batch: bi, reason: "malformed batch" });
        return;
      }
      const rule = rules.telemetry.find((r) => r.rule.event === b.event);
      if (!rule) return;
      // Decode every field before merging anything, so a bad field cannot half-merge a batch.
      const decoded: Array<[string, AnyOperator, unknown]> = [];
      for (const [field, op] of rule.fields) {
        const enc = getOwn(b.fields, field) as Json | undefined;
        if (enc === undefined) continue;
        try {
          decoded.push([field, op, decodeField(op, enc)]);
        } catch (err) {
          invalid({
            payload: pi,
            batch: bi,
            reason: `${field}: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
      }
      const id = groupKey(b.event, b.key);
      const prev = out.get(id);
      // Merge into a copy and commit only if every field merged: a failure cannot half-apply a batch.
      const values = new Map(prev?.values ?? []);
      const n = (prev?.n ?? 0) + b.n;
      try {
        for (const [field, op, v] of decoded)
          values.set(field, values.has(field) ? op.combine(values.get(field), v) : v);
        if (!Number.isSafeInteger(n)) throw new TypeError("event count overflow");
      } catch (err) {
        invalid({
          payload: pi,
          batch: bi,
          reason: `merge failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      out.set(id, { event: b.event, ...(b.key !== undefined ? { key: b.key } : {}), n, values });
    });
  });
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
