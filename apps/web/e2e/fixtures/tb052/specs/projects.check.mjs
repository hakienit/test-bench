import { expect, test } from "@playwright/test";

test("PRJ01 each project gets the environment's base URL", async ({ baseURL }, info) => {
  expect(["alpha", "beta"]).toContain(info.project.name);
  expect(baseURL).toBe(process.env.TEST_BENCH_BASE_URL);
  expect(info.project.use.trace).toBe("retain-on-failure");
});
