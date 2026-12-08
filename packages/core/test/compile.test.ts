import { describe, expect, it } from "vitest";
import {
  compile,
  compileMatch,
  defineRules,
  LawViolationError,
  type Operator,
  RuleError,
  resolveOp,
  sum,
} from "../src/index";

const split = (res: unknown, ids: readonly string[]) =>
  (res as Array<{ id: string }>).filter((i) => ids.includes(String(i.id)));

describe("compile", () => {
  it("compiles the example rules file from the specification", () => {
    const rules = defineRules({
      fetch: [
        {
          match: "GET /api/items",
          key: (u: URL) => (u.searchParams.get("ids") ? "items-batch" : u.href),
          batch: { param: "ids", op: "setUnion", windowMs: 8, split },
        },
      ],
      telemetry: [{ event: "scroll", fold: { count: "count", depth: "max" }, flushMs: 5000 }],
      state: [
        { path: "cursor", op: "last" },
        { path: "selection", op: "setUnion" },
        { path: "counter", op: "sum" },
      ],
    });
    const c = compile(rules, { mode: "ci" });
    expect(c.fetch[0]?.batch?.op.name).toBe("setUnion");
    expect(c.fetch[0]?.dedupe).toBe(true);
    expect(c.telemetry[0]?.fields.map(([f, op]) => `${f}:${op.name}`)).toEqual(["count:count", "depth:max"]);
    expect(c.state.map((s) => s.op.name)).toEqual(["last", "setUnion", "sum"]);
  });

  it("refuses an operator whose declared laws fail", () => {
    const sub: Operator<number, number> = { ...sum, name: "sub", combine: (a, b) => a - b };
    expect(() => compile({ state: [{ path: "x", op: sub }] }, { mode: "dev" })).toThrow(LawViolationError);
    expect(() => compile({ state: [{ path: "x", op: sub }] }, { mode: "ci" })).toThrow(LawViolationError);
  });

  it("skips the startup law check in production", () => {
    const sub: Operator<number, number> = { ...sum, name: "sub2", combine: (a, b) => a - b };
    expect(() => compile({ state: [{ path: "x", op: sub }] }, { mode: "prod" })).not.toThrow();
  });

  it("refuses a batch operator that is not commutative and idempotent", () => {
    const rules = {
      fetch: [{ match: "GET /a", batch: { param: "ids", op: "listConcat" as const, windowMs: 5, split } }],
    };
    expect(() => compile(rules, { mode: "ci" })).toThrow(RuleError);
  });

  it("never merges a non-idempotent method without an explicit, idempotent rule", () => {
    expect(() => compile({ fetch: [{ match: "POST /a" }] }, { mode: "ci" })).toThrow(/not idempotent/);
    expect(() => compile({ fetch: [{ match: "POST /a", allowUnsafe: true }] }, { mode: "ci" })).toThrow(
      /declared idempotent/,
    );
    const ok = compile(
      {
        fetch: [
          {
            match: "POST /a",
            allowUnsafe: true,
            batch: { param: "ids", op: "setUnion", windowMs: 5, split },
          },
        ],
      },
      { mode: "ci" },
    );
    expect(ok.fetch[0]?.dedupe).toBe(false);
  });

  it("rejects unknown operators, duplicate state paths and bad matches", () => {
    expect(() => resolveOp("nope" as "sum")).toThrow(RuleError);
    expect(() =>
      compile({
        state: [
          { path: "a", op: "sum" },
          { path: "a", op: "max" },
        ],
      }),
    ).toThrow(/two rules/);
    expect(() => compileMatch("/no-method")).toThrow(RuleError);
  });

  it("matches paths with parameters and wildcards", () => {
    const m = compileMatch("get /api/items/:id");
    expect(m.method).toBe("GET");
    expect(m.test("/api/items/42")).toBe(true);
    expect(m.test("/api/items")).toBe(false);
    expect(m.test("/api/items/42/x")).toBe(false);
    expect(compileMatch("GET /static/*").test("/static/a/b.js")).toBe(true);
  });
});
