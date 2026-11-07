import { expect, test } from "@playwright/test";

// No browser. With --retries=2: STP01 fails at step 2, STP02 passes with three steps, STP03 has no numbered step,
// STP04 fails twice and then passes, STP05 fails with the run's secret in its step error.
test("STP01 saves the form", async () => {
  await test.step("1. Open the page", async () => {
    expect(1).toBe(1);
  });
  await test.step("2. Save", async () => {
    expect("saved", "the form was not saved").toBe("failed");
  });
  await test.step("3. Check the list", async () => {
    expect(1).toBe(1);
  });
});

test("STP02 passes with three steps", async () => {
  for (const title of ["1. Open the page", "2. Save", "3. Check the list"]) await test.step(title, async () => {});
});

test("STP03 has no numbered steps", async () => {
  await test.step("Open the page", async () => {});
  expect(1).toBe(1);
});

test("STP04 fails twice and then passes", async ({}, info) => {
  await test.step("1. Try", async () => {
    expect(info.retry >= 2, "attempt " + info.retry).toBe(true);
  });
});

test("STP05 signs in with a token", async () => {
  await test.step("1. Sign in", async () => {
    throw new Error("sign-in rejected for " + process.env.TB052_TOKEN);
  });
});
