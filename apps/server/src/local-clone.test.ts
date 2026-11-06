import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, type StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapAdmin, createProject, createRepository, createSuite, openDb, prepareDataDir, type Db } from "@test-bench/core";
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

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const TOKEN = "clone-token-0123456789abcdef";
const COOKIE = "test_bench_session=" + TOKEN;
const POSIX = process.platform !== "win32";
// Canaries: none of them may reach a git or ssh child, a response, an audit entry, the log or the database.
const CANARY_TOKEN = "glpat-canary-clone-5e1f77aa90";
const CANARY_PASSPHRASE = "passphrase-canary-clone-33b7c2";
const CANARY_SOCK = "/canary/ambient-agent.sock";
const CANARY_KEY = "id_ed25519_canary_tb042";
const CANARY_FINGERPRINT = "SHA256:CANARYFINGERPRINT0042";
const CANARIES = [CANARY_TOKEN, CANARY_PASSPHRASE, CANARY_SOCK, CANARY_KEY, CANARY_FINGERPRINT, "BEGIN OPENSSH PRIVATE KEY"];
const HOOKS = ["--version", "config", "ls-remote", "clone", "rev-parse"];
const CLONE_ENV_KEYS = ["GIT_CEILING_DIRECTORIES", "GIT_SSH_COMMAND", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "PATH", "TMPDIR"];

let base = "";
let logs = "";
let remote = "";
let home = "";
let hooksMarker = "";
let lfsMarker = "";
let installMarker = "";
let realGit = "";
let counter = 0;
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

/** Records its argv and environment, then runs the real git. `broken`: `--version` fails, as a damaged install would. */
const gitShim = (broken: boolean) =>
  SHEBANG +
  `const fs = require("node:fs"), cp = require("node:child_process");
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(logs)} + "/git-" + process.hrtime.bigint().toString().padStart(24, "0") + "-" + process.pid + ".json", JSON.stringify({ kind: "git", argv, env: process.env }));
if (${broken} && argv[0] === "--version") process.exit(3);
const result = cp.spawnSync(${JSON.stringify(realGit)}, argv, { stdio: "inherit" });
process.exit(result.status ?? 1);
`;

/** A command Test Bench must never run (AC34): it leaves a file and fails. */
const tripwire = (name: string) =>
  SHEBANG +
  `require("node:fs").writeFileSync(${JSON.stringify(logs)} + "/tripwire-${name}-" + process.pid + ".json", JSON.stringify({ kind: "tripwire", argv: process.argv.slice(2), env: process.env }));
process.exit(1);
`;

/**
 * The fake ssh. Hosts: nokey, unknown, changed (these hang when BatchMode is missing, as a prompt would), offline, noaccess,
 * flaky (the clone's connection drops), slow (throttled pack), hold/hold2 (the clone's connection waits for
 * `release-<host>`), list (the ls-remote connection waits). Every other host serves the fixture repositories.
 */
const fakeSsh = () =>
  SHEBANG +
  `const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
const LOGS = ${JSON.stringify(logs)}, ROOT = ${JSON.stringify(remote)}, REAL = ${JSON.stringify(realGit)};
const argv = process.argv.slice(2);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const stamp = process.hrtime.bigint().toString().padStart(24, "0") + "-" + process.pid;
const record = (host) => fs.writeFileSync(path.join(LOGS, "ssh-" + stamp + "-" + host + ".json"), JSON.stringify({ kind: "ssh", host, argv, env: process.env }));
(async () => {
  if (argv.includes("-V")) {
    record("version");
    process.stderr.write("OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13 30 Jan 2024\\n");
    process.exit(0);
  }
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-")) i += ["-o", "-p", "-i", "-F", "-l", "-J", "-b", "-c", "-E", "-e", "-I", "-L", "-R", "-S", "-W", "-w"].includes(argv[i]) ? 2 : 1;
  const host = (argv[i] || "").replace(/^.*@/, "");
  const command = argv.slice(i + 1).join(" ");
  record(host);
  const count = fs.readdirSync(LOGS).filter((f) => f.startsWith("ssh-") && f.endsWith("-" + host + ".json")).length;
  const batch = argv.join(" ").includes("BatchMode=yes");
  const fail = (text, code) => { process.stderr.write(text); process.exit(code); };
  const needsBatch = () => { if (!batch) return new Promise(() => setInterval(() => {}, 1000)); };
  if (host === "nokey.test") { await needsBatch(); fail("debug1: Offering public key: /home/u/.ssh/${CANARY_KEY} ED25519 ${CANARY_FINGERPRINT} agent\\r\\ngit@nokey.test: Permission denied (publickey).\\r\\n", 255); }
  if (host === "unknown.test") { await needsBatch(); fail("No ED25519 host key is known for unknown.test and you have requested strict checking.\\r\\nHost key verification failed.\\r\\n", 255); }
  if (host === "changed.test") { await needsBatch(); fail("@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\\r\\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\\r\\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\\r\\nHost key verification failed.\\r\\n", 255); }
  if (host === "offline.test") fail("ssh: Could not resolve hostname offline.test: Name or service not known\\r\\n", 255);
  if (host === "noaccess.test") fail("ERROR: The project you were looking for could not be found or you don't have permission to view it.\\n\\n", 1);
  if (host === "flaky.test" && count === 2) fail("fatal: the remote end hung up unexpectedly\\n", 128);
  const gate = /^hold\\d*\\.test$/.test(host) ? 2 : host === "list.test" ? 1 : 0;
  if (gate && count === gate) {
    fs.writeFileSync(path.join(LOGS, "held-" + host), String(process.pid));
    while (!fs.existsSync(path.join(LOGS, "release-" + host))) await sleep(40);
  }
  const wanted = /git-upload-pack '([^']+)'/.exec(command);
  const dir = wanted && path.join(ROOT, wanted[1].replace(/^\\//, ""));
  if (!dir || !fs.existsSync(dir)) fail("fatal: '" + (wanted ? wanted[1] : command) + "' does not appear to be a git repository\\n", 128);
  const child = cp.spawn(REAL, ["upload-pack", dir], { stdio: ["inherit", "pipe", "inherit"] });
  for await (const chunk of child.stdout) {
    if (host !== "slow.test") { process.stdout.write(chunk); continue; }
    for (let at = 0; at < chunk.length; at += 16384) { process.stdout.write(chunk.subarray(at, at + 16384)); await sleep(100); }
  }
  await new Promise((done) => child.once("close", (code) => process.exit(code ?? 1)));
})();
`;

