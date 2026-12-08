// TB-054 slice 054b step b-2 (task T7), start half: the `author-cases` job's start gates, queue and restart rules over HTTP, with no real
// browser. Criteria 1 to 11, 28, 29, 30, 59, 60 and 73 (the job halves), 62, 63, 64, 70 and 75, the order of the start checks, and the
// turn re-checks of a queued job (ADR 0076 decision 1). Contract: private TB-054b-tasks.md sections 3.7 and 4.
//
// How a job is held without a browser: TEST_BENCH_BROWSER names a fake "browser" (a node process that logs its launch and never speaks the
// pipe protocol), so a started job waits in its sign-in step until a test cancels it. The launch log is also the control for "no browser was
// launched": a refused or re-refused job leaves its line count where it was. The fake `claude` of the job file is not needed here, but the
// provider's command logs when it is ever run, and every test asserts it never was. Real-browser and fake-CLI acceptance is in
// tb054b-author-job.test.ts. A local and a hosted server run with their own data. No test sleeps; waits are polls with a message.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Provider } from "@test-bench/agent";
import { bootstrapAdmin, createCase, createJob, createRepository, createSuite, type Db, getJob, listAudit, listJobEvents, openDb, prepareDataDir, setAiEnabled, setCodeJobsAllowed, setToolIsolationAllowed, updateJob } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const NO_UUID = "00000000-0000-4000-8000-000000000000";
const USER_VALUE = "canary-054b-start-user-value";
const PASS_VALUE = "canary-054b-start-pass-value";
const POSIX = process.platform !== "win32";
const SKIP = POSIX ? false : "the job runs a Claude write agent, which Windows refuses (containment-unavailable); the macOS-only job is not proven there";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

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

// ---------------------------------------------------------------- the fake browser and the fake agent (both only log)

let root: string;
let launchLog: string;
let agentLog: string;
const lines = (file: string) => {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};
const launches = () => lines(launchLog);
const agentRuns = () => lines(agentLog);
/** The launch count when the test's world was made: a wait for "the first browser" counts the test's own launches, not the file's. */
let launchBase = 0;
const firstLaunched = () => launches() > launchBase;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "tb054b-start-"));
  launchLog = join(root, "browser-launches.log");
  agentLog = join(root, "agent-runs.log");
  const bin = join(root, "bin");
  await mkdir(bin);
  // The fake browser keeps its command line (the run folder token is in it), so the product's own kill by token reaches it.
  await writeFile(join(bin, "hang.mjs"), "setInterval(() => {}, 1000);\n");
  await writeFile(join(bin, "browser"), `#!/bin/sh\necho launched >> "${launchLog}"\nexec "${process.execPath}" "${join(bin, "hang.mjs")}" "$@"\n`, { mode: 0o755 });
  await writeFile(join(bin, "agent.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(agentLog)}, "run\\n");\nprocess.stdin.resume();\nprocess.stdin.on("end", () => console.log(JSON.stringify({ type: "result", is_error: false, result: "x", total_cost_usd: 0 })));\n`);
  // A write agent that never ends: an `automate-cases` job started with it holds its cases busy until cancelled.
  await writeFile(join(bin, "slow-agent.mjs"), `process.stdin.resume();\nsetInterval(() => {}, 1000);\n`);
  process.env.TEST_BENCH_BROWSER = join(bin, "browser");
});

after(async () => {
  for (const env of booted) await env.close();
  await rm(root, { recursive: true, force: true });
});

