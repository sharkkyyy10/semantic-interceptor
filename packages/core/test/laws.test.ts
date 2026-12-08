import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  actOn,
  checkLaws,
  count,
  first,
  last,
  listConcat,
  mapMerge,
  max,
  mean,
  min,
  type Operator,
  opEq,
  patch,
  setUnion,
  sum,
} from "../src/index";
import { intArb, jsonArb, maybeArb, patchArb, RUNS, setArb } from "./arbitraries";

/** Run every declared law of `op` with fast-check. */
function fcLaws<T>(op: Operator<T, unknown>, arb: fc.Arbitrary<T>, stateArb?: fc.Arbitrary<unknown>): void {
  const eq = (a: T, b: T) => opEq(op, a, b);
  const c = (a: T, b: T) => op.combine(a, b);
  fc.assert(
    fc.property(arb, arb, arb, (a, b, d) => eq(c(c(a, b), d), c(a, c(b, d)))),
    { numRuns: RUNS },
  );
  fc.assert(
    fc.property(arb, (a) => eq(c(op.identity, a), a) && eq(c(a, op.identity), a)),
    { numRuns: RUNS },
  );
  if (op.props.comm)
    fc.assert(
      fc.property(arb, arb, (a, b) => eq(c(a, b), c(b, a))),
      { numRuns: RUNS },
    );
  if (op.props.idem)
    fc.assert(
      fc.property(arb, (a) => eq(c(a, a), a)),
      { numRuns: RUNS },
    );
  if (op.act && stateArb) {
    fc.assert(
      fc.property(stateArb, arb, arb, (s, a, b) => {
        expect(actOn(op, actOn(op, s, a), b)).toEqual(actOn(op, s, c(a, b)));
      }),
      { numRuns: RUNS },
    );
  }
}

describe("operator laws (fast-check, 1,000 runs each)", () => {
  it("sum", () => fcLaws(sum, intArb));
  it("count", () => fcLaws(count, fc.nat()));
  it("min", () => fcLaws(min, intArb));
  it("max", () => fcLaws(max, intArb));
  it("last", () => fcLaws(last, maybeArb, jsonArb));
  it("first", () => fcLaws(first, maybeArb, fc.option(jsonArb, { nil: undefined })));
  it("setUnion", () => fcLaws(setUnion, setArb, setArb));
  it("listConcat", () => fcLaws(listConcat, fc.array(jsonArb, { maxLength: 4 }), fc.array(jsonArb)));
  it("mean", () => fcLaws(mean, fc.record({ sum: intArb, count: fc.nat() })));
  it("mapMerge(sum)", () => fcLaws(mapMerge(sum), fc.dictionary(fc.constantFrom("a", "b", "c"), intArb)));
  it("mapMerge(setUnion)", () =>
    fcLaws(
      mapMerge(setUnion),
      fc.dictionary(fc.constantFrom("a", "b", "c"), setArb),
      fc.dictionary(fc.constantFrom("a", "b", "x"), setArb),
    ));
  it("patch", () => fcLaws(patch, patchArb, jsonArb));
});

describe("runtime law checker", () => {
  const ops = [sum, count, min, max, last, first, setUnion, listConcat, mean, mapMerge(max), patch];
  it.each(ops.map((o) => [o.name, o] as const))("%s passes its declared laws", (_n, op) => {
    const report = checkLaws(op as Operator<unknown, unknown>, { runs: 1000 });
    expect(report.results.filter((r) => !r.ok)).toEqual([]);
  });

  it("catches subtraction declared associative", () => {
    const sub: Operator<number, number> = { ...sum, name: "sub", combine: (a, b) => a - b };
    const report = checkLaws(sub);
    expect(report.ok).toBe(false);
    expect(report.results.find((r) => r.law === "associativity")?.ok).toBe(false);
  });

  it("catches last declared commutative", () => {
    const report = checkLaws({ ...last, name: "badLast", props: { assoc: true, comm: true } });
    expect(report.results.find((r) => r.law === "commutativity")?.ok).toBe(false);
  });

  it("catches sum declared idempotent", () => {
    const report = checkLaws({ ...sum, name: "badSum", props: { assoc: true, comm: true, idem: true } });
    expect(report.results.find((r) => r.law === "idempotence")?.ok).toBe(false);
  });

  it("catches a wrong identity", () => {
    const report = checkLaws({ ...max, name: "badMax", identity: 0 });
    expect(report.results.find((r) => r.law === "identity")?.ok).toBe(false);
  });

  it("catches an action that disagrees with combine", () => {
    const report = checkLaws({ ...listConcat, name: "badList", act: (s, v) => [...v, ...(s as unknown[])] });
    expect(report.results.find((r) => r.law === "action")?.ok).toBe(false);
  });

  it("is deterministic for a seed", () => {
    const sub: Operator<number, number> = { ...sum, name: "sub", combine: (a, b) => a - b };
    expect(checkLaws(sub, { seed: 7 })).toEqual(checkLaws(sub, { seed: 7 }));
  });
});
