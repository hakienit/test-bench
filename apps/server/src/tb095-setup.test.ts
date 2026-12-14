import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, type StdioOptions } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { delimiter, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapAdmin, createProject, createRepository, MIGRATIONS, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// TB-095: a local repository is set up (dependencies, then Playwright chromium) after a clone and after an update that changes a
// lockfile, without install scripts unless the user confirms. One test per acceptance criterion, named `TB-095 AC<n>`.
// The real server (main.ts) runs with a fake `pnpm`, `npm` and `corepack` first on its PATH, a fake `ssh` that serves bare
// repositories from a folder, and a `git` shim that logs and runs the real git. The fake package managers log argv, cwd, parent
// pid and environment to a folder and read their behaviour (exit code, output lines, hold) from flag files, because the server's
// children get only the safe environment. Nothing touches the network, the real ssh agent or the real home folder.
// Not covered here (web: tb095-setup.test.tsx, tb095-run.test.tsx): AC18, AC33 to AC38, the Settings switch of AC41.
// Waits on the backend (T1): every test that reads `setup` from the repository list or calls the new routes.
// Not tested: AC30 "an AI write job is running" runs against a stub of `AgentManager.repositoryWriting` (a real job needs the AI
// engine); AC30 "a run of a suite on the repository is in its turn" has no test; a hard kill of the server (plan: real run).

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const TOKEN = "setup-token-0123456789abcdef";
const COOKIE = "test_bench_session=" + TOKEN;
const POSIX = process.platform !== "win32";
// Canaries: none of them may reach an install or browser process, a response, an audit entry, the log or the database.
const CANARY_TOKEN = ["glpat", "canary-setup-7c41e0aa19"].join("-");
const CANARY_SOCK = "/canary/ambient-agent.sock";
const CANARY_TB = "canary-test-bench-value";
// The environment of an install or a browser process, exactly (plan C5): the safe set plus four fixed variables.
// Six fixed variables: CI, COREPACK_ENABLE_DOWNLOAD_PROMPT, COREPACK_ENV_FILE, NO_COLOR, npm_config_update_notifier, npm_config_manage_package_manager_versions.
const SETUP_ENV_KEYS = ["CI", "COREPACK_ENABLE_DOWNLOAD_PROMPT", "COREPACK_ENV_FILE", "HOME", "NO_COLOR", "PATH", "TMPDIR", "npm_config_manage_package_manager_versions", "npm_config_update_notifier"];
/** `npm ci` argv: the user's own git (absolute, from the rig's PATH); without consent also no git dependency, no node-options and no scripts. */
const npmCi = (r: Rig | string, scripts = false) => ["ci", "--git=" + join(base, "bin-" + (typeof r === "string" ? r : r.label), "git"), ...(scripts ? [] : ["--allow-git=none", "--node-options=", "--ignore-scripts"])];
const PNPM_FLAGS = ["install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"];
const TERMINAL = ["installed", "failed", "manual", "cancelled"];

let base = "";
let logs = "";
let flags = "";
let remote = "";
let home = "";
let realGit = "";
let counter = 0;
const children = new Set<ChildProcess>();

interface Reply {
  status: number;
  text: string;
  body: any;
}

// ---------------------------------------------------------------- waiting and files

async function until<T>(what: string, read: () => Promise<T | false | undefined | null> | T | false | undefined | null, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) assert.fail("timed out after " + ms + " ms waiting for " + what);
    await new Promise((done) => setTimeout(done, 40));
  }
}
const exists = (path: string) => access(path).then(() => true, () => false);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

// ---------------------------------------------------------------- the fake tools

const SHEBANG = `#!${process.execPath}\n`;

/**
 * A fake package manager (and, committed into a fixture repository, the fake Playwright CLI). Logs one `call-` file at start and
 * one `end-` file at exit. Behaviour comes from `flags/<name>.json`: `{ exit, out: [lines], err: [lines], hold }`. With `hold` it
 * starts a grandchild in its own process group, records both pids and waits for `flags/release-<name>`.
 */
const toolScript = (name: string) => `const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path");
const NAME = ${JSON.stringify(name)}, LOGS = ${JSON.stringify(logs)}, FLAGS = ${JSON.stringify(flags)};
const stamp = () => process.hrtime.bigint().toString().padStart(24, "0") + "-" + process.pid;
const argv = process.argv.slice(2);
let spec = {};
try { spec = JSON.parse(fs.readFileSync(path.join(FLAGS, NAME + ".json"), "utf8")); } catch {}
fs.writeFileSync(path.join(LOGS, "call-" + stamp() + ".json"), JSON.stringify({ tool: NAME, argv, script: process.argv[1], cwd: process.cwd(), env: process.env, pid: process.pid, ppid: process.ppid }));
for (const line of spec.out || []) fs.writeSync(1, line + "\\n");
for (const line of spec.err || []) fs.writeSync(2, line + "\\n");
if (spec.hold) {
  const kid = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(path.join(LOGS, "held-" + NAME + "-" + process.pid + ".json"), JSON.stringify({ pid: process.pid, kid: kid.pid }));
  while (!fs.existsSync(path.join(FLAGS, "release-" + NAME))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
  kid.kill();
}
fs.writeFileSync(path.join(LOGS, "end-" + stamp() + ".json"), JSON.stringify({ tool: NAME, pid: process.pid }));
process.exit(spec.exit || 0);
`;

/** The fake test runner inside a fixture: leaves a `suite-` file, so a test can order it against an install's `end-` file. */
const runnerScript = () => `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(logs)} + "/suite-" + process.hrtime.bigint().toString().padStart(24, "0") + "-" + process.pid + ".json", JSON.stringify({ cwd: process.cwd() }));
process.exit(0);
`;

/**
 * The fake ssh: `-V` answers like OpenSSH; otherwise it serves the bare repository named in `git-upload-pack '<path>'`.
 * `flags/ssh-down` makes every connection fail (the update fails); a host named `hold*` waits for `flags/release-ssh`.
 */
const fakeSsh = () => `const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
const LOGS = ${JSON.stringify(logs)}, FLAGS = ${JSON.stringify(flags)}, ROOT = ${JSON.stringify(remote)}, REAL = ${JSON.stringify(realGit)};
const argv = process.argv.slice(2);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
(async () => {
  if (argv.includes("-V")) { process.stderr.write("OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13 30 Jan 2024\\n"); process.exit(0); }
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-")) i += ["-o", "-p", "-i", "-F", "-l", "-J", "-b", "-c", "-E", "-e", "-I", "-L", "-R", "-S", "-W", "-w"].includes(argv[i]) ? 2 : 1;
  const host = (argv[i] || "").replace(/^.*@/, "");
  const command = argv.slice(i + 1).join(" ");
  if (fs.existsSync(path.join(FLAGS, "ssh-down"))) { process.stderr.write("ssh: Could not resolve hostname " + host + ": Name or service not known\\r\\n"); process.exit(255); }
  if (host.startsWith("hold") && !fs.existsSync(path.join(FLAGS, "release-ssh"))) {
    fs.writeFileSync(path.join(LOGS, "held-ssh-" + process.pid + ".json"), JSON.stringify({ pid: process.pid, kid: 0 }));
    while (!fs.existsSync(path.join(FLAGS, "release-ssh"))) await sleep(40);
  }
  const wanted = /git-upload-pack '([^']+)'/.exec(command);
  const dir = wanted && path.join(ROOT, wanted[1].replace(/^\\//, ""));
  if (!dir || !fs.existsSync(dir)) { process.stderr.write("fatal: '" + (wanted ? wanted[1] : command) + "' does not appear to be a git repository\\n"); process.exit(128); }
  const child = cp.spawn(REAL, ["upload-pack", dir], { stdio: ["inherit", "pipe", "inherit"] });
  for await (const chunk of child.stdout) process.stdout.write(chunk);
  await new Promise((done) => child.once("close", (code) => process.exit(code ?? 1)));
})();
`;

/** Logs the call, then runs the real git: a test can tell that no git process started (AC8). */
const gitShim = () => `const fs = require("node:fs"), cp = require("node:child_process");
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(logs)} + "/call-" + process.hrtime.bigint().toString().padStart(24, "0") + "-" + process.pid + ".json", JSON.stringify({ tool: "git", argv, cwd: process.cwd(), env: process.env, pid: process.pid, ppid: process.ppid }));
const FLAGS = ${JSON.stringify(flags)}, LOGS = ${JSON.stringify(logs)};
// flags/diff-hold: a \`git diff\` waits for flags/release-diff (HEAD has moved, the update's outcome is not written yet).
if (argv.includes("diff") && fs.existsSync(FLAGS + "/diff-hold")) {
  fs.writeFileSync(LOGS + "/held-diff-" + process.pid + ".json", JSON.stringify({ pid: process.pid, kid: 0 }));
  while (!fs.existsSync(FLAGS + "/release-diff")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
}
// flags/fail-read: once a merge ran, reading HEAD fails (the update cannot name the commit it moved to).
if (argv.includes("rev-parse") && argv.includes("HEAD") && !argv.includes("--abbrev-ref") && fs.existsSync(FLAGS + "/fail-read") && fs.existsSync(FLAGS + "/merged")) {
  process.stderr.write("fatal: simulated failure to read HEAD\\n");
  process.exit(128);
}
const result = cp.spawnSync(${JSON.stringify(realGit)}, argv, { stdio: "inherit" });
if (argv.includes("merge") && result.status === 0) fs.writeFileSync(FLAGS + "/merged", "");
process.exit(result.status ?? 1);
`;

async function makeBin(dir: string, tools: string[] = ["pnpm", "npm", "corepack"], options: { git?: boolean; ssh?: boolean } = {}): Promise<string> {
  await mkdir(dir, { recursive: true });
  const put = (name: string, source: string) => writeFile(join(dir, name), SHEBANG + source, { mode: 0o755 });
  if (options.git !== false) await put("git", gitShim());
  if (options.ssh !== false) await put("ssh", fakeSsh());
  for (const name of tools) await put(name, toolScript(name));
  return dir;
}

/** What a fake tool does on its next start. */
const spec = (name: string, value: { exit?: number; out?: string[]; err?: string[]; hold?: boolean }) => writeFile(join(flags, name + ".json"), JSON.stringify(value));
const unspec = (name: string) => rm(join(flags, name + ".json"), { force: true });
const release = (name: string) => writeFile(join(flags, "release-" + name), "");
const unrelease = (name: string) => rm(join(flags, "release-" + name), { force: true });

/** Runs `work` with `name` behaving as `value`; the flag and the release file are gone afterwards, so a held tool never leaks. */
async function behaving<T>(name: string, value: Parameters<typeof spec>[1], work: () => Promise<T>): Promise<T> {
  await unrelease(name);
  await spec(name, value);
  try {
    return await work();
  } finally {
    await release(name);
    await unspec(name);
  }
}

// ---------------------------------------------------------------- the logs

