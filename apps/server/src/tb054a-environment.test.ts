// TB-054 slice 054a-1 at the API: the project AI budget ceiling (criteria 54, 55, 56) and the environment test account with its
// personal-data confirmation (criteria 60, 61, 73). A local and a hosted server run here with their own data; a script stands in for
// the text provider. The sign-in check's refusals (criterion 72, and the order of its error codes) are at the end; its browser run
// (criteria 71, 19, 20) is in tb054a-sign-in.test.ts. Each test names its criterion.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Provider } from "@test-bench/agent";
import { bootstrapAdmin, createCase, createRepository, createSuite, type Db, getJob, listJobEvents, openDb, prepareDataDir, setCodeJobsAllowed, updateJob } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const NO_UUID = "00000000-0000-4000-8000-000000000000";
const USER_VALUE = "canary-054a-user-value-do-not-leak";
const PASS_VALUE = "canary-054a-pass-value-do-not-leak";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const TEXT_AGENT = `
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => {
  const step = { action: "Open the page", expected: "It loads" };
  console.log(JSON.stringify({ cases: [{ key: "AI01", title: "AI01 proposed", folder: "AI", priority: "medium", category: "functional", preconditions: [], steps: [step], tags: [], requirementKeys: [] }] }));
});
`;

// A write agent: adds one file to its worktree, so a code job reaches review with a diff.
const WRITE_AGENT = `
import { mkdirSync, writeFileSync } from "node:fs";
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  mkdirSync("tests", { recursive: true });
  writeFileSync("tests/ai.test.mjs", "export {};\\n");
  console.log("Added a test");
});
`;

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
async function until<T>(what: string, read: () => T | false | undefined | null | Promise<T | false | undefined | null>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 50));
  }
}

interface Env {
  db: Db;
  vault: Vault;
  /** A call with the content type and body as given (a string), for what `send` cannot make: no body, a wrong type. */
  sendRaw: (method: string, path: string, contentType: string | null, body: string | null) => Promise<{ status: number; json: Json }>;
  /** The temp folder of this server, for a repository the test builds. */
  base: string;
  /** `who`: a hosted account name, or null for no session; ignored in local mode. */
  send: (method: string, path: string, who: string | null, json?: unknown) => Promise<{ status: number; json: Json }>;
  close: () => Promise<void>;
}

