import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInterceptor, splitById } from "../src/index";
import { manualTimers, mockApi, settle } from "./harness";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("identity of a request", () => {
  it("by default, any differing header (cookie, API key) keeps requests apart", async () => {
    const api = mockApi();
    const f = createInterceptor(
      { fetch: [{ match: "GET /api/me" }] },
      { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci" },
    );
    await Promise.all([
      f("/api/me", { headers: { cookie: "session=alice" } }),
      f("/api/me", { headers: { cookie: "session=bob" } }),
      f("/api/me", { headers: { "x-api-key": "k1" } }),
      f("/api/me", { headers: { "x-api-key": "k1" } }),
    ]);
    expect(api.calls).toHaveLength(3);
  });

  it("a batch never merges requests from different users", async () => {
    const api = mockApi();
    const clock = manualTimers();
    const f = createInterceptor(
      {
        fetch: [
          {
            match: "GET /api/items",
            batch: { param: "ids", op: "setUnion", windowMs: 8, split: splitById() },
          },
        ],
      },
      { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const ps = [
      f("/api/items?ids=1", { headers: { cookie: "s=alice" } }),
      f("/api/items?ids=2", { headers: { cookie: "s=bob" } }),
    ];
    await clock.advance(8);
    await Promise.all(ps);
    expect(api.calls.map((c) => c.headers.get("cookie"))).toEqual(["s=alice", "s=bob"]);
  });
});

describe("observers cannot break callers", () => {
  it("a throwing onProvenance or onBatch hook neither hangs nor changes responses", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const api = mockApi();
    const clock = manualTimers();
    const boom = () => {
      throw new Error("hook failed");
    };
    const f = createInterceptor(
      {
        fetch: [
          { match: "GET /api/users/:id" },
          {
            match: "GET /api/items",
            batch: { param: "ids", op: "setUnion", windowMs: 8, split: splitById() },
          },
        ],
      },
      {
        fetch: api.fetch,
        baseUrl: "https://a.test/",
        mode: "ci",
        ...clock,
        onProvenance: boom,
        onBatch: boom,
      },
    );
    const dedupe = await Promise.all([f("/api/users/1"), f("/api/users/1")]);
    for (const r of dedupe) expect(await r.json()).toMatchObject({ path: "/api/users/1" });
    const ps = [f("/api/items?ids=1"), f("/api/items?ids=2")];
    await clock.advance(8);
    expect(await (await ps[1])?.json()).toEqual([{ id: 2, name: "item 2" }]);
    expect(report).toHaveBeenCalled();
  });
});

/** Every call settles exactly once with the right body, whatever the interleaving of calls, aborts and failures. */
describe("fuzz: interleavings of calls, aborts and network failures", () => {
  it("every call settles; successful calls get exactly the direct answer", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            ids: fc.uniqueArray(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 3 }),
            at: fc.integer({ min: 0, max: 20 }),
            abortAt: fc.option(fc.integer({ min: 0, max: 40 }), { nil: undefined }),
            dedupeOnly: fc.boolean(),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.boolean(),
        async (calls, failNetwork) => {
          const api = mockApi({ fail: failNetwork });
          const clock = manualTimers();
          const f = createInterceptor(
            {
              fetch: [
                {
                  match: "GET /api/items",
                  batch: { param: "ids", op: "setUnion", windowMs: 5, maxSize: 4, split: splitById() },
                },
                { match: "GET /api/one" },
              ],
            },
            { fetch: api.fetch, baseUrl: "https://a.test/", mode: "ci", ...clock },
          );
          const outcomes: Array<Promise<{ kind: string; url: string; body?: unknown }>> = [];
          for (const c of calls) {
            clock.setTimeout(() => {
              const ac = new AbortController();
              if (c.abortAt !== undefined) clock.setTimeout(() => ac.abort(), c.abortAt);
              const url = c.dedupeOnly ? `/api/one?x=${c.ids[0]}` : `/api/items?ids=${c.ids.join(",")}`;
              outcomes.push(
                f(url, { signal: ac.signal }).then(
                  async (r) => ({ kind: "ok", body: await r.json(), url }),
                  (e: unknown) => ({
                    kind: (e as { name?: string }).name === "AbortError" ? "abort" : "error",
                    url,
                  }),
                ),
              );
            }, c.at);
          }
          await clock.advance(200);
          await settle();
          const results = await Promise.race([
            Promise.all(outcomes),
            new Promise<"hang">((r) => setTimeout(() => r("hang"), 2000)),
          ]);
          expect(results).not.toBe("hang");
          if (results === "hang") return;
          expect(results).toHaveLength(calls.length);
          for (const r of results) {
            if (r.kind !== "ok") continue;
            expect(failNetwork).toBe(false);
            const url = new URL(r.url, "https://a.test/");
            const direct = await (await mockApi().fetch(url.href)).json();
            expect(r.body).toEqual(direct);
          }
        },
      ),
      { numRuns: 150 },
    );
  }, 120_000);
});
