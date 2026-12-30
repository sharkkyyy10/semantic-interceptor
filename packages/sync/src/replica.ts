import { type AnyOperator, actOn, getOwn, isPlainObject, type Json } from "@semantic-interceptor/core";
import type { Store } from "@semantic-interceptor/state";
import {
  carriersOf,
  type Delta,
  decodeDelta,
  deriveStrategy,
  emptyState,
  foldedValue,
  fullState,
  localUpdate,
  mergeDelta,
  type PathState,
  type Strategy,
  stampsOf,
} from "./crdt.js";
import { Hlc, type Stamp } from "./hlc.js";
import type { Transport } from "./transport.js";

export interface ReplicaOptions {
  /** This replica's id: unique among peers (a random id per tab is typical). */
  readonly id: string;
  readonly transport: Transport;
  /** Paths to replicate; default every path with a state rule. */
  readonly paths?: readonly string[];
  readonly now?: () => number;
  /** Peer stamps further ahead than this are refused. Default 60 s. */
  readonly maxDriftMs?: number;
  /** Called for every message or delta refused as malformed or out of bounds. */
  readonly onInvalid?: (reason: string) => void;
}

interface PathRuntime {
  readonly path: string;
  readonly op: AnyOperator;
  readonly strategy: Strategy;
  readonly state: PathState;
  readonly initial: unknown;
}

export interface Replica {
  readonly id: string;
  /** Update a path locally and broadcast the change. Unreplicated paths update locally only. */
  update(path: string, input: unknown): void;
  /** Broadcast this replica's full state (anti-entropy: repairs anything lost in transit). */
  sync(): void;
  /** The strategy each replicated path uses. */
  strategies(): Record<string, Strategy>;
  readonly stats: { sent: number; received: number; invalid: number };
  close(): void;
}

function getIn(state: unknown, path: string): unknown {
  let cur = state;
  for (const k of path.split(".")) {
    if (!isPlainObject(cur)) return undefined;
    cur = getOwn(cur, k);
  }
  return cur;
}

/**
 * Replicate a store across tabs. Each path gets a CRDT derived from its operator's algebra (see
 * deriveStrategy), so every replica that has received the same updates, in any order and with
 * duplicates, shows the same state. Replicas must start from the same initial state.
 */
export function createReplica<S>(store: Store<S>, options: ReplicaOptions): Replica {
  const now = options.now ?? (() => Date.now());
  const clock = new Hlc(options.id, now, options.maxDriftMs);
  const stats = { sent: 0, received: 0, invalid: 0 };
  const wanted = options.paths ? new Set(options.paths) : undefined;
  const initialState = store.getState();
  const paths = new Map<string, PathRuntime>();
  for (const r of store.rules.state) {
    const path = r.path.join(".");
    if (wanted && !wanted.has(path)) continue;
    const strategy = deriveStrategy(r.op);
    paths.set(path, {
      path,
      op: r.op,
      strategy,
      state: emptyState(strategy, r.op),
      initial: getIn(initialState, path),
    });
  }

  const invalid = (reason: string): void => {
    stats.invalid += 1;
    try {
      options.onInvalid?.(reason);
    } catch {
      // A throwing handler must not stop replication.
    }
  };
  const show = (rt: PathRuntime): void => {
    const folded = foldedValue(rt.state, rt.op);
    const start = rt.initial === undefined && !rt.op.act ? rt.op.identity : rt.initial;
    store.set(rt.path, actOn(rt.op, start, folded));
  };
  const post = (kind: "delta" | "full", deltas: Record<string, Json>): void => {
    stats.sent += 1;
    options.transport.post({ v: 1, from: options.id, kind, paths: deltas });
  };

  const receive = (message: unknown): void => {
    const m = message as { v?: unknown; from?: unknown; paths?: unknown } | null;
    if (
      m === null ||
      typeof m !== "object" ||
      m.v !== 1 ||
      typeof m.from !== "string" ||
      !isPlainObject(m.paths)
    ) {
      invalid("not a replica message");
      return;
    }
    if (m.from === options.id) return;
    stats.received += 1;
    for (const path of Object.keys(m.paths)) {
      const rt = paths.get(path);
      if (!rt) continue;
      let delta: Delta;
      try {
        delta = decodeDelta(rt.strategy, rt.op, getOwn(m.paths, path));
      } catch (err) {
        invalid(`${path}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      // Second line of defence for custom operators: a carrier the operator cannot combine is refused
      // before it is merged, so it can never poison the path's state.
      try {
        for (const v of carriersOf(delta)) rt.op.combine(rt.op.identity, v);
      } catch (err) {
        invalid(
          `${path}: carrier rejected by its operator: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      const stamps = stampsOf(delta);
      if (!stamps.every((s) => clock.acceptable(s))) {
        invalid(`${path}: stamp too far in the future`);
        continue;
      }
      let result: { changed: boolean; stamps: readonly Stamp[] };
      try {
        result = mergeDelta(rt.state, rt.op, delta, options.id);
      } catch (err) {
        invalid(`${path}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      // Duplicates and stale deltas change nothing: no clock movement, no re-fold, no notification.
      if (!result.changed) continue;
      for (const s of result.stamps) clock.observe(s);
      show(rt);
    }
  };
  // Install every replicated path now, in rule order, so all replicas share one shape from the start
  // (otherwise a path would appear when first touched, and states would differ in key order).
  for (const rt of paths.values()) show(rt);
  const unsubscribe = options.transport.subscribe(receive);

  return {
    id: options.id,
    update(path, input) {
      const rt = paths.get(path);
      if (!rt) {
        store.update(path, input);
        return;
      }
      const delta = localUpdate(rt.state, rt.op, input, options.id, clock.tick());
      show(rt);
      post("delta", { [path]: delta });
    },
    sync() {
      const all: Record<string, Json> = {};
      for (const rt of paths.values()) all[rt.path] = fullState(rt.state, rt.op);
      post("full", all);
    },
    strategies() {
      const out: Record<string, Strategy> = {};
      for (const rt of paths.values()) out[rt.path] = rt.strategy;
      return out;
    },
    stats,
    close: unsubscribe,
  };
}
