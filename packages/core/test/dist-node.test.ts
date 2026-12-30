import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGES = ["core", "fetch", "telemetry", "state", "react", "learn", "devtools", "sync"];

// Regression: tsc emitted extensionless relative imports, which Node's ESM loader cannot resolve,
// so the built packages only worked inside bundlers. `tsc -b` runs before the tests in the gate.
describe("built packages load in plain Node", () => {
  it.each(PACKAGES)("@semantic-interceptor/%s", (name) => {
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import("@semantic-interceptor/${name}"); console.log(m.VERSION);`,
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(out.trim()).toBe("0.1.0");
  });

  it("runs the si binary", () => {
    const out = execFileSync(process.execPath, ["packages/learn/bin/si.mjs", "--help"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(out).toContain("usage: si learn --har");
  });
});
