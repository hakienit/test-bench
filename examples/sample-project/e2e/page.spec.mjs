import { expect, test } from "@playwright/test";

test("UI01 shows the heading", async ({ page }) => {
  await page.setContent("<main><h1>Sample</h1></main>");
  await expect(page.getByRole("heading", { name: "Sample" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("page.png") });
});

test("UI02 fails on request", async ({ page }) => {
  await page.setContent("<main><h1>Sample</h1></main>");
  await expect(page.getByRole("heading")).toHaveText(process.env.SAMPLE_FAIL === "1" ? "Other" : "Sample", {
    timeout: 1000,
  });
});
