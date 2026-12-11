import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { executeRun, openContained, parseCtrf, readContained } from "./index.ts";

// TB-059 slice a, runner side: attempts in the CTRF report, log capture, contained open.

let base: string;
before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-evidence-")));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

const report = (attempts: unknown) => ({
  reportFormat: "CTRF",
  results: { tests: [{ name: "t", status: "failed", extra: { caseId: "UI01", attempts } }] },
});
const one = (attachments: unknown[], extra: Record<string, unknown> = {}) => [{ attempt: 1, status: "failed", attachments, ...extra }];
const kept = (attachments: unknown[]) => parseCtrf(report(one(attachments)))[0]!.attempts![0]!.attachments.map((item) => item.path);

test("parseCtrf keeps attempts and drops paths out of the folder, bad types and bad attempts", () => {
  const good = { name: "trace", contentType: "application/zip", path: "playwright/t-1/trace.zip" };
  assert.deepEqual(kept([good]), ["playwright/t-1/trace.zip"]);
  for (const path of ["../bench.db", "a/../../x.png", "a\\..\\..\\x.png", "/etc/passwd", "\\\\host\\share\\x.png", "C:\\x.png", "c:x.png", "a\u0000.png", "a\n.png", "", "x".repeat(501)])
    assert.deepEqual(kept([{ ...good, path }]), [], JSON.stringify(path));
  for (const contentType of ["text/html; charset=utf-8", "IMAGE/PNG", "image", "x/" + "a".repeat(100), 3])
    assert.deepEqual(kept([{ ...good, contentType }]), [], String(contentType));
  for (const name of ["", "n".repeat(201), "a\u0007b", 5]) assert.deepEqual(kept([{ ...good, name }]), [], String(name));
  assert.deepEqual(kept([null, "x", { ...good, path: undefined }]), []);
  assert.equal(kept(Array.from({ length: 25 }, () => good)).length, 20, "at most 20 per attempt");

  const attempts = parseCtrf(
    report([
      { attempt: 1, status: "failed", error: "Error: boom\r\n\tat x\u0000\u001b[31m\u009b", attachments: [good] },
      { attempt: 2, status: "passed", error: "ignored on a pass", attachments: [] },
      { attempt: 0, status: "failed", attachments: [] },
      { attempt: 21, status: "failed", attachments: [] },
      { attempt: 1.5, status: "failed", attachments: [] },
      { attempt: 3, status: "timedOut", attachments: [] },
      { attempt: 4, status: "failed", error: "e".repeat(16 * 1024 + 1) },
    ]),
  )[0]!.attempts!;
  assert.deepEqual(attempts, [
    { attempt: 1, status: "failed", error: "Error: boom\n\tat x[31m", attachments: [good] },
    { attempt: 2, status: "passed", attachments: [] },
    { attempt: 4, status: "failed", attachments: [] },
  ]);
  assert.equal(parseCtrf(report(Array.from({ length: 30 }, (_, n) => ({ attempt: (n % 20) + 1, status: "passed" }))))[0]!.attempts!.length, 20);
  // Other tools leave attempts out.
  assert.equal("attempts" in parseCtrf({ reportFormat: "CTRF", results: { tests: [{ name: "t", status: "passed" }] } })[0]!, false);
});