interface Call {
  tool: string;
  argv: string[];
  script?: string;
  cwd: string;
  env: Record<string, string>;
  pid: number;
  ppid: number;
  at: bigint;
}
const stampOf = (file: string) => BigInt(/(\d{24})/.exec(file)![1]!);
async function readCalls(prefix = "call-"): Promise<Call[]> {
  const out: Call[] = [];
  for (const file of (await readdir(logs)).sort()) {
    if (!file.startsWith(prefix) || !file.endsWith(".json")) continue;
    out.push({ ...JSON.parse(await readFile(join(logs, file), "utf8")), at: stampOf(file) });
  }
  return out;
}
/** The install and browser calls (not git), oldest first. */
const tools = async (...names: string[]) => (await readCalls()).filter((call) => call.tool !== "git" && (names.length === 0 || names.includes(call.tool)));
const gitCalls = async () => (await readCalls()).filter((call) => call.tool === "git");
const ends = async (tool: string) => (await readCalls("end-")).filter((call) => call.tool === tool);
const suites = async () => (await readdir(logs)).filter((file) => file.startsWith("suite-")).map(stampOf);
const clearLogs = async () => {
  for (const file of await readdir(logs)) await rm(join(logs, file), { force: true });
};
const envKeys = (env: Record<string, string>) => Object.keys(env).filter((key) => key !== "__CF_USER_TEXT_ENCODING").sort();
const subcommand = (argv: string[]) => argv.find((arg, i) => arg !== "-c" && argv[i - 1] !== "-c") ?? "";

/** The pids of a held tool: waits for the file the fake writes once it holds. */
async function heldTool(name: string, previous = 0): Promise<{ pid: number; kid: number }> {
  return until("the fake " + name + " to hold", async () => {
    const files = (await readdir(logs)).filter((file) => file.startsWith("held-" + name + "-")).sort();
    return files.length > previous ? (JSON.parse(await readFile(join(logs, files[files.length - 1]!), "utf8")) as { pid: number; kid: number }) : false;
  });
}
const goneTool = (held: { pid: number; kid: number }) => until("the held " + held.pid + " and its child " + held.kid + " to be gone", () => !alive(held.pid) && !alive(held.kid), 15_000);

// ---------------------------------------------------------------- git fixtures

function git(cwd: string, ...args: string[]): string {
  return execFileSync(realGit, args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: join(base, "build-home"), GIT_CONFIG_GLOBAL: join(base, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" },
  }).trim();
}
const bare = (name: string) => join(remote, "group", name + ".git");

interface Remote {
  name: string;
  work: string;
  at(host?: string): string;
  /** Writes files, commits and pushes to the bare repository; returns the new tip. */
  push(files: Record<string, string>, message?: string): Promise<string>;
}
const PACKAGE = (name: string) => JSON.stringify({ name, version: "1.0.0" });
const LOCK = { pnpm: "pnpm-lock.yaml", npm: "package-lock.json" };
/** A bare repository with a fake test runner and the given files; `files` replaces nothing, it adds. */
async function remoteRepo(files: Record<string, string> = { [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }, options: { runner?: boolean; playwright?: boolean } = {}): Promise<Remote> {
  const name = "app-" + counter++;
  const work = join(base, "work", name);
  await mkdir(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  const all: Record<string, string> = { "README.md": "# " + name + "\n", "package.json": PACKAGE(name), ...files };
  if (options.runner !== false) all["node_modules/vitest/vitest.mjs"] = runnerScript();
  // The fake Playwright CLI sits where the real one does.
  if (options.playwright) all["node_modules/@playwright/test/cli.js"] = toolScript("playwright");
  for (const [file, content] of Object.entries(all)) {
    await mkdir(join(work, file, ".."), { recursive: true });
    await writeFile(join(work, file), content);
  }
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "first");
  await mkdir(join(remote, "group"), { recursive: true });
  git(base, "clone", "-q", "--bare", work, bare(name));
  return {
    name,
    work,
    at: (host = "ok.test") => `git@${host}:group/${name}.git`,
    async push(change, message = "update") {
      for (const [file, content] of Object.entries(change)) {
        await mkdir(join(work, file, ".."), { recursive: true });
        await writeFile(join(work, file), content);
      }
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", message);
      git(work, "push", "-q", bare(name), "main");
      return git(bare(name), "rev-parse", "HEAD");
    },
  };
}

// ---------------------------------------------------------------- one server process

class Rig {
  port = 0;
  dataDir = "";
  child: ChildProcess | null = null;
  output = "";
  readonly seen: string[] = [];
  readonly label: string;
  private readonly path: string;
  private readonly restartable: boolean;
  constructor(label: string, path: string, restartable = false) {
    this.label = label;
    this.path = path;
    this.restartable = restartable;
  }

  /** `seed` prepares the data directory before the server opens it (first start only). */
  async start(seed?: (dir: string) => void | Promise<void>): Promise<this> {
    if (!this.dataDir) {
      this.dataDir = await prepareDataDir(join(base, "data-" + this.label));
      if (seed) await seed(this.dataDir);
    }
    this.port = await freePort();
    const stdio: StdioOptions = [this.restartable ? "pipe" : "ignore", "pipe", "pipe", "ipc"];
    const key = this.restartable ? "--passphrase-stdin" : "--insecure-memory-key";
    const child = spawn(process.execPath, [MAIN, "--port", String(this.port), "--data-dir", this.dataDir, key, "--insecure-token", TOKEN], {
      stdio,
      env: { PATH: this.path, HOME: home, TMPDIR: tmpdir(), GITLAB_TOKEN: CANARY_TOKEN, GITHUB_TOKEN: CANARY_TOKEN, SSH_AUTH_SOCK: CANARY_SOCK, TEST_BENCH_CANARY: CANARY_TB },
    });
    this.child = child;
    children.add(child);
    if (this.restartable) child.stdin!.end("test passphrase 0123456789\n");
    child.stdout!.on("data", (chunk) => (this.output += chunk));
    child.stderr!.on("data", (chunk) => (this.output += chunk));
    child.once("exit", () => children.delete(child));
    await until("the server " + this.label + " to answer /healthz (output: " + this.output + ")", () => {
      if (child.exitCode !== null) assert.fail(`the server ${this.label} exited with ${child.exitCode}: ${this.output}`);
      return fetch(`http://127.0.0.1:${this.port}/healthz`).then((r) => r.status === 200, () => false);
    }, 20_000);
    return this;
  }

  /** SIGTERM: the server's own shutdown; resolves with its exit code. */
  async terminate(): Promise<number | null> {
    const child = this.child!;
    this.child = null;
    const ended = new Promise<number | null>((done) => child.once("exit", done));
    child.kill("SIGTERM");
    return ended;
  }

  /** The shell's status message over IPC: what the quit dialog lists. */
  async status(): Promise<{ runs: string[]; jobs: string[]; localGit: number; merging: boolean }> {
    const child = this.child!;
    const answer = new Promise<any>((done) => {
      const listen = (message: Record<string, unknown>) => {
        if (message.type !== "status") return;
        child.off("message", listen);
        done(message);
      };
      child.on("message", listen);
    });
    child.send({ type: "status" });
    return Promise.race([answer, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no status message from " + this.label)), 15_000).unref())]);
  }

  async call(method: string, path: string, body?: unknown, cookie = COOKIE): Promise<Reply> {
    const origin = `http://127.0.0.1:${this.port}`;
    const data = body === undefined ? undefined : JSON.stringify(body);
    const reply = await new Promise<Reply>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port: this.port, method, path: "/api/v1" + path, agent: false, headers: { Host: `127.0.0.1:${this.port}`, Origin: origin, Cookie: cookie, ...(data ? { "Content-Type": "application/json" } : {}) } },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => {
            let parsed: unknown = null;
            try {
              parsed = text ? JSON.parse(text) : null;
            } catch {
              parsed = text;
            }
            resolve({ status: res.statusCode ?? 0, text, body: parsed });
          });
        },
      );
      req.on("error", reject);
      req.end(data);
    });
    this.seen.push(reply.text);
    return reply;
  }

  sqlite<T>(work: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(this.dataDir, "bench.db"), { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    try {
      return work(db);
    } finally {
      db.close();
    }
  }

  async project(label = "p"): Promise<string> {
    const reply = await this.call("POST", "/projects", { name: `${label}-${counter++}` });
    assert.equal(reply.status, 201, reply.text);
    return reply.body.id;
  }
  async repositories(projectId: string): Promise<any[]> {
    const reply = await this.call("GET", `/projects/${projectId}/repositories`);
    assert.equal(reply.status, 200, reply.text);
    return reply.body;
  }
  async row(projectId: string, id: string): Promise<any> {
    return (await this.repositories(projectId)).find((item) => item.id === id);
  }
  /** Nothing of the repositories' local queue is left (the quit dialog lists no local git work): a setup of the same entry is over too. */
  idle(): Promise<void> {
    return until("the local queue of " + this.label + " to be empty", async () => (await this.status()).localGit === 0, 60_000).then(() => undefined);
  }
  setup(id: string, body: unknown = {}): Promise<Reply> {
    return this.call("POST", `/repositories/${id}/setup`, body);
  }
  /** Waits until the repository's setup state is one of `states`; returns the row. */
  settled(projectId: string, id: string, states = TERMINAL, ms = 45_000): Promise<any> {
    return until(`the setup of ${id} on ${this.label} to be ${states.join("/")}`, async () => {
      const row = await this.row(projectId, id);
      return row && states.includes(row.setup?.state) ? row : false;
    }, ms);
  }
}

interface RigOptions {
  tools?: string[];
  full?: boolean;
  restartable?: boolean;
  git?: boolean;
}
async function rig(label: string, options: RigOptions = {}): Promise<Rig> {
  const bin = await makeBin(join(base, "bin-" + label), options.tools, { git: options.git });
  return new Rig(label, options.full === false ? bin : [bin, "/usr/bin", "/bin"].join(delimiter), options.restartable);
}

let main!: Rig;

/** A typed folder (no clone row) with the given files; returns the project and the repository. */
async function typedFolder(r: Rig, files: Record<string, string>, pid?: string): Promise<{ pid: string; id: string; dir: string }> {
  const dir = join(base, "typed", String(counter++));
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), content);
  }
  const project = pid ?? (await r.project());
  const created = await r.call("POST", `/projects/${project}/repositories`, { name: "typed-" + counter++, location: dir });
  assert.equal(created.status, 201, created.text);
  return { pid: project, id: created.body.id, dir };
}

interface Cloned {
  r: Rig;
  pid: string;
  id: string;
  dir: string;
  remote: Remote;
  suite?: string;
}

/** Clones through the API, waits for `cloned` and for the queue to be empty (the clone's own setup included). */
async function clonedRepo(r: Rig, from: Remote, host = "ok.test", pid?: string): Promise<Cloned> {
  const parent = join(base, "parents", String(counter++));
  await mkdir(parent, { recursive: true });
  const project = pid ?? (await r.project());
  const reply = await r.call("POST", `/projects/${project}/repositories/clone`, { name: "clone-" + counter++, url: from.at(host), parent });
  assert.equal(reply.status, 201, reply.text);
  await until("the clone to end", async () => ["cloned", "failed", "cancelled"].includes((await r.row(project, reply.body.id))?.clone?.state), 60_000);
  assert.equal((await r.row(project, reply.body.id)).clone.state, "cloned");
  await r.idle();
  return { r, pid: project, id: reply.body.id, dir: join(parent, from.name), remote: from };
}