const browserProvider = (verified: boolean): Provider => ({
  id: "claude-restricted-browser",
  label: "Claude Code restricted mode with the Test Bench browser",
  agent: "claude",
  capability: "write",
  isolation: "tool",
  available: true,
  version: "9.9.9 (fake)",
  verified,
  detail: "",
  command: [process.execPath, join(root, "bin", "agent.mjs")],
  commands: false,
  browserTool: true,
});
const slowWriter: Provider = {
  id: "script-write",
  label: "script-write",
  agent: "script",
  capability: "write",
  isolation: "os",
  available: true,
  version: "test",
  verified: true,
  detail: "",
  command: [process.execPath, "-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
};

// ---------------------------------------------------------------- one server (local or hosted) per boot

interface Env {
  db: Db;
  vault: Vault;
  runs: RunManager;
  agent: AgentManager;
  dataDir: string;
  base: string;
  hosted: boolean;
  /** `who`: a hosted account name, or null for no session; ignored in local mode. */
  send: (method: string, path: string, who: string | null, json?: unknown) => Promise<{ status: number; json: Json }>;
  close: () => Promise<void>;
}
const booted: Env[] = [];

async function boot(hosted: boolean): Promise<Env> {
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb054b-start-h-" : "tb054b-start-l-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  // main.ts sets this from the public origin; the test harness builds the server by hand.
  (agent as unknown as { hosted: boolean }).hosted = hosted;
  agent.providerSource = async () => [browserProvider(true), slowWriter];
  setCodeJobsAllowed(db, true);
  setToolIsolationAllowed(db, true);
  await agent.providers(true);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const cookies: Record<string, string> = {};
  const raw = (method: string, path: string, headers: Record<string, string>, body?: Buffer) =>
    new Promise<{ status: number; cookie: string; bytes: Buffer }>((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, bytes: Buffer.concat(chunks) }));
      });
      req.on("error", fail);
      req.end(body);
    });
  const send: Env["send"] = async (method, path, who, json) => {
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(hosted ? (who ? { Cookie: cookies[who]! } : {}) : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, "/api/v1" + path, headers, json === undefined ? undefined : Buffer.from(JSON.stringify(json)));
    return { status: res.status, json: res.bytes.length ? JSON.parse(res.bytes.toString("utf8")) : null };
  };
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    const login = async (username: string) => (await raw("POST", "/api/v1/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ username, password: PASSWORD })))).cookie;
    cookies.admin = await login("admin");
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [
      { username: "lead.one", password: PASSWORD },
      { username: "viewer.u", password: PASSWORD },
      { username: "outsider", password: PASSWORD },
      { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["lead.one", "viewer.u", "outsider", "client.qa"]) cookies[username] = await login(username);
  }
  const env: Env = {
    db,
    vault,
    runs,
    agent,
    dataDir,
    base,
    hosted,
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

// ---------------------------------------------------------------- data

let counter = 0;
const rows = (db: Db, sql: string, ...args: string[]) => db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
const jobRows = (db: Db) => (db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n;
const worktrees = (env: Env) => readdir(join(env.dataDir, "worktrees")).catch(() => [] as string[]);

interface World {
  projectId: string;
  suiteId: string;
  repositoryId: string;
  environmentId: string;
  /** Ready cases made so far, oldest first. */
  cases: Array<{ id: string; key: string }>;
}
const steps = [
  { action: "Open the page", expected: "It loads" },
  { action: "Sign out", expected: "The sign-in page shows" },
];
function newCase(env: Env, world: World, extra: Record<string, unknown> = {}) {
  const key = "AU-" + ++counter;
  const made = createCase(env.db, world.projectId, { key, title: key + " case", steps, ...extra });
  const entry = { id: made.id, key };
  world.cases.push(entry);
  return entry;
}
/** An environment with a test account (confirmed) and its two secrets scoped to it; `recipe` false leaves the account out. */
async function newEnvironment(env: Env, projectId: string, who: string | null, o: { name?: string; production?: boolean; account?: boolean; secrets?: boolean; baseUrl?: string } = {}) {
  const made = await env.send("POST", `/projects/${projectId}/environments`, who, { name: o.name ?? "staging" + ++counter, baseUrl: o.baseUrl ?? "http://127.0.0.1:9", production: o.production ?? false });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const id = made.json.id as string;
  if (o.secrets !== false)
    for (const [name, value] of [["TB_USER", USER_VALUE], ["TB_PASS", PASS_VALUE]] as const) env.vault.set({ projectId, environmentId: id, name, kind: "env", value });
  // The test-account route is local only (a hosted instance has no job to prepare for).
  if (o.account !== false && !o.production && !env.hosted) {
    const saved = await env.send("PUT", `/environments/${id}/test-account`, who, {
      signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "TB_USER", passwordSecret: "TB_PASS", noPersonalData: true,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
  }
  return id;
}
async function world(env: Env, who: string | null = null): Promise<World> {
  launchBase = launches();
  const made = await env.send("POST", "/projects", env.hosted ? "admin" : who, { name: "Author " + ++counter, ...(env.hosted ? { lead: "lead.one" } : {}) });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const projectId = made.json.id as string;
  const repo = join(env.base, "repo-" + ++counter);
  await mkdir(join(repo, "tests"), { recursive: true });
  await writeFile(join(repo, "tests", ".gitkeep"), "");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  const repositoryId = createRepository(env.db, projectId, { name: "repo", location: repo, defaultBranch: "main" }).id;
  const suiteId = createSuite(env.db, projectId, { name: "E2E", kind: "playwright", repositoryId }).id;
  const w: World = { projectId, suiteId, repositoryId, environmentId: "", cases: [] };
  w.environmentId = await newEnvironment(env, projectId, env.hosted ? "lead.one" : who);
  newCase(env, w);
  return w;
}
const body = (w: World, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  scenario: "author-cases",
  title: "Write tests",
  environmentId: w.environmentId,
  suiteId: w.suiteId,
  caseIds: [w.cases[0]!.id],
  ...extra,
});
const start = (env: Env, w: World, extra: Record<string, unknown> = {}, who: string | null = null) => env.send("POST", `/projects/${w.projectId}/jobs`, who, body(w, extra));
const refused = (reply: { status: number; json: Json }, status: number, code: string, field?: string) =>
  assert.deepEqual([reply.status, reply.json.error, reply.json.field], [status, code, field], JSON.stringify(reply.json));
const jobOf = async (env: Env, id: string) => (await env.send("GET", `/jobs/${id}`, null)).json as Json;
const ended = ["failed", "cancelled", "review", "rejected", "accepted", "committed", "pushed", "merge-request"];

/** Cancels every running or queued job of the server and waits until none is left (a pump may start a queued one meanwhile). */
async function drain(env: Env) {
  await until("every job to leave running and queued", async () => {
    const open = rows(env.db, "SELECT id FROM agent_jobs WHERE status IN ('running', 'queued')") as Array<{ id: string }>;
    for (const { id } of open) await env.send("POST", `/jobs/${id}/cancel`, "lead.one");
    return open.length === 0;
  });
}
/** Each test that starts a job releases its slots at the end, so the next test sees an idle manager. */
const release = (t: TestContext, env: Env) => t.after(() => drain(env));

let local: Env;
let hosted: Env;
before(async () => {
  if (!POSIX) return;
  local = await boot(false);
  hosted = await boot(true);
}, { timeout: 60_000 });

const NOTHING_STORED = "a refusal leaves no job row, no worktree, no browser and no agent";
/** Runs `attempt` and checks that it stored nothing and launched nothing. */
async function storesNothing(env: Env, attempt: () => Promise<void>) {
  const before = { jobs: jobRows(env.db), trees: await worktrees(env), browsers: launches(), agents: agentRuns() };
  await attempt();
  assert.deepEqual({ jobs: jobRows(env.db), trees: await worktrees(env), browsers: launches(), agents: agentRuns() }, before, NOTHING_STORED);
}

// ---------------------------------------------------------------- 1, 2, 3, 30: who may start, and the switches

test("AC1: with the code-jobs switch off the start is refused code-jobs-off, nothing is stored and no browser is launched", { skip: SKIP }, async (t) => {
  const w = await world(local);
  setCodeJobsAllowed(local.db, false);
  t.after(() => setCodeJobsAllowed(local.db, true));
  await storesNothing(local, async () => refused(await start(local, w), 400, "code-jobs-off", "scenario"));
});

test("AC2: an account without ai.use gets 403 on start and on the list, a non-member 404 (hosted, switch on)", { skip: SKIP }, async () => {
  const w = await world(hosted);
  assert.equal((await hosted.send("PUT", `/projects/${w.projectId}/members`, "lead.one", { username: "viewer.u", roleId: "viewer" })).status, 200);
  for (const [who, status] of [["viewer.u", 403], ["outsider", 404]] as const) {
    assert.equal((await start(hosted, w, {}, who)).status, status, who + " start");
    assert.equal((await hosted.send("GET", `/projects/${w.projectId}/jobs`, who)).status, status, who + " list");
    assert.equal((await hosted.send("GET", `/projects/${w.projectId}/authoring-environments`, who)).status, status, who + " environments");
  }
  assert.equal(jobRows(hosted.db), 0);
});

test("AC3: an external account gets 403 on the job list, on a start and on the eligible-environment list, and sees no job", { skip: SKIP }, async () => {
  const w = await world(hosted);
  assert.equal((await hosted.send("PUT", `/projects/${w.projectId}/members`, "lead.one", { username: "client.qa", roleId: "viewer" })).status, 200);
  const job = createJob(hosted.db, { projectId: w.projectId, scenario: "author-cases" as never, title: "seen only by the lead", provider: "claude-restricted-browser", agent: "claude", input: {} });
  assert.equal((await hosted.send("GET", `/projects/${w.projectId}/jobs`, "client.qa")).status, 403);
  assert.equal((await start(hosted, w, {}, "client.qa")).status, 403);
  assert.equal((await hosted.send("GET", `/projects/${w.projectId}/authoring-environments`, "client.qa")).status, 403);
  assert.equal((await hosted.send("GET", `/jobs/${job.id}`, "client.qa")).status, 403);
  // Control: the lead reads the same list and the same job, so the 403 is the account's, not a missing job.
  const list = await hosted.send("GET", `/projects/${w.projectId}/jobs`, "lead.one");
  assert.deepEqual([list.status, list.json.map((item: Json) => item.id)], [200, [job.id]]);
  assert.equal((await hosted.send("GET", `/jobs/${job.id}`, "lead.one")).status, 200);
});

test("AC30: a hosted instance refuses the start code-jobs-off for any account, the admin included, whatever the switch says", { skip: SKIP }, async () => {
  const w = await world(hosted);
  assert.equal((await hosted.send("GET", "/agent/settings", "admin")).json.codeJobs, true, "the switch is on");
  await storesNothing(hosted, async () => {
    for (const who of ["admin", "lead.one"]) refused(await start(hosted, w, {}, who), 400, "code-jobs-off", "scenario");
  });
  // Off, too: the same answer (the switch is not what decides).
  setCodeJobsAllowed(hosted.db, false);
  try {
    refused(await start(hosted, w, {}, "admin"), 400, "code-jobs-off", "scenario");
  } finally {
    setCodeJobsAllowed(hosted.db, true);
  }
  // The eligible-environment route is local only: the rule passes for the lead, then the handler answers 404.
  assert.equal((await hosted.send("GET", `/projects/${w.projectId}/authoring-environments`, "lead.one")).status, 404);
});

test("AC59: a cancel by an account without ai.use is 403 and by a non-member 404; an account with ai.use passes the rule (hosted)", { skip: SKIP }, async () => {
  const w = await world(hosted);
  assert.equal((await hosted.send("PUT", `/projects/${w.projectId}/members`, "lead.one", { username: "viewer.u", roleId: "viewer" })).status, 200);
  const job = createJob(hosted.db, { projectId: w.projectId, scenario: "author-cases" as never, title: "cancel target", provider: "claude-restricted-browser", agent: "claude", input: {} });
  assert.equal((await hosted.send("POST", `/jobs/${job.id}/cancel`, "viewer.u")).status, 403);
  assert.equal((await hosted.send("POST", `/jobs/${job.id}/cancel`, "outsider")).status, 404);
  // Control: the lead passes the rule; the job is not running in this process, so the handler answers not-running.
  const lead = await hosted.send("POST", `/jobs/${job.id}/cancel`, "lead.one");
  assert.deepEqual([lead.status, lead.json.error], [400, "not-running"]);
});

// ---------------------------------------------------------------- 4, 5, 60, 73: environments

test("AC4: a project with no environment, or only one marked production, is refused environment-required when no environment is sent", { skip: SKIP }, async () => {
  const w = await world(local);
  const { environmentId: _, ...withoutEnvironment } = body(w);
  await storesNothing(local, async () => {
    refused(await local.send("POST", `/projects/${w.projectId}/jobs`, null, withoutEnvironment), 400, "environment-required", "environmentId");
    // A null or empty id counts as missing.
    for (const environmentId of [null, ""]) refused(await start(local, w, { environmentId }), 400, "environment-required", "environmentId");
  });
  // A project with no environment at all gets the same code.
  const w2 = await world(local);
  assert.equal((await local.send("DELETE", `/environments/${w2.environmentId}`, null)).status, 204);
  await storesNothing(local, async () => refused(await local.send("POST", `/projects/${w2.projectId}/jobs`, null, { ...body(w2), environmentId: undefined }), 400, "environment-required", "environmentId"));
  // A project whose only environment is marked production: it is not offered either (criterion 5), and the start with no id says the same.
  const w3 = await world(local);
  assert.equal((await local.send("PATCH", `/environments/${w3.environmentId}`, null, { production: true })).status, 200);
  assert.deepEqual((await local.send("GET", `/projects/${w3.projectId}/authoring-environments`, null)).json, { environments: [] });
  await storesNothing(local, async () => refused(await local.send("POST", `/projects/${w3.projectId}/jobs`, null, { ...body(w3), environmentId: undefined }), 400, "environment-required", "environmentId"));
});

test("AC5 AC60 AC73: the eligible list holds every environment not marked production, by name, ready only with a confirmed account and both secrets, with the reason otherwise", { skip: SKIP }, async () => {
  const w = await world(local);
  const make = (name: string, o: Parameters<typeof newEnvironment>[3] = {}) => newEnvironment(local, w.projectId, null, { name, ...o });
  const ready = await make("b-ready");
  const noAccount = await make("c-no-account", { account: false });
  const unconfirmed = await make("d-unconfirmed");
  local.db.prepare("UPDATE environment_test_accounts SET confirmed_at = NULL WHERE environment_id = ?").run(unconfirmed);
  const noSecret = await make("e-no-secret");
  for (const secret of local.vault.list(w.projectId).filter((item) => item.environmentId === noSecret && item.name === "TB_PASS")) local.vault.delete(secret.id);
  await make("a-production", { production: true });
  const listed = await local.send("GET", `/projects/${w.projectId}/authoring-environments`, null);
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  assert.deepEqual(Object.keys(listed.json), ["environments"]);
  const names = listed.json.environments.map((item: Json) => item.name);
  assert.deepEqual(names, [...names].sort(), "name order");
  assert.equal(names.includes("a-production"), false, "criterion 5: a production environment is not offered");
  const byName = new Map<string, Json>(listed.json.environments.map((item: Json) => [item.name, item]));
  assert.deepEqual(
    ["b-ready", "c-no-account", "d-unconfirmed", "e-no-secret"].map((name) => [name, byName.get(name)?.ready, byName.get(name)?.reason]),
    [["b-ready", true, null], ["c-no-account", false, "test-account-missing"], ["d-unconfirmed", false, "confirmation-required"], ["e-no-secret", false, "secret-missing"]],
  );
  assert.deepEqual(Object.keys(byName.get("b-ready")!).sort(), ["baseUrl", "id", "name", "ready", "reason"]);
  assert.equal(byName.get("b-ready")!.id, ready);
  assert.equal(byName.get("c-no-account")!.id, noAccount);
  // The environment of the world (a confirmed account) is ready: criterion 73's job half, "listed in the start dialog".
  assert.equal(listed.json.environments.find((item: Json) => item.id === w.environmentId).ready, true);
  // No secret value anywhere in the answer.
  assert.equal(JSON.stringify(listed.json).includes(USER_VALUE) || JSON.stringify(listed.json).includes(PASS_VALUE), false);
});

test("AC6: the id of an environment marked production is refused 409 production-blocked-for-ai, with or without a test account, and before the account checks", { skip: SKIP }, async () => {
  const w = await world(local);
  const production = await newEnvironment(local, w.projectId, null, { production: true, account: false });
  await storesNothing(local, async () => refused(await start(local, w, { environmentId: production }), 409, "production-blocked-for-ai"));
  // An environment that held an account and was then marked production.
  assert.equal((await local.send("PATCH", `/environments/${w.environmentId}`, null, { production: true })).status, 200);
  await storesNothing(local, async () => refused(await start(local, w), 409, "production-blocked-for-ai"));
});

test("AC7: no test account is 409 test-account-missing; a test account whose named secret is missing is 400 secret-missing at that secret's field", { skip: SKIP }, async () => {
  const w = await world(local);
  const bare = await newEnvironment(local, w.projectId, null, { account: false });
  await storesNothing(local, async () => refused(await start(local, w, { environmentId: bare }), 409, "test-account-missing"));
  for (const [name, field] of [["TB_USER", "usernameSecret"], ["TB_PASS", "passwordSecret"]] as const) {
    const environmentId = await newEnvironment(local, w.projectId, null);
    for (const secret of local.vault.list(w.projectId).filter((item) => item.environmentId === environmentId && item.name === name)) local.vault.delete(secret.id);
    await storesNothing(local, async () => refused(await start(local, w, { environmentId }), 400, "secret-missing", field));
  }
});

test("AC60: an account that is not confirmed is refused 409 confirmation-required and is not chosen for the job", { skip: SKIP }, async () => {
  const w = await world(local);
  local.db.prepare("UPDATE environment_test_accounts SET confirmed_at = NULL WHERE environment_id = ?").run(w.environmentId);
  await storesNothing(local, async () => refused(await start(local, w), 409, "confirmation-required"));
  // Control: confirming it again (the same save the dialog makes) lets the same body start.
  const saved = await local.send("PUT", `/environments/${w.environmentId}/test-account`, null, {
    signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "TB_USER", passwordSecret: "TB_PASS", noPersonalData: true,
  });
  assert.equal(saved.status, 200);
  const job = await start(local, w);
  assert.equal(job.status, 201, JSON.stringify(job.json));
  await drain(local);
});

test("AC order row 13: an unknown environment, or one of another project, is refused invalid at environmentId, and the two answers are the same", { skip: SKIP }, async () => {
  const w = await world(local);
  const other = await world(local);
  const unknown = await start(local, w, { environmentId: NO_UUID });
  const foreign = await start(local, w, { environmentId: other.environmentId });
  refused(unknown, 400, "invalid", "environmentId");
  assert.deepEqual(foreign, unknown, "no id is confirmed");
});

// ---------------------------------------------------------------- 8, 9, 10, 70: cases

test("AC8: a case that is not ready, or has a step without an expected result, is refused 409 case-not-ready naming the case key", { skip: SKIP }, async () => {
  const w = await world(local);
  const draft = newCase(local, w, { status: "draft" });
  // The cases API refuses an empty expected result, so a case that has one (imported before the rule, or edited in the database) is made by hand.
  const noExpected = newCase(local, w);
  local.db.prepare("UPDATE cases SET steps = ? WHERE id = ?").run(JSON.stringify([{ action: "Open the page", expected: "It loads" }, { action: "Press go", expected: "" }]), noExpected.id);
  await storesNothing(local, async () => {
    refused(await start(local, w, { caseIds: [w.cases[0]!.id, draft.id] }), 409, "case-not-ready", draft.key);
    refused(await start(local, w, { caseIds: [noExpected.id] }), 409, "case-not-ready", noExpected.key);
  });
});

test("AC9: more than 10 cases is refused 400 too-many-cases at caseIds; exactly 10 is accepted", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  while (w.cases.length < 11) newCase(local, w);
  const ids = w.cases.map((item) => item.id);
  await storesNothing(local, async () => {
    refused(await start(local, w, { caseIds: ids }), 400, "too-many-cases", "caseIds");
    // The limit is checked before the ids are: eleven unknown ids give the same code.
    refused(await start(local, w, { caseIds: Array.from({ length: 11 }, () => NO_UUID) }), 400, "too-many-cases", "caseIds");
  });
  const ten = await start(local, w, { caseIds: ids.slice(0, 10) });
  assert.equal(ten.status, 201, JSON.stringify(ten.json));
  assert.equal((await jobOf(local, ten.json.id)).input.caseIds.length, 10);
});

test("AC10 AC70: a case named twice is refused 400 invalid at caseIds; so are empty, not a list, a non-string, an unknown case and another project's case", { skip: SKIP }, async () => {
  const w = await world(local);
  const second = newCase(local, w);
  const other = await world(local);
  const foreignCase = other.cases[0]!.id;
  await storesNothing(local, async () => {
    for (const caseIds of [[second.id, second.id], [w.cases[0]!.id, second.id, w.cases[0]!.id], [], "not a list", [7], [NO_UUID], [foreignCase], [w.cases[0]!.id, foreignCase]])
      refused(await start(local, w, { caseIds }), 400, "invalid", "caseIds");
    const { caseIds: _, ...missing } = body(w);
    refused(await local.send("POST", `/projects/${w.projectId}/jobs`, null, missing), 400, "invalid", "caseIds");
  });
});

test("AC10: a case in a running or a queued author-cases job, or in a running automate-cases job, is refused 409 case-busy naming its key; the case is free after the job ends", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  const [first, second, third] = [w.cases[0]!, newCase(local, w), newCase(local, w)];
  const running = await start(local, w, { caseIds: [first.id] });
  assert.equal(running.status, 201);
  assert.equal((await jobOf(local, running.json.id)).status, "running");
  refused(await start(local, w, { caseIds: [second.id, first.id] }), 409, "case-busy", first.key);
  const queued = await start(local, w, { caseIds: [second.id] });
  assert.equal(queued.json.status, "queued", "a second job of the project waits (criterion 62)");
  refused(await start(local, w, { caseIds: [third.id, second.id] }), 409, "case-busy", second.key);
  // The other direction of the scenario list: an automate-cases job holds its case busy for an authoring job.
  const other = await world(local);
  const held = other.cases[0]!;
  const automate = await local.send("POST", `/projects/${other.projectId}/jobs`, null, { scenario: "automate-cases", title: "Automate", suiteId: other.suiteId, caseIds: [held.id] });
  assert.equal(automate.status, 201, JSON.stringify(automate.json));
  refused(await start(local, other, { caseIds: [held.id] }), 409, "case-busy", held.key);
  // After the jobs end, the same cases start again.
  await drain(local);
  const again = await start(local, w, { caseIds: [first.id, second.id] });
  assert.equal(again.status, 201, JSON.stringify(again.json));
});

// ---------------------------------------------------------------- 28, 29, 75: budget, agent, suite

test("AC28: a budget of 0 or below, above the project ceiling or not a number is refused 400 invalid at budgetUsd; omitted it is 2, or the ceiling when that is lower", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  await storesNothing(local, async () => {
    for (const budgetUsd of [0, -1, 50.01, 51, "x", null, Number.NaN])
      refused(await start(local, w, { budgetUsd }), 400, "invalid", "budgetUsd");
    assert.equal((await local.send("PUT", `/projects/${w.projectId}/ai-budget`, null, { ceiling: 3 })).status, 200);
    refused(await start(local, w, { budgetUsd: 3.01 }), 400, "invalid", "budgetUsd");
  });
  // The ceiling itself is allowed; omitted is the default 2 (under the ceiling 3).
  const atCeiling = await start(local, w, { budgetUsd: 3 });
  assert.equal(atCeiling.status, 201, JSON.stringify(atCeiling.json));
  assert.equal((await jobOf(local, atCeiling.json.id)).input.budgetUsd, 3);
  await drain(local);
  const omitted = await start(local, w);
  assert.equal(omitted.status, 201);
  assert.equal((await jobOf(local, omitted.json.id)).input.budgetUsd, 2);
  await drain(local);
  // A ceiling below the default caps the default.
  assert.equal((await local.send("PUT", `/projects/${w.projectId}/ai-budget`, null, { ceiling: 1 })).status, 200);
  const capped = await start(local, w);
  assert.equal((await jobOf(local, capped.json.id)).input.budgetUsd, 1);
});

test("AC29: an agent other than claude is refused 400 budget-unenforceable at agent; claude and an omitted agent start", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  await storesNothing(local, async () => {
    for (const agent of ["codex", "script", "Claude", ""]) refused(await start(local, w, { agent }), 400, "budget-unenforceable", "agent");
  });
  const claude = await start(local, w, { agent: "claude" });
  assert.equal(claude.status, 201, JSON.stringify(claude.json));
  assert.equal(claude.json.provider, "claude-restricted-browser", "the job runs on the browser provider");
});

test("AC75: a suite of another project and a suite without a repository get the same answer, 400 suite-needs-repository at suiteId", { skip: SKIP }, async () => {
  const w = await world(local);
  const other = await world(local);
  const noRepository = createSuite(local.db, w.projectId, { name: "Bare", kind: "playwright" }).id;
  const foreign = await start(local, w, { suiteId: other.suiteId });
  const bare = await start(local, w, { suiteId: noRepository });
  refused(foreign, 400, "suite-needs-repository", "suiteId");
  assert.deepEqual(bare, foreign, "no id is confirmed");
  await storesNothing(local, async () => void (await start(local, w, { suiteId: other.suiteId })));
});

// ---------------------------------------------------------------- 11: the audit row

test("AC11: a valid start writes an agent.start audit row with the project, the environment (id and name), the case keys and the acting account", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  const second = newCase(local, w);
  const made = await start(local, w, { caseIds: [w.cases[0]!.id, second.id] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const rowsOfJob = listAudit(local.db, 200).filter((entry) => entry.action === "agent.start" && entry.target === made.json.id);
  assert.equal(rowsOfJob.length, 1);
  const entry = rowsOfJob[0]!;
  const name = (await local.send("GET", `/projects/${w.projectId}/environments`, null)).json.find((item: Json) => item.id === w.environmentId).name;
  assert.deepEqual(entry.detail, {
    projectId: w.projectId,
    scenario: "author-cases",
    provider: "claude-restricted-browser",
    agent: "claude",
    environmentId: w.environmentId,
    environment: name,
    caseKeys: `${w.cases[0]!.key},${second.key}`,
  });
  // The account is the actor: the same identity the environment's own audit rows carry in this session.
  const saved = listAudit(local.db, 200).find((item) => item.action === "environment.test-account-set" && item.target === w.environmentId);
  assert.ok(entry.actor && saved?.actor && entry.actor.kind === saved.actor.kind && entry.actor.name === saved.actor.name, JSON.stringify([entry.actor, saved?.actor]));
  // No secret value in the row.
  assert.equal(JSON.stringify(entry).includes(USER_VALUE) || JSON.stringify(entry).includes(PASS_VALUE), false);
  assert.deepEqual((await jobOf(local, made.json.id)).input.caseIds, [w.cases[0]!.id, second.id]);
});

// ---------------------------------------------------------------- the order of the checks

test("AC order: one body that breaks every row is refused by the first failing row, and each repair moves the answer to the next row (rows 2 to 18)", { skip: SKIP }, async () => {
  const w = await world(local);
  const other = await world(local);
  const draft = newCase(local, w, { status: "draft" });
  const noAccount = await newEnvironment(local, w.projectId, null, { account: false });
  const production = await newEnvironment(local, w.projectId, null, { production: true, account: false });
  const unconfirmed = await newEnvironment(local, w.projectId, null);
  local.db.prepare("UPDATE environment_test_accounts SET confirmed_at = NULL WHERE environment_id = ?").run(unconfirmed);
  const missingSecret = await newEnvironment(local, w.projectId, null);
  for (const secret of local.vault.list(w.projectId).filter((item) => item.environmentId === missingSecret && item.name === "TB_USER")) local.vault.delete(secret.id);
  const many = [...w.cases, ...Array.from({ length: 10 }, () => newCase(local, w))].map((item) => item.id);
  const noRepository = createSuite(local.db, w.projectId, { name: "Bare", kind: "playwright" }).id;

  // Every row broken at once.
  const broken: Record<string, unknown> = { scenario: "author-cases", agent: "codex", budgetUsd: 0, suiteId: other.suiteId, caseIds: [...many, ...many], environmentId: production };
  const step = async (change: Record<string, unknown>, status: number, code: string, field?: string) => {
    Object.assign(broken, change);
    refused(await local.send("POST", `/projects/${w.projectId}/jobs`, null, broken), status, code, field);
  };
  await storesNothing(local, async () => {
    setAiEnabled(local.db, false);
    refused(await local.send("POST", `/projects/${w.projectId}/jobs`, null, broken), 400, "ai-disabled", "ai");
    setAiEnabled(local.db, true);
    setCodeJobsAllowed(local.db, false);
    refused(await local.send("POST", `/projects/${w.projectId}/jobs`, null, broken), 400, "code-jobs-off", "scenario");
    setCodeJobsAllowed(local.db, true);
    refused(await local.send("POST", `/projects/${w.projectId}/jobs`, null, broken), 400, "budget-unenforceable", "agent");
    delete broken.agent;
    local.agent.providerSource = async () => [browserProvider(false), slowWriter];
    await local.agent.providers(true);
    refused(await local.send("POST", `/projects/${w.projectId}/jobs`, null, broken), 400, "no-write-provider", "provider");
    local.agent.providerSource = async () => [browserProvider(true), slowWriter];
    await local.agent.providers(true);
    await step({}, 400, "invalid", "budgetUsd");
    await step({ budgetUsd: 2 }, 400, "suite-needs-repository", "suiteId");
    await step({ suiteId: noRepository }, 400, "suite-needs-repository", "suiteId");
    await step({ suiteId: w.suiteId, caseIds: "not a list" }, 400, "invalid", "caseIds");
    await step({ caseIds: [...many, ...many] }, 400, "too-many-cases", "caseIds");
    await step({ caseIds: [w.cases[0]!.id, NO_UUID] }, 400, "invalid", "caseIds");
    await step({ caseIds: [draft.id], environmentId: undefined }, 400, "environment-required", "environmentId");
    await step({ environmentId: other.environmentId }, 400, "invalid", "environmentId");
    await step({ environmentId: production }, 409, "production-blocked-for-ai");
    await step({ environmentId: noAccount }, 409, "test-account-missing");
    await step({ environmentId: unconfirmed }, 409, "confirmation-required");
    await step({ environmentId: missingSecret }, 400, "secret-missing", "usernameSecret");
    await step({ environmentId: w.environmentId }, 409, "case-not-ready", draft.key);
    // Repaired from the top: the case is the one ready case, so the body is valid.
    Object.assign(broken, { caseIds: [w.cases[0]!.id] });
  });
  // Control: the last repair makes a valid body, which starts (so each refusal above was the named row, not a bad fixture).
  const ok = await local.send("POST", `/projects/${w.projectId}/jobs`, null, broken);
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  await drain(local);
});

test("AC order: a busy repository is refused 409 repository-busy after the case checks and before the queue check", { skip: SKIP }, async (t) => {
  const w = await world(local);
  const real = local.runs.repositoryBusy.bind(local.runs);
  t.after(() => void (local.runs.repositoryBusy = real));
  local.runs.repositoryBusy = (id: string) => id === w.repositoryId || real(id);
  await storesNothing(local, async () => refused(await start(local, w), 409, "repository-busy"));
});

// ---------------------------------------------------------------- 62, 63, queue-full: the queue

test("AC62: a second job of the project is accepted queued with its position, and starts when the first ends; another project's job runs at once", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  const [a, b, c] = [w.cases[0]!, newCase(local, w), newCase(local, w)];
  const first = await start(local, w, { caseIds: [a.id] });
  assert.equal(first.status, 201);
  assert.equal(first.json.status, "running");
  assert.equal(first.json.queuePosition ?? null, null, "queuePosition is null unless the job is queued");
  await until("the first job to launch its browser", firstLaunched);
  const second = await start(local, w, { caseIds: [b.id] });
  const third = await start(local, w, { caseIds: [c.id] });
  assert.deepEqual([second.status, second.json.status, second.json.queuePosition], [201, "queued", 1], JSON.stringify(second.json));
  assert.deepEqual([third.status, third.json.status, third.json.queuePosition], [201, "queued", 2], JSON.stringify(third.json));
  assert.deepEqual((await local.send("GET", `/projects/${w.projectId}/jobs`, null)).json.filter((job: Json) => job.status === "queued").map((job: Json) => [job.id, job.queuePosition]).sort(), [[second.json.id, 1], [third.json.id, 2]].sort());
  // Per project: a job of another project runs now, although the first project's job is still running.
  const other = await world(local);
  const parallel = await start(local, other);
  assert.equal(parallel.json.status, "running", "another project is not held back");
  await drain(local); // frees the slots; the pump then starts the oldest queued job of the first project on its own
});

test("AC62: when the first job ends the oldest queued job starts and the next one moves up", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  const [a, b, c] = [w.cases[0]!, newCase(local, w), newCase(local, w)];
  const first = (await start(local, w, { caseIds: [a.id] })).json;
  const second = (await start(local, w, { caseIds: [b.id] })).json;
  const third = (await start(local, w, { caseIds: [c.id] })).json;
  await until("the first job to launch its browser", firstLaunched);
  const launched = launches();
  assert.equal((await local.send("POST", `/jobs/${first.id}/cancel`, null)).status, 204);
  await until("the first job to be cancelled", async () => (await jobOf(local, first.id)).status === "cancelled");
  await until("the second job to start", async () => (await jobOf(local, second.id)).status === "running");
  await until("the second job to launch its browser", () => launches() > launched);
  const now = await jobOf(local, third.id);
  assert.deepEqual([now.status, now.queuePosition], ["queued", 1], "the third job moved up");
  assert.equal((await jobOf(local, second.id)).queuePosition ?? null, null);
});

