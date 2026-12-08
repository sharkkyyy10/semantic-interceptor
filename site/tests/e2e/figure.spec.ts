import { expect, test } from "@playwright/test";

test("interactive figure responds to input", async ({ page }) => {
  await page.goto("/");
  const count = page.locator("#count");
  await expect(count).toHaveText("requests: 12");
  await page.getByRole("button", { name: "Turn rules on" }).click();
  await expect(count).toHaveText("requests: 3");
});
