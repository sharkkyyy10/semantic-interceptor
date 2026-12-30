import type { CompiledBatch } from "@semantic-interceptor/core";
import type { WindowController } from "./adaptive.js";
import { abortReason, attempt, type Env, safeCall, timeoutError } from "./dedupe.js";
import { nextGroupId, type ProvenanceRecord, tagResponse } from "./provenance.js";
import { withParam } from "./split.js";

/** Raised to every caller of a batch whose merged response could not be split. */
export class BatchSplitError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BatchSplitError";
  }
}

interface Member {
  readonly ids: readonly string[];
  readonly url: URL;
  readonly init: RequestInit;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
  done: boolean;
  detach?: () => void;
}

interface Window {
  readonly template: URL;
  readonly method: string;
  readonly members: Member[];
  acc: readonly unknown[];
  timer: unknown;
  /** True once the window has been flushed (its request is out or nobody was left). */
  closed: boolean;
  /** Set once the request is out; aborted when every caller has aborted. */
  controller?: AbortController;
}

/** Observes a flushed batch; used by shadow verification and benchmarks. */
export type BatchObserver = (info: {
  readonly rule: string;
  readonly members: ReadonlyArray<{
    readonly url: string;
    readonly ids: readonly string[];
    readonly part: unknown;
  }>;
  readonly merged: unknown;
  readonly sent: string;
}) => void;

/** The body as bytes, or undefined once it exceeds `cap` (the rest is not read). */
async function readCapped(
  res: Response,
  cap: number,
  signal?: AbortSignal,
): Promise<ArrayBuffer | undefined> {
  const reader = res.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  // An abort (the rule's timeout) cancels the read, which ends the loop below.
  const onAbort = (): void => void reader.cancel().catch(() => undefined);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await readAll(reader, cap);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function readAll(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  cap: number,
): Promise<ArrayBuffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      void reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return all.buffer;
}

/** Statuses whose responses must not carry a body (Fetch standard). */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * Collects compatible requests for `windowMs`, merges their id lists through the rule's operator,
 * sends one request and splits the JSON response back to each caller.
 */
export class Batcher {
  private readonly windows = new Map<string, Window>();
  observer?: BatchObserver;

  constructor(
    private readonly env: Env,
    private readonly ruleName: string,
    private readonly spec: CompiledBatch,
    private readonly sendOne: (
      url: URL,
      init: RequestInit,
      method: string,
      signal?: AbortSignal | null,
    ) => Promise<Response>,
    /** Present when the rule's window is "auto". */
    readonly controller?: WindowController,
  ) {}

  private mergedOf(members: readonly Member[]): readonly unknown[] {
    let acc = this.spec.op.identity as readonly unknown[];
    for (const m of members) acc = this.spec.op.combine(acc, this.spec.op.lift(m.ids)) as readonly unknown[];
    return acc;
  }