test("AC63: a queued job that is cancelled is 204, becomes cancelled with an event, and no browser was ever launched for it", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  const [a, b] = [w.cases[0]!, newCase(local, w)];
  await start(local, w, { caseIds: [a.id] });
  await until("the first job to launch its browser", firstLaunched);
  const queued = (await start(local, w, { caseIds: [b.id] })).json;
  assert.equal(queued.status, "queued");
  const launched = launches();
  assert.equal((await local.send("POST", `/jobs/${queued.id}/cancel`, null)).status, 204);
  const cancelled = await jobOf(local, queued.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.queuePosition ?? null, null);
  assert.ok(cancelled.events.some((event: Json) => event.code === "cancelled" || event.code === "cancel-requested"), JSON.stringify(cancelled.events));
  assert.equal(cancelled.events.some((event: Json) => ["browser-launched", "agent-started", "case-started"].includes(event.code)), false, "the job never started");
  // Control: the first job's browser is the only one launched, and cancelling the first job now does not start the cancelled one.
  await drain(local);
  assert.equal(launches(), launched, "no browser for the cancelled job");
  assert.equal((await jobOf(local, queued.id)).status, "cancelled");
  // Cancelling an ended job is still 400 not-running.
  const again = await local.send("POST", `/jobs/${queued.id}/cancel`, null);
  assert.deepEqual([again.status, again.json.error], [400, "not-running"]);
});

