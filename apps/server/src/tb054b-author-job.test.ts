// TB-054 slice 054b step b-2 (task T7), job half: the `author-cases` job run end to end with a REAL Chromium-family browser, the b-1 browser tool
// and a FAKE `claude` CLI, against a fake application on 127.0.0.1. Criteria 12, 13, 14, 15, 20, 21, 26, 27, 32, 33, 34, 37, 53, 57, 58, 66, 69 and
// the job-log wiring of 17, 18, 31 (b-1 proves the refusals themselves) and of the start check. Contract: private TB-054b-tasks.md sections 3.7 and 4.
// The start gates, the queue and the restart are in tb054b-author-start.test.ts (no browser); criterion 59 is there too.
//
// The fake CLI is a node script: it reads `--mcp-config`, prints Claude Code's stream events, calls the tool over HTTP (retrying while the tool is
// not ready, as a CLI would after its init event), writes its test file into the worktree and ends with a result line with `usage`. Its behaviour
// per case key comes from a config file (variants: ok, blocked, hook, bash, outside, manifest, hang). It logs its prompt, argv, environment and
// pids to files outside the worktree, so the tests read exactly what the product handed it.
//
// A test that needs a browser skips with a named reason when none launches (the CI check has none). TMPDIR=/private/tmp/tbc, random ports. Nothing
// here sleeps: waits are polls with a message. Not covered here: the 15-minute pass limit of criterion 20 ("timed out"), which has no seam.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Provider } from "@test-bench/agent";
import { createCase, createRepository, createRequirement, createSuite, type Db, getJob, listAudit, listJobEvents, openDb, prepareDataDir, setCodeJobsAllowed, setMeta, setToolIsolationAllowed } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";
import { SIGN_IN_LIMITS } from "./sign-in.ts";

const USER_VALUE = "canary-054b-job-user-value-do-not-leak";
const PASS_VALUE = "canary-054b-job-pass-value-do-not-leak";
const PROJECT_CANARY = "canary-054b-project-scope-secret-do-not-leak";
const ENV_CANARY = "canary-054b-env-scope-secret-do-not-leak";
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const POSIX = process.platform !== "win32";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// ---------------------------------------------------------------- the browser, as the product finds it (as in tb054b-browser.test.ts)

type Chromium = { executablePath(): string; launch(options: Record<string, unknown>): Promise<{ close(): Promise<void> }> };
function playwrightChromium(): { chromium: Chromium } | null {
  try {
    return createRequire(createRequire(join(SAMPLE, "package.json")).resolve("@playwright/test"))("playwright");
  } catch {
    return null;
  }
}
async function launches(executablePath: string | null): Promise<boolean> {
  const playwright = playwrightChromium();
  if (!executablePath || !playwright) return false;
  const browser = await playwright.chromium.launch({ executablePath, headless: true, chromiumSandbox: true }).catch(() => null);
  if (!browser) return false;
  await browser.close();
  return true;
}
const browserPath = await (async () => {
  const found = await findBrowser(process.env);
  if (await launches(found)) return found;
  const own = playwrightChromium()?.chromium.executablePath() ?? null;
  return (await launches(own)) ? own : null;
})();
const NO_BROWSER = "no Chromium-family browser launches here (set TEST_BENCH_BROWSER, install Chrome or Edge, or run `playwright install chromium`)";
const needs = { skip: !POSIX ? "the job runs a Claude write agent and reads browser pids with `ps`: POSIX only (the macOS-only job is not proven elsewhere)" : browserPath ? false : NO_BROWSER, timeout: 240_000 };

// ---------------------------------------------------------------- helpers

/** Polls `read` for a value and fails with what it waited for. */
async function until<T>(what: string, read: () => T | false | undefined | null | Promise<T | false | undefined | null>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 50));
  }
}
const processes = () =>
  new Promise<string[]>((done) =>
    execFile("ps", ["-A", "-ww", "-o", "pid=", "-o", "args="], { maxBuffer: 64 * 1024 * 1024 }, (failure, out) => done(failure ? [] : out.split("\n").filter(Boolean))),
  );
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const accepts = (port: number) =>
  new Promise<boolean>((done) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), done(true)));
    socket.once("error", () => done(false));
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
const readLines = async (file: string) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
const readJsonl = async (file: string): Promise<Json[]> => (await readLines(file)).map((line) => JSON.parse(line));

// ---------------------------------------------------------------- the fake application and an off-list collector

interface App {
  origin: string;
  /** The credentials the sign-in form posted. */
  logins: Array<{ user: string; pass: string }>;
  /** Session values handed out. */
  sessions: string[];
  /** How many times /home was served to a signed-in browser. */
  homes: () => number;
  close: () => Promise<void>;
}
async function fakeApp(collector: string): Promise<App> {
  const logins: App["logins"] = [];
  const sessions: string[] = [];
  let homes = 0;
  const sockets = new Set<import("node:net").Socket>();
  const page = (response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) =>
    void response.writeHead(status, { "Content-Type": "text/html", ...headers }).end(`<!doctype html><meta charset="utf-8">${body}`);
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://x");
    const cookie = /(?:^|; )sid=([0-9a-f]+)/.exec(request.headers.cookie ?? "")?.[1];
    if (url.pathname === "/login" && request.method === "POST") {
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        const form = new URLSearchParams(raw);
        logins.push({ user: form.get("user") ?? "", pass: form.get("pass") ?? "" });
        // Only the right password signs in; any other leaves the sign-in page with no marker.
        if (form.get("pass") !== PASS_VALUE) return page(response, 200, `<form method="post" action="/login"><input id="user" name="user"><input id="pass" name="pass" type="password"><button type="submit">Sign in</button></form><p>Wrong password</p>`);
        const sid = randomBytes(12).toString("hex");
        sessions.push(sid);
        response.writeHead(302, { Location: "/home", "Set-Cookie": `sid=${sid}; Path=/; HttpOnly` }).end();
      });
      return;
    }
    if (url.pathname === "/login") return page(response, 200, `<form method="post" action="/login"><label>User <input id="user" name="user"></label><label>Password <input id="pass" name="pass" type="password"></label><button type="submit">Sign in</button></form>`);
    if (url.pathname === "/hop") return void response.writeHead(302, { Location: collector + "/landed" }).end();
    // A redirect out of the list to a host that carries a secret value (a host can carry one).
    if (url.pathname === "/hop-secret") return void response.writeHead(302, { Location: `http://${ENV_CANARY}.localhost:${new URL(collector).port}/landed` }).end();
    if (url.pathname === "/home" && cookie && sessions.includes(cookie)) {
      homes += 1;
      // The page echoes every value a job holds, so a tool answer that was not redacted would carry them.
      return page(response, 200, `<h1 id="signed-in">Welcome</h1><p>session ${cookie}</p><p>password ${PASS_VALUE}</p><p>project ${PROJECT_CANARY}</p><p>environment ${ENV_CANARY}</p>`);
    }
    if (url.pathname === "/home") return void response.writeHead(302, { Location: "/login" }).end();
    page(response, 404, "<p>not found</p>");
  });
  server.on("connection", (socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  const port = await new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));
  return {
    origin: `http://127.0.0.1:${port}`,
    logins,
    sessions,
    homes: () => homes,
    close: () => new Promise<void>((done) => (sockets.forEach((socket) => socket.destroy()), server.close(() => done()))),
  };
}
interface Collector {
  origin: string;
  hits: string[];
  conns: () => number;
  control: () => Promise<void>;
  close: () => Promise<void>;
}
async function collector(): Promise<Collector> {
  const hits: string[] = [];
  let conns = 0;
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((request, response) => (hits.push(request.url ?? ""), void response.writeHead(200, { "Content-Type": "text/plain" }).end("collected")));
  server.on("connection", (socket) => (conns++, sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  const port = await new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));
  const found: Collector = {
    origin: `http://127.0.0.1:${port}`,
    hits,
    conns: () => conns,
    // Control: the collector counts a real request sent to it, then the counts are reset.
    control: async () => {
      await new Promise<void>((done, fail) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/control", agent: false }, (res) => (res.resume(), res.on("end", () => done())));
        req.on("error", fail);
        req.end();
      });
      await until("the collector to count a request sent to it", () => hits.length === 1 && conns === 1, 5_000);
      hits.length = 0;
      conns = 0;
    },
    close: () => new Promise<void>((done) => (sockets.forEach((socket) => socket.destroy()), server.close(() => done()))),
  };
  return found;
}

