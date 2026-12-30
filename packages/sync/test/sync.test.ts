import { hll, mean, mulberry32, setUnion, sum, tdigest } from "@semantic-interceptor/core";
import { createStore } from "@semantic-interceptor/state";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createReplica, deriveStrategy, memoryNetwork } from "../src/index";

const rules = {
  state: [
    { path: "tags", op: "setUnion" as const },
    { path: "peak", op: "max" as const },
    { path: "visitors", op: "hll" as const },
    { path: "counter", op: "sum" as const },
    { path: "avg", op: "mean" as const },
    { path: "cursor", op: "last" as const },
    { path: "owner", op: "first" as const },
    { path: "log", op: "listConcat" as const },
    { path: "doc", op: "patch" as const },
  ],
};
const initial = { tags: [], peak: 0, counter: 0, cursor: 0, log: [], doc: {} };

const action = fc.record({
  who: fc.integer({ min: 0, max: 2 }),
  kind: fc.integer({ min: 0, max: 8 }),
  n: fc.integer({ min: -20, max: 20 }),
  deliver: fc.boolean(),
});

describe("strategies are derived from the algebra", () => {
  it("maps operator properties to CRDTs", () => {
    expect(deriveStrategy(setUnion)).toBe("lattice");
    expect(deriveStrategy(hll())).toBe("lattice");
    expect(deriveStrategy(sum)).toBe("contributions");
    expect(deriveStrategy(mean)).toBe("contributions");
    expect(deriveStrategy(tdigest())).toBe("contributions");
    const s = createStore(initial, rules, { mode: "ci" });
    const r = createReplica(s, { id: "a", transport: memoryNetwork().connect("a") });
    expect(r.strategies()).toEqual({
      tags: "lattice",
      peak: "lattice",
      visitors: "lattice",
      counter: "contributions",
      avg: "contributions",
      cursor: "last",
      owner: "first",
      log: "log",
      doc: "log",
    });
  });
});

describe("convergence under a hostile network", () => {
  it("replicas converge to the same, correct state despite reordering, duplication and loss", () => {
    fc.assert(
      fc.property(fc.array(action, { minLength: 1, maxLength: 60 }), fc.integer(), (actions, seed) => {
        const net = memoryNetwork();
        const rnd = mulberry32(seed);
        let t = 1_000_000;
        const skew = [0, 7, -5];
        const stores = [0, 1, 2].map(() =>
          createStore<Record<string, unknown>>(initial, rules, { mode: "ci", schedule: () => undefined }),
        );
        const reps = stores.map((s, i) =>
          createReplica(s, { id: `r${i}`, transport: net.connect(`r${i}`), now: () => t + (skew[i] ?? 0) }),
        );
        const sums = {
          counter: 0,
          tags: new Set<number>(),
          peak: 0,
          log: [] as string[],
          avgSum: 0,
          avgN: 0,
        };
        for (const a of actions) {
          t += 1 + Math.floor(rnd() * 3);
          const r = reps[a.who];
          if (!r) continue;
          switch (a.kind) {
            case 0:
              r.update("tags", [Math.abs(a.n) % 7]);
              sums.tags.add(Math.abs(a.n) % 7);
              break;
            case 1:
              r.update("peak", a.n);
              sums.peak = Math.max(sums.peak, a.n);
              break;
            case 2:
              r.update("visitors", `u${Math.abs(a.n)}`);
              break;
            case 3:
              r.update("counter", a.n);
              sums.counter += a.n;
              break;
            case 4:
              r.update("avg", a.n);
              sums.avgSum += a.n;
              sums.avgN += 1;
              break;
            case 5:
              r.update("cursor", a.n);
              break;
            case 6:
              r.update("owner", `r${a.who}`);
              break;
            case 7: {
              const item = `${a.who}:${t}`;
              r.update("log", item);
              sums.log.push(item);
              break;
            }
            default:
              r.update("doc", { [`k${Math.abs(a.n) % 3}`]: a.n % 2 === 0 ? null : a.n });
          }
          if (a.deliver) net.deliver({ order: "random", drop: 0.3, duplicate: 0.3, random: rnd });
        }
        net.deliver({ order: "random", drop: 0.3, duplicate: 0.3, random: rnd });
        // One anti-entropy round over a reliable link repairs every loss.
        for (const r of reps) r.sync();
        net.deliver();
        for (const s of stores) s.flush();
        const states = stores.map((s) => JSON.stringify(s.getState()));
        expect(states[1]).toBe(states[0]);
        expect(states[2]).toBe(states[0]);
        const st = stores[0]?.getState() as Record<string, unknown>;
        expect(st.counter).toBe(sums.counter);
        expect(st.tags).toEqual([...sums.tags].sort((x, y) => x - y));
        expect(st.peak).toBe(sums.peak);
        expect([...(st.log as string[])].sort()).toEqual([...sums.log].sort());
        if (sums.avgN > 0) expect(st.avg).toEqual({ sum: sums.avgSum, count: sums.avgN });
      }),
      { numRuns: 300 },
    );
  });

  it("orders log entries by hybrid logical clock, the same on every replica", () => {
    const net = memoryNetwork();
    let t = 100;
    const stores = [0, 1].map(() =>
      createStore<Record<string, unknown>>({ log: [] }, rules, { mode: "ci", schedule: () => undefined }),
    );
    const [a, b] = stores.map((s, i) =>
      createReplica(s, { id: `r${i}`, transport: net.connect(`r${i}`), now: () => t }),
    );
    a?.update("log", "first");
    t += 1;
    b?.update("log", "second");
    t += 1;
    a?.update("log", "third");
    net.deliver({ order: "random", random: mulberry32(3) });
    for (const s of stores) s.flush();
    expect(stores[0]?.getState().log).toEqual(["first", "second", "third"]);
    expect(stores[1]?.getState().log).toEqual(["first", "second", "third"]);
  });
});

