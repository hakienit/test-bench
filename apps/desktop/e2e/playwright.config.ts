import "../../../scripts/realpath-tmpdir.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

// Electron tests of the unpackaged desktop shell. Run from apps/desktop after `pnpm build`:
//   pnpm --filter @test-bench/desktop e2e
// Each test starts its own app on a temporary data directory and Electron profile. One worker: ports 4319-4338 are shared.
// On Linux without a user namespace sandbox (a container), set TB_E2E_NO_SANDBOX=1; a display is needed (xvfb-run).
export default defineConfig({
  testDir: ".",
  testMatch: ["desktop.spec.ts", "updates.spec.ts"],
  workers: 1,
  fullyParallel: false,
  // Starting the server (data directory ACL, migrations) and a run takes longer than a browser page.
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: [["list"]],
  outputDir: join(tmpdir(), "tb-desktop-e2e-results"),
});
