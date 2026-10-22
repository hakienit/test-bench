// Stand-in for the project's own `vitest` (node_modules/vitest/vitest.mjs in the probe repository): Test Bench
// starts it like the real tool, as project code, and reads the CTRF report it writes to $TEST_BENCH_CTRF and its
// progress lines. It ignores its arguments (`run --reporter=...`). The checks are in checks.mjs.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runChecks } from "./checks.mjs";

const emit = (event) => process.stderr.write("TEST_BENCH_PROGRESS:" + JSON.stringify(event) + "\n");
// A 1x1 PNG, so the finished run has an artifact to list (criterion 16).
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

emit({ code: "runner-started", completed: 0 });
const start = Date.now();
const tests = await runChecks(emit);
const count = (status) => tests.filter((test) => test.status === status).length;
if (process.env.TEST_BENCH_ARTIFACTS) writeFileSync(join(process.env.TEST_BENCH_ARTIFACTS, "probe.png"), PNG);
const target = process.env.TEST_BENCH_CTRF;
mkdirSync(dirname(target), { recursive: true });
writeFileSync(
  target,
  JSON.stringify({
    reportFormat: "CTRF",
    specVersion: "0.0.0",
    results: { tool: { name: "probe" }, summary: { tests: tests.length, passed: count("passed"), failed: count("failed"), skipped: 0, pending: 0, other: 0, start, stop: Date.now() }, tests },
  }),
);
// The driver looks at the run's container while it is alive (criterion 18's neighbours: no health check, no extra mount).
await sleep(Number(process.env.PROBE_HOLD_MS || 0));
process.exitCode = count("failed") ? 1 : 0;
