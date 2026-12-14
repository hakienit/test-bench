import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, type StdioOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { devNull, tmpdir } from "node:os";
import { basename, delimiter, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapAdmin, createProject, createRepository, createSuite, openDb, prepareDataDir, setMeta, type Db } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// TB-042: local mode clones a GitLab repository over SSH. One test per acceptance criterion, named AC<n>.
// The real server process (main.ts) runs with a fake `ssh` and a logging `git` shim first on its PATH; the shim runs the
// real git. The fake ssh serves bare repositories from a folder and answers per host name like OpenSSH or GitLab would
// (nokey.test, unknown.test, ...). Nothing here touches the network, the real SSH agent or the real ~/.ssh.
// Not covered here: AC2/3/4 texts, AC37, AC44-48 (the screen: apps/web, apps/desktop/e2e); AC43 and AC42 "runs behave as
// before" are the existing run tests; AC24 "names git's current phase" is read from git's real progress output.
//
// Windows (TB-044): the same tests run there. A command is a `<name>.cmd` that findCommand reads like an npm shim
// (`"%dp0%\<name>.cjs"`) and the node script itself. git for Windows puts its own /usr/bin and then `%HOME%/bin` ahead of
// PATH for the `ssh` it starts, so the fake ssh git runs is `<home>/bin/ssh`, a sh script that starts the node script.
// There is no SIGTERM: a stop is the `shutdown` message over IPC; a hard kill is `taskkill /T /F`.

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const TOKEN = "clone-token-0123456789abcdef";
const COOKIE = "test_bench_session=" + TOKEN;
const POSIX = process.platform !== "win32";
// A folder link: a junction on Windows (a symlink needs Developer Mode there), a directory symlink elsewhere.
const dirLink = POSIX ? "dir" : "junction";
// A path for a git config value or an sh script, where a backslash is an escape.
const fwd = (path: string) => path.replace(/\\/g, "/");
// The system variables a Windows process needs (the server's safe set carries them); they are not what the environment checks look at.
const SYSTEM_KEYS = ["SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"];
const systemEnv = (): Record<string, string> =>
  POSIX ? {} : Object.fromEntries(["SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : [])));
/** Ends a process and what it started: a process group outside Windows, `taskkill /T` on it. */
function killTree(pid: number) {
  try {
    if (POSIX) process.kill(-pid, "SIGKILL");
    else execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    // already gone
  }
}
// Canaries: none of them may reach a git or ssh child, a response, an audit entry, the log or the database.
const CANARY_TOKEN = ["glpat", "canary-clone-5e1f77aa90"].join("-");
const CANARY_PASSPHRASE = "passphrase-canary-clone-33b7c2";
const CANARY_SOCK = "/canary/ambient-agent.sock";
const CANARY_KEY = "id_ed25519_canary_tb042";
const CANARY_FINGERPRINT = "SHA256:CANARYFINGERPRINT0042";
const CANARIES = [CANARY_TOKEN, CANARY_PASSPHRASE, CANARY_SOCK, CANARY_KEY, CANARY_FINGERPRINT, "BEGIN OPENSSH PRIVATE KEY"];
const HOOKS = ["--version", "config", "ls-remote", "clone", "rev-parse"];
const CLONE_ENV_KEYS = ["GIT_ALLOW_PROTOCOL", "GIT_CEILING_DIRECTORIES", "GIT_SSH_COMMAND", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "PATH", "TMPDIR"];

let base = "";
let logs = "";
let remote = "";
let home = "";
let hooksMarker = "";
let lfsMarker = "";
let installMarker = "";
let realGit = "";
let counter = 0;
// False on a file system that keeps no birthtime: start-up recovery then removes no folder, as nothing proves it is the job's.
let birthtimes = true;
const children = new Set<ChildProcess>();

interface Reply {
  status: number;
  text: string;
  body: any;
}
interface Logged {
  kind: "git" | "ssh" | "tripwire";
  file: string;
  argv: string[];
  env: Record<string, string>;
  host?: string;
}

// ---------------------------------------------------------------- waiting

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
const names = (path: string) => readdir(path).then((list) => list.sort());

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

// ---------------------------------------------------------------- fake ssh, git shim, fixtures

const SHEBANG = `#!${process.execPath}\n`;

/**
 * Records its argv and environment, then runs the real git. `broken`: `--version` fails, as a damaged install would.
 * While `flag-merge-hold` exists a fast-forward merge waits here for `release-merge`, so a test can see one run (B1).
 */
const gitShim = (broken: boolean) =>
  `const fs = require("node:fs"), cp = require("node:child_process");
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(logs)} + "/git-" + process.hrtime.bigint().toString().padStart(24, "0") + "-" + process.pid + ".json", JSON.stringify({ kind: "git", argv, env: process.env }));
if ((${broken} || fs.existsSync(${JSON.stringify(join(base, "flag-git-broken"))})) && argv[0] === "--version") process.exit(3);
if (argv.includes("merge") && argv.includes("--ff-only") && fs.existsSync(${JSON.stringify(join(base, "flag-merge-hold"))})) {
  fs.writeFileSync(${JSON.stringify(logs)} + "/held-merge", String(process.pid));
  while (!fs.existsSync(${JSON.stringify(logs)} + "/release-merge")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
}
const result = cp.spawnSync(${JSON.stringify(realGit)}, argv, { stdio: "inherit" });
process.exit(result.status ?? 1);
`;

/** A command Test Bench must never run (AC34): it leaves a file and fails. */
const tripwire = (name: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(logs)} + "/tripwire-${name}-" + process.pid + ".json", JSON.stringify({ kind: "tripwire", argv: process.argv.slice(2), env: process.env }));
process.exit(1);
`;

/**
 * The fake ssh. Hosts: nokey, unknown, changed (these hang when BatchMode is missing, as a prompt would), offline, noaccess,
 * flaky (the clone's connection drops), slow (throttled pack), hold/hold2 (the clone's connection waits for
 * `release-<host>`), list (the ls-remote connection waits). Every other host serves the fixture repositories.
 */
const fakeSsh = () =>
  `const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
const LOGS = ${JSON.stringify(logs)}, ROOT = ${JSON.stringify(remote)}, REAL = ${JSON.stringify(realGit)};
const argv = process.argv.slice(2);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const stamp = process.hrtime.bigint().toString().padStart(24, "0") + "-" + process.pid;
const record = (host) => fs.writeFileSync(path.join(LOGS, "ssh-" + stamp + "-" + host + ".json"), JSON.stringify({ kind: "ssh", host, argv, env: process.env }));
(async () => {
  if (argv.includes("-V")) {
    record("version");
    if (fs.existsSync(path.join(ROOT, "..", "flag-ssh-broken"))) process.exit(3);
    process.stderr.write("OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13 30 Jan 2024\\n");
    process.exit(0);
  }
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-")) i += ["-o", "-p", "-i", "-F", "-l", "-J", "-b", "-c", "-E", "-e", "-I", "-L", "-R", "-S", "-W", "-w"].includes(argv[i]) ? 2 : 1;
  const host = (argv[i] || "").replace(/^.*@/, "");
  // switch.test answers like the host named in base/flag-ssh-mode (nokey, unknown, changed, offline, noaccess; none: ok), so a clone made while it was reachable can fail its update later.
  const modeFile = path.join(ROOT, "..", "flag-ssh-mode");
  const eff = host === "switch.test" && fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8").trim() + ".test" : host;
  const command = argv.slice(i + 1).join(" ");
  record(host);
  const count = fs.readdirSync(LOGS).filter((f) => f.startsWith("ssh-") && f.endsWith("-" + host + ".json")).length;
  const batch = argv.join(" ").includes("BatchMode=yes");
  const fail = (text, code) => { process.stderr.write(text); process.exit(code); };
  const needsBatch = () => { if (!batch) return new Promise(() => setInterval(() => {}, 1000)); };
  if (eff === "nokey.test") { await needsBatch(); fail("debug1: Offering public key: /home/u/.ssh/${CANARY_KEY} ED25519 ${CANARY_FINGERPRINT} agent\\r\\ngit@nokey.test: Permission denied (publickey).\\r\\n", 255); }
  if (eff === "unknown.test") { await needsBatch(); fail("No ED25519 host key is known for unknown.test and you have requested strict checking.\\r\\nHost key verification failed.\\r\\n", 255); }
  if (eff === "changed.test") { await needsBatch(); fail("@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\\r\\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\\r\\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\\r\\nHost key verification failed.\\r\\n", 255); }
  if (eff === "offline.test") fail("ssh: Could not resolve hostname offline.test: Name or service not known\\r\\n", 255);
  if (eff === "noaccess.test") fail("ERROR: The project you were looking for could not be found or you don't have permission to view it.\\n\\n", 1);
  if (host === "flaky.test" && count === 2) fail("fatal: the remote end hung up unexpectedly\\n", 128);
  // hang.test: while base/flag-hang exists, each connection waits for release-hang.test (an update's fetch, not the clone's).
  if (host === "hang.test" && fs.existsSync(path.join(ROOT, "..", "flag-hang"))) {
    fs.writeFileSync(path.join(LOGS, "held-" + host), String(process.pid));
    while (!fs.existsSync(path.join(LOGS, "release-" + host))) await sleep(40);
  }
  const gate = /^hold\\d*\\.test$/.test(host) ? 2 : host === "list.test" ? 1 : 0;
  if (gate && count === gate) {
    fs.writeFileSync(path.join(LOGS, "held-" + host), String(process.pid));
    while (!fs.existsSync(path.join(LOGS, "release-" + host))) await sleep(40);
  }
  // lag.test: each connection waits 1.5 s before it serves and leaves an end record, so a test can see two overlap.
  if (host === "lag.test") await sleep(1500);
  const wanted = /git-upload-pack '([^']+)'/.exec(command);
  const dir = wanted && path.join(ROOT, wanted[1].replace(/^\\//, ""));
  if (!dir || !fs.existsSync(dir)) fail("fatal: '" + (wanted ? wanted[1] : command) + "' does not appear to be a git repository\\n", 128);
  const child = cp.spawn(REAL, ["upload-pack", dir], { stdio: ["inherit", "pipe", "inherit"] });
  for await (const chunk of child.stdout) {
    if (host !== "slow.test") { process.stdout.write(chunk); continue; }
    for (let at = 0; at < chunk.length; at += 16384) { process.stdout.write(chunk.subarray(at, at + 16384)); await sleep(100); }
  }
  await new Promise((done) => child.once("close", (code) => {
    if (host === "lag.test") fs.writeFileSync(path.join(LOGS, "end-" + process.hrtime.bigint().toString().padStart(24, "0") + "-" + process.pid + ".json"), JSON.stringify({ kind: "end", host, argv, env: {} }));
    process.exit(code ?? 1);
  }));
})();
`;

async function makeBin(dir: string, options: { git?: boolean | "broken"; ssh?: boolean } = {}): Promise<string> {
  await mkdir(dir, { recursive: true });
  const put = async (name: string, source: string) => {
    if (POSIX) return writeFile(join(dir, name), SHEBANG + source, { mode: 0o755 });
    await writeFile(join(dir, name + ".cjs"), source);
    await writeFile(join(dir, name + ".cmd"), `@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\${name}.cjs" %*\r\n`);
  };
  if (options.git !== false) await put("git", gitShim(options.git === "broken"));
  if (options.ssh !== false) await put("ssh", fakeSsh());
  for (const name of ["ssh-add", "ssh-keygen", "glab", "git-credential-test", "npm", "pnpm", "yarn", "npx", "corepack"]) await put(name, tripwire(name));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(realGit, args, {
    cwd,
    encoding: "utf8",
    // A clean build environment: the server's HOME config (hooks, filters) must not touch fixture building.
    env: { PATH: process.env.PATH ?? "", HOME: join(base, "build-home"), ...systemEnv(), GIT_CONFIG_GLOBAL: join(base, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" },
  }).trim();
}

/** A work tree with one commit per `files` entry set; returns it. `main` is the first branch. */
async function workTree(name: string, branch: string, files: Record<string, string | Buffer>): Promise<string> {
  const dir = join(base, "work", name);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), content);
  }
  return dir;
}

const bare = (name: string) => join(remote, "group", name + ".git");
const head = (name: string, ref = "HEAD") => git(bare(name), "rev-parse", ref);

async function buildFixtures(): Promise<void> {
  await mkdir(join(remote, "group"), { recursive: true });
  // The submodule's own repository: any path will do, a clone with --no-recurse-submodules never reads it.
  const sub = await workTree("sub", "main", { "inner.txt": "inner\n" });
  git(sub, "add", "-A");
  git(sub, "commit", "-q", "-m", "inner");
  const app = await workTree("app", "main", {
    "README.md": "# app\n",
    // Lifecycle scripts that would leave a marker if anything installed dependencies (AC38).
    "package.json": JSON.stringify({ name: "app", version: "1.0.0", scripts: { postinstall: `node -e "require('fs').writeFileSync('${fwd(installMarker)}','x')"`, prepare: `node -e "require('fs').writeFileSync('${fwd(installMarker)}','x')"` } }, null, 2),
    ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n",
    "assets/big.bin": "version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n",
  });
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "app");
  git(app, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/sub");
  git(app, "commit", "-q", "-m", "submodule");
  git(app, "checkout", "-q", "-b", "dev");
  await writeFile(join(app, "dev.txt"), "dev only\n");
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "dev");
  git(app, "checkout", "-q", "main");
  git(base, "clone", "-q", "--bare", app, bare("app"));

  const trunk = await workTree("trunk", "trunk", { "trunk.txt": "trunk\n" });
  git(trunk, "add", "-A");
  git(trunk, "commit", "-q", "-m", "trunk");
  git(base, "clone", "-q", "--bare", trunk, bare("trunk"));

  // Enough incompressible objects for the throttled `slow.test` pack to show several progress steps (AC24).
  const files: Record<string, Buffer> = {};
  for (let n = 0; n < 24; n++) files[`blobs/${n}.dat`] = randomBytes(16_384);
  const big = await workTree("big", "main", files);
  git(big, "add", "-A");
  git(big, "commit", "-q", "-m", "big");
  git(base, "clone", "-q", "--bare", big, bare("big"));
}

// ---------------------------------------------------------------- logs

async function readLogs(): Promise<Logged[]> {
  const out: Logged[] = [];
  for (const file of (await readdir(logs)).sort()) {
    if (!file.endsWith(".json")) continue;
    const entry = JSON.parse(await readFile(join(logs, file), "utf8"));
    out.push({ ...entry, file });
  }
  return out;
}
const gits = async () => (await readLogs()).filter((entry) => entry.kind === "git");
/**
 * TB-052: a run on a local folder reads its test commit with two read-only git calls, the last two of the log (rev-parse HEAD,
 * status --porcelain), with no ssh command and no agent socket. Checks them and returns the calls before them.
 */
function withoutRunCommit(calls: Logged[]): Logged[] {
  const [head, status] = calls.slice(-2);
  assert.ok(head && status, "the run read its test commit");
  assert.deepEqual([subcommand(head.argv), head.argv.at(-1)], ["rev-parse", "HEAD"]);
  assert.deepEqual([subcommand(status.argv), status.argv.includes("--porcelain=v1")], ["status", true]);
  for (const call of [head, status]) {
    assert.ok(!("SSH_AUTH_SOCK" in call.env) && !("GIT_SSH_COMMAND" in call.env), "the run's own git calls have no ssh and no socket");
    assert.equal(call.env.GIT_ALLOW_PROTOCOL, "ssh");
  }
  return calls.slice(0, -2);
}
const ssh = async () => (await readLogs()).filter((entry) => entry.kind === "ssh" && entry.host !== "version");
/** git's own subcommand: the first argument that is not a `-c name=value` pair. */
function subcommand(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-c") i++;
    else return argv[i]!;
  }
  return "";
}
// macOS adds this one to any process that links CoreFoundation; it is not Test Bench's. On Windows the server's safe set
// carries the system variables a process there needs; the checks are about everything else.
const envKeys = (env: Record<string, string>) =>
  Object.keys(env)
    .filter((key) => key !== "__CF_USER_TEXT_ENCODING" && (POSIX || !SYSTEM_KEYS.some((system) => system.toLowerCase() === key.toLowerCase())))
    .sort();
const clearLogs = async () => {
  for (const file of await readdir(logs)) await rm(join(logs, file), { force: true });
};

// ---------------------------------------------------------------- one server process

class Rig {
  port = 0;
  dataDir = "";
  child: ChildProcess | null = null;
  output = "";
  readonly seen: string[] = [];
  readonly messages: Array<Record<string, unknown>> = [];
  readonly label: string;
  private readonly path: string;
  private readonly args: string[];
  private readonly ipc: boolean;
  /** A restart needs the same vault key: a memory key is new each start, so these rigs use a passphrase. */
  restartable = false;

  constructor(label: string, path: string, args: string[] = [], ipc = false) {
    this.label = label;
    this.path = path;
    this.args = args;
    this.ipc = ipc;
  }