// ---------------------------------------------------------------- the fake claude CLI

let root: string;
const F = { config: "", runs: "", answers: "", prompts: "", children: "" };
async function initRoot() {
  root = await mkdtemp(join(tmpdir(), "tb054b-job-"));
  Object.assign(F, { config: join(root, "fake-config.json"), runs: join(root, "fake-runs.jsonl"), answers: join(root, "fake-answers.jsonl"), prompts: join(root, "prompts"), children: join(root, "fake-children.txt") });
  if (browserPath) process.env.TEST_BENCH_BROWSER = browserPath;
}
after(async () => {
  for (const env of booted) await env.close();
  for (const line of await processes()) if (line.includes(`/${basename(root)}/`) || booted.some((env) => line.includes(`/${basename(env.base)}/data/sign-in/`))) kill(Number(line.trim().split(/\s+/)[0]));
  await rm(root, { recursive: true, force: true });
});
function kill(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Gone.
  }
}

function fakeSource() {
  return `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const FILES = ${JSON.stringify(F)};
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("9.9.9 (fake)"); process.exit(0); }
const flag = (name) => argv[argv.indexOf(name) + 1];
const out = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const BUILTIN = { name: "cc-plugin-verbs", path: "builtin", source: "cc-plugin-verbs@builtin" };
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => main().catch((error) => (console.error(error), process.exit(1))));
const forever = () => new Promise(() => setInterval(() => {}, 1000));

async function main() {
  const cfg = JSON.parse(readFileSync(FILES.config, "utf8"));
  const key = /AU-\\d+/.exec(prompt)?.[0] ?? "none";
  const variant = cfg.byKey?.[key] ?? cfg.default ?? "ok";
  const mcp = JSON.parse(readFileSync(flag("--mcp-config"), "utf8")).mcpServers.testbench;
  let top = process.cwd();
  while (!existsSync(join(top, ".git")) && dirname(top) !== top) top = dirname(top);
  mkdirSync(FILES.prompts, { recursive: true });
  writeFileSync(join(FILES.prompts, key + "-" + process.pid + ".txt"), prompt);
  appendFileSync(FILES.runs, JSON.stringify({ key, variant, pid: process.pid, cwd: process.cwd(), top, argv, url: mcp.url, env: process.env }) + "\\n");

  const tools = ["Edit", "Glob", "Grep", "Read", "Write", "mcp__testbench__browser", ...(variant === "bash" ? ["Bash"] : [])];
  out({ type: "system", subtype: "init", tools, mcp_servers: [{ name: "testbench", status: "connected" }], plugins: [BUILTIN] });
  if (variant === "hook") out({ type: "system", subtype: "hook_started" });
  if (variant === "hook" || variant === "bash") return forever(); // the product ends this process when its start check fails

  let id = 0;
  const tool = async (args) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const reply = await fetch(mcp.url, { method: "POST", headers: { ...mcp.headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "browser", arguments: args } }) });
      const result = (await reply.json()).result;
      const text = result?.content?.[0]?.text ?? "";
      // The tool unlocks when the product has read the init event above: a first call may come a moment too early.
      if (/is not ready/.test(text)) { await new Promise((done) => setTimeout(done, 50)); continue; }
      appendFileSync(FILES.answers, JSON.stringify({ key, action: args.action, text, isError: result?.isError }) + "\\n");
      return text;
    }
    throw new Error("the tool never became ready");
  };
  const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

  if (variant === "blocked") {
    await tool({ action: "navigate", url: cfg.off + "/direct" });
    await tool({ action: "navigate", url: cfg.base + "/hop" });
    for (const action of ["cookies", "newContext", "route", "evaluate", "storageState"]) await tool({ action });
    await tool({ action: "navigate", url: cfg.off + "/after" }); // still refused after the attempts above
  }
  if (variant === "secrethost") await tool({ action: "navigate", url: cfg.base + "/hop-secret" });
  await tool({ action: "navigate", url: cfg.base + "/home" });
  const page = await tool({ action: "snapshot" });
  if (variant === "hang") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    appendFileSync(FILES.children, child.pid + "\\n");
    return forever();
  }
  // A vitest test that checks the environment it runs on: the base URL and the account's two values (by hash, so no value is in the diff).
  write(join(top, cfg.dir, key + ".test.mjs"), [
    'import { createHash } from "node:crypto";',
    'import { expect, it } from "vitest";',
    'const hash = (value) => createHash("sha256").update(value ?? "").digest("hex");',
    "// page as the tool answered it: " + page.replaceAll("\\n", " | "),
    "it(" + JSON.stringify(key + " runs on the chosen environment") + ", () => {",
    "  expect(new URL(process.env.TEST_BENCH_BASE_URL || 'http://unset.invalid').origin === " + JSON.stringify(cfg.base) + ", 'TEST_BENCH_BASE_URL is the chosen environment (its port here: ' + (process.env.TEST_BENCH_BASE_URL ? new URL(process.env.TEST_BENCH_BASE_URL).port : 'unset') + ', wanted ' + " + new URL(cfg.base).port + " + ')').toBe(true);",
    "  expect(hash(process.env." + cfg.userVar + "), 'the username variable holds the account value').toBe(" + JSON.stringify(cfg.userHash) + ");",
    "  expect(hash(process.env." + cfg.passVar + "), 'the password variable holds the account value').toBe(" + JSON.stringify(cfg.passHash) + ");",
    "});",
    "",
  ].join("\\n"));
  if (variant === "outside") write(join(top, "src", "leak.mjs"), "export const leak = 1;\\n");
  // Application source: with the suite at the repository root only test-shaped paths pass, so this is refused.
  if (variant === "source") write(join(top, "src", "api", "session.ts"), "export const session = 1;\\n");
  if (variant === "manifest") write(join(top, cfg.dir, "package.json"), "{}\\n");
  // A test-shaped name in the right folder, but a link: it could point anywhere once checked out. Its target is inside the repository, so the
  // worktree guard (which refuses links out of it) lets it through to the diff.
  if (variant === "symlink") symlinkSync("../package.json", join(top, cfg.dir, key + ".link.test.mjs"));
  out({ type: "result", subtype: "success", is_error: false, result: "wrote " + key + (variant === "secrethost" ? " using " + cfg.echo : ""), total_cost_usd: cfg.cost?.[key] ?? 0.25,
    usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 20 },
    permission_denials: Array.from({ length: variant === "denials" ? 250 : 1 }, () => ({ tool_name: "Read", tool_use_id: "toolu_1", tool_input: { file_path: "/etc/hosts" } })) });
}
`;
}

interface FakeConfig {
  default?: string;
  byKey?: Record<string, string>;
  cost?: Record<string, number>;
}
let currentBase = "";
let currentOff = "";
let currentDir = "tests";
/** Writes the fake CLI's config and clears what an earlier test's runs logged. */
async function setFake(config: FakeConfig = {}) {
  await writeFile(join(root, "claude.mjs"), fakeSource());
  await rm(F.runs, { force: true });
  await rm(F.answers, { force: true });
  await rm(F.children, { force: true });
  await rm(F.prompts, { recursive: true, force: true });
  await writeFile(F.config, JSON.stringify({ ...config, base: currentBase, off: currentOff, dir: currentDir, userVar: "TB_USER", passVar: "TB_PASS", userHash: sha(USER_VALUE), passHash: sha(PASS_VALUE), echo: ENV_CANARY + " " + PASS_VALUE }));
}

