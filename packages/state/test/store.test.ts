import { defineRules, liftPatch } from "@semantic-interceptor/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createStore, frame, sync } from "../src/index";

const rules = defineRules({
  state: [
    { path: "cursor", op: "last" },
    { path: "selection", op: "setUnion" },
    { path: "counter", op: "sum" },
    { path: "peak", op: "max" },
    { path: "log", op: "listConcat" },
    { path: "doc", op: "patch" },
  ],
});

const initial = {
  cursor: 0,
  selection: [] as number[],
  counter: 0,
  peak: 0,
  log: [] as number[],
  doc: { title: "a" },
};

const updateArb = fc.oneof(
  fc.record({ path: fc.constant("cursor"), input: fc.integer({ min: 0, max: 100 }) }),
  fc.record({
    path: fc.constant("selection"),
    input: fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 3 }),
  }),
  fc.record({ path: fc.constant("counter"), input: fc.integer({ min: -5, max: 5 }) }),
  fc.record({ path: fc.constant("peak"), input: fc.integer({ min: -50, max: 50 }) }),
  fc.record({ path: fc.constant("log"), input: fc.integer() }),
  fc.record({
    path: fc.constant("doc"),
    input: fc.dictionary(
      fc.constantFrom("title", "body", "tags"),
      fc.oneof(fc.constant(null), fc.string({ maxLength: 2 })),
    ),
  }),
  fc.record({ path: fc.constant("doc.title"), input: fc.string({ maxLength: 2 }) }),
  fc.record({ path: fc.constant("free.value"), input: fc.integer() }),
);

describe("store", () => {
  it("folding a frame of updates equals applying them one by one", () => {
    fc.assert(
      fc.property(fc.array(updateArb, { maxLength: 40 }), (updates) => {
        const folded = createStore(initial, rules, { mode: "ci", schedule: () => undefined });
        const naive = createStore(initial, rules, { mode: "ci", schedule: sync });
        for (const u of updates) {
          folded.update(u.path, u.input);
          naive.update(u.path, u.input);
        }
        folded.flush();
        expect(folded.getState()).toEqual(naive.getState());
      }),
      { numRuns: 1000 },
    );
  });

  it("notifies each subscriber exactly once per microtask frame", async () => {
    const s = createStore(initial, rules, { mode: "ci" });
    let calls = 0;
    s.subscribe(() => {
      calls += 1;
    });
    for (let i = 0; i < 1000; i++) {
      s.update("counter", 1);
      s.update("cursor", i);
      s.update("selection", [i % 7]);
    }
    expect(calls).toBe(0);
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(s.getState()).toMatchObject({ counter: 1000, cursor: 999, selection: [0, 1, 2, 3, 4, 5, 6] });
    expect(s.stats).toMatchObject({ updates: 3000, flushes: 1, notifications: 1 });
  });

  it("batches per animation frame with the frame scheduler", () => {
    const callbacks: Array<() => void> = [];
    const g = globalThis as { requestAnimationFrame?: (cb: () => void) => number };
    const before = g.requestAnimationFrame;
    g.requestAnimationFrame = (cb) => callbacks.push(cb);
    try {
      const s = createStore(initial, rules, { mode: "ci", schedule: frame });
      let calls = 0;
      s.subscribe(() => {
        calls += 1;
      });
      for (let i = 0; i < 50; i++) s.update("counter", 2);
      expect(callbacks).toHaveLength(1);
      callbacks.shift()?.();
      expect(calls).toBe(1);
      expect(s.getState().counter).toBe(100);
    } finally {
      g.requestAnimationFrame = before;
    }
  });

  it("does not notify when a flush changes nothing", async () => {
    const s = createStore({ ...initial, peak: 10 }, rules, { mode: "ci" });
    let calls = 0;
    s.subscribe(() => {
      calls += 1;
    });
    s.update("peak", 3);
    await Promise.resolve();
    expect(calls).toBe(0);
  });

  it("keeps untouched branches referentially equal", () => {
    const s = createStore(initial, rules, { mode: "ci", schedule: sync });
    const before = s.getState();
    s.update("counter", 1);
    expect(s.getState().doc).toBe(before.doc);
    expect(s.getState().selection).toBe(before.selection);
  });

  it("applies merge patches as RFC 7396 describes", () => {
    const s = createStore(initial, rules, { mode: "ci", schedule: () => undefined });
    s.update("doc", { title: "b", body: "x" });
    s.update("doc", { body: null, tags: "t" });
    s.flush();
    expect(s.getState().doc).toEqual({ title: "b", tags: "t" });
    expect(liftPatch({ a: null })).toEqual({ $m: { a: { $d: 1 } } });
  });

  it("unsubscribes", async () => {
    const s = createStore(initial, rules, { mode: "ci" });
    let calls = 0;
    const off = s.subscribe(() => {
      calls += 1;
    });
    off();
    s.update("counter", 1);
    await Promise.resolve();
    expect(calls).toBe(0);
  });
});