  /** The IPC channel carries the stop on Windows, where there is no SIGTERM; see `restartable`. */
  get stopsOverIpc() {
    return !POSIX && this.ipc;
  }

  /** `seed` prepares the data directory before the server opens it. */
  async start(seed?: (db: Db) => void): Promise<this> {
    if (!this.dataDir) {
      this.dataDir = await prepareDataDir(join(base, "data-" + this.label));
      const db = openDb(this.dataDir);
      try {
        // TB-095: this file proves the git side (clone, update, run). With automatic setup on (the default) a clone or an update that changes a
        // lockfile also runs the repository's package manager, which these rigs fail on purpose (a tripwire); that behaviour is in tb095-setup.test.ts.
        setMeta(db, "repositories.autoSetup", "false");
        seed?.(db);
      } finally {
        db.close();
      }
    }
    this.port = await freePort();
    const stdio: StdioOptions = [this.restartable ? "pipe" : "ignore", "pipe", "pipe", ...(this.ipc ? ["ipc" as const] : [])];
    const key = this.restartable ? "--passphrase-stdin" : "--insecure-memory-key";
    const child = spawn(process.execPath, [MAIN, "--port", String(this.port), "--data-dir", this.dataDir, key, "--insecure-token", TOKEN, ...this.args], {
      stdio,
      env: { PATH: this.path, HOME: home, TMPDIR: tmpdir(), ...systemEnv(), GITLAB_TOKEN: CANARY_TOKEN, GITHUB_TOKEN: CANARY_TOKEN, SSH_PASSPHRASE: CANARY_PASSPHRASE, SSH_AUTH_SOCK: CANARY_SOCK, GIT_ASKPASS: "/canary/askpass", SSH_ASKPASS: "/canary/askpass" },
    });
    this.child = child;
    children.add(child);
    if (this.restartable) child.stdin!.end("test passphrase 0123456789\n");
    child.stdout!.on("data", (chunk) => (this.output += chunk));
    child.stderr!.on("data", (chunk) => (this.output += chunk));
    if (this.ipc) child.on("message", (message) => this.messages.push(message as Record<string, unknown>));
    child.once("exit", () => children.delete(child));
    await until("the server " + this.label + " to answer /healthz (output: " + this.output + ")", () => {
      if (child.exitCode !== null) assert.fail(`the server ${this.label} exited with ${child.exitCode}: ${this.output}`);
      return fetch(`http://127.0.0.1:${this.port}/healthz`).then((r) => r.status === 200, () => false);
    }, 20_000);
    return this;
  }

  /** SIGKILL, as a crash: nothing gets to tidy up. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    const ended = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await ended;
  }

  /** SIGTERM (a `shutdown` message over IPC on Windows): the server's own shutdown; resolves with its exit code. */
  async terminate(): Promise<number | null> {
    const child = this.child!;
    this.child = null;
    const ended = new Promise<number | null>((done) => child.once("exit", done));
    if (this.stopsOverIpc) child.send({ type: "shutdown" });
    else child.kill("SIGTERM");
    return ended;
  }

  /** Asks over IPC (a rig started with `ipc`) for the shell's status message and returns the answer. */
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
            let body: unknown = null;
            try {
              body = text ? JSON.parse(text) : null;
            } catch {
              body = text;
            }
            resolve({ status: res.statusCode ?? 0, text, body });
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

  repositories(projectId: string): Promise<any[]> {
    return this.call("GET", `/projects/${projectId}/repositories`).then((reply) => {
      assert.equal(reply.status, 200, reply.text);
      return reply.body;
    });
  }

  /** Waits until the repository's clone is in one of `states`; returns the repository. */
  async settle(projectId: string, repositoryId: string, states = ["cloned", "failed", "cancelled"], ms = 45_000): Promise<any> {
    return until(`the clone of ${repositoryId} on ${this.label} to be ${states.join("/")}`, async () => {
      const row = (await this.repositories(projectId)).find((r) => r.id === repositoryId);
      return row && states.includes(row.clone?.state) ? row : false;
    }, ms);
  }

  /** Starts a clone and returns the reply. */
  clone(projectId: string, body: Record<string, unknown>): Promise<Reply> {
    return this.call("POST", `/projects/${projectId}/repositories/clone`, body);
  }
}

async function rig(label: string, options: { bin?: { git?: boolean | "broken"; ssh?: boolean }; full?: boolean; args?: string[]; ipc?: boolean; restartable?: boolean } = {}): Promise<Rig> {
  const bin = await makeBin(join(base, "bin-" + label), options.bin);
  const system = POSIX ? ["/usr/bin", "/bin"] : [join(process.env.SystemRoot ?? "C:\\Windows", "System32"), process.env.SystemRoot ?? "C:\\Windows"];
  const path = options.full === false ? bin : [bin, ...system].join(delimiter);
  // A stop that must end with exit code 0 is SIGTERM outside Windows and an IPC message there.
  const made = new Rig(label, path, options.args, options.ipc || (!POSIX && options.restartable === true));
  made.restartable = options.restartable === true;
  return made;
}

let main!: Rig;

/** A fresh project and an empty parent folder. */
async function setup(r: Rig = main): Promise<{ pid: string; parent: string }> {
  const parent = join(base, "parents", String(counter++));
  await mkdir(parent, { recursive: true });
  return { pid: await r.project(), parent };
}

let names_ = 0;
/** A clone request: a unique name, the typed address, and the parent. */
const request = (parent: string, over: Record<string, unknown> = {}) => ({ name: "repo-" + names_++, url: "git@ok.test:group/app.git", parent, ...over });

async function knownHosts() {
  return readFile(join(home, ".ssh", "known_hosts"));
}

// ---------------------------------------------------------------- setup and teardown

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-clone-")));
  logs = join(base, "logs");
  remote = join(base, "remote");
  home = join(base, "home");
  hooksMarker = join(base, "hook-ran");
  lfsMarker = join(base, "lfs-smudge-ran");
  installMarker = join(base, "install-ran");
  birthtimes = (await lstat(base, { bigint: true })).birthtimeNs !== 0n;
  const found = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => join(dir, POSIX ? "git" : "git.exe"))
    .find((candidate) => execFileSyncOk(candidate));
  assert.ok(found, "a real git is needed on PATH");
  realGit = found;
  await mkdir(logs, { recursive: true });
  await mkdir(join(base, "build-home"), { recursive: true });
  // An empty file, not the null device: git for Windows cannot open it as a config file.
  await writeFile(join(base, "empty.gitconfig"), "");
  await mkdir(join(home, ".ssh"), { recursive: true });
  await mkdir(join(base, "hooks"), { recursive: true });
  await writeFile(join(home, ".ssh", "known_hosts"), "known.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKnownHostKeyForTheTestsOnly\n");
  // The user's own configuration: a global hook, an LFS filter that would write a marker, and a core.sshCommand of their own.
  // Paths in git config and in sh scripts use forward slashes (Windows). No line-break conversion: files are compared as written.
  await writeFile(join(base, "hooks", "post-checkout"), `#!/bin/sh\necho ran > "${fwd(hooksMarker)}"\n`, { mode: 0o755 });
  await writeFile(
    join(home, ".gitconfig"),
    `[core]\n\thooksPath = ${fwd(join(base, "hooks"))}\n\tsshCommand = ssh -o Compression=no\n\tautocrlf = false\n[filter "lfs"]\n\tsmudge = "sh -c 'echo ran >> ${fwd(lfsMarker)}; cat' --"\n\trequired = true\n`,
  );
  if (!POSIX) {
    // The ssh git runs itself: git for Windows looks in %HOME%/bin before PATH (and before its own /usr/bin).
    await mkdir(join(home, "bin"), { recursive: true });
    await writeFile(join(home, "bin", "ssh.cjs"), fakeSsh());
    await writeFile(join(home, "bin", "ssh"), `#!/bin/sh\nexec "${fwd(process.execPath)}" "${fwd(join(home, "bin", "ssh.cjs"))}" "$@"\n`);
  }
  await buildFixtures();
  main = await (await rig("main")).start();
});

