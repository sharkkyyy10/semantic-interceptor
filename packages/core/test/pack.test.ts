import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGES = ["core", "fetch", "telemetry", "state", "react", "learn", "devtools", "sync"];

interface PackResult {
  name: string;
  files: Array<{ path: string }>;
}

describe("npm pack (dry run)", () => {
  it.each(PACKAGES)("@semantic-interceptor/%s packs its build, sources, README and LICENSE only", (name) => {
    const out = execFileSync("npm", ["pack", "--dry-run", "--json", "-w", `packages/${name}`], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [res] = JSON.parse(out) as PackResult[];
    const paths = (res?.files ?? []).map((f) => f.path);
    expect(res?.name).toBe(`@semantic-interceptor/${name}`);
    for (const must of [
      "package.json",
      "README.md",
      "LICENSE",
      "dist/index.js",
      "dist/index.d.ts",
      "src/index.ts",
    ]) {
      expect(paths, must).toContain(must);
    }
    expect(
      paths.filter((p) => p.startsWith("test/") || p.endsWith(".tsbuildinfo") || p === "tsconfig.json"),
    ).toEqual([]);
  });
});
