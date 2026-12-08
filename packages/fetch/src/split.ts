/** Every value of a list parameter: comma lists and repeated keys, trimmed, empty and duplicate values dropped. */
export function listParam(url: URL, name: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of url.searchParams.getAll(name)) {
    for (const piece of raw.split(",")) {
      const v = piece.trim();
      if (v && !seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
  }
  return out;
}

/** A copy of `url` with the list parameter replaced. */
export function withParam(
  url: URL,
  name: string,
  values: readonly string[],
  encode: "comma" | "repeat",
): URL {
  const u = new URL(url.href);
  u.searchParams.delete(name);
  if (encode === "comma") u.searchParams.set(name, values.join(","));
  else for (const v of values) u.searchParams.append(name, v);
  return u;
}

/** A copy of `url` without the parameter, with the remaining parameters sorted (a stable grouping key). */
export function withoutParam(url: URL, name: string): string {
  const u = new URL(url.href);
  u.searchParams.delete(name);
  u.searchParams.sort();
  u.hash = "";
  return u.href;
}

/**
 * Split for array responses of items with an id field. With `order: "request"` (the default) the
 * caller gets its items in the order it asked for them, which is what an API that answers in
 * request order would have returned; with `order: "response"` they keep the merged response's order.
 */
export function splitById(
  field = "id",
  options: { order?: "request" | "response" } = {},
): (response: unknown, ids: readonly string[]) => unknown {
  const order = options.order ?? "request";
  return (response, ids) => {
    if (!Array.isArray(response)) throw new TypeError("splitById expects a JSON array response");
    const want = new Set(ids);
    const keyOf = (item: unknown): string | undefined =>
      item !== null && typeof item === "object"
        ? String((item as Record<string, unknown>)[field])
        : undefined;
    const picked = response.filter((item) => {
      const k = keyOf(item);
      return k !== undefined && want.has(k);
    });
    if (order === "response") return picked;
    const byId = new Map<string, unknown[]>();
    for (const item of picked) {
      const k = keyOf(item) as string;
      const list = byId.get(k) ?? [];
      list.push(item);
      byId.set(k, list);
    }
    return ids.flatMap((id) => byId.get(id) ?? []);
  };
}

/** Split for object responses keyed by id: keep the requested keys. */
export function splitByKey(): (response: unknown, ids: readonly string[]) => unknown {
  return (response, ids) => {
    if (response === null || typeof response !== "object" || Array.isArray(response)) {
      throw new TypeError("splitByKey expects a JSON object response");
    }
    const src = response as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const id of ids) {
      if (Object.hasOwn(src, id))
        Object.defineProperty(out, id, {
          value: src[id],
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
    return out;
  };
}
