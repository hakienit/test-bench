import { expect, test } from "@playwright/test";

// Both tests fail on purpose. The page is solid blue at 200x100; the committed baselines are solid red:
// home.png is 200x100 (same size, different pixels: expected, actual and diff), wide.png is 120x60 (another size).
const page_ = '<style>html,body{margin:0;height:100%;background:#2b6cb0}</style><main></main>';

test("VIS01 home page differs from its baseline", async ({ page }) => {
  await page.setContent(page_);
  await expect(page).toHaveScreenshot("home.png");
});

test("VIS02 wide banner has another size than its baseline", async ({ page }) => {
  await page.setContent(page_);
  await expect(page).toHaveScreenshot("wide.png");
});