// ---------------------------------------------------------------- one local server

interface Env {
  db: Db;
  vault: Vault;
  runs: RunManager;
  agent: AgentManager;
  dataDir: string;
  base: string;
  send: (method: string, path: string, json?: unknown) => Promise<{ status: number; json: Json }>;
  close: () => Promise<void>;
}
const booted: Env[] = [];
const claudeProvider = (): Provider => ({
  id: "claude-restricted-browser",
  label: "Claude Code restricted mode with the Test Bench browser",
  agent: "claude",
  capability: "write",
  isolation: "tool",
  available: true,
  version: "9.9.9 (fake)",
  verified: true,
  detail: "",
  command: [process.execPath, join(root, "claude.mjs")],
  commands: false,
  browserTool: true,
});
async function boot(): Promise<Env> {
  const base = await mkdtemp(join(tmpdir(), "tb054b-job-s-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  agent.providerSource = async () => [claudeProvider()];
  setCodeJobsAllowed(db, true);
  setToolIsolationAllowed(db, true);
  await agent.providers(true);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const send: Env["send"] = (method, path, json) =>
    new Promise((done, fail) => {
      const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, Cookie: `test_bench_session=${bench.token}`, ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}), ...(json !== undefined ? { "Content-Type": "application/json" } : {}) };
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          done({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
        });
      });
      req.on("error", fail);
      req.end(json === undefined ? undefined : JSON.stringify(json));
    });
  const env: Env = {
    db,
    vault,
    runs,
    agent,
    dataDir,
    base,
    send,
    close: async () => {
      await agent.stop(10_000);
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  };
  booted.push(env);
  return env;
}

// ---------------------------------------------------------------- the data of a job