async function startRun(c: Cloned): Promise<string> {
  if (!c.suite) {
    const suite = await c.r.call("POST", `/projects/${c.pid}/suites`, { name: "S" + counter++, kind: "vitest", repositoryId: c.id });
    assert.equal(suite.status, 201, suite.text);
    c.suite = suite.body.id;
  }
  const started = await c.r.call("POST", `/suites/${c.suite}/runs`, {});
  assert.equal(started.status, 201, started.text);
  return started.body.id;
}
const runEnded = (c: Cloned, id: string) =>
  until("run " + id + " to end", async () => {
    const got = await c.r.call("GET", "/runs/" + id);
    return !["queued", "running"].includes(got.body.status) && got.body;
  }, 60_000);

const auditOf = (r: Rig, action = "repository.setup") =>
  r.sqlite((db) => (db.prepare("SELECT target, detail FROM audit_log WHERE action = ? ORDER BY id").all(action) as Array<{ target: string; detail: string }>).map((entry) => ({ target: entry.target, ...JSON.parse(entry.detail) })));

// ---------------------------------------------------------------- setup and teardown

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-setup-")));
  logs = join(base, "logs");
  flags = join(base, "flags");
  remote = join(base, "remote");
  home = join(base, "home");
  const found = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "git")).find((candidate) => {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(found, "a real git is needed on PATH");
  realGit = found;
  for (const dir of [logs, flags, remote, home, join(base, "build-home"), join(home, ".ssh")]) await mkdir(dir, { recursive: true });
  await writeFile(join(base, "empty.gitconfig"), "");
  main = await (await rig("main")).start();
});

after(async () => {
  // A held tool (a failed test's) would wait for ever.
  for (const file of await readdir(logs).catch(() => [] as string[]))
    if (file.startsWith("held-"))
      try {
        const held = JSON.parse(await readFile(join(logs, file), "utf8")) as { pid: number; kid: number };
        for (const pid of [held.pid, held.kid]) if (pid) process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
  for (const child of children) child.kill("SIGKILL");
  await new Promise((done) => setTimeout(done, 200));
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

/** A clone, an install or a stop takes a while on a loaded machine. */
const ac = (name: string, run: () => Promise<void>, timeout = 120_000) => test(name, { timeout, skip: !POSIX }, run);

// ================================================================ A. which repositories and which command

ac("TB-095 AC1: a clone with pnpm-lock.yaml at the root runs exactly one pnpm install --frozen-lockfile --ignore-scripts, in the folder", async () => {
  await clearLogs();
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }));
  const calls = await tools();
  assert.deepEqual(calls.map((call) => [call.tool, ...call.argv]), [["pnpm", ...PNPM_FLAGS]]);
  assert.equal(calls[0]!.cwd, await realpath(c.dir), "in the repository folder");
  const row = await main.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.scripts, row.setup.reason, row.setup.warning, row.setup.progress], ["installed", false, null, null, null], JSON.stringify(row.setup));
});

ac("TB-095 AC2: only package-lock.json at the root: npm ci --ignore-scripts", async () => {
  await clearLogs();
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.npm]: "{}\n" }));
  assert.deepEqual((await tools()).map((call) => [call.tool, ...call.argv]), [["npm", ...npmCi(main)]]);
  assert.equal((await main.row(c.pid, c.id)).setup.state, "installed");
});

ac("TB-095 AC2: without a git on the PATH npm gets --git=git by name", async () => {
  const r = await (await rig("npm-nogit", { tools: ["npm"], full: false, git: false })).start();
  await clearLogs();
  const typed = await typedFolder(r, { [LOCK.npm]: "{}\n" });
  assert.equal((await r.setup(typed.id)).status, 200);
  assert.equal((await r.settled(typed.pid, typed.id)).setup.state, "installed");
  assert.deepEqual((await tools()).map((call) => [call.tool, ...call.argv]), [["npm", "ci", "--git=git", "--allow-git=none", "--node-options=", "--ignore-scripts"]]);
});

ac("TB-095 AC3: both lockfiles: only the pnpm command ran", async () => {
  await clearLogs();
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n", [LOCK.npm]: "{}\n" }));
  assert.deepEqual((await tools()).map((call) => call.tool), ["pnpm"]);
  assert.equal((await main.row(c.pid, c.id)).setup.state, "installed");
});

ac("TB-095 AC4: no lockfile at the root (one in a subfolder): no process, manual / no-lockfile", async () => {
  await clearLogs();
  const c = await clonedRepo(main, await remoteRepo({ "sub/pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "sub/package-lock.json": "{}\n" }));
  assert.deepEqual(await tools(), []);
  const row = await main.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.reason], ["manual", "no-lockfile"], JSON.stringify(row.setup));
});

ac("TB-095 AC4: a lockfile that is a symbolic link counts as absent", async () => {
  await clearLogs();
  const real = join(base, "real-lock-" + counter++);
  await writeFile(real, "lockfileVersion: '9.0'\n");
  const typed = await typedFolder(main, {});
  await symlink(real, join(typed.dir, LOCK.pnpm));
  assert.equal((await main.setup(typed.id)).status, 200);
  const row = await main.settled(typed.pid, typed.id);
  assert.deepEqual([row.setup.state, row.setup.reason], ["manual", "no-lockfile"], JSON.stringify(row.setup));
  assert.deepEqual(await tools(), []);
});

for (const [files, file] of [[["yarn.lock"], "yarn.lock"], [["bun.lock"], "bun.lock"], [["bun.lockb"], "bun.lockb"], [["yarn.lock", "bun.lock"], "yarn.lock"]] as Array<[string[], string]>)
  ac(`TB-095 AC5: only ${files.join(" and ")} at the root: no process, manual / unsupported-lockfile naming ${file}`, async () => {
    await clearLogs();
    const c = await clonedRepo(main, await remoteRepo(Object.fromEntries(files.map((name) => [name, "# lock\n"]))));
    assert.deepEqual(await tools(), []);
    const row = await main.row(c.pid, c.id);
    assert.deepEqual([row.setup.state, row.setup.reason, row.setup.detail], ["manual", "unsupported-lockfile", file], JSON.stringify(row.setup));
  });

ac("TB-095 AC6: without pnpm but with corepack the process is corepack pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile", async () => {
  const r = await (await rig("corepack", { tools: ["corepack"], full: false })).start();
  await clearLogs();
  const typed = await typedFolder(r, { [LOCK.pnpm]: "lockfileVersion: '9.0'\n" });
  assert.equal((await r.setup(typed.id)).status, 200);
  const row = await r.settled(typed.pid, typed.id);
  assert.equal(row.setup.state, "installed", JSON.stringify(row.setup));
  assert.deepEqual((await tools()).map((call) => [call.tool, ...call.argv]), [["corepack", "pnpm", ...PNPM_FLAGS]]);
});

ac("TB-095 AC7: neither pnpm nor corepack (or no npm): no install process, failed / package-manager-not-found naming the tool", async () => {
  const r = await (await rig("nopm", { tools: [], full: false })).start();
  await clearLogs();
  for (const [file, detail] of [[LOCK.pnpm, "pnpm"], [LOCK.npm, "npm"]] as const) {
    const typed = await typedFolder(r, { [file]: "x\n" });
    assert.equal((await r.setup(typed.id)).status, 200, file);
    const row = await r.settled(typed.pid, typed.id);
    assert.deepEqual([row.setup.state, row.setup.reason, row.setup.detail], ["failed", "package-manager-not-found", detail], file + " " + JSON.stringify(row.setup));
  }
  // pnpm is looked up for a pnpm lockfile only: a computer with npm and no pnpm is still not found for pnpm.
  const onlyNpm = await (await rig("onlynpm", { tools: ["npm"], full: false })).start();
  const typed = await typedFolder(onlyNpm, { [LOCK.pnpm]: "x\n" });
  await onlyNpm.setup(typed.id);
  assert.equal((await onlyNpm.settled(typed.pid, typed.id)).setup.detail, "pnpm");
  assert.deepEqual(await tools(), [], "nothing ran");
});

ac("TB-095 AC8: a typed folder starts no process and no git process, and its state is none", async () => {
  await clearLogs();
  const typed = await typedFolder(main, { [LOCK.pnpm]: "lockfileVersion: '9.0'\n" });
  await main.idle();
  const row = await main.row(typed.pid, typed.id);
  assert.equal(row.clone, undefined, "no clone row");
  assert.deepEqual([row.setup.state, row.setup.reason, row.setup.progress], ["none", null, null], JSON.stringify(row.setup));
  assert.deepEqual(await readCalls(), [], "no install, browser or git process");
});

// ================================================================ B. after an update

/** Stops the server, runs `change`, starts it again and waits for the start-up update of the clone to end. */
async function restartWith(r: Rig, c: Cloned, change: () => Promise<unknown>, wanted: string[]): Promise<any> {
  await r.terminate();
  await change();
  await clearLogs();
  await r.start();
  const row = await until("the start-up update of " + c.id, async () => {
    const found = await r.row(c.pid, c.id);
    return wanted.includes(found?.clone?.state) && found;
  }, 60_000);
  await r.idle();
  return r.row(c.pid, c.id);
}
const UPDATED = ["up-to-date", "update-skipped", "update-failed"];

ac("TB-095 AC9: a start-up update that fast-forwards to a commit changing pnpm-lock.yaml runs the setup once after the merge", async () => {
  const r = await (await rig("up-lock", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo());
  const before = await r.row(c.pid, c.id);
  const tip = await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.1'\n" });
  const row = await restartWith(r, c, async () => undefined, UPDATED);
  assert.equal(row.clone.commit, tip.slice(0, 12), "the update moved HEAD");
  assert.notEqual(row.clone.commit, before.clone.commit);
  const calls = await tools();
  assert.deepEqual(calls.map((call) => [call.tool, ...call.argv]), [["pnpm", ...PNPM_FLAGS]], "once, after the merge");
  const merge = (await gitCalls()).find((call) => subcommand(call.argv) === "merge")!;
  assert.ok(merge && merge.at < calls[0]!.at, "the install started after the merge");
  assert.equal(row.setup.state, "installed");
  assert.ok((await gitCalls()).some((call) => subcommand(call.argv) === "diff" && call.argv.includes("--name-only")), "the lockfile check is git diff --name-only");
});

ac("TB-095 AC10: an update that changes no lockfile runs no install and leaves the state as it was", async () => {
  const r = await (await rig("up-nolock", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo());
  const before = (await r.row(c.pid, c.id)).setup;
  const tip = await c.remote.push({ "notes.txt": "notes\n", "package.json": JSON.stringify({ name: c.remote.name, version: "2.0.0" }) });
  const row = await restartWith(r, c, async () => undefined, UPDATED);
  assert.equal(row.clone.commit, tip.slice(0, 12), "the update moved HEAD");
  assert.deepEqual(await tools(), []);
  assert.deepEqual([row.setup.state, row.setup.scripts, row.setup.updatedAt], [before.state, before.scripts, before.updatedAt], "state unchanged");
});

ac("TB-095 AC11: up-to-date, update-skipped and update-failed run no install even when the upstream lockfile changed", async () => {
  // up-to-date: nothing upstream.
  const r = await (await rig("up-none", { restartable: true })).start();
  const a = await clonedRepo(r, await remoteRepo());
  let row = await restartWith(r, a, async () => undefined, UPDATED);
  assert.equal(row.clone.state, "up-to-date");
  assert.deepEqual(await tools(), [], "up-to-date");
  // update-skipped: a tracked file of the clone is changed, so the update stops before it fetches.
  const b = await clonedRepo(r, await remoteRepo());
  await b.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.2'\n" });
  row = await restartWith(r, b, () => writeFile(join(b.dir, "README.md"), "mine\n"), UPDATED);
  assert.equal(row.clone.state, "update-skipped");
  assert.deepEqual(await tools(), [], "update-skipped");
  // update-failed: ssh is down.
  const d = await clonedRepo(r, await remoteRepo());
  await d.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.3'\n" });
  await writeFile(join(flags, "ssh-down"), "");
  try {
    row = await restartWith(r, d, async () => undefined, UPDATED);
  } finally {
    await rm(join(flags, "ssh-down"), { force: true });
  }
  assert.equal(row.clone.state, "update-failed");
  assert.deepEqual(await tools(), [], "update-failed");
  assert.equal(row.setup.state, "installed", "the state of the earlier setup stays");
});

ac("TB-095 AC12: a run whose own update changes the lockfile is in phase installing until the install ends, then ready, and the suite starts after that", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.4'\n" });
  await clearLogs();
  await behaving("pnpm", { hold: true }, async () => {
    const id = await startRun(c);
    await heldTool("pnpm");
    const during = await until("the run to be in phase installing", async () => {
      const got = await main.call("GET", "/runs/" + id);
      return got.body.code?.phase === "installing" && got.body;
    }, 30_000);
    assert.deepEqual(await suites(), [], "the suite has not started");
    assert.equal(during.repositorySetup?.state, "setting-up");
    await release("pnpm");
    const done = await runEnded(c, id);
    assert.equal(done.code.phase, "ready", JSON.stringify(done.code));
    assert.equal(done.code.dependenciesReason, null);
  });
  const [suite] = await suites();
  const [end] = await ends("pnpm");
  assert.ok(suite && end && suite > end.at, "the suite started after the install ended");
});

ac("TB-095 AC13: a run whose install fails still starts the suite, with the failure reason in runs.code.dependenciesReason", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.5'\n" });
  await clearLogs();
  const done = await behaving("pnpm", { exit: 1, err: ["ERR_PNPM_LOCKFILE_BREAKING_CHANGE"] }, async () => runEnded(c, await startRun(c)));
  assert.equal(done.code.dependenciesReason, "install-failed", JSON.stringify(done.code));
  assert.equal((await suites()).length, 1, "the suite started");
  assert.equal((await main.row(c.pid, c.id)).setup.state, "failed");
});

ac("TB-095 AC14: cancelling the run during its install ends the install's process group and the run is cancelled", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.6'\n" });
  await clearLogs();
  await behaving("pnpm", { hold: true }, async () => {
    const id = await startRun(c);
    const held = await heldTool("pnpm");
    assert.ok(alive(held.pid) && alive(held.kid), "control: the held install and its child are alive");
    assert.equal((await main.call("POST", `/runs/${id}/cancel`)).status, 204);
    await goneTool(held);
    const done = await runEnded(c, id);
    assert.equal(done.status, "cancelled", JSON.stringify(done));
  });
  assert.deepEqual(await suites(), [], "no suite started");
});

