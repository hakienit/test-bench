import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareDataDir } from "@test-bench/core";
import { type FakeLauncher, startFakeLauncher } from "../../web/e2e/fake-launcher.ts";

// TB-011 (ADR 0012): a hosted server started with --run-socket removes the kept scratch folders of an earlier process
// (`tmp/RUN-*`, `tmp/JOB-*`) once the launcher confirms; a local server never touches `tmp`. Real main.ts process,
// the e2e stand-in launcher on a socket, a real data folder.
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const RUN_X = "RUN-20261031T101500Z-0A1B2C3D";
const JOB_X = "JOB-20261031T101500Z-1A2B3C4D";
const CANARY = "canary-scratch-sweep-5d27-do-not-log";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function until(what: string, read: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await read())) {
    if (Date.now() > end) assert.fail("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 25));
  }
}

/** A data folder with kept scratch folders, a fake launcher, and a server process on them. */
async function start(hosted: boolean) {
  const base = await mkdtemp(join(tmpdir(), "tb-sweep-srv-"));
  const dataDir = join(base, "data");
  // Owned by the account with mode 700 (an ACL on Windows), as main.ts requires.
  await prepareDataDir(dataDir);
  for (const id of [RUN_X, JOB_X]) {
    await mkdir(join(dataDir, "tmp", id), { recursive: true });
    await writeFile(join(dataDir, "tmp", id, "run.env"), `TOKEN=${CANARY}\0`);
  }
  await writeFile(join(dataDir, "tmp", "revert-1.patch"), "keep");
  const fake: FakeLauncher = await startFakeLauncher(dataDir);
  const port = await freePort();
  const args = [MAIN, "--port", String(port), "--data-dir", dataDir, "--insecure-memory-key", "--run-socket", fake.socket];
  if (hosted) {
    await writeFile(join(base, "admin_password"), "temporary password 1\n");
    args.push("--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(base, "admin_password"));
  } else args.push("--insecure-token", "local-token-0123456789");
  const child: ChildProcess = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  const output = { text: "" };
  child.stdout!.on("data", (chunk) => (output.text += chunk));
  child.stderr!.on("data", (chunk) => (output.text += chunk));
  const stop = async () => {
    if (child.exitCode === null) {
      const ended = new Promise((done) => child.once("exit", done));
      child.kill("SIGKILL");
      await ended;
    }
    await fake.close();
    await rm(base, { recursive: true, force: true });
  };
  return { dataDir, fake, port, output, stop };
}

test("TB-011 AC6, AC26, AC11, AC13: a hosted start removes tmp/RUN-X and tmp/JOB-X (run.env included), keeps other entries, logs ids only", async () => {
  const server = await start(true);
  try {
    await until("the sweep to remove both folders", () => !existsSync(join(server.dataDir, "tmp", RUN_X)) && !existsSync(join(server.dataDir, "tmp", JOB_X)));
    assert.ok(existsSync(join(server.dataDir, "tmp", "revert-1.patch")), "other entries stay");
    const idle = server.fake.requests.filter((item) => item.method === "GET" && item.path === "/idle");
    assert.equal(idle.length, 2, "one /idle call per folder");
    assert.ok(server.fake.requests.some((item) => item.path === "/healthz"), "the launcher was asked whether it is ready");
    await until("both swept lines in the log", () => [RUN_X, JOB_X].every((id) => server.output.text.includes("runner: scratch-swept " + id)));
    for (const id of [RUN_X, JOB_X]) assert.equal(server.output.text.split("\n").filter((line) => line.includes(id)).join("|"), "runner: scratch-swept " + id);
    assert.ok(!server.output.text.includes(CANARY) && !server.output.text.includes("run.env"), "no file name or content in the log");
  } finally {
    await server.stop();
  }
});

test("TB-011 AC12: a local start with the same --run-socket removes nothing and never asks /idle", async () => {
  const server = await start(false);
  try {
    await until("the server to answer /healthz", () => fetch(`http://127.0.0.1:${server.port}/healthz`).then((r) => r.status === 200, () => false));
    // Absence has no event to wait for: a hosted start asks the launcher before it listens, so a bounded window is enough.
    await new Promise((done) => setTimeout(done, 1500));
    for (const id of [RUN_X, JOB_X]) assert.ok(existsSync(join(server.dataDir, "tmp", id, "run.env")), id + " stays");
    assert.ok(existsSync(join(server.dataDir, "tmp", "revert-1.patch")));
    assert.deepEqual(server.fake.requests.filter((item) => item.path === "/idle"), [], "no /idle call in local mode");
    assert.ok(!server.output.text.includes("scratch-swept"), server.output.text);
  } finally {
    await server.stop();
  }
});