async function boot(hosted: boolean): Promise<Env> {
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-054a-hosted-" : "tb-054a-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const scriptPath = join(base, "text-agent.mjs");
  await writeFile(scriptPath, TEXT_AGENT);
  const text: Provider = { id: "script-text", label: "script-text", agent: "script", capability: "text", isolation: "os", available: true, version: "test", verified: true, detail: "", command: [process.execPath, scriptPath] };
  // A write provider too, for the code jobs below.
  const writeScript = join(base, "write-agent.mjs");
  await writeFile(writeScript, WRITE_AGENT);
  const write: Provider = { ...text, id: "script-write", label: "script-write", capability: "write", command: [process.execPath, writeScript] };
  agent.providerSource = async () => [text, write];
  setCodeJobsAllowed(db, true);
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
  const parsed = (bytes: Buffer) => (bytes.length ? JSON.parse(bytes.toString("utf8")) : null);
  const send: Env["send"] = async (method, path, who, json) => {
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(hosted ? (who ? { Cookie: cookies[who]! } : {}) : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, "/api/v1" + path, headers, json === undefined ? undefined : Buffer.from(JSON.stringify(json)));
    return { status: res.status, json: parsed(res.bytes) };
  };
  const sendRaw: Env["sendRaw"] = async (method, path, contentType, body) => {
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(contentType ? { "Content-Type": contentType } : {}),
      ...(hosted ? { Cookie: cookies.admin! } : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, "/api/v1" + path, headers, body === null ? undefined : Buffer.from(body));
    return { status: res.status, json: parsed(res.bytes) };
  };
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    const login = async (username: string) => (await raw("POST", "/api/v1/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ username, password: PASSWORD })))).cookie;
    cookies.admin = await login("admin");
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [
      { username: "lead.one", password: PASSWORD },
      { username: "member.u", password: PASSWORD },
      { username: "viewer.u", password: PASSWORD },
      { username: "outsider", password: PASSWORD },
      { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["lead.one", "member.u", "viewer.u", "outsider", "client.qa"]) cookies[username] = await login(username);
  }
  return {
    db,
    vault,
    send,
    sendRaw,
    base,
    close: async () => {
      await agent.stop(5000);
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

let local: Env;
let hosted: Env;
let shop: string; // hosted project, led by lead.one
let hostedEnvironment: string; // an environment of shop, with the two secrets
const stderrLog: string[] = [];
let realWrite: typeof process.stderr.write;

const rows = (db: Db, sql: string, ...args: string[]) => db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
const count = (db: Db, sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { n: number }).n;
/** The audit rows of one action, oldest first, detail parsed. */
const audits = (db: Db, action: string): Array<Record<string, any> & { detail: Record<string, unknown> }> =>
  rows(db, "SELECT * FROM audit_log WHERE action = ? ORDER BY id", action).map((row) => ({ ...row, detail: JSON.parse(String(row.detail)) as Record<string, unknown> }));
/** Every text value of every table, as one string. */
function dump(db: Db): string {
  let text = "";
  for (const { name } of rows(db, "SELECT name FROM sqlite_master WHERE type = 'table'") as Array<{ name: string }>)
    text += JSON.stringify(rows(db, `SELECT * FROM "${name}"`), (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v));
  return text;
}

let counter = 0;
const project = async (env: Env) => (await env.send("POST", "/projects", "admin", { name: "Env " + ++counter })).json.id as string;
const environment = async (env: Env, projectId: string, who: string | null, extra: Record<string, unknown> = {}) => {
  const made = await env.send("POST", `/projects/${projectId}/environments`, who, { name: "staging" + ++counter, baseUrl: "https://staging.example.test", ...extra });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return made.json.id as string;
};
/** The two secrets of the recipe, scoped to the environment, with canary values. */
function seed(env: Env, projectId: string, environmentId: string | null, names = ["TB_USER", "TB_PASS"], kind: "env" | "file" = "env") {
  names.forEach((name, at) => env.vault.set({ projectId, environmentId, name, kind, value: at === 0 ? USER_VALUE : PASS_VALUE }));
}
const recipe = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  signInPath: "/login",
  usernameField: "#user",
  passwordField: "#pass",
  submitButton: "button[type=submit]",
  signedInMarker: "#signed-in",
  usernameSecret: "TB_USER",
  passwordSecret: "TB_PASS",
  noPersonalData: true,
  ...extra,
});
const KEYS = ["confirmedAt", "environmentId", "passwordField", "passwordSecret", "signInPath", "signedInMarker", "submitButton", "updatedAt", "usernameField", "usernameSecret"];

before(async () => {
  realWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stderrLog.push(String(chunk));
    return (realWrite as (...args: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  }) as typeof process.stderr.write;
  local = await boot(false);
  hosted = await boot(true);
  shop = (await hosted.send("POST", "/projects", "admin", { name: "Shop", lead: "lead.one" })).json.id as string;
  for (const [username, roleId] of [
    ["member.u", "member"],
    ["viewer.u", "viewer"],
    ["client.qa", "viewer"],
  ] as const)
    assert.equal((await hosted.send("PUT", `/projects/${shop}/members`, "lead.one", { username, roleId })).status, 200, username);
  hostedEnvironment = await environment(hosted, shop, "lead.one");
  seed(hosted, shop, hostedEnvironment);
}, { timeout: 60_000 });

after(async () => {
  process.stderr.write = realWrite;
  await local.close();
  await hosted.close();
});

/** Waits until the job is no longer running, so its agent slot is free for the next start. */
const settled = (env: Env, id: string) => until("the job to leave running", () => (getJob(env.db, id).status !== "running" ? getJob(env.db, id) : false));
const jobs = (env: Env, projectId: string) => count(env.db, "SELECT COUNT(*) AS n FROM agent_jobs WHERE project_id = ?", projectId);
const start = (env: Env, projectId: string, extra: Record<string, unknown> = {}) =>
  env.send("POST", `/projects/${projectId}/jobs`, null, { scenario: "cases-from-requirements", requirement: "3.1 Sum\n\nUsers sum two numbers.", ...extra });
const setCeiling = (env: Env, projectId: string, ceiling: unknown) => env.send("PUT", `/projects/${projectId}/ai-budget`, null, { ceiling });
/** A project with a git repository, a suite that uses it and one case: what a code job (automate-cases) needs to start. */
async function codeProject(env: Env) {
  const id = await project(env);
  const repo = join(env.base, "repo-" + ++counter);
  await mkdir(join(repo, "tests"), { recursive: true });
  await writeFile(join(repo, "tests", ".gitkeep"), "");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  const repositoryId = createRepository(env.db, id, { name: "repo", location: repo, defaultBranch: "main" }).id;
  const suiteId = createSuite(env.db, id, { name: "Unit", kind: "vitest", repositoryId }).id;
  const caseId = createCase(env.db, id, { key: "AI01", title: "AI01", steps: [{ action: "Open the page", expected: "It loads" }] }).id;
  return { id, suiteId, caseId };
}

// ---------------------------------------------------------------- 54, 55: the ceiling, local

test("AC54: a ceiling of 0.5, 2 and 50 is stored and read back, and each save writes one audit row with the project and the value", async () => {
  const id = await project(local);
  for (const value of [0.5, 2, 50]) {
    const saved = await setCeiling(local, id, value);
    assert.deepEqual([saved.status, saved.json], [200, { ceiling: value }]);
    assert.deepEqual((await local.send("GET", `/projects/${id}/ai-budget`, null)).json, { ceiling: value });
  }
  const written = audits(local.db, "project.ai-budget-ceiling").filter((row) => row.target === id);
  assert.deepEqual(written.map((row) => row.detail), [{ projectId: id, ceiling: 0.5 }, { projectId: id, ceiling: 2 }, { projectId: id, ceiling: 50 }]);
});

test("AC54: with nothing stored the ceiling reads 50, and an unknown project answers 404 not-found on both methods", async () => {
  const id = await project(local);
  assert.deepEqual((await local.send("GET", `/projects/${id}/ai-budget`, null)).json, { ceiling: 50 });
  for (const method of ["GET", "PUT"]) {
    const reply = await local.send(method, `/projects/${NO_UUID}/ai-budget`, null, method === "PUT" ? { ceiling: 5 } : undefined);
    assert.deepEqual([reply.status, reply.json.error], [404, "not-found"], method);
  }
});

test("AC54: a job started above the ceiling is refused 400 budgetUsd / invalid and leaves no job row; equal to the ceiling it starts", async () => {
  const id = await project(local);
  await setCeiling(local, id, 1);
  const refused = await start(local, id, { budgetUsd: 1.01 });
  assert.deepEqual([refused.status, refused.json.error, refused.json.field], [400, "invalid", "budgetUsd"], JSON.stringify(refused.json));
  assert.equal(jobs(local, id), 0, "no job row after a refusal");
  const accepted = await start(local, id, { budgetUsd: 1 });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  assert.equal(getJob(local.db, accepted.json.id).input.budgetUsd, 1);
  await settled(local, accepted.json.id);
});

test("AC54: every workbench job kind is capped: with a suite that has a repository, automate-cases and fix-tests above the ceiling are refused 400 budgetUsd / invalid, and automate-cases within it starts", async () => {
  const { id, suiteId, caseId } = await codeProject(local);
  await setCeiling(local, id, 1);
  for (const scenario of ["automate-cases", "fix-tests"]) {
    const refused = await local.send("POST", `/projects/${id}/jobs`, null, { scenario, suiteId, caseIds: [caseId], budgetUsd: 1.01 });
    assert.deepEqual([refused.status, refused.json.error, refused.json.field], [400, "invalid", "budgetUsd"], scenario + " " + JSON.stringify(refused.json));
  }
  assert.equal(jobs(local, id), 0);
  // The same request within the ceiling gets past the suite and the case checks, so the refusals above came from the cap alone.
  const accepted = await local.send("POST", `/projects/${id}/jobs`, null, { scenario: "automate-cases", suiteId, caseIds: [caseId], budgetUsd: 1 });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  assert.equal(getJob(local.db, accepted.json.id).input.budgetUsd, 1);
  await settled(local, accepted.json.id);
});

test("AC54: request-changes is refused once a lowered ceiling is at or below the job's cost, though the job's own budget of 40 is not spent; below the ceiling it goes through", async () => {
  const { id, suiteId, caseId } = await codeProject(local);
  const started = await local.send("POST", `/projects/${id}/jobs`, null, { scenario: "automate-cases", suiteId, caseIds: [caseId], budgetUsd: 40 });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const jobId = started.json.id as string;
  assert.equal(getJob(local.db, jobId).input.budgetUsd, 40);
  assert.equal((await settled(local, jobId)).status, "review", JSON.stringify(getJob(local.db, jobId)));
  const changes = () => listJobEvents(local.db, jobId).filter((event) => event.code === "changes-requested").length;
  // Cost 30 of a budget of 40, ceiling lowered from 50 to 20: cost above the ceiling. Then cost equal to the ceiling.
  await setCeiling(local, id, 20);
  for (const cost of [30, 20]) {
    updateJob(local.db, jobId, { costUsd: cost });
    const refused = await local.send("POST", `/jobs/${jobId}/request-changes`, null, { note: "Add more" });
    assert.deepEqual([refused.status, refused.json.error, refused.json.field], [400, "agent-budget-exceeded", "budgetUsd"], `cost ${cost} ${JSON.stringify(refused.json)}`);
    assert.equal(getJob(local.db, jobId).status, "review", `cost ${cost}: the job stays in review`);
  }
  assert.equal(changes(), 0, "no rework started");
  // Cost below both the ceiling and the budget: allowed, as before.
  updateJob(local.db, jobId, { costUsd: 10 });
  const allowed = await local.send("POST", `/jobs/${jobId}/request-changes`, null, { note: "Add more" });
  assert.equal(allowed.status, 202, JSON.stringify(allowed.json));
  assert.equal(changes(), 1);
  await settled(local, jobId);
});

test("AC54: with no budget given a job gets 2 or the ceiling, whichever is lower; with no ceiling stored it gets 2 as today", async () => {
  const cases: Array<[number | null, number]> = [[1, 1], [5, 2], [null, 2]];
  for (const [ceiling, expected] of cases) {
    const id = await project(local);
    if (ceiling !== null) await setCeiling(local, id, ceiling);
    const started = await start(local, id);
    assert.equal(started.status, 201, JSON.stringify(started.json));
    assert.equal(getJob(local.db, started.json.id).input.budgetUsd, expected, `ceiling ${ceiling}`);
    await settled(local, started.json.id);
  }
});

test("AC54: with no ceiling stored 50 is accepted and 50.01 is refused, 0 and a negative budget are refused, as today", async () => {
  const id = await project(local);
  const accepted = await start(local, id, { budgetUsd: 50 });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  assert.equal(getJob(local.db, accepted.json.id).input.budgetUsd, 50);
  await settled(local, accepted.json.id);
  for (const budgetUsd of [50.01, 0, -1]) {
    const refused = await start(local, id, { budgetUsd });
    assert.deepEqual([refused.status, refused.json.error, refused.json.field], [400, "invalid", "budgetUsd"], String(budgetUsd));
  }
  assert.equal(jobs(local, id), 1);
});

test("AC54: a ceiling lowered after a first start caps the next start, and raising it lets the larger budget through", async () => {
  const id = await project(local);
  await setCeiling(local, id, 10);
  const first = await start(local, id, { budgetUsd: 8 });
  assert.equal(first.status, 201, JSON.stringify(first.json));
  await settled(local, first.json.id);
  await setCeiling(local, id, 3);
  assert.equal((await start(local, id, { budgetUsd: 8 })).status, 400);
  await setCeiling(local, id, 9);
  const again = await start(local, id, { budgetUsd: 8 });
  assert.equal(again.status, 201, JSON.stringify(again.json));
  await settled(local, again.json.id);
});

test("AC55: 0.49, 50.01, 0, a negative, a string, null, a boolean, an array and an empty object each answer 400 ceiling / invalid; the stored value and the audit log stay as they were", async () => {
  const id = await project(local);
  await setCeiling(local, id, 5);
  const before = audits(local.db, "project.ai-budget-ceiling").length;
  for (const value of [0.49, 50.01, 0, -1, "5", null, "NaN", true, [], {}]) {
    const reply = await setCeiling(local, id, value);
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid", "ceiling"], JSON.stringify(value));
  }
  const missing = await local.send("PUT", `/projects/${id}/ai-budget`, null, {});
  assert.deepEqual([missing.status, missing.json.error, missing.json.field], [400, "invalid", "ceiling"], "a body with no ceiling");
  assert.deepEqual((await local.send("GET", `/projects/${id}/ai-budget`, null)).json, { ceiling: 5 });
  assert.equal(audits(local.db, "project.ai-budget-ceiling").length, before, "no audit row for a refusal");
});

test("AC55: a save with no body, a text/plain body or a body that is not JSON object answers 415 json-required or 400 invalid-json, and stores nothing; an empty object answers 400 ceiling / invalid", async () => {
  const id = await project(local);
  const before = audits(local.db, "project.ai-budget-ceiling").length;
  const path = `/projects/${id}/ai-budget`;
  const cases: Array<[string, string | null, string | null, number, string]> = [
    ["no body, no content type", null, null, 415, "json-required"],
    ["no body, JSON content type", "application/json", null, 400, "invalid-json"],
    ["a JSON body sent as text/plain", "text/plain", JSON.stringify({ ceiling: 5 }), 415, "json-required"],
    ["a form body", "application/x-www-form-urlencoded", "ceiling=5", 415, "json-required"],
    ["a JSON array", "application/json", "[5]", 400, "invalid-json"],
  ];
  for (const [what, type, body, status, error] of cases) {
    const reply = await local.sendRaw("PUT", path, type, body);
    assert.deepEqual([reply.status, reply.json?.error], [status, error], what + " " + JSON.stringify(reply.json));
  }
  const empty = await local.sendRaw("PUT", path, "application/json", "{}");
  assert.deepEqual([empty.status, empty.json.error, empty.json.field], [400, "invalid", "ceiling"], "{}");
  assert.deepEqual((await local.send("GET", path, null)).json, { ceiling: 50 }, "nothing stored");
  assert.equal(audits(local.db, "project.ai-budget-ceiling").length, before, "no audit row for a refusal");
});

// ---------------------------------------------------------------- 56: the ceiling, hosted

test("AC56: hosted, a Member without settings.manage gets 403, a non-member 404, an external account 403, no session 401 and a Lead 200; refusals store nothing", async () => {
  const id = (await hosted.send("POST", "/projects", "admin", { name: "Ceiling shop", lead: "lead.one" })).json.id as string;
  for (const [username, roleId] of [["member.u", "member"], ["viewer.u", "viewer"], ["client.qa", "viewer"]] as const)
    assert.equal((await hosted.send("PUT", `/projects/${id}/members`, "lead.one", { username, roleId })).status, 200, username);
  const put = (who: string | null, ceiling = 7) => hosted.send("PUT", `/projects/${id}/ai-budget`, who, { ceiling });
  assert.deepEqual([(await put("member.u")).status, (await put("member.u")).json.error], [403, "forbidden"]);
  assert.deepEqual([(await put("viewer.u")).status, (await put("viewer.u")).json.error], [403, "forbidden"], "an internal viewer");
  assert.equal((await put("outsider")).status, 404);
  assert.deepEqual([(await put("client.qa")).status, (await put("client.qa")).json.error], [403, "forbidden"]);
  assert.deepEqual([(await put(null)).status, (await put(null)).json.error], [401, "login-required"]);
  assert.equal(count(hosted.db, "SELECT COUNT(*) AS n FROM project_ai_budgets WHERE project_id = ?", id), 0, "refusals store nothing");
  assert.equal(audits(hosted.db, "project.ai-budget-ceiling").filter((row) => row.target === id).length, 0);
  const saved = await put("lead.one");
  assert.deepEqual([saved.status, saved.json], [200, { ceiling: 7 }]);
  const [row] = audits(hosted.db, "project.ai-budget-ceiling").filter((entry) => entry.target === id);
  assert.deepEqual([row!.actor_kind, row!.actor_name, row!.detail], ["account", "lead.one", { projectId: id, ceiling: 7 }]);
});

test("AC56: hosted, the ceiling read is for internal members (an internal viewer 200), an external account gets 403 and a non-member 404", async () => {
  const id = (await hosted.send("POST", "/projects", "admin", { name: "Ceiling read", lead: "lead.one" })).json.id as string;
  for (const [username, roleId] of [["viewer.u", "viewer"], ["client.qa", "viewer"]] as const)
    assert.equal((await hosted.send("PUT", `/projects/${id}/members`, "lead.one", { username, roleId })).status, 200, username);
  await hosted.send("PUT", `/projects/${id}/ai-budget`, "lead.one", { ceiling: 4 });
  const read = (who: string | null) => hosted.send("GET", `/projects/${id}/ai-budget`, who);
  assert.deepEqual([(await read("viewer.u")).status, (await read("viewer.u")).json], [200, { ceiling: 4 }]);
  assert.deepEqual([(await read("lead.one")).status, (await read("lead.one")).json], [200, { ceiling: 4 }]);
  assert.deepEqual([(await read("client.qa")).status, (await read("client.qa")).json.error], [403, "forbidden"]);
  assert.equal((await read("outsider")).status, 404);
  assert.equal((await read(null)).status, 401);
});

// ---------------------------------------------------------------- 60, 73: the test account, local

test("AC60: a save without noPersonalData, with false or with the text \"true\" is refused 400 confirmation-required at noPersonalData and stores nothing", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  const { noPersonalData: _omitted, ...without } = recipe();
  for (const body of [without, recipe({ noPersonalData: false }), recipe({ noPersonalData: "true" }), recipe({ noPersonalData: 1 }), recipe({ noPersonalData: null })]) {
    const reply = await local.send("PUT", `/environments/${envId}/test-account`, null, body);
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "confirmation-required", "noPersonalData"], JSON.stringify(body.noPersonalData));
  }
  assert.deepEqual((await local.send("GET", `/environments/${envId}/test-account`, null)).json, { testAccount: null });
  assert.equal(count(local.db, "SELECT COUNT(*) AS n FROM environment_test_accounts WHERE environment_id = ?", envId), 0);
  assert.equal(audits(local.db, "environment.test-account-set").filter((row) => row.target === envId).length, 0);
});