async function makeBin(dir: string, options: { git?: boolean | "broken"; ssh?: boolean } = {}): Promise<string> {
  await mkdir(dir, { recursive: true });
  const put = (name: string, source: string) => writeFile(join(dir, name), source, { mode: 0o755 });
  if (options.git !== false) await put("git", gitShim(options.git === "broken"));
  if (options.ssh !== false) await put("ssh", fakeSsh());
  for (const name of ["ssh-add", "ssh-keygen", "glab", "git-credential-test"]) await put(name, tripwire(name));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(realGit, args, {
    cwd,
    encoding: "utf8",
    // A clean build environment: the server's HOME config (hooks, filters) must not touch fixture building.
    env: { PATH: process.env.PATH ?? "", HOME: join(base, "build-home"), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" },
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
    "package.json": JSON.stringify({ name: "app", version: "1.0.0", scripts: { postinstall: `node -e "require('fs').writeFileSync('${installMarker}','x')"`, prepare: `node -e "require('fs').writeFileSync('${installMarker}','x')"` } }, null, 2),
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
const ssh = async () => (await readLogs()).filter((entry) => entry.kind === "ssh" && entry.host !== "version");
/** git's own subcommand: the first argument that is not a `-c name=value` pair. */
function subcommand(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-c") i++;
    else return argv[i]!;
  }
  return "";
}
// macOS adds this one to any process that links CoreFoundation; it is not Test Bench's.
const envKeys = (env: Record<string, string>) => Object.keys(env).filter((key) => key !== "__CF_USER_TEXT_ENCODING").sort();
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

  /** `seed` prepares the data directory before the server opens it. */
  async start(seed?: (db: Db) => void): Promise<this> {
    if (!this.dataDir) {
      this.dataDir = await prepareDataDir(join(base, "data-" + this.label));
      if (seed) {
        const db = openDb(this.dataDir);
        try {
          seed(db);
        } finally {
          db.close();
        }
      }
    }
    this.port = await freePort();
    const stdio: StdioOptions = [this.restartable ? "pipe" : "ignore", "pipe", "pipe", ...(this.ipc ? ["ipc" as const] : [])];
    const key = this.restartable ? "--passphrase-stdin" : "--insecure-memory-key";
    const child = spawn(process.execPath, [MAIN, "--port", String(this.port), "--data-dir", this.dataDir, key, "--insecure-token", TOKEN, ...this.args], {
      stdio,
      env: { PATH: this.path, HOME: home, TMPDIR: tmpdir(), GITLAB_TOKEN: CANARY_TOKEN, GITHUB_TOKEN: CANARY_TOKEN, SSH_PASSPHRASE: CANARY_PASSPHRASE, SSH_AUTH_SOCK: CANARY_SOCK, GIT_ASKPASS: "/canary/askpass", SSH_ASKPASS: "/canary/askpass" },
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

  /** SIGTERM: the server's own shutdown; resolves with its exit code. */
  async terminate(): Promise<number | null> {
    const child = this.child!;
    this.child = null;
    const ended = new Promise<number | null>((done) => child.once("exit", done));
    child.kill("SIGTERM");
    return ended;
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
  const path = options.full === false ? bin : [bin, "/usr/bin", "/bin"].join(delimiter);
  const made = new Rig(label, path, options.args, options.ipc);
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
  if (!POSIX) return;
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-clone-")));
  logs = join(base, "logs");
  remote = join(base, "remote");
  home = join(base, "home");
  hooksMarker = join(base, "hook-ran");
  lfsMarker = join(base, "lfs-smudge-ran");
  installMarker = join(base, "install-ran");
  const found = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "git")).find((candidate) => execFileSyncOk(candidate));
  assert.ok(found, "a real git is needed on PATH");
  realGit = found;
  await mkdir(logs, { recursive: true });
  await mkdir(join(base, "build-home"), { recursive: true });
  await mkdir(join(home, ".ssh"), { recursive: true });
  await mkdir(join(base, "hooks"), { recursive: true });
  await writeFile(join(home, ".ssh", "known_hosts"), "known.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKnownHostKeyForTheTestsOnly\n");
  // The user's own configuration: a global hook, an LFS filter that would write a marker, and a core.sshCommand of their own.
  await writeFile(join(base, "hooks", "post-checkout"), `#!/bin/sh\necho ran > "${hooksMarker}"\n`, { mode: 0o755 });
  await writeFile(
    join(home, ".gitconfig"),
    `[core]\n\thooksPath = ${join(base, "hooks")}\n\tsshCommand = ssh -o Compression=no\n[filter "lfs"]\n\tsmudge = "sh -c 'echo ran >> ${lfsMarker}; cat' --"\n\trequired = true\n`,
  );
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
  if (!POSIX) return;
  // A held ssh (a crash test's orphan) would wait for ever.
  for (const file of await readdir(logs).catch(() => [] as string[]))
    if (file.startsWith("held-"))
      try {
        process.kill(Number(await readFile(join(logs, file), "utf8")), "SIGKILL");
      } catch {
        // already gone
      }
  for (const child of children) child.kill("SIGKILL");
  await new Promise((done) => setTimeout(done, 200));
  await rm(base, { recursive: true, force: true });
});

/** `test` that skips on Windows (the shims are POSIX scripts); a clone can take a while on a loaded machine. */
const ac = (name: string, run: () => Promise<void>, timeout = 120_000) => test(name, { skip: !POSIX && "POSIX shims", timeout }, run);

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
  if (process.getuid?.() !== 0) {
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
  assert.deepEqual(await names(parent), ["a-file", ...(process.getuid?.() !== 0 ? ["locked"] : [])], "nothing created");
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
      await symlink(join(parent, "elsewhere"), path);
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
  await symlink(main.dataDir, link);
  const named = main.dataDir.split("/").pop()!;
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
  for (const entry of (await gits()).filter((c) => subcommand(c.argv) === "clone"))
    try {
      process.kill(-Number(/-(\d+)\.json$/.exec(entry.file)![1]), "SIGKILL");
    } catch {
      // already gone
    }
  for (const folder of [first.parent, second.parent]) assert.ok(await exists(join(folder, "app", ".git")), "the partial clone is on disk");
  await r.start();
  for (const [id, pid] of [[one.body.id, first.pid], [two.body.id, second.pid]] as const) {
    const row = (await r.repositories(pid)).find((x) => x.id === id);
    assert.deepEqual([row.clone.state, row.clone.reason], ["failed", "interrupted"], JSON.stringify(row.clone));
  }
  await until("the created folder to be removed", async () => !(await exists(join(first.parent, "app"))));
  await until("the pre-existing folder to be empty again", async () => (await names(join(second.parent, "app"))).length === 0);
  assert.ok(await exists(join(second.parent, "app")), "the folder that was there stays");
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
    else if (subcommand(call.argv) === "config") assert.deepEqual(keys, ["GIT_CEILING_DIRECTORIES", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "PATH", "TMPDIR"], "config --get has no GIT_SSH_COMMAND");
    else assert.deepEqual(keys, CLONE_ENV_KEYS, subcommand(call.argv));
    if (keys.includes("GIT_TERMINAL_PROMPT")) assert.equal(call.env.GIT_TERMINAL_PROMPT, "0");
    if (keys.includes("LC_ALL")) assert.equal(call.env.LC_ALL, "C");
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

/** The same clone, run by plain git with the user's configuration: proves the marker would appear if Test Bench did not harden. */
function plainClone(target: string) {
  execFileSync(realGit, ["clone", "-q", bare("app"), target], { env: { PATH: process.env.PATH ?? "", HOME: home }, stdio: "ignore" });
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
  assert.deepEqual(Object.keys(rows[0]).sort(), ["defaultBranch", "id", "location", "name", "projectId", "protectedBranches"].sort(), "exactly the old shape, no clone key");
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
