import { nextGroupId, type ProvenanceRecord, tagResponse } from "./provenance.js";

/** What the interceptor needs from its environment. Injected so tests and benchmarks are deterministic. */
export interface Env {
  readonly base: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly setTimeout: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly now: () => number;
  readonly onProvenance?: (rec: ProvenanceRecord) => void;
  readonly stats: InterceptorStats;
}

export interface InterceptorStats {
  /** Calls made to the intercepted fetch. */
  calls: number;
  /** Requests sent to the base fetch. */
  network: number;
  /** Calls answered by joining an identical in-flight request. */
  deduped: number;
  /** Calls answered from a merged batch request. */
  batched: number;
}

/**
 * Call an observer without letting it break the interceptor: a hook that throws must never leave
 * callers pending or change what they receive. The error is reported instead of thrown.
 */
export function safeCall<A extends unknown[]>(fn: ((...args: A) => void) | undefined, ...args: A): void {
  if (!fn) return;
  try {
    fn(...args);
  } catch (err) {
    reportHookError(err);
  }
}

/** Surface a hook's error without throwing: reportError in browsers, console.error elsewhere. */
export function reportHookError(err: unknown): void {
  const report = (globalThis as { reportError?: (e: unknown) => void }).reportError;
  if (report) report(err);
  else console.error(err);
}

/** Call a function that should return a promise; a synchronous throw becomes a rejection. */
export function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return fn();
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * A signal that aborts when `parent` aborts or after `ms` milliseconds (with a TimeoutError).
 * Call `done()` once the request settles to clear the timer.
 */
export function withTimeout(env: Env, ms: number | undefined, parent?: AbortSignal | null) {
  const controller = new AbortController();
  let timer: unknown;
  const clear = (): void => {
    if (timer !== undefined) env.clearTimeout(timer);
    timer = undefined;
  };
  const onParent = (): void => {
    clear();
    controller.abort(parent?.reason);
  };
  if (parent?.aborted) onParent();
  else {
    parent?.addEventListener("abort", onParent, { once: true });
    if (ms !== undefined) timer = env.setTimeout(() => controller.abort(timeoutError(ms)), ms);
  }
  const done = (): void => {
    clear();
    parent?.removeEventListener("abort", onParent);
  };
  return {
    signal: controller.signal,
    done,
    /**
     * Settle with `p`, or reject as soon as the signal aborts: a wrapped fetch that ignores its
     * AbortSignal still cannot keep the caller waiting past the timeout.
     */
    race<T>(p: Promise<T>): Promise<T> {
      const out = new Promise<T>((resolve, reject) => {
        const onAbort = (): void => reject(controller.signal.reason);
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener("abort", onAbort, { once: true });
        p.then(
          (v) => {
            controller.signal.removeEventListener("abort", onAbort);
            resolve(v);
          },
          (e: unknown) => {
            controller.signal.removeEventListener("abort", onAbort);
            reject(e);
          },
        );
      });
      out.then(done, done);
      return out;
    },
  };
}

export function timeoutError(ms: number): DOMException {
  return new DOMException(`request timed out after ${ms} ms`, "TimeoutError");
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

interface Waiter {
  readonly resolve: (res: Response) => void;
  readonly reject: (err: unknown) => void;
  readonly url: string;
  readonly method: string;
  detach?: () => void;
}

interface Group {
  readonly controller: AbortController;
  readonly waiters: Set<Waiter>;
  timer?: unknown;
}

/**
 * Shares identical in-flight requests. Each caller gets its own Response (clones of the one
 * network response), and aborting one caller never aborts the others: the network request is
 * aborted only when every caller has gone.
 */
export class DedupeTable {
  private readonly groups = new Map<string, Group>();

  constructor(
    private readonly env: Env,
    private readonly ruleName: string,
    private readonly timeoutMs?: number,
  ) {}

  get inflight(): number {
    return this.groups.size;
  }

  fetch(
    key: string,
    req: { method: string; url: string; init: RequestInit },
    signal?: AbortSignal | null,
  ): Promise<Response> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    const existing = this.groups.get(key);
    const group: Group = existing ?? { controller: new AbortController(), waiters: new Set<Waiter>() };
    const promise = new Promise<Response>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, url: req.url, method: req.method };
      group.waiters.add(waiter);
      if (signal) {
        const onAbort = (): void => {
          if (!group.waiters.delete(waiter)) return;
          reject(abortReason(signal));
          if (group.waiters.size === 0) {
            if (this.groups.get(key) === group) this.groups.delete(key);
            if (group.timer !== undefined) this.env.clearTimeout(group.timer);
            group.controller.abort(abortReason(signal));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.detach = () => signal.removeEventListener("abort", onAbort);
      }
    });
    if (existing) {
      this.env.stats.deduped += 1;
      return promise;
    }
    this.groups.set(key, group);
    this.env.stats.network += 1;
    if (this.timeoutMs !== undefined) {
      const ms = this.timeoutMs;
      // On timeout, abort the request and fail every caller now: a wrapped fetch that ignores its
      // signal must not keep them (or later callers joining this group) waiting.
      group.timer = this.env.setTimeout(() => {
        group.timer = undefined;
        group.controller.abort(timeoutError(ms));
        this.fail(key, group, timeoutError(ms));
      }, ms);
    }
    // A base fetch that throws synchronously must not wedge this key: it rejects like any failure.
    const sent = attempt(() =>
      this.env.base(req.url, { ...req.init, method: req.method, signal: group.controller.signal }),
    );
    sent.then(
      (res) => this.settle(key, group, req, res),
      (err) => this.fail(key, group, err),
    );
    return promise;
  }

  private release(key: string, group: Group): Waiter[] {
    if (this.groups.get(key) === group) this.groups.delete(key);
    if (group.timer !== undefined) this.env.clearTimeout(group.timer);
    const live = [...group.waiters];
    group.waiters.clear();
    for (const w of live) w.detach?.();
    return live;
  }

  private settle(key: string, group: Group, req: { method: string; url: string }, res: Response): void {
    const live = this.release(key, group);
    if (live.length === 0) return;
    // Hand out every clone before anyone can read: the last caller gets the original.
    let responses: Response[];
    try {
      responses = live.map((_, i) => (i === live.length - 1 ? res : res.clone()));
    } catch (err) {
      // An uncloneable response (body already used or locked) fails every caller instead of hanging them.
      for (const w of live) w.reject(err);
      return;
    }
    let rec: ProvenanceRecord | undefined;
    if (live.length > 1) {
      rec = {
        groupId: nextGroupId(),
        kind: "dedupe",
        rule: this.ruleName,
        members: live.map((w) => ({ method: w.method, url: w.url })),
        sent: { method: req.method, url: req.url },
        at: this.env.now(),
      };
      safeCall(this.env.onProvenance, rec);
    }
    live.forEach((w, i) => {
      const r = responses[i] as Response;
      w.resolve(rec ? tagResponse(r, rec) : r);
    });
  }

  private fail(key: string, group: Group, err: unknown): void {
    for (const w of this.release(key, group)) w.reject(err);
  }
}
