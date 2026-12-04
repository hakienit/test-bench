import assert from "node:assert/strict";
import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareDataDir } from "@test-bench/core";

// TB-084: the server writes one `[shutdown] <stage> <n> ms` line per stage of its stop, as the desktop shell starts it.

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// A URL, not a path: `--import` reads `D:\...` as a URL scheme on Windows.
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
const STAGES = ["begin", "runs", "agents", "closed", "exit"];
const SHAPE = /^\[(shutdown|stop)\] [a-z]+( [a-z]+)? \d+ ms$/;
let base = "";
const children = new Set<ChildProcess>();

interface Started {
  child: ChildProcess;
  /** The code of `exit`, or the signal name. */
  exit: Promise<number | null>;
  /** Everything the child wrote to stderr; resolves when the pipe is read to its end (`exit` can come first). */
  stderr: Promise<string>;
  ready: () => Promise<Record<string, unknown>>;
}

function start(args: string[], passphrase?: string): Started {
  const stdio: StdioOptions = [passphrase === undefined ? "ignore" : "pipe", "ignore", "pipe", "ipc"];
  const child = spawn(process.execPath, ["--import", HOOK, MAIN, ...args], { stdio });
  children.add(child);
  if (passphrase !== undefined) child.stdin!.end(passphrase + "\n");
  let text = "";
  child.stderr!.on("data", (chunk: Buffer) => (text += chunk));
  const exit = new Promise<number | null>((done) =>
    child.once("exit", (code) => {
      children.delete(child);
      done(code);
    }),
  );
  // The stream's own `close`, not the child's: after `child.disconnect()` the child's `close` never comes (seen on Node 26.8).
  const stderr = new Promise<string>((done) => child.stderr!.once("close", () => done(text)));
  const ready = () =>
    new Promise<Record<string, unknown>>((done, failed) => {
      const timer = setTimeout(() => failed(new Error(`no ready message within 30 s; stderr: ${text}`)), 30_000);
      child.on("message", (message: Record<string, unknown>) => {
        if (message.type !== "ready") return;
        clearTimeout(timer);
        done(message);
      });
      void exit.then(() => {
        clearTimeout(timer);
        failed(new Error(`exited before ready; stderr: ${text}`));
      });
    });
  return { child, exit, stderr, ready };
}

/** The exit code, or a message naming what did not end in time (a hang fails instead of stalling the run). */
async function endsWithin(server: Started, what: string, ms = 30_000): Promise<number | null | string> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((done) => (timer = setTimeout(() => done(`${what}: still running ${ms} ms later`), ms)));
  try {
    return await Promise.race([server.exit, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function desktopServer(name: string, passphrase?: string) {
  const dir = await prepareDataDir(join(base, name));
  const args = ["--port", String(await freePort()), "--data-dir", dir, passphrase === undefined ? "--insecure-memory-key" : "--passphrase-stdin"];
  return { dir, server: start(args, passphrase) };
}

const stageLines = (stderr: string) => stderr.split("\n").filter((line) => line.startsWith("[shutdown]"));

/** `[shutdown] <stage> <n> ms` split into its parts; fails on any other shape. */
function parse(line: string) {
  const match = /^\[shutdown\] ([a-z]+) (\d+) ms$/.exec(line);
  assert.ok(match, `a stage line: ${JSON.stringify(line)}`);
  return { stage: match[1]!, n: Number(match[2]) };
}

function assertOneSetOfStages(stderr: string) {
  const parsed = stageLines(stderr).map(parse);
  assert.deepEqual([...parsed.map((line) => line.stage)].sort(), [...STAGES].sort(), `one line per stage; stderr: ${stderr}`);
  assert.equal(parsed[0]!.stage, "begin", "begin comes first");
  assert.equal(parsed[0]!.n, 0, "begin is at 0 ms");
  assert.equal(parsed.at(-1)!.stage, "exit", "exit comes last");
  for (let index = 1; index < parsed.length; index++) assert.ok(parsed[index]!.n >= parsed[index - 1]!.n, `n never decreases: ${stageLines(stderr).join(" | ")}`);
  assert.ok(!stderr.includes("\r"), "lines end in \\n only");
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-tb084-"));
});

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("TB-084 AC1 and AC3: a shutdown message writes one line per stage, begin first at 0 ms, exit last, n never decreasing, and the exit code is 0", async () => {
  const { server } = await desktopServer("ac1");
  await server.ready();
  server.child.send({ type: "shutdown" });
  assert.equal(await endsWithin(server, "shutdown message"), 0, "exit code 0, as before");
  assertOneSetOfStages(await server.stderr);
});

test("TB-084 AC2: a second shutdown, a disconnect and a SIGTERM while stopping write no second set of lines", async () => {
  const { server } = await desktopServer("ac2");
  await server.ready();
  server.child.send({ type: "shutdown" });
  server.child.send({ type: "shutdown" });
  server.child.disconnect();
  // Windows ends a process outright on SIGTERM; the stop would not run at all.
  if (process.platform !== "win32") server.child.kill("SIGTERM");
  const code = await endsWithin(server, "second triggers");
  const stderr = await server.stderr;
  // A signal that arrives before the handler could in principle end the child by itself; with the handler it exits 0.
  assert.equal(code, 0, stderr);
  assertOneSetOfStages(stderr);
});

test("TB-084 AC9: with a data folder, a sign-in token and a vault passphrase in use, every line has the stage shape and holds none of the three", async () => {
  const passphrase = "tb084 unique passphrase 4417";
  const { dir, server } = await desktopServer("ac9", passphrase);
  const ready = await server.ready();
  const token = String(ready.token);
  assert.match(token, /^[0-9a-f]{64}$/);
  server.child.send({ type: "shutdown" });
  assert.equal(await endsWithin(server, "passphrase server"), 0);
  const stderr = await server.stderr;
  const lines = stageLines(stderr);
  assert.equal(lines.length, STAGES.length, stderr);
  for (const line of lines) {
    assert.match(line, SHAPE);
    for (const secret of [dir, passphrase, token]) assert.ok(!line.includes(secret), `a line holds a secret: ${line}`);
  }
});

test("TB-084 AC3: a shell whose stderr pipe is broken does not end the stop early: the server still ends with 0 (needs the error listener and the exit callback)", async () => {
  const { server } = await desktopServer("pipe");
  await server.ready();
  // The read end goes away: every later write of the child fails with EPIPE, as when the shell has crashed.
  server.child.stderr!.destroy();
  server.child.disconnect();
  const code = await endsWithin(server, "broken stderr pipe");
  assert.equal(code, 0, "exit code 0: the write error is swallowed and the exit callback ran");
});
