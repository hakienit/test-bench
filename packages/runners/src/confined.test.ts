import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runConfined, runJob, runnerReady, unlockTree, writeRunEnv } from "./confined.ts";
import { executeRun, type ProgressEvent, type RunSpec } from "./index.ts";

// The app side of a hosted run (ADR 0005, C2): executeRun hands the run to a stand-in launcher on a socket.
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const TOKEN = "canary-confined-91c2-do-not-leak";
const RUN_ID = "RUN-20261023T101500Z-0A1B2C3D";
let base: string;
let socket: string;
let launcher: Server;
let handle: (request: IncomingMessage, response: ServerResponse, body: Record<string, unknown>) => void = () => {};
const seen: Array<{ body: Record<string, unknown>; env: string | null; closedEarly: Promise<boolean> }> = [];
// The stand-in launcher's /idle: 200 once "the container is removed"; anything else means it was not confirmed.
let idleStatus = 200;
let idleCalls = 0;

const pipe = (name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\tb-${name}-${randomUUID()}` : join(base, name + ".sock"));

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-confined-"));
  socket = pipe("launcher");
  launcher = createServer((request, response) => {
    if (request.url === "/healthz") return void response.writeHead(200).end("ok");
    if (request.url === "/idle") {
      idleCalls++;
      return void response.writeHead(idleStatus).end();
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      // run.env is read while the run is active, as run-exec would.
      const env = await readFile(join(base, body.runId === RUN_ID ? "scratch" : "none", "run.env"), "utf8").catch(() => null);
      const closedEarly = new Promise<boolean>((done) => response.on("close", () => done(!response.writableFinished)));
      seen.push({ body, env, closedEarly });
      handle(request, response, body);
    });
  });
  await new Promise<void>((done) => launcher.listen(socket, done));
});
after(async () => {
  await new Promise((done) => launcher.close(done));
  await rm(base, { recursive: true, force: true });
});

function spec(overrides: Partial<RunSpec> = {}): RunSpec & { events: ProgressEvent[] } {
  const events: ProgressEvent[] = [];
  return {
    kind: "vitest",
    cwd: SAMPLE,
    args: [],
    env: { SAMPLE_MODE: "ci" },
    secrets: [
      { name: "SAMPLE_TOKEN", kind: "env", value: TOKEN },
      { name: "SAMPLE_KEY_FILE", kind: "file", value: '{"ok":true}' },
    ],
    artifactsDir: join(base, "artifacts"),
    scratchDir: join(base, "scratch"),
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    confinement: { socket, runId: RUN_ID, repository: SAMPLE },
    events,
    ...overrides,
  };
}

const ndjson = (response: ServerResponse, ...items: unknown[]) => {
  response.writeHead(200, { "Content-Type": "application/x-ndjson" });
  for (const item of items) response.write(JSON.stringify(item) + "\n");
};

test("a confined run: the request carries no environment, run.env holds it, output and results come back", async () => {
  handle = (_request, response) => {
    const progress = 'TEST_BENCH_PROGRESS:{"code":"test-finished","caseId":"SUM01","status":"passed","completed":1}';
    const ctrf = { reportFormat: "CTRF", results: { tests: [{ name: "SUM01 adds", status: "failed", message: "got " + TOKEN, extra: { caseId: "SUM01" } }] } };
    void writeFile(join(base, "scratch", "report.ctrf.json"), JSON.stringify(ctrf)).then(() => {
      // A progress line split across two messages, on stderr like the reporters print it.
      ndjson(response, { s: "stderr", d: progress.slice(0, 20) }, { s: "stderr", d: progress.slice(20) + "\n" }, { s: "stdout", d: TOKEN + "\n" }, { exit: 1 });
      response.end();
    });
  };
  const run = spec();
  const idleBefore = idleCalls;
  const outcome = await executeRun(run);
  assert.equal(outcome.status, "failed", JSON.stringify(outcome));
  assert.equal(idleCalls, idleBefore, "the launcher's last line already means the container is removed");
  assert.equal(outcome.errorCode, "suite-failed");
  assert.deepEqual(outcome.results.map((item) => [item.caseId, item.message]), [["SUM01", "got [secret]"]]);
  assert.equal(run.events[0]?.caseId, "SUM01");

  const { body, env } = seen.at(-1)!;
  assert.deepEqual(Object.keys(body).sort(), ["argv", "cwd", "repository", "runId"]);
  assert.equal(body.runId, RUN_ID);
  assert.equal(body.repository, SAMPLE);
  assert.equal((body.argv as string[])[0], process.execPath);
  assert.ok(!JSON.stringify(body).includes(TOKEN), "no secret in the request");
  const entries = env!.split("\0");
  assert.equal(entries.pop(), "", "every entry ends with NUL");
  assert.ok(entries.includes("SAMPLE_TOKEN=" + TOKEN));
  assert.ok(entries.includes("SAMPLE_MODE=ci"));
  assert.ok(entries.includes("SAMPLE_KEY_FILE=" + join(base, "scratch", "secret-SAMPLE_KEY_FILE")));
  assert.ok(!entries.some((entry) => entry.startsWith("PATH=") || entry.startsWith("HOME=")), "the server's own variables stay out");
  await assert.rejects(stat(run.scratchDir), "scratch removed");
});

test("refusals and a launcher that goes away map to stable codes", async () => {
  // The last field: whether app must ask /idle before it touches the run's folders.
  const cases: Array<[(response: ServerResponse) => void, string, boolean]> = [
    [(response) => response.writeHead(400).end('{"error":"repository-not-allowed"}'), "repository-not-allowed", false],
    [(response) => response.writeHead(400).end('{"error":"invalid"}'), "runner-unavailable", false],
    [(response) => response.writeHead(409).end('{"error":"busy"}'), "runner-unavailable", false],
    [(response) => (ndjson(response, { error: "confinement-failed" }), response.end()), "confinement-failed", false],
    [(response) => (ndjson(response, { s: "stdout", d: "partial" }), response.end()), "runner-unavailable", true],
    [(response) => (ndjson(response), response.end("not json\n")), "runner-unavailable", true],
    [(response) => response.destroy(), "runner-unavailable", true],
  ];
  for (const [answer, code, asks] of cases) {
    handle = (_request, response) => answer(response);
    const idleBefore = idleCalls;
    const run = spec();
    const outcome = await executeRun(run);
    assert.equal(outcome.status, "error");
    assert.equal(outcome.errorCode, code);
    assert.equal(idleCalls, idleBefore + (asks ? 1 : 0), code);
    await assert.rejects(stat(run.scratchDir), "scratch removed");
  }
  const gone = await executeRun(spec({ confinement: { socket: pipe("nobody"), runId: RUN_ID, repository: SAMPLE } }));
  assert.equal(gone.errorCode, "runner-unavailable");
  assert.equal(await runnerReady(pipe("nobody")), false);
  assert.equal(await runnerReady(socket), true);
});

test("cancel, timeout and output overflow hang up, which tells the launcher to stop the container", async () => {
  handle = (_request, response) => ndjson(response, { s: "stdout", d: "running\n" });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const idleBefore = idleCalls;
  const cancelled = spec({ signal: controller.signal });
  assert.equal((await executeRun(cancelled)).status, "cancelled");
  assert.equal(await seen.at(-1)!.closedEarly, true);
  assert.equal(idleCalls, idleBefore + 1, "waited for the launcher to remove the container");
  await assert.rejects(stat(cancelled.scratchDir), "scratch removed once confirmed");

  const slow = await executeRun(spec({ timeoutMs: 300 }));
  assert.equal(slow.errorCode, "timeout");
  assert.equal(await seen.at(-1)!.closedEarly, true);

  handle = (_request, response) => ndjson(response, { s: "stdout", d: "x".repeat(2048) });
  const lines: string[] = [];
  const limited = await runConfined({
    socket,
    runId: "RUN-1-00000000",
    repository: SAMPLE,
    cwd: SAMPLE,
    argv: [process.execPath],
    timeoutMs: 60_000,
    maxOutputBytes: 1024,
    signal: new AbortController().signal,
    onLine: (line) => lines.push(line),
  });
  assert.equal(limited.outputLimited, true);
  assert.equal(limited.refused, null);
  assert.equal(await seen.at(-1)!.closedEarly, true);
});

test("an unconfirmed hang-up keeps the scratch folder untouched and reads nothing the run wrote", async () => {
  idleStatus = 503;
  const logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => (logged.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    handle = (_request, response) => {
      const ctrf = { reportFormat: "CTRF", results: { tests: [{ name: "SUM01 adds", status: "passed", extra: { caseId: "SUM01" } }] } };
      void writeFile(join(base, "scratch", "report.ctrf.json"), JSON.stringify(ctrf)).then(() => ndjson(response, { s: "stdout", d: "running\n" }));
    };
    const run = spec({ timeoutMs: 300 });
    const outcome = await executeRun(run);
    assert.equal(outcome.errorCode, "timeout");
    assert.deepEqual(outcome.results, [], "the report is not read");
    assert.ok((await stat(join(run.scratchDir, "report.ctrf.json"))).isFile(), "scratch kept");
    assert.ok(logged.some((line) => line.includes("scratch-kept " + RUN_ID)));
  } finally {
    process.stderr.write = write;
    idleStatus = 200;
    await rm(join(base, "scratch"), { recursive: true, force: true });
  }
});

test("run.env: only valid names, and mode 600", async () => {
  const dir = join(base, "env");
  await mkdir(dir);
  await writeRunEnv(join(dir, "ok.env"), { A_1: "x=y" });
  assert.equal(await readFile(join(dir, "ok.env"), "utf8"), "A_1=x=y\0");
  if (process.platform !== "win32") assert.equal((await stat(join(dir, "ok.env"))).mode & 0o777, 0o600);
  await assert.rejects(writeRunEnv(join(dir, "bad.env"), { "BAD-NAME": "x" }));
  await assert.rejects(writeRunEnv(join(dir, "nul.env"), { A: "x\0y" }));
  await assert.rejects(writeRunEnv(join(dir, "ok.env"), { A: "again" }), "an existing file is never reused");
});

test("unlockTree lets a scratch folder with a mode-000 directory be removed", { skip: process.platform === "win32" }, async () => {
  const dir = join(base, "locked");
  await mkdir(join(dir, "a", "b"), { recursive: true });
  await writeFile(join(dir, "a", "b", "f"), "x");
  await chmod(join(dir, "a"), 0);
  await unlockTree(dir);
  await rm(dir, { recursive: true });
  await assert.rejects(stat(dir));
});

// TB-020 (ADR 0011): the launcher's last line {"error":"out-of-memory"} of a repository job, as the app side reads it.
const JOB = { op: "install", jobId: "JOB-20261030T101500Z-0A1B2C3D", repository: "/data/repos/web" };
const jobOptions = (overrides: Partial<Parameters<typeof runJob>[0]> = {}) => ({
  socket,
  body: JOB,
  timeoutMs: 60_000,
  maxOutputBytes: 1024 * 1024,
  signal: new AbortController().signal,
  onLine: () => {},
  ...overrides,
});

test("TB-020 AC5, AC6, AC7: a job whose last line is out-of-memory: refused out-of-memory, no exit code, started, and idle without a /idle call (the container is already removed)", async () => {
  handle = (_request, response) => {
    ndjson(response, { s: "stderr", d: "npm ERR! Killed\n" }, { error: "out-of-memory" });
    response.end();
  };
  const idleBefore = idleCalls;
  const lines: string[] = [];
  const result = await runJob(jobOptions({ onLine: (line) => lines.push(line) }));
  assert.deepEqual([result.refused, result.exitCode, result.started, result.idle], ["out-of-memory", null, true, true]);
  assert.deepEqual([result.timedOut, result.cancelled, result.outputLimited], [false, false, false]);
  assert.equal(idleCalls, idleBefore, "the launcher's last line already means the container is removed");
  assert.deepEqual(lines, ["npm ERR! Killed"], "the output before the line is kept, the line itself is not output");
});

test("TB-020 AC5: out-of-memory counts only as the launcher's own last line: as a non-200 answer or as wrapped output it is not trusted", async () => {
  // A 4xx or 5xx body with the code is not one of the job refusals: the app treats it as an unreachable launcher.
  handle = (_request, response) => response.writeHead(500).end('{"error":"out-of-memory"}');
  const refused = await runJob(jobOptions());
  assert.equal(refused.refused, "runner-unavailable");
  assert.equal(refused.started, false);
  // Output that merely says it (wrapped as stdout) never counts.
  handle = (_request, response) => {
    ndjson(response, { s: "stdout", d: '{"error":"out-of-memory"}\n' }, { exit: 0 });
    response.end();
  };
  const printed = await runJob(jobOptions());
  assert.deepEqual([printed.refused, printed.exitCode], [null, 0]);
});

test("TB-020 AC10, AC11: a job that stays silent past the timeout ends timedOut with no refusal; one that is cancelled ends cancelled with no refusal; the app then waits for /idle", async () => {
  handle = (_request, response) => ndjson(response, { s: "stdout", d: "working\n" });
  const idleBefore = idleCalls;
  const slow = await runJob(jobOptions({ timeoutMs: 300 }));
  assert.deepEqual([slow.timedOut, slow.refused, slow.cancelled, slow.idle], [true, null, false, true], "timeout");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const cancelled = await runJob(jobOptions({ signal: controller.signal }));
  assert.deepEqual([cancelled.cancelled, cancelled.refused, cancelled.timedOut, cancelled.idle], [true, null, false, true], "cancel");
  assert.equal(idleCalls, idleBefore + 2, "each hang-up waited for the launcher to remove the container");
});

test("TB-020 AC10: the only race: out-of-memory arrives and the timer fires before the stream ends: the result keeps out-of-memory (the kill came first)", async () => {
  handle = (_request, response) => ndjson(response, { error: "out-of-memory" });
  const result = await runJob(jobOptions({ timeoutMs: 300 }));
  assert.deepEqual([result.refused, result.timedOut], ["out-of-memory", true]);
});
