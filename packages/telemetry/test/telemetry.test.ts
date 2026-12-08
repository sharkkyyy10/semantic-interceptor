import { hllEstimate, mulberry32, type TDigest, tdQuantile } from "@semantic-interceptor/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  beaconTransport,
  createBatcher,
  finalizeSummary,
  memoryTransport,
  mergePayloads,
  type Payload,
  type TelemetryEvent,
} from "../src/index";

const rules = {
  telemetry: [
    {
      event: "scroll",
      fold: { count: "count", depth: "max", dwell: "tdigest", px: "sum", speed: "mean", user: "hll" },
      flushMs: 5000,
    },
    {
      event: "click",
      fold: { count: "count" },
      flushMs: 1000,
      by: (e: Readonly<Record<string, unknown>>) => String(e.target),
    },
  ],
} as const;

function fakeDoc() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    visibilityState: "visible",
    addEventListener(t: string, fn: () => void) {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t)?.add(fn);
    },
    removeEventListener(t: string, fn: () => void) {
      listeners.get(t)?.delete(fn);
    },
    fire(t: string) {
      for (const fn of listeners.get(t) ?? []) fn();
    },
  };
}

function fakeInterval() {
  const fns = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  return {
    setInterval: (fn: () => void, ms: number) => {
      id += 1;
      fns.set(id, { fn, ms });
      return id;
    },
    clearInterval: (h: unknown) => {
      fns.delete(h as number);
    },
    tick() {
      for (const { fn } of fns.values()) fn();
    },
    periods: () => [...fns.values()].map((f) => f.ms),
  };
}

const setup = (maxEvents = 500) => {
  const transport = memoryTransport();
  const timers = fakeInterval();
  const doc = fakeDoc();
  const b = createBatcher(rules, { transport, mode: "ci", maxEvents, document: doc, ...timers });
  return { b, transport, timers, doc };
};

const scroll = (i: number): TelemetryEvent => ({
  type: "scroll",
  depth: i % 97,
  dwell: (i * 37) % 1000,
  px: i,
  speed: i % 10,
  user: `u${i % 300}`,
});