test("queue-full: with 10 jobs already queued the next start is refused 400 queue-full; a queued job's cancel makes room", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  while (w.cases.length < 12) newCase(local, w);
  const [runningCase, ...rest] = w.cases;
  await start(local, w, { caseIds: [runningCase!.id] });
  await until("the first job to launch its browser", firstLaunched);
  const queued: string[] = [];
  for (const item of rest.slice(0, 10)) {
    const made = await start(local, w, { caseIds: [item.id] });
    assert.equal(made.json.status, "queued", JSON.stringify(made.json));
    queued.push(made.json.id);
  }
  assert.deepEqual((await jobOf(local, queued[9]!)).queuePosition, 10);
  await storesNothing(local, async () => refused(await start(local, w, { caseIds: [rest[10]!.id] }), 400, "queue-full", "ai"));
  assert.equal((await local.send("POST", `/jobs/${queued[9]}/cancel`, null)).status, 204);
  const room = await start(local, w, { caseIds: [rest[10]!.id] });
  assert.equal(room.json.status, "queued", "after a cancel there is room again");
});

// ---------------------------------------------------------------- the turn re-checks

/** A first job running and a second queued behind it; `change` runs; the first is cancelled; returns the second once it has ended. */
async function turn(change: () => Promise<void> | void, restore: () => Promise<void> | void) {
  const w = await world(local);
  const second = newCase(local, w);
  const first = (await start(local, w)).json;
  await until("the first job to launch its browser", firstLaunched);
  const queued = (await start(local, w, { caseIds: [second.id], budgetUsd: 2 })).json;
  assert.equal(queued.status, "queued");
  const launched = launches();
  await change();
  try {
    assert.equal((await local.send("POST", `/jobs/${first.id}/cancel`, null)).status, 204);
    await until("the queued job to end", async () => ended.includes((await jobOf(local, queued.id)).status));
  } finally {
    await restore();
  }
  assert.equal(launches(), launched, "no browser was launched for the queued job at its turn");
  assert.equal(agentRuns(), 0, "no agent was started");
  return jobOf(local, queued.id);
}
const failedWith = (job: Json, code: string) => {
  assert.deepEqual([job.status, job.errorCode], ["failed", code], JSON.stringify(job.events));
  assert.ok(job.events.some((event: Json) => event.code === "failed" && event.detail.code === code), JSON.stringify(job.events));
};

