import assert from "node:assert/strict";
import fsp, { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeRun, type ProgressEvent, redactor, resolveTool, type RunSpec } from "./index.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const TOKEN = "canary-runner-4be1-do-not-leak";
let base: string;

// Playwright's own Chromium (`playwright install chromium`) and the system libraries it needs; a bare CI image has neither.
const playwright = createRequire(createRequire(join(SAMPLE, "package.json")).resolve("@playwright/test"))("playwright");
const pwBrowser: boolean = await playwright.chromium.launch().then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);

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

test("redactor finds a CRLF value with LF ends, and a long base64 form with line breaks inside it", () => {
  const crlf = "line one of a key\r\nline two of a key\r\n";
  assert.equal(redactor([crlf])("a line one of a key\nline two of a key\n b"), "a [secret] b");
  assert.equal(redactor([crlf])(Buffer.from(crlf.replaceAll("\r\n", "\n")).toString("base64")), "[secret]");
  const wrapped = (secret: string, width: number) => Buffer.from(secret).toString("base64").match(new RegExp(`.{1,${width}}`, "g"))!.join("\n");
  const secret = "s3cr3t/value+with=odd chars ".repeat(4);
  for (const width of [64, 76]) assert.equal(redactor([secret])(`x ${wrapped(secret, width)} y`), "x [secret] y", String(width));
  assert.equal(redactor([secret])("a b64 of something else:\nQUJD\nREVG"), "a b64 of something else:\nQUJD\nREVG", "line breaks do not join ordinary text");
  // A 64 KB secret (the vault's largest), wrapped; two lines before and after it keep their own breaks.
  const huge = "0123456789abcdef".repeat(4096);
  assert.equal(redactor([huge])(`one\n\ntwo ${wrapped(huge, 76)}\n\nthree`), "one\n\ntwo [secret]\n\nthree");
  assert.equal(redactor([huge, secret])(`${wrapped(huge, 64)}\n${wrapped(secret, 64)}`), "[secret]\n[secret]", "two secrets, one line apart");
  assert.equal(redactor(["short"])(wrapped("short", 4)), wrapped("short", 4), "a short form is never matched across breaks");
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

test("playwright run: CTRF results, artifacts in the run folder and grep reruns", async (t) => {
  if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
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

/** A stand-in vitest that prints progress lines and writes a CTRF report holding the secrets it was given; returns its project. */
async function fakeVitest(): Promise<string> {
  const project = join(base, "fake-tool");
  await mkdir(join(project, "node_modules", "vitest"), { recursive: true });
  await writeFile(
    join(project, "node_modules", "vitest", "vitest.mjs"),
    `import { writeFileSync } from "node:fs";
const [quote, slash, tab] = [process.env.S_QUOTE, process.env.S_SLASH, process.env.S_TAB];
console.log("TEST_BENCH_PROGRESS:" + JSON.stringify({ code: "test-finished", caseId: "SUM01", status: "failed", title: "x".repeat(236) + quote }));
console.log("TEST_BENCH_PROGRESS:" + JSON.stringify({ code: "test-started", title: slash + " " + tab }));
const test = { name: "x".repeat(236) + slash, filePath: "src/" + quote + "/" + tab + ".test.ts", status: "failed", message: "m".repeat(496) + tab + quote, extra: { caseId: "SUM01" } };
writeFileSync(process.env.TEST_BENCH_CTRF, JSON.stringify({ reportFormat: "CTRF", results: { tests: [test] } }));
process.exit(1);
`,
  );
  return project;
}

test("secrets JSON escapes or a cut would hide are redacted from events and every result field", async () => {
  const project = await fakeVitest();
  const values =['hunter2"pw', "back\\slash-pw", "tab\there-pw"];
  const run = spec("escaped-secrets", {
    cwd: project,
    secrets: [
      { name: "S_QUOTE", kind: "env", value: values[0]! },
      { name: "S_SLASH", kind: "env", value: values[1]! },
      { name: "S_TAB", kind: "env", value: values[2]! },
    ],
  });
  const outcome = await executeRun(run);
  assert.equal(outcome.errorCode, "suite-failed", JSON.stringify(outcome));
  const [result] = outcome.results;
  assert.ok(result!.file?.includes("[secret]") && result!.title.startsWith("x".repeat(236) + "[sec"));
  assert.equal(run.events.length, 2);
  // Stored strings as they are (not JSON text, where the secrets would be escaped too); control characters become spaces.
  const stored = [result!.title, result!.file, result!.message, ...run.events.map((event) => event.title)].join("\n");
  // No secret, and not the start a cut at 240 or 500 characters would have kept.
  for (const value of values.map((value) => value.replace(/\t/g, " "))) assert.ok(!stored.includes(value.slice(0, 4)), value);
});

test("a scratch folder that cannot be removed is retried, then kept with a log line naming no secret; the run still reports", async () => {
  const project = await fakeVitest();
  const run = spec("scratch-stuck", { cwd: project, secrets: [{ name: "STUCK_KEY", kind: "file", value: "stuck-secret-value" }] });
  const calls: Array<Parameters<typeof fsp.rm>[1]> = [];
  const original = fsp.rm;
  // As on Windows when a process left behind holds the secret file open.
  fsp.rm = (async (path: string, options?: Parameters<typeof fsp.rm>[1]) => {
    if (path === run.scratchDir) {
      calls.push(options);
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${join(path, "secret-STUCK_KEY")}'`), { code: "EBUSY" });
    }
    return original(path, options);
  }) as typeof fsp.rm;
  syncBuiltinESMExports();
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  let outcome: Awaited<ReturnType<typeof executeRun>>;
  try {
    outcome = await executeRun(run);
  } finally {
    process.stderr.write = write;
    fsp.rm = original;
    syncBuiltinESMExports();
  }
  assert.equal(outcome.errorCode, "suite-failed");
  assert.equal(calls[0]?.maxRetries, 3);
  const log = lines.join("");
  assert.match(log, /runner: scratch-kept scratch\n/);
  assert.ok(!log.includes("STUCK_KEY") && !log.includes("stuck-secret-value"), log);
  await rm(run.scratchDir, { recursive: true, force: true });
});

test("a missing tool or working directory is an error before anything runs", async () => {
  assert.equal((await executeRun(spec("lh", { kind: "lighthouse" }))).errorCode, "tool-not-installed");
  assert.equal((await executeRun(spec("nodir", { cwd: join(base, "missing") }))).errorCode, "tool-not-installed");
});
