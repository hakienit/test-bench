import { expect, test } from "@playwright/test";

// No browser: the test reads the values the run gave it. Its own config says http://project.invalid and trace "off".
test("VAL01 sees the environment's base URL and the evidence values", async ({ baseURL }, info) => {
  await test.step("1. Read the run's values", async () => {
    expect(baseURL).toBe(process.env.TEST_BENCH_BASE_URL);
    expect(process.env.TB052_SETUP_RAN, "the project's own global setup ran").toBe("yes");
    expect(info.project.name, "one project named after the environment").toBe(process.env.TEST_BENCH_ENVIRONMENT);
    expect([info.project.use.trace, info.project.use.screenshot, info.project.use.video]).toEqual(["retain-on-failure", "only-on-failure", "retain-on-failure"]);
  });
});
