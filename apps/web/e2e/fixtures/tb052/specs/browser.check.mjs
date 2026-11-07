import { expect, test } from "@playwright/test";

// With a browser: BRW01 fails (trace, screenshot and video are kept), BRW02 passes on the first try (nothing is kept).
const heading = (page, text) => expect(page.getByRole("heading")).toHaveText(text, { timeout: 500 });

test("BRW01 shows the wrong heading", async ({ page }) => {
  await page.setContent("<main><h1>Evidence</h1></main>");
  await heading(page, "Other");
});

test("BRW02 shows the right heading", async ({ page }) => {
  await page.setContent("<main><h1>Evidence</h1></main>");
  await heading(page, "Evidence");
});