test("the Playwright reporter writes every attempt with its error and its attachments inside the artifacts folder", async () => {
  const reporters = resolve(dirname(fileURLToPath(import.meta.url)), "../reporters/playwright.mjs");
  // A .mjs the project's own Playwright loads; imported by URL so the type check leaves it alone.
  const { default: Reporter } = (await import(pathToFileURL(reporters).href)) as { default: new () => Record<string, (...args: unknown[]) => void> };
  const artifacts = join(base, "reporter", "artifacts");
  const ctrf = join(base, "reporter", "report.json");
  const saved = { ctrf: process.env.TEST_BENCH_CTRF, artifacts: process.env.TEST_BENCH_ARTIFACTS };
  process.env.TEST_BENCH_CTRF = ctrf;
  process.env.TEST_BENCH_ARTIFACTS = artifacts;
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const spec = {
      id: "t1",
      title: "UI01 page",
      retries: 2,
      location: { file: join(base, "e2e", "page.spec.mjs") },
      titlePath: () => ["", "chromium", "page.spec.mjs", "UI01 page"],
    };
    const reporter = new Reporter();
    reporter.onBegin!({}, { allTests: () => [spec] });
    const inside = (...parts: string[]) => join(artifacts, "playwright", ...parts);
    reporter.onTestEnd!(spec, {
      retry: 0,
      status: "timedOut",
      duration: 5,
      error: { message: "\u001b[31mTimeout 5000ms\u001b[39m exceeded", stack: "Error: waiting\n    at page.spec.mjs:3:1" },
      attachments: [
        { name: "trace", contentType: "application/zip", path: inside("ui01", "trace.zip") },
        { name: "screenshot", contentType: "image/png", path: inside("ui01", "test-failed-1.png") },
        { name: "leak", contentType: "text/plain", path: join(base, "bench.db") },
        { name: "inline", contentType: "text/plain", body: "x" },
      ],
    });
    reporter.onTestEnd!(spec, {
      retry: 1,
      status: "passed",
      duration: 3,
      attachments: [{ name: "video", contentType: "video/webm", path: inside("ui01-retry1", "video.webm") }],
    });
    reporter.onEnd!();
    const [result] = JSON.parse(await readFile(ctrf, "utf8")).results.tests;
    assert.equal(result.flaky, true);
    assert.equal(result.message, undefined, "message stays as before: only for a failed result");
    assert.deepEqual(result.extra.attempts, [
      {
        attempt: 1,
        status: "failed",
        error: "Timeout 5000ms exceeded\n\nError: waiting\n    at page.spec.mjs:3:1",
        attachments: [
          { name: "trace", contentType: "application/zip", path: "playwright/ui01/trace.zip" },
          { name: "screenshot", contentType: "image/png", path: "playwright/ui01/test-failed-1.png" },
        ],
      },
      { attempt: 2, status: "passed", attachments: [{ name: "video", contentType: "video/webm", path: "playwright/ui01-retry1/video.webm" }] },
    ]);
    assert.equal(parseCtrf(JSON.parse(await readFile(ctrf, "utf8")))[0]!.attempts!.length, 2);
  } finally {
    process.stderr.write = write;
    process.env.TEST_BENCH_CTRF = saved.ctrf;
    process.env.TEST_BENCH_ARTIFACTS = saved.artifacts;
    if (saved.ctrf === undefined) delete process.env.TEST_BENCH_CTRF;
    if (saved.artifacts === undefined) delete process.env.TEST_BENCH_ARTIFACTS;
  }
});

/** A stand-in vitest that prints `script` and exits 1 after writing an empty CTRF report. */
async function fakeTool(name: string, script: string): Promise<string> {
  const project = join(base, name);
  await mkdir(join(project, "node_modules", "vitest"), { recursive: true });
  await writeFile(
    join(project, "node_modules", "vitest", "vitest.mjs"),
    `import { writeFileSync } from "node:fs";\n${script}\nwriteFileSync(process.env.TEST_BENCH_CTRF, JSON.stringify({ reportFormat: "CTRF", results: { tests: [] } }));\nprocess.exitCode = 1;\n`,
  );
  return project;
}

const run = (name: string, cwd: string, secrets: Array<{ name: string; kind: "env" | "file"; value: string }> = []) =>
  executeRun({
    kind: "vitest",
    cwd,
    args: [],
    env: {},
    secrets,
    artifactsDir: join(base, name, "artifacts"),
    scratchDir: join(base, name, "scratch"),
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    onEvent: () => {},
  });

test("logs hold stdout and stderr without progress lines, with secrets redacted even across a line break or in base64", async () => {
  const split = "first-half-of-a-key\nsecond-half-of-a-key";
  const encoded = "base64-only-secret-value";
  const project = await fakeTool(
    "logs",
    `console.log("starting");
console.log(process.env.SPLIT);
console.log("token " + Buffer.from(process.env.ENCODED).toString("base64"));
console.error("TEST_BENCH_PROGRESS:" + JSON.stringify({ code: "tests-collected", total: 1 }));
console.error("a warning");`,
  );
  const outcome = await run("logs", project, [
    { name: "SPLIT", kind: "env", value: split },
    { name: "ENCODED", kind: "env", value: encoded },
  ]);
  assert.equal(outcome.artifactsReadable, true);
  assert.equal(outcome.logs.stdout, "starting\n[secret]\ntoken [secret]\n");
  assert.equal(outcome.logs.stderr, "a warning\n");
  for (const part of [...split.split("\n"), Buffer.from(encoded).toString("base64")]) assert.ok(!JSON.stringify(outcome.logs).includes(part), part);

  const quiet = await run("quiet", await fakeTool("quiet", ""));
  assert.deepEqual(quiet.logs, { stdout: "", stderr: "" });
  const missing = await run("missing", join(base, "nowhere"));
  assert.deepEqual([missing.errorCode, missing.logs, missing.artifactsReadable], ["tool-not-installed", { stdout: "", stderr: "" }, true]);
});

