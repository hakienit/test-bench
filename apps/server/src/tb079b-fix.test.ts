// TB-079 slice b at the API: "Fix this test" starts the existing `fix-tests` code job for one failed case of a run. Criteria 1-12 are the
// start (two new checks, on runId and caseIds, and what the prompt holds); 13-18 prove the review gate that already exists. A local and a
// hosted server run here with their own data, a git copy of the sample project with a bare remote, and a script that stands in for the
// write provider: it keeps every prompt in `prompts.log` and adds a test file, or nothing when the instructions say the product is wrong.
// The web half is in apps/web/src/pages/tb079b-fix.test.tsx.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Provider } from "@test-bench/agent";
import {
  bootstrapAdmin,
  createEnvironment,
  createProject,
  createRepository,
  createRole,
  createRun,
  createSuite,
  type Db,
  getJob,
  getRun,
  openDb,
  prepareDataDir,
  saveResults,
  setAiEnabled,
  setCodeJobsAllowed,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// Logs every prompt next to itself. Adds a test file, unless the notes of the person hold PRODUCT-IS-WRONG: then it only says so.
const WRITE_AGENT = `
import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => {
  appendFileSync(join(dirname(fileURLToPath(import.meta.url)), "prompts.log"), prompt + "\\n=====\\n");
  if (prompt.includes("PRODUCT-IS-WRONG")) {
    console.log("The test is right and the product is wrong: I left the test as it is.");
    return;
  }
  writeFileSync("tests/fixed.test.mjs", 'import { it, expect } from "vitest";\\nit("fixed by the agent", () => expect(1 + 1).toBe(2));\\n');
  console.log("Raised the wait of the sign-out test.");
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

/** The shared `until` of the suite: polls `read` for a value, fails with what it waited for. */
async function until<T>(what: string, read: () => T | false | undefined | null | Promise<T | false | undefined | null>, ms = 60_000): Promise<T> {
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
  agent: AgentManager;
  runs: RunManager;
  hosted: boolean;
  base: string;
  repo: string;
  remote: string;
  /** The stand-in tracker's port, for the tracker row of AC14. */
  trackerPort: number;
  trackerCalls: number;
  /** `who`: a hosted account name, or null for no session; ignored in local mode. */
  send: (method: string, path: string, who: string | null, json?: unknown) => Promise<{ status: number; json: Json }>;
  close: () => Promise<void>;
}

async function boot(hosted: boolean): Promise<Env> {
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-079b-hosted-" : "tb-079b-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  setCodeJobsAllowed(db, true);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const scriptPath = join(base, "write-agent.mjs");
  await writeFile(scriptPath, WRITE_AGENT);
  const write: Provider = { id: "script-write", label: "script-write", agent: "script", capability: "write", isolation: "os", available: true, version: "test", verified: true, detail: "", command: [process.execPath, scriptPath] };
  agent.providerSource = async () => [write];

  // A git copy of the sample project, its packages linked from the original, and a bare remote.
  const repo = join(base, "repo");
  const remote = join(base, "remote.git");
  await cp(SAMPLE, repo, { recursive: true, filter: (source) => !/node_modules|test-results/.test(source) });
  await symlink(join(SAMPLE, "node_modules"), join(repo, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(repo, ".gitignore"), "node_modules\n");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", remote);
  // The default branch is on the remote, so AC18 can prove the job's push leaves it as it is.
  git(repo, "push", "-q", "origin", "main");

  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  // A stand-in for the tracker's issue API; every request it gets is counted.
  const env = { trackerCalls: 0 } as Pick<Env, "trackerCalls">;
  const tracker: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      env.trackerCalls += 1;
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ iid: 42, web_url: "https://gitlab.example.test/team/app/-/issues/42" }));
    });
  });
  const trackerPort = await freePort();
  await new Promise<void>((done) => tracker.listen(trackerPort, "127.0.0.1", done));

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
      { username: "member.u", password: PASSWORD },
      { username: "viewer.u", password: PASSWORD },
      { username: "custom.u", password: PASSWORD },
      { username: "aiuse.u", password: PASSWORD },
      { username: "outsider", password: PASSWORD },
      { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["lead.one", "member.u", "viewer.u", "custom.u", "aiuse.u", "outsider", "client.qa"]) cookies[username] = await login(username);
  }
  return {
    db,
    vault,
    agent,
    runs,
    hosted,
    base,
    repo,
    remote,
    trackerPort,
    get trackerCalls() {
      return env.trackerCalls;
    },
    send,
    close: async () => {
      await agent.stop(5000);
      await runs.whenIdle();
      await new Promise((done) => bench.server.close(done));
      await new Promise((done) => tracker.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  } as Env;
}

const count = (db: Db, table: "defects" | "quarantine" | "agent_jobs") => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const worktrees = (env: Env) => readdir(join(env.base, "data", "worktrees")).then((names) => names.sort(), () => [] as string[]);
const promptLog = (env: Env) => {
  const log = join(env.base, "prompts.log");
  return existsSync(log) ? readFileSync(log, "utf8") : "";
};
type Row = Parameters<typeof saveResults>[2][number];
const failure = (caseId: string, title: string, message: string): Row => ({ caseId, title, file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message });

interface Fixture {
  projectId: string;
  suiteId: string;
  repositoryId: string;
  /** Failed L02 and L03 and a passed L01. */
  runId: string;
  /** A run of the same project with a failed X99 only. */
  otherRunId: string;
}

let projectCounter = 0;
/** A project with a repository (a remote of its own), a suite on it and a run of two failures. Hosted: members of every kind. */
async function fixture(env: Env, results?: Row[], environmentId?: string): Promise<Fixture> {
  const name = "Fix project " + ++projectCounter;
  let projectId: string;
  if (env.hosted) {
    projectId = (await env.send("POST", "/projects", "admin", { name, lead: "lead.one" })).json.id as string;
    for (const [username, roleId] of [
      ["member.u", "member"],
      ["viewer.u", "viewer"],
      ["custom.u", (env.db.prepare("SELECT id FROM roles WHERE name = 'Cases only'").get() as { id: string }).id],
      ["aiuse.u", (env.db.prepare("SELECT id FROM roles WHERE name = 'AI use only'").get() as { id: string }).id],
      ["client.qa", "viewer"],
    ] as const)
      assert.equal((await env.send("PUT", `/projects/${projectId}/members`, "lead.one", { username, roleId })).status, 200, username);
  } else projectId = (await env.send("POST", "/projects", null, { name })).json.id as string;
  const repository = createRepository(env.db, projectId, { name: "sample", location: env.repo, defaultBranch: "main" });
  env.db
    .prepare("INSERT INTO repo_remotes (repository_id, provider, base_url, project_path, remote_name, token_secret, commit_author, branch_prefix) VALUES (?, 'gitlab', 'https://gitlab.example.test', 'g/p', 'origin', 'GITLAB_TOKEN', 'Test Bench <bench@example.test>', 'test/ai-')")
    .run(repository.id);
  const suite = createSuite(env.db, projectId, { name: "Unit", kind: "vitest", repositoryId: repository.id });
  const finish = (rows: NonNullable<typeof results>, label: string, extra: { environmentId?: string } = {}) => {
    const run = createRun(env.db, { projectId, suiteId: suite.id, label, ...extra });
    updateRunStatus(env.db, run.id, "running");
    saveResults(env.db, run.id, rows);
    updateRunStatus(env.db, run.id, "failed");
    return run;
  };
  const run = finish(
    results ?? [
      failure("L02", "sign out", "Timeout 5000ms"),
      failure("L03", "reset password", "Timeout 5000ms"),
      { ...failure("L01", "sign in", ""), status: "passed", errorCode: null, message: null },
    ],
    "Unit",
    environmentId ? { environmentId } : {},
  );
  const other = finish([failure("X99", "export", "boom")], "Other");
  return { projectId, suiteId: suite.id, repositoryId: repository.id, runId: run.id, otherRunId: other.id };
}

let local: Env;
let hosted: Env;

before(async () => {
  local = await boot(false);
  hosted = await boot(true);
  createRole(hosted.db, { name: "Cases only", permissions: ["cases.write", "runs.start"] });
  createRole(hosted.db, { name: "AI use only", permissions: ["ai.use"] });
  createProject(hosted.db, { name: "Outsider's own" });
}, { timeout: 120_000 });

after(async () => {
  await local.close();
  await hosted.close();
});

/** Starts the fix of one case and returns the API answer. */
const start = (env: Env, f: Fixture, who: string | null, extra: Record<string, unknown> = {}) =>
  env.send("POST", `/projects/${f.projectId}/jobs`, who, { scenario: "fix-tests", title: "Fix L02", runId: f.runId, suiteId: f.suiteId, caseIds: ["L02"], ...extra });

/** Waits for the agent to stop (a running job holds one of two agent slots, so the next test would meet agent-busy). */
const settled = (env: Env, id: string) => until("the fix job to stop running", () => (getJob(env.db, id).status !== "running" ? getJob(env.db, id) : false));

async function started(env: Env, f: Fixture, who: string | null, extra: Record<string, unknown> = {}) {
  const reply = await start(env, f, who, extra);
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  return settled(env, reply.json.id);
}

/** Runs `work` with only these providers, as an instance with no verified write provider would. */
async function withProviders(env: Env, providers: Provider[], work: () => Promise<void>) {
  const original = env.agent.providerSource;
  env.agent.providerSource = async () => providers;
  await env.agent.providers(true);
  try {
    await work();
  } finally {
    env.agent.providerSource = original;
    await env.agent.providers(true);
  }
}
const provider = async (env: Env, change: Partial<Provider>): Promise<Provider> => ({ ...(await env.agent.providerSource())[0]!, ...change });

/** The answer of a refused start, and proof that it left no job row and no worktree. */
async function refused(env: Env, f: Fixture, who: string | null, extra: Record<string, unknown>, expected: [number, unknown], label: string) {
  const before = { jobs: count(env.db, "agent_jobs"), worktrees: await worktrees(env) };
  const reply = await start(env, f, who, extra);
  assert.deepEqual([reply.status, reply.json], expected, label);
  assert.equal(count(env.db, "agent_jobs"), before.jobs, label + ": a job row was made");
  assert.deepEqual(await worktrees(env), before.worktrees, label + ": a worktree was made");
}

// ---------------------------------------------------------------- 1-8: the start

test("AC1: a Member starts {runId, suiteId, caseIds: [L02]}: 201 and the job stores fix-tests, the run, the case and the suite", async () => {
  const f = await fixture(hosted);
  const reply = await start(hosted, f, "member.u");
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  assert.deepEqual([reply.json.scenario, reply.json.suiteId, reply.json.projectId, reply.json.input.runId, reply.json.input.caseIds], ["fix-tests", f.suiteId, f.projectId, f.runId, ["L02"]]);
  const stored = getJob(hosted.db, reply.json.id);
  assert.deepEqual([stored.scenario, stored.suiteId, stored.input.runId, stored.input.caseIds, stored.input.budgetUsd], ["fix-tests", f.suiteId, f.runId, ["L02"], 2]);
  await settled(hosted, reply.json.id);
});

test("AC2: with no write provider, or one that is not verified, the start answers 400 no-write-provider and leaves no job row and no worktree", async () => {
  const f = await fixture(local);
  const expected: [number, unknown] = [400, { error: "no-write-provider", field: "provider" }];
  await withProviders(local, [], () => refused(local, f, null, {}, expected, "no provider"));
  await withProviders(local, [await provider(local, { verified: false })], () => refused(local, f, null, {}, expected, "not verified"));
  await withProviders(local, [await provider(local, { capability: "text" })], () => refused(local, f, null, {}, expected, "text only"));
  await withProviders(local, [await provider(local, { available: false })], () => refused(local, f, null, {}, expected, "not available"));
  // Control: the same request with the provider back starts.
  await started(local, f, null);
});

test("AC3: with code jobs off the start answers 400 code-jobs-off and leaves no job row", async () => {
  const f = await fixture(local);
  setCodeJobsAllowed(local.db, false);
  try {
    await refused(local, f, null, {}, [400, { error: "code-jobs-off", field: "scenario" }], "code jobs off");
  } finally {
    setCodeJobsAllowed(local.db, true);
  }
  await started(local, f, null);
});

test("AC4: with the AI switch off the start answers 400 ai-disabled and leaves no job row", async () => {
  const f = await fixture(local);
  setAiEnabled(local.db, false);
  try {
    await refused(local, f, null, {}, [400, { error: "ai-disabled", field: "ai" }], "AI off");
  } finally {
    setAiEnabled(local.db, true);
  }
  await started(local, f, null);
});

test("AC5: a hosted instance with only a text provider answers a Member 400 no-write-provider and leaves no job row", async () => {
  const f = await fixture(hosted);
  await withProviders(hosted, [await provider(hosted, { capability: "text", id: "script-text" })], () =>
    refused(hosted, f, "member.u", {}, [400, { error: "no-write-provider", field: "provider" }], "text only"),
  );
});

test("AC6: hosted: no session 401, Viewer 403, external account 403, a role without ai.use 403, a non-member 404, a Member 201", async () => {
  const f = await fixture(hosted);
  const before = count(hosted.db, "agent_jobs");
  const none = await start(hosted, f, null);
  assert.deepEqual([none.status, none.json.error], [401, "login-required"]);
  for (const [who, status, error] of [
    ["viewer.u", 403, "forbidden"],
    ["client.qa", 403, "forbidden"],
    ["custom.u", 403, "forbidden"],
    ["outsider", 404, "not-found"],
  ] as const) {
    const reply = await start(hosted, f, who);
    assert.deepEqual([reply.status, reply.json.error], [status, error], who);
  }
  assert.equal(count(hosted.db, "agent_jobs"), before, "no refusal made a job row");
  // Control: the default Member role holds ai.use, so the refusals above are the missing permission and not a broken setup.
  assert.equal((await started(hosted, f, "member.u")).projectId, f.projectId);
});

test("AC7: local mode with a verified write provider answers 201 and involves no account", async () => {
  const f = await fixture(local);
  const job = await started(local, f, null);
  assert.deepEqual([job.scenario, job.suiteId, job.input.caseIds], ["fix-tests", f.suiteId, ["L02"]]);
});

test("AC8: a suite of another project and a suite with no repository answer 400 suite-needs-repository with no job row", async () => {
  const f = await fixture(local);
  const foreign = await fixture(local);
  const bare = createSuite(local.db, f.projectId, { name: "No repository", kind: "vitest" });
  const expected: [number, unknown] = [400, { error: "suite-needs-repository", field: "suiteId" }];
  await refused(local, f, null, { suiteId: foreign.suiteId }, expected, "suite of another project");
  await refused(local, f, null, { suiteId: bare.id }, expected, "suite with no repository");
  await started(local, f, null);
});

// ---------------------------------------------------------------- 9, 10: the new checks

test("AC9: a runId of another project, an unknown one, a missing one and a non-string one answer 400 invalid on runId with the same body and no job row", async () => {
  const f = await fixture(local);
  const foreign = await fixture(local);
  const expected: [number, unknown] = [400, { error: "invalid", field: "runId" }];
  await refused(local, f, null, { runId: foreign.runId }, expected, "run of another project");
  await refused(local, f, null, { runId: "RUN-20200101T000000Z-NOSUCH00" }, expected, "unknown run");
  await refused(local, f, null, { runId: undefined }, expected, "no runId");
  await refused(local, f, null, { runId: 42 }, expected, "number");
  await refused(local, f, null, { runId: "" }, expected, "empty");
  await refused(local, f, null, { runId: foreign.runId, caseIds: ["nope"] }, expected, "runId is checked before caseIds");
  // The foreign run's own project accepts it: the refusal is about the project and not about the run.
  await started(local, foreign, null);
  // Control: the run's own project starts. A run of any status counts, here a running one.
  const live = createRun(local.db, { projectId: f.projectId, suiteId: f.suiteId, label: "Live" });
  updateRunStatus(local.db, live.id, "running");
  saveResults(local.db, live.id, [failure("L02", "sign out", "x")]);
  await started(local, f, null, { runId: live.id });
});

test("AC9: hosted: a runId of a project the account cannot see answers the same 400 as an unknown one", async () => {
  const mine = await fixture(hosted);
  const secret = await fixture(hosted);
  const foreign = await start(hosted, mine, "member.u", { runId: secret.runId });
  const unknown = await start(hosted, mine, "member.u", { runId: "RUN-20200101T000000Z-NOSUCH00" });
  assert.deepEqual([foreign.status, foreign.json], [400, { error: "invalid", field: "runId" }]);
  assert.deepEqual([unknown.status, unknown.json], [foreign.status, foreign.json], "an ID of another project is not confirmed");
});

test("AC10: caseIds that are empty, not an array, null, not strings, unknown, a passed result, a failure of another run or 101 long answer 400 invalid on caseIds with no job row", async () => {
  const f = await fixture(local);
  const many = await fixture(
    local,
    Array.from({ length: 101 }, (_, index) => failure("C" + String(index + 1).padStart(3, "0"), "case " + (index + 1), "failed")),
  );
  const ids = (count: number) => Array.from({ length: count }, (_, index) => "C" + String(index + 1).padStart(3, "0"));
  const expected: [number, unknown] = [400, { error: "invalid", field: "caseIds" }];
  const cases: Array<[string, Fixture, unknown]> = [
    ["empty list", f, []],
    ["a string", f, "L02"],
    ["null", f, null],
    ["an object", f, { 0: "L02" }],
    ["a number inside", f, [42]],
    ["null inside", f, ["L02", null]],
    ["an unknown ID", f, ["NOPE"]],
    ["a known and an unknown ID", f, ["L02", "NOPE"]],
    ["a passed result", f, ["L01"]],
    ["a failure of another run", f, ["X99"]],
    ["a different case", f, ["l02"]],
    ["101 failures", many, ids(101)],
  ];
  for (const [label, fixtureOf, caseIds] of cases) await refused(local, fixtureOf, null, { caseIds }, expected, label);
  // The edges that are allowed: exactly 100 entries, and the same ID twice (stored once).
  const hundred = await started(local, many, null, { caseIds: ids(100) });
  assert.equal((hundred.input.caseIds as string[]).length, 100);
  const twice = await started(local, f, null, { caseIds: ["L02", "L02"] });
  assert.deepEqual(twice.input.caseIds, ["L02"]);
});

test("AC10: a start with no caseIds (the workbench form) still starts and fixes every failure of the run", async () => {
  const f = await fixture(local);
  const before = promptLog(local).length;
  const reply = await local.send("POST", `/projects/${f.projectId}/jobs`, null, { scenario: "fix-tests", title: "Fix the run", runId: f.runId, suiteId: f.suiteId });
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  const job = await settled(local, reply.json.id);
  assert.equal("caseIds" in job.input, false, "no list was sent, none is stored");
  const prompt = promptLog(local).slice(before);
  assert.ok(prompt.includes("L02") && prompt.includes("L03"), "both failures are in the prompt");
  assert.ok(!prompt.includes("L01"), "a passed result is not");
});

// ---------------------------------------------------------------- 11, 12: the prompt

test("AC11: a project secret and a secret of the run's environment inside a failure message never reach the provider's prompt", async () => {
  const f = await fixture(local);
  const own = createEnvironment(local.db, f.projectId, { name: "staging", baseUrl: "https://staging.example.test" });
  const projectSecret = "canary-project-secret-079b-aaaa";
  const environmentSecret = "canary-environment-secret-079b-bbbb";
  local.vault.set({ projectId: f.projectId, name: "API_TOKEN", value: projectSecret });
  local.vault.set({ projectId: f.projectId, environmentId: own.id, name: "STAGING_KEY", value: environmentSecret });
  const run = createRun(local.db, { projectId: f.projectId, suiteId: f.suiteId, label: "Redact", environmentId: own.id });
  updateRunStatus(local.db, run.id, "running");
  saveResults(local.db, run.id, [
    failure("L02", "sign out with " + projectSecret, `Expected token ${projectSecret} and key ${environmentSecret} to match; Timeout 5000ms`),
    failure("L03", "reset password", `Key ${environmentSecret} refused; Timeout 5000ms`),
  ]);
  updateRunStatus(local.db, run.id, "failed");
  for (const extra of [{ caseIds: ["L02"] }, { caseIds: ["L02", "L03"] }, { caseIds: undefined }]) {
    const before = promptLog(local).length;
    await started(local, f, null, { runId: run.id, ...extra });
    const prompt = promptLog(local).slice(before);
    assert.match(prompt, /Timeout 5000ms/, "the message reached the prompt, so the checks below look at the right text");
    assert.ok(!prompt.includes(projectSecret), "the project secret is in the prompt " + JSON.stringify(extra));
    assert.ok(!prompt.includes(environmentSecret), "the environment secret is in the prompt " + JSON.stringify(extra));
  }
});

test("AC12: a run with failed L02 and L03 and caseIds [L02]: the prompt names L02 and not L03", async () => {
  const f = await fixture(local);
  const before = promptLog(local).length;
  await started(local, f, null);
  const prompt = promptLog(local).slice(before);
  assert.ok(prompt.includes("L02"), "L02 is in the prompt");
  assert.ok(prompt.includes("sign out"), "its title is");
  assert.ok(!prompt.includes("L03"), "L03 is in the prompt");
  assert.ok(!prompt.includes("reset password"), "the title of L03 is in the prompt");
});

test("AC12: a chosen case past the first 100 failures of the run still reaches the prompt, and the ones before it do not", async () => {
  const f = await fixture(
    local,
    Array.from({ length: 120 }, (_, index) => failure("C" + String(index + 1).padStart(3, "0"), "case title " + (index + 1), "failed " + (index + 1))),
  );
  const before = promptLog(local).length;
  await started(local, f, null, { caseIds: ["C120"] });
  const prompt = promptLog(local).slice(before);
  assert.ok(prompt.includes("C120") && prompt.includes("case title 120"), "C120 is in the prompt");
  assert.ok(!prompt.includes("C001") && !prompt.includes("C100"), "an unchosen failure is in the prompt");
});

// ---------------------------------------------------------------- 13-18: the review gate

test("AC13: when the agent changed a test file the job ends in review with the changed files listed", async () => {
  const f = await fixture(local);
  const job = await started(local, f, null);
  assert.equal(job.status, "review", JSON.stringify(job));
  assert.deepEqual((job.output!.files as Array<{ path: string }>).map((file) => file.path), ["tests/fixed.test.mjs"]);
  const read = await local.send("GET", `/jobs/${job.id}`, null);
  assert.equal(read.status, 200);
  assert.deepEqual(read.json.output.files.map((file: { path: string }) => file.path), ["tests/fixed.test.mjs"]);
});

test("AC14: a job in review has no commit, no agent branch on the remote, and the defect, quarantine, job and tracker counts are as before the start", async () => {
  const f = await fixture(local);
  const project = f.projectId;
  local.vault.set({ projectId: project, name: "TRACKER_TOKEN", value: "tracker-token-079b" });
  local.db.prepare("INSERT INTO trackers (project_id, kind, base_url, project_key, token_secret) VALUES (?, 'gitlab', ?, 'team/app', 'TRACKER_TOKEN')").run(project, `http://127.0.0.1:${local.trackerPort}`);
  const before = { defects: count(local.db, "defects"), quarantine: count(local.db, "quarantine"), jobs: count(local.db, "agent_jobs"), tracker: local.trackerCalls }; // the tracker count is an "as before" check: no job step calls the tracker
  const job = await started(local, f, null);
  assert.equal(job.status, "review");
  const read = (await local.send("GET", `/jobs/${job.id}`, null)).json;
  assert.ok(!read.commitSha, "commitSha is empty: " + JSON.stringify(read.commitSha));
  const branches = execFileSync("git", ["branch", "--list", read.branch], { cwd: local.remote, encoding: "utf8" });
  assert.equal(read.branch.startsWith("test/ai-"), true, "the job has a branch name of its own: " + read.branch);
  assert.equal(branches.trim(), "", "the remote holds the agent branch");
  assert.deepEqual({ defects: count(local.db, "defects"), quarantine: count(local.db, "quarantine"), jobs: count(local.db, "agent_jobs") - 1, tracker: local.trackerCalls }, before);
});

