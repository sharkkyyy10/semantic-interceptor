import fc from "fast-check";
import { liftPatch, type Maybe, type PatchNode, type SetItem } from "../src/index";

export const RUNS = 1000;

export const intArb = fc.integer({ min: -1_000_000_000, max: 1_000_000_000 });
export const jsonArb = fc.jsonValue({ maxDepth: 3 }).map((v) => JSON.parse(JSON.stringify(v)) as unknown);
export const maybeArb: fc.Arbitrary<Maybe<unknown>> = fc.oneof(
  fc.constant([] as const),
  jsonArb.map((v) => [v] as const),
);
export const setArb: fc.Arbitrary<readonly SetItem[]> = fc
  .array(fc.oneof(fc.integer({ min: -50, max: 50 }), fc.string({ maxLength: 3 })), { maxLength: 8 })
  .map((xs) => {
    const u = [...new Set(xs)];
    const nums = u.filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
    const strs = u.filter((x): x is string => typeof x === "string").sort();
    return [...nums, ...strs];
  });
export const patchArb: fc.Arbitrary<PatchNode> = fc.oneof(
  { weight: 1, arbitrary: fc.constant({ $k: 1 } as PatchNode) },
  { weight: 6, arbitrary: jsonArb.map(liftPatch) },
);