test("turn re-check: a queued job whose code-jobs switch was turned off meanwhile ends failed code-jobs-off, and no browser starts", { skip: SKIP }, async (t) => {
  release(t, local);
  failedWith(await turn(() => setCodeJobsAllowed(local.db, false), () => setCodeJobsAllowed(local.db, true)), "code-jobs-off");
});

test("turn re-check: a queued job whose AI switch was turned off meanwhile ends failed ai-disabled, and no browser starts", { skip: SKIP }, async (t) => {
  release(t, local);
  failedWith(await turn(() => setAiEnabled(local.db, false), () => setAiEnabled(local.db, true)), "ai-disabled");
});

test("turn re-check: a queued job whose provider is no longer verified ends failed no-write-provider, and no browser starts", { skip: SKIP }, async (t) => {
  release(t, local);
  const restore = async () => {
    local.agent.providerSource = async () => [browserProvider(true), slowWriter];
    await local.agent.providers(true);
  };
  const job = await turn(async () => {
    local.agent.providerSource = async () => [browserProvider(false), slowWriter];
    await local.agent.providers(true);
  }, restore);
  failedWith(job, "no-write-provider");
});

test("turn re-check: a queued job whose tool-isolation allowance was withdrawn meanwhile ends failed no-write-provider, and no browser starts", { skip: SKIP }, async (t) => {
  release(t, local);
  failedWith(await turn(() => setToolIsolationAllowed(local.db, false), () => setToolIsolationAllowed(local.db, true)), "no-write-provider");
});

