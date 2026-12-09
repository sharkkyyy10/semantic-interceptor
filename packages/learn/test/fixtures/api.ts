/** A mock API for learning tests. /api/rank is not batchable: each item's rank is its position in the request. */
export function fixtureApi() {
  let requests = 0;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    requests += 1;
    const url = new URL(input instanceof Request ? input.url : String(input));
    const ids = url.searchParams
      .getAll("ids")
      .flatMap((v) => v.split(","))
      .map((v) => v.trim())
      .filter(Boolean)
      .filter((v, i, a) => a.indexOf(v) === i);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (init?.method === "POST") return new Response(null, { status: 204 });
    if (url.pathname === "/api/items") return json(ids.map((id) => ({ id: Number(id), name: `item ${id}` })));
    if (url.pathname === "/api/rank") return json(ids.map((id, rank) => ({ id: Number(id), rank })));
    const user = /^\/api\/users\/(\d+)$/.exec(url.pathname);
    if (user) return json({ id: Number(user[1]), name: `user ${user[1]}` });
    if (url.pathname === "/api/search")
      return json([{ id: 1, title: `result for ${url.searchParams.get("q")}` }]);
    return new Response("not found", { status: 404 });
  };
  return { fetch, count: () => requests };
}
