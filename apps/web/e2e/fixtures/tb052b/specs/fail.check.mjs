import { expect, test } from "@playwright/test";

// LV04: fails on purpose, so the run keeps a trace to replay.
test("LV04 expects a heading that is not there", async ({ page }) => {
  await page.goto("/");
  await test.step("1. Look for the heading", async () => {
    await expect(page.getByRole("heading", { name: "Never shown" })).toBeVisible({ timeout: 1000 });
  });
});