test("AC60: a refused re-save leaves the stored account and its confirmation unchanged", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  const first = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe());
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const stored = (await local.send("GET", `/environments/${envId}/test-account`, null)).json;
  const refused = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe({ signInPath: "/other", noPersonalData: false }));
  assert.equal(refused.json.error, "confirmation-required");
  assert.deepEqual((await local.send("GET", `/environments/${envId}/test-account`, null)).json, stored);
  assert.equal(stored.testAccount.signInPath, "/login");
  assert.ok(stored.testAccount.confirmedAt, "the earlier confirmation stands");
});

test("AC60: the check order holds: with the confirmation and the secrets both missing, the confirmation is refused first; a missing secret is reported once it is given", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  const first = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe({ noPersonalData: false }));
  assert.deepEqual([first.status, first.json.error, first.json.field], [400, "confirmation-required", "noPersonalData"]);
  const second = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe());
  assert.deepEqual([second.status, second.json.error, second.json.field], [400, "secret-missing", "usernameSecret"]);
});

test("AC73: a successful save answers the stored account with confirmedAt set, and the audit row holds the environment id, its name, the two secret names, the actor and the time", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  const name = (await local.send("GET", `/projects/${id}/environments`, null)).json[0].name as string;
  seed(local, id, envId);
  const reply = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe());
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  assert.deepEqual(Object.keys(reply.json).sort(), KEYS);
  assert.equal(reply.json.environmentId, envId);
  assert.equal(reply.json.signInPath, "/login");
  assert.equal(reply.json.usernameSecret, "TB_USER");
  assert.equal(reply.json.passwordSecret, "TB_PASS");
  assert.ok(!Number.isNaN(Date.parse(reply.json.confirmedAt)), "confirmedAt is a time: " + reply.json.confirmedAt);
  assert.deepEqual((await local.send("GET", `/environments/${envId}/test-account`, null)).json, { testAccount: reply.json });
  const [row] = audits(local.db, "environment.test-account-set").filter((entry) => entry.target === envId);
  assert.ok(row, "an audit row for the save");
  assert.deepEqual(row.detail, { projectId: id, environment: name, usernameSecret: "TB_USER", passwordSecret: "TB_PASS" });
  assert.equal(row.actor_kind, "local");
  assert.ok(!Number.isNaN(Date.parse(String(row.at))), "the row has a time");
});