function execFileSyncOk(path: string): boolean {
  try {
    execFileSync(path, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

after(async () => {
  // A held ssh (a crash test's orphan) would wait for ever.
  for (const file of await readdir(logs).catch(() => [] as string[]))
    if (file.startsWith("held-"))
      try {
        const held = Number(await readFile(join(logs, file), "utf8"));
        if (POSIX) process.kill(held, "SIGKILL");
        else killTree(held);
      } catch {
        // already gone
      }
  for (const child of children) if (POSIX) child.kill("SIGKILL"); else killTree(child.pid!);
  await new Promise((done) => setTimeout(done, 200));
  // Windows keeps a folder busy for a moment after the last process in it ended.
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

/** A clone can take a while on a loaded machine. */
const ac = (name: string, run: () => Promise<void>, timeout = 120_000) => test(name, { timeout }, run);

// ================================================================ setup check and warnings

ac("AC1: the setup check reports git, ssh and the address's host", async () => {
  await clearLogs();
  const reply = await main.call("GET", "/git-setup?url=" + encodeURIComponent("git@GitLab.Example.COM:group/app.git"));
  assert.equal(reply.status, 200, reply.text);
  const expected = execFileSync(realGit, ["--version"], { encoding: "utf8" }).trim().replace(/^git version /, "");
  assert.deepEqual(reply.body, { git: { found: true, version: expected }, ssh: { found: true, version: "OpenSSH_9.6p1" }, host: "gitlab.example.com", folderPicker: false });
  const other = await main.call("GET", "/git-setup");
  assert.equal(other.status, 200);
  assert.equal(other.body.host, null, "no address, no host");
  for (const url of ["https://gitlab.example.com/g/p.git", "not an address", "-oProxyCommand=x"]) {
    const bad = await main.call("GET", "/git-setup?url=" + encodeURIComponent(url));
    assert.equal(bad.status, 200, "an invalid address is never a 400 here: " + url);
    assert.equal(bad.body.host, null, url);
  }
  // The check runs only the two version calls, with the safe environment.
  const calls = await gits();
  assert.ok(calls.length >= 1 && calls.every((call) => call.argv.join(" ") === "--version"), JSON.stringify(calls.map((c) => c.argv)));
  for (const call of calls) assert.deepEqual(envKeys(call.env), ["HOME", "PATH", "TMPDIR"], "probe environment");
});

ac("AC2: without git a clone answers 409 git-not-found, writes nothing and creates no row", async () => {
  const nogit = await (await rig("nogit", { bin: { git: false }, full: false })).start();
  const { pid, parent } = await setup(nogit);
  const setupReply = await nogit.call("GET", "/git-setup?url=" + encodeURIComponent("git@ok.test:group/app.git"));
  assert.deepEqual([setupReply.status, setupReply.body.git, setupReply.body.ssh.found, setupReply.body.host], [200, { found: false, version: null }, true, "ok.test"]);
  const reply = await nogit.clone(pid, request(parent));
  assert.deepEqual([reply.status, reply.body], [409, { error: "git-not-found" }]);
  assert.deepEqual(await nogit.repositories(pid), [], "no row");
  assert.deepEqual(await names(parent), [], "nothing on disk");
  // The probe precedes the folder checks.
  const missing = await nogit.clone(pid, request(join(parent, "not-there")));
  assert.deepEqual([missing.status, missing.body], [409, { error: "git-not-found" }]);
});

ac("AC2: a git whose version call fails counts as not found", async () => {
  const broken = await (await rig("brokengit", { bin: { git: "broken" }, full: false })).start();
  const { pid, parent } = await setup(broken);
  assert.deepEqual((await broken.call("GET", "/git-setup")).body.git, { found: false, version: null });
  const reply = await broken.clone(pid, request(parent));
  assert.deepEqual([reply.status, reply.body.error], [409, "git-not-found"]);
  assert.deepEqual(await broken.repositories(pid), []);
});

ac("AC3: without ssh a clone answers 409 ssh-not-found, writes nothing and creates no row", async () => {
  const nossh = await (await rig("nossh", { bin: { ssh: false }, full: false })).start();
  const { pid, parent } = await setup(nossh);
  const setupReply = await nossh.call("GET", "/git-setup");
  assert.deepEqual([setupReply.body.git.found, setupReply.body.ssh], [true, { found: false, version: null }]);
  const reply = await nossh.clone(pid, request(parent));
  assert.deepEqual([reply.status, reply.body], [409, { error: "ssh-not-found" }]);
  assert.deepEqual(await nossh.repositories(pid), []);
  assert.deepEqual(await names(parent), []);
});

// ================================================================ SSH warnings (AC5-AC9)

async function sshFailure(host: string, reason: string, clear = true) {
  const { pid, parent } = await setup();
  if (clear) await clearLogs();
  const hostsBefore = await knownHosts();
  const reply = await main.clone(pid, request(parent, { url: `git@${host}:group/app.git` }));
  assert.equal(reply.status, 201, reply.text);
  const row = await main.settle(pid, reply.body.id);
  assert.deepEqual([row.clone.state, row.clone.reason], ["failed", reason]);
  assert.equal(row.clone.host, host, "the view names the host for the warning text");
  assert.deepEqual(await names(parent), [], "AC8: the remote is read first, nothing was written");
  assert.deepEqual(await knownHosts(), hostsBefore, "AC9: known_hosts is untouched");
  assert.equal((await gits()).filter((c) => subcommand(c.argv) === "clone").length, 0, "git clone never started");
  return { pid, parent, row };
}

ac("AC5: a key the host does not accept ends failed with ssh-key-missing", async () => {
  await sshFailure("nokey.test", "ssh-key-missing");
});

ac("AC6: a host whose key is unknown ends failed with host-key-unknown", async () => {
  await sshFailure("unknown.test", "host-key-unknown");
});

ac("AC7: a host whose key changed ends failed with host-key-changed", async () => {
  await sshFailure("changed.test", "host-key-changed");
});

ac("AC8: after any SSH warning nothing is on disk, also in a pre-existing empty target", async () => {
  for (const host of ["nokey.test", "unknown.test", "changed.test", "offline.test", "noaccess.test"]) {
    const { pid, parent } = await setup();
    await mkdir(join(parent, "app"));
    const reply = await main.clone(pid, request(parent, { url: `git@${host}:group/app.git` }));
    assert.equal(reply.status, 201, reply.text);
    assert.equal((await main.settle(pid, reply.body.id)).clone.state, "failed", host);
    assert.deepEqual(await names(parent), ["app"], host + ": no other folder");
    assert.deepEqual(await names(join(parent, "app")), [], host + ": the empty folder is still empty");
  }
});

ac("AC9: ssh runs with BatchMode, never with host-key checking off, and a missing key or untrusted host ends failed", async () => {
  await clearLogs();
  for (const [host, reason] of [["nokey.test", "ssh-key-missing"], ["unknown.test", "host-key-unknown"], ["changed.test", "host-key-changed"]] as const) await sshFailure(host, reason, false);
  const calls = await ssh();
  assert.ok(calls.length >= 3);
  for (const call of calls) {
    const line = call.argv.join(" ");
    assert.ok(line.includes("BatchMode=yes"), "BatchMode=yes in " + line);
    assert.ok(line.includes("Compression=no"), "the user's own core.sshCommand option is kept in " + line);
    assert.ok(line.indexOf("Compression=no") < line.indexOf("BatchMode=yes"), "BatchMode is appended after the user's options");
    assert.ok(!/StrictHostKeyChecking|UserKnownHostsFile|CheckHostIP|BatchMode=no/i.test(line), "host-key checking stays on: " + line);
    assert.ok(!/StrictHostKeyChecking|UserKnownHostsFile/i.test(call.env.GIT_SSH_COMMAND ?? ""), call.env.GIT_SSH_COMMAND);
  }
});

// ================================================================ start and refusals (AC10-AC23)

ac("AC10: a clone starts with 201, the repository, its location and state cloning, then ends cloned", async () => {
  const { pid, parent } = await setup();
  const body = request(parent);
  const reply = await main.clone(pid, body);
  assert.equal(reply.status, 201, reply.text);
  assert.equal(reply.body.name, body.name);
  assert.equal(reply.body.projectId, pid);
  assert.equal(reply.body.location, join(parent, "app"), "<parent>/<repository name from the address>");
  assert.equal(reply.body.clone.state, "cloning");
  assert.equal(reply.body.clone.url, "git@ok.test:group/app.git");
  assert.equal(reply.body.clone.host, "ok.test");
  assert.equal(reply.body.clone.branch, null);
  const row = await main.settle(pid, reply.body.id);
  assert.equal(row.clone.state, "cloned", JSON.stringify(row.clone));
});

ac("AC11: a hosted instance answers 404 on the clone routes for every account and creates no row", async () => {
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
    const parent = join(base, "parents", "hosted");
    await mkdir(parent, { recursive: true });
    const calls: Array<[string, string, unknown]> = [
      ["GET", "/git-setup", undefined],
      ["GET", "/git-setup?url=" + encodeURIComponent("git@ok.test:group/app.git"), undefined],
      ["POST", "/folder-picker", {}],
      ["POST", `/projects/${pid}/repositories/clone`, request(parent)],
      ["POST", `/projects/${pid}/repositories/clone`, {}],
      ["POST", `/projects/${pid}/repositories/clone`, { ...request(parent), token: "x" }],
      ["POST", `/repositories/00000000-0000-4000-8000-000000000000/clone/cancel`, {}],
    ];
    for (const [who, cookie] of Object.entries(cookies))
      for (const [method, path, body] of calls) {
        const reply = await hosted.call(method, path, body, cookie);
        assert.deepEqual([reply.status, reply.body], [404, { error: "not-found" }], `${who}: ${method} ${path}`);
      }
    assert.equal((await hosted.call("GET", `/projects/${pid}/repositories`, undefined, admin)).body.length, 0, "no row");
    assert.deepEqual(await names(parent), [], "nothing on disk");
    assert.equal((await hosted.call("GET", "/git-setup", undefined, "")).status, 401, "signed out is still 401");
  } finally {
    await new Promise((done) => bench.server.close(done));
    db.close();
  }
});

ac("AC12: an address in SSH form is accepted: git@host:path, ssh://host/path, ssh://user@host:port/path", async () => {
  for (const url of ["git@ok.test:group/app.git", "ssh://git@ok.test/group/app.git", "ssh://git@ok.test:2222/group/app.git"]) {
    const { pid, parent } = await setup();
    await clearLogs();
    const reply = await main.clone(pid, request(parent, { url }));
    assert.equal(reply.status, 201, url + " " + reply.text);
    const row = await main.settle(pid, reply.body.id);
    assert.equal(row.clone.state, "cloned", url + " " + JSON.stringify(row.clone));
    assert.equal(row.clone.url, url, "kept as typed");
    if (url.includes(":2222")) assert.ok((await ssh()).every((call) => call.argv.join(" ").includes("-p 2222")), "the port reaches ssh");
  }
});

ac("AC13: an https address answers 400 use-ssh on url", async () => {
  const { pid, parent } = await setup();
  for (const url of ["https://gitlab.example.com/group/app.git", "HTTPS://gitlab.example.com/group/app.git"]) {
    const reply = await main.clone(pid, request(parent, { url }));
    assert.deepEqual([reply.status, reply.body], [400, { error: "use-ssh", field: "url" }], url);
  }
  assert.deepEqual(await main.repositories(pid), []);
});

ac("AC14: a local path, file://, http://, ext::, a leading dash, a password or odd characters answer 400 on url", async () => {
  const { pid, parent } = await setup();
  await clearLogs();
  const marker = join(base, "ext-ran");
  const bad = [
    "/tmp/some/repo.git", "./repo.git", "../repo.git", "repo.git", "C:\\repos\\app.git",
    "file:///tmp/some/repo.git", "http://ok.test/group/app.git", "git://ok.test/group/app.git",
    `ext::sh -c touch% ${marker}`, `ext::sh${"\t"}-c${"\t"}touch${"\t"}${marker}`,
    "-oProxyCommand=touch " + marker, "--upload-pack=touch " + marker, "-oProxyCommand=x@ok.test:group/app.git",
    "ssh://git:secret@ok.test/group/app.git", "ssh://-oProxyCommand=x@ok.test/group/app.git", "ssh://git@ok.test:99999/group/app.git", "ssh://git@ok.test/group/app.git?x=1", "ssh://git@ok.test/group/app.git#frag",
    "git@ok.test:group/app.git extra", "git@ok.test:group/app\n.git", "git@ok.test:", "git@:group/app.git", "ok.test:group/app.git", "git@ok_test:group/app.git", "git@ok.test:group/../app.git",
  ];
  for (const url of bad) {
    const reply = await main.clone(pid, request(parent, { url }));
    assert.deepEqual([reply.status, reply.body.field], [400, "url"], JSON.stringify(url) + " " + reply.text);
    assert.notEqual(reply.body.error, "use-ssh", JSON.stringify(url));
  }
  assert.equal((await main.clone(pid, request(parent, { url: "" }))).body.error, "required", "an empty address");
  const option = await main.clone(pid, request(parent, { branch: "--upload-pack=x" }));
  assert.deepEqual([option.status, option.body.field], [400, "branch"], "a branch that looks like an option");
  assert.deepEqual(await main.repositories(pid), [], "no row");
  assert.deepEqual(await names(parent), []);
  assert.equal(await exists(marker), false, "no command ran");
  assert.deepEqual(await gits(), [], "refused before any git process");
});

ac("AC15: a token, password or privateKey field answers 400 unknown-field and nothing is cloned", async () => {
  const { pid, parent } = await setup();
  await clearLogs();
  for (const key of ["token", "password", "privateKey", "passphrase", "sshCommand"]) {
    const reply = await main.clone(pid, request(parent, { [key]: CANARY_TOKEN }));
    assert.deepEqual([reply.status, reply.body], [400, { error: "unknown-field", field: key }], key);
    assert.ok(!reply.text.includes(CANARY_TOKEN), "the value is not echoed");
  }
  assert.deepEqual(await main.repositories(pid), []);
  assert.deepEqual(await names(parent), []);
  assert.deepEqual(await readLogs(), [], "no process started");
});

ac("AC16: an empty or relative parent answers 400 on parent", async () => {
  const { pid } = await setup();
  for (const parent of ["", "   ", "relative/folder", "./here", "../up", "~/clones", 7, null]) {
    const reply = await main.clone(pid, request(parent as string));
    assert.deepEqual([reply.status, reply.body.field], [400, "parent"], JSON.stringify(parent) + " " + reply.text);
  }
  const missing = await main.clone(pid, { name: "x", url: "git@ok.test:group/app.git" });
  assert.deepEqual([missing.status, missing.body.field], [400, "parent"], "no parent at all");
  assert.deepEqual(await main.repositories(pid), []);
});

ac("AC17: a parent that does not exist, is a file or cannot be written answers 400 on parent and creates no row", async () => {
  const { pid, parent } = await setup();
  const file = join(parent, "a-file");
  await writeFile(file, "x");
  const cases: Array<[string, string]> = [
    [join(parent, "not-there"), "parent-not-found"],
    [file, "parent-not-folder"],
  ];
  // A folder nobody can write: only where modes mean something and the account is not root.
  const canLock = POSIX && process.getuid?.() !== 0;
  if (canLock) {
    const locked = join(parent, "locked");
    await mkdir(locked);
    await chmod(locked, 0o555);
    cases.push([locked, "parent-not-writable"]);
  }
  try {
    for (const [path, code] of cases) {
      const reply = await main.clone(pid, request(path));
      assert.deepEqual([reply.status, reply.body], [400, { error: code, field: "parent" }], path);
    }
  } finally {
    await chmod(join(parent, "locked"), 0o755).catch(() => undefined);
  }
  assert.deepEqual(await main.repositories(pid), []);
  assert.deepEqual(await names(parent), ["a-file", ...(canLock ? ["locked"] : [])], "nothing created");
});

ac("AC18: a target that holds anything, a .git or is a file answers 409 folder-not-empty and nothing changes", async () => {
  const { pid, parent } = await setup();
  const targets: Array<[string, (path: string) => Promise<void>]> = [
    ["holds a file", (path) => mkdir(path).then(() => writeFile(join(path, "notes.txt"), "mine"))],
    ["holds a folder", async (path) => void (await mkdir(join(path, "inner"), { recursive: true }))],
    ["holds .git", async (path) => void (await mkdir(join(path, ".git"), { recursive: true }))],
    ["is a file", (path) => writeFile(path, "a file")],
    ["is a link to an empty folder", async (path) => {
      await mkdir(join(parent, "elsewhere"), { recursive: true });
      await symlink(join(parent, "elsewhere"), path, dirLink);
    }],
  ];
  for (const [label, prepare] of targets) {
    const dir = join(parent, "t-" + counter++);
    await mkdir(dir);
    const target = join(dir, "app");
    await prepare(target);
    const before = JSON.stringify(await readdir(dir, { recursive: true }));
    const reply = await main.clone(pid, request(dir));
    assert.deepEqual([reply.status, reply.body], [409, { error: "folder-not-empty" }], label);
    assert.equal(JSON.stringify(await readdir(dir, { recursive: true })), before, label + ": nothing changed on disk");
  }
  assert.deepEqual(await main.repositories(pid), [], "no row");
});

ac("AC19: an existing empty target answers 201 and the clone goes into it", async () => {
  const { pid, parent } = await setup();
  await mkdir(join(parent, "app"));
  const reply = await main.clone(pid, request(parent));
  assert.equal(reply.status, 201, reply.text);
  assert.equal(reply.body.location, join(parent, "app"));
  const row = await main.settle(pid, reply.body.id);
  assert.equal(row.clone.state, "cloned");
  assert.ok(await exists(join(parent, "app", ".git")), "cloned into the existing folder");
  assert.deepEqual(await names(parent), ["app"]);
});

ac("AC20: an address with no usable repository name answers 400 on url", async () => {
  const { pid, parent } = await setup();
  for (const url of ["ssh://git@ok.test/group/..", "ssh://git@ok.test/group/.", "git@ok.test:group/.git", "git@ok.test:group/.hidden.git", "ssh://git@ok.test/group/", "git@ok.test:group/app..git", "git@ok.test:group/-app.git", "git@ok.test:group/" + "a".repeat(101) + ".git"]) {
    const reply = await main.clone(pid, request(parent, { url }));
    assert.deepEqual([reply.status, reply.body.field], [400, "url"], url + " " + reply.text);
  }
  assert.deepEqual(await main.repositories(pid), []);
  assert.deepEqual(await names(parent), []);
});

ac("AC21: a target inside Test Bench's data directory answers 400 on parent", async () => {
  const { pid } = await setup();
  const inside = join(main.dataDir, "inside-" + counter++);
  await mkdir(inside);
  const link = join(base, "link-to-data-" + counter++);
  await symlink(main.dataDir, link, dirLink);
  const named = basename(main.dataDir);
  const attempts: Array<[string, string]> = [
    [main.dataDir, "git@ok.test:group/app.git"],
    [inside, "git@ok.test:group/app.git"],
    [link, "git@ok.test:group/app.git"],
    [join(main.dataDir, ".."), `git@ok.test:group/${named}.git`],
  ];
  for (const [parent, url] of attempts) {
    const reply = await main.clone(pid, request(parent, { url }));
    assert.deepEqual([reply.status, reply.body], [400, { error: "inside-data-dir", field: "parent" }], parent + " " + url);
  }
  assert.deepEqual(await main.repositories(pid), []);
  assert.deepEqual(await names(inside), []);
});

ac("AC22: two clone requests for one target at once give exactly one 201 and the others 409 folder-in-use", async () => {
  for (let round = 0; round < 3; round++) {
    const { pid, parent } = await setup();
    const replies = await Promise.all([0, 1, 2, 3].map(() => main.clone(pid, request(parent))));
    const statuses = replies.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409, 409, 409], JSON.stringify(replies.map((r) => r.text)));
    for (const reply of replies.filter((r) => r.status === 409)) assert.equal(reply.body.error, "folder-in-use");
    const winner = replies.find((r) => r.status === 201)!;
    assert.equal((await main.repositories(pid)).length, 1, "one row");
    assert.equal((await main.settle(pid, winner.body.id)).clone.state, "cloned");
  }
});

ac("AC23: a target that is already the location of a repository answers 409 folder-in-use", async () => {
  const first = await setup();
  const reply = await main.clone(first.pid, request(first.parent));
  assert.equal(reply.status, 201);
  await main.settle(first.pid, reply.body.id);
  // Same project, another project, and a hand-made repository (checked before the folder is read: it is not empty).
  const again = await main.clone(first.pid, request(first.parent));
  assert.deepEqual([again.status, again.body], [409, { error: "folder-in-use" }]);
  const other = await main.project();
  const crossed = await main.clone(other, request(first.parent));
  assert.deepEqual([crossed.status, crossed.body], [409, { error: "folder-in-use" }], "any project");
  const hand = await setup();
  await mkdir(join(hand.parent, "app"));
  await writeFile(join(hand.parent, "app", "mine.txt"), "x");
  assert.equal((await main.call("POST", `/projects/${hand.pid}/repositories`, { name: "hand", location: join(hand.parent, "app") })).status, 201);
  const third = await main.clone(await main.project(), request(hand.parent));
  assert.deepEqual([third.status, third.body], [409, { error: "folder-in-use" }]);
  assert.deepEqual(await names(join(hand.parent, "app")), ["mine.txt"]);
});

// ================================================================ progress and outcome (AC24-AC32)

ac("AC24: a running clone shows a progress text with git's phase that changes while it runs", async () => {
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent, { url: "git@slow.test:group/big.git" }));
  assert.equal(reply.status, 201, reply.text);
  const seen = new Set<string>();
  await until("two different progress texts with a percentage", async () => {
    const row = (await main.repositories(pid)).find((r) => r.id === reply.body.id);
    if (row.clone.state !== "cloning") assert.fail("the clone ended before two steps were seen: " + JSON.stringify(row.clone) + " " + [...seen]);
    if (typeof row.clone.progress === "string") seen.add(row.clone.progress);
    return [...seen].filter((text) => /^(Receiving objects|Resolving deltas|Updating files|Checking out files) \d{1,3}%$/.test(text)).length >= 2;
  }, 40_000);
  const row = await main.settle(pid, reply.body.id);
  assert.equal(row.clone.state, "cloned", JSON.stringify(row.clone));
  assert.equal(row.clone.progress, null, "progress is for a running clone only");
});

ac("AC25: a reachable repository ends cloned with the branch and the short commit, and the folder holds the files", async () => {
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent));
  const row = await main.settle(pid, reply.body.id);
  assert.deepEqual([row.clone.state, row.clone.checkedOutBranch], ["cloned", "main"], JSON.stringify(row.clone));
  assert.equal(row.clone.commit, head("app").slice(0, 12), "first 12 characters of the commit");
  assert.match(String(row.clone.updatedAt), /^\d{4}-\d\d-\d\dT/);
  assert.equal(await readFile(join(parent, "app", "README.md"), "utf8"), "# app\n");
  assert.equal(await exists(join(parent, "app", "dev.txt")), false, "the default branch's files");
  assert.equal(git(join(parent, "app"), "rev-parse", "HEAD"), head("app"));
  // An entered branch is the one checked out.
  const second = await setup();
  const dev = await main.clone(second.pid, request(second.parent, { branch: "dev" }));
  assert.equal(dev.body.clone.branch, "dev");
  const devRow = await main.settle(second.pid, dev.body.id);
  assert.deepEqual([devRow.clone.state, devRow.clone.checkedOutBranch, devRow.clone.commit], ["cloned", "dev", head("app", "refs/heads/dev").slice(0, 12)]);
  assert.equal(await readFile(join(second.parent, "app", "dev.txt"), "utf8"), "dev only\n");
});

ac("AC26: with no branch entered, the repository's default branch is the one GitLab checked out", async () => {
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent, { url: "git@ok.test:group/trunk.git" }));
  const row = await main.settle(pid, reply.body.id);
  assert.deepEqual([row.clone.state, row.clone.branch, row.clone.checkedOutBranch], ["cloned", null, "trunk"], JSON.stringify(row.clone));
  assert.equal(row.defaultBranch, "trunk");
  assert.ok(row.protectedBranches.includes("trunk"));
});

ac("AC27: a key without access ends failed with repository-not-found", async () => {
  const { row, parent } = await sshFailure("noaccess.test", "repository-not-found");
  assert.deepEqual(await names(parent), []);
  assert.equal(row.clone.progress, null);
});

ac("AC28: a branch that does not exist ends failed with branch-not-found and writes nothing", async () => {
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent, { branch: "no-such-branch" }));
  assert.equal(reply.status, 201, reply.text);
  const row = await main.settle(pid, reply.body.id);
  assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "branch-not-found"]);
  assert.deepEqual(await names(parent), []);
});

ac("AC29: an unreachable host ends failed with network-failed", async () => {
  await sshFailure("offline.test", "network-failed");
});

/** Starts a held clone (the connection waits) and waits until git is blocked in it. */
async function held(host: string, pre?: (parent: string) => Promise<void>) {
  await clearLogs();
  const { pid, parent } = await setup();
  await pre?.(parent);
  const reply = await main.clone(pid, request(parent, { url: `git@${host}:group/app.git` }));
  assert.equal(reply.status, 201, reply.text);
  await until(host + " to hold the clone's connection", () => exists(join(logs, "held-" + host)));
  return { pid, parent, id: reply.body.id as string, target: join(parent, "app") };
}

const release = (host: string) => writeFile(join(logs, "release-" + host), "");

