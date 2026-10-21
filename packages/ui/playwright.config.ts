import { defineConfig } from "@playwright/test";

const port = 6106;

// Runs every story of the static Storybook build in light and dark: axe (WCAG 2.2 AA) and a screenshot.
export default defineConfig({
  testDir: "e2e",
  snapshotPathTemplate: "e2e/__screenshots__/{arg}-{platform}{ext}",
  fullyParallel: true,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${port}` },
  expect: { toHaveScreenshot: { animations: "disabled" } },
  webServer: {
    command: `pnpm exec vite preview --outDir storybook-static --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/index.json`,
    reuseExistingServer: !process.env.CI,
  },
});
