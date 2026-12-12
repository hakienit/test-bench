import "../../../scripts/realpath-tmpdir.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

// Electron tests of the unpackaged desktop shell (TB-039). They open real windows, so the default `pnpm test:e2e` skips them
// and prints a `desktop e2e:` line. `pnpm test:e2e:desktop` builds and runs them natively, with windows. The CI job
// `desktop-e2e` runs the same command on every pull request and push to main, on Linux under xvfb; only that job sets TB_E2E_NO_SANDBOX=1
// (a container has no user namespace sandbox; `launch.ts` turns it into --no-sandbox). What that run does not prove stays
// in MANUAL.md. Each test starts its own app on a temporary data directory and Electron profile. One worker: ports 4319-4338
// are shared. With CI set the html report and the test results go to apps/desktop/playwright-report and test-results (the
// job's artifacts); otherwise the results stay in the temporary folder.
export default defineConfig({
  testDir: ".",
  testMatch: ["desktop.spec.ts", "updates.spec.ts", "local-clone.spec.ts", "launcher-ui.spec.ts", "updates-ui.spec.ts", "trace.spec.ts", "manual-leave.spec.ts", "manual-browser.spec.ts", "notifications.spec.ts", "stop-log.spec.ts", "tb055a-workbook-picker.spec.ts", "tb093b-banner.spec.ts"],
  workers: 1,
  fullyParallel: false,
  // Starting the server (data directory ACL, migrations) and a run takes longer than a browser page.
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: "../playwright-report" }]] : [["list"]],
  outputDir: process.env.CI ? "../test-results" : join(tmpdir(), "tb-desktop-e2e-results"),
});
