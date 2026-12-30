import { createStore } from "@semantic-interceptor/state";
import { afterEach, describe, expect, it } from "vitest";
import { createReplica, Hlc, LIMITS } from "../src/index";

const rules = {
  state: [
    { path: "counter", op: "sum" as const },
    { path: "log", op: "listConcat" as const },
    { path: "cursor", op: "last" as const },
  ],
};
const saved = { ...LIMITS };
afterEach(() => Object.assign(LIMITS, saved));

function victim() {
  const store = createStore<Record<string, unknown>>({ counter: 0, log: [], cursor: 0 }, rules, {
    mode: "ci",
    schedule: () => undefined,
  });
  const reasons: string[] = [];
  let deliver: (m: unknown) => void = () => undefined;
  const sent: unknown[] = [];
  const r = createReplica(store, {
    id: "A",
    now: () => 1_000_000,
    transport: {
      post: (m) => sent.push(m),
      subscribe: (fn) => {
        deliver = fn;
        return () => undefined;
      },
    },
    onInvalid: (x) => reasons.push(x),
  });
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  return { store, r, reasons, sent, send: (m: unknown) => deliver(m), notified: () => notified };
}

describe("sync hardening", () => {
  it("refuses clock counters that could overflow, and the clock carries instead of overflowing", () => {
    const v = victim();
    v.send({
      v: 1,
      from: "evil",
      paths: { log: { k: "G", e: [[1_000_000, Number.MAX_SAFE_INTEGER, "evil", ["x"]]] } },
    });
    expect(v.reasons).toHaveLength(1);
    const clock = new Hlc("A", () => 1000);
    clock.observe([1000, 2 ** 31, "B"]);
    const s = clock.tick();
    expect(s[0]).toBe(1001);
    expect(Number.isSafeInteger(s[1])).toBe(true);
  });

  it("ignores peers speaking for this replica: its own contribution, stamps and register entries", () => {
    const v = victim();
    v.r.update("counter", 5);
    v.send({
      v: 1,
      from: "evil",
      paths: {
        counter: {
          k: "C",
          p: [
            ["A", 2 ** 31, 999],
            ["evil", 1, 1],
          ],
        },
      },
    });
    v.send({ v: 1, from: "evil", paths: { log: { k: "G", e: [[1_000_000, 50, "A", ["forged"]]] } } });
    v.send({ v: 1, from: "evil", paths: { cursor: { k: "R", e: [1_000_000, 99, "A", [7]] } } });
    v.store.flush();
    expect(v.store.getState()).toMatchObject({ counter: 6, log: [], cursor: 0 });
    v.r.update("counter", 1);
    v.store.flush();
    expect(v.store.getState().counter).toBe(7);
  });

  it("rejects an over-limit delta whole, leaving state untouched", () => {
    LIMITS.maxReplicas = 3;
    const v = victim();
    v.send({ v: 1, from: "b", paths: { counter: { k: "C", p: [["b", 1, 1]] } } });
    v.send({
      v: 1,
      from: "c",
      paths: {
        counter: {
          k: "C",
          p: [
            ["c", 1, 10],
            ["d", 1, 100],
          ],
        },
      },
    });
    v.store.flush();
    expect(v.store.getState().counter).toBe(1);
    expect(v.reasons.some((r) => r.includes("too many replicas"))).toBe(true);
  });

  it("refuses local growth peers would reject", () => {
    LIMITS.maxLogEntries = 2;
    const v = victim();
    v.r.update("log", "a");
    v.r.update("log", "b");
    expect(() => v.r.update("log", "c")).toThrow(RangeError);
    v.r.sync();
    expect(JSON.stringify(v.sent.at(-1))).toContain('"k":"G"');
  });

  it("rejects sparse arrays instead of skipping their holes", () => {
    const v = victim();
    v.send({ v: 1, from: "b", paths: { counter: { k: "C", p: Object.assign([], { length: 1 }) } } });
    v.send({ v: 1, from: "b", paths: { log: { k: "G", e: Object.assign([], { length: 2 }) } } });
    expect(v.reasons).toHaveLength(2);
  });

  it("does nothing for duplicate or stale deltas: no notification, no clock movement", () => {
    const v = victim();
    const msg = {
      v: 1,
      from: "b",
      paths: { log: { k: "G", e: [[999_000, 0, "b", ["x"]]] }, counter: { k: "C", p: [["b", 2, 3]] } },
    };
    v.send(msg);
    v.store.flush();
    const after = v.notified();
    for (let i = 0; i < 5; i++) v.send(msg);
    v.send({ v: 1, from: "b", paths: { counter: { k: "C", p: [["b", 1, 1]] } } });
    v.store.flush();
    expect(v.notified()).toBe(after);
    expect(v.store.getState()).toMatchObject({ counter: 3, log: ["x"] });
  });
});
