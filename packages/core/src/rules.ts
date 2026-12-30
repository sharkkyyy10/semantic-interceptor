import type { AnyOperator } from "./algebra.js";

/** Names of the built-in operators, usable as strings in a rules file. */
export type BuiltinName =
  | "sum"
  | "count"
  | "min"
  | "max"
  | "last"
  | "first"
  | "setUnion"
  | "mean"
  | "hll"
  | "tdigest"
  | "listConcat"
  | "patch";

/** An operator reference: a built-in name or an operator object. */
export type OpRef = BuiltinName | AnyOperator;

/** Merge identical in-flight requests and/or batch compatible ones. */
export interface FetchRule {
  /** `"METHOD /path"`; path segments may be `:name` (one segment) or `*` (the rest). */
  readonly match: string;
  /** Requests with equal keys may share a batch window. Default: method + URL without the batch param. */
  readonly key?: (url: URL) => string;
  /** Share identical in-flight requests (same method, URL and `vary` headers). Default true. */
  readonly dedupe?: boolean;
  /**
   * Request headers that make two requests different. Default: every request header, so requests
   * from different users (authorization, cookie, API keys ...) never share a response. Give an
   * explicit list only when other headers are known not to change the answer.
   */
  readonly vary?: readonly string[];
  readonly batch?: BatchSpec;
  /**
   * Allow a non-idempotent method (POST, PATCH, DELETE ...) to be merged. Only accepted when the
   * batch operator is declared idempotent; otherwise compilation fails.
   */
  readonly allowUnsafe?: boolean;
  /** Abort the network request after this many milliseconds; every caller gets a TimeoutError. */
  readonly timeoutMs?: number;
  /** Free-form provenance (learned rules record sample counts and dates here). */
  readonly provenance?: string;
}

export interface BatchSpec {
  /** The query parameter that holds the list (comma list or repeated keys). */
  readonly param: string;
  /** The operator that merges the lists. Must be associative, commutative and idempotent. */
  readonly op: OpRef;
  /** How long to wait for more requests before sending the merged one. */
  /**
   * How long to wait for more requests before sending the merged one, or "auto": a controller learns
   * from the traffic whether waiting pays (requests queue behind a connection pool) or not
   * (multiplexed HTTP/2) and picks the window that minimises predicted latency.
   */
  readonly windowMs: number | "auto";
  /** Largest window "auto" may choose. Default 32 ms. */
  readonly autoMaxMs?: number;
  /** Maximum merged list length; extra requests start a new batch. Default 100. */
  readonly maxSize?: number;
  /** How the merged list is written back. Default "comma". */
  readonly encode?: "comma" | "repeat";
  /** Largest merged response accepted, in bytes; larger ones fail every caller. Default 10 MB. */
  readonly maxResponseBytes?: number;
  /** Extract one caller's part of the merged JSON response. */
  readonly split: (response: unknown, ids: readonly string[]) => unknown;
}

/** Fold events of one type into a summary per field. */
export interface TelemetryRule {
  readonly event: string;
  /** Field name -> operator. A `count` field counts events whatever the field's value. */
  readonly fold: Readonly<Record<string, OpRef>>;
  /** Flush interval. Default 5,000 ms. */
  readonly flushMs?: number;
  /** Optional grouping key within the event type (for example a page path). */
  readonly by?: (event: Readonly<Record<string, unknown>>) => string;
}

/** Fold state updates at a path through an operator before subscribers are notified. */
export interface StateRule {
  /** Dotted path into the state, e.g. "cursor" or "doc.title". */
  readonly path: string;
  readonly op: OpRef;
}

export interface RulesConfig {
  readonly fetch?: readonly FetchRule[];
  readonly telemetry?: readonly TelemetryRule[];
  readonly state?: readonly StateRule[];
}

/** Identity function that gives a rules file its types. */
export function defineRules<const R extends RulesConfig>(rules: R): R {
  return rules;
}