ac("AC30: cancelling a running clone ends cancelled, and git and ssh are gone", async () => {
  const run = await held("hold.test");
  const running = (await main.repositories(run.pid)).find((r) => r.id === run.id);
  assert.equal(running.clone.state, "cloning");
  const reply = await main.call("POST", `/repositories/${run.id}/clone/cancel`);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.id, run.id);
  const row = await main.settle(run.pid, run.id);
  assert.deepEqual([row.clone.state, row.clone.reason], ["cancelled", null]);
  const heldPid = Number(await readFile(join(logs, "held-hold.test"), "utf8"));
  await until("the held ssh process to end", () => {
    try {
      process.kill(heldPid, 0);
      return false;
    } catch {
      return true;
    }
  });
  const again = await main.call("POST", `/repositories/${run.id}/clone/cancel`);
  assert.deepEqual([again.status, again.body], [409, { error: "not-cloning" }], "a second cancel");
  const unknown = await main.call("POST", "/repositories/00000000-0000-4000-8000-000000000000/clone/cancel");
  assert.deepEqual([unknown.status, unknown.body], [404, { error: "not-found" }]);
  assert.deepEqual(await names(run.parent), [], "AC31 holds after a cancel");
});

ac("AC31: a clone that fails or is cancelled after it began writing leaves nothing behind", async () => {
  // Cancelled: a folder the clone created is removed; one that was empty before stays, empty.
  const created = await held("hold.test");
  assert.ok(await exists(created.target), "the clone created its folder before git ran");
  await main.call("POST", `/repositories/${created.id}/clone/cancel`);
  assert.equal((await main.settle(created.pid, created.id)).clone.state, "cancelled");
  assert.equal(await exists(created.target), false, "created folder removed");
  const empty = await held("hold.test", (parent) => mkdir(join(parent, "app")));
  await main.call("POST", `/repositories/${empty.id}/clone/cancel`);
  assert.equal((await main.settle(empty.pid, empty.id)).clone.state, "cancelled");
  assert.deepEqual(await names(empty.target), [], "pre-existing empty folder is empty again");
  // Failed: the connection of the clone itself breaks (the read of the remote had worked).
  for (const pre of [undefined, (parent: string) => mkdir(join(parent, "app"))]) {
    await clearLogs();
    const { pid, parent } = await setup();
    await pre?.(parent);
    const reply = await main.clone(pid, request(parent, { url: "git@flaky.test:group/app.git" }));
    const row = await main.settle(pid, reply.body.id);
    assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "clone-failed"]);
    assert.equal(await exists(join(parent, "app")), pre !== undefined, "removed when created, kept when it was there");
    if (pre) assert.deepEqual(await names(join(parent, "app")), []);
    assert.equal((await gits()).filter((c) => subcommand(c.argv) === "clone").length, 1, "the clone had started");
  }
});

ac("AC31: a folder filled by something else before the write step is refused, never cleaned", async () => {
  await clearLogs();
  for (const preExisting of [false, true]) {
    const { pid, parent } = await setup();
    if (preExisting) await mkdir(join(parent, "app"));
    await rm(join(logs, "held-list.test"), { force: true });
    const reply = await main.clone(pid, request(parent, { url: "git@list.test:group/app.git" }));
    assert.equal(reply.status, 201, reply.text);
    await until("list.test to hold the read of the remote", () => exists(join(logs, "held-list.test")));
    await mkdir(join(parent, "app"), { recursive: true });
    await writeFile(join(parent, "app", "mine.txt"), "the user's file");
    await release("list.test");
    const row = await main.settle(pid, reply.body.id);
    assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "folder-not-empty"]);
    assert.equal(await readFile(join(parent, "app", "mine.txt"), "utf8"), "the user's file", "the user's file is still there");
    await rm(join(logs, "release-list.test"), { force: true });
    await clearLogs();
  }
});

ac("AC32: a server that stops (SIGTERM) leaves failed/interrupted rows and cleaned folders", async () => {
  const r = await (await rig("term", { restartable: true })).start();
  await clearLogs();
  const { pid, parent } = await setup(r);
  const reply = await r.clone(pid, request(parent, { url: "git@hold.test:group/app.git" }));
  assert.equal(reply.status, 201, reply.text);
  await until("hold.test to hold the clone", () => exists(join(logs, "held-hold.test")));
  assert.equal(await r.terminate(), 0);
  await r.start();
  const row = (await r.repositories(pid)).find((x) => x.id === reply.body.id);
  assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "interrupted"], JSON.stringify(row.clone));
  assert.equal(row.clone.progress, null);
  await until("the folder to be cleaned", async () => !(await exists(join(parent, "app"))));
});

ac("AC32: a crash mid-clone leaves failed/interrupted after the restart, and the folders are cleaned", async () => {
  const r = await (await rig("crash", { restartable: true })).start();
  await clearLogs();
  const first = await setup(r);
  const second = await setup(r);
  await mkdir(join(second.parent, "app"));
  const one = await r.clone(first.pid, request(first.parent, { url: "git@hold.test:group/app.git" }));
  const two = await r.clone(second.pid, request(second.parent, { url: "git@hold2.test:group/app.git" }));
  assert.deepEqual([one.status, two.status], [201, 201]);
  await until("both clones to be held", async () => (await exists(join(logs, "held-hold.test"))) && (await exists(join(logs, "held-hold2.test"))));
  // Git has made its .git in both folders; kill the server, then what it left behind (a reboot would too).
  await r.kill();
  for (const entry of (await gits()).filter((c) => subcommand(c.argv) === "clone")) killTree(Number(/-(\d+)\.json$/.exec(entry.file)![1]));
  for (const folder of [first.parent, second.parent]) assert.ok(await exists(join(folder, "app", ".git")), "the partial clone is on disk");
  await r.start();
  for (const [id, pid] of [[one.body.id, first.pid], [two.body.id, second.pid]] as const) {
    const row = (await r.repositories(pid)).find((x) => x.id === id);
    assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "interrupted"], JSON.stringify(row.clone));
  }
  if (birthtimes) await until("the created folder to be removed", async () => !(await exists(join(first.parent, "app"))));
  // TB-044 B3: hours or days may have passed, so a folder that was the user's keeps what git had written into it; only
  // an interrupted run that is still going (not this one: the server was killed) empties such a folder.
  assert.ok(await exists(join(second.parent, "app", ".git")), "the folder that was there is left as the crash left it");
});

// ================================================================ no credential in Test Bench (AC33-AC36)

ac("AC33: .git/config holds no credential, no core.sshCommand, no credential.helper, and the address as typed", async () => {
  for (const url of ["git@ok.test:group/app.git", "ssh://git@ok.test:2222/group/app.git"]) {
    const { pid, parent } = await setup();
    const reply = await main.clone(pid, request(parent, { url }));
    assert.equal((await main.settle(pid, reply.body.id)).clone.state, "cloned");
    const config = await readFile(join(parent, "app", ".git", "config"), "utf8");
    assert.ok(!/sshCommand|credential|helper|token|password|BatchMode|askpass|extraheader|insteadOf/i.test(config), config);
    assert.equal(git(join(parent, "app"), "config", "--local", "--get", "remote.origin.url"), url);
    for (const secret of CANARIES) assert.ok(!config.includes(secret), secret);
  }
});

ac("AC34: Test Bench runs only git calls and the two version checks, with an environment of the listed variables", async () => {
  await clearLogs();
  const { pid, parent } = await setup();
  assert.equal((await main.call("GET", "/git-setup")).status, 200);
  const reply = await main.clone(pid, request(parent));
  assert.equal((await main.settle(pid, reply.body.id)).clone.state, "cloned");
  const calls = await gits();
  const kinds = new Set(calls.map((c) => subcommand(c.argv)));
  for (const kind of kinds) assert.ok(HOOKS.includes(kind), "a git call outside the contract: " + kind);
  for (const kind of ["--version", "ls-remote", "clone", "rev-parse"]) assert.ok(kinds.has(kind), kind + " did not run");
  for (const call of calls) {
    const keys = envKeys(call.env);
    if (subcommand(call.argv) === "--version") assert.deepEqual(keys, ["HOME", "PATH", "TMPDIR"], "probe");
    else if (subcommand(call.argv) === "config") assert.deepEqual(keys, ["GIT_ALLOW_PROTOCOL", "GIT_CEILING_DIRECTORIES", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "PATH", "TMPDIR"], "config --get has no GIT_SSH_COMMAND");
    else assert.deepEqual(keys, CLONE_ENV_KEYS, subcommand(call.argv));
    if (keys.includes("GIT_TERMINAL_PROMPT")) assert.equal(call.env.GIT_TERMINAL_PROMPT, "0");
    if (keys.includes("LC_ALL")) assert.equal(call.env.LC_ALL, "C");
    if (subcommand(call.argv) !== "--version") assert.equal(call.env.GIT_ALLOW_PROTOCOL, "ssh", "only ssh, whatever the repository's own config allows");
  }
  const clone = calls.find((c) => subcommand(c.argv) === "clone")!;
  assert.equal(clone.env.GIT_SSH_COMMAND, "ssh -o Compression=no -o BatchMode=yes", "the user's own core.sshCommand, then BatchMode");
  // Every ssh call: the version check or the upload-pack read; the ambient agent socket and the canaries never arrive.
  const sshCalls = (await readLogs()).filter((e) => e.kind === "ssh");
  assert.ok(sshCalls.some((c) => c.argv.join(" ") === "-V"), "ssh -V");
  for (const call of sshCalls.filter((c) => c.host !== "version")) assert.match(call.argv.join(" "), /git-upload-pack '/, "only a read");
  for (const call of [...calls, ...sshCalls]) {
    assert.ok(!("SSH_AUTH_SOCK" in call.env), "no agent socket without --ssh-auth-sock: " + call.argv.join(" "));
    for (const key of ["GITLAB_TOKEN", "GITHUB_TOKEN", "SSH_PASSPHRASE", "GIT_ASKPASS", "SSH_ASKPASS"]) assert.ok(!(key in call.env), key);
    for (const secret of CANARIES) assert.ok(!JSON.stringify(call.env).includes(secret), secret);
  }
  // Nothing else ran: no ssh-add, ssh-keygen, glab or credential helper.
  assert.deepEqual((await readLogs()).filter((e) => e.kind === "tripwire").map((e) => e.file), []);
});

ac("AC34: the hardening flags are on every clone-time git call, and the address follows `--`", async () => {
  await clearLogs();
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent));
  await main.settle(pid, reply.body.id);
  const flags = [`core.hooksPath=${devNull}`, "core.fsmonitor=false", "protocol.allow=never", "protocol.ssh.allow=always", "submodule.recurse=false", "filter.lfs.smudge=", "filter.lfs.process=", "filter.lfs.required=false", "credential.helper="];
  for (const call of (await gits()).filter((c) => ["ls-remote", "clone", "config", "rev-parse"].includes(subcommand(c.argv)))) {
    const given = call.argv.filter((_, i) => call.argv[i - 1] === "-c");
    for (const flag of flags) assert.ok(given.includes(flag), `${flag} missing from ${subcommand(call.argv)}: ${given}`);
  }
  const clone = (await gits()).find((c) => subcommand(c.argv) === "clone")!;
  assert.ok(clone.argv.includes("--no-recurse-submodules"));
  assert.ok(clone.argv.includes("--progress"));
  assert.deepEqual(clone.argv.slice(clone.argv.indexOf("--")), ["--", "git@ok.test:group/app.git", join(parent, "app")]);
  const read = (await gits()).find((c) => subcommand(c.argv) === "ls-remote")!;
  assert.equal(read.argv[read.argv.indexOf("--") + 1], "git@ok.test:group/app.git");
});

ac("AC34: the agent socket given to the server reaches only the clone's git and ssh, never a probe, a suite or a bad value", async () => {
  const sock = join(base, "agent.sock");
  const hand = join(base, "hand-repo");
  const envFile = join(base, "suite-env.json");
  await mkdir(join(hand, "node_modules", "vitest"), { recursive: true });
  await writeFile(join(hand, "node_modules", "vitest", "vitest.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(envFile)}, JSON.stringify(Object.keys(process.env)));\nprocess.exit(0);\n`);
  let suiteId = "";
  const withSock = await rig("sock", { args: ["--ssh-auth-sock", sock] });
  await withSock.start((db) => {
    const project = createProject(db, { name: "Hand-made" });
    const repository = createRepository(db, project.id, { name: "hand", location: hand });
    suiteId = createSuite(db, project.id, { name: "Env", kind: "vitest", repositoryId: repository.id, targets: [{ id: "a", label: "A", args: [] }] }).id;
  });
  await clearLogs();
  const { pid, parent } = await setup(withSock);
  assert.equal((await withSock.call("GET", "/git-setup")).status, 200);
  const reply = await withSock.clone(pid, request(parent));
  assert.equal((await withSock.settle(pid, reply.body.id)).clone.state, "cloned");
  const calls = await gits();
  for (const call of calls) {
    const kind = subcommand(call.argv);
    if (kind === "--version") assert.ok(!("SSH_AUTH_SOCK" in call.env), "the version probe gets no socket");
    else assert.equal(call.env.SSH_AUTH_SOCK, sock, kind + " gets the user's socket, not the ambient one");
  }
  for (const call of (await ssh())) assert.equal(call.env.SSH_AUTH_SOCK, sock, "ssh reads the agent through the socket");
  assert.ok(!JSON.stringify(calls.map((c) => c.env)).includes(CANARY_SOCK));
  assert.ok(!withSock.output.includes(sock), "the socket path is not logged");
  const started = await withSock.call("POST", `/suites/${suiteId}/runs`, { target: "a" });
  assert.ok([200, 201, 202].includes(started.status), started.text);
  const envNames = JSON.parse(await until("the suite process to write its environment", () => readFile(envFile, "utf8").catch(() => ""))) as string[];
  assert.ok(!envNames.includes("SSH_AUTH_SOCK"), "a suite run gets no SSH_AUTH_SOCK: " + envNames);
  for (const key of ["GITLAB_TOKEN", "GITHUB_TOKEN", "SSH_PASSPHRASE"]) assert.ok(!envNames.includes(key), key);
  // A relative or odd value is ignored: the server starts and clones without a socket.
  for (const value of ["relative/agent.sock", "/agent\nsock"]) {
    const odd = await (await rig("odd-sock-" + counter++, { args: ["--ssh-auth-sock", value] })).start();
    await clearLogs();
    const own = await setup(odd);
    const cloned = await odd.clone(own.pid, request(own.parent));
    assert.equal((await odd.settle(own.pid, cloned.body.id)).clone.state, "cloned");
    for (const call of [...(await gits()), ...(await ssh())]) assert.ok(!("SSH_AUTH_SOCK" in call.env), JSON.stringify(value));
  }
});

/** Every text value of every table, as one string. */
function dump(r: Rig): { text: string; tables: Record<string, number> } {
  return r.sqlite((db) => {
    const tables: Record<string, number> = {};
    let text = "";
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>) {
      const rows = db.prepare(`SELECT * FROM "${name}"`).all();
      tables[name] = rows.length;
      text += JSON.stringify(rows, (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v));
    }
    return { text, tables };
  });
}

async function dataFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) if (entry.isFile()) out.push(join(entry.parentPath, entry.name));
  return out;
}

ac("AC35: after a clone (done, failed, cancelled) the vault, secrets table and database hold no new credential", async () => {
  const before = dump(main);
  for (const host of ["ok.test", "nokey.test"]) {
    const { pid, parent } = await setup();
    const reply = await main.clone(pid, request(parent, { url: `git@${host}:group/app.git` }));
    await main.settle(pid, reply.body.id);
  }
  const run = await held("hold.test");
  await main.call("POST", `/repositories/${run.id}/clone/cancel`);
  await main.settle(run.pid, run.id);
  const after = dump(main);
  assert.equal(after.tables.secrets, before.tables.secrets, "secrets table");
  assert.equal(after.tables.repository_git ?? 0, before.tables.repository_git ?? 0, "no hosted credential rows");
  const added = Object.keys(after.tables).filter((name) => !(name in before.tables));
  assert.deepEqual(added, [], "no new table appears while running");
  for (const secret of CANARIES) assert.ok(!after.text.includes(secret), "database holds " + secret);
  assert.ok(!/-----BEGIN [A-Z ]*PRIVATE KEY|glpat-/i.test(after.text), "nothing credential-like in the database");
  // The vault key and every file of the data directory.
  for (const file of await dataFiles(main.dataDir)) {
    const content = await readFile(file);
    for (const secret of CANARIES) assert.ok(!content.includes(secret), `${file} holds ${secret}`);
  }
});

