import { describe, expect, it } from "vitest";
import { applyPatch, composePatch, liftPatch, patch } from "../src/index";

// RFC 7396, Appendix A.
const vectors: Array<[unknown, unknown, unknown]> = [
  [{ a: "b" }, { a: "c" }, { a: "c" }],
  [{ a: "b" }, { b: "c" }, { a: "b", b: "c" }],
  [{ a: "b" }, { a: null }, {}],
  [{ a: "b", b: "c" }, { a: null }, { b: "c" }],
  [{ a: ["b"] }, { a: "c" }, { a: "c" }],
  [{ a: "c" }, { a: ["b"] }, { a: ["b"] }],
  [{ a: { b: "c" } }, { a: { b: "d", c: null } }, { a: { b: "d" } }],
  [{ a: [{ b: "c" }] }, { a: [1] }, { a: [1] }],
  [
    ["a", "b"],
    ["c", "d"],
    ["c", "d"],
  ],
  [{ a: "b" }, ["c"], ["c"]],
  [{ a: "foo" }, null, null],
  [{ a: "foo" }, "bar", "bar"],
  [{ e: null }, { a: 1 }, { e: null, a: 1 }],
  [[1, 2], { a: "b", c: null }, { a: "b" }],
  [{}, { a: { bb: { ccc: null } } }, { a: { bb: {} } }],
];

describe("JSON merge patch", () => {
  it.each(vectors)("RFC 7396 vector %#", (target, p, expected) => {
    expect(applyPatch(target, liftPatch(p))).toEqual(expected);
  });

  it("composes patches that plain merge patches cannot express", () => {
    const c = composePatch(liftPatch(5), liftPatch({ a: 1 }));
    expect(applyPatch({ z: 9 }, c)).toEqual({ a: 1 });
  });

  it("deletes then re-adds a key as a replacement", () => {
    const c = composePatch(liftPatch({ a: null }), liftPatch({ a: { b: 1 } }));
    expect(applyPatch({ a: { x: 1 } }, c)).toEqual({ a: { b: 1 } });
  });

  it("treats the identity as a no-op, unlike an empty merge patch", () => {
    expect(applyPatch(5, patch.identity)).toBe(5);
    expect(applyPatch(5, liftPatch({}))).toEqual({});
  });

  it("never mutates its input", () => {
    const target = { a: { b: 1 } };
    applyPatch(target, liftPatch({ a: { b: 2, c: 3 } }));
    expect(target).toEqual({ a: { b: 1 } });
  });
});
