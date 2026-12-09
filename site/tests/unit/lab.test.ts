import { describe, expect, it } from "vitest";
import { answer, idsOf, mockApi } from "../../src/lab/api";
import { formatBytes, logTicks, scale, ticks } from "../../src/lab/scale";
import { storm } from "../../src/lab/storm";

describe("lab", () => {
  it("answers in request order without duplicates", () => {
    const u = new URL("https://a/api/items?ids=3,1&ids=3,2");
    expect(idsOf(u)).toEqual([3, 1, 2]);
    expect(JSON.parse(answer(u)).map((i: { id: number }) => i.id)).toEqual([3, 1, 2]);
  });

  it("counts requests in the mock API", async () => {
    const api = mockApi(0);
    await (await api.fetch("/api/items?ids=1")).json();
    expect(api.stats.requests).toBe(1);
  });

  it("generates a deterministic, sorted storm", () => {
    const a = storm(7, 50, 100);
    expect(a).toEqual(storm(7, 50, 100));
    expect(a.every((m, i) => i === 0 || (a[i - 1]?.at ?? 0) <= m.at)).toBe(true);
    expect(a.every((m) => m.ids.length >= 1 && m.ids.length <= 3)).toBe(true);
  });

  it("scales, ticks and formats", () => {
    expect(scale(0, 10, 0, 100)(5)).toBe(50);
    expect(scale(10, 1000, 0, 100, true)(100)).toBeCloseTo(50);
    expect(ticks(0, 1, 5)).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
    expect(logTicks(50_000, 1_000_000)).toEqual([50_000, 100_000, 200_000, 500_000, 1_000_000]);
    expect(formatBytes(133_000)).toBe("133 kB");
    expect(formatBytes(1_200_000)).toBe("1.2 MB");
  });
});