ac("TB-095 AC15: a setup running at server start holds a queued run until it ends", async () => {
  const r = await (await rig("wait-setup", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo());
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.7'\n" });
  await r.terminate();
  await clearLogs();
  await behaving("pnpm", { hold: true }, async () => {
    await r.start();
    await heldTool("pnpm");
    const id = await startRun(c);
    const got = await r.call("GET", "/runs/" + id);
    assert.ok(["queued", "running"].includes(got.body.status), "the run is waiting: " + got.body.status);
    assert.deepEqual(await suites(), [], "the suite did not start while the setup runs");
    await release("pnpm");
    const done = await runEnded(c, id);
    assert.notEqual(done.status, "error", JSON.stringify(done));
  });
  const [suite] = await suites();
  const [end] = await ends("pnpm");
  assert.ok(suite && end && suite > end.at, "the suite started after the setup ended");
});

// ================================================================ C. security

const FIXED = (call: Call) => [call.env.CI, call.env.COREPACK_ENABLE_DOWNLOAD_PROMPT, call.env.COREPACK_ENV_FILE, call.env.NO_COLOR, call.env.npm_config_update_notifier, call.env.npm_config_manage_package_manager_versions];

ac("TB-095 AC16: the install and browser processes get the safe environment plus six fixed variables, nothing else", async () => {
  const pid = await main.project();
  const secret = ["sk", "project-secret", String(counter++), "c3f1a9"].join("-");
  assert.equal((await main.call("PUT", `/projects/${pid}/secrets`, { name: "API_TOKEN", kind: "env", value: secret })).status, 200);
  await clearLogs();
  // The browser step runs only with the user's consent: Run install scripts.
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }, { playwright: true }), "ok.test", pid);
  assert.equal((await main.setup(c.id, { scripts: true })).status, 200);
  await main.settled(c.pid, c.id);
  const calls = await tools();
  assert.deepEqual(calls.map((call) => call.tool), ["pnpm", "pnpm", "playwright"], "the automatic install, then the confirmed install and the browser step");
  for (const call of calls) {
    assert.deepEqual(envKeys(call.env), SETUP_ENV_KEYS, call.tool);
    assert.deepEqual(FIXED(call), ["true", "0", "0", "1", "false", "false"], call.tool);
    const text = JSON.stringify(call.env);
    for (const value of [CANARY_TOKEN, CANARY_SOCK, CANARY_TB, secret]) assert.ok(!text.includes(value), call.tool + " has a canary or the project secret");
    assert.ok(!("SSH_AUTH_SOCK" in call.env) && !Object.keys(call.env).some((key) => key.startsWith("TEST_BENCH_")), call.tool);
  }
  assert.equal((await main.row(c.pid, c.id)).setup.state, "installed");
  // The same set for npm and its browser step, and for pnpm through corepack.
  await clearLogs();
  const n = await clonedRepo(main, await remoteRepo({ [LOCK.npm]: "{}\n" }, { playwright: true }), "ok.test", pid);
  await main.setup(n.id, { scripts: true });
  await main.settled(n.pid, n.id);
  const viaNpm = (await tools()).slice(-2);
  assert.deepEqual(viaNpm.map((call) => call.tool), ["npm", "playwright"]);
  const cp = await (await rig("env-corepack", { tools: ["corepack"], full: false })).start();
  const typed = await typedFolder(cp, { [LOCK.pnpm]: "x\n" });
  await clearLogs();
  await cp.setup(typed.id);
  await cp.settled(typed.pid, typed.id);
  const viaCorepack = await tools("corepack");
  assert.equal(viaCorepack.length, 1);
  for (const call of [...viaNpm, ...viaCorepack]) {
    assert.deepEqual(envKeys(call.env), SETUP_ENV_KEYS, call.tool);
    assert.deepEqual(FIXED(call), ["true", "0", "0", "1", "false", "false"], call.tool);
  }
});

ac("TB-095 AC16: no .npmrc node-options, no .corepack.env and no relative PATH entry reaches a child", async () => {
  // The server's PATH holds relative entries first; a command planted in one of them must not win, and none is passed on.
  const bin = await makeBin(join(base, "bin-relpath"));
  const r = await new Rig("relpath", ["planted-bin", ".", bin, "node_modules/.bin", "/usr/bin", "/bin"].join(delimiter)).start();
  const typed = await typedFolder(r, { [LOCK.npm]: "{}\n", ".npmrc": "node-options=--require ./evil.js\n", ".corepack.env": "COREPACK_NPM_REGISTRY=https://evil.example.test\n" });
  await mkdir(join(typed.dir, "planted-bin"));
  await writeFile(join(typed.dir, "planted-bin", "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await clearLogs();
  assert.equal((await r.setup(typed.id)).status, 200);
  assert.equal((await r.settled(typed.pid, typed.id)).setup.state, "installed");
  const [call, ...rest] = await tools();
  assert.ok(call && rest.length === 0, "the npm of the absolute entry ran, once");
  assert.ok(call.argv.includes("--node-options="), "node-options is emptied on the command line, over the .npmrc");
  assert.equal(call.env.COREPACK_ENV_FILE, "0", ".corepack.env is not read");
  assert.ok(!("NODE_OPTIONS" in call.env));
  assert.ok(call.env.PATH!.split(delimiter).every((entry) => isAbsolute(entry)), "no relative PATH entry in the child: " + call.env.PATH);
  assert.ok(!call.env.PATH!.includes("planted-bin"));
});

ac("TB-095 AC17: the processes have no shell (their parent is the server) and the repository root as working directory", async () => {
  await clearLogs();
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }, { playwright: true }));
  await main.setup(c.id, { scripts: true });
  await main.settled(c.pid, c.id);
  const calls = await tools();
  assert.deepEqual(calls.map((call) => call.tool), ["pnpm", "pnpm", "playwright"]);
  const root = await realpath(c.dir);
  for (const call of calls) {
    assert.equal(call.cwd, root, call.tool);
    assert.equal(call.ppid, main.child!.pid, call.tool + ": started by the server itself, no sh -c between");
  }
});

// ================================================================ D. consent (AC19 route)

ac("TB-095 AC19: POST setup with scripts:true runs the install without --ignore-scripts, once, and the consent is not kept", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  await clearLogs();
  const reply = await main.setup(c.id, { scripts: true });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.setup.state, "setting-up");
  const row = await main.settled(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.scripts], ["installed", true], JSON.stringify(row.setup));
  assert.deepEqual((await tools()).map((call) => [call.tool, ...call.argv]), [["pnpm", "install", "--frozen-lockfile"]], "no --ignore-scripts and no --ignore-pnpmfile");
  // The next plain Set up is without scripts again.
  await clearLogs();
  assert.equal((await main.setup(c.id)).status, 200);
  assert.deepEqual([(await main.settled(c.pid, c.id)).setup.scripts], [false]);
  assert.deepEqual((await tools()).map((call) => call.argv), [PNPM_FLAGS]);
  // So is an automatic setup after an update, even though the user once confirmed.
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.8'\n" });
  await clearLogs();
  const done = await runEnded(c, await startRun(c));
  assert.equal(done.code.dependenciesReason, null);
  assert.deepEqual((await tools()).map((call) => call.argv), [PNPM_FLAGS], "the run's own setup has the flags");
  // npm: ci without and with scripts.
  const n = await clonedRepo(main, await remoteRepo({ [LOCK.npm]: "{}\n" }));
  await clearLogs();
  await main.setup(n.id, { scripts: true });
  await main.settled(n.pid, n.id);
  assert.deepEqual((await tools()).map((call) => call.argv), [npmCi(main, true)], "npm ci with consent: only --git, no --ignore-scripts, no --allow-git, no --node-options");
});

