import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile, type RulesConfig } from "@semantic-interceptor/core";
import { createInterceptor } from "@semantic-interceptor/fetch";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli";
import { createRecorder, emitRules, nameOf, parseHar, proposeRules, verifyAll } from "../src/index";
import { fixtureApi } from "./fixtures/api";

const HAR_PATH = new URL("./fixtures/traffic.har", import.meta.url);
const har = JSON.parse(readFileSync(HAR_PATH, "utf8"));
const exchanges = parseHar(har);
const getUrls = exchanges.filter((e) => e.method === "GET").map((e) => e.url);

describe("rule discovery", () => {
  it("proposes exactly the expected rules from the fixture HAR", () => {
    const cs = proposeRules(exchanges);
    expect(cs.map(nameOf)).toEqual([
      "dedupe GET /api/users/:id",
      "batch GET /api/items ?ids",
      "batch GET /api/rank ?ids",
      "fold scroll",
    ]);
    const fold = cs.find((c) => c.kind === "fold");
    expect(fold?.kind === "fold" && fold.fold).toEqual({
      count: "count",
      depth: "max",
      dwell: "tdigest",
      user: "hll",
    });
    const items = cs.find((c) => c.kind === "batch" && c.match === "GET /api/items");
    expect(items).toMatchObject({ idField: "id", encode: "comma", evidence: 24 });
  });

  it("verifies the batchable endpoint and rejects the order-dependent one in shadow mode", async () => {
    const api = fixtureApi();
    const verdicts = await verifyAll(proposeRules(exchanges), api.fetch, getUrls, { required: 200 });
    const by = Object.fromEntries(verdicts.map((v) => [nameOf(v.candidate), v]));
    expect(by["batch GET /api/items ?ids"]).toMatchObject({ status: "verified", mismatches: 0 });
    expect(by["batch GET /api/items ?ids"]?.comparisons).toBeGreaterThanOrEqual(200);
    expect(by["batch GET /api/rank ?ids"]).toMatchObject({ status: "rejected" });
    expect(by["batch GET /api/rank ?ids"]?.firstMismatch?.detail).toMatch(/rank/);
    expect(by["dedupe GET /api/users/:id"]).toMatchObject({ status: "verified", comparisons: 200 });
    expect(by["fold scroll"]).toMatchObject({ status: "verified", comparisons: 200 });
  });

  it("emits a rules file that compiles, passes the law checks and works", async () => {
    const verdicts = await verifyAll(proposeRules(exchanges), fixtureApi().fetch, getUrls, { required: 200 });
    const src = emitRules(verdicts, { date: "2026-12-09" });
    expect(src).toContain('// learned batch on "ids": 24 samples');
    expect(src).toMatch(
      /REJECTED by shadow verification[^\n]*\n[^\n]*\n\s*\/\/ \{\n\s*\/\/ match: "GET \/api\/rank"/,
    );
    const dir = new URL("./.emitted/", import.meta.url);
    mkdirSync(dir, { recursive: true });
    const file = new URL("./rules.ts", dir);
    writeFileSync(file, src);
    const rules = (await import(/* @vite-ignore */ file.href)).default as RulesConfig;
    const compiled = compile(rules, { mode: "ci" });
    expect(compiled.fetch.map((r) => r.name)).toEqual(["GET /api/users/:id", "GET /api/items"]);
    expect(compiled.telemetry.map((r) => r.rule.event)).toEqual(["scroll"]);
    const api = fixtureApi();
    const f = createInterceptor(compiled, { fetch: api.fetch, baseUrl: "https://app.example/" });
    const bodies = await Promise.all(
      ["1,2", "3", "2,4"].map(async (ids) => (await f(`/api/items?ids=${ids}`)).json()),
    );
    expect(bodies[2]).toEqual([
      { id: 2, name: "item 2" },
      { id: 4, name: "item 4" },
    ]);
    expect(api.count()).toBe(1);
  });
});

describe("si CLI", () => {
  it("learns offline: folds are verified by replay, fetch rules stay commented", async () => {
    const out: string[] = [];
    const code = await main(
      ["learn", "--har", fileURLToPath(HAR_PATH), "--date", "2026-12-09", "--required", "50"],
      (s) => out.push(s),
    );
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("verified fold scroll");
    expect(text).toContain("proposed batch GET /api/items ?ids");
    expect(text).toContain("NOT VERIFIED (0/50 comparisons)");
  });

  it("rejects unknown commands and arguments", async () => {
    const quiet = () => undefined;
    expect(await main(["teach"], quiet)).toBe(2);
    expect(await main(["learn", "--har", "x", "--bogus", "1"], quiet)).toBe(2);
    expect(await main(["learn"], quiet)).toBe(2);
    expect(await main(["--help"], quiet)).toBe(0);
    const har = fileURLToPath(HAR_PATH);
    expect(await main(["learn", "--har", "/nonexistent.har"], quiet)).toBe(2);
    expect(await main(["learn", "--har", har, "--required", "abc"], quiet)).toBe(2);
    expect(await main(["learn", "--har", har, "--required", "0"], quiet)).toBe(2);
    expect(await main(["learn", "--har", har, "--date", "yesterday"], quiet)).toBe(2);
    expect(await main(["learn", "--har", har, "--shadow-base", "file:///etc"], quiet)).toBe(2);
    expect(await main(["learn", "--har", har, "--shadow-base", "not a url"], quiet)).toBe(2);
  });
});

describe("recorder", () => {
  it("records traffic as HAR that parses back", async () => {
    const rec = createRecorder(fixtureApi().fetch, () => Date.parse("2026-12-01T00:00:00Z"));
    await rec.fetch("https://a.example/api/items?ids=1,2");
    await rec.settled();
    const [e] = parseHar(rec.toHar());
    expect(e?.url.href).toBe("https://a.example/api/items?ids=1,2");
    expect(JSON.parse(e?.responseText ?? "")).toHaveLength(2);
  });

  it("refuses documents that are not HAR", () => {
    expect(() => parseHar({})).toThrow(/not a HAR/);
  });
});