test("AC73: no secret value is in any answer, audit detail, database row or stderr line of the test-account calls, and nothing resolves a secret", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  const resolves = audits(local.db, "secret.resolve").length;
  const replies = [
    await local.send("PUT", `/environments/${envId}/test-account`, null, recipe()),
    await local.send("GET", `/environments/${envId}/test-account`, null),
    await local.send("PUT", `/environments/${envId}/test-account`, null, recipe({ noPersonalData: false })),
    await local.send("PUT", `/environments/${envId}/test-account`, null, recipe({ usernameSecret: "TB_MISSING" })),
    await local.send("GET", `/projects/${id}/secrets`, null),
    await local.send("DELETE", `/environments/${envId}/test-account`, null),
  ];
  assert.deepEqual(replies.map((reply) => reply.status), [200, 200, 400, 400, 200, 204], "every call ran for real, so the checks below see them");
  const text = JSON.stringify(replies.map((reply) => reply.json)) + JSON.stringify(audits(local.db, "environment.test-account-set").concat(audits(local.db, "environment.test-account-remove"))) + dump(local.db) + stderrLog.join("");
  for (const value of [USER_VALUE, PASS_VALUE]) assert.ok(!text.includes(value), "a secret value leaked: " + value.slice(0, 12));
  assert.equal(audits(local.db, "secret.resolve").length, resolves, "saving, reading and removing a test account resolves no secret");
});

