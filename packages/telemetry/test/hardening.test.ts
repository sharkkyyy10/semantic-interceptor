import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBatcher, type InvalidBatch, memoryTransport, mergePayloads, type Payload } from "../src/index";

const rules = {
  telemetry: [
    {
      event: "scroll",
      fold: { count: "count", depth: "max", dwell: "tdigest", user: "hll", tags: "setUnion" },
    },
  ],
} as const;
const quiet = { document: null, setInterval: () => 0, clearInterval: () => undefined } as const;

describe("transport failures never reach the caller", () => {
  it("a transport that throws synchronously is counted and reported, track() does not throw", () => {
    const errors: unknown[] = [];
    const b = createBatcher(rules, {
      mode: "ci",
      maxEvents: 2,
      ...quiet,
      transport: {
        send() {
          throw new Error("no network");
        },
      },
      onError: (e) => errors.push(e),
    });
    expect(() => {
      for (let i = 0; i < 5; i++) b.track({ type: "scroll", depth: i });
    }).not.toThrow();
    expect(b.stats.failed).toBe(2);
    expect(errors).toHaveLength(2);
  });

  it("a rejected send is counted, and a throwing onError is ignored", async () => {
    const b = createBatcher(rules, {
      mode: "ci",
      ...quiet,
      transport: { send: () => Promise.reject(new Error("503")) },
      onError: () => {
        throw new Error("handler bug");
      },
    });
    b.track({ type: "scroll", depth: 1 });
    expect(() => b.flush()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.stats.failed).toBe(1);
  });
});

describe("mergePayloads on untrusted input", () => {
  const good = (() => {
    const t = memoryTransport();
    const b = createBatcher(rules, { mode: "ci", transport: t, ...quiet });
    for (let i = 0; i < 50; i++)
      b.track({ type: "scroll", depth: i, dwell: i * 3, user: `u${i % 7}`, tags: [`t${i % 3}`] });
    b.flush();
    return JSON.parse(t.sent[0] as string) as Payload;
  })();
  const compiled = createBatcher(rules, { mode: "ci", transport: memoryTransport(), ...quiet }).rules;

  it("never throws on arbitrary JSON, and still merges the valid payloads", () => {
    fc.assert(
      fc.property(fc.array(fc.jsonValue({ maxDepth: 5 }), { maxLength: 6 }), (junk) => {
        const invalid: InvalidBatch[] = [];
        const out = mergePayloads(compiled, [...junk, good], { onInvalid: (i) => invalid.push(i) });
        const s = out.get(JSON.stringify(["scroll"]));
        expect(s?.n).toBeGreaterThanOrEqual(50);
      }),
      { numRuns: 1000 },
    );
  });

  it("skips a batch whole when one field is malformed, and says why", () => {
    const bad = structuredClone(good) as Payload & { batches: Array<{ fields: Record<string, unknown> }> };
    (bad.batches[0] as { fields: Record<string, unknown> }).fields.user = { p: 12, s: [-1] };
    const invalid: InvalidBatch[] = [];
    const out = mergePayloads(compiled, [bad, good], { onInvalid: (i) => invalid.push(i) });
    expect(out.get(JSON.stringify(["scroll"]))?.n).toBe(50);
    expect(invalid).toEqual([{ payload: 0, batch: 0, reason: expect.stringMatching(/^user: hll/) }]);
  });

  it("rejects wrong carriers for built-in operators", () => {
    const mk = (fields: Record<string, unknown>) => ({
      v: 1,
      t0: 0,
      t1: 0,
      raw: [],
      batches: [{ event: "scroll", n: 1, fields }],
    });
    const invalid: string[] = [];
    mergePayloads(
      compiled,
      [
        mk({ count: -1 }),
        mk({ count: 1.5 }),
        mk({ depth: "9" }),
        mk({ tags: [{}] }),
        mk({ count: { $num: "NaN" } }),
      ],
      { onInvalid: (i) => invalid.push(i.reason) },
    );
    expect(invalid).toHaveLength(5);
  });
});