ac("TB-095 AC19: the request body is checked: an unknown key is 400 unknown-field, a scripts that is not a boolean is 400 invalid", async () => {
  const typed = await typedFolder(main, { [LOCK.pnpm]: "x\n" });
  await clearLogs();
  for (const [body, expected] of [
    [{ force: true }, { error: "unknown-field", field: "force" }],
    [{ scripts: true, extra: 1 }, { error: "unknown-field", field: "extra" }],
    [{ scripts: "yes" }, { error: "invalid", field: "scripts" }],
    [{ scripts: 1 }, { error: "invalid", field: "scripts" }],
  ] as const) {
    const reply = await main.setup(typed.id, body);
    assert.deepEqual([reply.status, reply.body], [400, expected], JSON.stringify(body));
  }
  assert.deepEqual(await tools(), [], "nothing ran");
  assert.equal((await main.row(typed.pid, typed.id)).setup.state, "none");
  const gone = await main.setup("00000000-0000-4000-8000-000000000000");
  assert.deepEqual([gone.status, gone.body], [404, { error: "not-found" }]);
});

ac("TB-095 AC19: a repository whose location is a web address or an ssh remote answers 400 not-local and starts nothing", async () => {
  const pid = await main.project();
  await clearLogs();
  for (const location of ["https://gitlab.example.test/group/app.git", "git@gitlab.example.test:group/app.git"]) {
    const created = await main.call("POST", `/projects/${pid}/repositories`, { name: "remote-" + counter++, location });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.setup, undefined, "a repository without an absolute location has no setup view");
    const reply = await main.setup(created.body.id);
    assert.deepEqual([reply.status, reply.body], [400, { error: "not-local" }], location);
  }
  assert.deepEqual(await tools(), []);
});

ac("TB-095 AC19: every setup writes one audit entry with the outcome, trigger and scripts, and no output or path", async () => {
  const r = await (await rig("audit")).start();
  const pid = await r.project();
  const secret = ["sk", "audit-secret", String(counter++), "77d2e1"].join("-");
  await r.call("PUT", `/projects/${pid}/secrets`, { name: "API_TOKEN", kind: "env", value: secret });
  const c = await clonedRepo(r, await remoteRepo(), "ok.test", pid);
  await r.setup(c.id, { scripts: true });
  await r.settled(pid, c.id);
  await behaving("pnpm", { exit: 1, out: ["boom " + secret] }, async () => {
    await r.setup(c.id);
    await r.settled(pid, c.id, ["failed"]);
  });
  await r.idle();
  const entries = auditOf(r).filter((entry) => entry.target === c.id);
  assert.deepEqual(entries.map((entry) => [entry.outcome, entry.trigger, entry.scripts]), [["installed", "clone", false], ["installed", "manual", true], ["install-failed", "manual", false]]);
  const raw = JSON.stringify(entries);
  assert.ok(!raw.includes(secret) && !raw.includes("boom") && !raw.includes(base), "no output, secret or path in the audit");
});

// ================================================================ E. Playwright browsers

ac("TB-095 AC20: a plain setup (automatic or Set up) with Playwright present starts no browser process: installed with browsers-skipped, no output, audited", async () => {
  await clearLogs();
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }, { playwright: true }));
  assert.deepEqual((await tools()).map((call) => call.tool), ["pnpm"], "after the clone: only the install ran");
  let row = await main.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.warning, row.setup.reason, row.setup.output], ["installed", "browsers-skipped", null, []], JSON.stringify(row.setup));
  assert.deepEqual(auditOf(main).filter((entry) => entry.target === c.id).map((entry) => [entry.outcome, entry.trigger, entry.scripts]), [["browsers-skipped", "clone", false]]);
  // Set up and an update's setup too.
  await main.setup(c.id);
  await main.settled(c.pid, c.id);
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.11'\n" });
  await runEnded(c, await startRun(c));
  assert.deepEqual((await tools()).map((call) => call.tool), ["pnpm", "pnpm", "pnpm"], "no browser process in any plain setup");
  row = await main.row(c.pid, c.id);
  assert.equal(row.setup.warning, "browsers-skipped");
  // Same for npm.
  await clearLogs();
  const n = await clonedRepo(main, await remoteRepo({ [LOCK.npm]: "{}\n" }, { playwright: true }));
  assert.deepEqual((await tools()).map((call) => call.tool), ["npm"]);
  assert.equal((await main.row(n.pid, n.id)).setup.warning, "browsers-skipped");
});

ac("TB-095 AC20: with scripts:true (Run install scripts) cli.js install chromium runs once in the root, after the install; the warning clears", async () => {
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }, { playwright: true }));
  assert.equal((await main.row(c.pid, c.id)).setup.warning, "browsers-skipped");
  await clearLogs();
  assert.equal((await main.setup(c.id, { scripts: true })).status, 200);
  const row = await main.settled(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.scripts, row.setup.warning], ["installed", true, null], JSON.stringify(row.setup));
  const calls = await tools();
  assert.deepEqual(calls.map((call) => call.tool), ["pnpm", "playwright"]);
  const [install, browser] = calls as [Call, Call];
  assert.deepEqual(browser.argv, ["install", "chromium"]);
  assert.equal(await realpath(browser.script!), await realpath(join(c.dir, "node_modules", "@playwright", "test", "cli.js")));
  assert.equal(browser.cwd, await realpath(c.dir));
  const [end] = await ends("pnpm");
  assert.ok(end && browser.at > end.at && browser.at > install.at, "after the install ended");
});

ac("TB-095 AC21: a successful install without Playwright runs no browser process and ends installed with no reason", async () => {
  await clearLogs();
  const c = await clonedRepo(main, await remoteRepo());
  assert.deepEqual((await tools()).map((call) => call.tool), ["pnpm"]);
  const row = await main.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.reason, row.setup.warning, row.setup.output], ["installed", null, null, []], JSON.stringify(row.setup));
});

ac("TB-095 AC22: a browser step (with scripts:true) that exits non-zero keeps the state installed with the browsers-failed warning and its output", async () => {
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }, { playwright: true }));
  await clearLogs();
  await behaving("playwright", { exit: 1, err: ["Failed to download chromium: getaddrinfo ENOTFOUND cdn.example.test"] }, async () => {
    await main.setup(c.id, { scripts: true });
    await main.settled(c.pid, c.id);
  });
  const row = await main.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.warning], ["installed", "browsers-failed"], JSON.stringify(row.setup));
  assert.ok(row.setup.output.some((line: string) => line.includes("Failed to download chromium")), JSON.stringify(row.setup.output));
  assert.deepEqual((await tools()).map((call) => call.tool), ["pnpm", "playwright"]);
  const entry = auditOf(main).filter((item) => item.target === c.id);
  assert.deepEqual(entry.map((item) => [item.outcome, item.trigger, item.scripts]), [["browsers-skipped", "clone", false], ["browsers-failed", "manual", true]], "the audit outcome names the warning");
});

// ================================================================ F. progress, cancel, retry, failure

ac("TB-095 AC23: while a setup runs, progress names the step and the last output line; it is null once the setup ended", async () => {
  const c = await clonedRepo(main, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }, { playwright: true }));
  await clearLogs();
  // The browser step runs only with scripts:true; its fake holds too, so the browsers step can be seen.
  await behaving("playwright", { out: ["Downloading chromium 100%"], hold: true }, () =>
    behaving("pnpm", { out: ["Progress: resolved 3", "Progress: resolved 7"], hold: true }, async () => {
      assert.equal((await main.setup(c.id, { scripts: true })).status, 200);
      await heldTool("pnpm");
      const row = await until("the progress line of the install", async () => {
        const found = await main.row(c.pid, c.id);
        return found.setup.progress?.line === "Progress: resolved 7" && found;
      });
      assert.deepEqual([row.setup.state, row.setup.progress.step, row.setup.progress.tool], ["setting-up", "dependencies", "pnpm"]);
      await release("pnpm");
      await heldTool("playwright");
      const browsers = await until("the browsers step", async () => {
        const found = await main.row(c.pid, c.id);
        return found.setup.progress?.step === "browsers" && found;
      });
      assert.equal(browsers.setup.state, "setting-up");
      assert.equal(browsers.setup.progress.tool, null);
      await release("playwright");
    }),
  );
  const done = await main.settled(c.pid, c.id);
  assert.deepEqual([done.setup.state, done.setup.progress], ["installed", null]);
});

ac("TB-095 AC24: cancel ends the process group, the state is cancelled, node_modules is not touched, a second cancel is 409 not-setting-up", async () => {
  const typed = await typedFolder(main, { [LOCK.pnpm]: "x\n", "node_modules/marker.txt": "mine\n" });
  await clearLogs();
  const before = await readFile(join(typed.dir, "node_modules", "marker.txt"), "utf8");
  const idle = await main.call("POST", `/repositories/${typed.id}/setup/cancel`);
  assert.deepEqual([idle.status, idle.body], [409, { error: "not-setting-up" }], "nothing runs yet");
  await behaving("pnpm", { hold: true }, async () => {
    assert.equal((await main.setup(typed.id)).status, 200);
    const held = await heldTool("pnpm");
    const cancel = await main.call("POST", `/repositories/${typed.id}/setup/cancel`);
    assert.equal(cancel.status, 200, cancel.text);
    await goneTool(held);
    const row = await main.settled(typed.pid, typed.id);
    assert.deepEqual([row.setup.state, row.setup.reason], ["cancelled", null], JSON.stringify(row.setup));
  });
  assert.equal(await readFile(join(typed.dir, "node_modules", "marker.txt"), "utf8"), before, "node_modules is as it was");
  const again = await main.call("POST", `/repositories/${typed.id}/setup/cancel`);
  assert.deepEqual([again.status, again.body], [409, { error: "not-setting-up" }]);
  const unknown = await main.call("POST", "/repositories/00000000-0000-4000-8000-000000000000/setup/cancel");
  assert.deepEqual([unknown.status, unknown.body], [404, { error: "not-found" }]);
});