  fetch(
    key: string,
    req: { method: string; url: URL; init: RequestInit },
    ids: readonly string[],
    signal?: AbortSignal | null,
  ): Promise<Response> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    this.controller?.observeArrival(this.env.now());
    const m: Member = {
      ids,
      url: req.url,
      init: req.init,
      resolve: () => undefined,
      reject: () => undefined,
      done: false,
    };
    const promise = new Promise<Response>((resolve, reject) => {
      m.resolve = resolve;
      m.reject = reject;
    });
    const lifted = this.spec.op.lift(ids) as readonly unknown[];
    let win = this.windows.get(key);
    if (win) {
      const merged = this.spec.op.combine(win.acc, lifted) as readonly unknown[];
      if (merged.length > this.spec.maxSize) {
        this.flush(key, win);
        win = undefined;
      } else {
        win.acc = merged;
      }
    }
    let fresh: Window | undefined;
    if (!win) {
      fresh = { template: req.url, method: req.method, members: [], acc: lifted, timer: 0, closed: false };
      this.windows.set(key, fresh);
      win = fresh;
    }
    const w = win;
    // Join before the timer exists, so even a synchronous timer sees this member.
    w.members.push(m);
    if (signal) {
      const onAbort = (): void => {
        if (m.done) return;
        m.done = true;
        m.reject(abortReason(signal));
        if (!w.closed) {
          // Still collecting: the aborted ids no longer count toward maxSize.
          w.acc = this.mergedOf(w.members.filter((x) => !x.done));
        } else if (w.controller && w.members.every((x) => x.done)) {
          w.controller.abort(new DOMException("every caller aborted", "AbortError"));
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      m.detach = () => signal.removeEventListener("abort", onAbort);
    }
    if (fresh) {
      const f = fresh;
      const ms = this.spec.windowMs === "auto" ? (this.controller?.choose() ?? 0) : this.spec.windowMs;
      f.timer = this.env.setTimeout(() => this.flush(key, f), ms);
    }
    return promise;
  }

  private flush(key: string, win: Window): void {
    if (win.closed) return;
    win.closed = true;
    if (this.windows.get(key) === win) this.windows.delete(key);
    this.env.clearTimeout(win.timer);
    const live = win.members.filter((m) => !m.done);
    if (live.length === 0) return;
    win.controller = new AbortController();
    if (live.length === 1) {
      const only = live[0] as Member;
      // Nothing to merge: send the caller's own request, with its own options, untouched.
      const controller = win.controller;
      attempt(() => this.sendOne(only.url, only.init, win.method, controller.signal)).then(
        (res) => this.finish(only, res),
        (err) => this.finish(only, undefined, err),
      );
      return;
    }
    const acc = this.mergedOf(live);
    const url = withParam(win.template, this.spec.param, acc.map(String), this.spec.encode);
    const rec: ProvenanceRecord = {
      groupId: nextGroupId(),
      kind: "batch",
      rule: this.ruleName,
      members: live.map((m) => ({ method: win.method, url: m.url.href, ids: m.ids })),
      sent: { method: win.method, url: url.href },
      at: this.env.now(),
    };
    this.env.stats.batched += live.length;
    const controller = win.controller;
    // The rule's timeout covers the whole merged request, reading the body included: a server that
    // sends headers and then stalls must not keep the callers waiting.
    const ms = this.spec.timeoutMs;
    const timer =
      ms === undefined
        ? undefined
        : this.env.setTimeout(() => {
            const err = timeoutError(ms);
            controller.abort(err);
            for (const m of live) this.finish(m, undefined, err);
          }, ms);
    const stop = (): void => {
      if (timer !== undefined) this.env.clearTimeout(timer);
    };
    attempt(() => this.sendOne(url, (live[0] as Member).init, win.method, controller.signal))
      .then(
        (res) => this.distribute(live, res, rec, controller.signal),
        (err) => {
          for (const m of live) this.finish(m, undefined, err);
        },
      )
      .catch((err: unknown) => {
        for (const m of live) this.finish(m, undefined, err);
      })
      .finally(stop);
  }

  private finish(m: Member, res?: Response, err?: unknown): void {
    if (m.done) return;
    m.done = true;
    m.detach?.();
    if (res) m.resolve(res);
    else m.reject(err);
  }

  private async distribute(
    live: Member[],
    res: Response,
    rec: ProvenanceRecord,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = await readCapped(res, this.spec.maxResponseBytes, signal);
    if (signal?.aborted) return;
    if (body === undefined) {
      const err = new BatchSplitError(
        `${this.ruleName}: merged response exceeds ${this.spec.maxResponseBytes} bytes`,
      );
      for (const m of live) this.finish(m, undefined, err);
      return;
    }
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    const init = { status: res.status, statusText: res.statusText, headers };
    if (!res.ok || NULL_BODY.has(res.status)) {
      const nullBody = NULL_BODY.has(res.status);
      for (const m of live)
        this.finish(m, tagResponse(new Response(nullBody ? null : body.slice(0), init), rec));
      safeCall(this.env.onProvenance, rec);
      return;
    }
    let merged: unknown;
    try {
      merged = JSON.parse(new TextDecoder().decode(body));
    } catch (cause) {
      const err = new BatchSplitError(`${this.ruleName}: merged response is not JSON`, { cause });
      for (const m of live) this.finish(m, undefined, err);
      return;
    }
    headers.set("content-type", "application/json");
    const parts: Array<{ url: string; ids: readonly string[]; part: unknown }> = [];
    for (const m of live) {
      let part: unknown;
      try {
        part = this.spec.split(merged, m.ids);
      } catch (cause) {
        this.finish(m, undefined, new BatchSplitError(`${this.ruleName}: split failed`, { cause }));
        continue;
      }
      let text: string | undefined;
      try {
        text = JSON.stringify(part);
      } catch (cause) {
        this.finish(
          m,
          undefined,
          new BatchSplitError(`${this.ruleName}: split result is not JSON`, { cause }),
        );
        continue;
      }
      if (text === undefined) {
        this.finish(m, undefined, new BatchSplitError(`${this.ruleName}: split returned nothing`));
        continue;
      }
      parts.push({ url: m.url.href, ids: m.ids, part });
      this.finish(m, tagResponse(new Response(text, init), rec));
    }
    safeCall(this.env.onProvenance, rec);
    safeCall(this.observer, { rule: this.ruleName, members: parts, merged, sent: rec.sent.url });
  }
}
