import { expect, test } from "@playwright/test";
import { SECURITY_HEADERS } from "../../../worker/index.js";

// Serve the built site with the production worker's exact headers and use every lane: the strict
// header CSP (stricter than the meta tag) must not block anything the page does.
test("the production security headers cause no CSP violations", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __violations: string[] };
    w.__violations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      w.__violations.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  await page.route("**/*", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, headers: { ...res.headers(), ...SECURITY_HEADERS } });
  });
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  const res = await page.goto("/");
  expect(res?.headers()["content-security-policy"]).toContain("style-src 'self';");
  await page.getByRole("button", { name: "Run storm" }).click();
  await expect(page.locator("#net-badge")).toHaveAttribute("data-ok", "true", { timeout: 15_000 });
  await page.getByRole("button", { name: "Replay unmerged" }).click();
  await page.getByRole("button", { name: "Fire 5,000 events" }).click();
  await expect(page.locator("#tel-badge")).toHaveAttribute("data-ok", "true", { timeout: 15_000 });
  await page.getByRole("button", { name: "Push 1,000 updates" }).click();
  await expect(page.locator("#ui-badge")).toHaveAttribute("data-ok", "true", { timeout: 15_000 });
  await page.locator("#chart-pareto .pt").first().focus();
  await expect(page.locator("#chart-pareto .tooltip")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations)).toEqual(
    [],
  );
  expect(errors).toEqual([]);
});