test("turn re-check: a queued job whose budget is above a ceiling lowered meanwhile ends failed invalid, and no browser starts", { skip: SKIP }, async (t) => {
  release(t, local);
  let project = "";
  const job = await turn(
    async () => {
      project = (rows(local.db, "SELECT project_id AS id FROM agent_jobs WHERE status = 'queued'")[0] as { id: string }).id;
      assert.equal((await local.send("PUT", `/projects/${project}/ai-budget`, null, { ceiling: 0.5 })).status, 200);
    },
    async () => void (await local.send("PUT", `/projects/${project}/ai-budget`, null, { ceiling: 50 })),
  );
  failedWith(job, "invalid");
});

test("turn re-check: a queued job whose repository is busy at its turn ends failed repository-busy, and no browser starts", { skip: SKIP }, async (t) => {
  release(t, local);
  const real = local.runs.repositoryBusy.bind(local.runs);
  const restore = () => void (local.runs.repositoryBusy = real);
  t.after(restore);
  failedWith(await turn(() => void (local.runs.repositoryBusy = () => true), restore), "repository-busy");
});

test("turn: the provider stored on a queued job is the one chosen at its turn, not the one at its start", { skip: SKIP }, async (t) => {
  release(t, local);
  const other: Provider = { ...browserProvider(true), id: "claude-restricted-browser-b", label: "the browser provider, another id" };
  const restore = async () => {
    local.agent.providerSource = async () => [browserProvider(true), slowWriter];
    await local.agent.providers(true);
  };
  t.after(restore);
  const w = await world(local);
  const second = newCase(local, w);
  const first = (await start(local, w)).json;
  await until("the first job to launch its browser", firstLaunched);
  const queued = (await start(local, w, { caseIds: [second.id] })).json;
  assert.deepEqual([queued.status, getJob(local.db, queued.id).provider], ["queued", "claude-restricted-browser"], "stored at the start");
  const launched = launches();
  local.agent.providerSource = async () => [other, slowWriter];
  await local.agent.providers(true);
  assert.equal((await local.send("POST", `/jobs/${first.id}/cancel`, null)).status, 204);
  await until("the queued job to take its turn and launch its browser", () => launches() > launched);
  const now = getJob(local.db, queued.id);
  assert.deepEqual([now.status, now.provider, now.agent], ["running", "claude-restricted-browser-b", "claude"], "stored at the turn");
});

