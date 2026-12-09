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
