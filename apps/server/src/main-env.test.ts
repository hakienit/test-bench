import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// TB-022: main.ts scrubs its own environment, and every child that is started without an `env` option inherits it.
// A parent may pass Windows system names in upper case (SYSTEMROOT, WINDIR, COMSPEC); they are the safe SystemRoot,
// windir and ComSpec, and children need them. The observed child is the agent version probe
// (packages/agent/src/command.ts): a fake `codex` found on PATH records the names it was started with.

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const TOKEN = "env-token-0123456789abcdef";
const CANARY = "TB022_UNSAFE_CANARY";
const SYSTEM_NAMES = /^(systemroot|windir|comspec)$/i;

let base = "";
let server: ChildProcess | null = null;
let port = 0;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function until(what: string, read: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await read())) {
    if (Date.now() > end) assert.fail("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 25));
  }
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-env-"));
  const bin = join(base, "bin");
  await mkdir(bin);
  // The fake CLI answers `--version` and writes its environment names beside itself.
  await writeFile(
    join(bin, "codex.mjs"),
    `import { writeFileSync } from "node:fs";
writeFileSync(new URL("./env.json", import.meta.url), JSON.stringify(Object.keys(process.env)));
console.log("codex-cli 0.0.1");
`,
  );
  // findCommand runs a Windows npm shim through its JavaScript entry; elsewhere it runs the file itself.
  if (process.platform === "win32") await writeFile(join(bin, "codex.cmd"), `@ECHO off\r\n"%dp0%\\codex.mjs" %*\r\n`);
  else await writeFile(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "codex.mjs")}" "$@"\n`, { mode: 0o755 });

  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!SYSTEM_NAMES.test(key)) env[key] = value;
  const pathName = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathName] = bin + delimiter + (env[pathName] ?? "");
  // The system names the parent really has, written upper case as a launcher may; on other platforms they only add noise.
  if (process.platform === "win32") Object.assign(env, { SYSTEMROOT: process.env.SystemRoot, WINDIR: process.env.windir, COMSPEC: process.env.ComSpec });
  env[CANARY] = "must-not-reach-children";
  // Another test file may take the free port first; then this server exits and the other one answers /healthz.
  // So wait for an answer to this server's own token, and start again on a new port if the server ended.
  for (let attempt = 1; ; attempt++) {
    port = await freePort();
    const child = spawn(process.execPath, [MAIN, "--port", String(port), "--data-dir", join(base, "data"), "--insecure-memory-key", "--insecure-token", TOKEN], { env, stdio: "ignore" });
    server = child;
    await until("the server to answer with its own token, or end", async () =>
      child.exitCode !== null ||
      (await fetch(`http://127.0.0.1:${port}/api/v1/me`, { headers: { Cookie: "test_bench_session=" + TOKEN } }).then((r) => r.status === 200, () => false)),
    );
    if (child.exitCode === null) break;
    if (attempt === 3) assert.fail("the server ended three times before answering");
  }
});

after(async () => {
  const child = server;
  if (child) {
    const ended = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await ended;
  }
  await rm(base, { recursive: true, force: true });
});

test("TB-022: a child that inherits the server's environment keeps the Windows system names and no other variable", async () => {
  const origin = `http://127.0.0.1:${port}`;
  // Listing the providers probes the fake CLI; the reply comes after the probe has ended.
  const reply = await fetch(origin + "/api/v1/agent/providers", { headers: { Cookie: "test_bench_session=" + TOKEN } });
  assert.equal(reply.status, 200);
  const probed = await readFile(join(base, "bin", "env.json"), "utf8").catch(() => null);
  assert.ok(probed, "the version probe started: without its system variables a Node child cannot run");
  const names = JSON.parse(probed) as string[];
  assert.ok(!names.includes(CANARY), "the unsafe variable stays out of the child: " + names.join(","));
  if (process.platform === "win32") {
    // The child inherits the names as the parent wrote them; Windows ignores their case.
    for (const name of ["SYSTEMROOT", "WINDIR", "COMSPEC"]) assert.ok(names.some((item) => item.toUpperCase() === name), `${name} reaches the child: ${names.join(",")}`);
  }
});
