import {
  type AnyOperator,
  type CompiledRules,
  type CompiledTelemetryRule,
  type CompileMode,
  compile,
  foldInputs,
  type Json,
  type RulesConfig,
  setOwn,
} from "@semantic-interceptor/core";
import { encodeField, groupKey, type Payload, type PayloadBatch } from "./flush.js";
import type { Transport } from "./transport.js";

/** A telemetry event: a type plus fields. */
export interface TelemetryEvent {
  readonly type: string;
  readonly [field: string]: unknown;
}

interface DocLike {
  readonly visibilityState?: string;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}

export interface BatcherOptions {
  readonly transport: Transport;
  readonly mode?: CompileMode;
  /** Flush when this many events are buffered. Default 500. */
  readonly maxEvents?: number;
  /** Fold buffered raw values every this many inputs per field (bounds memory). Default 256. */
  readonly chunk?: number;
  readonly now?: () => number;
  readonly setInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearInterval?: (h: unknown) => void;
  /** Document to watch for `visibilitychange`/`pagehide`; default globalThis.document when present. */
  readonly document?: DocLike | null;
  /** Called when the transport fails. Telemetry never throws into the code that calls track(). */
  readonly onError?: (error: unknown, payload: Payload) => void;
}

const NUMERIC = new Set(["sum", "min", "max", "mean", "tdigest"]);

/** Whether a raw value can be folded by an operator and still travel as JSON. */
function acceptable(op: string, v: unknown): boolean {
  if (NUMERIC.has(op)) return typeof v === "number" && Number.isFinite(v);
  if (op === "hll") return typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
  return toJson(v) !== undefined;
}

/** A JSON copy of a value, or undefined when it has none (BigInt, cycles, a throwing toJSON). */
function toJson(v: unknown): Json | undefined {
  try {
    const text = JSON.stringify(v);
    return text === undefined ? undefined : (JSON.parse(text) as Json);
  } catch {
    return undefined;
  }
}

export type FlushReason = "interval" | "size" | "hidden" | "manual";

interface FieldAcc {
  readonly op: AnyOperator;
  acc: unknown;
  buffer: unknown[];
  /** Inputs folded so far; fields that saw none are left out of the payload. */
  inputs: number;
}

interface Group {
  readonly rule: CompiledTelemetryRule;
  readonly key: string | undefined;
  n: number;
  readonly fields: Map<string, FieldAcc>;
}

export interface BatcherStats {
  events: number;
  flushes: number;
  bytes: number;
  byReason: Record<FlushReason, number>;
  /** Payloads the transport failed to send (thrown or rejected). */
  failed: number;
  /** Events or field values dropped because they could not be sent as JSON. */
  dropped: number;
}

export interface TelemetryBatcher {
  track(event: TelemetryEvent): void;
  flush(reason?: FlushReason): Payload | null;
  readonly pending: number;
  readonly stats: Readonly<BatcherStats>;
  readonly rules: CompiledRules;
  dispose(): void;
}

/**
 * Fold telemetry events per event type (and optional key) through the declared operators, and
 * send compact summaries on an interval, when the buffer is full, or when the page is hidden.
 */
