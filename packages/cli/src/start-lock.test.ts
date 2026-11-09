import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createProject, openDb, prepareDataDir } from "@test-bench/core";

// TB-030 (ADR 0017): a local server holds an exclusive lock on its data directory; ingest and mcp do not take it.

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/test-bench.mjs");

let base = "";
const running: ChildProcess[] = [];

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function until(what: string, read: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await read())) {
    if (Date.now() > end) assert.fail("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 25));
  }
}

/** Starts `test-bench start` on the data directory; `output` collects stdout and stderr as they arrive. */
function start(dir: string, port: number) {
  const child = spawn(process.execPath, [BIN, "start", "--port", String(port), "--data-dir", dir, "--insecure-memory-key"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { text: "" };
  child.stdout.on("data", (chunk) => (output.text += chunk));
  child.stderr.on("data", (chunk) => (output.text += chunk));
  // "close", not "exit": the output is complete only when the pipes have closed.
  const exited = new Promise<number | null>((done) => child.once("close", done));
  running.push(child);
  return { child, output, exited };
}

/** The CLI starts the server as its child; a hard kill of the CLI alone would leave that server (and its lock) behind on Windows. */
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((done) => child.once("exit", done));
  if (process.platform === "win32" && child.pid)
    execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill("SIGTERM");
  await ended;
}

/** A refusal exits at once; a second server that starts instead must fail the test, not hang it. */
const refusal = (run: { exited: Promise<number | null>; output: { text: string } }) =>
  Promise.race([run.exited, new Promise<never>((_, fail) => setTimeout(() => fail(new Error("the start was not refused: " + run.output.text)), 20_000))]);

const healthy = (port: number) => fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.status === 200, () => false);

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-lock-"));
});

/** A data directory with one project. A memory key is new on every start, so each test needs its own directory. */
async function freshDir(name: string): Promise<string> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  createProject(db, { name: "Shop" });
  db.close();
  return dir;
}

after(async () => {
  for (const child of running) await stop(child);
  // Windows can still hold the SQLite -shm file for a moment after the child exits.
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("TB-030 AC10: a second `test-bench start` on one data directory is refused; the first keeps serving", async () => {
  const dataDir = await freshDir("data-lock");
  const port = await freePort();
  const first = start(dataDir, port);
  await until("the first server to answer /healthz", () => healthy(port));

  const second = start(dataDir, await freePort());
  const code = await refusal(second);
  assert.notEqual(code, 0, "the second start exits non-zero: " + second.output.text);
  assert.equal(code, 6, "exit code 6 is 'data directory in use': " + second.output.text);
  assert.match(second.output.text, /Another Test Bench is using this data directory/);
  assert.ok(second.output.text.includes(dataDir), "the message names the directory: " + second.output.text);
  assert.equal(await healthy(port), true, "the first server is not disturbed");
  assert.equal(first.child.exitCode, null);

  // The OS frees the lock when the holder ends, however it ends: no stale lock to clean up. A memory key
  // is new on every start, so this start may stop on the vault key, but never on the lock.
  await stop(first.child);
  await until("the first server to be gone", async () => !(await healthy(port)));
  const third = start(dataDir, await freePort());
  await Promise.race([third.exited, until("the new start to serve", () => third.output.text.includes("Open:"))]);
  assert.doesNotMatch(third.output.text, /Another Test Bench/, "the lock was released: " + third.output.text);
});

test("TB-030 AC36: ingest and mcp work beside a running server on the same data directory", async () => {
  const dataDir = await freshDir("data-beside");
  const port = await freePort();
  const server = start(dataDir, port);
  await until("the server to answer /healthz", () => healthy(port));

  const report = join(base, "junit.xml");
  await writeFile(report, '<testsuite><testcase name="A01 checkout" time="1"/><testcase name="A02 refund"><failure message="500"/></testcase></testsuite>');
  const out = execFileSync(process.execPath, [BIN, "ingest", "--project", "shop", "--file", report, "--label", "Beside", "--data-dir", dataDir], { encoding: "utf8" });
  assert.match(out, /2 results \(junit\), 1 failed/);

  const mcp = spawn(process.execPath, [BIN, "mcp", "--data-dir", dataDir], { stdio: ["pipe", "pipe", "pipe"] });
  running.push(mcp);
  const lines = createInterface({ input: mcp.stdout });
  const next = () => new Promise<Record<string, any>>((done) => lines.once("line", (line) => done(JSON.parse(line))));
  const ask = async (message: object) => {
    const answer = next();
    mcp.stdin.write(JSON.stringify(message) + "\n");
    return answer;
  };
  const init = await ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  const runs = await ask({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_runs", arguments: { project: "Shop" } } });
  assert.ok(JSON.parse(runs.result.content[0].text).some((run: { label: string }) => run.label === "Beside"), "mcp lists the run ingested beside the server");
  mcp.stdin.end();
  await new Promise((done) => mcp.once("close", done));

  // The server noticed neither: it still serves and the lock is still its own.
  assert.equal(await healthy(port), true);
  const refused = start(dataDir, await freePort());
  assert.equal(await refusal(refused), 6, refused.output.text);
  await stop(server.child);
});
