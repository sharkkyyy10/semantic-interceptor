import { describe, expect, it } from "vitest";
import { createInterceptor, splitById, WindowController } from "../src/index";
import { manualTimers } from "./harness";

/** Feed a controller a burst at `rate` calls/ms and responses r = a + b * k. */
function trained(a: number, b: number, rate: number): WindowController {
  const c = new WindowController({ maxMs: 32 });
  for (let i = 0; i < 200; i++) c.observeArrival(i / rate);
  for (let k = 0; k < 40; k++) c.observeResponse(k, a + b * k);
  return c;
}

describe("adaptive window controller", () => {
  it("waits for data before trusting its model", () => {
    const c = new WindowController({ maxMs: 32, warmupMs: 3 });
    expect(c.choose()).toBe(3);
    c.observeArrival(0);
    c.observeArrival(1);
    for (let i = 0; i < 7; i++) c.observeResponse(i, 30);
    expect(c.choose()).toBe(3);
  });

  it("chooses no window when nothing queues (multiplexed server)", () => {
    const c = trained(30, 0, 2.5);
    expect(c.model().b).toBeCloseTo(0, 6);
    expect(c.choose()).toBe(0);
  });

  it("chooses a real window when requests queue behind a connection pool", () => {
    const c = trained(30, 5, 2.5);
    expect(c.model().b).toBeCloseTo(5, 6);
    expect(c.choose()).toBeGreaterThanOrEqual(4);
  });

  it("predicts an unstable queue as infinitely slow", () => {
    expect(WindowController.predict({ a: 30, b: 5, lambda: 2.5, samples: 99 }, 0)).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(Number.isFinite(WindowController.predict({ a: 30, b: 5, lambda: 2.5, samples: 99 }, 16))).toBe(
      true,
    );
  });

  it("uses the burst rate, not the average over quiet gaps", () => {
    const c = new WindowController({ maxMs: 32 });
    for (let burst = 0; burst < 3; burst++)
      for (let i = 0; i < 50; i++) c.observeArrival(burst * 1000 + i * 0.4);
    expect(c.model().lambda).toBeGreaterThan(2);
  });

  it("never exceeds maxMs and ignores junk samples", () => {
    const c = trained(30, 50, 10);
    c.observeResponse(Number.NaN, 5);
    c.observeResponse(1, -3);
    expect(c.choose()).toBeLessThanOrEqual(32);
  });
});

describe('windowMs: "auto" in the interceptor', () => {
  async function run(latency: (inflight: number) => number) {
    const clock = manualTimers();
    let inflight = 0;
    const base = (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      const ms = latency(inflight);
      inflight += 1;
      return new Promise<Response>((resolve) =>
        clock.setTimeout(() => {
          inflight -= 1;
          resolve(new Response(JSON.stringify(ids.map((id) => ({ id: Number(id) })))));
        }, ms),
      );
    };
    const f = createInterceptor(
      {
        fetch: [
          { match: "GET /i", batch: { param: "ids", op: "setUnion", windowMs: "auto", split: splitById() } },
        ],
      },
      { fetch: base, baseUrl: "https://a.test/", mode: "ci", ...clock },
    );
    const picks: number[] = [];
    const ctl = f.adaptive.get("GET /i");
    if (!ctl) throw new Error("no controller");
    const choose = ctl.choose.bind(ctl);
    ctl.choose = () => {
      const w = choose();
      picks.push(w);
      return w;
    };
    const all: Array<Promise<unknown>> = [];
    for (let t = 0; t < 400; t++) {
      clock.setTimeout(() => all.push(f(`/i?ids=${(t % 30) + 1}`).then((r) => r.json())), t * 0.5);
    }
    await clock.advance(2000);
    const bodies = (await Promise.all(all)) as Array<Array<{ id: number }>>;
    return { picks, bodies, model: ctl.model() };
  }

  it("stops batching against a multiplexed server and batches behind a pool; results stay exact", async () => {
    const flat = await run(() => 30);
    const pool = await run((k) => 30 + 5 * Math.max(0, k - 5));
    const tail = (xs: number[]) => xs.slice(Math.floor(xs.length / 2));
    expect(Math.max(...tail(flat.picks))).toBeLessThanOrEqual(1);
    expect(Math.max(...tail(pool.picks))).toBeGreaterThanOrEqual(4);
    for (const r of [flat, pool]) expect(r.bodies.every((b) => b.length === 1)).toBe(true);
  });
});

describe("controller edge cases (second review)", () => {
  it("waits as long as allowed when every window predicts an unstable queue", () => {
    const c = new WindowController({ maxMs: 32 });
    for (let i = 0; i < 200; i++) c.observeArrival(i / 2);
    for (let k = 0; k < 40; k++) c.observeResponse(k, 50 + 35 * k);
    expect(c.choose()).toBe(32);
  });

  it("estimates the rate continuously around short spans", () => {
    const a = new WindowController({ maxMs: 32 });
    a.observeArrival(100);
    a.observeArrival(101.9);
    const b = new WindowController({ maxMs: 32 });
    b.observeArrival(100);
    b.observeArrival(102);
    const ra = a.model().lambda;
    const rb = b.model().lambda;
    expect(Math.abs(ra - rb) / rb).toBeLessThan(0.1);
  });
});
