import { describe, expect, it } from "vitest";
import { createInterceptor, splitById } from "../src/index";
import { manualTimers, mockApi, outcome, rejection } from "./harness";

const batchRule = (maxSize = 100) => ({
  fetch: [
    {
      match: "GET /api/items",
      batch: { param: "ids", op: "setUnion" as const, windowMs: 8, maxSize, split: splitById() },
    },
  ],
});

describe("fetch regressions", () => {
  it("never shares a response across different credentials or cache modes", async () => {
    const api = mockApi();
    const f = createInterceptor(
      { fetch: [{ match: "GET /api/me" }] },
      { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci" },
    );
    await Promise.all([
      f("/api/me", { credentials: "include" }),
      f("/api/me", { credentials: "omit" }),
      f("/api/me", { cache: "no-store" }),
      f("/api/me"),
    ]);
    expect(api.calls).toHaveLength(4);
  });

  it("forwards Request options and lets init.headers replace the Request's headers", async () => {
    const seen: RequestInit[] = [];
    const base = (_: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init ?? {});
      return Promise.resolve(new Response("{}"));
    };
    const f = createInterceptor(
      { fetch: [{ match: "GET /api/me" }] },
      { fetch: base, baseUrl: "https://a.test/", mode: "ci" },
    );
    const req = new Request("https://a.test/api/me", {
      headers: { authorization: "Bearer s" },
      cache: "no-store",
    });
    await f(req, { headers: { accept: "application/json" } });
    expect(new Headers(seen[0]?.headers).get("authorization")).toBeNull();
    expect(new Headers(seen[0]?.headers).get("accept")).toBe("application/json");
    expect(seen[0]?.cache).toBe("no-store");
  });

  it("settles every caller when a batch answers 304 or 204", async () => {
    for (const status of [304, 204]) {
      const clock = manualTimers();
      const base = () => Promise.resolve(new Response(null, { status }));
      const f = createInterceptor(batchRule(), {
        fetch: base,
        baseUrl: "https://a.test/",
        mode: "ci",
        ...clock,
      });
      const ps = [f("/api/items?ids=1"), f("/api/items?ids=2")];
      await clock.advance(8);
      for (const r of await Promise.all(ps)) expect(r.status).toBe(status);
    }
  });

  it("sends a lone surviving caller with its own options, not the aborted first caller's", async () => {
    const api = mockApi();
    const clock = manualTimers();
    const f = createInterceptor(
      {
        fetch: [
          {
            match: "GET /api/items",
            vary: [],
            batch: { param: "ids", op: "setUnion", windowMs: 8, split: splitById() },
          },
        ],
      },
      { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const ac = new AbortController();
    const first = outcome(f("/api/items?ids=1", { headers: { "x-trace": "1" }, signal: ac.signal }));
    const second = f("/api/items?ids=2", { headers: { "x-trace": "2" } });
    ac.abort();
    await clock.advance(8);
    await second;
    expect(await rejection(first)).toMatchObject({ name: "AbortError" });
    expect(api.calls[0]?.headers.get("x-trace")).toBe("2");
    expect(api.calls[0]?.url).toBe("https://a.test/api/items?ids=2");
  });

  it("does not count aborted callers toward maxSize", async () => {
    const api = mockApi();
    const clock = manualTimers();
    const f = createInterceptor(batchRule(2), {
      fetch: api.fetch,
      baseUrl: "https://a.test/",
      mode: "ci",
      ...clock,
    });
    const ac = new AbortController();
    const a = outcome(f("/api/items?ids=1", { signal: ac.signal }));
    ac.abort();
    const ps = [f("/api/items?ids=2"), f("/api/items?ids=3")];
    await clock.advance(8);
    await Promise.all(ps);
    await rejection(a);
    expect(api.calls.map((c) => new URL(c.url).searchParams.get("ids"))).toEqual(["2,3"]);
  });

  it("settles even when the timer fires synchronously", async () => {
    const api = mockApi();
    const f = createInterceptor(
      {
        fetch: [
          {
            match: "GET /api/items",
            batch: { param: "ids", op: "setUnion", windowMs: 0, split: splitById() },
          },
        ],
      },
      {
        fetch: api.fetch,
        baseUrl: "https://a.test/",
        mode: "ci",
        setTimeout: (fn) => {
          fn();
          return 0;
        },
        clearTimeout: () => undefined,
      },
    );
    expect(await (await f("/api/items?ids=1")).json()).toEqual([{ id: 1, name: "item 1" }]);
  });
});
