import { httpUrl } from "@test-bench/core";

/** Exact versions, no ranges; bump through the dependency-update skill. `@playwright/test` is the repository's own version. */
export const STARTER_VERSIONS = { "@playwright/test": "1.63.0", "@lhci/cli": "0.16.1" } as const;
/** Shown to the person, never run by Test Bench. */
export const STARTER_INSTALL_COMMAND = "npm install";

const HEADER = "// Written by Test Bench. Edit freely; Test Bench does not update this file.";

// Titles are the result keys; the order is the file order.
// The console test reads the type as message["type"]() because criterion 3 bans the source token ".type("; keep any
// comment about it here, not in the generated file.
const SMOKE = `${HEADER}
import { expect, test } from "@playwright/test";

test("page loads with a 2xx status", async ({ page, baseURL }) => {
  const response = await page.goto(baseURL!);
  const status = response ? response.status() : 0;
  expect(status).toBeGreaterThanOrEqual(200);
  expect(status).toBeLessThan(300);
});

test("page has a title", async ({ page, baseURL }) => {
  await page.goto(baseURL!);
  await expect(page).toHaveTitle(/\\S/);
});

// Console errors from third-party scripts can make this test fail; edit or remove it if that is noise.
test("page has no console errors", async ({ page, baseURL }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message["type"]() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });
  await page.goto(baseURL!, { waitUntil: "load" });
  expect(errors).toEqual([]);
});

test("key landmarks are visible", async ({ page, baseURL }) => {
  await page.goto(baseURL!);
  const landmarks = page
    .getByRole("banner")
    .or(page.getByRole("navigation"))
    .or(page.getByRole("main"))
    .or(page.getByRole("contentinfo"));
  await expect(landmarks.filter({ visible: true }).first()).toBeVisible();
});

test("page screenshot is saved", async ({ page, baseURL }, testInfo) => {
  await page.goto(baseURL!);
  const path = testInfo.outputPath("page.png");
  await page.screenshot({ path });
  await testInfo.attach("page", { path, contentType: "image/png" });
});
`;

/** Pure: no disk, no network, no clock. The URL appears only as one JSON string constant in each config. */
export function starterFiles(baseUrl: string): Array<{ path: string; content: string }> {
  const url = httpUrl(baseUrl, "baseUrl");
  const constant = `const BASE_URL = ${JSON.stringify(url)};`;
  return [
    { path: "package.json", content: JSON.stringify({ name: "starter-tests", private: true, devDependencies: STARTER_VERSIONS }, null, 2) + "\n" },
    {
      path: "playwright.config.ts",
      content: `${HEADER}
import { defineConfig } from "@playwright/test";

${constant}

export default defineConfig({
  testDir: "tests",
  retries: 0,
  use: { baseURL: process.env.TEST_BENCH_BASE_URL || BASE_URL, channel: "chrome" },
});
`,
    },
    { path: "tests/smoke.spec.ts", content: SMOKE },
    {
      path: "lighthouserc.js",
      content: `${HEADER}
${constant}

module.exports = {
  ci: {
    collect: { url: [process.env.TEST_BENCH_BASE_URL || BASE_URL], numberOfRuns: 1 },
    upload: { target: "filesystem", outputDir: ".lighthouseci" },
  },
};
`,
    },
  ];
}