test("AC73: the recipe stores only the names of the two secrets: a project-wide secret of the same name is not enough, so the row never carries a value", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  await local.send("PUT", `/environments/${envId}/test-account`, null, recipe());
  const [row] = rows(local.db, "SELECT * FROM environment_test_accounts WHERE environment_id = ?", envId);
  assert.equal(row!.username_secret, "TB_USER");
  assert.equal(row!.password_secret, "TB_PASS");
  for (const value of Object.values(row!)) assert.ok(!String(value).includes("canary-054a"), "row value " + String(value));
});

test("AC54 and AC60: the other refusals answer their codes and store nothing", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  const other = await environment(local, id, null);
  seed(local, id, envId);
  local.vault.set({ projectId: id, environmentId: null, name: "WIDE_USER", kind: "env", value: USER_VALUE });
  local.vault.set({ projectId: id, environmentId: null, name: "WIDE_PASS", kind: "env", value: PASS_VALUE });
  local.vault.set({ projectId: id, environmentId: envId, name: "FILE_USER", kind: "file", value: USER_VALUE });
  local.vault.set({ projectId: id, environmentId: other, name: "OTHER_USER", kind: "env", value: USER_VALUE });
  const refused: Array<[string, Record<string, unknown>, number, string, string]> = [
    ["a project-wide secret does not count", recipe({ usernameSecret: "WIDE_USER" }), 400, "secret-missing", "usernameSecret"],
    ["a project-wide password secret does not count", recipe({ passwordSecret: "WIDE_PASS" }), 400, "secret-missing", "passwordSecret"],
    ["a file secret does not count", recipe({ usernameSecret: "FILE_USER" }), 400, "secret-missing", "usernameSecret"],
    ["a secret of another environment does not count", recipe({ usernameSecret: "OTHER_USER" }), 400, "secret-missing", "usernameSecret"],
    ["an unknown name", recipe({ passwordSecret: "TB_NOPE" }), 400, "secret-missing", "passwordSecret"],
    ["equal names", recipe({ passwordSecret: "TB_USER" }), 400, "invalid", "passwordSecret"],
    ["a bad username secret name", recipe({ usernameSecret: "bad name" }), 400, "invalid-secret-name", "usernameSecret"],
    ["a bad password secret name", recipe({ passwordSecret: "tb_pass" }), 400, "invalid-secret-name", "passwordSecret"],
    ["a reserved secret name", recipe({ usernameSecret: "TEST_BENCH_USER" }), 400, "invalid-secret-name", "usernameSecret"],
    ["a protocol-relative path", recipe({ signInPath: "//evil.test/login" }), 400, "invalid", "signInPath"],
    ["an absolute URL", recipe({ signInPath: "https://x/login" }), 400, "invalid", "signInPath"],
    ["a path with no leading slash", recipe({ signInPath: "login" }), 400, "invalid", "signInPath"],
    ["a leading backslash", recipe({ signInPath: "\\login" }), 400, "invalid", "signInPath"],
    ["a backslash inside", recipe({ signInPath: "/a\\b" }), 400, "invalid", "signInPath"],
    ["a control character", recipe({ signInPath: "/a\nb" }), 400, "invalid", "signInPath"],
    ["an empty path", recipe({ signInPath: "" }), 400, "required", "signInPath"],
    ["a path of 501 characters", recipe({ signInPath: "/" + "a".repeat(500) }), 400, "too-long", "signInPath"],
    ["an empty username field", recipe({ usernameField: "" }), 400, "required", "usernameField"],
    ["a password field of 301 characters", recipe({ passwordField: "a".repeat(301) }), 400, "too-long", "passwordField"],
    ["an empty button", recipe({ submitButton: "" }), 400, "required", "submitButton"],
    ["a missing marker", (({ signedInMarker: _m, ...rest }) => rest)(recipe()), 400, "required", "signedInMarker"],
  ];
  for (const [what, body, status, error, field] of refused) {
    const reply = await local.send("PUT", `/environments/${envId}/test-account`, null, body);
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [status, error, field], what + " " + JSON.stringify(reply.json));
  }
  assert.deepEqual((await local.send("GET", `/environments/${envId}/test-account`, null)).json, { testAccount: null }, "nothing stored after every refusal");
  assert.equal(count(local.db, "SELECT COUNT(*) AS n FROM environment_test_accounts WHERE environment_id = ?", envId), 0);
});

