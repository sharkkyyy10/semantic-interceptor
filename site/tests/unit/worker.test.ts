import { describe, expect, it } from "vitest";
import worker from "../../../worker/index.js";

const assets = (status = 200) => ({
  fetch: async (req: Request) =>
    new URL(req.url).pathname === "/index.html"
      ? new Response("<title>Semantic Interceptor</title>", { headers: { "content-type": "text/html" } })
      : new Response(status === 404 ? "" : "body", { status, headers: { "content-type": "text/plain" } }),
});

const REQUIRED = [
  "content-security-policy",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "permissions-policy",
  "cross-origin-opener-policy",
  "strict-transport-security",
];

describe("edge worker", () => {
  it("adds every security header to assets, the SPA fallback and /healthz", async () => {
    const responses = [
      await worker.fetch(new Request("https://x.test/app.js"), { ASSETS: assets() }),
      await worker.fetch(new Request("https://x.test/deep/route", { headers: { accept: "text/html" } }), {
        ASSETS: assets(404),
      }),
      await worker.fetch(new Request("https://x.test/healthz"), { ASSETS: assets() }),
    ];
    for (const r of responses) for (const h of REQUIRED) expect(r.headers.get(h), h).toBeTruthy();
    expect(responses[0]?.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await responses[1]?.text()).toContain("<title>Semantic Interceptor");
    expect(await responses[2]?.text()).toBe("ok");
  });

  it("keeps status and content type", async () => {
    const r = await worker.fetch(new Request("https://x.test/missing.png"), { ASSETS: assets(404) });
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toBe("text/plain");
  });
});
