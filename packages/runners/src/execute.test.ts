import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeRun, type ProgressEvent, redactor, resolveTool, type RunSpec } from "./index.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const TOKEN = "canary-runner-4be1-do-not-leak";
let base: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-runner-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

function spec(name: string, overrides: Partial<RunSpec>): RunSpec & { events: ProgressEvent[] } {
  const events: ProgressEvent[] = [];
  return {
    kind: "vitest",
    cwd: SAMPLE,
    args: [],
    env: {},
    secrets: [],
    artifactsDir: join(base, name, "artifacts"),
    scratchDir: join(base, name, "scratch"),
    timeoutMs: 120_000,
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    events,
    ...overrides,
  };
}

test("redactor removes plain, URL-encoded and base64 forms", () => {
  const redact = redactor(["p@ss word", "ab"]);
  const value = "x p@ss word y " + encodeURIComponent("p@ss word") + " " + Buffer.from("p@ss word").toString("base64") + " ab";
  assert.equal(redact(value), "x [secret] y [secret] [secret] ab");
});

test("resolveTool finds the project's own runners", () => {
  assert.ok(resolveTool("vitest", SAMPLE)?.endsWith("vitest.mjs"));
  assert.ok(resolveTool("playwright", SAMPLE)?.endsWith("cli.js"));
  assert.equal(resolveTool("lighthouse", SAMPLE), null);
});

test("vitest run: results, live events, secrets as variables and files, scratch removed", async () => {
  const run = spec("vitest-pass", {
    secrets: [
      { name: "SAMPLE_TOKEN", kind: "env", value: TOKEN },
      { name: "SAMPLE_KEY_FILE", kind: "file", value: '{"ok":true}' },
    ],
  });
  const outcome = await executeRun(run);
  assert.equal(outcome.status, "passed", JSON.stringify(outcome));
  assert.deepEqual(
    outcome.results.map((item) => item.caseId).sort(),
    ["ENV01", "ENV02", "SUM01", "SUM02", "SUM03"],
  );
  assert.ok(run.events.some((event) => event.code === "test-finished" && event.caseId === "SUM01"));
  await assert.rejects(stat(run.scratchDir));
});

test("vitest failure: failed status and the secret redacted from the failure message", async () => {
  const run = spec("vitest-fail", {
    env: { SAMPLE_FAIL: "1", SAMPLE_LEAK: "1" },
    secrets: [
      { name: "SAMPLE_TOKEN", kind: "env", value: TOKEN },
      { name: "SAMPLE_KEY_FILE", kind: "file", value: '{"ok":true}' },
    ],
  });
  const outcome = await executeRun(run);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.errorCode, "suite-failed");
  const failed = outcome.results.filter((item) => item.status === "failed").map((item) => item.caseId).sort();
  assert.deepEqual(failed, ["ENV02", "SUM02"]);
  assert.ok(!JSON.stringify(outcome).includes(TOKEN));
  assert.ok(!JSON.stringify(run.events).includes(TOKEN));
});

test("timeout and cancel end the process tree", async () => {
  const slow = await executeRun(spec("timeout", { env: { SAMPLE_SLOW: "1" }, timeoutMs: 4000 }));
  assert.equal(slow.errorCode, "timeout");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 3000);
  const cancelled = await executeRun(spec("cancel", { env: { SAMPLE_SLOW: "1" }, signal: controller.signal }));
  assert.equal(cancelled.status, "cancelled");
});

test("playwright run: CTRF results, artifacts in the run folder and grep reruns", async () => {
  const all = spec("pw", { kind: "playwright", env: { SAMPLE_FAIL: "1" } });
  const outcome = await executeRun(all);
  assert.equal(outcome.status, "failed");
  assert.deepEqual(
    outcome.results.map((item) => [item.caseId, item.status]).sort(),
    [
      ["UI01", "passed"],
      ["UI02", "failed"],
    ],
  );
  assert.ok((await readdir(all.artifactsDir, { recursive: true })).some((file) => file.endsWith("page.png")));

  const rerun = await executeRun(spec("pw-rerun", { kind: "playwright", grep: "\\bUI01\\b" }));
  assert.deepEqual(rerun.results.map((item) => item.caseId), ["UI01"]);
});

test("a missing tool or working directory is an error before anything runs", async () => {
  assert.equal((await executeRun(spec("lh", { kind: "lighthouse" }))).errorCode, "tool-not-installed");
  assert.equal((await executeRun(spec("nodir", { cwd: join(base, "missing") }))).errorCode, "tool-not-installed");
});
