import {
  type CompiledFetchRule,
  type CompiledRules,
  type CompileMode,
  compile,
  type RulesConfig,
} from "@semantic-interceptor/core";
import { Batcher, type BatchObserver } from "./batch";
import { DedupeTable, type Env, type InterceptorStats } from "./dedupe";
import type { ProvenanceRecord } from "./provenance";
import { listParam, withoutParam } from "./split";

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
  const baseFetch =
    options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const stats: InterceptorStats = { calls: 0, network: 0, deduped: 0, batched: 0 };
  const env: Env = {
    base: baseFetch,
    setTimeout: options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
    clearTimeout:
      options.clearTimeout ?? ((h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>)),
    now: options.now ?? (() => Date.now()),
    stats,
    ...(options.onProvenance ? { onProvenance: options.onProvenance } : {}),
  };
  const baseUrl = options.baseUrl ?? defaultBase();

  const runtimes: RuleRuntime[] = compiled.fetch.map((c) => {
    const dedupe = new DedupeTable(env, c.name);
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
        return baseFetch(url.href, { ...init, method, ...(signal ? { signal } : {}) });
      };
      batcher = new Batcher(env, c.name, c.batch, send);
      if (options.onBatch) batcher.observer = options.onBatch;
    }
    return { compiled: c, dedupe, ...(batcher ? { batcher } : {}) };
  });

  const intercepted = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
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
    const headers = new Headers(isRequest ? input.headers : undefined);
    new Headers(init?.headers).forEach((v, k) => {
      headers.set(k, v);
    });
    const reqInit: RequestInit = { headers, ...(init?.credentials ? { credentials: init.credentials } : {}) };
    const signal = init?.signal ?? (isRequest ? input.signal : null);
    const c = rt.compiled;
    if (rt.batcher && c.batch) {
      const ids = listParam(url, c.batch.param);
      if (ids.length > 0) {
        const userKey = c.rule.key ? c.rule.key(url) : "";
        // The safe grouping key always applies; a rule's key can only split groups further.
        const key = `${userKey}\n${method} ${withoutParam(url, c.batch.param)}\n${varyKey(headers, c.vary)}`;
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
    return baseFetch(isRequest ? input : url.href, init);
  };

  return Object.assign(intercepted, { stats, rules: compiled, base: baseFetch });
}

function varyKey(headers: Headers, vary: readonly string[]): string {
  return vary.map((h) => `${h}:${headers.get(h) ?? ""}`).join("\n");
}

function dedupeKey(method: string, url: URL, init: RequestInit, vary: readonly string[]): string {
  const u = new URL(url.href);
  u.hash = "";
  return `${method} ${u.href}\n${varyKey(new Headers(init.headers), vary)}`;
}