test("AC60: a selector containing internal: or >> is refused 400 invalid at its own field for each of the four selector fields and stores nothing; a child combinator saves", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  for (const field of ["usernameField", "passwordField", "submitButton", "signedInMarker"]) {
    for (const selector of ["internal:role=button", "#form >> input", "a>>b", "css=#x >> text=y"]) {
      const reply = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe({ [field]: selector }));
      assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid", field], `${field} ${selector} ${JSON.stringify(reply.json)}`);
    }
  }
  assert.deepEqual((await local.send("GET", `/environments/${envId}/test-account`, null)).json, { testAccount: null }, "nothing stored after every refusal");
  assert.equal(audits(local.db, "environment.test-account-set").filter((row) => row.target === envId).length, 0);
  const child = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe({ usernameField: "form > input#user", passwordField: "input[name='a>b']" }));
  assert.equal(child.status, 200, JSON.stringify(child.json));
});

test("AC60: the limits are accepted at the boundary: a path of 500 characters and a selector of 300 save", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  const reply = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe({ signInPath: "/" + "a".repeat(499), usernameField: "a".repeat(300) }));
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
});

test("AC60: a production environment gets 409 production-blocked-for-ai and stores nothing", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null, { production: true });
  seed(local, id, envId);
  const reply = await local.send("PUT", `/environments/${envId}/test-account`, null, recipe());
  assert.deepEqual([reply.status, reply.json.error], [409, "production-blocked-for-ai"]);
  assert.deepEqual((await local.send("GET", `/environments/${envId}/test-account`, null)).json, { testAccount: null });
});

test("AC60: an unknown environment answers 404 not-found on GET, PUT and DELETE", async () => {
  const id = await project(local);
  assert.equal((await local.send("GET", `/environments/${await environment(local, id, null)}/test-account`, null)).status, 200, "a known environment answers");
  for (const [method, json] of [["GET", undefined], ["PUT", recipe()], ["DELETE", undefined]] as const) {
    const reply = await local.send(method, `/environments/${NO_UUID}/test-account`, null, json);
    assert.deepEqual([reply.status, reply.json?.error], [404, "not-found"], method);
  }
});

// ---------------------------------------------------------------- the confirmation is voided by a later change

test("AC60: the confirmation is voided (confirmedAt null, the recipe kept) by a new base URL, a new allowed origin and marking production; a re-save confirms again", async () => {
  const changes: Array<[string, Record<string, unknown>]> = [
    ["a new base URL", { baseUrl: "https://other.example.test" }],
    ["a new allowed origin", { allowedOrigins: ["https://staging.example.test", "https://cdn.example.test"] }],
    ["marking production", { production: true }],
  ];
  for (const [what, patch] of changes) {
    const id = await project(local);
    const envId = await environment(local, id, null);
    seed(local, id, envId);
    assert.equal((await local.send("PUT", `/environments/${envId}/test-account`, null, recipe())).status, 200);
    const changed = await local.send("PATCH", `/environments/${envId}`, null, patch);
    assert.equal(changed.status, 200, what + " " + JSON.stringify(changed.json));
    const after = (await local.send("GET", `/environments/${envId}/test-account`, null)).json.testAccount;
    assert.equal(after.confirmedAt, null, what);
    assert.equal(after.signInPath, "/login", what + ": the recipe is kept");
    assert.equal(after.usernameSecret, "TB_USER", what);
  }
  // Voided, then confirmed again by a save (not on a production environment).
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  await local.send("PUT", `/environments/${envId}/test-account`, null, recipe());
  await local.send("PATCH", `/environments/${envId}`, null, { baseUrl: "https://moved.example.test" });
  assert.equal((await local.send("PUT", `/environments/${envId}/test-account`, null, recipe())).status, 200);
  assert.ok((await local.send("GET", `/environments/${envId}/test-account`, null)).json.testAccount.confirmedAt, "confirmed again");
});

test("AC60: a rename, a manual-browser switch and a PATCH that changes nothing keep the confirmation", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  const saved = (await local.send("PUT", `/environments/${envId}/test-account`, null, recipe())).json;
  for (const patch of [{ name: "renamed" + ++counter }, { manualBrowser: true }, {}, { baseUrl: "https://staging.example.test" }]) {
    const changed = await local.send("PATCH", `/environments/${envId}`, null, patch);
    assert.equal(changed.status, 200, JSON.stringify(patch) + JSON.stringify(changed.json));
    assert.equal((await local.send("GET", `/environments/${envId}/test-account`, null)).json.testAccount.confirmedAt, saved.confirmedAt, JSON.stringify(patch));
  }
});

