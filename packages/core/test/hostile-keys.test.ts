import { describe, expect, it } from "vitest";
import { applyPatch, composePatch, liftPatch, mapMerge, setUnion, sum } from "../src/index";

const hostile = ["__proto__", "valueOf", "constructor", "toString", "hasOwnProperty"];

describe("keys that name Object.prototype members are plain data", () => {
  it.each(hostile)("patch with key %s", (k) => {
    const p = JSON.parse(`{"${k}": {"": 0}, "ok": 1}`) as unknown;
    const out = applyPatch({}, liftPatch(p)) as Record<string, unknown>;
    expect(Object.hasOwn(out, k)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, k)?.value).toEqual({ "": 0 });
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    const c = composePatch(liftPatch({}), liftPatch(p));
    expect(applyPatch({}, c)).toEqual(out);
    const del = applyPatch(out, liftPatch(JSON.parse(`{"${k}": null}`)));
    expect(Object.hasOwn(del as object, k)).toBe(false);
  });

  it.each(hostile)("mapMerge with key %s", (k) => {
    const a = JSON.parse(`{"${k}": [1]}`) as Record<string, readonly (string | number)[]>;
    const b = JSON.parse(`{"${k}": [2]}`) as Record<string, readonly (string | number)[]>;
    const m = mapMerge(setUnion).combine(a, b);
    expect(Object.getOwnPropertyDescriptor(m, k)?.value).toEqual([1, 2]);
    const s = mapMerge(sum).act?.({}, JSON.parse(`{"${k}": 3}`)) as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(s, k)?.value).toBe(3);
  });

  it("never pollutes Object.prototype", () => {
    applyPatch({}, liftPatch(JSON.parse('{"__proto__": {"polluted": true}}')));
    mapMerge(sum).combine({}, JSON.parse('{"__proto__": 1}'));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
