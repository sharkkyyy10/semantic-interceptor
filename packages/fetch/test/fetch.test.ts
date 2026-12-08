import { compile, defineRules } from "@semantic-interceptor/core";
import { describe, expect, it } from "vitest";
import {
  BatchSplitError,
  createInterceptor,
  type ProvenanceRecord,
  provenanceOf,
  splitById,
} from "../src/index";
import { type Item, manualTimers, mockApi, outcome, rejection, settle } from "./harness";

const rules = defineRules({
  fetch: [
    {
      match: "GET /api/items",
      key: (u: URL) => (u.searchParams.get("ids") ? "items-batch" : u.href),
      batch: { param: "ids", op: "setUnion", windowMs: 8, split: splitById("id") },
    },
    { match: "GET /api/users/:id" },
    {
      match: "POST /api/items/:id",
      allowUnsafe: true,
      batch: { param: "ids", op: "setUnion", windowMs: 8, split: splitById() },
    },
  ],
});

function setup(api = mockApi()) {
  const clock = manualTimers();
  const records: ProvenanceRecord[] = [];
  const f = createInterceptor(rules, {
    fetch: api.fetch,
    baseUrl: "https://api.test/",
    mode: "ci",
    ...clock,
    onProvenance: (r) => records.push(r),
  });
  return { api, clock, f, records };
}