test("a file secret with CRLF line ends and a base64 form wrapped at 64 or 76 columns are redacted from the logs", async () => {
  const body = ["QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo", "MDEyMzQ1Njc4OWFiY2RlZmdoaWprbG1ub3A", "cXJzdHV2d3h5ekFCQ0RFRkdISUpLTE1OT1A"];
  const pem = [["-----BEGIN", "PRIVATE KEY-----"].join(" "), ...body, "-----END PRIVATE KEY-----", ""].join("\r\n");
  const long = "a long token that a tool prints base64 wrapped, " + "0123456789".repeat(12);
  const project = await fakeTool(
    "crlf",
    `import { readFileSync } from "node:fs";
console.log(readFileSync(process.env.KEY, "utf8"));
const wrapped = Buffer.from(process.env.LONG).toString("base64");
for (const width of [64, 76]) console.log("wrapped " + width + ":\\n" + wrapped.match(new RegExp(".{1," + width + "}", "g")).join("\\n"));`,
  );
  const outcome = await run("crlf", project, [
    { name: "KEY", kind: "file", value: pem },
    { name: "LONG", kind: "env", value: long },
  ]);
  assert.equal(outcome.logs.stdout, "[secret]\nwrapped 64:\n[secret]\nwrapped 76:\n[secret]\n");
  const encoded = Buffer.from(long).toString("base64");
  for (const part of [...body, encoded.slice(0, 64), encoded.slice(64, 128)]) assert.ok(!outcome.logs.stdout.includes(part), part);
});

test("5 MB of output gives a log of at most 2 MiB whose last line is [truncated]", async () => {
  const project = await fakeTool("big", `const line = "x".repeat(1023) + "\\n"; for (let n = 0; n < 5 * 1024; n++) process.stdout.write(line);`);
  const outcome = await run("big", project);
  const bytes = Buffer.byteLength(outcome.logs.stdout);
  assert.ok(bytes <= 2 * 1024 * 1024 && bytes > 2 * 1024 * 1024 - 2048, String(bytes));
  const lines = outcome.logs.stdout.split("\n");
  assert.equal(lines.at(-1), "[truncated]");
  assert.ok(lines.slice(0, -1).every((line) => line === "x".repeat(1023)));
});

// Windows may refuse symlinks without privileges: those checks are skipped there.
const link = (target: string, path: string, type?: "dir") => symlink(target, path, type).then(() => true, () => false);

test("openContained gives a handle and size for a regular file inside the root, and null otherwise", async (t) => {
  const root = join(base, "contained", "run");
  await mkdir(join(root, "sub"), { recursive: true });
  await writeFile(join(root, "sub", "trace.zip"), "PK\u0003\u0004data");
  await writeFile(join(base, "contained", "bench.db"), "secret database");

  const opened = await openContained(join(root, "sub", "trace.zip"), root, 100);
  assert.ok(opened);
  try {
    assert.equal(opened.size, 8);
    const head = Buffer.alloc(4);
    await opened.handle.read(head, 0, 4, 0);
    assert.deepEqual([...head], [0x50, 0x4b, 0x03, 0x04]);
  } finally {
    await opened.handle.close();
  }
  assert.equal(await openContained(join(root, "sub", "trace.zip"), root, 7), null, "over the limit");
  assert.equal(await openContained(join(root, "sub"), root, 100), null, "a directory");
  assert.equal(await openContained(join(root, "..", "bench.db"), root, 100), null, "outside the root");
  assert.equal(await openContained(join(root, "nope.zip"), root, 100), null, "missing");
  assert.equal(await openContained(join(root, "sub", "trace.zip"), join(base, "gone"), 100), null, "missing root");
  assert.equal((await readContained(join(root, "sub", "trace.zip"), root, 100))?.length, 8, "readContained reads through it");

  if (!(await link(join(base, "contained", "bench.db"), join(root, "leak.zip")))) return t.skip("no symlink privilege");
  assert.equal(await openContained(join(root, "leak.zip"), root, 100), null, "a link out");
  assert.ok(await link(join(root, "sub", "trace.zip"), join(root, "same.zip")));
  assert.equal(await openContained(join(root, "same.zip"), root, 100), null, "a link that stays inside is still a link");
  assert.ok(await link(join(base, "contained"), join(root, "up"), "dir"));
  assert.equal(await openContained(join(root, "up", "bench.db"), root, 100), null, "a linked folder out");
});

test("openContained refuses a FIFO without blocking", { skip: process.platform !== "linux" }, async () => {
  const root = join(base, "fifo");
  await mkdir(root, { recursive: true });
  execFileSync("mkfifo", [join(root, "video.webm")]);
  assert.equal(await openContained(join(root, "video.webm"), root, 100), null);
});