test("AC60: deleting the test account answers 204 also when there is none, audits a removal only when a row went, and the environment keeps working; deleting the environment removes the row", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  const removals = () => audits(local.db, "environment.test-account-remove").filter((row) => row.target === envId);
  assert.equal((await local.send("DELETE", `/environments/${envId}/test-account`, null)).status, 204);
  assert.equal(removals().length, 0, "nothing to remove, nothing audited");
  const name = (await local.send("GET", `/projects/${id}/environments`, null)).json[0].name as string;
  await local.send("PUT", `/environments/${envId}/test-account`, null, recipe());
  assert.equal((await local.send("DELETE", `/environments/${envId}/test-account`, null)).status, 204);
  assert.deepEqual((await local.send("GET", `/environments/${envId}/test-account`, null)).json, { testAccount: null });
  assert.deepEqual(removals().map((row) => row.detail), [{ projectId: id, environment: name }]);
  assert.equal((await local.send("DELETE", `/environments/${envId}/test-account`, null)).status, 204);
  assert.equal(removals().length, 1, "a second delete is not audited");
  await local.send("PUT", `/environments/${envId}/test-account`, null, recipe());
  assert.equal(count(local.db, "SELECT COUNT(*) AS n FROM environment_test_accounts WHERE environment_id = ?", envId), 1);
  assert.equal((await local.send("DELETE", `/environments/${envId}`, null)).status, 204);
  assert.equal(count(local.db, "SELECT COUNT(*) AS n FROM environment_test_accounts WHERE environment_id = ?", envId), 0, "the row goes with its environment");
});

// ---------------------------------------------------------------- 61: the test account, hosted

test("AC61: hosted, GET, PUT and DELETE of a test account give a Member 403, a non-member 404, an external account 403 and a Lead 404 (local only), and store nothing", async () => {
  const calls: Array<[string, unknown]> = [["GET", undefined], ["PUT", recipe()], ["DELETE", undefined]];
  for (const [method, json] of calls) {
    const call = (who: string | null) => hosted.send(method, `/environments/${hostedEnvironment}/test-account`, who, json);
    const member = await call("member.u");
    assert.deepEqual([member.status, member.json.error], [403, "forbidden"], method + " member");
    const viewer = await call("viewer.u");
    assert.deepEqual([viewer.status, viewer.json.error], [403, "forbidden"], method + " internal viewer");
    assert.equal((await call("outsider")).status, 404, method + " non-member");
    const external = await call("client.qa");
    assert.deepEqual([external.status, external.json.error], [403, "forbidden"], method + " external");
    const none = await call(null);
    assert.deepEqual([none.status, none.json.error], [401, "login-required"], method + " no session");
    const lead = await call("lead.one");
    assert.deepEqual([lead.status, lead.json.error], [404, "not-found"], method + " lead: local only");
  }
  assert.equal(count(hosted.db, "SELECT COUNT(*) AS n FROM environment_test_accounts"), 0, "nothing stored on a hosted instance");
  assert.equal(audits(hosted.db, "environment.test-account-set").length, 0);
});

test("AC61: locally a successful confirmation writes environment.test-account-set, and a refused one writes none", async () => {
  const id = await project(local);
  const envId = await environment(local, id, null);
  seed(local, id, envId);
  const rowsFor = () => audits(local.db, "environment.test-account-set").filter((row) => row.target === envId).length;
  await local.send("PUT", `/environments/${envId}/test-account`, null, recipe({ noPersonalData: false }));
  assert.equal(rowsFor(), 0);
  assert.equal((await local.send("PUT", `/environments/${envId}/test-account`, null, recipe())).status, 200);
  assert.equal(rowsFor(), 1);
});

// ---------------------------------------------------------------- 72 and the order of the check's refusals (no browser needed)

const check = (env: Env, id: string, who: string | null = null, json?: unknown) => env.send("POST", `/environments/${id}/test-account/check`, who, json);
/** Runs `work` with TEST_BENCH_BROWSER set (a path that is no file means: no browser found), then restores it. */
async function withBrowserVariable<T>(value: string, work: () => Promise<T>): Promise<T> {
  const before = process.env.TEST_BENCH_BROWSER;
  process.env.TEST_BENCH_BROWSER = value;
  try {
    return await work();
  } finally {
    if (before === undefined) delete process.env.TEST_BENCH_BROWSER;
    else process.env.TEST_BENCH_BROWSER = before;
  }
}
const NO_BROWSER = join(tmpdir(), "tb-054a-no-such-browser", "chrome");
const refusal = (reply: { status: number; json: Json }) => [reply.status, reply.json?.error, reply.json?.field];
/** A local project and environment with a saved, confirmed test account. */
async function savedAccount(extra: Record<string, unknown> = {}) {
  const id = await project(local);
  const envId = await environment(local, id, null, extra);
  seed(local, id, envId);
  assert.equal((await local.send("PUT", `/environments/${envId}/test-account`, null, recipe())).status, 200);
  return { id, envId };
}

test("AC72: hosted, the check gives a Member 403, an internal viewer 403, a non-member 404, an external account 403, no session 401 and a Lead 404 (local only); no check runs and none is audited", async () => {
  const call = (who: string | null) => check(hosted, hostedEnvironment, who);
  const resolves = audits(hosted.db, "secret.resolve").length;
  for (const who of ["member.u", "viewer.u", "client.qa"]) {
    const reply = await call(who);
    assert.deepEqual([reply.status, reply.json.error], [403, "forbidden"], who);
  }
  assert.equal((await call("outsider")).status, 404, "non-member");
  const none = await call(null);
  assert.deepEqual([none.status, none.json.error], [401, "login-required"], "no session");
  for (const who of ["lead.one", "admin"]) {
    const lead = await call(who);
    assert.deepEqual([lead.status, lead.json.error], [404, "not-found"], who + ": local only, after the rule");
  }
  assert.equal(audits(hosted.db, "environment.sign-in-check").length, 0, "a refused check writes no audit row");
  assert.equal(audits(hosted.db, "secret.resolve").length, resolves, "no secret was resolved");
});

test("AC72: hosted, the 404 and 403 order does not depend on the environment: an unknown environment answers 404 to a Lead and 404 to a non-member, and a body is ignored", async () => {
  for (const who of ["lead.one", "outsider"]) assert.equal((await check(hosted, NO_UUID, who)).status, 404, who);
  assert.deepEqual(refusal(await check(hosted, hostedEnvironment, "member.u", { signedIn: true })), [403, "forbidden", undefined]);
});