describe("untrusted values in track()", () => {
  it("drops values that cannot travel as JSON instead of throwing or losing the flush", () => {
    const t = memoryTransport();
    const b = createBatcher(
      {
        telemetry: [
          {
            event: "e",
            fold: { count: "count", v: "max", tags: "listConcat" },
            by: (ev) =>
              ev.k === "boom"
                ? (() => {
                    throw new Error("key");
                  })()
                : String(ev.k ?? ""),
          },
        ],
      },
      { mode: "ci", transport: t, document: null, setInterval: () => 0, clearInterval: () => undefined },
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => {
      b.track({ type: "e", v: Number.NaN, tags: 1n });
      b.track({ type: "e", v: 3, tags: cyclic });
      b.track({ type: "other", payload: 2n });
      b.track({ type: "e", k: "boom", v: 9 });
      b.track({ type: "e", v: 4, tags: "ok" });
    }).not.toThrow();
    const p = b.flush();
    expect(p).not.toBeNull();
    expect(b.stats.dropped).toBe(5);
    expect(t.sent).toHaveLength(1);
    const s = [
      ...mergePayloads(
        b.rules,
        t.sent.map((x) => JSON.parse(x)),
      ).values(),
    ];
    // Three "e" events are counted: the one whose key function threw was dropped whole.
    expect(s.reduce((a, x) => a + x.n, 0)).toBe(3);
  });
});

describe("mismatched or extreme sketches in payloads", () => {
  const compiled = createBatcher(
    { telemetry: [{ event: "e", fold: { u: "hll", d: "tdigest", count: "count" } }] },
    { mode: "ci", transport: memoryTransport(), ...quiet },
  ).rules;
  const mk = (fields: Record<string, unknown>, n = 1) => ({
    v: 1,
    t0: 0,
    t1: 0,
    raw: [],
    batches: [{ event: "e", n, fields }],
  });

  it("rejects a sketch with another precision or delta instead of crashing the merge", () => {
    const invalid: string[] = [];
    const out = mergePayloads(
      compiled,
      [
        mk({ u: { p: 12, s: [] } }),
        mk({ u: { p: 4, s: [] } }),
        mk({ d: { d: 100, n: 1, lo: 1, hi: 1, c: [1, 1] } }),
        mk({ d: { d: 50, n: 1, lo: 2, hi: 2, c: [2, 1] } }),
        mk({ d: { d: 1e308, n: 1, lo: 2, hi: 2, c: [2, 1] } }),
      ],
      { onInvalid: (i) => invalid.push(i.reason) },
    );
    expect(out.get(JSON.stringify(["e"]))?.n).toBe(2);
    expect(invalid).toHaveLength(3);
  });

  it("rejects counts beyond safe integers", () => {
    const invalid: string[] = [];
    mergePayloads(
      compiled,
      [mk({ count: 1e308 }), mk({}, 1e308), mk({ d: { d: 100, n: 1e308, lo: 1, hi: 1, c: [1, 1e308] } })],
      {
        onInvalid: (i) => invalid.push(i.reason),
      },
    );
    expect(invalid).toHaveLength(3);
  });
});

describe("ingestion limits", () => {
  it("rejects a payload with too many batches, whole", () => {
    const compiled = createBatcher(
      { telemetry: [{ event: "e", fold: { count: "count" } }] },
      { mode: "ci", transport: memoryTransport(), ...quiet },
    ).rules;
    const batches = Array.from({ length: 11 }, () => ({ event: "e", n: 1, fields: { count: 1 } }));
    const invalid: string[] = [];
    const out = mergePayloads(compiled, [{ v: 1, t0: 0, t1: 0, raw: [], batches }], {
      maxBatchesPerPayload: 10,
      onInvalid: (i) => invalid.push(i.reason),
    });
    expect(out.size).toBe(0);
    expect(invalid).toEqual(["more than 10 batches"]);
  });
});