describe("telemetry batcher", () => {
  it("folds events into exact counts, sums, maxima and means", () => {
    const { b, transport } = setup(10_000);
    for (let i = 0; i < 1000; i++) b.track(scroll(i));
    const p = b.flush();
    expect(p?.batches).toHaveLength(1);
    const s = mergePayloads(
      b.rules,
      transport.sent.map((x) => JSON.parse(x) as Payload),
    );
    const summary = finalizeSummary(b.rules, [...s.values()][0] as never);
    expect(summary.count).toBe(1000);
    expect(summary.depth).toBe(96);
    expect(summary.px).toBe((999 * 1000) / 2);
    expect(summary.speed).toBeCloseTo(4.5, 10);
    // HyperLogLog is an estimate: linear counting is within a fraction of a percent at this size.
    expect(Math.abs((summary.user as number) - 300) / 300).toBeLessThan(0.02);
  });

  it("flushes on the interval (the shortest rule period)", () => {
    const { b, transport, timers } = setup();
    expect(timers.periods()).toEqual([1000]);
    b.track({ type: "click", target: "buy" });
    timers.tick();
    expect(transport.sent).toHaveLength(1);
    expect(b.stats.byReason.interval).toBe(1);
    timers.tick();
    expect(transport.sent).toHaveLength(1);
  });

  it("flushes when the buffer is full", () => {
    const { b, transport } = setup(100);
    for (let i = 0; i < 250; i++) b.track(scroll(i));
    expect(transport.sent).toHaveLength(2);
    expect(b.stats.byReason.size).toBe(2);
    expect(b.pending).toBe(50);
  });

  it("flushes when the page becomes hidden or is unloaded", () => {
    const { b, transport, doc } = setup();
    b.track(scroll(1));
    doc.fire("visibilitychange");
    expect(transport.sent).toHaveLength(0);
    doc.visibilityState = "hidden";
    doc.fire("visibilitychange");
    expect(transport.sent).toHaveLength(1);
    b.track(scroll(2));
    doc.visibilityState = "visible";
    doc.fire("pagehide");
    expect(transport.sent).toHaveLength(2);
  });

  it("groups by key and passes uncovered events through unchanged", () => {
    const { b } = setup();
    b.track({ type: "click", target: "a" });
    b.track({ type: "click", target: "b" });
    b.track({ type: "click", target: "a" });
    b.track({ type: "pageview", path: "/x" });
    const p = b.flush();
    expect(p?.batches.map((x) => [x.key, x.n])).toEqual([
      ["a", 2],
      ["b", 1],
    ]);
    expect(p?.raw).toEqual([{ type: "pageview", path: "/x" }]);
  });

  it("does nothing when there is nothing to send, and stops after dispose", () => {
    const { b, transport, timers, doc } = setup();
    expect(b.flush()).toBeNull();
    b.dispose();
    b.track(scroll(1));
    timers.tick();
    doc.fire("pagehide");
    expect(transport.sent).toHaveLength(0);
    expect(timers.periods()).toEqual([]);
  });

  it("gives the same summary however the stream is split across flushes", () => {
    fc.assert(
      fc.property(fc.array(fc.nat({ max: 400 }), { minLength: 1, maxLength: 8 }), (cuts) => {
        const events = Array.from({ length: 400 }, (_, i) => scroll(i));
        const whole = setup(10_000);
        for (const e of events) whole.b.track(e);
        whole.b.flush();
        const parts = setup(10_000);
        const at = new Set(cuts);
        events.forEach((e, i) => {
          if (at.has(i)) parts.b.flush();
          parts.b.track(e);
        });
        parts.b.flush();
        const sum = (t: ReturnType<typeof memoryTransport>) =>
          [
            ...mergePayloads(
              whole.b.rules,
              t.sent.map((x) => JSON.parse(x) as Payload),
            ).values(),
          ][0];
        const a = sum(whole.transport);
        const c = sum(parts.transport);
        expect(c?.n).toBe(a?.n);
        for (const f of ["count", "depth", "px", "speed"]) expect(c?.values.get(f)).toEqual(a?.values.get(f));
        expect(hllEstimate(c?.values.get("user") as never)).toBe(hllEstimate(a?.values.get("user") as never));
        const qa = tdQuantile(a?.values.get("dwell") as TDigest, 0.99);
        const qc = tdQuantile(c?.values.get("dwell") as TDigest, 0.99);
        expect(Math.abs(qa - qc)).toBeLessThan(15);
      }),
      { numRuns: 100 },
    );
  });

  it("serialises sketches compactly", () => {
    const { b } = setup(200_000);
    const r = mulberry32(1);
    for (let i = 0; i < 100_000; i++) b.track({ type: "scroll", dwell: r() * 1000, user: `u${i}` });
    const body = JSON.stringify(b.flush());
    expect(body.length).toBeLessThan(8000);
  });
});

describe("beacon transport", () => {
  it("uses sendBeacon when available", () => {
    const beacons: string[] = [];
    const t = beaconTransport("/t", {
      navigator: {
        sendBeacon: (url) => {
          beacons.push(url);
          return true;
        },
      },
      fetch: () => Promise.reject(new Error("should not fetch")),
    });
    t.send("{}");
    expect(beacons).toEqual(["/t"]);
  });

  it("falls back to fetch with keepalive when sendBeacon is missing or refuses", async () => {
    const inits: RequestInit[] = [];
    const fetch = (_: string, init: RequestInit) => {
      inits.push(init);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    await beaconTransport("/t", { fetch }).send("{}");
    await beaconTransport("/t", { navigator: { sendBeacon: () => false }, fetch }).send("{}");
    expect(inits.map((i) => [i.method, i.keepalive])).toEqual([
      ["POST", true],
      ["POST", true],
    ]);
  });
});
