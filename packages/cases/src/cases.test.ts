import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runSandboxed } from "../import/worker-process.mjs";
import { caseTemplate, EXPORT_FORMATS, exportCases, extractText, importCases, runReport, sandboxDeadlineMs, useTestDeadline } from "./index.ts";

// Sandbox runs in these tests share the machine with other suites; they get the test deadline (TB-010).
useTestDeadline();

test("TB-010 AC4: the test deadline is 60 000 ms", () => {
  assert.equal(sandboxDeadlineMs(), 60_000);
});

test("TB-010 AC2: a script slower than the production deadline answers under the test deadline", async () => {
  assert.deepEqual(await runSandboxed("sandbox-probe.fixture.mjs", ["slow"], Buffer.alloc(0)), { ok: true });
});

test("extracts plain text from PDF and DOCX requirement files", async () => {
  for (const format of ["pdf", "docx"] as const) {
    const result = await extractText(format, (await caseTemplate(format)).buffer);
    assert.equal(result.ok, true, format);
    assert.match(result.ok ? result.text : "", /LOGIN-01/);
  }
  assert.equal((await extractText("exe", Buffer.from(""))).ok, false);
});

test("every template imports, and JSON, CSV and XLSX exports import again unchanged", async () => {
  for (const format of EXPORT_FORMATS) {
    const imported = await importCases(format, (await caseTemplate(format)).buffer);
    assert.equal(imported.ok, true, format + ": " + JSON.stringify(imported));
    if (!imported.ok) continue;
    assert.equal(imported.result.cases[0]?.id, "LOGIN-01");
    if (format === "json" || format === "csv" || format === "xlsx") {
      // CSV export puts ' before formula-like cells; import must take it off again.
      const cases = [...imported.result.cases, { ...imported.result.cases[0]!, id: "LOGIN-02", module: "=Auth", title: "-1 day expiry" }];
      const again = await importCases(format, (await exportCases(format, cases)).buffer);
      assert.deepEqual(again.ok && again.result.cases, cases, format);
    }
  }
});

test("exports more cases than one import accepts", async () => {
  const one = { module: "M", title: "T", category: "functional", priority: "high", preconditions: [], steps: [{ action: "a", expected: "e" }], tags: [] };
  const cases = Array.from({ length: 501 }, (_, index) => ({ ...one, id: "CASE-" + index }));
  const file = await exportCases("json", cases);
  assert.equal(JSON.parse(file.buffer.toString("utf8")).cases.length, 501);
});

test("rejects unknown formats, bad schemas, deep JSON and oversized uploads with a code", async () => {
  assert.equal((await importCases("exe", Buffer.from(""))).ok, false);
  const code = async (format: string, body: string | Buffer) => {
    const result = await importCases(format, Buffer.isBuffer(body) ? body : Buffer.from(body));
    return result.ok ? "ok" : result.code;
  };
  assert.equal(await code("json", '{"schemaVersion":1,"cases":[]}'), "CASE_COUNT");
  assert.equal(await code("json", "[".repeat(40) + "]".repeat(40)), "JSON_DEPTH");
  assert.equal(await code("json", Buffer.alloc(11 * 1024 * 1024, 32)), "UPLOAD_TOO_LARGE");
  assert.equal(await code("csv", "a,b\n1,2\n"), "TEMPLATE_INVALID");
  assert.equal(await code("xlsx", "not a zip"), "ZIP_INVALID");
});

// Started directly with a controlled environment, so Linux CI proves the non-darwin refusal.
const worker = fileURLToPath(new URL("../import/import-worker.mjs", import.meta.url));
const workerBody = JSON.stringify({ schemaVersion: 1, cases: [{ id: "LOGIN-01", module: "Auth", title: "Sign in", category: "functional", priority: "high", preconditions: [], steps: [{ action: "a", expected: "e" }], tags: [] }] });
const answer = (extra: Record<string, string>) => {
  const out = spawnSync(process.execPath, [worker, "json"], { input: workerBody, env: { PATH: process.env.PATH ?? "", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...extra }, encoding: "utf8" });
  const parsed = JSON.parse(out.stdout);
  return parsed.ok ? "ok" : parsed.code;
};

