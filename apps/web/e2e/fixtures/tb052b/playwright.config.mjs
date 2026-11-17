// A project whose tests show the live view (TB-052 slice b): a page that changes every 100 ms, numbered steps, a typed
// secret, two thousand checks and a failing test. The base URL comes from the run's environment (TEST_BENCH_BASE_URL).
// Its test files end in .check.mjs so the web app's own Playwright run never collects them.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "specs",
  testMatch: "*.check.mjs",
  workers: 1,
  use: { browserName: "chromium" },
});
