import { expect, test } from "@playwright/test";

// LV02: types the run's secret into a field three ways and puts it in a step title; no event may show it.
test("LV02 types a secret", async ({ page }) => {
  const secret = process.env.TB052B_SECRET;
  await page.goto("/");
  await page.fill("#field", secret);
  await page.locator("#field").clear();
  await page.locator("#field").pressSequentially(secret);
  await test.step("1. Sign in as " + secret, async () => {
    await expect(page.locator("#field")).toHaveValue(secret);
  });
});
