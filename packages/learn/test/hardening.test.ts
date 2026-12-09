import { describe, expect, it } from "vitest";
import { onOrigin } from "../src/cli";
import { createRecorder, parseHar } from "../src/index";

describe("learn hardening", () => {
  it("replays stay on the shadow-base origin, whatever the recorded path", () => {
    const urls = [
      "https://rec.example//attacker.example/steal?x=1",
      "https://rec.example/api/items?ids=1",
    ].map((u) => new URL(u));
    const out = onOrigin(urls, "https://staging.example");
    expect(out.every((u) => u.origin === "https://staging.example")).toBe(true);
    expect(out.map((u) => u.pathname)).toEqual(["//attacker.example/steal", "/api/items"]);
  });

  it("the recorder returns a streaming response at once and never blocks on its body", async () => {
    const endless = () =>
      Promise.resolve(
        new Response(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        }),
      );
    const rec = createRecorder(endless);
    const res = await Promise.race([
      rec.fetch("https://a.example/events"),
      new Promise((r) => setTimeout(() => r("hung"), 500)),
    ]);
    expect(res).toBeInstanceOf(Response);
  });

  it("the recorder keeps no text for bodies over the cap, and respects maxEntries", async () => {
    const big = () => Promise.resolve(new Response("x".repeat(5000)));
    const rec = createRecorder(big, { maxBodyBytes: 1000, maxEntries: 2 });
    for (let i = 0; i < 3; i++) await rec.fetch(`https://a.example/${i}`);
    await rec.settled();
    const entries = rec.toHar().log.entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]?.response?.content?.text).toBeUndefined();
  });

  it("parseHar skips malformed entries instead of failing", () => {
    const har = {
      log: {
        entries: [
          null,
          42,
          { request: { method: 123, url: "https://a.example/" } },
          { request: { method: "GET", url: "not a url" } },
          {
            request: { method: "GET", url: "https://a.example/b64" },
            response: { content: { text: "bad!", encoding: "base64" } },
          },
          { startedDateTime: "not-a-date", request: { method: "GET", url: "https://a.example/date" } },
          {
            startedDateTime: "2026-12-09T00:00:00Z",
            request: { method: "get", url: "https://a.example/ok" },
          },
        ],
      },
    };
    const ex = parseHar(har);
    expect(ex.map((e) => e.url.pathname)).toEqual(["/b64", "/date", "/ok"]);
    expect(ex.every((e) => Number.isFinite(e.startedMs))).toBe(true);
    expect(ex.find((e) => e.url.pathname === "/b64")?.responseText).toBeUndefined();
  });
});
