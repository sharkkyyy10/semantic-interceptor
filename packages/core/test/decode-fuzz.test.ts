import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  hllAdd,
  hllDecode,
  hllEmpty,
  hllEncode,
  type Json,
  mean,
  tdAdd,
  tdDecode,
  tdEmpty,
  tdEncode,
} from "../src/index";

const anyJson = fc.jsonValue({ maxDepth: 4 }) as fc.Arbitrary<Json>;
/** Decoders face untrusted input: they either return a value or throw TypeError, nothing else. */
const onlyTypeErrors = (decode: (j: Json) => unknown) => (j: Json) => {
  try {
    decode(j);
  } catch (e) {
    expect(e).toBeInstanceOf(TypeError);
  }
};

describe("strict decoders", () => {
  it("hllDecode rejects garbage with TypeError only", () => {
    fc.assert(fc.property(anyJson, onlyTypeErrors(hllDecode)), { numRuns: 2000 });
    fc.assert(
      fc.property(
        fc.record({
          p: fc.integer({ min: -2, max: 20 }),
          s: fc.array(fc.integer({ min: -100, max: 1 << 22 })),
        }),
        (j) => onlyTypeErrors(hllDecode)(j),
      ),
      { numRuns: 2000 },
    );
  });

  it("hllDecode rejects specific malformed sketches", () => {
    expect(() => hllDecode({ p: 3, s: [] })).toThrow(TypeError);
    expect(() => hllDecode({ p: 12, s: [64 * 4096 + 1] })).toThrow(/out of range/);
    expect(() => hllDecode({ p: 12, s: [64 + 60] })).toThrow(/out of range/);
    expect(() => hllDecode({ p: 12, d: "AAAA" })).toThrow(/register count/);
    expect(() => hllDecode({ p: 12, s: [], d: "" })).toThrow(/exactly one/);
  });

  it("tdDecode rejects garbage with TypeError only, and inconsistent digests", () => {
    fc.assert(fc.property(anyJson, onlyTypeErrors(tdDecode)), { numRuns: 2000 });
    expect(() => tdDecode({ d: 100, n: 5, lo: 0, hi: 1, c: [0.5, 2] })).toThrow(/sum to n/);
    expect(() => tdDecode({ d: 100, n: 2, lo: 0, hi: 1, c: [0.9, 1, 0.1, 1] })).toThrow(/order/);
    expect(() => tdDecode({ d: 100, n: 1, lo: 0, hi: 1, c: [5, 1] })).toThrow(/range/);
    expect(() => tdDecode({ d: 100, n: 1, lo: 0, hi: 1, c: [0.5, -1] })).toThrow(/centroid/);
  });

  it("mean.decode rejects garbage with TypeError only", () => {
    fc.assert(
      fc.property(
        anyJson,
        onlyTypeErrors((j) => mean.decode?.(j)),
      ),
      { numRuns: 2000 },
    );
  });

  it("still round-trips everything the encoders produce", () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ noNaN: true, min: -1e9, max: 1e9 }), { maxLength: 300 }),
        fc.array(fc.string(), { maxLength: 300 }),
        (xs, ids) => {
          const d = tdAdd(tdEmpty(), xs);
          expect(tdDecode(JSON.parse(JSON.stringify(tdEncode(d))))).toEqual(d);
          const h = hllAdd(hllEmpty(), ids);
          expect(hllDecode(JSON.parse(JSON.stringify(hllEncode(h)))).reg).toEqual(h.reg);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("extreme values stay finite", () => {
  it("merging digests with means near the float limits keeps every centroid finite", async () => {
    const { tdMerge } = await import("../src/index");
    const a = tdAdd(tdEmpty(), [-1e308, -1e308, 1e308]);
    const b = tdAdd(tdEmpty(), [1e308, -1e308]);
    const m = tdMerge(a, b);
    expect(m.means.every((x) => Number.isFinite(x))).toBe(true);
    expect(m.n).toBe(5);
  });
});
