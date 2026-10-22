import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { executeRun } from "./index.ts";

// TB-008 criterion 19: local mode behaves exactly as before. The 20 MiB cap that confined runs put on the files a run
// wrote is not applied to a run that executes on the host (it read any size before the ticket).
test("TB-008 AC19: a local run still reads a CTRF report over 20 MiB", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-local-report-"));
  try {
    const repo = join(base, "repo");
    await mkdir(join(repo, "node_modules", "vitest"), { recursive: true });
    await writeFile(
      join(repo, "node_modules", "vitest", "vitest.mjs"),
      `import { writeFileSync } from "node:fs";
const report = { reportFormat: "CTRF", specVersion: "0.0.0", results: { tool: { name: "stub" }, summary: {}, tests: [{ name: "BIG01 a large report", status: "passed", duration: 1, extra: { caseId: "BIG01" }, padding: "x".repeat(21 * 1024 * 1024) }] } };
writeFileSync(process.env.TEST_BENCH_CTRF, JSON.stringify(report));
`,
    );
    const outcome = await executeRun({
      kind: "vitest",
      cwd: repo,
      args: [],
      env: {},
      secrets: [],
      artifactsDir: join(base, "artifacts"),
      scratchDir: join(base, "scratch"),
      timeoutMs: 60_000,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    assert.equal(outcome.status, "passed");
    assert.deepEqual(outcome.results.map((item) => item.caseId), ["BIG01"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
