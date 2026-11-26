// TB-067 slice e, criteria 87 and 88: `test-bench start --help` / `-h` print the start usage, exit 0 and start no server;
// `start --nope` prints one line and exits 1 with no stack trace. Every call carries a temp data directory and
// --insecure-memory-key, so a server that did start could never touch a real data directory or the OS keystore.
// "No server" is proved by the exit and by a free port that still refuses connections afterwards.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/test-bench.mjs");

let base = "";
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-067e-cli-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

/** True when something accepts a connection on the port. */
function listening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => (socket.destroy(), done(true)));
    socket.once("error", () => (socket.destroy(), done(false)));
  });
}

/** Runs the CLI with `start` arguments plus the safety flags; resolves when it has exited (the deadline is the test's). */
async function start(extra: string[]) {
  const dataDir = join(base, "data-" + Math.random().toString(36).slice(2, 8));
  const port = await freePort();
  const child = spawn(process.execPath, [BIN, "start", "--port", String(port), "--data-dir", dataDir, "--insecure-memory-key", ...extra], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32", // own process group, so the safety net below takes the server child too
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk) => out.push(chunk));
  child.stderr.on("data", (chunk) => err.push(chunk));
  // Safety net, not an assertion: a call that reaches a running server never exits, so end it and its server child
  // (the whole tree) and fail. Each call exits in about 1 to 2 s alone; 30 s is room for a loaded machine.
  let stuck = false;
  const net = setTimeout(() => {
    stuck = true;
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-child.pid!, "SIGKILL");
  }, 30_000);
  const [code] = (await once(child, "close")) as [number | null];
  clearTimeout(net);
  assert.ok(!stuck, "CLI did not exit: a server started");
  return { code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), port, dataDir };
}

const STACK = /^\s+at |node:internal|node:util|TypeError|Error \[ERR_|ERR_PARSE_ARGS/m;

for (const flag of ["--help", "-h"])
  test(`AC87: start ${flag} prints the start usage, exits 0, starts no server and leaves no data directory`, async () => {
    const run = await start([flag]);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /start \[--port 4319\] \[--data-dir <dir>\] \[--passphrase-stdin\] \[--ssh-auth-sock <path>\]/);
    assert.match(run.stdout, /Start the dashboard on 127\.0\.0\.1 and print the sign-in link/);
    assert.ok(!run.stdout.includes("doctor"), "the usage of start only, not the whole command list");
    assert.ok(!/insecure/.test(run.stdout), "the test-only flags stay out of the help");
    assert.equal(run.stderr, "", "nothing on stderr, no stack trace");
    assert.equal(await listening(run.port), false, "no server listens on the port the call named");
    assert.ok(!run.stdout.includes("sign-in link:") && !/http:\/\/127\.0\.0\.1:\d+/.test(run.stdout), "no sign-in link was printed: no server started");
    await assert.rejects(readdir(run.dataDir), { code: "ENOENT" }, "the server child never ran, so it never made its data directory");
  });

test("AC88: start --nope prints one line 'Unknown option '--nope'. Run test-bench start --help.' and exits 1 with no stack trace", async () => {
  const run = await start(["--nope"]);
  assert.equal(run.code, 1);
  assert.equal(run.stderr, "Unknown option '--nope'. Run test-bench start --help.\n");
  assert.equal(run.stdout, "");
  assert.doesNotMatch(run.stderr, STACK);
  assert.equal(await listening(run.port), false);
});

test("AC88: the line names the option only, never a value that came with it", async () => {
  const run = await start(["--nope=hunter2-secret-value"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^Unknown option '--nope'\. Run test-bench start --help\.\n$/);
  assert.ok(!(run.stdout + run.stderr).includes("hunter2"), "a value typed after = is not echoed");
});

test("decision 15 (beyond AC88): a short unknown option and a stray argument also get one line and exit 1, not a stack trace", async () => {
  for (const extra of [["-z"], ["stray-word"]]) {
    const run = await start(extra);
    assert.equal(run.code, 1, extra.join(" "));
    assert.equal(run.stderr.trimEnd().split("\n").length, 1, extra.join(" ") + ": one line: " + run.stderr);
    assert.match(run.stderr, /Run test-bench start --help\.$/m);
    assert.doesNotMatch(run.stderr, STACK);
    assert.equal(await listening(run.port), false);
  }
});

test("decision 15 (beyond AC88): a known option given a value it does not take (--passphrase-stdin=yes) also answers one line and exit 1", async () => {
  const run = await start(["--passphrase-stdin=yes"]);
  assert.equal(run.code, 1);
  assert.equal(run.stderr.trimEnd().split("\n").length, 1, run.stderr);
  assert.doesNotMatch(run.stderr, STACK);
});

test("AC87: --help with other words still prints the usage and spawns nothing (also after an unknown option)", async () => {
  const run = await start(["--nope", "--help"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Start the dashboard/);
  assert.equal(run.stderr, "");
  assert.equal(await listening(run.port), false);
});
