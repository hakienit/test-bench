import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseCtrf } from "./index.ts";

// TB-059b: each attempt carries the number of its first failed numbered step; the parser keeps a whole number 1-500 only.

const REPORTERS = resolve(dirname(fileURLToPath(import.meta.url)), "../reporters");

test("the Playwright reporter writes failedStep on a failed attempt only", async () => {
  const { default: Reporter } = (await import(pathToFileURL(join(REPORTERS, "playwright.mjs")).href)) as { default: new () => Record<string, (...args: unknown[]) => void> };
  const base = await realpath(await mkdtemp(join(tmpdir(), "tb-failed-step-")));
  const ctrf = join(base, "report.json");
  const saved = process.env.TEST_BENCH_CTRF;
  process.env.TEST_BENCH_CTRF = ctrf;
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const spec = { id: "t1", title: "UI01 save", retries: 3, location: { file: join(base, "a.spec.ts") }, titlePath: () => ["", "dev", "a.spec.ts", "UI01 save"] };
    const reporter = new Reporter();
    reporter.onBegin!({}, { allTests: () => [spec] });
    const step = (title: string, error?: object) => ({ title, category: "test.step", duration: 1, annotations: [], ...(error ? { error } : {}) });
    const attempt = (retry: number, status: string, steps: Array<[ReturnType<typeof step>, boolean?]>) => {
      const result = { retry, status, duration: 1, attachments: [] };
      for (const [item, endIt = true] of steps) {
        reporter.onStepBegin!(spec, result, item);
        if (endIt) reporter.onStepEnd!(spec, result, item);
      }
      reporter.onTestEnd!(spec, result);
    };
    attempt(0, "failed", [[step("1. Open")], [step("2. Save", { message: "boom" })], [step("3. Check", { message: "later" })]]);
    attempt(1, "failed", [[step("1. Open")], [step("2. Save"), false]]);
    attempt(2, "failed", [[step("unnumbered", { message: "x" })]]);
    attempt(3, "passed", [[step("1. Open")], [step("2. Save")]]);
    reporter.onEnd!();
    const attempts = JSON.parse(await readFile(ctrf, "utf8")).results.tests[0].extra.attempts;
    assert.deepEqual(attempts.map((item: { failedStep?: number }) => item.failedStep), [2, 2, undefined, undefined]);
    assert.equal("failedStep" in attempts[3], false, "a passed attempt has none");
  } finally {
    process.stderr.write = write;
    saved === undefined ? delete process.env.TEST_BENCH_CTRF : (process.env.TEST_BENCH_CTRF = saved);
    await rm(base, { recursive: true, force: true });
  }
});

test("parseCtrf keeps failedStep only as a whole number from 1 to 500", () => {
  const parse = (failedStep: unknown) =>
    parseCtrf({
      reportFormat: "CTRF",
      results: { tests: [{ name: "t", status: "failed", extra: { attempts: [{ attempt: 1, status: "failed", failedStep }] } }] },
    })[0]!.attempts![0]!;
  assert.equal(parse(2).failedStep, 2);
  assert.equal(parse(1).failedStep, 1);
  assert.equal(parse(500).failedStep, 500);
  for (const bad of [0, 501, 2.5, "2", -1, null, NaN, Infinity, true, {}, undefined]) {
    assert.equal("failedStep" in parse(bad), false, `dropped: ${String(bad)}`);
  }
});