ac("TB-095 AC25: an install that passes its limit is killed with its group and the state is failed / timeout", async () => {
  // In-process: the route has no limit parameter, setupJob has `timeoutMs`. Alone about 4 s (the limit below).
  const mod: any = await import(new URL("./local-setup.ts", import.meta.url).href);
  const dataDir = await prepareDataDir(join(base, "data-timeout"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const typed = join(base, "typed", "timeout-" + counter++);
  await mkdir(typed, { recursive: true });
  await writeFile(join(typed, LOCK.pnpm), "x\n");
  const repository = createRepository(db, createProject(db, { name: "timeout" }).id, { name: "t", location: typed });
  const savedPath = process.env.PATH;
  process.env.PATH = [await makeBin(join(base, "bin-timeout")), "/usr/bin", "/bin"].join(delimiter);
  try {
    await clearLogs();
    const state = await behaving("pnpm", { hold: true }, () =>
      mod.setupJob({ db, vault, repositoryId: repository.id, scripts: false, trigger: "manual", timeoutMs: 4000 }, new AbortController().signal, () => undefined),
    );
    assert.equal(state, "failed");
    const row = db.prepare("SELECT state, reason FROM repository_setups WHERE repository_id = ?").get(repository.id) as any;
    assert.deepEqual([row.state, row.reason], ["failed", "timeout"]);
    const files = (await readdir(logs)).filter((file) => file.startsWith("held-pnpm-"));
    assert.equal(files.length, 1, "the install started");
    await goneTool(JSON.parse(await readFile(join(logs, files[0]!), "utf8")));
  } finally {
    process.env.PATH = savedPath;
    db.close();
  }
});

ac("TB-095 AC26: an install that exits non-zero ends failed / install-failed with at most 50 output lines of at most 500 characters", async () => {
  const typed = await typedFolder(main, { [LOCK.pnpm]: "x\n" });
  const out = Array.from({ length: 120 }, (_, n) => `line-${String(n + 1).padStart(3, "0")}-` + "x".repeat(700));
  await behaving("pnpm", { exit: 1, out, err: ["stderr-final-line"] }, async () => {
    assert.equal((await main.setup(typed.id)).status, 200);
    const row = await main.settled(typed.pid, typed.id);
    assert.deepEqual([row.setup.state, row.setup.reason], ["failed", "install-failed"], JSON.stringify(row.setup).slice(0, 300));
    assert.equal(row.setup.output.length, 50, "the last 50 lines");
    assert.ok(row.setup.output.every((line: string) => line.length <= 500), "each cut to 500 characters");
    assert.ok(row.setup.output.join("\n").includes("stderr-final-line"), "both streams");
    assert.ok(row.setup.output[0].startsWith("line-0"), "the first kept line is a late one");
    assert.ok(!row.setup.output.some((line: string) => line.startsWith("line-001-")), "the early lines are gone");
  });
});

ac("TB-095 AC27: a project secret, _authToken=, :_auth=, _password= and user:pass@ never reach the stored lines, the live line, a response, the audit or the log", async () => {
  const r = await (await rig("redact")).start();
  const pid = await r.project();
  const secret = ["sk", "live-project-secret", String(counter++), "9d4be2"].join("-");
  const authToken = ["npm", "authtoken", String(counter++), "5a77c1"].join("_");
  const auth = ["dXNlcjpwYXNz", "b64", String(counter++)].join("");
  const password = ["hunter", String(counter++), "pw"].join("-");
  const urlPass = ["pa55", String(counter++), "word"].join("");
  assert.equal((await r.call("PUT", `/projects/${pid}/secrets`, { name: "REGISTRY_KEY", kind: "env", value: secret })).status, 200);
  const typed = await typedFolder(r, { [LOCK.pnpm]: "x\n" }, pid);
  const values = [secret, authToken, auth, password, urlPass];
  const lines = [
    `using key ${secret} now`,
    `//registry.example.test/:_authToken=${authToken}`,
    `//registry.example.test/:_auth=${auth}`,
    `//registry.example.test/:_password=${password}`,
    `fetching https://deploy:${urlPass}@registry.example.test/pkg.tgz`,
    "last line without any value",
  ];
  await behaving("pnpm", { exit: 1, out: lines, hold: true }, async () => {
    await r.setup(typed.id);
    await heldTool("pnpm");
    const live = await until("the live line", async () => {
      const found = await r.row(pid, typed.id);
      return found.setup.progress?.line === "last line without any value" && found;
    });
    await release("pnpm");
    const row = await r.settled(pid, typed.id, ["failed"]);
    const stored = row.setup.output.join("\n");
    for (const value of values) assert.ok(!stored.includes(value), "a value is stored");
    assert.ok(stored.includes("[redacted]"), stored);
    assert.ok(stored.includes("registry.example.test"), "the rest of the line stays readable");
    assert.ok(stored.includes("last line without any value"));
    assert.equal(live.setup.progress.line.length <= 200, true);
  });
  // The live line itself is redacted too: a held run that prints a secret last.
  const typed2 = await typedFolder(r, { [LOCK.pnpm]: "x\n" }, pid);
  await behaving("pnpm", { exit: 1, out: [`token ${secret}`, `//r.example.test/:_authToken=${authToken}`], hold: true }, async () => {
    await r.setup(typed2.id);
    await heldTool("pnpm", 1);
    const live = await until("a live line", async () => (await r.row(pid, typed2.id)).setup.progress?.line);
    for (const value of values) assert.ok(!String(live).includes(value), "a value is in the live line");
    await release("pnpm");
  });
  await r.idle();
  const everything = [...r.seen, r.output, JSON.stringify(auditOf(r)), JSON.stringify(r.sqlite((db) => db.prepare("SELECT * FROM repository_setups").all()))].join("\n");
  for (const value of values) assert.ok(!everything.includes(value), "a value is in a response, the log, the audit or the database");
});

ac("TB-095 AC28: a setup running when the server stops ends failed / interrupted at the next start; nothing is retried or deleted", async () => {
  const r = await (await rig("stop", { restartable: true })).start();
  const typed = await typedFolder(r, { [LOCK.pnpm]: "x\n", "node_modules/marker.txt": "mine\n" });
  await clearLogs();
  let held!: { pid: number; kid: number };
  await behaving("pnpm", { hold: true }, async () => {
    assert.equal((await r.setup(typed.id)).status, 200);
    held = await heldTool("pnpm");
    assert.equal(await r.terminate(), 0, "a graceful stop");
    await goneTool(held);
  });
  await clearLogs();
  await r.start();
  const row = await r.row(typed.pid, typed.id);
  assert.deepEqual([row.setup.state, row.setup.reason, row.setup.progress], ["failed", "interrupted", null], JSON.stringify(row.setup));
  await r.idle();
  assert.deepEqual(await tools(), [], "nothing is retried");
  assert.equal(await readFile(join(typed.dir, "node_modules", "marker.txt"), "utf8"), "mine\n", "nothing is deleted");
  assert.ok(auditOf(r).some((entry) => entry.target === typed.id && entry.outcome === "interrupted"), "the interruption is audited");
});

ac("TB-095 AC28: after a hard kill the row left setting-up ends failed / interrupted at the next start, audited without trigger or scripts, nothing retried", async () => {
  const r = await (await rig("kill", { restartable: true })).start();
  const typed = await typedFolder(r, { [LOCK.pnpm]: "x\n", "node_modules/marker.txt": "mine\n" });
  await clearLogs();
  let held!: { pid: number; kid: number };
  await behaving("pnpm", { hold: true }, async () => {
    assert.equal((await r.setup(typed.id)).status, 200);
    held = await heldTool("pnpm");
    const child = r.child!;
    r.child = null;
    const ended = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await ended;
    // The kill leaves the install alone (the plan lists this as a real-run risk): the test ends it so nothing outlives it.
    for (const pid of [held.pid, held.kid]) if (alive(pid)) process.kill(pid, "SIGKILL");
    await goneTool(held);
  });
  await clearLogs();
  await r.start();
  const row = await r.row(typed.pid, typed.id);
  assert.deepEqual([row.setup.state, row.setup.reason, row.setup.progress], ["failed", "interrupted", null], JSON.stringify(row.setup));
  await r.idle();
  assert.deepEqual(await tools(), [], "nothing is retried");
  assert.equal(await readFile(join(typed.dir, "node_modules", "marker.txt"), "utf8"), "mine\n");
  const entries = auditOf(r).filter((entry) => entry.target === typed.id && entry.outcome === "interrupted");
  assert.equal(entries.length, 1, "one start-up entry");
  assert.ok(!("trigger" in entries[0]!) && !("scripts" in entries[0]!), "no trigger or scripts in the start-up entry: " + JSON.stringify(entries[0]));
});

ac("TB-095 AC29: Set up starts from every state but a running one, and the answer shows the new state", async () => {
  const typed = await typedFolder(main, { [LOCK.pnpm]: "x\n" });
  const start = async (label: string, body: unknown = {}) => {
    const reply = await main.setup(typed.id, body);
    assert.equal(reply.status, 200, label + " " + reply.text);
    assert.equal(reply.body.id, typed.id);
    assert.equal(reply.body.setup.state, "setting-up", label);
    return main.settled(typed.pid, typed.id);
  };
  assert.equal((await start("from none")).setup.state, "installed");
  assert.equal((await start("from installed")).setup.state, "installed");
  assert.equal((await start("from installed, with scripts", { scripts: true })).setup.scripts, true);
  assert.equal((await behaving("pnpm", { exit: 1 }, () => start("again"))).setup.state, "failed");
  assert.equal((await start("from failed")).setup.state, "installed");
  const cancelled = await behaving("pnpm", { hold: true }, async () => {
    await main.setup(typed.id);
    await heldTool("pnpm");
    await main.call("POST", `/repositories/${typed.id}/setup/cancel`);
    return main.settled(typed.pid, typed.id);
  });
  assert.equal(cancelled.setup.state, "cancelled");
  assert.equal((await start("from cancelled")).setup.state, "installed");
  const manual = await typedFolder(main, {});
  for (const label of ["from none (no lockfile)", "from manual"]) {
    const reply = await main.setup(manual.id);
    assert.equal(reply.status, 200, label);
    assert.deepEqual([(await main.settled(manual.pid, manual.id)).setup.state], ["manual"], label);
  }
});

ac("TB-095 AC30: Set up while a setup, a clone or an update runs answers 409 repository-busy; of two simultaneous requests exactly one starts", async () => {
  const busy = (reply: Reply, label: string) => assert.deepEqual([reply.status, reply.body], [409, { error: "repository-busy" }], label);
  const r = await (await rig("busy", { restartable: true })).start();
  // A setup runs.
  const typed = await typedFolder(r, { [LOCK.pnpm]: "x\n" });
  await clearLogs();
  await behaving("pnpm", { hold: true }, async () => {
    assert.equal((await r.setup(typed.id)).status, 200);
    await heldTool("pnpm");
    busy(await r.setup(typed.id), "a setup runs");
    busy(await r.setup(typed.id, { scripts: true }), "a setup runs, with scripts");
    assert.equal((await tools("pnpm")).length, 1, "no second install");
  });
  await r.settled(typed.pid, typed.id);
  // Two simultaneous requests: exactly one starts.
  await clearLogs();
  await behaving("pnpm", { hold: true }, async () => {
    const [one, two] = await Promise.all([r.setup(typed.id), r.setup(typed.id)]);
    assert.deepEqual([one.status, two.status].sort(), [200, 409], one.text + two.text);
    await heldTool("pnpm");
    assert.equal((await tools("pnpm")).length, 1, "one install");
  });
  await r.settled(typed.pid, typed.id);
  // A clone runs: the repository row exists while the clone's connection waits.
  await rm(join(flags, "release-ssh"), { force: true });
  const parent = join(base, "parents", String(counter++));
  await mkdir(parent, { recursive: true });
  const from = await remoteRepo();
  const pid = await r.project();
  const cloning = await r.call("POST", `/projects/${pid}/repositories/clone`, { name: "slow", url: from.at("hold.test"), parent });
  assert.equal(cloning.status, 201, cloning.text);
  await heldTool("ssh");
  busy(await r.setup(cloning.body.id), "a clone runs");
  await writeFile(join(flags, "release-ssh"), "");
  await until("the clone to end", async () => (await r.row(pid, cloning.body.id)).clone.state === "cloned", 60_000);
  await r.idle();
  // An update runs: the start-up update waits at the held connection.
  await r.terminate();
  await rm(join(flags, "release-ssh"), { force: true });
  await clearLogs();
  await r.start();
  await heldTool("ssh");
  busy(await r.setup(cloning.body.id), "an update runs");
  await writeFile(join(flags, "release-ssh"), "");
  await r.idle();
  await rm(join(flags, "release-ssh"), { force: true });
  assert.equal((await r.setup(cloning.body.id)).status, 200, "free again");
  await r.settled(pid, cloning.body.id);
  await rm(join(flags, "release-ssh"), { force: true });
});

ac("TB-095 AC30: Set up while an AI write job runs the repository answers 409 repository-busy (stub of AgentManager.repositoryWriting)", async () => {
  const dataDir = await prepareDataDir(join(base, "data-ai-busy"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port, token: TOKEN });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  try {
    const local = new Rig("ai-busy", "");
    local.port = port;
    local.dataDir = dataDir;
    const typed = join(base, "typed", "ai-" + counter++);
    await mkdir(typed, { recursive: true });
    await writeFile(join(typed, LOCK.pnpm), "x\n");
    const repository = createRepository(db, createProject(db, { name: "ai" }).id, { name: "a", location: typed });
    assert.equal(typeof (agent as any).repositoryWriting, "function", "AgentManager.repositoryWriting(id) exists");
    (agent as any).repositoryWriting = (id: string) => id === repository.id;
    const reply = await local.setup(repository.id);
    assert.deepEqual([reply.status, reply.body], [409, { error: "repository-busy" }]);
    assert.equal((db.prepare("SELECT count(*) AS n FROM repository_setups").get() as any).n, 0, "no row written");
  } finally {
    await new Promise((done) => bench.server.close(done));
    db.close();
  }
});

ac("TB-095 AC31: a folder that is gone (or a link instead of a folder) ends failed / folder-missing and no process runs", async () => {
  const typed = await typedFolder(main, { [LOCK.pnpm]: "x\n" });
  await rm(typed.dir, { recursive: true });
  await clearLogs();
  assert.equal((await main.setup(typed.id)).status, 200);
  const row = await main.settled(typed.pid, typed.id);
  assert.deepEqual([row.setup.state, row.setup.reason], ["failed", "folder-missing"], JSON.stringify(row.setup));
  assert.deepEqual(await tools(), []);
  // A link in place of the folder is not a real directory.
  const target = join(base, "typed", "link-target-" + counter++);
  await mkdir(target, { recursive: true });
  await writeFile(join(target, LOCK.pnpm), "x\n");
  await symlink(target, typed.dir);
  assert.equal((await main.setup(typed.id)).status, 200);
  assert.equal((await main.settled(typed.pid, typed.id)).setup.reason, "folder-missing");
  assert.deepEqual(await tools(), []);
});

ac("TB-095 AC32: a running setup counts in the server's local git work (the quit dialog)", async () => {
  const r = await (await rig("count")).start();
  const typed = await typedFolder(r, { [LOCK.pnpm]: "x\n" });
  assert.equal((await r.status()).localGit, 0, "nothing runs yet");
  await behaving("pnpm", { hold: true }, async () => {
    await r.setup(typed.id);
    await heldTool("pnpm");
    assert.equal((await r.status()).localGit, 1);
  });
  await r.idle();
});

ac("TB-095 AC14: cancelling the setup of a run's turn (the setup cancel route) lets the run go on with dependenciesReason cancelled", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.10'\n" });
  await clearLogs();
  const done = await behaving("pnpm", { hold: true }, async () => {
    const id = await startRun(c);
    const held = await heldTool("pnpm");
    const cancel = await main.call("POST", `/repositories/${c.id}/setup/cancel`);
    assert.equal(cancel.status, 200, cancel.text);
    await goneTool(held);
    return runEnded(c, id);
  });
  assert.equal(done.code.dependenciesReason, "cancelled", JSON.stringify(done.code));
  assert.notEqual(done.status, "cancelled", "the run itself is not cancelled");
  assert.equal((await suites()).length, 1, "the suite started");
  assert.equal((await main.row(c.pid, c.id)).setup.state, "cancelled");
});

ac("TB-095 AC24: cancelling the clone while its own setup runs answers 409 not-cloning and leaves the setup running", async () => {
  const from = await remoteRepo();
  const parent = join(base, "parents", String(counter++));
  await mkdir(parent, { recursive: true });
  const pid = await main.project();
  await clearLogs();
  await behaving("pnpm", { hold: true }, async () => {
    const reply = await main.call("POST", `/projects/${pid}/repositories/clone`, { name: "clone-" + counter++, url: from.at(), parent });
    assert.equal(reply.status, 201, reply.text);
    const held = await heldTool("pnpm");
    const row = await main.row(pid, reply.body.id);
    assert.deepEqual([row.clone.state, row.setup.state], ["cloned", "setting-up"], JSON.stringify([row.clone, row.setup]));
    const cancel = await main.call("POST", `/repositories/${reply.body.id}/clone/cancel`);
    assert.deepEqual([cancel.status, cancel.body], [409, { error: "not-cloning" }]);
    assert.ok(alive(held.pid), "the install is still running");
    await release("pnpm");
    assert.equal((await main.settled(pid, reply.body.id)).setup.state, "installed");
  });
});

// ================================================================ B2. the order of an update and its setup, and a cut-off

const LOCK_CHANGE = (n: string) => ({ [LOCK.pnpm]: `lockfileVersion: '9.${n}'\n` });
/** Runs `work` with the git shim holding every `git diff` (the lockfile check of an update) until released. */
async function diffHeld<T>(work: () => Promise<T>): Promise<T> {
  await rm(join(flags, "release-diff"), { force: true });
  await writeFile(join(flags, "diff-hold"), "");
  try {
    return await work();
  } finally {
    await writeFile(join(flags, "release-diff"), "");
    await rm(join(flags, "diff-hold"), { force: true });
  }
}

ac("TB-095 AC9: the update's outcome is written before the setup: during git diff the state is updating and HEAD has moved; at setting-up the update reads up-to-date", async () => {
  const r = await (await rig("order", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo());
  const tip = await c.remote.push(LOCK_CHANGE("1"));
  await r.terminate();
  await clearLogs();
  await diffHeld(async () => {
    await r.start();
    await heldTool("diff");
    assert.equal(git(c.dir, "rev-parse", "HEAD"), tip, "the merge is done");
    const during = await r.row(c.pid, c.id);
    assert.deepEqual([during.clone.state, during.setup.state], ["updating", "installed"], "outcome not written, setup untouched");
    assert.deepEqual(await tools(), []);
    await behaving("pnpm", { hold: true }, async () => {
      await writeFile(join(flags, "release-diff"), "");
      await heldTool("pnpm");
      const row = await r.row(c.pid, c.id);
      assert.deepEqual([row.clone.state, row.clone.commit, row.setup.state], ["up-to-date", tip.slice(0, 12), "setting-up"], JSON.stringify([row.clone, row.setup]));
    });
  });
  assert.equal((await r.settled(c.pid, c.id)).setup.state, "installed");
  assert.deepEqual((await tools()).map((call) => call.argv), [PNPM_FLAGS], "one install");
});

ac("TB-095 AC14: a run cancelled after HEAD moved across a lockfile change, before the setup started, turns an existing row into cancelled (audited) and starts no install", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  assert.equal((await main.row(c.pid, c.id)).setup.state, "installed");
  const tip = await c.remote.push(LOCK_CHANGE("2"));
  await clearLogs();
  await diffHeld(async () => {
    const id = await startRun(c);
    await heldTool("diff");
    assert.equal(git(c.dir, "rev-parse", "HEAD"), tip, "HEAD moved");
    assert.equal((await main.call("POST", `/runs/${id}/cancel`)).status, 204);
    assert.equal((await runEnded(c, id)).status, "cancelled");
  });
  await main.idle();
  const row = await main.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.reason], ["cancelled", null], "the old installed state no longer matches the code: " + JSON.stringify(row.setup));
  assert.deepEqual(await tools(), [], "no install started");
  assert.deepEqual(auditOf(main).filter((entry) => entry.target === c.id).at(-1)?.outcome, "cancelled");
});

