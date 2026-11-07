// A project's own TypeScript config (TB-052): it sets the values Test Bench's wrapper config must override for a run
// (trace, video, screenshot off; a base URL of its own) and keeps its tests and global setup in relative paths.
// Its tests end in .check.mjs so the web app's own Playwright run never collects them.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "specs",
  testMatch: "*.check.mjs",
  globalSetup: "./setup.ts",
  workers: 1,
  use: { baseURL: "http://project.invalid", trace: "off", video: "off", screenshot: "off" },
});
