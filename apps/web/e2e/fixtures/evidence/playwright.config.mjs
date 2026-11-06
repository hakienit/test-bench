// A project whose Playwright tests leave evidence (TB-059): trace, screenshot and video of every failing attempt.
// Its test files end in .check.mjs so the web app's own Playwright run never collects them.
import { defineConfig } from "@playwright/test";

// The run's own output: printed by the config so it reaches the runner's stdout and stderr (the run's logs, criterion 9).
const token = process.env.EVIDENCE_TOKEN ?? "";
process.stdout.write(`fixture stdout token=${token}\n`);
process.stdout.write(Array.from({ length: 30_000 }, (_, index) => `fixture noise line ${index} `.padEnd(100, "x")).join("\n") + "\n");
process.stderr.write(`fixture stderr token=${token}\n`);

export default defineConfig({
  testDir: ".",
  testMatch: "*.check.mjs",
  workers: 1,
  use: { browserName: "chromium", trace: "retain-on-failure", screenshot: "only-on-failure", video: "retain-on-failure" },
});
