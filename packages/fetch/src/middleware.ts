import {
  type CompiledFetchRule,
  type CompiledRules,
  type CompileMode,
  compile,
  type RulesConfig,
} from "@semantic-interceptor/core";
import { WindowController } from "./adaptive.js";
import { Batcher, type BatchObserver } from "./batch.js";
import { attempt, DedupeTable, type Env, type InterceptorStats, withTimeout } from "./dedupe.js";
import type { ProvenanceRecord } from "./provenance.js";
import { listParam, withoutParam } from "./split.js";

export interface InterceptorOptions {
  /** The fetch to wrap. Default: globalThis.fetch. */
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Base for relative URLs. Default: location.href in a browser, otherwise http://localhost/. */
  readonly baseUrl?: string;
  readonly mode?: CompileMode;
  readonly setTimeout?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  readonly now?: () => number;
  /** Called with a provenance record for every response produced by a merge. */
  readonly onProvenance?: (rec: ProvenanceRecord) => void;
  /** Called after every merged batch with each caller's part. */
  readonly onBatch?: BatchObserver;
}

/** A fetch-compatible function that coalesces requests according to the rules. */
export interface InterceptedFetch {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  readonly stats: Readonly<InterceptorStats>;
  readonly rules: CompiledRules;
  /** The wrapped fetch, for issuing requests that must not be merged (replays, shadow checks). */
  readonly base: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Controllers of rules whose window is "auto", by rule name (inspect `.last` and `.model()`). */
  readonly adaptive: ReadonlyMap<string, WindowController>;
}

interface RuleRuntime {
  readonly compiled: CompiledFetchRule;
  readonly dedupe: DedupeTable;
  readonly batcher?: Batcher;
}

const isCompiled = (r: RulesConfig | CompiledRules): r is CompiledRules =>
  "mode" in r &&
  Array.isArray((r as CompiledRules).fetch) &&
  (r as CompiledRules).fetch.every((f) => "matcher" in f);

function defaultBase(): string {
  const loc = (globalThis as { location?: { href?: string } }).location;
  return loc?.href ?? "http://localhost/";
}

/**
 * Wrap fetch with the fetch rules: identical in-flight requests share one network request, and
 * compatible list requests are merged within a window and split back. Requests no rule matches,
 * and unsafe methods no rule explicitly allows, pass through untouched.
 */