test("AC15: when the agent changed nothing the job is failed with no-changes and output.summary holds the agent's words", async () => {
  const f = await fixture(local);
  const job = await started(local, f, null, { instructions: "PRODUCT-IS-WRONG" });
  assert.deepEqual([job.status, job.errorCode], ["failed", "no-changes"]);
  assert.match(String(job.output!.summary), /the product is wrong/);
  assert.deepEqual(job.output!.files, []);
  const read = (await local.send("GET", `/jobs/${job.id}`, null)).json;
  assert.deepEqual([read.status, read.errorCode, read.output.summary], ["failed", "no-changes", job.output!.summary]);
});

test("AC16: commit on a job in review whose verification has not passed answers 400 verify-first", async () => {
  const f = await fixture(local);
  const job = await started(local, f, null);
  assert.equal(job.status, "review");
  const commit = await local.send("POST", `/jobs/${job.id}/commit`, null, { message: "test: fix the sign-out wait" });
  assert.deepEqual([commit.status, commit.json], [400, { error: "verify-first", field: "job" }]);
  assert.equal(getJob(local.db, job.id).status, "review");
  assert.equal(getJob(local.db, job.id).commitSha, null);
});

test("AC17: hosted: verify by a role with ai.use but not ai.deliver is 403, by a non-member 404, by a Lead 201", async () => {
  const f = await fixture(hosted);
  const job = await started(hosted, f, "member.u");
  assert.equal(job.status, "review");
  const permissions = (name: string) => JSON.parse((hosted.db.prepare("SELECT permissions FROM roles WHERE name = ?").get(name) as { permissions: string }).permissions) as string[];
  assert.ok(permissions("AI use only").includes("ai.use") && !permissions("AI use only").includes("ai.deliver"), "the control role holds ai.use and not ai.deliver");
  const none = await hosted.send("POST", `/jobs/${job.id}/verify`, null, {});
  assert.deepEqual([none.status, none.json.error], [401, "login-required"]);
  for (const [who, status, error] of [
    ["aiuse.u", 403, "forbidden"],
    ["viewer.u", 403, "forbidden"],
    ["client.qa", 403, "forbidden"],
    ["outsider", 404, "not-found"],
  ] as const) {
    const reply = await hosted.send("POST", `/jobs/${job.id}/verify`, who, {});
    assert.deepEqual([reply.status, reply.json.error], [status, error], who);
  }
  assert.equal(getJob(hosted.db, job.id).verifyRunId, null, "no refusal started a verification run");
  const lead = await hosted.send("POST", `/jobs/${job.id}/verify`, "lead.one", {});
  assert.equal(lead.status, 201, JSON.stringify(lead.json));
  await hosted.runs.whenIdle();
  assert.equal(getRun(hosted.db, lead.json.id).status, "passed");
});