export function createBatcher(rules: RulesConfig | CompiledRules, options: BatcherOptions): TelemetryBatcher {
  const compiled =
    "mode" in rules &&
    Array.isArray((rules as CompiledRules).telemetry) &&
    (rules as CompiledRules).telemetry.every((t) => "fields" in t)
      ? (rules as CompiledRules)
      : compile(rules as RulesConfig, options.mode ? { mode: options.mode } : {});
  const maxEvents = options.maxEvents ?? 500;
  const chunk = options.chunk ?? 256;
  const now = options.now ?? (() => Date.now());
  const byEvent = new Map(compiled.telemetry.map((r) => [r.rule.event, r]));
  const groups = new Map<string, Group>();
  let raw: Json[] = [];
  let pending = 0;
  let t0 = now();
  const stats: BatcherStats = {
    events: 0,
    flushes: 0,
    bytes: 0,
    byReason: { interval: 0, size: 0, hidden: 0, manual: 0 },
    failed: 0,
    dropped: 0,
  };

  const drain = (f: FieldAcc): void => {
    if (f.buffer.length === 0) return;
    f.acc = foldInputs(f.op, f.acc, f.buffer);
    f.buffer = [];
  };

  const track = (event: TelemetryEvent): void => {
    stats.events += 1;
    pending += 1;
    const rule = byEvent.get(event.type);
    if (!rule) {
      const copy = toJson(event);
      if (copy === undefined) {
        stats.dropped += 1;
        pending -= 1;
        return;
      }
      raw.push(copy);
    } else {
      let key: string | undefined;
      try {
        const k = rule.rule.by ? rule.rule.by(event) : undefined;
        key = k === undefined ? undefined : String(k);
      } catch {
        // A throwing key function drops the event; it must not throw into the caller.
        stats.dropped += 1;
        pending -= 1;
        return;
      }
      const id = groupKey(event.type, key);
      let g = groups.get(id);
      if (!g) {
        g = {
          rule,
          key,
          n: 0,
          fields: new Map(
            rule.fields.map(([name, op]) => [name, { op, acc: op.identity, buffer: [], inputs: 0 }]),
          ),
        };
        groups.set(id, g);
      }
      g.n += 1;
      for (const [name, f] of g.fields) {
        const isCount = f.op.name === "count";
        const v = event[name];
        if (!isCount && (v === undefined || v === null)) continue;
        // Values that could not travel as JSON (NaN, BigInt, cycles ...) are dropped, never thrown.
        if (!isCount && !acceptable(f.op.name, v)) {
          stats.dropped += 1;
          continue;
        }
        f.buffer.push(v);
        f.inputs += 1;
        if (f.buffer.length >= chunk) drain(f);
      }
    }
    if (pending >= maxEvents) flush("size");
  };

  const flush = (reason: FlushReason = "manual"): Payload | null => {
    if (pending === 0) return null;
    const batches: PayloadBatch[] = [];
    for (const g of groups.values()) {
      const fields: Record<string, Json> = {};
      for (const [name, f] of g.fields) {
        drain(f);
        if (f.inputs > 0) setOwn(fields, name, encodeField(f.op, f.acc));
      }
      batches.push({
        event: g.rule.rule.event,
        ...(g.key !== undefined ? { key: g.key } : {}),
        n: g.n,
        fields,
      });
    }
    const t1 = now();
    const payload: Payload = { v: 1, t0, t1, batches, raw };
    groups.clear();
    raw = [];
    pending = 0;
    t0 = t1;
    let body: string;
    try {
      body = JSON.stringify(payload);
    } catch (error) {
      // Unreachable for validated inputs, but a flush must never throw into track() or a timer.
      stats.failed += 1;
      try {
        options.onError?.(error, payload);
      } catch {
        // ignored, as below
      }
      return payload;
    }
    stats.flushes += 1;
    stats.byReason[reason] += 1;
    stats.bytes += new TextEncoder().encode(body).length;
    const fail = (error: unknown): void => {
      stats.failed += 1;
      try {
        options.onError?.(error, payload);
      } catch {
        // An error handler that throws is ignored: telemetry must not break the app.
      }
    };
    try {
      const sent = options.transport.send(body);
      if (sent && typeof (sent as Promise<void>).then === "function")
        (sent as Promise<void>).then(undefined, fail);
    } catch (error) {
      fail(error);
    }
    return payload;
  };

  const intervalMs = Math.min(...compiled.telemetry.map((r) => r.flushMs), Number.POSITIVE_INFINITY);
  const setI = options.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clearI =
    options.clearInterval ?? ((h: unknown) => globalThis.clearInterval(h as ReturnType<typeof setInterval>));
  const timer = Number.isFinite(intervalMs) ? setI(() => flush("interval"), intervalMs) : undefined;

  const doc =
    options.document === undefined
      ? ((globalThis as { document?: DocLike }).document ?? null)
      : options.document;
  const onVisibility = (): void => {
    if (doc?.visibilityState === "hidden") flush("hidden");
  };
  // The page is going away: flush whatever the visibility state says.
  const onPageHide = (): void => {
    flush("hidden");
  };
  doc?.addEventListener("visibilitychange", onVisibility);
  doc?.addEventListener("pagehide", onPageHide);

  return {
    track,
    flush,
    get pending() {
      return pending;
    },
    stats,
    rules: compiled,
    dispose() {
      if (timer !== undefined) clearI(timer);
      doc?.removeEventListener("visibilitychange", onVisibility);
      doc?.removeEventListener("pagehide", onPageHide);
    },
  };
}