export function createInterceptor(
  rules: RulesConfig | CompiledRules,
  options: InterceptorOptions = {},
): InterceptedFetch {
  const compiled = isCompiled(rules) ? rules : compile(rules, options.mode ? { mode: options.mode } : {});
  const rawFetch =
    options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  // Every request the interceptor sends goes through this counter: adaptive windows learn the
  // server's queueing from (requests in flight when sent, response time).
  const adaptive = new Map<string, WindowController>();
  let inflight = 0;
  const now = options.now ?? (() => Date.now());
  const baseFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const k = inflight;
    const t0 = now();
    inflight += 1;
    const p = attempt(() => rawFetch(input, init));
    const settle = (ok: boolean) => () => {
      inflight -= 1;
      if (ok) for (const c of adaptive.values()) c.observeResponse(k, now() - t0);
    };
    p.then(settle(true), settle(false));
    return p;
  };
  const stats: InterceptorStats = { calls: 0, network: 0, deduped: 0, batched: 0 };
  const env: Env = {
    base: baseFetch,
    setTimeout: options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
    clearTimeout:
      options.clearTimeout ?? ((h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>)),
    now,
    stats,
    ...(options.onProvenance ? { onProvenance: options.onProvenance } : {}),
  };
  const baseUrl = options.baseUrl ?? defaultBase();

  const runtimes: RuleRuntime[] = compiled.fetch.map((c) => {
    const dedupe = new DedupeTable(env, c.name, c.timeoutMs);
    let batcher: Batcher | undefined;
    if (c.batch) {
      const send = (
        url: URL,
        init: RequestInit,
        method: string,
        signal?: AbortSignal | null,
      ): Promise<Response> => {
        const req = { method, url: url.href, init };
        if (c.dedupe) return dedupe.fetch(dedupeKey(method, url, init, c.vary), req, signal);
        stats.network += 1;
        const t = withTimeout(env, c.timeoutMs, signal);
        const p = attempt(() => baseFetch(url.href, { ...init, method, signal: t.signal }));
        p.then(t.done, t.done);
        return p;
      };
      let controller: WindowController | undefined;
      if (c.batch.windowMs === "auto") {
        controller = new WindowController({ maxMs: c.batch.autoMaxMs ?? 32 });
        adaptive.set(c.name, controller);
      }
      batcher = new Batcher(env, c.name, c.batch, send, controller);
      if (options.onBatch) batcher.observer = options.onBatch;
    }
    return { compiled: c, dedupe, ...(batcher ? { batcher } : {}) };
  });

  const handle = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    stats.calls += 1;
    const isRequest = typeof Request !== "undefined" && input instanceof Request;
    const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
    const url = new URL(isRequest ? input.url : String(input), baseUrl);
    const rt = runtimes.find(
      (r) => r.compiled.matcher.method === method && r.compiled.matcher.test(url.pathname),
    );
    const hasBody = init?.body != null || (isRequest && input.body != null);
    if (!rt || hasBody) {
      stats.network += 1;
      return baseFetch(isRequest ? input : url.href, init);
    }
    // As in fetch(request, init): init.headers, when given, replaces the request's headers.
    const headers = new Headers(
      init?.headers !== undefined ? init.headers : isRequest ? input.headers : undefined,
    );
    const reqInit: RequestInit = { headers };
    for (const k of REQUEST_OPTIONS) {
      const v = init?.[k] ?? (isRequest ? input[k] : undefined);
      if (v !== undefined && v !== "") (reqInit as Record<string, unknown>)[k] = v;
    }
    const signal = init?.signal ?? (isRequest ? input.signal : null);
    const c = rt.compiled;
    if (rt.batcher && c.batch) {
      const ids = listParam(url, c.batch.param);
      if (ids.length > 0) {
        const userKey = c.rule.key ? c.rule.key(url) : "";
        // The safe grouping key always applies; a rule's key can only split groups further.
        const key = `${userKey}\n${method} ${withoutParam(url, c.batch.param)}\n${varyKey(headers, c.vary, reqInit)}`;
        return rt.batcher.fetch(key, { method, url, init: reqInit }, ids, signal);
      }
    }
    if (c.dedupe) {
      return rt.dedupe.fetch(
        dedupeKey(method, url, reqInit, c.vary),
        { method, url: url.href, init: reqInit },
        signal,
      );
    }
    stats.network += 1;
    if (c.timeoutMs === undefined) return baseFetch(isRequest ? input : url.href, init);
    const t = withTimeout(env, c.timeoutMs, signal);
    const p = attempt(() => baseFetch(isRequest ? input : url.href, { ...init, signal: t.signal }));
    p.then(t.done, t.done);
    return p;
  };

  // Like fetch itself, never throw synchronously (an invalid URL, a throwing rule key): reject instead.
  const intercepted = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    attempt(() => handle(input, init));
  return Object.assign(intercepted, { stats, rules: compiled, base: rawFetch, adaptive });
}

/** Request options that change what a request means; requests differing in any of them never merge. */
const REQUEST_OPTIONS = [
  "credentials",
  "cache",
  "mode",
  "redirect",
  "integrity",
  "referrer",
  "referrerPolicy",
] as const;

function varyKey(headers: Headers, vary: readonly string[] | "*", init: RequestInit = {}): string {
  const opts = REQUEST_OPTIONS.map((k) => `${k}=${String((init as Record<string, unknown>)[k] ?? "")}`).join(
    "&",
  );
  // Headers iterate in sorted, lower-cased order, so "*" gives a stable key.
  const names = vary === "*" ? [...headers.keys()] : vary;
  return `${names.map((h) => `${JSON.stringify(h)}:${JSON.stringify(headers.get(h) ?? "")}`).join("\n")}\n${opts}`;
}

function dedupeKey(method: string, url: URL, init: RequestInit, vary: readonly string[] | "*"): string {
  const u = new URL(url.href);
  u.hash = "";
  return `${method} ${u.href}\n${varyKey(new Headers(init.headers), vary, init)}`;
}
