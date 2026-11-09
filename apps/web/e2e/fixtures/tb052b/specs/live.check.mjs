import { expect, test } from "@playwright/test";

// LV01: a slow test over a page that changes every 100 ms, so frames and steps arrive while it runs. The wait is
// TB052B_WAIT milliseconds (4 seconds when the suite sets nothing).
test("LV01 shows a page that keeps changing", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#tick")).toHaveText(/^tick \d+$/);
  await test.step("1. Open", async () => {
    await page.waitForTimeout(Number(process.env.TB052B_WAIT ?? 4000));
  });
  await expect(page.locator("#tick")).toBeVisible();
});