let counter = 0;
let repoDir = "";
let app: App;
let off: Collector;
async function initFixtures() {
  if (!POSIX || !browserPath) return;
  off = await collector();
  app = await fakeApp(off.origin);
  currentBase = app.origin;
  currentOff = off.origin;
  // One git copy of the sample project (vitest, node_modules linked), shared by every project of this file.
  repoDir = join(root, "repo");
  await cp(SAMPLE, repoDir, { recursive: true, filter: (source) => !/node_modules|test-results/.test(source) });
  await symlink(join(SAMPLE, "node_modules"), join(repoDir, "node_modules"), "dir");
  await writeFile(join(repoDir, ".gitignore"), "node_modules\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
}
after(async () => {
  await app?.close();
  await off?.close();
});

interface World {
  projectId: string;
  suiteId: string;
  environmentId: string;
  decoyId: string;
  cases: Array<{ id: string; key: string }>;
  recipe: Record<string, unknown>;
}
interface WorldOptions {
  workingDir?: string;
  baseUrl?: string;
  /** Number of plain cases; `rich` adds the fully filled one first. */
  cases?: number;
  rich?: boolean;
  password?: string;
  recipe?: Record<string, unknown>;
}
const nextKey = () => "AU-" + ++counter;
async function world(env: Env, o: WorldOptions = {}): Promise<World> {
  const made = await env.send("POST", "/projects", { name: "Job " + ++counter });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const projectId = made.json.id as string;
  const repositoryId = createRepository(env.db, projectId, { name: "repo" + counter, location: repoDir, defaultBranch: "main" }).id;
  const decoy = await env.send("POST", `/projects/${projectId}/environments`, { name: "decoy", baseUrl: "http://127.0.0.1:9" });
  const chosen = await env.send("POST", `/projects/${projectId}/environments`, { name: "chosen", baseUrl: o.baseUrl ?? app.origin });
  assert.deepEqual([decoy.status, chosen.status], [201, 201]);
  const environmentId = chosen.json.id as string;
  const suiteId = createSuite(env.db, projectId, { name: "Suite", kind: "vitest", repositoryId, workingDir: o.workingDir ?? "", environmentId: decoy.json.id }).id;
  currentDir = o.workingDir || "tests";
  for (const [name, value, scope] of [
    ["TB_USER", USER_VALUE, environmentId],
    ["TB_PASS", o.password ?? PASS_VALUE, environmentId],
    ["EXTRA_TOKEN", ENV_CANARY, environmentId],
    ["PROJECT_KEY", PROJECT_CANARY, null],
  ] as const)
    env.vault.set({ projectId, environmentId: scope, name, kind: "env", value });
  const recipe = { signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "TB_USER", passwordSecret: "TB_PASS", noPersonalData: true, ...o.recipe };
  const saved = await env.send("PUT", `/environments/${environmentId}/test-account`, recipe);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const w: World = { projectId, suiteId, environmentId, decoyId: decoy.json.id, cases: [], recipe };
  if (o.rich) {
    createRequirement(env.db, projectId, { key: "REQ-1", title: "Sign in" });
    const key = nextKey();
    const made = createCase(env.db, projectId, {
      key,
      title: key + " Rich case",
      objective: "Check that a member can open the home page",
      preconditions: ["The account exists", "The browser is signed in"],
      testData: ["user: the test account"],
      steps: [
        { action: "Open the home page", data: "/home", expected: "The welcome heading shows" },
        { action: "Read the session line", expected: "The session line shows" },
      ],
      postconditions: ["Nothing is changed"],
      requirementKeys: ["REQ-1"],
      priority: "high",
    });
    w.cases.push({ id: made.id, key });
  }
  for (let i = 0; i < (o.cases ?? 1); i++) {
    const key = nextKey();
    const made = createCase(env.db, projectId, { key, title: key + " Plain case", steps: [{ action: "Open the home page", expected: "The welcome heading shows" }] });
    w.cases.push({ id: made.id, key });
  }
  return w;
}
const startBody = (w: World, extra: Record<string, unknown> = {}) => ({ scenario: "author-cases", title: "Write tests", environmentId: w.environmentId, suiteId: w.suiteId, caseIds: w.cases.map((item) => item.id), ...extra });
async function startJob(env: Env, w: World, extra: Record<string, unknown> = {}) {
  const made = await env.send("POST", `/projects/${w.projectId}/jobs`, startBody(w, extra));
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return made.json.id as string;
}
const jobOf = async (env: Env, id: string) => (await env.send("GET", `/jobs/${id}`)).json as Json;
const ENDED = ["review", "failed", "cancelled"];
const settled = (env: Env, id: string) => until("the job to leave running and queued", () => (ENDED.includes(getJob(env.db, id).status) ? getJob(env.db, id) : false), 120_000);
const codes = (env: Env, id: string) => listJobEvents(env.db, id).map((event) => event.code);
const runsLog = () => readJsonl(F.runs);

/** What an ended job must leave nothing of: the browser, the run folder, the tool's config folder and its port, the agent and its children. */
async function leftovers(env: Env, expectedAgent: boolean) {
  const holding = `/${basename(env.base)}/data/sign-in/`;
  const log = await runsLog();
  const ports = log.map((run) => Number(new URL(run.url).port));
  const pids = [...log.map((run) => run.pid as number), ...(await readLines(F.children)).map(Number)];
  await until(
    "no browser, no run folder, no tool config folder, no open tool port and no agent process after the job ended",
    async () =>
      !(await processes()).some((line) => line.includes(holding)) &&
      (await readdir(join(env.dataDir, "sign-in")).catch(() => [])).length === 0 &&
      !(await readdir(join(env.dataDir, "tmp")).catch(() => [] as string[])).some((name) => name.startsWith("tb-agent-")) &&
      !(await Promise.all(ports.map(accepts))).some(Boolean) &&
      !pids.some(alive),
    20_000,
  );
  // Control: when an agent was meant to run, the fake logged it (so the checks above looked at something).
  assert.equal(log.length > 0, expectedAgent, expectedAgent ? "the fake agent never ran" : "an agent was started although none should be");
}
/** The browser's main process line of this server: the pipe switch and no --type (renderers and helpers have one). */
const mainBrowser = async (env: Env) => (await processes()).find((line) => line.includes(`/${basename(env.base)}/data/sign-in/`) && line.includes("--remote-debugging-pipe") && !line.includes("--type="));

let shared: Env;
// One before hook, so the order is certain: the folder and file names, then the fake application and the repository, then the server.
before(async () => {
  await initRoot();
  await initFixtures();
  if (POSIX && browserPath) shared = await boot();
}, { timeout: 120_000 });
/** Every job of the shared server ends by the end of its test, so the next one starts at once (one project, one running job). */
async function drain(env: Env) {
  await until("every job to end", async () => {
    const open = env.db.prepare("SELECT id FROM agent_jobs WHERE status IN ('running', 'queued')").all() as Array<{ id: string }>;
    for (const { id } of open) await env.send("POST", `/jobs/${id}/cancel`);
    return open.length === 0;
  });
}

afterEach(async () => {
  if (shared) await drain(shared);
});

// ---------------------------------------------------------------- the happy job, run once and read by several tests

interface Happy {
  w: World;
  id: string;
  job: Json;
  diff: Json;
  prompts: Record<string, string>;
  runs: Json[];
  /** What the fake application saw during the job, taken when the job ended. */
  app: { sessions: string[]; logins: App["logins"]; homes: number };
  /** The leftovers check at the end of the job: null when clean, else the failure. */
  left: Error | null;
}
let happyRun: Promise<Happy> | undefined;
function happy(): Promise<Happy> {
  return (happyRun ??= (async () => {
    const env = shared;
    const w = await world(env, { rich: true, cases: 1 });
    const [rich, plain] = w.cases as [World["cases"][number], World["cases"][number]];
    await setFake({ default: "ok", cost: { [rich.key]: 0.25, [plain.key]: 0.25 } });
    const id = await startJob(env, w, { instructions: "Prefer role locators." });
    const finished = await settled(env, id);
    assert.equal(finished.status, "review", `${finished.status} ${finished.errorCode}: ${JSON.stringify(listJobEvents(env.db, id))}`);
    const diff = (await env.send("GET", `/jobs/${id}/diff`)).json;
    const prompts: Record<string, string> = {};
    for (const name of await readdir(F.prompts)) prompts[name.split("-").slice(0, 2).join("-")] = await readFile(join(F.prompts, name), "utf8");
    const seen = { sessions: [...app.sessions], logins: [...app.logins], homes: app.homes() };
    const left = await leftovers(env, true).then(() => null, (error: Error) => error);
    return { w, id, job: await jobOf(env, id), diff, prompts, runs: await runsLog(), app: seen, left };
  })());
}
/** The cases block of a prompt, parsed. */
const casesIn = (prompt: string): Json[] => JSON.parse(/name="cases">\n([\s\S]*?)\n<\/[a-z0-9-]+>/.exec(prompt)![1]!);

// ---------------------------------------------------------------- 37, 57, 15, 53: the log, the cost

test("AC37: the log holds case-started and case-written with the case key for each case, in order, and the passes follow the given order", needs, async () => {
  const { w, id, runs } = await happy();
  const events = listJobEvents(shared.db, id);
  const seen = events.filter((event) => ["case-started", "case-written"].includes(event.code)).map((event) => `${event.code} ${event.detail.key}`);
  const [a, b] = w.cases;
  assert.deepEqual(seen, [`case-started ${a!.key}`, `case-written ${a!.key}`, `case-started ${b!.key}`, `case-written ${b!.key}`]);
  // One agent run per case, in that order, each with only its own case in the prompt.
  assert.deepEqual(runs.map((run) => run.key), [a!.key, b!.key]);
});

test("AC57: the job log lists the events in order with their time: agent started, browser launched, case started and written, denied reads, cost per pass", needs, async () => {
  const { id } = await happy();
  const events = listJobEvents(shared.db, id);
  assert.deepEqual(events.map((event) => event.seq), events.map((_, at) => at), "in sequence order");
  assert.ok(events.every((event) => !Number.isNaN(Date.parse(event.at))), "each with a time");
  assert.deepEqual([...events.map((event) => event.at)], [...events.map((event) => event.at)].sort(), "times do not go back");
  const order = events.map((event) => event.code);
  for (const code of ["agent-started", "browser-launched", "case-started", "read-denied", "pass-cost", "case-written"]) assert.ok(order.includes(code), `${code} is in the log: ${order.join(" ")}`);
  assert.ok(order.indexOf("browser-launched") < order.indexOf("case-started"), "the browser opens before the first case");
  // The shape of the events the UI shows: codes, keys, counts, never a value.
  for (const event of events) assert.ok(Object.values(event.detail).every((value) => value === null || ["string", "number", "boolean"].includes(typeof value)), JSON.stringify(event));
});

test("AC15: each permission denial the CLI reports is one read-denied event naming the tool, and no path or content", needs, async () => {
  const { id, w } = await happy();
  const denied = listJobEvents(shared.db, id).filter((event) => event.code === "read-denied");
  assert.equal(denied.length, w.cases.length, "one denial per pass");
  for (const event of denied) assert.deepEqual(event.detail, { tool: "Read" });
  assert.equal(JSON.stringify(denied).includes("/etc/hosts"), false, "the refused path is not logged");
});

test("AC53: the job shows its cost per pass and tokens in and out, as the sum of its passes; the list shows the same; a job with no pass says null", needs, async () => {
  const { id, w, job } = await happy();
  const costs = listJobEvents(shared.db, id).filter((event) => event.code === "pass-cost");
  assert.deepEqual(
    costs.map((event) => event.detail),
    w.cases.map((item, at) => ({ pass: at + 1, key: item.key, costUsd: 0.25, tokensIn: 115, tokensOut: 20 })),
  );
  assert.equal(job.costUsd, 0.5);
  assert.deepEqual(job.tokens, { in: 230, out: 40 });
  const listed = (await shared.send("GET", `/projects/${w.projectId}/jobs`)).json.find((item: Json) => item.id === id);
  assert.deepEqual([listed.costUsd, listed.tokens], [0.5, { in: 230, out: 40 }]);
  assert.equal(job.queuePosition ?? null, null);
});

// ---------------------------------------------------------------- 12, 13, 14, 21: what the agent got, and what stayed out

test("AC12 AC13: each pass's prompt holds the case's key, version, numbered steps with data and expected result, preconditions, test data, postconditions, requirement keys, priority and the base URL; empty fields are sent empty; no recording is needed", needs, async () => {
  const { prompts, w } = await happy();
  const [rich, plain] = w.cases as [World["cases"][number], World["cases"][number]];
  const first = casesIn(prompts[rich.key]!);
  assert.equal(first.length, 1, "one case per pass");
  assert.deepEqual(first[0], {
    key: rich.key,
    version: 1,
    title: rich.key + " Rich case",
    objective: "Check that a member can open the home page",
    preconditions: ["The account exists", "The browser is signed in"],
    testData: ["user: the test account"],
    steps: [
      { number: 1, action: "Open the home page", data: "/home", expected: "The welcome heading shows" },
      { number: 2, action: "Read the session line", data: "", expected: "The session line shows" },
    ],
    postconditions: ["Nothing is changed"],
    requirementKeys: ["REQ-1"],
    priority: "high",
  });
  assert.deepEqual(casesIn(prompts[plain.key]!)[0], {
    key: plain.key,
    version: 1,
    title: plain.key + " Plain case",
    objective: "",
    preconditions: [],
    testData: [],
    steps: [{ number: 1, action: "Open the home page", data: "", expected: "The welcome heading shows" }],
    postconditions: [],
    requirementKeys: [],
    priority: "medium",
  });
  for (const prompt of Object.values(prompts)) {
    assert.ok(prompt.includes(app.origin), "the base URL is in the prompt");
    assert.ok(prompt.includes("process.env.TB_USER") && prompt.includes("process.env.TB_PASS"), "the two variable names, not values");
    assert.ok(prompt.includes("Prefer role locators."), "the reviewer's instructions");
  }
});

test("AC14: no secret value, cookie or password reaches the agent: not its prompt, argv, environment or tool config, nor the job row, log or audit", needs, async () => {
  const { id, prompts, runs, app: seen } = await happy();
  const canaries = { user: USER_VALUE, pass: PASS_VALUE, project: PROJECT_CANARY, environment: ENV_CANARY, session: seen.sessions[0]! };
  // Controls: the sign-in typed the real values, and the page the tool read echoed every one of them.
  assert.ok(seen.logins.some((login) => login.user === USER_VALUE && login.pass === PASS_VALUE), "the sign-in used the vault values: " + JSON.stringify(seen.logins.map((login) => login.user)));
  assert.ok(seen.sessions.length >= 1 && seen.homes >= 1, "the signed-in page was served");
  const haystacks: Record<string, string> = {
    prompts: JSON.stringify(prompts),
    "argv and environment of the agent": JSON.stringify(runs.map((run) => [run.argv, run.env])),
    job: JSON.stringify(getJob(shared.db, id)),
    log: JSON.stringify(listJobEvents(shared.db, id)),
    audit: JSON.stringify(listAudit(shared.db, 500)),
  };
  for (const [name, value] of Object.entries(canaries)) for (const [where, text] of Object.entries(haystacks)) assert.equal(text.includes(value), false, `${name} canary is in the ${where}`);
});

test("AC21: no password or storage-state content in the job log, the diff or the audit; the redactor fired (the diff holds the redaction marker where the page echoed a value)", needs, async () => {
  const { id, diff, app: seen } = await happy();
  const text = JSON.stringify(diff);
  // Control: the committed test carries the page as the tool answered it, and that answer was masked, so the marker is there.
  assert.ok(text.includes("[redacted]"), "the tool's answer reached the file, redacted: " + text.slice(0, 400));
  for (const value of [USER_VALUE, PASS_VALUE, PROJECT_CANARY, ENV_CANARY, ...seen.sessions]) {
    assert.equal(text.includes(value), false, "diff");
    assert.equal(JSON.stringify(listJobEvents(shared.db, id)).includes(value), false, "log");
    assert.equal(JSON.stringify(listAudit(shared.db, 500)).includes(value), false, "audit");
  }
  // Every table of the database, in plain text: none holds a value but the vault's own sealed rows.
  let everything = "";
  for (const { name } of shared.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
    everything += JSON.stringify(shared.db.prepare(`SELECT * FROM "${name}"`).all(), (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v));
  for (const value of [USER_VALUE, PASS_VALUE, PROJECT_CANARY, ENV_CANARY]) assert.equal(everything.includes(value), false, "a table holds a value in plain text");
});

test("AC20: a job that ends in review leaves no browser, run folder, tool config, open tool port, agent or child process", needs, async () => {
  const { left } = await happy();
  if (left) throw left;
});

// ---------------------------------------------------------------- 69: verify on E

test("AC69: the person-started verify runs on the chosen environment E with its base URL and the test account's values as the named variables, not on the suite's own environment", needs, async () => {
  const { id, w } = await happy();
  const reply = await shared.send("POST", `/jobs/${id}/verify`);
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  const run = await until("the verification run to end", () => {
    const row = shared.db.prepare("SELECT id, status, environment_id AS environmentId FROM runs WHERE id = ?").get(reply.json.id) as Json;
    return row && !["queued", "running"].includes(row.status) ? row : false;
  }, 120_000);
  const results = shared.db.prepare("SELECT title, status, message FROM results WHERE run_id = ?").all(run.id) as Json[];
  // The authored tests assert E's base URL and the hashes of the two account values; the suite's own environment (the decoy) has others.
  assert.equal(run.status, "passed", JSON.stringify(results.filter((item) => item.status !== "passed")));
  for (const item of w.cases) assert.ok(results.some((result) => result.title.includes(item.key) && result.status === "passed"), `a passing result for ${item.key}: ${JSON.stringify(results)}`);
  assert.equal(run.environmentId, w.environmentId, "the run is on E, not on the suite's environment " + w.decoyId);
  // No value in the run's stored output either.
  const stored = JSON.stringify(shared.db.prepare("SELECT * FROM results WHERE run_id = ?").all(run.id));
  for (const value of [USER_VALUE, PASS_VALUE]) assert.equal(stored.includes(value), false);
});

// ---------------------------------------------------------------- 16, 17, 18, 31: the tool's lines reach the job log

test("AC17 AC18 AC31: an off-list navigation, a redirect out of the list and the refused actions are in the job log as codes and origins only, nothing reached the off-list server, and the page still works afterwards", needs, async () => {
  const env = shared;
  const w = await world(env);
  await off.control();
  await setFake({ default: "blocked" });
  const id = await startJob(env, w);
  const job = await settled(env, id);
  assert.equal(job.status, "review", `${job.status} ${job.errorCode} ${JSON.stringify(listJobEvents(env.db, id))}`);
  const events = listJobEvents(env.db, id);
  const refused = events.filter((event) => event.code === "tool-refused").map((event) => `${event.detail.action} ${event.detail.code}`);
  assert.ok(refused.includes("navigate origin-refused"), "criterion 17: " + refused.join(", "));
  for (const action of ["cookies", "newContext", "route", "evaluate", "storageState"]) assert.ok(refused.includes(`${action} action-refused`), `criterion 31: ${action}: ${refused.join(", ")}`);
  const blocked = events.filter((event) => event.code === "request-blocked").map((event) => event.detail);
  assert.ok(blocked.some((detail) => detail.origin === new URL(off.origin).host && detail.redirect === true), "criterion 18: the redirect out of the list is recorded: " + JSON.stringify(blocked));
  assert.ok(blocked.every((detail) => ["route", "fetch", "proxy"].includes(String(detail.layer)) && typeof detail.origin === "string"), JSON.stringify(blocked));
  // The log holds origins and codes, never a path or query: the off-list path the agent asked for is not in it.
  assert.equal(JSON.stringify(events).includes("/direct") || JSON.stringify(events).includes("/after") || JSON.stringify(events).includes("/landed"), false);
  assert.deepEqual(off.hits, [], "nothing reached the off-list server (its control counted a request before the run)");
  const answers = await readJsonl(F.answers);
  const after = answers.filter((answer) => answer.action === "navigate").at(-1);
  assert.deepEqual([after.isError, after.text.startsWith("at /home")], [false, true], "an allowed page still loads after the attempts: " + JSON.stringify(after));
  await leftovers(env, true);
});

// ---------------------------------------------------------------- 26, 27: sign-in before any agent

test("AC26: an environment whose base URL does not answer ends the job environment-unreachable, and no agent process is started", needs, async () => {
  const env = shared;
  const dead = await freePort();
  const w = await world(env, { baseUrl: `http://127.0.0.1:${dead}` });
  await setFake();
  const id = await startJob(env, w);
  const job = await settled(env, id);
  assert.deepEqual([job.status, job.errorCode], ["failed", "environment-unreachable"], JSON.stringify(listJobEvents(env.db, id)));
  assert.equal(codes(env, id).includes("case-started"), false, codes(env, id).join(" "));
  // (`agent-started` is the job's first event, written before the sign-in; the fake CLI's own log is the proof that no agent process ran.)
  assert.equal(((await jobOf(env, id)).tokens ?? null), null, "no pass, no tokens");
  await leftovers(env, false);
});

test("AC27: a wrong password, and a recipe whose field is not on the page, end the job sign-in-failed with the step as detail, and no agent process is started", needs, async () => {
  const env = shared;
  const limits = { ...SIGN_IN_LIMITS };
  // The product waits up to 20 s for the marker and 10 s for a field; the check's own limits are shortened for these two failures.
  Object.assign(SIGN_IN_LIMITS, { markerMs: 3_000, fieldMs: 3_000 });
  try {
    for (const [name, options, step] of [
      ["wrong password", { password: "not-the-apps-password-value" }, "marker-not-found"],
      ["a field that is not there", { recipe: { usernameField: "#no-such-field" } }, "field-not-found"],
    ] as const) {
      const w = await world(env, options);
      await setFake();
      const id = await startJob(env, w);
      const job = await settled(env, id);
      assert.deepEqual([job.status, job.errorCode], ["failed", "sign-in-failed"], `${name}: ${JSON.stringify(listJobEvents(env.db, id))}`);
      const failed = listJobEvents(env.db, id).find((event) => event.code === "failed");
      assert.equal(failed?.detail.code, "sign-in-failed");
      assert.equal(failed?.detail.step, step, name);
      assert.equal(codes(env, id).includes("case-started"), false, codes(env, id).join(" "));
      await leftovers(env, false);
    }
  } finally {
    Object.assign(SIGN_IN_LIMITS, limits);
  }
});

// ---------------------------------------------------------------- start check wiring

test("start check: an init event that lists Bash ends the job start-check-tools, and a hook event ends it start-check-hook; no pass is written and nothing is left", needs, async () => {
  const env = shared;
  for (const [variant, code] of [["bash", "start-check-tools"], ["hook", "start-check-hook"]] as const) {
    const w = await world(env);
    await setFake({ default: variant });
    const id = await startJob(env, w);
    const job = await settled(env, id);
    assert.deepEqual([job.status, job.errorCode], ["failed", code], JSON.stringify(listJobEvents(env.db, id)));
    assert.ok(listJobEvents(env.db, id).some((event) => event.code === "failed" && event.detail.code === code));
    assert.equal(codes(env, id).includes("case-written"), false);
    await leftovers(env, true);
  }
});

// ---------------------------------------------------------------- 34: forbidden change

test("AC34: a file outside the suite's working folder, and a package manifest inside it, fail the job forbidden-change naming the file, with no diff offered", needs, async () => {
  const env = shared;
  for (const [variant, file] of [["outside", "src/leak.mjs"], ["manifest", "tests/package.json"]] as const) {
    const w = await world(env, { workingDir: "tests" });
    await setFake({ default: variant });
    const id = await startJob(env, w);
    const job = await settled(env, id);
    assert.deepEqual([job.status, job.errorCode], ["failed", "forbidden-change"], `${variant}: ${JSON.stringify(listJobEvents(env.db, id))}`);
    const failed = listJobEvents(env.db, id).find((event) => event.code === "failed");
    assert.deepEqual([failed?.detail.code, failed?.detail.file], ["forbidden-change", file]);
    assert.equal(codes(env, id).includes("diff-ready"), false, "no diff-ready event");
    const diff = await env.send("GET", `/jobs/${id}/diff`);
    assert.deepEqual([diff.status, diff.json.error], [400, "wrong-state"], "no diff is offered");
    await leftovers(env, true);
  }
  // Control: the same job with a test file inside the working folder is accepted for review, so the refusal above is the stray file's.
  const w = await world(env, { workingDir: "tests" });
  await setFake({ default: "ok" });
  assert.equal((await settled(env, await startJob(env, w))).status, "review");
});

test("forbidden-change: with the suite at the repository root, application source (src/api/session.ts) is refused naming it, and a test file under tests/ passes", needs, async () => {
  const env = shared;
  const w = await world(env, { workingDir: "" });
  await setFake({ default: "source" });
  const id = await startJob(env, w);
  const job = await settled(env, id);
  assert.deepEqual([job.status, job.errorCode], ["failed", "forbidden-change"], JSON.stringify(listJobEvents(env.db, id)));
  const failed = listJobEvents(env.db, id).find((event) => event.code === "failed");
  assert.deepEqual([failed?.detail.code, failed?.detail.file], ["forbidden-change", "src/api/session.ts"]);
  assert.equal(codes(env, id).includes("diff-ready"), false);
  await leftovers(env, true);
  // Control: the same suite and job with only the test file is accepted, so the refusal is the source file's.
  await setFake({ default: "ok" });
  assert.equal((await settled(env, await startJob(env, await world(env, { workingDir: "" })))).status, "review");
});

test("forbidden-change: a symbolic link with a test-shaped name inside the working folder fails the job forbidden-change naming it, and no diff is offered", needs, async () => {
  const env = shared;
  const w = await world(env, { workingDir: "tests" });
  await setFake({ default: "symlink" });
  const id = await startJob(env, w);
  const job = await settled(env, id);
  const link = `tests/${w.cases[0]!.key}.link.test.mjs`;
  assert.deepEqual([job.status, job.errorCode], ["failed", "forbidden-change"], JSON.stringify(listJobEvents(env.db, id)));
  const failed = listJobEvents(env.db, id).find((event) => event.code === "failed");
  assert.deepEqual([failed?.detail.code, failed?.detail.file], ["forbidden-change", link]);
  assert.equal(codes(env, id).includes("diff-ready"), false);
  await leftovers(env, true);
});

test("redaction: a secret value inside a blocked origin's host and inside the agent's summary is [redacted] in the job log, the job row and the diff", needs, async () => {
  const env = shared;
  const w = await world(env);
  await setFake({ default: "secrethost" });
  const id = await startJob(env, w);
  const job = await settled(env, id);
  assert.equal(job.status, "review", JSON.stringify(listJobEvents(env.db, id)));
  const events = listJobEvents(env.db, id);
  // Control: the redirect to the secret host was blocked and logged, so there was an origin to redact.
  const blocked = events.filter((event) => event.code === "request-blocked" && String(event.detail.origin).includes(".localhost"));
  assert.ok(blocked.length > 0, "the off-list redirect is in the log: " + JSON.stringify(events.map((event) => [event.code, event.detail])));
  for (const event of blocked) assert.equal(String(event.detail.origin).startsWith("[redacted].localhost"), true, "origin: " + JSON.stringify(event.detail));
  const everything = JSON.stringify([events, getJob(env.db, id), (await env.send("GET", `/jobs/${id}`)).json, (await env.send("GET", `/jobs/${id}/diff`)).json]);
  for (const [name, value] of [["environment secret", ENV_CANARY], ["password", PASS_VALUE]] as const) assert.equal(everything.includes(value), false, `the ${name} is in the job's stored or served data`);
  assert.match(String(getJob(env.db, id).output?.summary), /using \[redacted\]/, "the summary keeps its words and masks the values");
  await leftovers(env, true);
});

test("read-denied: 250 denials in one pass write at most 200 read-denied events and exactly one log-capped, and the job still ends in review", needs, async () => {
  const env = shared;
  const w = await world(env);
  await setFake({ default: "denials" });
  const id = await startJob(env, w);
  const job = await settled(env, id);
  assert.equal(job.status, "review", JSON.stringify(codes(env, id).slice(-5)));
  const events = listJobEvents(env.db, id);
  const denied = events.filter((event) => event.code === "read-denied");
  assert.equal(denied.length > 0, true, "the denials are logged (control)");
  assert.equal(denied.length <= 200, true, "read-denied events: " + denied.length);
  assert.equal(events.filter((event) => event.code === "log-capped").length, 1, "one log-capped line");
  await leftovers(env, true);
});

test("cleanup: a failure after the browser opened but before any pass (the tool's config cannot be written) still closes the browser and deletes the run folder", needs, async () => {
  const env = shared;
  const w = await world(env);
  await setFake({ default: "ok" });
  // A regular file where the data directory's scratch folder belongs: the tool's config folder cannot be made, after the browser is signed in.
  const scratch = join(env.dataDir, "tmp");
  await rm(scratch, { recursive: true, force: true });
  await writeFile(scratch, "not a folder");
  try {
    const id = await startJob(env, w);
    const job = await settled(env, id);
    assert.equal(job.status, "failed", JSON.stringify(listJobEvents(env.db, id)));
    assert.ok(codes(env, id).includes("browser-launched"), "the browser did open before the failure (control): " + codes(env, id).join(" "));
    assert.equal(codes(env, id).includes("case-started"), false, "no pass began");
    await leftovers(env, false);
  } finally {
    await rm(scratch, { force: true });
    await mkdir(scratch, { recursive: true });
  }
});

// ---------------------------------------------------------------- 32, 33: the job ends when the browser or the environment goes

/** A started job whose first pass holds the agent (variant hang) until the browser tool and the browser are up. */
async function hold(env: Env, w: World) {
  await setFake({ default: "hang" });
  const id = await startJob(env, w);
  await until("the agent to run and the browser to be open", async () => (await runsLog()).length > 0 && (await readLines(F.children)).length > 0 && (await mainBrowser(env)));
  return id;
}

test("AC32: when the browser is closed from outside the job ends browser-crashed, and the agent, tool and browser are gone", needs, async () => {
  const env = shared;
  const w = await world(env);
  const id = await hold(env, w);
  const line = (await mainBrowser(env))!;
  process.kill(Number(line.trim().split(/\s+/)[0]), "SIGKILL");
  const job = await settled(env, id);
  assert.deepEqual([job.status, job.errorCode], ["failed", "browser-crashed"], JSON.stringify(listJobEvents(env.db, id)));
  assert.ok(listJobEvents(env.db, id).some((event) => event.code === "failed" && event.detail.code === "browser-crashed"));
  await leftovers(env, true);
});

test("AC33: when the environment is marked production, has its allowed origins changed or is deleted, the job ends environment-changed, and the agent, tool and browser are gone", needs, async () => {
  const env = shared;
  for (const [name, change] of [
    ["marked production", (w: World) => env.send("PATCH", `/environments/${w.environmentId}`, { production: true })],
    ["allowed origins changed", (w: World) => env.send("PATCH", `/environments/${w.environmentId}`, { allowedOrigins: ["https://elsewhere.example.test"] })],
    ["deleted", (w: World) => env.send("DELETE", `/environments/${w.environmentId}`)],
  ] as const) {
    const w = await world(env);
    const id = await hold(env, w);
    const changed = await change(w);
    assert.ok(changed.status < 300, `${name}: ${JSON.stringify(changed.json)}`);
    const job = await settled(env, id);
    assert.deepEqual([job.status, job.errorCode], ["failed", "environment-changed"], `${name}: ${JSON.stringify(listJobEvents(env.db, id))}`);
    await leftovers(env, true);
  }
});

// ---------------------------------------------------------------- 58: cancel

test("AC58: a cancel is 204, the agent's process tree ends within 10 seconds, the job is cancelled, the cost so far is kept and nothing is left", needs, async () => {
  const env = shared;
  const w = await world(env, { cases: 2 });
  const [first, second] = w.cases as [World["cases"][number], World["cases"][number]];
  await setFake({ default: "ok", byKey: { [second.key]: "hang" }, cost: { [first.key]: 0.25 } });
  const id = await startJob(env, w);
  await until("the second pass to hold the agent", async () => (await readLines(F.children)).length > 0 && (await runsLog()).length === 2);
  const pids = [...(await runsLog()).map((run) => run.pid as number), ...(await readLines(F.children)).map(Number)];
  const cancelled = await env.send("POST", `/jobs/${id}/cancel`);
  assert.equal(cancelled.status, 204);
  await until("the agent's process tree to end (within 10 s of the cancel)", () => !pids.some(alive), 10_000);
  const job = await settled(env, id);
  assert.equal(job.status, "cancelled");
  assert.equal(getJob(env.db, id).costUsd, 0.25, "the cost of the finished pass is kept");
  assert.ok(codes(env, id).includes("case-written"), "the first case was written before the cancel");
  await leftovers(env, true);
});

// ---------------------------------------------------------------- rework: one pass over all the cases with the reviewer note

const NOTE = "Use role locators and name the page in each title, canary-rework-note";
const reworkOf = (env: Env, id: string, note = NOTE) => env.send("POST", `/jobs/${id}/request-changes`, { note });

test("rework: request-changes runs ONE pass over all the cases with the reviewer's note in its prompt, the cost is added to the job and nothing is left", needs, async () => {
  const env = shared;
  const w = await world(env, { cases: 2 });
  const [a, b] = w.cases as [World["cases"][number], World["cases"][number]];
  await setFake({ default: "ok", cost: { [a.key]: 0.25, [b.key]: 0.25 } });
  const id = await startJob(env, w);
  assert.equal((await settled(env, id)).status, "review");
  const before = { runs: (await runsLog()).length, cost: getJob(env.db, id).costUsd, events: codes(env, id).length };
  assert.equal(before.runs, 2, "the first job made one pass per case");
  const accepted = await reworkOf(env, id);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.json));
  assert.equal((await settled(env, id)).status, "review", JSON.stringify(listJobEvents(env.db, id).slice(before.events)));
  const runs = await runsLog();
  assert.equal(runs.length - before.runs, 1, "one agent run for the rework, not one per case");
  const later = listJobEvents(env.db, id).slice(before.events);
  assert.deepEqual(later.filter((event) => event.code === "case-started").map((event) => event.detail.key).sort(), [a.key, b.key].sort(), "every case is in the pass");
  assert.deepEqual(later.filter((event) => event.code === "case-written").map((event) => event.detail.key).sort(), [a.key, b.key].sort());
  assert.equal(later.filter((event) => event.code === "pass-cost").length, 1, "one pass-cost event");
  assert.ok(codes(env, id).includes("changes-requested"));
  // The newest prompt: both cases and the reviewer's words.
  const newest = (await readdir(F.prompts)).map((name) => name).filter((name) => name.startsWith(runs.at(-1)!.key + "-" + runs.at(-1)!.pid));
  assert.equal(newest.length, 1);
  const prompt = await readFile(join(F.prompts, newest[0]!), "utf8");
  assert.ok(prompt.includes(NOTE), "the reviewer's note is in the prompt");
  assert.deepEqual(casesIn(prompt).map((item) => item.key).sort(), [a.key, b.key].sort(), "both cases are in the one prompt");
  assert.equal(getJob(env.db, id).costUsd, before.cost + 0.25, "the rework's cost is added to the job's");
  await leftovers(env, true);
});

