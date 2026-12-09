// @vitest-environment jsdom
import { createInterceptor, splitById } from "@semantic-interceptor/fetch";
import { describe, expect, it } from "vitest";
import { installDevtools, MergeRecorder, Ring } from "../src/index";

/** A mock items API: answers in request order. */
function api() {
  let calls = 0;
  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    calls += 1;
    const url = new URL(input instanceof Request ? input.url : String(input));
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
    return new Response(JSON.stringify(ids.map((id) => ({ id: Number(id), name: `item ${id}` }))));
  };
  return { fetch, calls: () => calls };
}

function setup(split: (res: unknown, ids: readonly string[]) => unknown) {
  const a = api();
  const timers: Array<() => void> = [];
  const f = createInterceptor(
    { fetch: [{ match: "GET /api/items", batch: { param: "ids", op: "setUnion", windowMs: 8, split } }] },
    {
      fetch: a.fetch,
      baseUrl: "https://api.test/",
      mode: "ci",
      setTimeout: (fn) => timers.push(fn),
      clearTimeout: () => undefined,
    },
  );
  const recorder = new MergeRecorder(50);
  const wrapped = recorder.wrap(f);
  const fire = async (urls: string[]) => {
    const ps = urls.map((u) => wrapped(u));
    for (const t of timers.splice(0)) t();
    return Promise.all(ps);
  };
  return { a, recorder, fire };
}

describe("merge provenance", () => {
  it("records provenance for every merged response", async () => {
    const { recorder, fire } = setup(splitById());
    const urls = ["/api/items?ids=1,2", "/api/items?ids=3", "/api/items?ids=2,4"];
    const res = await fire(urls);
    expect(res).toHaveLength(3);
    const [entry] = recorder.entries();
    expect(recorder.entries()).toHaveLength(1);
    expect(entry?.record.kind).toBe("batch");
    expect(entry?.record.members).toHaveLength(3);
    expect([...(entry?.received.keys() ?? [])].sort()).toEqual(
      urls.map((u) => `https://api.test${u}`).sort(),
    );
    // The caller's own body is untouched by recording.
    expect(await res[1]?.json()).toEqual([{ id: 3, name: "item 3" }]);
  });

  it("replays a lawful merge with an empty diff", async () => {
    const { a, recorder, fire } = setup(splitById());
    await fire(["/api/items?ids=1,2", "/api/items?ids=3"]);
    const id = recorder.entries()[0]?.record.groupId ?? "";
    const r = await recorder.replay(id, a.fetch);
    expect(r.identical).toBe(true);
    expect(r.members.every((m) => m.diff.length === 0)).toBe(true);
  });

  it("replays a deliberately broken rule with a non-empty diff", async () => {
    const broken = (res: unknown, ids: readonly string[]) => (splitById()(res, ids) as unknown[]).slice(0, 1);
    const { a, recorder, fire } = setup(broken);
    await fire(["/api/items?ids=1,2", "/api/items?ids=3"]);
    const r = await recorder.replay(recorder.entries()[0]?.record.groupId ?? "", a.fetch);
    expect(r.identical).toBe(false);
    expect(r.members.flatMap((m) => m.diff)).toContainEqual({
      path: "$[1]",
      kind: "added",
      after: { id: 2, name: "item 2" },
    });
  });

  it("keeps only the most recent merges", () => {
    const ring = new Ring<number>(2);
    for (const n of [1, 2, 3]) ring.push(n);
    expect(ring.toArray()).toEqual([2, 3]);
  });
});

describe("overlay and window.__SI__", () => {
  it("installs window.__SI__ and toggles the overlay with Shift+Alt+S", async () => {
    const a = api();
    const handle = installDevtools(window, a.fetch);
    expect((window as unknown as { __SI__?: unknown }).__SI__).toBe(handle);
    const panel = document.querySelector<HTMLElement>(".si-devtools");
    expect(panel?.hidden).toBe(true);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "S", code: "KeyS", shiftKey: true, altKey: true }),
    );
    expect(panel?.hidden).toBe(false);
    expect(panel?.textContent).toContain("Merges (0)");
  });
});
