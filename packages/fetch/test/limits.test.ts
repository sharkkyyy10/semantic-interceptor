import { compile, RuleError } from "@semantic-interceptor/core";
import { describe, expect, it } from "vitest";
import { createInterceptor, splitById } from "../src/index";
import { manualTimers, mockApi, settle } from "./harness";

describe("per-rule limits", () => {
  it("times out a slow shared request: every caller gets a TimeoutError and the network request is aborted", async () => {
    const api = mockApi();
    api.hold();
    const clock = manualTimers();
    const f = createInterceptor(
      { fetch: [{ match: "GET /api/users/:id", timeoutMs: 50 }] },
      { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const ps = [f("/api/users/1"), f("/api/users/1")].map((p) =>
      p.then(
        () => "ok",
        (e: DOMException) => e.name,
      ),
    );
    await clock.advance(49);
    await clock.advance(1);
    expect(await Promise.all(ps)).toEqual(["TimeoutError", "TimeoutError"]);
    expect(api.calls[0]?.signal?.aborted).toBe(true);
  });

  it("does not time out a request that answers in time", async () => {
    const api = mockApi();
    const clock = manualTimers();
    const f = createInterceptor(
      { fetch: [{ match: "GET /api/users/:id", timeoutMs: 5000 }] },
      { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const r = await f("/api/users/1");
    expect(r.ok).toBe(true);
    await settle();
  });

  it("times out batched and non-deduped requests too", async () => {
    const api = mockApi();
    api.hold();
    const clock = manualTimers();
    const f = createInterceptor(
      {
        fetch: [
          {
            match: "GET /api/items",
            timeoutMs: 30,
            batch: { param: "ids", op: "setUnion", windowMs: 8, split: splitById() },
          },
          { match: "GET /api/plain", dedupe: false, timeoutMs: 30 },
        ],
      },
      { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const ps = [f("/api/items?ids=1"), f("/api/items?ids=2"), f("/api/plain")].map((p) =>
      p.then(
        () => "ok",
        (e: DOMException) => e.name,
      ),
    );
    await clock.advance(8);
    await clock.advance(40);
    expect(await Promise.all(ps)).toEqual(["TimeoutError", "TimeoutError", "TimeoutError"]);
  });

  it("refuses a merged response larger than maxResponseBytes, without reading all of it", async () => {
    let pulled = 0;
    const huge = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            pull(c) {
              pulled += 1;
              if (pulled > 1000) c.close();
              else c.enqueue(new TextEncoder().encode("x".repeat(1024)));
            },
          }),
        ),
      );
    const clock = manualTimers();
    const f = createInterceptor(
      {
        fetch: [
          {
            match: "GET /i",
            batch: {
              param: "ids",
              op: "setUnion",
              windowMs: 8,
              maxResponseBytes: 10_000,
              split: splitById(),
            },
          },
        ],
      },
      { fetch: huge, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const ps = [f("/i?ids=1"), f("/i?ids=2")].map((p) =>
      p.then(
        () => "ok",
        (e: Error) => e.message,
      ),
    );
    await clock.advance(8);
    const out = await Promise.all(ps);
    expect(out.every((m) => m.includes("exceeds 10000 bytes"))).toBe(true);
    expect(pulled).toBeLessThan(50);
  });

  it("validates limits at compile time", () => {
    expect(() => compile({ fetch: [{ match: "GET /a", timeoutMs: 0 }] }, { mode: "ci" })).toThrow(RuleError);
    expect(() => compile({ fetch: [{ match: "GET /a", timeoutMs: Number.NaN }] }, { mode: "ci" })).toThrow(
      RuleError,
    );
    const split = splitById();
    expect(() =>
      compile(
        {
          fetch: [
            { match: "GET /a", batch: { param: "ids", op: "setUnion", windowMs: 1, maxSize: 0, split } },
          ],
        },
        { mode: "ci" },
      ),
    ).toThrow(/maxSize/);
    expect(() =>
      compile(
        {
          fetch: [
            {
              match: "GET /a",
              batch: { param: "ids", op: "setUnion", windowMs: 1, maxResponseBytes: -1, split },
            },
          ],
        },
        { mode: "ci" },
      ),
    ).toThrow(/maxResponseBytes/);
  });
});

describe("timeouts, second review", () => {
  it("covers the merged batch body: a server that sends headers then stalls cannot hang callers", async () => {
    const clock = manualTimers();
    const stall = () => Promise.resolve(new Response(new ReadableStream({ start() {} })));
    const f = createInterceptor(
      {
        fetch: [
          {
            match: "GET /i",
            timeoutMs: 50,
            batch: { param: "ids", op: "setUnion", windowMs: 5, split: splitById() },
          },
        ],
      },
      { fetch: stall, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const ps = [f("/i?ids=1"), f("/i?ids=2")].map((p) =>
      p.then(
        () => "ok",
        (e: DOMException) => e.name,
      ),
    );
    await clock.advance(5);
    await clock.advance(60);
    expect(await Promise.all(ps)).toEqual(["TimeoutError", "TimeoutError"]);
  });

  it("settles callers on timeout even when the wrapped fetch ignores its AbortSignal", async () => {
    const clock = manualTimers();
    const deaf = () => new Promise<Response>(() => undefined);
    const f = createInterceptor(
      {
        fetch: [
          { match: "GET /shared", timeoutMs: 30 },
          { match: "GET /plain", dedupe: false, timeoutMs: 30 },
        ],
      },
      { fetch: deaf, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const ps = [f("/shared"), f("/shared"), f("/plain")].map((p) =>
      p.then(
        () => "ok",
        (e: DOMException) => e.name,
      ),
    );
    await clock.advance(31);
    expect(await Promise.all(ps)).toEqual(["TimeoutError", "TimeoutError", "TimeoutError"]);
    // A later identical call starts fresh instead of joining the timed-out group.
    const later = f("/shared").then(
      () => "ok",
      (e: DOMException) => e.name,
    );
    await clock.advance(31);
    expect(await later).toBe("TimeoutError");
  });

  it("leaves no timer running once every caller has aborted", async () => {
    const pending = new Set<unknown>();
    const base = manualTimers();
    const clock = {
      ...base,
      setTimeout: (fn: () => void, ms: number) => {
        const h = base.setTimeout(() => {
          pending.delete(h);
          fn();
        }, ms);
        pending.add(h);
        return h;
      },
      clearTimeout: (h: unknown) => {
        pending.delete(h);
        base.clearTimeout(h);
      },
    };
    const api = mockApi();
    api.hold();
    const f = createInterceptor(
      { fetch: [{ match: "GET /api/users/:id", timeoutMs: 10_000 }] },
      { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const ac = new AbortController();
    const p = f("/api/users/1", { signal: ac.signal }).catch(() => "aborted");
    ac.abort();
    expect(await p).toBe("aborted");
    expect(pending.size).toBe(0);
  });
});
