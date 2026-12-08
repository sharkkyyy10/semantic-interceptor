import { describe, expect, it } from "vitest";
import { createBatcher, finalizeSummary, memoryTransport, mergePayloads, type Payload } from "../src/index";

const make = (rules: Parameters<typeof createBatcher>[0]) => {
  const transport = memoryTransport();
  const b = createBatcher(rules, {
    transport,
    mode: "ci",
    document: null,
    setInterval: () => 0,
    clearInterval: () => undefined,
  });
  const merged = () =>
    mergePayloads(
      b.rules,
      transport.sent.map((s) => JSON.parse(s) as Payload),
    );
  return { b, merged };
};

describe("telemetry regressions", () => {
  it("keeps min and max correct when a flush saw no values (no Infinity -> null)", () => {
    const { b, merged } = make({ telemetry: [{ event: "req", fold: { lo: "min", hi: "max" } }] });
    b.track({ type: "req" });
    b.flush();
    b.track({ type: "req", lo: 50, hi: -10 });
    b.flush();
    const s = [...merged().values()][0];
    expect(s && finalizeSummary(b.rules, s)).toEqual({ lo: 50, hi: -10 });
  });

  it("keeps an undefined key and an empty-string key apart", () => {
    const { b, merged } = make({
      telemetry: [{ event: "e", by: (ev) => ev.k as string, fold: { n: "count" } }],
    });
    b.track({ type: "e" });
    b.track({ type: "e", k: "" });
    expect(b.flush()?.batches).toHaveLength(2);
    expect(merged().size).toBe(2);
  });

  it("treats field names like toString and __proto__ as plain data", () => {
    const { b, merged } = make({
      telemetry: [{ event: "e", fold: JSON.parse('{"toString": "count", "__proto__": "sum"}') }],
    });
    b.track(JSON.parse('{"type": "e", "__proto__": 4}'));
    const p = b.flush();
    expect(Object.getOwnPropertyDescriptor(p?.batches[0]?.fields, "__proto__")?.value).toBe(4);
    const s = [...merged().values()][0];
    const out = s ? finalizeSummary(b.rules, s) : {};
    expect(Object.getOwnPropertyDescriptor(out, "toString")?.value).toBe(1);
    expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toBe(4);
  });
});