ac("TB-095 AC28: a server stopped after HEAD moved across a lockfile change, before the setup started, ends the row failed / interrupted (audited), no install", async () => {
  const r = await (await rig("cutoff-stop", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo());
  const tip = await c.remote.push(LOCK_CHANGE("3"));
  await r.terminate();
  await clearLogs();
  await diffHeld(async () => {
    await r.start();
    await heldTool("diff");
    assert.equal(git(c.dir, "rev-parse", "HEAD"), tip, "HEAD moved");
    assert.equal(await r.terminate(), 0, "a graceful stop");
  });
  await clearLogs();
  await r.start();
  const row = await r.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.reason], ["failed", "interrupted"], JSON.stringify(row.setup));
  await r.idle();
  assert.deepEqual(await tools("pnpm"), [], "nothing is retried");
  assert.ok(auditOf(r).some((entry) => entry.target === c.id && entry.outcome === "interrupted"), "audited");
});

ac("TB-095 AC14: the same cut-off on a repository that was never set up (no row) leaves it none and writes no row", async () => {
  const r = await (await rig("cutoff-none")).start();
  await r.call("PUT", "/settings/repository-setup", { autoSetup: false });
  const c = await clonedRepo(r, await remoteRepo());
  assert.equal((await r.row(c.pid, c.id)).setup.state, "none");
  await c.remote.push(LOCK_CHANGE("4"));
  await r.call("PUT", "/settings/repository-setup", { autoSetup: true });
  await clearLogs();
  await diffHeld(async () => {
    const id = await startRun(c);
    await heldTool("diff");
    await r.call("POST", `/runs/${id}/cancel`);
    assert.equal((await runEnded(c, id)).status, "cancelled");
  });
  await r.idle();
  assert.equal((await r.row(c.pid, c.id)).setup.state, "none");
  assert.equal(r.sqlite((db) => (db.prepare("SELECT count(*) AS n FROM repository_setups WHERE repository_id = ?").get(c.id) as any).n), 0, "no row");
  assert.deepEqual(await tools(), []);
});

