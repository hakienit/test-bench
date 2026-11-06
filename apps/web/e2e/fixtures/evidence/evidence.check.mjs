import { expect, test } from "@playwright/test";

// With --retries=2: EV01 fails on attempts 1 and 2 and passes on 3 (flaky), EV02 fails once (flaky), EV03 passes first
// try, EV04 fails on every attempt with the secret in its message, the last test has no case key in its title.
const heading = (page, text) => expect(page.getByRole("heading")).toHaveText(text, { timeout: 500 });

test("EV01 fails twice and then passes", async ({ page }, info) => {
  await page.setContent("<main><h1>Evidence</h1></main>");
  await heading(page, info.retry < 2 ? "Other" : "Evidence");
});

test("EV02 fails once and then passes", async ({ page }, info) => {
  await page.setContent("<main><h1>Evidence</h1></main>");
  await heading(page, info.retry < 1 ? "Other" : "Evidence");
});

test("EV03 passes on the first try", async ({ page }) => {
  await page.setContent("<main><h1>Evidence</h1></main>");
  await heading(page, "Evidence");
});

test("EV04 always fails", async ({ page }) => {
  await page.setContent("<main><h1>Evidence</h1></main>");
  throw new Error("sign-in rejected for " + process.env.EVIDENCE_TOKEN);
});

test("a title with no case key passes", async ({ page }) => {
  await page.setContent("<main><h1>Evidence</h1></main>");
  await heading(page, "Evidence");
});
