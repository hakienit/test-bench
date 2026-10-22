import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { runSandboxed } from "../import/worker-process.mjs";
import { sandboxDeadlineMs, useTestDeadline } from "./index.ts";

// This file never calls useTestDeadline: it shows what a shipped build does.
test("TB-010 AC3: without the test setting the sandbox deadline is 5 000 ms", () => {
  assert.equal(sandboxDeadlineMs(), 5_000);
});

test("TB-010 AC1: a script that outlasts the default deadline is killed with TIMEOUT, not before 5 000 ms", async () => {
  const start = performance.now();
  const result = await runSandboxed("sandbox-probe.fixture.mjs", ["slow"], Buffer.alloc(0));
  const elapsed = performance.now() - start;
  assert.deepEqual(result, { ok: false, code: "TIMEOUT" });
  assert.ok(elapsed >= 5_000, "elapsed " + Math.round(elapsed) + " ms");
});

test("TB-010: useTestDeadline refuses outside a test run and leaves the deadline at 5 000 ms", () => {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    assert.throws(() => useTestDeadline(), /test runs only/);
  } finally {
    process.env.NODE_TEST_CONTEXT = saved;
  }
  assert.equal(sandboxDeadlineMs(), 5_000);
});