test("AC18: a committed job is pushed to a branch under the repository's agent prefix, never the default branch", async () => {
  const f = await fixture(local);
  const remoteMain = () => execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: local.remote, encoding: "utf8" }).trim();
  const mainBefore = remoteMain();
  assert.match(mainBefore, /^[0-9a-f]{40}$/, "the remote has a main commit before the job");
  const job = await started(local, f, null);
  assert.equal(job.status, "review");
  const verify = await local.send("POST", `/jobs/${job.id}/verify`, null, {});
  assert.equal(verify.status, 201, JSON.stringify(verify.json));
  await local.runs.whenIdle();
  assert.equal(getRun(local.db, verify.json.id).status, "passed");
  const commit = await local.send("POST", `/jobs/${job.id}/commit`, null, { message: "test: fix the sign-out wait" });
  assert.equal(commit.status, 200, JSON.stringify(commit.json));
  assert.match(commit.json.commitSha, /^[0-9a-f]{40}$/);
  const push = await local.send("POST", `/jobs/${job.id}/push`, null, {});
  assert.equal(push.status, 200, JSON.stringify(push.json));
  assert.equal(push.json.status, "pushed");
  assert.match(push.json.branch, /^test\/ai-/);
  const heads = execFileSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd: local.remote, encoding: "utf8" }).trim().split("\n");
  assert.ok(heads.includes(push.json.branch), "the branch is on the remote: " + heads.join(","));
  assert.ok(heads.includes("main"), "the remote still has its default branch");
  assert.equal(remoteMain(), mainBefore, "the push did not move the default branch");
});

