import type { CompiledBatch } from "@semantic-interceptor/core";
import { abortReason, type Env } from "./dedupe";
import { nextGroupId, type ProvenanceRecord, tagResponse } from "./provenance";
import { withParam } from "./split";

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
  readonly resolve: (res: Response) => void;
  readonly reject: (err: unknown) => void;
  done: boolean;
  detach?: () => void;
}

interface Window {
  readonly template: URL;
  readonly init: RequestInit;
  readonly method: string;
  readonly members: Member[];
  acc: readonly unknown[];
  timer: unknown;
  /** Set once the merged request is out; aborted when every caller has aborted. */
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
  ) {}

  fetch(
    key: string,
    req: { method: string; url: URL; init: RequestInit },
    ids: readonly string[],
    signal?: AbortSignal | null,
  ): Promise<Response> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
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
    if (!win) {
      const fresh: Window = {
        template: req.url,
        init: req.init,
        method: req.method,
        members: [],
        acc: lifted,
        timer: 0,
      };
      fresh.timer = this.env.setTimeout(() => this.flush(key, fresh), this.spec.windowMs);
      this.windows.set(key, fresh);
      win = fresh;
    }
    const w = win;
    return new Promise<Response>((resolve, reject) => {
      const m: Member = { ids, url: req.url, resolve, reject, done: false };
      w.members.push(m);
      if (signal) {
        const onAbort = (): void => {
          if (m.done) return;
          m.done = true;
          reject(abortReason(signal));
          // The others are unaffected. Once the request is out, abort it only if nobody is left.
          if (w.controller && w.members.every((x) => x.done)) {
            w.controller.abort(new DOMException("every caller aborted", "AbortError"));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        m.detach = () => signal.removeEventListener("abort", onAbort);
      }
    });
  }

  private flush(key: string, win: Window): void {
    if (this.windows.get(key) === win) this.windows.delete(key);
    this.env.clearTimeout(win.timer);
    const live = win.members.filter((m) => !m.done);
    if (live.length === 0) return;
    if (live.length === 1) {
      const only = live[0] as Member;
      // Nothing to merge: send the caller's own request untouched.
      win.controller = new AbortController();
      this.sendOne(only.url, win.init, win.method, win.controller.signal).then(
        (res) => this.finish(only, res),
        (err) => this.finish(only, undefined, err),
      );
      return;
    }
    // Recompute the merged list from the callers still waiting.
    let acc = this.spec.op.identity as readonly unknown[];
    for (const m of live) acc = this.spec.op.combine(acc, this.spec.op.lift(m.ids)) as readonly unknown[];
    const url = withParam(win.template, this.spec.param, acc.map(String), this.spec.encode);
    const controller = new AbortController();
    win.controller = controller;
    const rec: ProvenanceRecord = {
      groupId: nextGroupId(),
      kind: "batch",
      rule: this.ruleName,
      members: live.map((m) => ({ method: win.method, url: m.url.href, ids: m.ids })),
      sent: { method: win.method, url: url.href },
      at: this.env.now(),
    };
    this.env.stats.batched += live.length;
    this.sendOne(url, win.init, win.method, controller.signal).then(
      (res) => this.distribute(live, res, rec),
      (err) => {
        for (const m of live) this.finish(m, undefined, err);
      },
    );
  }

  private finish(m: Member, res?: Response, err?: unknown): void {
    if (m.done) return;
    m.done = true;
    m.detach?.();
    if (res) m.resolve(res);
    else m.reject(err);
  }

  private async distribute(live: Member[], res: Response, rec: ProvenanceRecord): Promise<void> {
    let body: ArrayBuffer;
    try {
      body = await res.arrayBuffer();
    } catch (err) {
      for (const m of live) this.finish(m, undefined, err);
      return;
    }
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    const init = { status: res.status, statusText: res.statusText, headers };
    if (!res.ok) {
      for (const m of live) this.finish(m, tagResponse(new Response(body.slice(0), init), rec));
      this.env.onProvenance?.(rec);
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
      parts.push({ url: m.url.href, ids: m.ids, part });
      this.finish(m, tagResponse(new Response(JSON.stringify(part), init), rec));
    }
    this.env.onProvenance?.(rec);
    this.observer?.({ rule: this.ruleName, members: parts, merged, sent: rec.sent.url });
  }
}