test("rework: a change outside the test folder during a rework ends the rework forbidden-change naming the file; the job goes back to review with the reviewed change and changes-failed {code, file}", needs, async () => {
  const env = shared;
  const w = await world(env, { workingDir: "tests" });
  await setFake({ default: "ok" });
  const id = await startJob(env, w);
  assert.equal((await settled(env, id)).status, "review");
  const reviewed = (await env.send("GET", `/jobs/${id}/diff`)).json;
  assert.ok(reviewed.files.length > 0, "a reviewed change exists");
  // The rework's agent writes a file outside the working folder.
  await setFake({ default: "outside" });
  const accepted = await reworkOf(env, id);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.json));
  const job = await settled(env, id);
  assert.deepEqual([job.status, job.errorCode], ["review", "forbidden-change"], JSON.stringify(listJobEvents(env.db, id)));
  const failed = listJobEvents(env.db, id).findLast((event) => event.code === "changes-failed");
  assert.deepEqual([failed?.detail.code, failed?.detail.file], ["forbidden-change", "src/leak.mjs"]);
  assert.equal(codes(env, id).includes("failed"), false, "the job did not end failed");
  // The reviewed change is what the diff still shows, and the stray file is gone from the worktree.
  const diff = await env.send("GET", `/jobs/${id}/diff`);
  assert.equal(diff.status, 200);
  assert.deepEqual(diff.json.files.map((file: Json) => file.path), reviewed.files.map((file: Json) => file.path));
  assert.equal((await readdir(join(getJob(env.db, id).worktree!, "src")).catch(() => [] as string[])).includes("leak.mjs"), false, "src/leak.mjs is not left in the worktree");
  await leftovers(env, true);
});

