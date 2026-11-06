import assert from "node:assert/strict";
import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createProject, createRepository, createRun, createSuite, getRun, listRunArtifacts, MIGRATIONS, openDb, prepareDataDir, saveResults, updateRunStatus } from "@test-bench/core";
import { registerRun } from "./artifacts.ts";

// TB-030 contract A: the server as the desktop shell starts it, with the resolve hook and an IPC channel.

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// A URL, not a path: `--import` reads `D:\...` as a URL scheme on Windows.
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
let base = "";
const children = new Set<ChildProcess>();

interface Started {
  child: ChildProcess;
  stderr: () => string;
  exit: Promise<number | null>;
  next: (type: string) => Promise<Record<string, unknown>>;
}

/** `late`: the passphrase pipe stays open; the test writes the line itself. */
function start(args: string[], options: { passphrase?: string; ipc?: boolean; late?: boolean } = {}): Started {
  const stdio: StdioOptions = [options.passphrase === undefined ? "ignore" : "pipe", "ignore", "pipe", ...(options.ipc === false ? [] : ["ipc" as const])];
  const child = spawn(process.execPath, ["--import", HOOK, MAIN, ...args], { stdio });
  children.add(child);
  if (options.passphrase !== undefined && !options.late) child.stdin!.end(options.passphrase + "\n");
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
  const exit = new Promise<number | null>((done) =>
    child.once("exit", (code) => {
      children.delete(child);
      done(code);
    }),
  );
  const next = (type: string) =>
    new Promise<Record<string, unknown>>((done, failed) => {
      const timer = setTimeout(() => failed(new Error(`no ${type} message; stderr: ${stderr}`)), 30_000);
      const listen = (message: Record<string, unknown>) => {
        if (message.type !== type) return;
        clearTimeout(timer);
        child.off("message", listen);
        done(message);
      };
      child.on("message", listen);
      void exit.then(() => {
        clearTimeout(timer);
        failed(new Error(`exited before ${type}; stderr: ${stderr}`));
      });
    });
  return { child, stderr: () => stderr, exit, next };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function dataDir(name: string) {
  return prepareDataDir(join(base, name));
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-desktop-"));
});

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await new Promise((done) => setTimeout(done, 200));
  await rm(base, { recursive: true, force: true });
});

test("ready carries origin, token and version over IPC only; shutdown exits 0 and frees the port", async () => {
  const port = await freePort();
  const server = start(["--port", String(port), "--data-dir", await dataDir("ready"), "--insecure-memory-key"]);
  const ready = await server.next("ready");
  assert.equal(ready.origin, `http://127.0.0.1:${port}`);
  assert.match(String(ready.token), /^[0-9a-f]{64}$/);
  assert.equal(ready.version, /export const VERSION = "([^"]+)"/.exec(await readFile(MAIN, "utf8"))?.[1]);
  const page = await fetch(`${ready.origin}/api/v1/projects`, { headers: { Cookie: "test_bench_session=" + ready.token } });
  assert.equal(page.status, 200, "the token signs in");

  server.child.send({ type: "unknown" });
  server.child.send("not an object");
  server.child.send({ type: "status" });
  assert.deepEqual(await server.next("status"), { type: "status", runs: [], jobs: [], localGit: 0, merging: false }, "unknown messages are ignored; nothing is active");

  server.child.send({ type: "shutdown" });
  server.child.send({ type: "shutdown" });
  assert.equal(await server.exit, 0);
  assert.ok(!server.stderr().includes(String(ready.token)), "the token never reaches stderr");
  const again: Server = createServer();
  await new Promise<void>((done, failed) => again.once("error", failed).listen(port, "127.0.0.1", done));
  await new Promise((done) => again.close(done));
});