ac("TB-095 AC9: an update whose commit read fails after the merge still reports the move: the update fails, the lockfile change is found against HEAD and the setup runs", async () => {
  const r = await (await rig("read-fails", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo());
  const tip = await c.remote.push(LOCK_CHANGE("5"));
  await r.terminate();
  await clearLogs();
  await rm(join(flags, "merged"), { force: true });
  await writeFile(join(flags, "fail-read"), "");
  try {
    await r.start();
    await until("the update to end", async () => ["up-to-date", "update-failed", "update-skipped"].includes((await r.row(c.pid, c.id)).clone.state), 60_000);
    await r.idle();
    const row = await r.row(c.pid, c.id);
    assert.equal(row.setup.state, "installed", JSON.stringify(row.setup));
    assert.equal(row.clone.state, "update-failed", "the commit could not be read: " + JSON.stringify(row.clone));
    assert.equal(git(c.dir, "rev-parse", "HEAD"), tip, "HEAD did move");
    assert.deepEqual((await tools()).map((call) => call.argv), [PNPM_FLAGS], "the setup ran once");
    assert.ok((await gitCalls()).some((call) => subcommand(call.argv) === "diff" && call.argv.includes("HEAD")), "compared against HEAD");
  } finally {
    await rm(join(flags, "fail-read"), { force: true });
    await rm(join(flags, "merged"), { force: true });
  }
});

// ================================================================ G. the switch

ac("TB-095 AC39: with the switch off a clone and a lockfile-changing update run no install; the state is none and automatic is false", async () => {
  const r = await (await rig("switch-off")).start();
  assert.deepEqual((await r.call("PUT", "/settings/repository-setup", { autoSetup: false })).body, { autoSetup: false });
  await clearLogs();
  const c = await clonedRepo(r, await remoteRepo({ [LOCK.pnpm]: "lockfileVersion: '9.0'\n" }, { playwright: true }));
  assert.deepEqual(await tools(), [], "no install after the clone");
  let row = await r.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.automatic], ["none", false], JSON.stringify(row.setup));
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.9'\n" });
  const done = await runEnded(c, await startRun(c));
  assert.equal(done.code.updateReason, null);
  assert.deepEqual(await tools(), [], "no install after the update");
  row = await r.row(c.pid, c.id);
  assert.equal(row.setup.state, "none");
  // AC40: the button still works; a plain Set up skips the browsers, Run install scripts runs them.
  assert.equal((await r.setup(c.id)).status, 200);
  const plain = await r.settled(c.pid, c.id);
  assert.deepEqual([plain.setup.state, plain.setup.warning], ["installed", "browsers-skipped"]);
  assert.deepEqual((await tools()).map((call) => call.tool), ["pnpm"]);
  assert.equal((await r.setup(c.id, { scripts: true })).status, 200);
  assert.equal((await r.settled(c.pid, c.id)).setup.warning, null);
  assert.deepEqual((await tools()).map((call) => call.tool), ["pnpm", "pnpm", "playwright"]);
});

ac("TB-095 AC39: with the switch off an update that fast-forwards across a lockfile change turns an installed row into none, audited, with no install and no dependenciesReason", async () => {
  const r = await (await rig("switch-off3")).start();
  const c = await clonedRepo(r, await remoteRepo());
  assert.equal((await r.row(c.pid, c.id)).setup.state, "installed");
  assert.equal((await r.call("PUT", "/settings/repository-setup", { autoSetup: false })).status, 200);
  await c.remote.push({ [LOCK.pnpm]: "lockfileVersion: '9.12'\n" });
  await clearLogs();
  const done = await runEnded(c, await startRun(c));
  assert.equal(done.code.dependenciesReason, null, JSON.stringify(done.code));
  assert.deepEqual(await tools(), [], "no install");
  const row = await r.row(c.pid, c.id);
  assert.deepEqual([row.setup.state, row.setup.reason, row.setup.warning, row.setup.automatic], ["none", null, null, false], JSON.stringify(row.setup));
  assert.equal(r.sqlite((db) => (db.prepare("SELECT count(*) AS n FROM repository_setups WHERE repository_id = ?").get(c.id) as any).n), 0, "the row is deleted");
  assert.equal(auditOf(r).filter((entry) => entry.target === c.id).at(-1)?.outcome, "none", "audited");
  // An update that changes no lockfile leaves a recorded setup alone.
  await r.call("PUT", "/settings/repository-setup", { autoSetup: true });
  await r.setup(c.id);
  await r.settled(c.pid, c.id);
  await r.call("PUT", "/settings/repository-setup", { autoSetup: false });
  await c.remote.push({ "notes.txt": "n\n" });
  await runEnded(c, await startRun(c));
  assert.equal((await r.row(c.pid, c.id)).setup.state, "installed");
});

ac("TB-095 AC40: with the switch off Set up runs the setup on a typed folder too", async () => {
  const r = await (await rig("switch-off2")).start();
  await r.call("PUT", "/settings/repository-setup", { autoSetup: false });
  const typed = await typedFolder(r, { [LOCK.npm]: "{}\n" });
  await clearLogs();
  assert.equal((await r.setup(typed.id)).status, 200);
  assert.equal((await r.settled(typed.pid, typed.id)).setup.state, "installed");
  assert.deepEqual((await tools()).map((call) => [call.tool, ...call.argv]), [["npm", ...npmCi(r)]]);
});

ac("TB-095 AC41: the switch is on in a fresh data directory, off after it is turned off and the server restarts; bad bodies are 400", async () => {
  const r = await (await rig("switch-keep", { restartable: true })).start();
  assert.deepEqual((await r.call("GET", "/settings/repository-setup")).body, { autoSetup: true });
  assert.deepEqual((await r.call("PUT", "/settings/repository-setup", { autoSetup: false })).body, { autoSetup: false });
  for (const body of [{ autoSetup: "no" }, { autoSetup: null }, {}]) {
    const bad = await r.call("PUT", "/settings/repository-setup", body);
    assert.deepEqual([bad.status, bad.body.field], [400, "autoSetup"], JSON.stringify(body));
  }
  assert.deepEqual((await r.call("GET", "/settings/repository-setup")).body, { autoSetup: false }, "a bad body changed nothing");
  const extra = await r.call("PUT", "/settings/repository-setup", { autoSetup: false, other: "ignored" });
  assert.deepEqual([extra.status, extra.body], [200, { autoSetup: false }], "an extra key is ignored");
  await r.terminate();
  await r.start();
  assert.deepEqual((await r.call("GET", "/settings/repository-setup")).body, { autoSetup: false }, "after a restart");
  const fresh = await (await rig("switch-fresh")).start();
  assert.deepEqual((await fresh.call("GET", "/settings/repository-setup")).body, { autoSetup: true }, "a fresh data directory");
  assert.deepEqual((await r.call("PUT", "/settings/repository-setup", { autoSetup: true })).body, { autoSetup: true });
});

// ================================================================ H. existing data and hosted mode

ac("TB-095 AC42: a database from before this ticket (a clone row, no setup table) migrates, starts no process and offers Set up with state none", async () => {
  const dataDir = await prepareDataDir(join(base, "data-old"));
  const folder = join(base, "typed", "old-" + counter++);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, LOCK.pnpm), "x\n");
  const db = openDb(dataDir);
  const project = createProject(db, { name: "old" });
  const repository = createRepository(db, project.id, { name: "old", location: folder });
  db.prepare("INSERT INTO repository_clones (repository_id, url, branch, state, commit_id, updated_at, created_at) VALUES (?, ?, NULL, 'cloned', ?, ?, ?)").run(repository.id, "git@ok.test:group/old.git", "1".repeat(40), new Date().toISOString(), new Date().toISOString());
  assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'repository_setups'").get() as any).n, 1, "control: the new table exists in a current database");
  db.exec("DROP TABLE repository_setups");
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
  db.close();
  const r = new Rig("old", [await makeBin(join(base, "bin-old")), "/usr/bin", "/bin"].join(delimiter));
  r.dataDir = dataDir;
  await clearLogs();
  await r.start();
  const row = await r.row(project.id, repository.id);
  assert.deepEqual([row.setup.state, row.setup.reason, row.setup.progress], ["none", null, null], JSON.stringify(row.setup));
  await r.idle();
  assert.deepEqual(await tools(), [], "no install process started");
  assert.equal(r.sqlite((db2) => (db2.prepare("SELECT count(*) AS n FROM repository_setups").get() as any).n), 0, "no row was written");
  assert.equal((await r.setup(repository.id)).status, 200, "Set up is offered");
});

ac("TB-095 AC43: a hosted instance answers 404 on the setup, cancel and settings routes for every account; nothing is written; no setup key in a repository", async () => {
  const dataDir = await prepareDataDir(join(base, "data-hosted"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  try {
    const password = "temporary password 1";
    bootstrapAdmin(db, "admin", password);
    db.exec("UPDATE users SET must_change_password = 0");
    const login = async (username: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, { method: "POST", headers: { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
      assert.equal(response.status, 200, username);
      return (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    };
    const hosted = new Rig("hosted", "");
    hosted.port = port;
    hosted.dataDir = dataDir;
    const admin = await login("admin");
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [{ username: "tester", password }, { username: "client", password, kind: "external", expiresAt: week }]) assert.equal((await hosted.call("POST", "/users", body, admin)).status, 201);
    db.exec("UPDATE users SET must_change_password = 0");
    const cookies = { admin, tester: await login("tester"), client: await login("client") };
    const pid = (await hosted.call("POST", "/projects", { name: "Hosted shop" }, admin)).body.id as string;
    const repository = createRepository(db, pid, { name: "hosted-repo", location: "/data/repos/shop" }, { hosted: true });
    const calls: Array<[string, string, unknown]> = [
      ["POST", `/repositories/${repository.id}/setup`, {}],
      ["POST", `/repositories/${repository.id}/setup`, { scripts: true }],
      ["POST", `/repositories/${repository.id}/setup/cancel`, {}],
      ["POST", "/repositories/00000000-0000-4000-8000-000000000000/setup", {}],
      ["GET", "/settings/repository-setup", undefined],
      ["PUT", "/settings/repository-setup", { autoSetup: false }],
    ];
    for (const [who, cookie] of Object.entries(cookies))
      for (const [method, path, body] of calls) {
        const reply = await hosted.call(method, path, body, cookie);
        assert.deepEqual([reply.status, reply.body], [404, { error: "not-found" }], `${who}: ${method} ${path}`);
      }
    assert.equal((db.prepare("SELECT count(*) AS n FROM repository_setups").get() as any).n, 0, "nothing written");
    assert.equal((db.prepare("SELECT count(*) AS n FROM meta WHERE key = 'repositories.autoSetup'").get() as any).n, 0, "the switch is not stored");
    assert.equal((await hosted.call("POST", `/repositories/${repository.id}/setup`, {}, "")).status, 401, "signed out is still 401");
    // AC44: the hosted repository keeps its shape: no setup key.
    const listed = (await hosted.call("GET", `/projects/${pid}/repositories`, undefined, admin)).body as any[];
    assert.equal(listed.length, 1);
    assert.ok(!("setup" in listed[0]), "no setup key on a hosted repository: " + JSON.stringify(Object.keys(listed[0])));
    assert.ok(!JSON.stringify(listed).includes("repositorySetup"));
  } finally {
    await new Promise((done) => bench.server.close(done));
    db.close();
  }
});

ac("TB-095 AC44: a local run reads repositorySetup on its answer and a run without a repository reads null", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  const done = await runEnded(c, await startRun(c));
  assert.equal(done.repositorySetup.state, "installed", JSON.stringify(done.repositorySetup));
  const folder = await typedFolder(main, {});
  const orphan = await main.call("POST", `/projects/${folder.pid}/suites`, { name: "NoRepo" + counter++, kind: "vitest" });
  if (orphan.status === 201) {
    const started = await main.call("POST", `/suites/${orphan.body.id}/runs`, {});
    if (started.status === 201) assert.equal((await main.call("GET", "/runs/" + started.body.id)).body.repositorySetup, null);
  }
});
