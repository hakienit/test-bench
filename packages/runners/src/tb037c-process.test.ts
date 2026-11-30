// TB-037 slice 037c, criteria 17 and 18 (NO-GO branch of the Windows spike, Decision 6): Windows has no containment helper, so a
// suite run that asks for containment starts as before and logs one `runner: containment-unavailable` note; its exit code, lines
// and result are untouched. POSIX never logs the note.
// Criteria 15 and 16 (a suite's detached descendant ends with the run, also when cancelled) are not met on Windows (NO-GO): no test.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { executeRun } from "./execute.ts";
import { runProcess } from "./process.ts";

const win = process.platform === "win32";
const NOTE = "runner: containment-unavailable\n";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb037c-process-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

const options = () => ({ cwd: base, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024 });

/** Runs `body` with process.stderr.write recorded (and swallowed), and returns the writes. */
async function stderrOf(t: TestContext, body: () => Promise<unknown>): Promise<string[]> {
  const writes: string[] = [];
  const spy = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => (writes.push(String(chunk)), true));
  try {
    await body();
  } finally {
    spy.mock.restore();
  }
  return writes;
}

const notes = (writes: string[]) => writes.filter((write) => write === NOTE);
const EXIT_3 = 'console.log("suite line"); console.error("suite error line"); process.exit(3);';

test("AC17: with containment requested a suite still completes with its own exit code, lines and result", async (t) => {
  const lines: Array<[string, string]> = [];
  let spawned: number | undefined;
  await stderrOf(t, async () => {
    const result = await runProcess({
      ...options(),
      argv: [process.execPath, "-e", EXIT_3],
      signal: new AbortController().signal,
      onLine: (line, stream) => lines.push([stream, line]),
      onSpawn: (pid) => (spawned = pid),
      contain: true,
    });
    assert.deepEqual(result, { exitCode: 3, timedOut: false, cancelled: false, outputLimited: false });
  });
  assert.deepEqual(lines.sort(), [["stderr", "suite error line"], ["stdout", "suite line"]]);
  assert.equal(typeof spawned, "number", "onSpawn gets the pid of the process that runs the suite");
});

test("AC17: a timeout and a cancel still end a contained-request run as they do without containment", async (t) => {
  await stderrOf(t, async () => {
    const timed = await runProcess({ ...options(), argv: [process.execPath, "-e", "setTimeout(() => {}, 60000)"], timeoutMs: 1000, signal: new AbortController().signal, onLine: () => {}, contain: true });
    assert.equal(timed.timedOut, true);
    const controller = new AbortController();
    const running = runProcess({ ...options(), argv: [process.execPath, "-e", 'console.log("up"); setTimeout(() => {}, 60000)'], signal: controller.signal, onLine: (line) => line === "up" && controller.abort(), contain: true });
    assert.equal((await running).cancelled, true);
  });
});

test("AC18: one containment-unavailable note per contained call on Windows, none on POSIX, none without the option", async (t) => {
  const run = (contain?: boolean) =>
    runProcess({ ...options(), argv: [process.execPath, "-e", "0"], signal: new AbortController().signal, onLine: () => {}, ...(contain === undefined ? {} : { contain }) });
  assert.equal(notes(await stderrOf(t, () => run(true))).length, win ? 1 : 0, "contain: true");
  assert.equal(notes(await stderrOf(t, () => run())).length, 0, "no option (the git calls)");
  assert.equal(notes(await stderrOf(t, () => run(false))).length, 0, "contain: false");
  assert.equal(notes(await stderrOf(t, async () => (await run(true), await run(true)))).length, win ? 2 : 0, "once per call, not once per process");
});

test("AC18: a suite run (executeRun) asks for containment, so it logs the note once on Windows and never on POSIX", async (t) => {
  // A project whose vitest is a stub that exits 0: only the call into runProcess matters here.
  const project = join(base, "project");
  await mkdir(join(project, "node_modules", "vitest"), { recursive: true });
  await writeFile(join(project, "node_modules", "vitest", "vitest.mjs"), "process.exit(0);\n");
  let outcome: Awaited<ReturnType<typeof executeRun>> | undefined;
  const writes = await stderrOf(t, async () => {
    outcome = await executeRun({
      kind: "vitest",
      cwd: project,
      args: [],
      env: {},
      secrets: [],
      artifactsDir: join(base, "artifacts"),
      scratchDir: join(base, "scratch"),
      timeoutMs: 60_000,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
  });
  assert.notEqual(outcome?.errorCode, "tool-not-installed", "the stub vitest was found and started");
  assert.equal(notes(writes).length, win ? 1 : 0);
});