describe("store paths that name Object.prototype members", () => {
  it("treats them as plain keys", () => {
    const s = createStore<Record<string, unknown>>(
      {},
      { state: [{ path: "valueOf.n", op: "sum" }] },
      { mode: "ci", schedule: sync },
    );
    s.update("valueOf.n", 2);
    s.update("valueOf.n", 3);
    s.update("__proto__.x", 1);
    const st = s.getState();
    expect(Object.getOwnPropertyDescriptor(st, "valueOf")?.value).toEqual({ n: 5 });
    expect(Object.getOwnPropertyDescriptor(st, "__proto__")?.value).toEqual({ x: 1 });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe("store regressions", () => {
  it("notifies when an overlapping update already applied part of the frame", () => {
    const s = createStore({ a: { b: 1 } }, {}, { mode: "ci", schedule: () => undefined });
    let calls = 0;
    s.subscribe(() => {
      calls += 1;
    });
    s.update("a", { b: 2 });
    s.update("a.b", 2);
    s.flush();
    expect(s.getState()).toEqual({ a: { b: 2 } });
    expect(calls).toBe(1);
    expect(s.stats.flushes).toBe(1);
  });

  it("first: an undefined update carries no value, folded or not", () => {
    const rules = { state: [{ path: "x", op: "first" as const }] };
    const folded = createStore<Record<string, unknown>>({}, rules, { mode: "ci", schedule: () => undefined });
    const naive = createStore<Record<string, unknown>>({}, rules, { mode: "ci", schedule: sync });
    for (const st of [folded, naive]) {
      st.update("x", undefined);
      st.update("x", 1);
    }
    folded.flush();
    expect(folded.getState()).toEqual(naive.getState());
    expect(folded.getState().x).toBe(1);
  });
});

describe("store hardening", () => {
  it("notifies every subscriber even when one throws, then surfaces the error", () => {
    const s = createStore(
      { n: 0 },
      { state: [{ path: "n", op: "sum" }] },
      { mode: "ci", schedule: () => undefined },
    );
    const heard: string[] = [];
    s.subscribe(() => heard.push("a"));
    s.subscribe(() => {
      throw new Error("bad subscriber");
    });
    s.subscribe(() => heard.push("c"));
    s.update("n", 1);
    expect(() => s.flush()).toThrow("bad subscriber");
    expect(heard).toEqual(["a", "c"]);
    expect(s.getState().n).toBe(1);
  });
});

describe("store.set", () => {
  it("replaces a value regardless of the path's operator, and mixes safely with updates", () => {
    const s = createStore(
      { n: 1 },
      { state: [{ path: "n", op: "sum" }] },
      { mode: "ci", schedule: () => undefined },
    );
    s.update("n", 2);
    s.set("n", 10);
    s.update("n", 5);
    s.flush();
    expect(s.getState().n).toBe(15);
    const naive = createStore(
      { n: 1 },
      { state: [{ path: "n", op: "sum" }] },
      { mode: "ci", schedule: sync },
    );
    naive.update("n", 2);
    naive.set("n", 10);
    naive.update("n", 5);
    expect(naive.getState().n).toBe(15);
  });
});
