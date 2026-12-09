import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";

const SITE = fileURLToPath(new URL("../../../site/", import.meta.url));
/** Strings only the devtools package contains. */
const MARKERS = ["si-devtools", "__SI__", "replay unmerged"];

async function bundle(mode: "production" | "development"): Promise<string> {
  const out = mkdtempSync(join(tmpdir(), `si-${mode}-`));
  // Vitest sets NODE_ENV=test, under which Vite treats any build as development (import.meta.env.DEV
  // is true). Build as `npm run build` does, with NODE_ENV matching the mode.
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = mode;
  try {
    await build({
      root: SITE,
      configFile: join(SITE, "vite.config.ts"),
      mode,
      logLevel: "silent",
      build: { outDir: out, emptyOutDir: true, minify: mode === "production" },
    });
    const js = readdirSync(join(out, "assets")).filter((f) => f.endsWith(".js"));
    return js.map((f) => readFileSync(join(out, "assets", f), "utf8")).join("\n");
  } finally {
    process.env.NODE_ENV = before;
    rmSync(out, { recursive: true, force: true });
  }
}

describe("devtools are tree-shaken from production", () => {
  it("the production bundle contains no devtools code", async () => {
    const code = await bundle("production");
    for (const m of MARKERS) expect(code.includes(m), `production bundle contains "${m}"`).toBe(false);
  });

  it("a development bundle does contain it (the markers are real)", async () => {
    const code = await bundle("development");
    expect(MARKERS.some((m) => code.includes(m))).toBe(true);
  });
});