test("AC12: a legacy fix-tests job whose stored input holds more than 100 caseIds gets a prompt that names at most 100 of them", async () => {
  const f = await fixture(
    local,
    Array.from({ length: 150 }, (_, index) => failure("C" + String(index + 1).padStart(3, "0"), "case title " + (index + 1), "failed " + (index + 1))),
  );
  const job = await started(local, f, null, { caseIds: ["C001"] });
  assert.equal(job.status, "review");
  // The start refuses 101 IDs; a job row from before that check can hold more. Make one, then send it back to its agent: the prompt is built again from the row.
  const ids = Array.from({ length: 150 }, (_, index) => "C" + String(index + 1).padStart(3, "0"));
  local.db.prepare("UPDATE agent_jobs SET input = json_set(input, '$.caseIds', json(?)) WHERE id = ?").run(JSON.stringify(ids), job.id);
  const before = promptLog(local).length;
  await local.agent.requestChanges(job.id, "once more");
  await settled(local, job.id);
  const prompt = promptLog(local).slice(before);
  const named = new Set(prompt.match(/\bC\d{3}\b/g));
  assert.ok(prompt.includes("C100") && prompt.includes("case title 100"), "the first 100 are in the prompt");
  assert.ok(named.size <= 100, "the prompt names " + named.size + " cases");
  assert.ok(!prompt.includes("C101"), "C101 is in the prompt");
});