describe("dedupe", () => {
  it("shares one request and gives every caller its own readable clone", async () => {
    const { api, f, records } = setup();
    const ps = [f("/api/users/7"), f("/api/users/7"), f("https://api.test/api/users/7")];
    const res = await Promise.all(ps);
    expect(api.calls).toHaveLength(1);
    expect(new Set(res).size).toBe(3);
    const bodies = await Promise.all(res.map((r) => r.json()));
    expect(bodies).toEqual([bodies[0], bodies[0], bodies[0]]);
    expect(f.stats).toMatchObject({ calls: 3, network: 1, deduped: 2 });
    expect(records).toHaveLength(1);
    expect(records[0]?.members).toHaveLength(3);
    for (const r of res) expect(provenanceOf(r)?.kind).toBe("dedupe");
  });

  it("does not share across different authorization headers", async () => {
    const { api, f } = setup();
    await Promise.all([
      f("/api/users/1", { headers: { authorization: "a" } }),
      f("/api/users/1", { headers: { authorization: "b" } }),
    ]);
    expect(api.calls).toHaveLength(2);
  });

  it("starts a fresh request once the previous one settled", async () => {
    const { api, f } = setup();
    await (await f("/api/users/1")).text();
    await (await f("/api/users/1")).text();
    expect(api.calls).toHaveLength(2);
  });

  it("lets one caller abort without affecting the others", async () => {
    const api = mockApi();
    api.hold();
    const { f } = setup(api);
    const ac = new AbortController();
    const a = outcome(f("/api/users/1", { signal: ac.signal }));
    const b = f("/api/users/1");
    ac.abort();
    expect(await rejection(a)).toMatchObject({ name: "AbortError" });
    expect(api.calls[0]?.signal?.aborted).toBe(false);
    api.release();
    expect(await (await b).json()).toMatchObject({ path: "/api/users/1" });
  });

  it("aborts the network request when every caller aborts", async () => {
    const api = mockApi();
    api.hold();
    const { f } = setup(api);
    const a1 = new AbortController();
    const a2 = new AbortController();
    const p1 = outcome(f("/api/users/1", { signal: a1.signal }));
    const p2 = outcome(f("/api/users/1", { signal: a2.signal }));
    a1.abort();
    a2.abort();
    expect(await rejection(p1)).toMatchObject({ name: "AbortError" });
    expect(await rejection(p2)).toMatchObject({ name: "AbortError" });
    expect(api.calls[0]?.signal?.aborted).toBe(true);
  });

  it("rejects immediately for an already-aborted signal", async () => {
    const { api, f } = setup();
    await expect(f("/api/users/1", { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(api.calls).toHaveLength(0);
  });

  it("propagates a network error to every caller", async () => {
    const { f } = setup(mockApi({ fail: true }));
    const ps = [outcome(f("/api/users/1")), outcome(f("/api/users/1"))];
    for (const p of ps) expect(await rejection(p)).toMatchObject({ message: "network down" });
  });
});

describe("batch", () => {
  it("merges compatible requests and splits the response back exactly", async () => {
    const { api, clock, f, records } = setup();
    const direct = mockApi();
    const asks = ["1,2", "3", "2,4", "4"];
    const ps = asks.map((ids) => f(`/api/items?ids=${ids}`));
    await clock.advance(8);
    const got = await Promise.all((await Promise.all(ps)).map((r) => r.json() as Promise<Item[]>));
    expect(api.calls).toHaveLength(1);
    expect(new URL(api.calls[0]?.url ?? "").searchParams.get("ids")).toBe("1,2,3,4");
    const want = await Promise.all(
      asks.map(async (ids) => (await direct.fetch(`https://api.test/api/items?ids=${ids}`)).json()),
    );
    expect(got).toEqual(want);
    expect(records[0]?.kind).toBe("batch");
    expect(records[0]?.members.map((m) => m.ids)).toEqual([["1", "2"], ["3"], ["2", "4"], ["4"]]);
  });

  it("reads repeated keys and keeps other query parameters apart", async () => {
    const { api, clock, f } = setup();
    const ps = [
      f("/api/items?ids=1&ids=2&fields=a"),
      f("/api/items?ids=3&fields=a"),
      f("/api/items?ids=5&fields=b"),
    ];
    await clock.advance(8);
    await Promise.all(ps);
    expect(api.calls).toHaveLength(2);
  });

  it("sends a lone request untouched", async () => {
    const { api, clock, f } = setup();
    const p = f("/api/items?ids=9,8");
    await clock.advance(8);
    expect(await (await p).json()).toEqual([
      { id: 9, name: "item 9" },
      { id: 8, name: "item 8" },
    ]);
    expect(api.calls[0]?.url).toBe("https://api.test/api/items?ids=9,8");
  });

  it("starts a new batch when maxSize would be exceeded", async () => {
    const api = mockApi();
    const clock = manualTimers();
    const f = createInterceptor(
      {
        fetch: [
          {
            match: "GET /api/items",
            batch: { param: "ids", op: "setUnion", windowMs: 8, maxSize: 3, split: splitById() },
          },
        ],
      },
      { fetch: api.fetch, baseUrl: "https://api.test/", mode: "ci", ...clock },
    );
    const ps = ["1,2", "3", "4", "5"].map((ids) => f(`/api/items?ids=${ids}`));
    await clock.advance(8);
    await Promise.all(ps);
    expect(api.calls.map((c) => new URL(c.url).searchParams.get("ids"))).toEqual(["1,2,3", "4,5"]);
  });

  it("isolates aborts inside a batch", async () => {
    const api = mockApi();
    api.hold();
    const { clock, f } = setup(api);
    const ac = new AbortController();
    const a = outcome(f("/api/items?ids=1", { signal: ac.signal }));
    const b = f("/api/items?ids=2");
    const c = f("/api/items?ids=3");
    await clock.advance(8);
    ac.abort();
    expect(await rejection(a)).toMatchObject({ name: "AbortError" });
    api.release();
    expect(await (await b).json()).toEqual([{ id: 2, name: "item 2" }]);
    expect(await (await c).json()).toEqual([{ id: 3, name: "item 3" }]);
    expect(api.calls[0]?.signal?.aborted).toBe(false);
  });

  it("drops a caller that aborts before the window closes from the merged request", async () => {
    const { api, clock, f } = setup();
    const ac = new AbortController();
    const a = outcome(f("/api/items?ids=1", { signal: ac.signal }));
    const b = f("/api/items?ids=2");
    const c = f("/api/items?ids=3");
    ac.abort();
    await clock.advance(8);
    expect(await rejection(a)).toMatchObject({ name: "AbortError" });
    await Promise.all([b, c]);
    expect(new URL(api.calls[0]?.url ?? "").searchParams.get("ids")).toBe("2,3");
  });

  it("aborts the merged request when every caller aborts after it was sent", async () => {
    const api = mockApi();
    api.hold();
    const { clock, f } = setup(api);
    const acs = [new AbortController(), new AbortController()];
    const ps = acs.map((ac, i) => outcome(f(`/api/items?ids=${i}`, { signal: ac.signal })));
    await clock.advance(8);
    for (const ac of acs) ac.abort();
    for (const p of ps) expect(await rejection(p)).toMatchObject({ name: "AbortError" });
    await settle();
    expect(api.calls[0]?.signal?.aborted).toBe(true);
  });

  it("propagates errors to every caller", async () => {
    const { clock, f } = setup(mockApi({ fail: true }));
    const ps = [outcome(f("/api/items?ids=1")), outcome(f("/api/items?ids=2"))];
    await clock.advance(8);
    for (const p of ps) expect(await rejection(p)).toMatchObject({ message: "network down" });
  });

  it("gives every caller the error status of a failed merged request", async () => {
    const { clock, f } = setup(mockApi({ status: 503 }));
    const ps = [f("/api/items?ids=1"), f("/api/items?ids=2")];
    await clock.advance(8);
    for (const r of await Promise.all(ps)) {
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ error: "nope" });
    }
  });

  it("rejects with BatchSplitError when the split throws", async () => {
    const api = mockApi();
    const clock = manualTimers();
    const f = createInterceptor(
      {
        fetch: [
          {
            match: "GET /api/items",
            batch: {
              param: "ids",
              op: "setUnion",
              windowMs: 8,
              split: () => {
                throw new Error("bad split");
              },
            },
          },
        ],
      },
      { fetch: api.fetch, baseUrl: "https://api.test/", mode: "ci", ...clock },
    );
    const ps = [outcome(f("/api/items?ids=1")), outcome(f("/api/items?ids=2"))];
    await clock.advance(8);
    for (const p of ps) expect(await rejection(p)).toBeInstanceOf(BatchSplitError);
  });
});

describe("non-idempotent methods", () => {
  it("are never merged by a GET rule", async () => {
    const { api, f } = setup();
    await Promise.all([f("/api/users/1", { method: "POST" }), f("/api/users/1", { method: "POST" })]);
    expect(api.calls).toHaveLength(2);
  });

  it("are refused at compile time without an explicit rule", () => {
    expect(() => compile({ fetch: [{ match: "DELETE /api/x" }] }, { mode: "ci" })).toThrow(/not idempotent/);
  });

  it("are not deduped even when a rule allows batching them", async () => {
    const { api, f } = setup();
    await Promise.all([f("/api/items/1", { method: "POST" }), f("/api/items/1", { method: "POST" })]);
    expect(api.calls).toHaveLength(2);
  });

  it("with a body always pass through", async () => {
    const { api, f } = setup();
    await Promise.all([
      f("/api/users/1", { method: "GET" }),
      f("/api/users/2", { method: "PUT", body: "x" }),
    ]);
    expect(api.calls.map((c) => c.method)).toEqual(["GET", "PUT"]);
  });
});

describe("split helpers", () => {
  it("splitById restores the caller's order by default", () => {
    const merged = [{ id: 1 }, { id: 2 }, { id: 5 }];
    expect(splitById()(merged, ["5", "1"])).toEqual([{ id: 5 }, { id: 1 }]);
    expect(splitById("id", { order: "response" })(merged, ["5", "1"])).toEqual([{ id: 1 }, { id: 5 }]);
  });

  it("matches a direct request in any order through a batch", async () => {
    const { clock, f } = setup();
    const direct = mockApi();
    const ps = [f("/api/items?ids=5,2"), f("/api/items?ids=9,1,2")];
    await clock.advance(8);
    const got = await Promise.all((await Promise.all(ps)).map((r) => r.json()));
    const want = await Promise.all(
      ["5,2", "9,1,2"].map(async (ids) =>
        (await direct.fetch(`https://api.test/api/items?ids=${ids}`)).json(),
      ),
    );
    expect(got).toEqual(want);
  });
});

describe("passthrough", () => {
  it("leaves requests no rule matches untouched", async () => {
    const { api, f } = setup();
    await Promise.all([f("/other"), f("/other")]);
    expect(api.calls).toHaveLength(2);
  });
});