test("status names the active and queued runs and the running AI job; shutdown cancels them and ends the suite process", async () => {
  // A stand-in Vitest and agent that never finish; the suite process records its PID so the test can see it end.
  const repo = join(base, "slow-repo");
  await mkdir(join(repo, "node_modules", "vitest"), { recursive: true });
  const pidFile = join(base, "suite.pid");
  await writeFile(
    join(repo, "node_modules", "vitest", "vitest.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
  );
  const agents = join(base, "agents");
  await mkdir(agents);
  for (const file of ["text-agent.mjs", "write-agent.mjs"]) await writeFile(join(agents, file), "setInterval(() => {}, 1000);\n");

  const dir = await dataDir("busy");
  const db = openDb(dir);
  const project = createProject(db, { name: "Desktop" });
  const repository = createRepository(db, project.id, { name: "slow", location: repo });
  const suite = createSuite(db, project.id, {
    name: "Slow",
    kind: "vitest",
    repositoryId: repository.id,
    targets: [
      { id: "a", label: "A", args: [] },
      { id: "b", label: "B", args: [] },
    ],
  });
  db.close();

  const port = await freePort();
  const server = start(["--port", String(port), "--data-dir", dir, "--insecure-memory-key", "--insecure-agent-scripts", agents]);
  const ready = await server.next("ready");
  const call = async (path: string, body: unknown) => {
    const reply = await fetch(`${ready.origin}/api/v1${path}`, {
      method: "POST",
      headers: { Cookie: "test_bench_session=" + ready.token, Origin: String(ready.origin), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.ok(reply.ok, path + " answered " + reply.status + " " + (await reply.clone().text()));
    return (await reply.json()) as { id: string };
  };
  const first = await call(`/suites/${suite.id}/runs`, { target: "a" });
  const second = await call(`/suites/${suite.id}/runs`, { target: "b" });
  await call(`/projects/${project.id}/jobs`, { scenario: "cases-from-requirements", title: "Checkout cases", requirement: "The cart refuses an empty order.", requirementKeys: [] });
  const pid = Number(await waitFor(() => readFile(pidFile, "utf8").catch(() => "")));

  server.child.send({ type: "status" });
  assert.deepEqual(await server.next("status"), { type: "status", runs: ["Slow · A", "Slow · B"], jobs: ["Checkout cases"], localGit: 0, merging: false });

  server.child.send({ type: "shutdown" });
  assert.equal(await server.exit, 0, server.stderr());
  assert.throws(() => process.kill(pid, 0), "the suite process tree ended with the server");
  const after = openDb(dir);
  try {
    assert.equal(getRun(after, first.id).status, "cancelled");
    assert.deepEqual([getRun(after, second.id).status, getRun(after, second.id).errorCode], ["cancelled", "server-stopped"]);
  } finally {
    after.close();
  }
});

async function waitFor(read: () => Promise<string>): Promise<string> {
  const end = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) assert.fail("timed out");
    await new Promise((done) => setTimeout(done, 50));
  }
}

test("a lost IPC channel shuts the server down", async () => {
  const server = start(["--port", String(await freePort()), "--data-dir", await dataDir("disconnect"), "--insecure-memory-key"]);
  await server.next("ready");
  server.child.disconnect();
  assert.equal(await server.exit, 0);
});

test("a shell that is gone before the passphrase arrives still stops the server and frees the port and the lock", async () => {
  const dir = await dataDir("late-disconnect");
  const port = await freePort();
  const passphrase = "correct horse battery";
  const args = (at: number) => ["--port", String(at), "--data-dir", dir, "--passphrase-stdin"];
  const server = start(args(port), { passphrase, late: true });
  // The channel closes while the server waits for the passphrase: its one disconnect event fires before any listener exists.
  server.child.disconnect();
  server.child.stdin!.end(passphrase + "\n");
  let timer: NodeJS.Timeout | undefined;
  const code = await Promise.race([server.exit, new Promise<string>((done) => (timer = setTimeout(() => done("still running 30 s after the shell went away"), 30_000)))]);
  clearTimeout(timer);
  assert.equal(code, 0, server.stderr());

  const again: Server = createServer();
  await new Promise<void>((done, failed) => again.once("error", failed).listen(port, "127.0.0.1", done));
  await new Promise((done) => again.close(done));
  // The data directory is free: a new server starts on it (a held lock would exit 6).
  const next = start(args(await freePort()), { passphrase });
  await next.next("ready");
  next.child.send({ type: "shutdown" });
  assert.equal(await next.exit, 0, next.stderr());
});

test("a busy port exits 5 with its line", async () => {
  const holder = createServer();
  await new Promise<void>((done) => holder.listen(0, "127.0.0.1", done));
  const { port } = holder.address() as { port: number };
  try {
    const server = start(["--port", String(port), "--data-dir", await dataDir("port"), "--insecure-memory-key"]);
    assert.equal(await server.exit, 5);
    assert.equal(server.stderr(), `Port ${port} is busy or unavailable.\n`);
  } finally {
    await new Promise((done) => holder.close(done));
  }
});

test("a locked data directory exits 6 in local mode; a hosted start is not locked", async () => {
  const dir = await dataDir("locked");
  const first = start(["--port", String(await freePort()), "--data-dir", dir, "--insecure-memory-key"]);
  await first.next("ready");
  try {
    const second = start(["--port", String(await freePort()), "--data-dir", dir, "--insecure-memory-key"], { ipc: false });
    assert.equal(await second.exit, 6);
    assert.equal(second.stderr(), `Another Test Bench is using this data directory: ${dir}. Close it, then start again.\n`);
    // Hosted mode passes the lock and stops at its own first-start check.
    const hosted = start(["--port", String(await freePort()), "--data-dir", dir, "--insecure-memory-key", "--public-origin", "https://bench.example.test"], { ipc: false });
    assert.equal(await hosted.exit, 1);
    assert.match(hosted.stderr(), /^This hosted instance has no accounts yet/);
  } finally {
    first.child.send({ type: "shutdown" });
    await first.exit;
  }
});

test("a database written by a newer Test Bench exits 1 with a plain line", async () => {
  const dir = await dataDir("newer");
  const db = openDb(dir);
  db.exec("PRAGMA user_version = " + (MIGRATIONS.length + 1));
  db.close();
  const server = start(["--port", String(await freePort()), "--data-dir", dir, "--insecure-memory-key"], { ipc: false });
  assert.equal(await server.exit, 1);
  assert.equal(server.stderr(), `This data directory was written by a newer Test Bench. Install that version or newer to open it: ${dir}\n`);
});

test("a passphrase that does not open the vault exits 4; a short one exits 1", async () => {
  const dir = await dataDir("passphrase");
  const args = ["--port", String(await freePort()), "--data-dir", dir, "--passphrase-stdin"];
  const first = start(args, { passphrase: "correct horse battery" });
  await first.next("ready");
  first.child.send({ type: "shutdown" });
  assert.equal(await first.exit, 0);

  const wrong = start(args, { passphrase: "another long passphrase" });
  assert.equal(await wrong.exit, 4);
  assert.equal(wrong.stderr(), "The vault key does not match this data directory.\n");

  const short = start(args, { passphrase: "short" });
  assert.equal(await short.exit, 1);
  assert.equal(short.stderr(), "The passphrase must have at least 12 characters.\n");
});

// TB-059 AC32 (ADR 0027): the open route hands the viewer folder and the trace file to the shell over IPC and answers 204;
// without an IPC channel (a plain server) it answers 404 and the web downloads the trace.
test("TB-059 AC32: POST artifacts/:id/open sends open-trace with both absolute paths to the shell; a server without a shell answers 404", async () => {
  const repo = join(base, "trace-repo");
  const viewer = join(repo, "node_modules", "playwright-core", "lib", "vite", "traceViewer");
  await mkdir(join(repo, "node_modules", "@playwright", "test"), { recursive: true });
  await mkdir(viewer, { recursive: true });
  await writeFile(join(repo, "node_modules", "@playwright", "test", "cli.js"), "");
  await writeFile(join(repo, "node_modules", "playwright-core", "package.json"), JSON.stringify({ name: "playwright-core" }));
  await writeFile(join(viewer, "index.html"), "<!doctype html>");
  const dir = await dataDir("open-trace");
  const db = openDb(dir);
  const project = createProject(db, { name: "Traces" });
  const repository = createRepository(db, project.id, { name: "repo", location: repo });
  const suite = createSuite(db, project.id, { name: "UI", kind: "playwright", repositoryId: repository.id });
  const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI" });
  updateRunStatus(db, run.id, "running");
  saveResults(db, run.id, [{ caseId: "T0", title: "t", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }]);
  const file = join(dir, "artifacts", run.id, "a", "trace.zip");
  await mkdir(join(dir, "artifacts", run.id, "a"), { recursive: true });
  await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]));
  await registerRun(
    { db, dataDir: dir },
    run.id,
    { logs: { stdout: "", stderr: "" }, artifactsReadable: true, results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "failed", attachments: [{ name: "trace", contentType: "application/zip", path: "a/trace.zip" }] }] }] },
  );
  updateRunStatus(db, run.id, "failed");
  const trace = listRunArtifacts(db, run.id).items.find((item) => item.kind === "trace")!;
  db.close();
  // The vault key of the first start stays with its data directory: the plain server gets a copy.
  const plainDir = dir + "-plain";
  await cp(dir, plainDir, { recursive: true });

  const open = (ready: Record<string, unknown>, id: string) =>
    fetch(`${ready.origin}/api/v1/artifacts/${id}/open`, { method: "POST", headers: { Cookie: "test_bench_session=" + ready.token, Origin: String(ready.origin) } });
  const withShell = start(["--port", String(await freePort()), "--data-dir", dir, "--insecure-memory-key"]);
  const ready = await withShell.next("ready");
  const list = await (await fetch(`${ready.origin}/api/v1/runs/${run.id}/artifacts`, { headers: { Cookie: "test_bench_session=" + ready.token } })).json() as { traceViewer: boolean };
  assert.equal(list.traceViewer, true, "a shell is there: the web may offer Open trace");
  const message = withShell.next("open-trace");
  assert.equal((await open(ready, trace.id)).status, 204);
  assert.deepEqual(await message, { type: "open-trace", viewer: join(repo, "node_modules", "playwright-core", "lib", "vite", "traceViewer"), trace: file });
  withShell.child.send({ type: "shutdown" });
  assert.equal(await withShell.exit, 0, withShell.stderr());

  // A plain server (no shell, as `test-bench start` runs it): the list says download and the route is not there.
  const plainPort = await freePort();
  const plain = start(["--port", String(plainPort), "--data-dir", plainDir, "--insecure-memory-key", "--insecure-token", "plain-token-0123456789abcdef"], { ipc: false });
  const origin = `http://127.0.0.1:${plainPort}`;
  await waitFor(() => fetch(origin + "/healthz").then((reply) => (reply.status < 500 ? "up" : ""), () => ""));
  const plainReady = { origin, token: "plain-token-0123456789abcdef" };
  assert.equal((await open(plainReady, trace.id)).status, 404);
  const plainList = await (await fetch(`${origin}/api/v1/runs/${run.id}/artifacts`, { headers: { Cookie: "test_bench_session=" + plainReady.token } })).json() as { traceViewer: boolean };
  assert.equal(plainList.traceViewer, false);
  plain.child.kill("SIGKILL");
  await plain.exit;
});
