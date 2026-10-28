import "../../scripts/realpath-tmpdir.mjs";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const port = 4395;
// A fresh data directory per run; test switches are refused outside the OS temp folder.
// Workers load this file again; they reuse the main process's folder through the environment.
const scratch = (process.env.TB_E2E_SCRATCH ??= mkdtempSync(join(tmpdir(), "tb-web-e2e-")));
const dataDir = join(scratch, "data");
export const TOKEN = "e2e-token-0123456789abcdef";
const here = dirname(fileURLToPath(import.meta.url));
const agents = join(here, "e2e", "agents");

// A git copy of the sample project with a bare remote, for the AI workbench's code-changing jobs.
const GIT_SAMPLE = join(scratch, "sample-repo");
const sample = resolve(here, "../../examples/sample-project");
if (!process.env.TB_E2E_PREPARED) {
  process.env.TB_E2E_PREPARED = "1";
  cpSync(sample, GIT_SAMPLE, { recursive: true, filter: (source) => !/node_modules|test-results/.test(source) });
  symlinkSync(join(sample, "node_modules"), join(GIT_SAMPLE, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(join(GIT_SAMPLE, ".gitignore"), "node_modules\n");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd });
  git(scratch, "init", "-q", "--bare", "-b", "main", "remote.git");
  git(GIT_SAMPLE, "init", "-q", "-b", "main");
  git(GIT_SAMPLE, "add", ".");
  git(GIT_SAMPLE, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  git(GIT_SAMPLE, "remote", "add", "origin", join(scratch, "remote.git"));
}
process.env.TB_GIT_SAMPLE = GIT_SAMPLE;

export default defineConfig({
  testDir: "e2e",
  // One server and data directory for all tests.
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: {
    command: `pnpm build && node ../../packages/cli/bin/test-bench.mjs start --port ${port} --data-dir "${dataDir}" --insecure-memory-key --insecure-token ${TOKEN} --insecure-agent-scripts "${agents}"`,
    url: `http://127.0.0.1:${port}/index.html`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