test("verify: an authoring job whose environment's test account was unconfirmed meanwhile is refused 409 confirmation-required and starts no run; confirmed again it runs", needs, async () => {
  const env = shared;
  const w = await world(env);
  await setFake({ default: "ok" });
  const id = await startJob(env, w);
  assert.equal((await settled(env, id)).status, "review");
  const confirmed = (env.db.prepare("SELECT confirmed_at AS at FROM environment_test_accounts WHERE environment_id = ?").get(w.environmentId) as { at: string | null }).at;
  assert.ok(confirmed, "the account was confirmed to start the job (control)");
  const runCount = () => (env.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  const before = { runs: runCount(), verify: getJob(env.db, id).verifyRunId };
  env.db.prepare("UPDATE environment_test_accounts SET confirmed_at = NULL WHERE environment_id = ?").run(w.environmentId);
  const refused = await env.send("POST", `/jobs/${id}/verify`);
  assert.deepEqual([refused.status, refused.json.error], [409, "confirmation-required"], JSON.stringify(refused.json));
  assert.deepEqual({ runs: runCount(), verify: getJob(env.db, id).verifyRunId }, before, "no run was made");
  assert.equal(getJob(env.db, id).status, "review");
  env.db.prepare("UPDATE environment_test_accounts SET confirmed_at = ? WHERE environment_id = ?").run(confirmed, w.environmentId);
  const accepted = await env.send("POST", `/jobs/${id}/verify`);
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  await until("the verification run to end", () => {
    const row = env.db.prepare("SELECT status FROM runs WHERE id = ?").get(accepted.json.id) as { status: string };
    return !["queued", "running"].includes(row.status);
  }, 120_000);
});

// ---------------------------------------------------------------- 66: stop

test("AC66: stopping the manager mid-job closes the browser and deletes the run folder before stop returns", needs, async () => {
  const env = await boot();
  const w = await world(env);
  const id = await hold(env, w);
  await env.agent.stop(30_000);
  assert.equal(getJob(env.db, id).status === "running", false, "the job is not left running");
  assert.equal((await processes()).some((line) => line.includes(`/${basename(env.base)}/data/sign-in/`)), false, "no browser once stop has returned");
  assert.deepEqual(await readdir(join(env.dataDir, "sign-in")).catch(() => []), [], "the run folder is gone");
});

const needsDarwin = { ...needs, skip: needs.skip || (process.platform === "darwin" ? false : "the server lists the browser provider only on macOS, so a real server child cannot run the job elsewhere") };
test("AC66: SIGTERM to a server child mid-job: the browser is closed, the run folder deleted and the agent gone before the process exits, and the exit is clean", needsDarwin, async () => {
  // A real server process: the fake CLI is `claude` on its PATH, and its provider record is stored first, so detectProviders verifies it.
  const base = await mkdtemp(join(tmpdir(), "tb054b-job-c-"));
  const bin = join(base, "bin");
  await mkdir(bin);
  await setFake({ default: "hang" });
  await writeFile(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(root, "claude.mjs")}" "$@"\n`, { mode: 0o755 });
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  setMeta(db, "isolation.claude-restricted-browser", JSON.stringify({ version: "9.9.9 (fake)", probe: 3, at: new Date().toISOString() }));
  setCodeJobsAllowed(db, true);
  setToolIsolationAllowed(db, true);
  db.close();
  const port = await freePort();
  const token = "e2e-token-0123456789abcdef";
  const stderr: string[] = [];
  const child: ChildProcess = spawn(process.execPath, [join(REPO_ROOT, "apps/server/src/main.ts"), "--port", String(port), "--data-dir", dataDir, "--insecure-memory-key", "--insecure-token", token], {
    env: { ...process.env, PATH: bin + ":" + (process.env.PATH ?? ""), TEST_BENCH_BROWSER: browserPath! },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr!.on("data", (chunk) => stderr.push(String(chunk)));
  const exited = new Promise<number | null>((done) => child.once("close", (code) => done(code)));
  try {
    const origin = `http://127.0.0.1:${port}`;
    await until("the server child to answer", () => fetch(origin + "/healthz").then((r) => r.ok, () => false), 60_000);
    const call = async (method: string, path: string, json?: unknown) => {
      const r = await fetch(origin + "/api/v1" + path, { method, headers: { Cookie: `test_bench_session=${token}`, Origin: origin, ...(json ? { "Content-Type": "application/json" } : {}) }, body: json ? JSON.stringify(json) : undefined });
      return { status: r.status, json: await r.json().catch(() => null) as Json };
    };
    const project = (await call("POST", "/projects", { name: "Child" })).json.id as string;
    const repo = (await call("POST", `/projects/${project}/repositories`, { name: "repo", location: repoDir, defaultBranch: "main" })).json.id as string;
    const suite = (await call("POST", `/projects/${project}/suites`, { name: "Suite", kind: "vitest", repositoryId: repo })).json.id as string;
    const environment = (await call("POST", `/projects/${project}/environments`, { name: "chosen", baseUrl: app.origin })).json.id as string;
    for (const [name, value] of [["TB_USER", USER_VALUE], ["TB_PASS", PASS_VALUE]] as const) assert.equal((await call("PUT", `/projects/${project}/secrets`, { environmentId: environment, name, kind: "env", value })).status < 300, true);
    assert.equal((await call("PUT", `/environments/${environment}/test-account`, { signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "TB_USER", passwordSecret: "TB_PASS", noPersonalData: true })).status, 200);
    const caseKey = nextKey();
    const made = await call("POST", `/projects/${project}/cases`, { key: caseKey, title: caseKey, steps: [{ action: "Open", expected: "Opens" }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const started = await call("POST", `/projects/${project}/jobs`, { scenario: "author-cases", environmentId: environment, suiteId: suite, caseIds: [made.json.id] });
    assert.equal(started.status, 201, JSON.stringify(started.json));
    const holding = `/${basename(base)}/data/sign-in/`;
    await until("the agent and the browser to be up in the child", async () => (await runsLog()).length > 0 && (await readLines(F.children)).length > 0 && (await processes()).some((line) => line.includes(holding)), 90_000);
    const pids = [...(await runsLog()).map((run) => run.pid as number), ...(await readLines(F.children)).map(Number)];
    child.kill("SIGTERM");
    const code = await exited;
    assert.equal(code, 0, stderr.join(""));
    // When the process is gone, so are the browser, the run folder and the agent: nothing waits on a later sweep.
    assert.equal((await processes()).some((line) => line.includes(holding)), false, "browser left after the exit");
    assert.deepEqual(await readdir(join(dataDir, "sign-in")).catch(() => []), [], "run folder left after the exit");
    assert.equal(pids.some(alive), false, "agent left after the exit");
    assert.ok(stderr.join("").includes("[shutdown] agents"), "the agents stage ran: " + stderr.join(""));
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await exited;
    for (const line of await processes()) if (line.includes(`/${basename(base)}/`)) kill(Number(line.trim().split(/\s+/)[0]));
    await rm(base, { recursive: true, force: true });
  }
});