ac("AC36: responses, audit entries and the server log hold no key, passphrase or password; audit names repository, action and outcome", async () => {
  const outcomes: Array<[string, string, Record<string, unknown>]> = [];
  for (const host of ["ok.test", "nokey.test", "noaccess.test"]) {
    const { pid, parent } = await setup();
    const reply = await main.clone(pid, request(parent, { url: `git@${host}:group/app.git` }));
    const row = await main.settle(pid, reply.body.id);
    outcomes.push([row.name, row.id, row.clone]);
  }
  const run = await held("hold.test");
  await main.call("POST", `/repositories/${run.id}/clone/cancel`);
  const cancelled = await main.settle(run.pid, run.id);
  outcomes.push([cancelled.name, cancelled.id, cancelled.clone]);
  const audit = main.sqlite((db) => db.prepare("SELECT action, target, detail FROM audit_log WHERE action = 'repository.clone' ORDER BY id").all() as Array<{ action: string; target: string; detail: string }>);
  for (const [name, id, clone] of outcomes) {
    const entry = audit.filter((a) => a.target === id).map((a) => JSON.parse(a.detail));
    assert.equal(entry.length, 1, "one audit entry for " + name);
    assert.equal(entry[0].repository, name);
    assert.equal(entry[0].outcome, clone.state === "failed" ? clone.reason : clone.state, "the outcome");
  }
  const everything = [...main.seen, ...audit.map((a) => a.detail + a.target), main.output].join("\n");
  for (const secret of CANARIES) assert.ok(!everything.includes(secret), "found " + secret);
  assert.ok(!everything.includes("Permission denied"), "ssh's own text is never stored or echoed");
  assert.ok(!/"(token|password|privateKey|passphrase)"\s*:/i.test(everything), "no credential key in a response");
});

// ================================================================ safety (AC38-AC41)

/**
 * The same clone, run by plain git with the user's configuration: proves the marker would appear if Test Bench did not
 * harden. The system configuration is left out of the controls: git for Windows installs a real git-lfs filter in it, which
 * would try to download the fixture's pointer file and fail before the user's own filter could run.
 */
function plainClone(target: string) {
  execFileSync(realGit, ["clone", "-q", bare("app"), target], { env: { PATH: process.env.PATH ?? "", HOME: home, ...systemEnv(), GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
}

ac("AC38: no install script ran and no dependency folder exists after the clone", async () => {
  await rm(installMarker, { force: true });
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent));
  assert.equal((await main.settle(pid, reply.body.id)).clone.state, "cloned");
  const pkg = JSON.parse(await readFile(join(parent, "app", "package.json"), "utf8"));
  assert.ok(pkg.scripts.postinstall && pkg.scripts.prepare, "the repository has the scripts");
  assert.equal(await exists(installMarker), false, "no script ran");
  assert.equal(await exists(join(parent, "app", "node_modules")), false);
  assert.deepEqual((await names(join(parent, "app"))).filter((n) => /node_modules|\.pnpm|\.yarn|\.cache/.test(n)), []);
});

ac("AC39: a git hook set in the user's own configuration does not run", async () => {
  await rm(hooksMarker, { force: true });
  plainClone(join(base, "control-hook-" + counter++));
  assert.ok(await exists(hooksMarker), "control: the global post-checkout hook runs under plain git, so this test can fail");
  await rm(hooksMarker);
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent));
  assert.equal((await main.settle(pid, reply.body.id)).clone.state, "cloned");
  assert.ok(await exists(join(parent, "app", ".git")));
  assert.equal(await exists(hooksMarker), false, "the hook did not run");
});

ac("AC40: a submodule folder stays empty and an LFS file stays a pointer", async () => {
  await rm(lfsMarker, { force: true });
  plainClone(join(base, "control-lfs-" + counter++));
  assert.ok(await exists(lfsMarker), "control: the user's smudge filter runs under plain git, so this test can fail");
  await rm(lfsMarker);
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent));
  assert.equal((await main.settle(pid, reply.body.id)).clone.state, "cloned");
  const target = join(parent, "app");
  assert.equal((await lstat(join(target, "vendor", "sub"))).isDirectory(), true, "the submodule folder exists");
  assert.deepEqual(await names(join(target, "vendor", "sub")), [], "and is empty");
  assert.equal(await exists(join(target, ".git", "modules")), false, "no submodule was fetched");
  assert.match(await readFile(join(target, "assets", "big.bin"), "utf8"), /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize 12345\n$/, "still the pointer");
  assert.equal(await exists(lfsMarker), false, "the smudge filter did not run");
});

ac("AC41: no git call is a push, and ssh only reads", async () => {
  await clearLogs();
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent));
  await main.settle(pid, reply.body.id);
  const calls = await gits();
  assert.ok(calls.length >= 3);
  for (const call of calls) {
    assert.notEqual(subcommand(call.argv), "push");
    assert.ok(!call.argv.some((a) => /^(push|send-pack|receive-pack)$/.test(a)), call.argv.join(" "));
  }
  for (const call of await ssh()) assert.ok(!/receive-pack/.test(call.argv.join(" ")), "ssh asked for a write: " + call.argv.join(" "));
});

// ================================================================ existing projects (AC42, AC43)

ac("AC42: a hand-made repository is listed and added as before, and no git process starts", async () => {
  const hand = join(base, "hand-made-" + counter++);
  await mkdir(hand);
  const r = await (await rig("hand")).start((db) => {
    const project = createProject(db, { name: "Old project" });
    createRepository(db, project.id, { name: "old", location: hand });
  });
  await clearLogs();
  const projects = (await r.call("GET", "/projects")).body as Array<{ id: string; name: string }>;
  const pid = projects.find((p) => p.name === "Old project")!.id;
  const rows = await r.repositories(pid);
  assert.equal(rows.length, 1);
  // TB-095: a local repository with an absolute folder also carries its `setup` view (state none here).
  assert.deepEqual(Object.keys(rows[0]).sort(), ["defaultBranch", "id", "location", "name", "projectId", "protectedBranches", "setup"].sort(), "the old shape plus setup, no clone key");
  assert.equal(rows[0].setup.state, "none");
  assert.equal(rows[0].location, hand);
  const added = await r.call("POST", `/projects/${pid}/repositories`, { name: "added", location: hand + "-2" });
  assert.equal(added.status, 201, added.text);
  assert.ok(!("clone" in added.body));
  assert.ok(!("clone" in (await r.repositories(pid)).find((x) => x.name === "added")));
  const tables = dump(r).tables;
  assert.ok((tables.repository_clones ?? 0) === 0, "no clone row");
  assert.deepEqual(await readLogs(), [], "no git, ssh or other process started");
});

ac("AC43: deleting a cloned repository keeps the folder and its files; a running clone refuses deletion", async () => {
  const { pid, parent } = await setup();
  const reply = await main.clone(pid, request(parent));
  await main.settle(pid, reply.body.id);
  const del = await main.call("DELETE", `/repositories/${reply.body.id}`);
  assert.ok([200, 204].includes(del.status), del.text);
  assert.deepEqual(await main.repositories(pid), []);
  assert.equal(await readFile(join(parent, "app", "README.md"), "utf8"), "# app\n", "the folder and files stay");
  assert.ok(await exists(join(parent, "app", ".git")));
  // While a clone runs: the repository and the project are busy.
  const run = await held("hold.test");
  const busy = await main.call("DELETE", `/repositories/${run.id}`);
  assert.deepEqual([busy.status, busy.body], [409, { error: "repository-busy" }]);
  const project = await main.call("DELETE", `/projects/${run.pid}`);
  assert.deepEqual([project.status, project.body.error], [400, "project-busy"]);
  await main.call("POST", `/repositories/${run.id}/clone/cancel`);
  await main.settle(run.pid, run.id);
});

// ================================================================ the folder picker route (server side of AC44, AC45)

ac("AC44: the folder picker answers 404 in a plain browser, where there is no desktop shell", async () => {
  const reply = await main.call("POST", "/folder-picker", {});
  assert.deepEqual([reply.status, reply.body], [404, { error: "not-found" }]);
});

ac("AC44: with the desktop shell the picker asks the shell, returns the chosen path, and null when cancelled", async () => {
  const r = await (await rig("picker", { ipc: true })).start();
  assert.equal((await r.call("GET", "/git-setup")).body.folderPicker, true);
  const asked = (id?: number) => until("a pick-folder message", () => r.messages.find((m) => m.type === "pick-folder" && (id === undefined || m.id === id)));
  const answer = (message: Record<string, unknown>) => r.child!.send(message);
  const seen = () => r.messages.filter((m) => m.type === "pick-folder").length;

  const first = r.call("POST", "/folder-picker", {});
  const one = await asked();
  answer({ type: "picked-folder", id: one.id, path: join(base, "parents") });
  assert.deepEqual((await first).body, { path: join(base, "parents") });

  const cancelled = r.call("POST", "/folder-picker", {});
  const two = await until("a second pick-folder", () => r.messages.filter((m) => m.type === "pick-folder")[1]);
  answer({ type: "picked-folder", id: two.id, path: null });
  assert.deepEqual((await cancelled).body, { path: null });

  // One dialog at a time; an answer for another id is ignored; a path that is not absolute is not trusted.
  const third = r.call("POST", "/folder-picker", {});
  const pending = await until("a third pick-folder", () => r.messages.filter((m) => m.type === "pick-folder")[2]);
  const busy = await r.call("POST", "/folder-picker", {});
  assert.deepEqual([busy.status, busy.body], [409, { error: "picker-busy" }]);
  assert.equal(seen(), 3, "the refused call did not open another dialog");
  answer({ type: "picked-folder", id: Number(pending.id) + 100, path: join(base, "parents") });
  answer({ type: "picked-folder", id: pending.id, path: "relative/folder" });
  assert.deepEqual((await third).body, { path: null }, "a relative path becomes null");
});

// ================================================================ TB-043: the fast-forward update
// A clone Test Bench made follows its default branch: at app start and before each run of a suite that uses it. New
// commits reach the clone by pushing to its bare repository with real git. A run is the way to see the update: the
// fake runner (node_modules/vitest/vitest.mjs, committed in the fixture) records what it found in the folder.
// Criterion numbers are TB-043's. Not covered here: AC23 and the texts of AC4-AC6, AC8-AC11 (the screen: apps/web).
// Switches for the fake tools: `flag-git-broken` and `flag-ssh-broken` (their version call fails: not found),
// `flag-ssh-mode` (what switch.test answers).

const UPDATED = ["up-to-date", "update-skipped", "update-failed"];
// AC17: the subcommands an update must never run (`merge` is allowed only with --ff-only).
const FORBIDDEN = ["push", "send-pack", "reset", "rebase", "clean", "stash", "checkout", "switch", "restore", "pull", "commit", "add", "cherry-pick", "revert", "am", "apply", "gc", "prune"];
const flag = (name: string) => join(base, "flag-" + name);
const suiteOut = () => join(base, "suite-out");

async function withFlag<T>(name: string, content: string, work: () => Promise<T>): Promise<T> {
  await writeFile(flag(name), content);
  try {
    return await work();
  } finally {
    await rm(flag(name), { force: true });
  }
}

/** What the fake runner does in the folder it runs in: records the files it can read and its environment's names. */
const runnerScript = () => `import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const read = (file) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
mkdirSync(${JSON.stringify(suiteOut())}, { recursive: true });
appendFileSync(join(${JSON.stringify(suiteOut())}, read("NAME")), JSON.stringify({ version: read("VERSION"), added: read("added.txt"), env: Object.keys(process.env) }) + "\\n");
process.exit(0);
`;

interface Remote {
  name: string;
  work: string;
  at(host: string): string;
  /** Writes (null: deletes) files, commits and pushes to the bare repository; returns the new tip. `staged` runs after `git add`. */
  push(files: Record<string, string | null>, message?: string, staged?: () => void): Promise<string>;
}

let remoteCount = 0;
function remoteOf(name: string, work: string): Remote {
  return {
    name,
    work,
    at: (host) => `git@${host}:group/${name}.git`,
    async push(files, message = "update", staged) {
      for (const [file, content] of Object.entries(files)) {
        if (content === null) await rm(join(work, file), { force: true });
        else {
          await mkdir(join(work, file, ".."), { recursive: true });
          await writeFile(join(work, file), content);
        }
      }
      git(work, "add", "-A");
      staged?.();
      git(work, "commit", "-q", "-m", message);
      git(work, "push", "-q", bare(name), "main");
      return head(name);
    },
  };
}

/** A fresh bare repository on `main` with a few tracked files; with `runner` also the fake test runner. */
async function remoteRepo(options: { runner?: boolean } = {}): Promise<Remote> {
  const name = "upd-" + remoteCount++;
  const script = `node -e "require('fs').writeFileSync('${fwd(installMarker)}','x')"`;
  const files: Record<string, string> = {
    "README.md": "# " + name + "\n",
    "VERSION": "1\n",
    "NAME": name,
    "notes.txt": "notes\n",
    "package.json": JSON.stringify({ name, version: "1.0.0", scripts: { postinstall: script, prepare: script } }),
    "package-lock.json": "{}\n",
  };
  if (options.runner !== false) files["node_modules/vitest/vitest.mjs"] = runnerScript();
  const work = await workTree(name, "main", files);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "first");
  git(base, "clone", "-q", "--bare", work, bare(name));
  return remoteOf(name, work);
}

/** A bare repository like `app` (a submodule and an LFS pointer file), with its own work tree to push from. */
async function remoteWithSubmoduleAndLfs(): Promise<Remote> {
  const name = "upd-" + remoteCount++;
  const work = join(base, "work", name);
  git(base, "clone", "-q", join(base, "work", "app"), work);
  git(base, "clone", "-q", "--bare", work, bare(name));
  await writeFile(join(work, "NAME"), name);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "name");
  git(work, "push", "-q", bare(name), "main");
  return remoteOf(name, work);
}

interface Cloned {
  r: Rig;
  pid: string;
  id: string;
  parent: string;
  dir: string;
  remote: Remote;
  suite?: string;
}

/** Clones `remote` through the API (host: the one named in the typed address) and waits for `cloned`. */
async function clonedRepo(r: Rig, remote: Remote, host = "ok.test"): Promise<Cloned> {
  const { pid, parent } = await setup(r);
  const reply = await r.clone(pid, request(parent, { url: remote.at(host) }));
  assert.equal(reply.status, 201, reply.text);
  const row = await r.settle(pid, reply.body.id);
  assert.equal(row.clone.state, "cloned", JSON.stringify(row.clone));
  return { r, pid, id: reply.body.id, parent, dir: join(parent, remote.name), remote };
}

const rowOf = async (c: Cloned) => (await c.r.repositories(c.pid)).find((x) => x.id === c.id);
const headOf = (c: Cloned) => git(c.dir, "rev-parse", "HEAD");

/** Queues a run of a vitest suite on the clone; returns its id. */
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

const runOn = async (c: Cloned) => runEnded(c, await startRun(c));

