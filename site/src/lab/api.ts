/** An item from the demo catalogue. */
export interface Item {
  id: number;
  name: string;
  price: number;
}

export function item(id: number): Item {
  return { id, name: `Item ${id}`, price: ((id * 7919) % 10000) / 100 };
}

/** Ids of an items request: comma lists and repeated keys, duplicates dropped, request order kept. */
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

/**
 * The exact body the API answers for a URL. /api/items returns the items in request order;
 * /api/rank is deliberately not batchable (each item carries its position in the request);
 * /api/users/:id returns one user.
 */
export function answer(url: URL): string {
  if (url.pathname === "/api/rank") return JSON.stringify(idsOf(url).map((id, rank) => ({ id, rank })));
  const user = /^\/api\/users\/(\d+)$/.exec(url.pathname);
  if (user) return JSON.stringify({ id: Number(user[1]), name: `User ${user[1]}` });
  return JSON.stringify(idsOf(url).map(item));
}

export interface ApiStats {
  requests: number;
  bytes: number;
}

/**
 * An in-page API behind a fetch-compatible function: answers /api/items after `latencyMs`,
 * counting requests and bytes. No network is involved.
 */
export function mockApi(latencyMs: number, onRequest?: (url: URL) => void) {
  const stats: ApiStats = { requests: 0, bytes: 0 };
  const enc = new TextEncoder();
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://api.demo/");
    stats.requests += 1;
    const body = answer(url);
    stats.bytes += enc.encode(body).length + enc.encode(url.pathname + url.search).length + 400;
    onRequest?.(url);
    return new Promise((resolve, reject) => {
      const t = setTimeout(
        () => resolve(new Response(body, { headers: { "content-type": "application/json" } })),
        latencyMs,
      );
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(init.signal?.reason);
      });
    });
  };
  return { fetch, stats };
}