// ---------------------------------------------------------------- rework (request-changes) of an authoring job: its provider and project gates

/** A job of the project that is in review with a worktree, as a finished pass leaves it (the gates answer before any folder is read). */
function reviewJob(env: Env, w: World, scenario: "author-cases" | "automate-cases", provider: Provider) {
  const made = createJob(env.db, {
    projectId: w.projectId,
    scenario,
    title: "In review",
    provider: provider.id,
    agent: provider.agent,
    input: { environmentId: w.environmentId, caseIds: [w.cases[0]!.id], budgetUsd: 2 },
    repositoryId: w.repositoryId,
    suiteId: w.suiteId,
    baseBranch: "main",
  });
  return updateJob(env.db, made.id, { status: "review", worktree: join(env.base, "no-such-worktree") });
}
const rework = (env: Env, id: string) => env.send("POST", `/jobs/${id}/request-changes`, null, { note: "Use role locators" });
const eventCodes = (env: Env, id: string) => listJobEvents(env.db, id).map((event) => event.code);

test("rework: an authoring job in review is refused 400 agent-busy while another authoring job of the project runs, and it starts when none does", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  const reviewed = reviewJob(local, w, "author-cases", browserProvider(true));
  const running = (await start(local, w)).json;
  assert.equal(running.status, "running");
  await until("the running job to launch its browser", firstLaunched);
  const launched = launches();
  await storesNothing(local, async () => refused(await rework(local, reviewed.id), 400, "agent-busy", "ai"));
  assert.deepEqual([getJob(local.db, reviewed.id).status, eventCodes(local, reviewed.id).includes("changes-requested")], ["review", false], "the refused job is as it was");
  assert.equal(launches(), launched, "no second browser");
  // Control: with the other job ended, the same request is accepted, so the refusal above was the running job's.
  assert.equal((await local.send("POST", `/jobs/${running.id}/cancel`, null)).status, 204);
  await until("the first job to end", async () => ended.includes((await jobOf(local, running.id)).status));
  const accepted = await rework(local, reviewed.id);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.json));
  assert.ok(eventCodes(local, reviewed.id).includes("changes-requested"));
});

