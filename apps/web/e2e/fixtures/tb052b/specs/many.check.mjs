import { expect, test } from "@playwright/test";

// LV03: no browser; ten thousand steps in one test, then a hold of TB052B_HOLD milliseconds (none by default) so a
// reader can look at the live view of a test that is still running.
test("LV03 checks ten thousand things", async () => {
  for (let n = 0; n < 10_000; n++) expect(1).toBe(1);
  await new Promise((done) => setTimeout(done, Number(process.env.TB052B_HOLD ?? 0)));
});