/** One line per run of the fake runner in the clone's folder. */
async function suiteLines(c: Cloned): Promise<Array<{ version: string | null; added: string | null; env: string[] }>> {
  return (await readFile(join(suiteOut(), c.remote.name), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** Path to content hash of every file in `dir`; `git: false` leaves `.git` out; `mtimes` adds the modification times. */
async function tree(dir: string, options: { git?: boolean; mtimes?: boolean } = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const rel = relative(dir, path);
    if (options.git === false && (rel === ".git" || rel.startsWith(".git" + sep))) continue;
    out[rel] = createHash("sha1").update(await readFile(path)).digest("hex") + (options.mtimes ? ":" + (await lstat(path)).mtimeMs : "");
  }
  return out;
}

/** HEAD, local branches and the files of the work tree: what an update that skips or fails must leave as it was. */
async function folderState(c: Cloned) {
  return { head: headOf(c), heads: git(c.dir, "for-each-ref", "refs/heads"), files: await tree(c.dir, { git: false }) };
}

const updateCalls = async () => (await gits()).filter((call) => subcommand(call.argv) !== "--version");
const kindsOf = async () => (await gits()).map((call) => subcommand(call.argv));

/** A run's `code` after an update that did not take: the folder's own commit and branch, and the reason. */
function skippedCode(c: Cloned, reason: string, branch: string | null, host = "ok.test", commit = headOf(c)) {
  return { phase: "ready", commit: commit.slice(0, 12), updateReason: reason, dependenciesReason: null, local: { host, branch, defaultBranch: "main" } };
}

// ---------------------------------------------------------------- update (AC1-AC3)

ac("TB-043 AC1: at app start a clone on its default branch, behind GitLab, is fast-forwarded and shows the new commit and updatedAt", async () => {
  const r = await (await rig("up-start", { restartable: true })).start();
  const remote = await remoteRepo();
  const c = await clonedRepo(r, remote);
  const first = await rowOf(c);
  await r.terminate();
  const tip = await remote.push({ "added.txt": "new\n", VERSION: "2\n" });
  await clearLogs();
  await r.start();
  const row = await r.settle(c.pid, c.id, UPDATED);
  assert.deepEqual([row.clone.state, row.clone.reason], ["up-to-date", null], JSON.stringify(row.clone));
  assert.equal(row.clone.commit, tip.slice(0, 12), "the repository shows the new commit");
  assert.notEqual(row.clone.commit, first.clone.commit);
  assert.ok(row.clone.updatedAt > first.clone.updatedAt, `updatedAt moved on: ${first.clone.updatedAt} -> ${row.clone.updatedAt}`);
  assert.equal(row.clone.checkedOutBranch, "main");
  assert.equal(headOf(c), tip, "the folder is at the tip");
  assert.equal(await readFile(join(c.dir, "added.txt"), "utf8"), "new\n");
  assert.equal(await readFile(join(c.dir, "VERSION"), "utf8"), "2\n");
  assert.ok((await kindsOf()).includes("fetch"), "it fetched");
});

ac("TB-043 AC2: a run of a suite on the clone waits for the update, runs on the new code and records the commit it used", async () => {
  await rm(installMarker, { force: true });
  const remote = await remoteRepo();
  const c = await clonedRepo(main, remote);
  const tip = await remote.push({ "added.txt": "new\n", VERSION: "2\n" });
  const run = await runOn(c);
  assert.notEqual(run.errorCode, "repository-not-ready");
  const lines = await suiteLines(c);
  assert.equal(lines.length, 1, "the suite's command ran once");
  assert.deepEqual([lines[0]!.version, lines[0]!.added], ["2\n", "new\n"], "the command found the new commit's files: the update ended before it started");
  assert.deepEqual(run.code, { phase: "ready", commit: tip.slice(0, 12), updateReason: null, dependenciesReason: null, local: { host: "ok.test", branch: "main", defaultBranch: "main" } });
  const row = await rowOf(c);
  assert.deepEqual([row.clone.state, row.clone.commit], ["up-to-date", tip.slice(0, 12)]);
  const listed = (await main.call("GET", `/runs?suiteId=${c.suite}`)).body.items.find((item: any) => item.id === run.id);
  assert.deepEqual(listed?.code, run.code, "the run list carries the code too");
  assert.equal(await exists(installMarker), false, "no script ran");
});

ac("TB-043 AC3: a clone already at the tip is left as it is (no file changes), and a restart turns cloned into up-to-date", async () => {
  const r = await (await rig("up-same", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo());
  const files = await tree(c.dir, { git: false, mtimes: true });
  const tip = headOf(c);
  await r.terminate();
  await clearLogs();
  await r.start();
  const row = await r.settle(c.pid, c.id, UPDATED);
  assert.deepEqual([row.clone.state, row.clone.reason, row.clone.commit], ["up-to-date", null, tip.slice(0, 12)], JSON.stringify(row.clone));
  assert.deepEqual(await tree(c.dir, { git: false, mtimes: true }), files, "no file changed, not even its modification time");
  assert.equal(headOf(c), tip);
  const kinds = await kindsOf();
  assert.ok(kinds.includes("fetch"), "it asked GitLab");
  assert.ok(!kinds.includes("merge"), "and merged nothing");
});

// ---------------------------------------------------------------- skipped (AC4-AC6)

ac("TB-043 AC4: tracked changes (modified, staged, deleted) leave the folder and its refs untouched with reason local-changes, and no fetch", async () => {
  const cases: Array<[string, (c: Cloned) => Promise<void>]> = [
    ["modified", (c) => writeFile(join(c.dir, "README.md"), "mine\n")],
    ["staged", async (c) => {
      await writeFile(join(c.dir, "README.md"), "staged\n");
      git(c.dir, "add", "README.md");
    }],
    ["deleted", (c) => rm(join(c.dir, "notes.txt"))],
    ["staged deletion", async (c) => void git(c.dir, "rm", "-q", "notes.txt")],
  ];
  for (const [label, change] of cases) {
    const c = await clonedRepo(main, await remoteRepo());
    await c.remote.push({ "added.txt": "new\n" });
    await change(c);
    const before = await tree(c.dir);
    const tip = headOf(c);
    await clearLogs();
    const run = await runOn(c);
    const row = await rowOf(c);
    assert.deepEqual([row.clone.state, row.clone.reason], ["update-skipped", "local-changes"], label + " " + JSON.stringify(row.clone));
    assert.equal(row.clone.commit, tip.slice(0, 12), label);
    assert.deepEqual(await tree(c.dir), before, label + ": no file and no ref changed (HEAD, refs, index, work tree)");
    const kinds = await kindsOf();
    for (const kind of ["fetch", "merge"]) assert.ok(!kinds.includes(kind), `${label}: no ${kind} after the check`);
    assert.equal(run.code.updateReason, "local-changes", label);
  }
});

ac("TB-043 AC4: an untracked file does not count, unless the fast-forward would overwrite it", async () => {
  // Not in the way: the update goes through and the file stays.
  const free = await clonedRepo(main, await remoteRepo());
  await writeFile(join(free.dir, "scratch.txt"), "mine\n");
  const tip = await free.remote.push({ "added.txt": "new\n" });
  await runOn(free);
  const row = await rowOf(free);
  assert.deepEqual([row.clone.state, row.clone.commit], ["up-to-date", tip.slice(0, 12)], JSON.stringify(row.clone));
  assert.equal(await readFile(join(free.dir, "scratch.txt"), "utf8"), "mine\n");
  assert.equal(await readFile(join(free.dir, "added.txt"), "utf8"), "new\n");
  // In the way: nothing is overwritten, reason local-changes.
  const blocked = await clonedRepo(main, await remoteRepo());
  await writeFile(join(blocked.dir, "added.txt"), "my own\n");
  await blocked.remote.push({ "added.txt": "theirs\n" });
  const before = await folderState(blocked);
  await runOn(blocked);
  const stuck = await rowOf(blocked);
  assert.deepEqual([stuck.clone.state, stuck.clone.reason], ["update-skipped", "local-changes"], JSON.stringify(stuck.clone));
  assert.deepEqual(await folderState(blocked), before, "the untracked file kept its content, HEAD and branches unchanged");
  assert.equal(await readFile(join(blocked.dir, "added.txt"), "utf8"), "my own\n");
});

ac("TB-043 AC5: another branch (or a detached HEAD) is left as it is with reason other-branch, and no fetch", async () => {
  for (const [label, change, branch] of [
    ["branch", (c: Cloned) => git(c.dir, "checkout", "-q", "-b", "feature"), "feature"],
    ["detached", (c: Cloned) => git(c.dir, "checkout", "-q", "--detach"), null],
  ] as const) {
    const c = await clonedRepo(main, await remoteRepo());
    await c.remote.push({ "added.txt": "new\n" });
    change(c);
    const before = await tree(c.dir);
    const tip = headOf(c);
    await clearLogs();
    const run = await runOn(c);
    const row = await rowOf(c);
    assert.deepEqual([row.clone.state, row.clone.reason, row.clone.checkedOutBranch], ["update-skipped", "other-branch", branch], label + " " + JSON.stringify(row.clone));
    assert.equal(row.clone.commit, tip.slice(0, 12));
    assert.deepEqual(await tree(c.dir), before, label + ": nothing changed");
    assert.ok(!(await kindsOf()).includes("fetch"), label + ": no fetch");
    assert.deepEqual(run.code, skippedCode(c, "other-branch", branch), label + ": the run names both branches' data");
  }
});

ac("TB-043 AC6: local commits that make a fast-forward impossible leave HEAD, branches and files as they were with reason not-fast-forward", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  await writeFile(join(c.dir, "local.txt"), "local work\n");
  git(c.dir, "add", "local.txt");
  git(c.dir, "commit", "-q", "-m", "local");
  await c.remote.push({ "added.txt": "new\n" });
  const before = await folderState(c);
  const run = await runOn(c);
  const row = await rowOf(c);
  assert.deepEqual([row.clone.state, row.clone.reason], ["update-skipped", "not-fast-forward"], JSON.stringify(row.clone));
  assert.deepEqual(await folderState(c), before, "HEAD, refs/heads and the files are unchanged");
  assert.equal(await exists(join(c.dir, "added.txt")), false);
  assert.equal(row.clone.commit, headOf(c).slice(0, 12));
  assert.deepEqual(run.code, skippedCode(c, "not-fast-forward", "main"));
  assert.ok(!(await kindsOf()).includes("merge"), "no merge was tried");
});

ac("TB-043 AC6: local commits ahead of GitLab (nothing new there) count as up to date and HEAD stays", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  await writeFile(join(c.dir, "local.txt"), "local work\n");
  git(c.dir, "add", "local.txt");
  git(c.dir, "commit", "-q", "-m", "local");
  const before = await folderState(c);
  const run = await runOn(c);
  const row = await rowOf(c);
  assert.deepEqual([row.clone.state, row.clone.reason], ["up-to-date", null], JSON.stringify(row.clone));
  assert.deepEqual(await folderState(c), before);
  assert.equal(row.clone.commit, headOf(c).slice(0, 12), "the commit shown is the local one");
  assert.deepEqual(run.code, { phase: "ready", commit: headOf(c).slice(0, 12), updateReason: null, dependenciesReason: null, local: { host: "ok.test", branch: "main", defaultBranch: "main" } });
});

// ---------------------------------------------------------------- the run goes on (AC7, AC8)

/** A run on a clone whose update does not take: it ran on the folder as it is, with reason, branch and commit. */
async function skippedOrFailed(label: string, prepare: (c: Cloned) => Promise<void> | void, reason: string, branch: string | null, host = "ok.test") {
  const c = await clonedRepo(main, await remoteRepo(), host === "ok.test" ? host : "switch.test");
  await c.remote.push({ "added.txt": "new\n", VERSION: "2\n" });
  await clearLogs();
  await prepare(c);
  const tip = headOf(c);
  const run = await runOn(c);
  assert.notEqual(run.errorCode, "repository-not-ready", label);
  const lines = await suiteLines(c);
  assert.equal(lines.length, 1, label + ": the suite's command ran");
  assert.deepEqual([lines[0]!.version, lines[0]!.added], ["1\n", null], label + ": on what is on disk");
  assert.deepEqual(run.code, skippedCode(c, reason, branch, host, tip), label + ": the warning's data");
  const row = await rowOf(c);
  assert.equal(row.clone.reason, reason, label);
  return { c, run, row };
}

ac("TB-043 AC7 and AC8: after a skipped or failed update the run starts on what is on disk and carries reason, branch and commit", async () => {
  await skippedOrFailed("local-changes", (c) => writeFile(join(c.dir, "README.md"), "mine\n"), "local-changes", "main");
  await skippedOrFailed("other-branch", (c) => void git(c.dir, "checkout", "-q", "-b", "feature"), "other-branch", "feature");
  await skippedOrFailed("detached", (c) => void git(c.dir, "checkout", "-q", "--detach"), "other-branch", null);
  await skippedOrFailed("not-fast-forward", async (c) => {
    await writeFile(join(c.dir, "local.txt"), "x\n");
    git(c.dir, "add", "local.txt");
    git(c.dir, "commit", "-q", "-m", "local");
  }, "not-fast-forward", "main");
  const failed = await skippedOrFailed("update-failed", () => writeFile(flag("ssh-mode"), "offline"), "network-failed", "main", "switch.test").finally(() => rm(flag("ssh-mode"), { force: true }));
  assert.equal(failed.row.clone.state, "update-failed");
  // The run page and the list read the same code.
  const got = await main.call("GET", "/runs/" + failed.run.id);
  assert.deepEqual(got.body.code, failed.run.code);
  const listed = (await main.call("GET", `/runs?suiteId=${failed.c.suite}`)).body.items.find((item: any) => item.id === failed.run.id);
  assert.deepEqual(listed?.code, failed.run.code);
});

// ---------------------------------------------------------------- failures (AC9-AC11)

ac("TB-043 AC9: a key not loaded, an unknown or changed host key, an unreachable host: update-failed with the TB-042 reason, nothing changes, no prompt, known_hosts untouched", async () => {
  for (const [mode, reason] of [["nokey", "ssh-key-missing"], ["unknown", "host-key-unknown"], ["changed", "host-key-changed"], ["offline", "network-failed"]] as const) {
    const c = await clonedRepo(main, await remoteRepo(), "switch.test");
    await c.remote.push({ "added.txt": "new\n" });
    const before = await folderState(c);
    const hosts = await knownHosts();
    await clearLogs();
    // A prompt would hang the fake ssh (nokey, unknown and changed wait when BatchMode is missing): the wait below would time out.
    const run = await withFlag("ssh-mode", mode, () => runOn(c));
    const row = await rowOf(c);
    assert.deepEqual([row.clone.state, row.clone.reason, row.clone.host], ["update-failed", reason, "switch.test"], JSON.stringify(row.clone));
    assert.deepEqual(await folderState(c), before, mode + ": nothing changed in the folder");
    assert.deepEqual(await knownHosts(), hosts, mode + ": known_hosts is untouched");
    assert.equal(run.code.updateReason, reason, mode);
    const sshCalls = await ssh();
    assert.ok(sshCalls.length >= 1 && sshCalls.every((call) => call.argv.join(" ").includes("BatchMode=yes")), mode + ": ssh ran with BatchMode");
    assert.ok(!(await kindsOf()).includes("merge"), mode + ": nothing merged");
  }
});

ac("TB-043 AC9: the update at app start fails the same way, the app starts and no clone is changed", async () => {
  const r = await (await rig("up-fail", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo(), "switch.test");
  await r.terminate();
  await c.remote.push({ "added.txt": "new\n" });
  const before = await folderState(c);
  await clearLogs();
  await withFlag("ssh-mode", "nokey", async () => {
    await r.start();
    const row = await r.settle(c.pid, c.id, UPDATED);
    assert.deepEqual([row.clone.state, row.clone.reason], ["update-failed", "ssh-key-missing"], JSON.stringify(row.clone));
  });
  assert.deepEqual(await folderState(c), before);
});

ac("TB-043 AC10: without git, or without ssh, an update fails with git-not-found or ssh-not-found and the run carries on, at a run and at app start", async () => {
  for (const [name, reason] of [["git-broken", "git-not-found"], ["ssh-broken", "ssh-not-found"]] as const) {
    const c = await clonedRepo(main, await remoteRepo());
    await c.remote.push({ "added.txt": "new\n" });
    const before = await folderState(c);
    const tip = headOf(c);
    const run = await withFlag(name, "x", () => runOn(c));
    const row = await rowOf(c);
    assert.deepEqual([row.clone.state, row.clone.reason], ["update-failed", reason], JSON.stringify(row.clone));
    assert.deepEqual(await folderState(c), before, reason);
    assert.equal((await suiteLines(c)).length, 1, reason + ": the run went on");
    assert.equal(run.code.updateReason, reason);
    assert.equal(run.code.commit, tip.slice(0, 12), "the last known commit");
  }
  // At app start: the server comes up, the clone shows the reason.
  const r = await (await rig("up-notfound", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo());
  for (const [name, reason] of [["git-broken", "git-not-found"], ["ssh-broken", "ssh-not-found"]] as const) {
    await r.terminate();
    await withFlag(name, "x", async () => {
      await r.start();
      const row = await until("the update at start to end with " + reason, async () => {
        const found = await rowOf(c);
        return found.clone.state === "update-failed" && found.clone.reason === reason && found;
      });
      assert.equal(row.clone.commit, headOf(c).slice(0, 12));
    });
  }
});

ac("TB-043 AC11: a repository whose folder is gone shows update-failed folder-missing, no folder is created, at a run and at app start", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  const tip = headOf(c);
  await rm(c.dir, { recursive: true });
  const run = await runOn(c);
  const row = await rowOf(c);
  assert.deepEqual([row.clone.state, row.clone.reason], ["update-failed", "folder-missing"], JSON.stringify(row.clone));
  assert.equal(await exists(c.dir), false, "no folder was created");
  assert.equal(run.code.updateReason, "folder-missing");
  assert.equal(run.code.commit, tip.slice(0, 12), "the last known commit");
  assert.notEqual(run.errorCode, "repository-not-ready");
  // At app start; the parent folder is still there and stays empty.
  const r = await (await rig("up-missing", { restartable: true })).start();
  const d = await clonedRepo(r, await remoteRepo());
  await r.terminate();
  await rm(d.dir, { recursive: true });
  await r.start();
  const gone = await r.settle(d.pid, d.id, UPDATED);
  assert.deepEqual([gone.clone.state, gone.clone.reason], ["update-failed", "folder-missing"], JSON.stringify(gone.clone));
  assert.deepEqual(await names(d.parent), [], "the parent holds nothing: no folder created");
});

// ---------------------------------------------------------------- serial, not ready, no install (AC12-AC14)

ac("TB-043 AC12: the update at app start and the update before a run arrive together and run one after the other", async () => {
  const r = await (await rig("up-queue", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo(), "lag.test");
  await r.terminate();
  await clearLogs();
  await r.start();
  // The start-up update is inside its (1.5 s) fetch: the run's update arrives now.
  await until("the update at start to open its connection", async () => (await readLogs()).some((e) => e.kind === "ssh" && e.host === "lag.test"));
  const run = await runEnded(c, await startRun(c));
  assert.equal(run.code.updateReason, null, JSON.stringify(run.code));
  assert.equal((await suiteLines(c)).length, 1);
  const events = (await readLogs())
    .filter((e) => e.host === "lag.test")
    .map((e) => ({ at: BigInt(/-(\d{24})-/.exec(e.file)![1]!), what: e.kind === "ssh" ? "start" : "end" }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map((e) => e.what);
  assert.ok(events.length >= 4, "two updates, two connections: " + events);
  assert.ok(events.every((what, i) => what === (i % 2 === 0 ? "start" : "end")), "never two connections at once: " + events);
});

ac("TB-043 AC13: a repository that is cloning, failed or cancelled refuses a run with 409 repository-not-ready and no update runs", async () => {
  const suiteOn = async (id: string, pid: string) => {
    const suite = await main.call("POST", `/projects/${pid}/suites`, { name: "S" + counter++, kind: "vitest", repositoryId: id });
    assert.equal(suite.status, 201, suite.text);
    return suite.body.id as string;
  };
  const refused = async (state: string, id: string, pid: string) => {
    const reply = await main.call("POST", `/suites/${await suiteOn(id, pid)}/runs`, {});
    assert.deepEqual([reply.status, reply.body], [409, { error: "repository-not-ready" }], state);
  };
  const noUpdate = async () => {
    const kinds = await kindsOf();
    for (const kind of ["fetch", "merge", "merge-base", "status"]) assert.ok(!kinds.includes(kind), "no update call: " + kind);
  };
  const cloning = await held("hold.test");
  await refused("cloning", cloning.id, cloning.pid);
  await main.call("POST", `/repositories/${cloning.id}/clone/cancel`);
  assert.equal((await main.settle(cloning.pid, cloning.id)).clone.state, "cancelled");
  await refused("cancelled", cloning.id, cloning.pid);
  await noUpdate();
  const failed = await sshFailure("nokey.test", "ssh-key-missing");
  await refused("failed", failed.row.id, failed.pid);
  await noUpdate();
});

ac("TB-043 AC14: with automatic setup off, an update that changes a lockfile and package.json runs no install command and no project script", async () => {
  await rm(installMarker, { force: true });
  const r = await (await rig("up-install", { restartable: true })).start();
  const remote = await remoteRepo({ runner: false });
  const c = await clonedRepo(r, remote);
  await r.terminate();
  const script = `node -e "require('fs').writeFileSync('${fwd(installMarker)}','x')"`;
  const tip = await remote.push({
    "package-lock.json": '{"lockfileVersion":3}\n',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "yarn.lock": "# yarn lockfile v1\n",
    "package.json": JSON.stringify({ name: remote.name, version: "2.0.0", scripts: { postinstall: script, prepare: script, preinstall: script } }),
  });
  await clearLogs();
  await r.start();
  const row = await r.settle(c.pid, c.id, UPDATED);
  assert.deepEqual([row.clone.state, row.clone.commit], ["up-to-date", tip.slice(0, 12)], JSON.stringify(row.clone));
  assert.equal(JSON.parse(await readFile(join(c.dir, "package.json"), "utf8")).version, "2.0.0", "the lockfile commit is in");
  assert.equal(await exists(installMarker), false, "no project script ran");
  assert.deepEqual((await names(c.dir)).filter((n) => /node_modules|\.pnpm|\.yarn|\.cache/.test(n)), [], "no dependency folder");
  assert.deepEqual((await readLogs()).filter((e) => e.kind === "tripwire"), [], "no npm, pnpm, yarn or npx started");
});

// ---------------------------------------------------------------- safety (AC15-AC17)

ac("TB-043 AC15: a hook in the user's own git configuration or in the clone does not run during the update", async () => {
  const globalHook = join(base, "hooks", "post-merge");
  const cloneMarker = join(base, "clone-hook-ran");
  const hook = (marker: string) => `#!/bin/sh\necho ran > "${fwd(marker)}"\n`;
  await writeFile(globalHook, hook(hooksMarker), { mode: 0o755 });
  try {
    // Controls: plain git runs both hooks on the same fast-forward, so this test can fail.
    const plain = (cwd: string, ...args: string[]) => execFileSync(realGit, args, { cwd, env: { PATH: process.env.PATH ?? "", HOME: home, ...systemEnv(), GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "ignore", "pipe"] });
    const control = await remoteRepo();
    const own = join(base, "control-update-" + counter++);
    plain(base, "clone", "-q", bare(control.name), own);
    await writeFile(join(own, ".git", "hooks", "post-merge"), hook(cloneMarker), { mode: 0o755 });
    await rm(hooksMarker, { force: true });
    await control.push({ "added.txt": "new\n" });
    plain(own, "fetch", "-q");
    plain(own, "merge", "-q", "--ff-only", "origin/main");
    assert.ok(await exists(hooksMarker), "control: the global post-merge hook runs under plain git");
    await rm(hooksMarker);
    await control.push({ "added2.txt": "new\n" });
    plain(own, "fetch", "-q");
    plain(own, "-c", "core.hooksPath=" + fwd(join(own, ".git", "hooks")), "merge", "-q", "--ff-only", "origin/main");
    assert.ok(await exists(cloneMarker), "control: the clone's own hook runs under plain git");
    await rm(cloneMarker);
    // The update.
    const remote = await remoteRepo();
    const c = await clonedRepo(main, remote);
    await writeFile(join(c.dir, ".git", "hooks", "post-merge"), hook(cloneMarker), { mode: 0o755 });
    await rm(hooksMarker, { force: true });
    const tip = await remote.push({ "added.txt": "new\n" });
    await runOn(c);
    const row = await rowOf(c);
    assert.deepEqual([row.clone.state, row.clone.commit], ["up-to-date", tip.slice(0, 12)], "the fast-forward happened: " + JSON.stringify(row.clone));
    assert.equal(await readFile(join(c.dir, "added.txt"), "utf8"), "new\n");
    assert.equal(await exists(hooksMarker), false, "the global hook did not run");
    assert.equal(await exists(cloneMarker), false, "the clone's hook did not run");
  } finally {
    await rm(globalHook, { force: true });
  }
});

ac("TB-043 AC16: after an update a submodule folder is unchanged and an LFS file is still a pointer", async () => {
  const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "ab".repeat(32) + "\nsize 777\n";
  // Control: plain git runs the user's smudge filter when the incoming commit changes the LFS file.
  const control = await remoteWithSubmoduleAndLfs();
  const own = join(base, "control-lfs-update-" + counter++);
  const plain = (cwd: string, ...args: string[]) => execFileSync(realGit, args, { cwd, env: { PATH: process.env.PATH ?? "", HOME: home, ...systemEnv(), GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "ignore", "pipe"] });
  plain(base, "clone", "-q", bare(control.name), own);
  await rm(lfsMarker, { force: true });
  await control.push({ "assets/big.bin": pointer });
  plain(own, "fetch", "-q");
  // The user's filter has a smudge and `required` but no clean command: git would refuse to look at the file, so the control gives it one.
  plain(own, "-c", "filter.lfs.clean=cat", "merge", "-q", "--ff-only", "origin/main");
  assert.ok(await exists(lfsMarker), "control: the user's smudge filter runs under plain git, so this test can fail");
  await rm(lfsMarker);

  const remote = await remoteWithSubmoduleAndLfs();
  const c = await clonedRepo(main, remote);
  assert.deepEqual(await names(join(c.dir, "vendor", "sub")), [], "the submodule folder starts empty");
  // The incoming commit changes the LFS pointer and moves the submodule to another commit.
  const sub = join(base, "work", "sub");
  await writeFile(join(sub, "inner.txt"), "inner 2\n");
  git(sub, "commit", "-q", "-a", "-m", "inner 2");
  const subTip = git(sub, "rev-parse", "HEAD");
  const tip = await remote.push({ "assets/big.bin": pointer }, "lfs and submodule", () => git(remote.work, "update-index", "--cacheinfo", `160000,${subTip},vendor/sub`));
  assert.equal(git(remote.work, "ls-tree", "HEAD", "vendor/sub").split(/\s+/)[2], subTip, "the incoming commit moves the submodule");
  await runOn(c);
  const row = await rowOf(c);
  assert.deepEqual([row.clone.state, row.clone.commit], ["up-to-date", tip.slice(0, 12)], JSON.stringify(row.clone));
  assert.equal(await readFile(join(c.dir, "assets", "big.bin"), "utf8"), pointer, "still the pointer, not content");
  assert.equal(await exists(lfsMarker), false, "the smudge filter did not run");
  assert.deepEqual(await names(join(c.dir, "vendor", "sub")), [], "the submodule folder is unchanged");
  assert.equal(await exists(join(c.dir, ".git", "modules")), false, "no submodule was fetched");
});

ac("TB-043 AC17: no git call of an update is a push, reset, rebase, clean, stash or checkout; every merge is --ff-only", async () => {
  await clearLogs();
  const made: Cloned[] = [];
  // A fast-forward, an up-to-date clone, another branch, local changes, diverged and ahead.
  const ff = await clonedRepo(main, await remoteRepo());
  await ff.remote.push({ "added.txt": "new\n" });
  made.push(ff, await clonedRepo(main, await remoteRepo()));
  const branch = await clonedRepo(main, await remoteRepo());
  git(branch.dir, "checkout", "-q", "-b", "feature");
  const dirty = await clonedRepo(main, await remoteRepo());
  await writeFile(join(dirty.dir, "README.md"), "mine\n");
  const diverged = await clonedRepo(main, await remoteRepo());
  await writeFile(join(diverged.dir, "local.txt"), "x\n");
  git(diverged.dir, "add", "local.txt");
  git(diverged.dir, "commit", "-q", "-m", "local");
  await diverged.remote.push({ "added.txt": "new\n" });
  made.push(branch, dirty, diverged);
  await clearLogs();
  for (const c of made) await runOn(c);
  const calls = await updateCalls();
  const kinds = new Set(calls.map((call) => subcommand(call.argv)));
  for (const kind of ["fetch", "merge", "status", "rev-parse"]) assert.ok(kinds.has(kind), kind + " did not run, the sweep proves little");
  for (const call of calls) {
    const kind = subcommand(call.argv);
    assert.ok(!FORBIDDEN.includes(kind), "forbidden git call: " + call.argv.join(" "));
    assert.ok(!call.argv.some((arg) => /^(push|send-pack|receive-pack)$/.test(arg)), call.argv.join(" "));
    if (kind === "merge") assert.ok(call.argv.includes("--ff-only"), "a merge without --ff-only: " + call.argv.join(" "));
    const given = call.argv.filter((_, i) => call.argv[i - 1] === "-c");
    for (const setting of [`core.hooksPath=${devNull}`, "core.fsmonitor=false", "protocol.allow=never", "protocol.ssh.allow=always", "submodule.recurse=false", "filter.lfs.smudge=", "credential.helper="]) assert.ok(given.includes(setting), `${setting} missing from ${kind}`);
  }
  for (const call of await ssh()) assert.ok(!/receive-pack/.test(call.argv.join(" ")), "ssh asked for a write");
});

// ---------------------------------------------------------------- no credential in Test Bench (AC18-AC20)

ac("TB-043 AC18: an update runs only git (and the two version checks) with the known environment, and no credential tool", async () => {
  const c = await clonedRepo(main, await remoteRepo());
  await c.remote.push({ "added.txt": "new\n" });
  await clearLogs();
  await runOn(c);
  const calls = withoutRunCommit(await gits());
  const kinds = new Set(calls.map((call) => subcommand(call.argv)));
  for (const kind of ["--version", "rev-parse", "status", "fetch", "merge"]) assert.ok(kinds.has(kind), kind + " did not run");
  for (const call of calls) {
    const kind = subcommand(call.argv);
    const keys = envKeys(call.env);
    if (kind === "--version") assert.deepEqual(keys, ["HOME", "PATH", "TMPDIR"], "probe environment");
    else if (kind === "config") assert.deepEqual(keys, CLONE_ENV_KEYS.filter((key) => key !== "GIT_SSH_COMMAND"), "config --get has no GIT_SSH_COMMAND");
    else if (kind === "status") assert.deepEqual(keys, [...CLONE_ENV_KEYS, "GIT_OPTIONAL_LOCKS"].sort(), "status: the clone environment and the lock switch");
    else assert.deepEqual(keys, CLONE_ENV_KEYS, kind);
    if (kind === "status") assert.equal(call.env.GIT_OPTIONAL_LOCKS, "0");
    if ("GIT_TERMINAL_PROMPT" in call.env) assert.equal(call.env.GIT_TERMINAL_PROMPT, "0");
    if (kind !== "--version") assert.equal(call.env.GIT_ALLOW_PROTOCOL, "ssh", kind + ": only ssh");
    if (kind !== "--version" && kind !== "config") assert.equal(call.env.GIT_SSH_COMMAND, "ssh -o Compression=no -o BatchMode=yes", "the user's own ssh command, then BatchMode");
  }
  const sshCalls = (await readLogs()).filter((e) => e.kind === "ssh");
  assert.ok(sshCalls.some((call) => call.argv.join(" ") === "-V"), "ssh -V");
  for (const call of sshCalls.filter((c2) => c2.host !== "version")) assert.match(call.argv.join(" "), /git-upload-pack '/, "ssh only reads");
  for (const call of [...calls, ...sshCalls]) {
    assert.ok(!("SSH_AUTH_SOCK" in call.env), "no agent socket without --ssh-auth-sock");
    for (const key of ["GITLAB_TOKEN", "GITHUB_TOKEN", "SSH_PASSPHRASE", "GIT_ASKPASS", "SSH_ASKPASS"]) assert.ok(!(key in call.env), key);
    for (const secret of CANARIES) assert.ok(!JSON.stringify(call.env).includes(secret), secret);
  }
  assert.deepEqual((await readLogs()).filter((e) => e.kind === "tripwire").map((e) => e.file), [], "no ssh-add, ssh-keygen, glab, credential helper, npm");
});

ac("TB-043 AC18: the agent socket reaches only the git children of an update (and their ssh), never a probe or the suite that follows", async () => {
  const sock = join(base, "agent-update.sock");
  const r = await (await rig("up-sock", { args: ["--ssh-auth-sock", sock] })).start();
  const remote = await remoteRepo();
  const c = await clonedRepo(r, remote);
  await remote.push({ "added.txt": "new\n" });
  await clearLogs();
  const run = await runOn(c);
  assert.equal(run.code.updateReason, null, JSON.stringify(run.code));
  const calls = withoutRunCommit(await gits());
  assert.ok(calls.some((call) => subcommand(call.argv) === "fetch"), "an update ran");
  for (const call of calls) {
    if (subcommand(call.argv) === "--version") assert.ok(!("SSH_AUTH_SOCK" in call.env), "the version probe gets no socket");
    else assert.equal(call.env.SSH_AUTH_SOCK, sock, subcommand(call.argv) + " gets the user's socket");
  }
  for (const call of await ssh()) assert.equal(call.env.SSH_AUTH_SOCK, sock, "ssh reads the agent through the socket");
  for (const call of (await readLogs()).filter((e) => e.kind === "ssh" && e.host === "version")) assert.ok(!("SSH_AUTH_SOCK" in call.env), "ssh -V gets no socket");
  assert.ok(!JSON.stringify(calls.map((call) => call.env)).includes(CANARY_SOCK), "the ambient socket never arrives");
  const [seen] = await suiteLines(c);
  assert.ok(seen && !seen.env.includes("SSH_AUTH_SOCK"), "the suite of the run gets no SSH_AUTH_SOCK: " + seen?.env);
  for (const key of ["GITLAB_TOKEN", "GITHUB_TOKEN", "SSH_PASSPHRASE"]) assert.ok(!seen!.env.includes(key), key);
  assert.ok(!r.output.includes(sock), "the socket path is not logged");
});

ac("TB-043 AC19: after updates (done, skipped, failed) the vault, secrets table and database hold no new credential", async () => {
  const before = dump(main);
  const done = await clonedRepo(main, await remoteRepo());
  await done.remote.push({ "added.txt": "new\n" });
  await runOn(done);
  const skipped = await clonedRepo(main, await remoteRepo());
  git(skipped.dir, "checkout", "-q", "-b", "feature");
  await runOn(skipped);
  const failed = await clonedRepo(main, await remoteRepo(), "switch.test");
  await withFlag("ssh-mode", "nokey", () => runOn(failed));
  const after = dump(main);
  assert.equal(after.tables.secrets, before.tables.secrets, "secrets table");
  assert.equal(after.tables.repository_git ?? 0, before.tables.repository_git ?? 0, "no hosted credential rows");
  assert.deepEqual(Object.keys(after.tables).filter((name) => !(name in before.tables)), [], "no new table");
  for (const secret of CANARIES) assert.ok(!after.text.includes(secret), "database holds " + secret);
  assert.ok(!/-----BEGIN [A-Z ]*PRIVATE KEY|glpat-/i.test(after.text), "nothing credential-like in the database");
  for (const file of await dataFiles(main.dataDir)) {
    const content = await readFile(file);
    for (const secret of CANARIES) assert.ok(!content.includes(secret), `${file} holds ${secret}`);
  }
});

ac("TB-043 AC20: responses, update audit entries and the server log hold no key, passphrase or password; the entry names repository, action and outcome", async () => {
  const outcomes: Array<{ c: Cloned; mode: string | null }> = [];
  for (const mode of [null, "nokey", "offline"]) {
    const c = await clonedRepo(main, await remoteRepo(), mode ? "switch.test" : "ok.test");
    if (mode === null) await c.remote.push({ "added.txt": "new\n" });
    const run = mode ? await withFlag("ssh-mode", mode, () => runOn(c)) : await runOn(c);
    assert.ok(run.status);
    outcomes.push({ c, mode });
  }
  const audit = main.sqlite((db) => db.prepare("SELECT action, target, detail FROM audit_log WHERE action = 'repository.update' ORDER BY id").all() as Array<{ action: string; target: string; detail: string }>);
  for (const { c, mode } of outcomes) {
    const row = await rowOf(c);
    const entries = audit.filter((a) => a.target === c.id).map((a) => JSON.parse(a.detail));
    assert.equal(entries.length, 1, "one update, one audit entry for " + c.remote.name);
    assert.equal(entries[0].repository, row.name);
    assert.ok(typeof entries[0].outcome === "string" && [row.clone.state, row.clone.reason].includes(entries[0].outcome), `the outcome (${entries[0].outcome}) names the result (${row.clone.state}/${row.clone.reason}) of ${mode}`);
  }
  const everything = [...main.seen, ...audit.map((a) => a.detail + a.target), main.output].join("\n");
  for (const secret of CANARIES) assert.ok(!everything.includes(secret), "found " + secret);
  assert.ok(!everything.includes("Permission denied"), "ssh's own text is never stored or echoed");
  assert.ok(!/"(token|password|privateKey|passphrase)"\s*:/i.test(everything), "no credential key in a response");
});

// ---------------------------------------------------------------- existing projects (AC21, AC22)

ac("TB-043 AC21: a hand-made repository starts no git process at app start or at a run, and its run is as before", async () => {
  const hand = join(base, "hand-update-" + counter++);
  git(base, "clone", "-q", bare("app"), hand);
  await mkdir(join(hand, "node_modules", "vitest"), { recursive: true });
  await writeFile(join(hand, "NAME"), "hand-made");
  await writeFile(join(hand, "node_modules", "vitest", "vitest.mjs"), runnerScript());
  let suiteId = "";
  await clearLogs();
  const r = await (await rig("up-hand")).start((db) => {
    const project = createProject(db, { name: "Hand-made update" });
    const repository = createRepository(db, project.id, { name: "hand", location: hand });
    suiteId = createSuite(db, project.id, { name: "Hand", kind: "vitest", repositoryId: repository.id }).id;
  });
  const started = await r.call("POST", `/suites/${suiteId}/runs`, {});
  assert.equal(started.status, 201, started.text);
  const run = await until("the hand-made run to end", async () => {
    const got = await r.call("GET", "/runs/" + started.body.id);
    return !["queued", "running"].includes(got.body.status) && got.body;
  }, 60_000);
  assert.ok(!run.code, "no code: nothing was updated");
  assert.equal((await readFile(join(suiteOut(), "hand-made"), "utf8")).split("\n").filter(Boolean).length, 1, "the suite's command ran");
  // TB-052: nothing but the run's own two read-only git calls for its test commit; no update, no ssh, no other process.
  assert.deepEqual(withoutRunCommit(await gits()), [], "no git beyond the run's test commit, at start or at the run");
  assert.equal((await readLogs()).length, 2, "no ssh or other process started");
  assert.equal(r.sqlite((db) => (db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'repository.update'").get() as { n: number }).n), 0, "no update entry");
});

ac("TB-043 AC22: a deleted repository is not updated at the next start and its folder stays", async () => {
  const r = await (await rig("up-deleted", { restartable: true })).start();
  const gone = await clonedRepo(r, await remoteRepo());
  const kept = await clonedRepo(r, await remoteRepo());
  await gone.remote.push({ "added.txt": "new\n" });
  await kept.remote.push({ "added.txt": "new\n" });
  const del = await r.call("DELETE", `/repositories/${gone.id}`);
  assert.ok([200, 204].includes(del.status), del.text);
  await r.terminate();
  await clearLogs();
  await r.start();
  // The other repository is the clock: when it is updated, the start-up updates are over.
  assert.equal((await r.settle(kept.pid, kept.id, UPDATED)).clone.state, "up-to-date");
  const calls = await gits();
  assert.ok(calls.some((call) => call.argv.some((arg) => arg.includes("/" + kept.remote.name + ".git"))), "the control repository was fetched");
  assert.ok(!calls.some((call) => call.argv.some((arg) => arg.includes("/" + gone.remote.name + ".git"))), "nothing touched the deleted repository");
  assert.equal(await readFile(join(gone.dir, "README.md"), "utf8"), "# " + gone.remote.name + "\n", "its folder and files stay");
  assert.ok(await exists(join(gone.dir, ".git")));
  assert.equal(await exists(join(gone.dir, "added.txt")), false, "and are as they were");
});

// ---------------------------------------------------------------- review findings

ac("TB-043 AC4: a file the tester ignores (.gitignore or .git/info/exclude) that the update would overwrite with a tracked file ends update-skipped local-changes and keeps its content", async () => {
  for (const via of [".gitignore", ".git/info/exclude"]) {
    const remote = await remoteRepo();
    if (via === ".gitignore") await remote.push({ ".gitignore": ".env\n" }, "ignore .env");
    const c = await clonedRepo(main, remote);
    if (via !== ".gitignore") await writeFile(join(c.dir, ".git", "info", "exclude"), ".env\n", { flag: "a" });
    await writeFile(join(c.dir, ".env"), "TOKEN=the testers own local value\n");
    assert.equal(git(c.dir, "status", "--porcelain"), "", via + ": the file is ignored, git status shows nothing");
    // Upstream now tracks a .env of its own (force-added: its own work tree ignores it too).
    await remote.push({ ".env": "TOKEN=upstream\n" }, "add .env", () => git(remote.work, "add", "-f", ".env"));
    const before = await folderState(c);
    await clearLogs();
    const run = await runOn(c);
    const row = await rowOf(c);
    assert.deepEqual([row.clone.state, row.clone.reason], ["update-skipped", "local-changes"], via + " " + JSON.stringify(row.clone));
    assert.equal(await readFile(join(c.dir, ".env"), "utf8"), "TOKEN=the testers own local value\n", via + ": the tester's file keeps its content");
    assert.deepEqual(await folderState(c), before, via + ": HEAD, branches and files unchanged");
    assert.deepEqual(run.code, skippedCode(c, "local-changes", "main"), via + ": the run's warning");
    assert.equal((await suiteLines(c)).length, 1, via + ": the run went on");
  }
});

ac("TB-043 AC20: an update that a hard kill interrupted writes exactly one repository.update audit entry with outcome interrupted after the restart", async () => {
  const r = await (await rig("up-kill", { restartable: true })).start();
  const c = await clonedRepo(r, await remoteRepo(), "hang.test");
  await r.terminate();
  await clearLogs();
  await writeFile(flag("hang"), "x");
  let heldPid = 0;
  try {
    await r.start();
    heldPid = Number(await until("the update at start to hold its fetch", () => readFile(join(logs, "held-hang.test"), "utf8").catch(() => "")));
    assert.equal((await rowOf(c)).clone.state, "updating");
    await r.kill();
    for (const entry of (await gits()).filter((call) => subcommand(call.argv) === "fetch")) killTree(Number(/-(\d+)\.json$/.exec(entry.file)![1]));
    try {
      process.kill(heldPid, "SIGKILL");
    } catch {
      // already gone
    }
  } finally {
    await rm(flag("hang"), { force: true });
  }
  await r.start();
  const row = await r.settle(c.pid, c.id, UPDATED);
  const entries = r.sqlite((db) => db.prepare("SELECT target, detail FROM audit_log WHERE action = 'repository.update' AND target = ? ORDER BY id").all(c.id) as Array<{ target: string; detail: string }>).map((entry) => JSON.parse(entry.detail));
  assert.equal(entries.filter((entry) => entry.outcome === "interrupted").length, 1, JSON.stringify(entries));
  assert.equal(entries[0].repository, row.name, "the entry names the repository");
  assert.deepEqual(entries.map((entry) => entry.outcome), ["interrupted", row.clone.state === "up-to-date" ? "up-to-date" : row.clone.reason], "the interrupted one, then the restart's own update: " + JSON.stringify(entries));
});

// ================================================================ TB-044: the release review's findings

ac("TB-044 B1: the status the shell reads counts a running clone and a running or waiting update, and says when a merge runs; a stop does not cut the merge off", async () => {
  const r = await (await rig("status", { restartable: true, ipc: true })).start();
  assert.deepEqual(await r.status(), { type: "status", runs: [], jobs: [], localGit: 0, merging: false }, "idle");

  // A clone that runs.
  await clearLogs();
  const first = await setup(r);
  const cloning = await r.clone(first.pid, request(first.parent, { url: "git@hold.test:group/app.git" }));
  assert.equal(cloning.status, 201, cloning.text);
  await until("hold.test to hold the clone", () => exists(join(logs, "held-hold.test")));
  const during = await r.status();
  assert.deepEqual([during.localGit, during.merging], [1, false], "one clone runs");
  await r.call("POST", `/repositories/${cloning.body.id}/clone/cancel`);
  assert.equal((await r.settle(first.pid, cloning.body.id)).clone.state, "cancelled");
  await until("the count to fall back to 0", async () => (await r.status()).localGit === 0);

  // An update that runs, and the update of a run that waits behind it in the same repository's queue.
  const slow = await clonedRepo(r, await remoteRepo(), "hang.test");
  await r.terminate();
  await clearLogs();
  await writeFile(flag("hang"), "x");
  let run = "";
  try {
    await r.start();
    await until("the update at start to hold its fetch", () => exists(join(logs, "held-hang.test")));
    const one = await r.status();
    assert.deepEqual([one.localGit, one.merging], [1, false], "one update runs; it is not a merge");
    run = await startRun(slow);
    await until("the run's update to wait behind it", async () => (await r.status()).localGit === 2);
  } finally {
    await release("hang.test");
    await rm(flag("hang"), { force: true });
  }
  await runEnded(slow, run);
  await until("the count to fall back to 0", async () => (await r.status()).localGit === 0);

  // A merge that runs: a stop waits for it. The shim holds the merge until `release-merge`.
  const remote = await remoteRepo();
  const merge = await clonedRepo(r, remote);
  await r.terminate();
  const tip = await remote.push({ "added.txt": "new\n", VERSION: "2\n" });
  await clearLogs();
  await writeFile(flag("merge-hold"), "x");
  let exited: Promise<number | null> | undefined;
  try {
    await r.start();
    await until("the merge to be held", () => exists(join(logs, "held-merge")));
    // The start also updates the first repository, side by side with the merge, and the status counts the work of every
    // repository. That update has no hold, but a loaded runner can still be in its git calls when the merge is held (CI read
    // [2, true] here). The row leaves `updating` in the same step that ends the queue entry, and it entered it when the
    // start queued the update, so this waits for exactly that one.
    await until("the update of the other repository at start to end", () => r.sqlite((db) => (db.prepare("SELECT state FROM repository_clones WHERE repository_id = ?").get(slow.id) as { state: string }).state !== "updating"));
    const merging = await r.status();
    assert.deepEqual([merging.localGit, merging.merging], [1, true], "a merge runs");
    const child = r.child!;
    exited = new Promise((done) => child.once("exit", done));
    child.send({ type: "shutdown" });
    // The stop is under way, the merge is not cut off: the server still answers and still says it merges.
    const stopping = await r.status();
    assert.equal(stopping.merging, true, "still merging while it stops");
    assert.equal(child.exitCode, null, "the server did not end under the merge");
    assert.equal(child.signalCode, null);
  } finally {
    await rm(flag("merge-hold"), { force: true });
    await release("merge");
  }
  assert.equal(await exited, 0, "the server ended by itself once the merge was done");
  r.child = null;
  // The outcome was recorded by the server that stopped, not by the next start's update.
  const recorded = r.sqlite((db) => db.prepare("SELECT state, reason, commit_id FROM repository_clones WHERE repository_id = ?").get(merge.id) as { state: string; reason: string | null; commit_id: string });
  assert.deepEqual([recorded.state, recorded.reason, recorded.commit_id], ["up-to-date", null, tip], "the merge finished and was recorded");
  assert.equal(headOf(merge), tip);
  assert.equal(await readFile(join(merge.dir, "added.txt"), "utf8"), "new\n");
  assert.equal(await exists(join(merge.dir, ".git", "index.lock")), false, "no half-finished checkout");
  assert.equal(git(merge.dir, "status", "--porcelain"), "");
}, 240_000);

ac("TB-044 B2: a branch the repository rule refuses answers 400 invalid-branch before any git process; one at the limit is accepted", async () => {
  const { pid, parent } = await setup();
  await clearLogs();
  for (const branch of ["feature+x", "tính-năng", "b".repeat(201), "a'b", "x=y", "é"]) {
    const reply = await main.clone(pid, request(parent, { branch }));
    assert.deepEqual([reply.status, reply.body], [400, { error: "invalid-branch", field: "branch" }], branch.slice(0, 20));
  }
  assert.deepEqual(await main.repositories(pid), [], "no row");
  assert.deepEqual(await names(parent), [], "nothing on disk");
  assert.deepEqual(await gits(), [], "refused before any git process, not even the version check");
  // At the limit and with the characters the rule allows: accepted; the branch is not on the remote, so it ends there.
  for (const branch of ["b".repeat(200), "release/1.2_rc-3"]) {
    const own = join(parent, "ok-" + counter++);
    await mkdir(own);
    const accepted = await main.clone(pid, request(own, { branch }));
    assert.equal(accepted.status, 201, branch.slice(0, 20) + " " + accepted.text);
    const row = await main.settle(pid, accepted.body.id);
    assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "branch-not-found"], branch.slice(0, 20));
  }
});

ac("TB-044 B2: with no branch entered, a remote default branch the repository rule refuses ends failed unsupported-branch with nothing written, never cloned with the default 'main'", async () => {
  for (const [label, branch] of [["plus", "feature+x"], ["accent", "tính-năng"]] as const) {
    const tree = await workTree(label, branch, { "a.txt": "x\n" });
    git(tree, "add", "-A");
    git(tree, "commit", "-q", "-m", "first");
    git(base, "clone", "-q", "--bare", tree, bare(label));
    for (const existing of [false, true]) {
      const { pid, parent } = await setup();
      if (existing) await mkdir(join(parent, label));
      const reply = await main.clone(pid, request(parent, { url: `git@ok.test:group/${label}.git` }));
      assert.equal(reply.status, 201, reply.text);
      const row = await main.settle(pid, reply.body.id);
      assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "unsupported-branch"], `${branch} ${JSON.stringify(row.clone)}`);
      assert.equal(row.clone.checkedOutBranch, null, "nothing was checked out");
      assert.deepEqual(await names(parent), existing ? [label] : [], branch + ": nothing written");
      if (existing) assert.deepEqual(await names(join(parent, label)), [], "the folder that was there is still empty");
    }
  }
  // A default branch the rule accepts still becomes the repository's own (AC26).
  const { pid, parent } = await setup();
  const ok = await main.settle(pid, (await main.clone(pid, request(parent, { url: "git@ok.test:group/trunk.git" }))).body.id);
  assert.deepEqual([ok.clone.state, ok.defaultBranch], ["cloned", "trunk"]);
});

ac("TB-044 B3: a folder made by hand where an interrupted clone had been is not removed at the next start; the one the job made is", async () => {
  const r = await (await rig("replaced", { restartable: true })).start();
  await clearLogs();
  const mine = await setup(r);
  const control = await setup(r);
  const one = await r.clone(mine.pid, request(mine.parent, { url: "git@hold.test:group/app.git" }));
  const two = await r.clone(control.pid, request(control.parent, { url: "git@hold2.test:group/app.git" }));
  assert.deepEqual([one.status, two.status], [201, 201]);
  await until("both clones to be held", async () => (await exists(join(logs, "held-hold.test"))) && (await exists(join(logs, "held-hold2.test"))));
  await r.kill();
  for (const entry of (await gits()).filter((c) => subcommand(c.argv) === "clone")) killTree(Number(/-(\d+)\.json$/.exec(entry.file)![1]));
  // While the app was down the user removed the half-made clone and cloned again by hand, into the same path.
  const target = join(mine.parent, "app");
  await rm(target, { recursive: true, maxRetries: 20, retryDelay: 100 });
  await mkdir(join(target, ".git"), { recursive: true });
  await writeFile(join(target, "mine.txt"), "the user's own clone");
  await r.start();
  for (const [id, pid] of [[one.body.id, mine.pid], [two.body.id, control.pid]] as const) {
    const row = (await r.repositories(pid)).find((x) => x.id === id);
    assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "interrupted"], JSON.stringify(row.clone));
  }
  if (birthtimes) await until("the folder the job made to be removed", async () => !(await exists(join(control.parent, "app"))));
  assert.deepEqual(await names(target), [".git", "mine.txt"], "the hand-made folder keeps everything");
});