test("rework: an authoring job whose provider is not the browser provider is refused 400 no-write-provider; a browser provider is refused for an ordinary write job", { skip: SKIP }, async (t) => {
  release(t, local);
  const w = await world(local);
  const authoring = reviewJob(local, w, "author-cases", slowWriter);
  const ordinary = reviewJob(local, w, "automate-cases", browserProvider(true));
  for (const job of [authoring, ordinary]) {
    await storesNothing(local, async () => refused(await rework(local, job.id), 400, "no-write-provider", "provider"));
    assert.equal(getJob(local.db, job.id).status, "review", "the refused job is as it was");
    assert.equal(eventCodes(local, job.id).includes("changes-requested"), false);
  }
  // Control: an ordinary write job on an ordinary write provider passes this gate (it is accepted, then ends back in review with its worktree missing).
  const fine = reviewJob(local, w, "automate-cases", slowWriter);
  assert.equal((await rework(local, fine.id)).status, 202, "the same request with the matching provider is accepted");
  await until("the ordinary rework to end", () => getJob(local.db, fine.id).status !== "running");
  assert.equal(agentRuns(), 0);
});

// ---------------------------------------------------------------- stop: a queued job does not start

test("stop: with a job running and another queued, once stop has begun the queued job never starts: no browser, no agent, no running row", { skip: SKIP }, async () => {
  const env = await boot(false);
  const w = await world(env);
  const second = newCase(env, w);
  const first = (await start(env, w)).json;
  await until("the first job to launch its browser", firstLaunched);
  const queued = (await start(env, w, { caseIds: [second.id] })).json;
  assert.equal(queued.status, "queued");
  const launched = launches();
  await env.agent.stop(30_000);
  assert.equal(["failed", "cancelled"].includes(getJob(env.db, first.id).status), true, "the running job ended: " + getJob(env.db, first.id).status);
  assert.equal(getJob(env.db, queued.id).status === "running", false, "the queued job did not start");
  assert.deepEqual(env.agent.running(), [], "nothing runs once stop has returned");
  assert.equal(launches(), launched, "no browser was launched for the queued job");
  assert.equal(agentRuns(), 0);
});

test("stop: once stop has begun, a start and a rework are refused 503 server-stopping and store nothing, no browser opens", { skip: SKIP }, async () => {
  const env = await boot(false);
  const w = await world(env);
  const reviewed = reviewJob(env, w, "author-cases", browserProvider(true));
  // Control: before the stop the same start is accepted.
  const first = await start(env, w);
  assert.equal(first.status, 201, JSON.stringify(first.json));
  await until("the first job to launch its browser", firstLaunched);
  await env.agent.stop(30_000);
  await storesNothing(env, async () => {
    refused(await start(env, w), 503, "server-stopping");
    refused(await rework(env, reviewed.id), 503, "server-stopping");
  });
  assert.deepEqual([getJob(env.db, reviewed.id).status, eventCodes(env, reviewed.id).includes("changes-requested")], ["review", false], "the reviewed job is as it was");
  assert.deepEqual(env.agent.running(), []);
});

// ---------------------------------------------------------------- 64: restart

test("AC64: at start a job that was running ends failed server-restarted, and so does a queued job; an ended job is left as it is", { skip: SKIP }, async () => {
  const env = await boot(false);
  const w = await world(env);
  const mk = (title: string) => createJob(env.db, { projectId: w.projectId, scenario: "author-cases" as never, title, provider: "claude-restricted-browser", agent: "claude", input: { environmentId: w.environmentId, caseIds: [w.cases[0]!.id] } });
  const [running, queued, done] = [mk("was running"), mk("was queued"), mk("was done")];
  env.db.prepare("UPDATE agent_jobs SET status = 'queued' WHERE id = ?").run(queued.id);
  env.db.prepare("UPDATE agent_jobs SET status = 'failed', error_code = 'agent-timeout' WHERE id = ?").run(done.id);
  assert.equal(getJob(env.db, queued.id).status, "queued");
  const launched = launches();
  // The new process: a manager over the same data.
  const restarted = new AgentManager(env.db, env.vault, env.runs, env.dataDir);
  assert.deepEqual(
    [running, queued, done].map((job) => [getJob(env.db, job.id).status, getJob(env.db, job.id).errorCode]),
    [["failed", "server-restarted"], ["failed", "server-restarted"], ["failed", "agent-timeout"]],
  );
  assert.deepEqual(restarted.running(), [], "nothing is started again");
  assert.equal(launches(), launched, "no browser was launched");
});
