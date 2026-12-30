import {
  type AnyOperator,
  actOn,
  type CompiledRules,
  type CompileMode,
  compile,
  getOwn,
  isPlainObject,
  last,
  type RulesConfig,
  setOwn,
} from "@semantic-interceptor/core";
import { microtask, type Scheduler } from "./frame.js";

export interface StoreOptions {
  /** When queued updates are folded and applied. Default: microtask. */
  readonly schedule?: Scheduler;
  readonly mode?: CompileMode;
}

export interface StoreStats {
  /** update() calls. */
  updates: number;
  /** Flushes that changed the state. */
  flushes: number;
  /** Subscriber notifications (one per subscriber per flush). */
  notifications: number;
}

export interface Store<S> {
  getState(): S;
  /** Queue an update at a dotted path. Its meaning comes from the path's operator (default: last). */
  update(path: string, input: unknown): void;
  /** Replace the value at a path, ignoring its operator (used to install merged replica state). */
  set(path: string, value: unknown): void;
  subscribe(listener: () => void): () => void;
  /** Apply queued updates now. */
  flush(): void;
  readonly stats: Readonly<StoreStats>;
  readonly rules: CompiledRules;
}

interface Pending {
  readonly path: readonly string[];
  readonly op: AnyOperator;
  acc: unknown;
}

function getIn(state: unknown, path: readonly string[]): unknown {
  let cur = state;
  for (const k of path) {
    if (!isPlainObject(cur)) return undefined;
    cur = getOwn(cur, k);
  }
  return cur;
}

function setIn(state: unknown, path: readonly string[], value: unknown, i = 0): unknown {
  if (i === path.length) return value;
  const base = isPlainObject(state) ? state : {};
  const k = path[i] as string;
  const prev = getOwn(base, k);
  const next = setIn(prev, path, value, i + 1);
  if (Object.is(next, prev) && isPlainObject(state)) return state;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(base)) setOwn(out, key, base[key]);
  setOwn(out, k, next);
  return out;
}

const overlaps = (a: readonly string[], b: readonly string[]): boolean => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return a.length !== b.length;
};

/**
 * A store whose updates are queued, folded per path through the path's operator, and applied
 * once per flush, so subscribers are notified once however many updates were made. The fold
 * is exact: the state after a flush equals applying every update one by one (checked by tests).
 */
export function createStore<S>(
  initial: S,
  rules: RulesConfig | CompiledRules = {},
  options: StoreOptions = {},
): Store<S> {
  const compiled =
    "mode" in rules &&
    Array.isArray((rules as CompiledRules).state) &&
    (rules as CompiledRules).state.every((r) => "op" in r && Array.isArray(r.path))
      ? (rules as CompiledRules)
      : compile(rules as RulesConfig, options.mode ? { mode: options.mode } : {});
  const schedule = options.schedule ?? microtask;
  const byPath = new Map(compiled.state.map((r) => [r.path.join("."), r]));
  let state: S = initial;
  /** The state subscribers last saw; a flush notifies when the state differs from it. */
  let notified: S = initial;
  const queue = new Map<string, Pending>();
  const listeners = new Set<() => void>();
  let scheduled = false;
  const stats: StoreStats = { updates: 0, flushes: 0, notifications: 0 };

  const apply = (): void => {
    let next: unknown = state;
    for (const p of queue.values()) {
      const cur = getIn(next, p.path);
      const start = cur === undefined && !p.op.act ? p.op.identity : cur;
      next = setIn(next, p.path, actOn(p.op, start, p.acc));
    }
    queue.clear();
    state = next as S;
  };

  const flush = (): void => {
    scheduled = false;
    apply();
    // Compare with what subscribers last saw: an overlapping update may already have applied part of the frame.
    if (Object.is(state, notified)) return;
    notified = state;
    stats.flushes += 1;
    // Every subscriber hears about the flush even if one throws; the first error is rethrown after.
    let failure: { error: unknown } | undefined;
    for (const l of [...listeners]) {
      stats.notifications += 1;
      try {
        l();
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  };

  const enqueue = (pathStr: string, input: unknown, forced?: AnyOperator): void => {
    stats.updates += 1;
    const path = pathStr.split(".").filter(Boolean);
    const key = path.join(".");
    // Updates to nested paths do not commute with each other: apply what is queued first.
    for (const p of queue.values()) {
      if (overlaps(p.path, path)) {
        apply();
        break;
      }
    }
    const op = forced ?? byPath.get(key)?.op ?? (last as AnyOperator);
    const lifted = op.lift(input);
    let q = queue.get(key);
    // A raw set and an operator update on one path cannot share an accumulator: apply first.
    if (q && q.op !== op) {
      apply();
      q = undefined;
    }
    if (q) q.acc = op.combine(q.acc, lifted);
    else queue.set(key, { path, op, acc: lifted });
    if (!scheduled) {
      scheduled = true;
      schedule(flush);
    }
  };

  return {
    getState: () => state,
    update: (path, input) => enqueue(path, input),
    set: (path, value) => enqueue(path, value, last as AnyOperator),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    flush,
    stats,
    rules: compiled,
  };
}
