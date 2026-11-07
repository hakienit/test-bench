import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { IDLE_TIMEOUT_MS, runConfined, runJob, runnerReady, unlockTree, writeRunEnv } from "./confined.ts";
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
// TB-011 AC24: /idle that never answers, so the app's own timeout decides how long it waits.
let idleSilent = false;
let idleCalls = 0;
// TB-011 AC22: the full request target of every /idle call, so the test sees which id was asked about.
const idleTargets: string[] = [];

const pipe = (name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\tb-${name}-${randomUUID()}` : join(base, name + ".sock"));

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-confined-"));
  socket = pipe("launcher");
  launcher = createServer((request, response) => {
    // By pathname: the app's /idle call carries `?run=<id>` (TB-011).
    const { pathname } = new URL(request.url ?? "/", "http://runner");
    if (pathname === "/healthz") return void response.writeHead(200).end("ok");
    if (pathname === "/idle") {
      idleCalls++;
      idleTargets.push(request.url ?? "");
      if (idleSilent) return;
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
    // TB-011 AC22: the launcher could not remove a container: that is not its clean word, the app must ask /idle.
    [(response) => response.writeHead(503).end('{"error":"removal-failed"}'), "runner-unavailable", true],
    [(response) => (ndjson(response, { error: "confinement-failed" }), response.end()), "confinement-failed", false],
    // TB-023 AC15: a run killed for memory; the launcher's last line already means the container is removed.
    [(response) => (ndjson(response, { s: "stdout", d: "Killed\n" }, { error: "out-of-memory" }), response.end()), "out-of-memory", false],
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

test("TB-023 AC15: an out-of-memory last line ends the run as error / out-of-memory with no exit code and no results, even with a report on disk", async () => {
  handle = (_request, response) => {
    const ctrf = { reportFormat: "CTRF", results: { tests: [{ name: "SUM01 adds", status: "passed", extra: { caseId: "SUM01" } }] } };
    void writeFile(join(base, "scratch", "report.ctrf.json"), JSON.stringify(ctrf)).then(() => (ndjson(response, { error: "out-of-memory" }), response.end()));
  };
  const idleBefore = idleCalls;
  const outcome = await executeRun(spec());
  assert.deepEqual([outcome.status, outcome.errorCode, outcome.exitCode, outcome.results], ["error", "out-of-memory", null, []]);
  assert.equal(idleCalls, idleBefore, "no /idle ask");
});

test("TB-023 AC16: exit 1 with a failed case and no out-of-memory line stays failed / suite-failed", async () => {
  handle = (_request, response) => {
    const ctrf = { reportFormat: "CTRF", results: { tests: [{ name: "SUM01 adds", status: "failed", message: "boom", extra: { caseId: "SUM01" } }] } };
    void writeFile(join(base, "scratch", "report.ctrf.json"), JSON.stringify(ctrf)).then(() => (ndjson(response, { exit: 1 }), response.end()));
  };
  const outcome = await executeRun(spec());
  assert.deepEqual([outcome.status, outcome.errorCode, outcome.exitCode], ["failed", "suite-failed", 1]);
  assert.deepEqual(outcome.results.map((item) => item.caseId), ["SUM01"]);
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
  assert.equal(idleTargets.at(-1), "/idle?run=" + RUN_ID, "TB-011 AC22: asked about its own run");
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
  assert.equal(idleTargets.at(-1), "/idle?run=RUN-1-00000000", "TB-011 AC22: runConfined asks about the runId it was given");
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
  assert.deepEqual(idleTargets.slice(-2), Array(2).fill("/idle?run=" + JOB.jobId), "TB-011 AC22: a job asks about its own job id");
});

test("TB-011 AC22: a job refused with 503 removal-failed is not clean: the app asks /idle?run=<jobId> and keeps its word", async () => {
  handle = (_request, response) => response.writeHead(503).end('{"error":"removal-failed"}');
  const idleBefore = idleCalls;
  const confirmed = await runJob(jobOptions());
  assert.deepEqual([confirmed.refused, confirmed.started, confirmed.idle], ["runner-unavailable", false, true]);
  assert.equal(idleCalls, idleBefore + 1);
  assert.equal(idleTargets.at(-1), "/idle?run=" + JOB.jobId);
  idleStatus = 503;
  try {
    const unconfirmed = await runJob(jobOptions());
    assert.deepEqual([unconfirmed.refused, unconfirmed.idle], ["runner-unavailable", false], "the launcher's /idle did not confirm");
  } finally {
    idleStatus = 200;
  }
  // Other refusals stay clean: no container was ever made.
  handle = (_request, response) => response.writeHead(409).end('{"error":"busy"}');
  const before = idleCalls;
  const busy = await runJob(jobOptions());
  assert.deepEqual([busy.refused, busy.idle, idleCalls], ["busy", true, before]);
});

test("TB-011 AC22: a run refused with 503 removal-failed whose /idle does not confirm leaves idle false (the folder is kept)", async () => {
  handle = (_request, response) => response.writeHead(503).end('{"error":"removal-failed"}');
  idleStatus = 503;
  try {
    const run = await runConfined({
      socket,
      runId: RUN_ID,
      repository: SAMPLE,
      cwd: SAMPLE,
      argv: [process.execPath],
      timeoutMs: 60_000,
      maxOutputBytes: 1024,
      signal: new AbortController().signal,
      onLine: () => {},
    });
    assert.deepEqual([run.refused, run.idle], ["runner-unavailable", false]);
    assert.equal(idleTargets.at(-1), "/idle?run=" + RUN_ID);
  } finally {
    idleStatus = 200;
  }
});

test("TB-011 AC24: with no idleTimeoutMs, the wait for /idle really uses IDLE_TIMEOUT_MS (30 s): read off the socket, not waited out", async () => {
  assert.equal(IDLE_TIMEOUT_MS, 30_000);
  // Every socket timeout the app sets is recorded; the 30 s one is cut to 300 ms so the test stays fast.
  const asked: number[] = [];
  const original = Socket.prototype.setTimeout;
  const patched = mock.method(Socket.prototype, "setTimeout", function (this: Socket, ms: number, ...rest: [] ) {
    asked.push(ms);
    return original.call(this, ms === IDLE_TIMEOUT_MS ? 300 : ms, ...rest);
  });
  handle = (_request, response) => ndjson(response, { s: "stdout", d: "running\n" });
  idleSilent = true;
  const hangUp = { timeoutMs: 300, maxOutputBytes: 1024 * 1024, signal: new AbortController().signal, onLine: () => {} };
  try {
    const started = Date.now();
    const run = await runConfined({ ...hangUp, socket, runId: RUN_ID, repository: SAMPLE, cwd: SAMPLE, argv: [process.execPath] });
    assert.deepEqual([run.timedOut, run.idle], [true, false], "the silent /idle was not confirmed");
    assert.ok(Date.now() - started < 5000, "the test did not wait 30 s");
    assert.ok(asked.includes(IDLE_TIMEOUT_MS), `a run waits ${asked.join(", ")} ms, expected ${IDLE_TIMEOUT_MS}`);
    assert.equal(idleTargets.at(-1), "/idle?run=" + RUN_ID);

    asked.length = 0;
    const job = await runJob({ ...hangUp, socket, body: JOB });
    assert.deepEqual([job.timedOut, job.idle], [true, false]);
    assert.ok(asked.includes(IDLE_TIMEOUT_MS), `a job waits ${asked.join(", ")} ms, expected ${IDLE_TIMEOUT_MS}`);

    // The probe sees the option too: an explicit value replaces the default, so the check above is not vacuous.
    asked.length = 0;
    await runConfined({ ...hangUp, socket, runId: RUN_ID, repository: SAMPLE, cwd: SAMPLE, argv: [process.execPath], idleTimeoutMs: 777 });
    assert.ok(asked.includes(777) && !asked.includes(IDLE_TIMEOUT_MS), asked.join(", "));
  } finally {
    patched.mock.restore();
    idleSilent = false;
  }
});

test("TB-020 AC10: the only race: out-of-memory arrives and the timer fires before the stream ends: the result keeps out-of-memory (the kill came first)", async () => {
  // The timer is fake and fired by hand once the app has read the error, and the stream stays open: no wall clock decides the order
  // (at 300 ms a loaded machine fired the real timer before the error was read). A line sent after the error shows the app got there.
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    handle = (_request, response) => ndjson(response, { error: "out-of-memory" }, { s: "stdout", d: "after the error\n" });
    const lines: string[] = [];
    const result = await runJob(
      jobOptions({
        timeoutMs: 300,
        onLine: (line) => {
          lines.push(line);
          setImmediate(() => mock.timers.tick(300));
        },
      }),
    );
    assert.deepEqual(lines, ["after the error"], "the error was read before the timer fired");
    assert.deepEqual([result.refused, result.timedOut], ["out-of-memory", true]);
  } finally {
    mock.timers.reset();
  }
});
