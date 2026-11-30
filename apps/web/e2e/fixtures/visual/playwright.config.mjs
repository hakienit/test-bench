// A project whose Playwright tests fail a visual comparison (TB-059c): the committed baselines in
// visual.check.mjs-snapshots differ from what the page renders. Its test files end in .check.mjs so the web app's own
// Playwright run never collects them. The template has no platform suffix, so Windows and Linux CI share the baselines.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "*.check.mjs",
  workers: 1,
  snapshotPathTemplate: "{testDir}/{testFileName}-snapshots/{arg}{ext}",
  // A solid colour in a fixed viewport: the same pixels on every platform.
  use: { browserName: "chromium", viewport: { width: 200, height: 100 } },
});
