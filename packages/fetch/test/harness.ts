import { listParam } from "../src/index";

/** A manual clock: timers run only when the test advances time. */
export function manualTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout: (fn: () => void, ms: number): unknown => {
      seq += 1;
      timers.set(seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (h: unknown): void => {
      timers.delete(h as number);
    },
    now: () => now,
    /** Advance time, running due timers in order, then let promises settle. */
    async advance(ms: number): Promise<void> {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        const first = due[0];
        if (!first) break;
        timers.delete(first[0]);
        now = first[1].at;
        first[1].fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setTimeout(r, 0));
}

export interface Item {
  id: number;
  name: string;
}

/** A mock API: GET /api/items?ids=... returns the requested items; every request is recorded. */
export function mockApi(opts: { fail?: boolean; status?: number; orderDependent?: boolean } = {}) {
  const calls: Array<{ url: string; method: string; signal?: AbortSignal | null; headers: Headers }> = [];
  const pending: Array<() => void> = [];
  let manual = false;
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    calls.push({ url: url.href, method, signal: init?.signal ?? null, headers: new Headers(init?.headers) });
    return new Promise<Response>((resolve, reject) => {
      const go = (): void => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        if (opts.fail) {
          reject(new TypeError("network down"));
          return;
        }
        if (opts.status) {
          resolve(new Response(JSON.stringify({ error: "nope" }), { status: opts.status }));
          return;
        }
        const ids = listParam(url, "ids");
        const body =
          url.pathname === "/api/items"
            ? ids.map((id, rank) => ({
                id: Number(id),
                name: `item ${id}`,
                ...(opts.orderDependent ? { rank } : {}),
              }))
            : { path: url.pathname, q: url.search };
        resolve(new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
      };
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      if (manual) pending.push(go);
      else setTimeout(go, 1);
    });
  };
  return {
    fetch,
    calls,
    /** Hold responses until release() is called. */
    hold(): void {
      manual = true;
    },
    release(): void {
      for (const go of pending.splice(0)) go();
    },
  };
}

/** Capture a promise's outcome right away, so a rejection is never reported as unhandled. */
export function outcome<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

/** The rejection reason of a captured outcome (fails the test if it resolved). */
export async function rejection(o: ReturnType<typeof outcome>): Promise<unknown> {
  const r = await o;
  if (r.ok) throw new Error("expected a rejection, got a value");
  return r.error;
}