test("TB-022 A3: on Windows the worker accepts WINDIR, which Windows adds in upper case", { skip: process.platform !== "win32" && "Windows only" }, () => {
  assert.equal(answer({ WINDIR: "x" }), "ok");
});

test("TB-022 A4: on Windows the folding is ASCII only: a name with a dotless i is refused", { skip: process.platform !== "win32" && "Windows only" }, () => {
  assert.equal(answer({ "USERPROFıLE": "x" }), "ENV_BLOCKED");
});

test("TB-022 A5: off Windows names compare exactly: WINDIR is refused", { skip: process.platform === "win32" && "not on Windows" }, () => {
  assert.equal(answer({ WINDIR: "x" }), "ENV_BLOCKED");
});

test("TB-014 AC7-9: the worker refuses variables outside its list and tolerates the macOS one on darwin only", () => {
  assert.equal(answer({}), "ok");
  assert.equal(answer({ TEST_BENCH_PROBE_SECRET: "synthetic" }), "ENV_BLOCKED");
  assert.equal(answer({ __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0" }), process.platform === "darwin" ? "ok" : "ENV_BLOCKED");
  assert.equal(answer({ __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0", TEST_BENCH_PROBE_SECRET: "synthetic" }), "ENV_BLOCKED");
});

test("the sandbox gets only safe variables and stops at its deadline", async () => {
  process.env.TEST_BENCH_PROBE_SECRET = "synthetic";
  const encoding = process.env.__CF_USER_TEXT_ENCODING;
  process.env.__CF_USER_TEXT_ENCODING = encoding ?? "0x1F5:0x0:0x0";
  try {
    const probe = await runSandboxed("sandbox-probe.fixture.mjs", [], Buffer.alloc(0));
    assert.ok(!(probe.keys as string[]).includes("TEST_BENCH_PROBE_SECRET"));
    // TB-014 AC10: the parent does not pass it; only macOS itself adds it to the new process.
    if (process.platform !== "darwin") assert.ok(!(probe.keys as string[]).includes("__CF_USER_TEXT_ENCODING"));
    assert.deepEqual(await runSandboxed("sandbox-probe.fixture.mjs", ["hang"], Buffer.alloc(0), { timeoutMs: 300 }), {
      ok: false,
      code: "TIMEOUT",
    });
  } finally {
    delete process.env.TEST_BENCH_PROBE_SECRET;
    if (encoding === undefined) delete process.env.__CF_USER_TEXT_ENCODING;
    else process.env.__CF_USER_TEXT_ENCODING = encoding;
  }
});

test("the sandbox cannot write, start processes or workers, or read outside its folders", async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has("--permission")) return t.skip("this Node has no permission model");
  assert.deepEqual(await runSandboxed("sandbox-probe.fixture.mjs", ["escape"], Buffer.alloc(0)), {
    write: false,
    spawn: false,
    worker: false,
    read: false,
  });
});

test("run reports exist in every format and neutralise spreadsheet formulas", async () => {
  const run = {
    id: "RUN-20261021T000000000Z-AAAAAAAA",
    label: "Unit",
    status: "failed",
    createdAt: "2026-10-21T00:00:00.000Z",
    durationMs: 1000,
    total: 1,
    passed: 0,
    failed: 1,
    skipped: 0,
    results: [{ caseId: "A01", title: "=HYPERLINK(1)", status: "failed", durationMs: 5, errorCode: "assertion-failed", message: "boom" }],
  };
  for (const format of EXPORT_FORMATS) {
    const report = await runReport(format, "Demo", [run]);
    assert.ok(report.buffer.length > 0, format);
  }
  const csv = (await runReport("csv", "Demo", [run])).buffer.toString("utf8");
  assert.match(csv, /'=HYPERLINK\(1\)/);
  // A `;`-separator locale splits unquoted cells at `;`: every cell must be quoted.
  run.results[0]!.message = "x;=HYPERLINK(2)";
  const semicolon = (await runReport("csv", "Demo", [run])).buffer.toString("utf8");
  assert.match(semicolon, /"x;=HYPERLINK\(2\)"/);
  assert.ok(semicolon.split(/\r?\n/).filter(Boolean).every((line) => line.startsWith('"')));
});
