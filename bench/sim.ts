/**
 * A deterministic discrete-event clock. Timers run in (time, insertion) order; between timers the
 * real event loop is drained so promise chains and Response body reads complete at the same
 * virtual instant. Virtual time never depends on how fast the machine is.
 */
export class Sim {
  now = 0;
  private seq = 0;
  private readonly heap: Array<{ at: number; seq: number; fn: () => void }> = [];
  private readonly cancelled = new Set<number>();

  setTimeout = (fn: () => void, ms: number): unknown => {
    this.seq += 1;
    const t = { at: this.now + Math.max(0, ms), seq: this.seq, fn };
    let lo = 0;
    let hi = this.heap.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const m = this.heap[mid] as { at: number; seq: number };
      if (m.at < t.at || (m.at === t.at && m.seq < t.seq)) lo = mid + 1;
      else hi = mid;
    }
    this.heap.splice(lo, 0, t);
    return this.seq;
  };

  clearTimeout = (h: unknown): void => {
    this.cancelled.add(h as number);
  };

  async run(): Promise<void> {
    await drain();
    for (;;) {
      const t = this.heap.shift();
      if (!t) break;
      if (this.cancelled.delete(t.seq)) continue;
      this.now = t.at;
      t.fn();
      await drain();
    }
  }
}

/** Let every pending promise chain and stream read finish. */
export async function drain(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
}

export interface Item {
  id: number;
  name: string;
  price: number;
  tags: string[];
}

export function item(id: number): Item {
  return { id, name: `Item ${id}`, price: ((id * 7919) % 10000) / 100, tags: [`t${id % 7}`, `c${id % 13}`] };
}

export interface ServerModel {
  /** Round-trip time per request, ms. */
  rttMs: number;
  /** Server time per item, ms. */
  perItemMs: number;
  /** Bytes per ms on the wire. */
  bytesPerMs: number;
  /** Concurrent connections (6 for HTTP/1.1 browsers, Infinity for HTTP/2 multiplexing). */
  connections: number;
  /** Request header bytes added to every request (cookies, user agent ...). */
  requestOverhead: number;
  /** Response header bytes added to every response. */
  responseOverhead: number;
}

export const HTTP1: ServerModel = {
  rttMs: 30,
  perItemMs: 0.05,
  bytesPerMs: 1250,
  connections: 6,
  requestOverhead: 420,
  responseOverhead: 230,
};
export const HTTP2: ServerModel = {
  ...HTTP1,
  connections: Number.POSITIVE_INFINITY,
  requestOverhead: 60,
  responseOverhead: 60,
};

const enc = new TextEncoder();

/** Parse the ids of an items request (comma lists and repeated keys, duplicates dropped). */
export function idsOf(url: URL): number[] {
  const out: number[] = [];
  for (const raw of url.searchParams.getAll("ids")) {
    for (const p of raw.split(",")) {
      const n = Number(p.trim());
      if (p.trim() && Number.isInteger(n) && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

/** The body the API returns for a request: the requested items, in request order. */
export function answer(url: URL): string {
  return JSON.stringify(idsOf(url).map(item));
}

/** A simulated API server with a connection pool, counting requests and bytes. */
export function server(sim: Sim, model: ServerModel) {
  const stats = { requests: 0, bytes: 0 };
  const queue: Array<() => void> = [];
  let busy = 0;
  const release = (): void => {
    busy -= 1;
    const next = queue.shift();
    if (next) next();
  };
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    stats.requests += 1;
    const reqBytes = model.requestOverhead + enc.encode(`GET ${url.pathname}${url.search} HTTP/1.1`).length;
    return new Promise<Response>((resolve, reject) => {
      const start = (): void => {
        busy += 1;
        const body = answer(url);
        const resBytes = model.responseOverhead + enc.encode(body).length;
        stats.bytes += reqBytes + resBytes;
        const ms =
          model.rttMs + model.perItemMs * idsOf(url).length + (reqBytes + resBytes) / model.bytesPerMs;
        sim.setTimeout(() => {
          release();
          if (init?.signal?.aborted) reject(init.signal.reason);
          else resolve(new Response(body, { headers: { "content-type": "application/json" } }));
        }, ms);
      };
      if (busy < model.connections) start();
      else queue.push(start);
    });
  };
  return { fetch, stats };
}