describe("hostile peers", () => {
  function setup() {
    const net = memoryNetwork();
    const store = createStore<Record<string, unknown>>(initial, rules, {
      mode: "ci",
      schedule: () => undefined,
    });
    const reasons: string[] = [];
    let deliverTo: (m: unknown) => void = () => undefined;
    const transport = {
      post: () => undefined,
      subscribe: (fn: (m: unknown) => void) => {
        deliverTo = fn;
        return () => undefined;
      },
    };
    const r = createReplica(store, {
      id: "me",
      transport,
      now: () => 1_000_000,
      onInvalid: (x) => reasons.push(x),
    });
    void net;
    return { store, r, reasons, send: (m: unknown) => deliverTo(m) };
  }

  it("refuses malformed messages, wrong strategies, future stamps and oversized state", () => {
    const { store, r, reasons, send } = setup();
    send(null);
    send({ v: 2, from: "x", paths: {} });
    send({ v: 1, from: "x", paths: { counter: { k: "L", v: 5 } } });
    send({ v: 1, from: "x", paths: { counter: { k: "C", p: [["x", -1, 5]] } } });
    send({ v: 1, from: "x", paths: { counter: { k: "C", p: [["x", 1, "5"]] } } });
    send({ v: 1, from: "x", paths: { cursor: { k: "R", e: [9_999_999_999, 0, "x", [1]] } } });
    send({ v: 1, from: "x", paths: { tags: { k: "L", v: [{}] } } });
    send({
      v: 1,
      from: "x",
      paths: { counter: { k: "C", p: Array.from({ length: 1025 }, (_, i) => [`p${i}`, 1, 1]) } },
    });
    send({ v: 1, from: "x", paths: { nope: { k: "L", v: 1 } } });
    store.flush();
    expect(reasons).toHaveLength(8);
    expect(r.stats.invalid).toBe(8);
    // Nothing a hostile peer sent changed any value.
    const st = store.getState();
    expect([st.counter, st.cursor, st.tags, st.log, st.peak]).toEqual([0, 0, [], [], 0]);
  });

  it("applies valid deltas, ignores its own echoes and stale versions", () => {
    const { store, send } = setup();
    send({ v: 1, from: "x", paths: { counter: { k: "C", p: [["x", 2, 5]] } } });
    send({ v: 1, from: "x", paths: { counter: { k: "C", p: [["x", 1, 99]] } } });
    send({ v: 1, from: "me", paths: { counter: { k: "C", p: [["me", 9, 1000]] } } });
    store.flush();
    expect(store.getState().counter).toBe(5);
  });
});

describe("real BroadcastChannel transport", () => {
  it("syncs two replicas through BroadcastChannel", async () => {
    const { broadcastChannelTransport } = await import("../src/index");
    const name = `si-test-${Math.random()}`;
    const ta = broadcastChannelTransport(name);
    const tb = broadcastChannelTransport(name);
    const sa = createStore<Record<string, unknown>>({ counter: 0, tags: [] }, rules, {
      mode: "ci",
      schedule: () => undefined,
    });
    const sb = createStore<Record<string, unknown>>({ counter: 0, tags: [] }, rules, {
      mode: "ci",
      schedule: () => undefined,
    });
    const a = createReplica(sa, { id: "a", transport: ta, paths: ["counter", "tags"] });
    const b = createReplica(sb, { id: "b", transport: tb, paths: ["counter", "tags"] });
    a.update("counter", 3);
    b.update("counter", 4);
    b.update("tags", ["x"]);
    for (let i = 0; i < 50; i++) {
      sa.flush();
      sb.flush();
      if (sa.getState().counter === 7 && sb.getState().counter === 7) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(sa.getState()).toEqual({ counter: 7, tags: ["x"] });
    expect(sb.getState()).toEqual({ counter: 7, tags: ["x"] });
    a.close();
    b.close();
    ta.close();
    tb.close();
  });
});

describe("malformed patch trees from a peer", () => {
  it("are refused, and the path keeps working", () => {
    const store = createStore<Record<string, unknown>>({ doc: {} }, rules, {
      mode: "ci",
      schedule: () => undefined,
    });
    let deliver: (m: unknown) => void = () => undefined;
    const reasons: string[] = [];
    createReplica(store, {
      id: "me",
      now: () => 1_000_000,
      paths: ["doc"],
      transport: {
        post: () => undefined,
        subscribe: (fn) => {
          deliver = fn;
          return () => undefined;
        },
      },
      onInvalid: (r) => reasons.push(r),
    });
    const entry = (node: unknown, c: number) => ({
      v: 1,
      from: "x",
      paths: { doc: { k: "G", e: [[999_000, c, "x", node]] } },
    });
    deliver(entry({ $m: null }, 0));
    deliver(entry({ $m: { a: { $d: 2 } } }, 1));
    deliver(entry({ $r: 1, $d: 1 }, 2));
    let deep: unknown = { $r: 1 };
    for (let i = 0; i < 100; i++) deep = { $m: { a: deep } };
    deliver(entry(deep, 3));
    deliver(entry({ $m: { title: { $r: "ok" } } }, 4));
    store.flush();
    expect(reasons).toHaveLength(4);
    expect(store.getState().doc).toEqual({ title: "ok" });
  });
});
