import { expect, test } from "@playwright/test";

test.describe("interactive figure", () => {
  test.use({ reducedMotion: "reduce" });

  test("network lane: merged requests are fewer, results identical", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Run storm" }).click();
    const badge = page.locator("#net-badge");
    await expect(badge).toHaveAttribute("data-ok", "true", { timeout: 15_000 });
    await expect(badge).toContainText("results identical ✓");
    const stats = page.locator("#net-stats");
    const calls = Number(await stats.getAttribute("data-calls"));
    const requests = Number(await stats.getAttribute("data-requests"));
    expect(requests).toBeLessThan(calls / 2);
  });

  test("network lane: with rules off, every call is a request", async ({ page }) => {
    await page.goto("/");
    await page.getByLabel("dedupe", { exact: true }).uncheck();
    await page.getByLabel("batch (8 ms)", { exact: true }).uncheck();
    await page.getByRole("button", { name: "Run storm" }).click();
    await expect(page.locator("#net-badge")).toHaveAttribute("data-ok", "true", { timeout: 15_000 });
    const stats = page.locator("#net-stats");
    expect(await stats.getAttribute("data-requests")).toBe(await stats.getAttribute("data-calls"));
  });

  test("telemetry lane: folded payload is far smaller and count and max are exact", async ({ page }) => {
    await page.goto("/");
    await page.getByLabel("fold into sketches", { exact: true }).uncheck();
    await page.getByRole("button", { name: "Fire 5,000 events" }).click();
    const stats = page.locator("#tel-stats");
    await expect(page.locator("#tel-badge")).toHaveAttribute("data-ok", "true", { timeout: 15_000 });
    const raw = Number(await stats.getAttribute("data-bytes"));
    await page.getByLabel("fold into sketches", { exact: true }).check();
    await page.getByRole("button", { name: "Fire 5,000 events" }).click();
    await expect(stats).toContainText("p99 dwell", { timeout: 15_000 });
    await expect(page.locator("#tel-badge")).toHaveAttribute("data-ok", "true");
    const folded = Number(await stats.getAttribute("data-bytes"));
    expect(folded).toBeLessThan(raw / 5);
  });

  test("UI lane: far fewer renders than updates, same final state", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Push 1,000 updates" }).click();
    await expect(page.locator("#ui-badge")).toHaveAttribute("data-ok", "true", { timeout: 15_000 });
    const renders = Number(await page.locator("#ui-stats").getAttribute("data-renders"));
    expect(renders).toBeLessThan(200);
  });

  test("learned rules lane: items verified, order-dependent endpoint rejected", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Learn from traffic" }).click();
    const items = page.locator('#learn-list li:has-text("batch GET /api/items")');
    const rank = page.locator('#learn-list li:has-text("batch GET /api/rank")');
    await expect(items).toHaveAttribute("data-status", "verified", { timeout: 30_000 });
    const text = (await items.textContent()) ?? "";
    expect(Number(/verified ✓ (\d+) identical comparisons/.exec(text)?.[1])).toBeGreaterThanOrEqual(200);
    expect(text).toContain("0 mismatches");
    await expect(rank).toHaveAttribute("data-status", "rejected", { timeout: 30_000 });
    await expect(page.locator('#learn-list li:has-text("dedupe GET /api/users/:id")')).toHaveAttribute(
      "data-status",
      "verified",
    );
  });

  test("replay unmerged: empty diff for the lawful rule, differences for a broken one", async ({ page }) => {
    await page.goto("/");
    const out = page.locator("#net-replay-out");
    await page.getByRole("button", { name: "Run storm" }).click();
    await expect(page.locator("#net-badge")).toHaveAttribute("data-ok", "true", { timeout: 15_000 });
    await page.getByRole("button", { name: "Replay unmerged" }).click();
    await expect(out).toHaveAttribute("data-ok", "true");
    await expect(out).toContainText("empty diff ✓");
    await page.getByLabel("break the split rule", { exact: true }).check();
    await page.getByRole("button", { name: "Run storm" }).click();
    await expect(page.locator("#net-badge")).toHaveAttribute("data-ok", "false", { timeout: 15_000 });
    await page.getByRole("button", { name: "Replay unmerged" }).click();
    await expect(out).toHaveAttribute("data-ok", "false");
    expect(Number(await out.getAttribute("data-differences"))).toBeGreaterThan(0);
  });

  test("replicas lane: lossy edits diverge, anti-entropy converges to the correct state", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator("#rep-strategies")).toContainText("counter → contributions");
    const badge = page.locator("#rep-badge");
    for (let i = 0; i < 4; i++) await page.getByRole("button", { name: "Edit on every tab" }).click();
    await page.getByRole("button", { name: "Anti-entropy sync" }).click();
    await expect(badge).toHaveAttribute("data-ok", "true");
    await expect(badge).toContainText("converged ✓");
    const texts = await page.locator("pre.replica").allTextContents();
    expect(new Set(texts).size).toBe(1);
  });

  test("results chart and tables are drawn from the committed result files", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#chart-pareto svg.chart")).toBeVisible();
    await expect(page.locator("#mbb-table tbody tr")).toHaveCount(9);
    await expect(page.locator("#tel-table tbody tr").first()).toContainText("one beacon per event");
    await page.locator("#chart-pareto .pt").first().focus();
    await expect(page.locator("#chart-pareto .tooltip")).toBeVisible();
  });
});