test("AC71: locally an unknown environment answers 404 not-found, and an environment with no test account answers 409 test-account-missing", async () => {
  const unknown = await check(local, NO_UUID);
  assert.deepEqual([unknown.status, unknown.json.error], [404, "not-found"]);
  const id = await project(local);
  const envId = await environment(local, id, null);
  const reply = await check(local, envId);
  assert.deepEqual([reply.status, reply.json.error], [409, "test-account-missing"]);
  assert.equal(audits(local.db, "environment.sign-in-check").filter((row) => row.target === envId).length, 0, "a refusal before the browser is not a check");
});

test("AC71: an environment marked production after the account was saved answers 409 production-blocked-for-ai, also though the mark voided the confirmation; no browser is looked for", async () => {
  const { envId } = await savedAccount();
  assert.equal((await local.send("PATCH", `/environments/${envId}`, null, { production: true })).status, 200);
  const reply = await withBrowserVariable(NO_BROWSER, () => check(local, envId));
  assert.deepEqual([reply.status, reply.json.error], [409, "production-blocked-for-ai"], "production comes before the confirmation and the browser");
});

test("AC71: a confirmation voided by a new base URL, or by a new allowed origin, answers 409 confirmation-required until the account is saved again", async () => {
  for (const patch of [{ baseUrl: "https://moved.example.test" }, { allowedOrigins: ["https://staging.example.test", "https://cdn.example.test"] }]) {
    const { id, envId } = await savedAccount();
    assert.equal((await local.send("PATCH", `/environments/${envId}`, null, patch)).status, 200);
    const refused = await withBrowserVariable(NO_BROWSER, () => check(local, envId));
    assert.deepEqual([refused.status, refused.json.error], [409, "confirmation-required"], JSON.stringify(patch));
    // Saved again, the check gets past the confirmation: with no browser it stops at browser-missing instead.
    assert.equal((await local.send("PUT", `/environments/${envId}/test-account`, null, recipe())).status, 200);
    const again = await withBrowserVariable(NO_BROWSER, () => check(local, envId));
    assert.deepEqual([again.status, again.json.error], [409, "browser-missing"], id);
  }
});

test("AC71: a secret deleted after the account was saved answers 400 secret-missing at its field, for each of the two, and no secret is resolved", async () => {
  for (const [name, field] of [["TB_USER", "usernameSecret"], ["TB_PASS", "passwordSecret"]] as const) {
    const { id, envId } = await savedAccount();
    const resolves = audits(local.db, "secret.resolve").length;
    const info = local.vault.list(id).find((secret) => secret.name === name && secret.environmentId === envId);
    assert.ok(info, name + " exists");
    local.vault.delete(info.id);
    const reply = await withBrowserVariable(NO_BROWSER, () => check(local, envId));
    assert.deepEqual(refusal(reply), [400, "secret-missing", field], name);
    assert.equal(audits(local.db, "secret.resolve").length, resolves, "nothing resolved before the secrets are known to exist");
  }
});

test("AC71: a secret that is now a file secret, or only project-wide, answers 400 secret-missing as at save time", async () => {
  const { id, envId } = await savedAccount();
  local.db.prepare("UPDATE secrets SET kind = 'file' WHERE project_id = ? AND environment_id = ? AND name = 'TB_USER'").run(id, envId);
  const asFile = await withBrowserVariable(NO_BROWSER, () => check(local, envId));
  assert.deepEqual(refusal(asFile), [400, "secret-missing", "usernameSecret"], "kind file");
  local.db.prepare("UPDATE secrets SET kind = 'env', environment_id = NULL WHERE project_id = ? AND name = 'TB_USER'").run(id);
  const wide = await withBrowserVariable(NO_BROWSER, () => check(local, envId));
  assert.deepEqual(refusal(wide), [400, "secret-missing", "usernameSecret"], "project-wide");
});

test("AC71: with no browser on the computer the check answers 409 browser-missing, claims nothing for the next check, resolves no secret and leaves no run folder", async () => {
  const { envId } = await savedAccount();
  const resolves = audits(local.db, "secret.resolve").length;
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await withBrowserVariable(NO_BROWSER, () => check(local, envId));
    assert.deepEqual([reply.status, reply.json.error], [409, "browser-missing"], "attempt " + attempt + ": the claim of the first is released, so the second is not check-running");
  }
  assert.equal(audits(local.db, "secret.resolve").length, resolves, "the browser is looked for before any value is read");
  const text = JSON.stringify(audits(local.db, "environment.sign-in-check")) + dump(local.db) + stderrLog.join("");
  for (const value of [USER_VALUE, PASS_VALUE]) assert.ok(!text.includes(value), "a secret value leaked");
});

// The contract is silent on these two: its audit line lists the 200 answers, and its order lists the codes without the confirmation. They are
// separate tests so that a different choice turns only these red; the EM decides.
test("AC71 (contract silent): a 409 or 400 refusal before the browser starts writes no environment.sign-in-check audit row", async () => {
  const { envId } = await savedAccount();
  assert.equal((await withBrowserVariable(NO_BROWSER, () => check(local, envId))).json.error, "browser-missing");
  await local.send("PATCH", `/environments/${envId}`, null, { baseUrl: "https://moved.example.test" });
  assert.equal((await withBrowserVariable(NO_BROWSER, () => check(local, envId))).json.error, "confirmation-required");
  assert.equal(audits(local.db, "environment.sign-in-check").filter((row) => row.target === envId).length, 0, "a refusal before the browser starts is not audited as a check");
});

test("AC71 (contract silent on the confirmation's place): when several things are wrong at once, production answers before the confirmation, and the confirmation before the browser", async () => {
  // production AND voided: production answers first (a production environment can only be reached by an update after the save).
  const { envId } = await savedAccount();
  await local.send("PATCH", `/environments/${envId}`, null, { production: true, baseUrl: "https://moved.example.test" });
  assert.equal((await withBrowserVariable(NO_BROWSER, () => check(local, envId))).json.error, "production-blocked-for-ai");
  // voided AND no browser: the confirmation answers first.
  const second = await savedAccount();
  await local.send("PATCH", `/environments/${second.envId}`, null, { baseUrl: "https://moved.example.test" });
  assert.equal((await withBrowserVariable(NO_BROWSER, () => check(local, second.envId))).json.error, "confirmation-required");
});
