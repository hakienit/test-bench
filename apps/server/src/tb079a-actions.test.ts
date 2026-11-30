// TB-079 slice a at the API: the row actions (Create defect, Quarantine) and Triage with AI reuse routes that already exist, so these
// tests pin what the web relies on: a triage creates nothing on its own (7), the refusals by account kind (9, 19, 24), what the defect
// and quarantine routes store (14, 15, 21) and an imported run without a suite (31). A local and a hosted server run here with their own
// data; a script stands in for the text provider and a local HTTP server for the issue tracker. The web half is in
// apps/web/src/pages/tb079a-actions.test.tsx.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Provider } from "@test-bench/agent";
import { bootstrapAdmin, createCase, createEnvironment, createJob, createProject, createRepository, createRole, createRun, createSuite, type Db, getJob, openDb, prepareDataDir, saveResults, setCodeJobsAllowed, updateJob, updateRunStatus } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// Answers every triage with one row for L02, the failed case of the runs below.
// It also keeps every prompt it was given in `prompts.log` next to itself, so a test can read what the provider received.
const TEXT_AGENT = `
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => {
  appendFileSync(join(dirname(fileURLToPath(import.meta.url)), "prompts.log"), prompt + "\\n=====\\n");
  console.log(JSON.stringify({ items: [{ caseId: "L02", category: "defect", rationale: "The call is wrong.", nextStep: "File a bug." }] }));
});
`;
const JUNIT = '<testsuite><testcase name="L01 sign in" time="1"/><testcase name="L02 sign out"><failure message="Timeout 5000ms"/></testcase></testsuite>';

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
  hosted: boolean;
  base: string;
  trackerCalls: number;
  trackerPort: number;
  cookies: Record<string, string>;
  /** `who`: a hosted account name, or null for no session; ignored in local mode. */
  send: (method: string, path: string, who: string | null, json?: unknown) => Promise<{ status: number; json: Json }>;
  /** A CI upload with a project token: no session, no origin. */
  ingest: (token: string, xml: string) => Promise<{ status: number; json: Json }>;
  close: () => Promise<void>;
}

async function boot(hosted: boolean): Promise<Env> {
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-079a-hosted-" : "tb-079a-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const scriptPath = join(base, "text-agent.mjs");
  await writeFile(scriptPath, TEXT_AGENT);
  const text: Provider = { id: "script-text", label: "script-text", agent: "script", capability: "text", isolation: "os", available: true, version: "test", verified: true, detail: "", command: [process.execPath, scriptPath] };
  // A write provider too, so a code job can be started; it is never run here (the tests that use it are refused first).
  const write: Provider = { ...text, id: "script-write", label: "script-write", capability: "write" };
  agent.providerSource = async () => [text, write];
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
  const ingest: Env["ingest"] = async (token, xml) => {
    const res = await raw("POST", "/api/v1/ingest?label=Imported", { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, Buffer.from(xml));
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
      { username: "custom.u", password: PASSWORD },
      { username: "outsider", password: PASSWORD },
      { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["lead.one", "member.u", "viewer.u", "custom.u", "outsider", "client.qa"]) cookies[username] = await login(username);
  }
  return {
    db,
    vault,
    hosted,
    base,
    get trackerCalls() {
      return env.trackerCalls;
    },
    trackerPort,
    cookies,
    send,
    ingest,
    close: async () => {
      await agent.stop(5000);
      await new Promise((done) => bench.server.close(done));
      await new Promise((done) => tracker.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  } as Env;
}

const count = (db: Db, table: "defects" | "quarantine" | "agent_jobs") => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** A tracker in the project's row (the API accepts only https, so the row is written directly) and its token in the vault. */
function configureTracker(env: Env, projectId: string) {
  env.vault.set({ projectId, name: "TRACKER_TOKEN", value: "tracker-token-079" });
  env.db.prepare("INSERT INTO trackers (project_id, kind, base_url, project_key, token_secret) VALUES (?, 'gitlab', ?, 'team/app', 'TRACKER_TOKEN')").run(projectId, `http://127.0.0.1:${env.trackerPort}`);
}

/** A finished run of the project with one failed case, no suite. */
function failedRun(db: Db, projectId: string) {
  const run = createRun(db, { projectId, suiteId: null, label: "Imported" });
  updateRunStatus(db, run.id, "running");
  saveResults(db, run.id, [{ caseId: "L02", title: "sign out", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: "Timeout 5000ms" }]);
  updateRunStatus(db, run.id, "failed");
  return run;
}

let local: Env;
let hosted: Env;
let shop: string; // hosted project
let other: string; // hosted project the outsider leads
let hostedRun: string;
let memberRoleId: string;
let customRoleId: string;

before(async () => {
  local = await boot(false);
  hosted = await boot(true);
  // A role that holds none of ai.use, defects.write and quarantine.manage.
  customRoleId = createRole(hosted.db, { name: "Cases only", permissions: ["cases.write", "runs.start"] }).id;
  memberRoleId = "member";
  const created = async (name: string, lead: string) => (await hosted.send("POST", "/projects", "admin", { name, lead })).json.id as string;
  shop = await created("Shop", "lead.one");
  other = await created("Other", "outsider");
  for (const [username, roleId] of [
    ["member.u", memberRoleId],
    ["viewer.u", "viewer"],
    ["custom.u", customRoleId],
    ["client.qa", "viewer"],
  ] as const)
    assert.equal((await hosted.send("PUT", `/projects/${shop}/members`, "lead.one", { username, roleId })).status, 200, username);
  configureTracker(hosted, shop);
  hostedRun = failedRun(hosted.db, shop).id;
}, { timeout: 60_000 });

after(async () => {
  await local.close();
  await hosted.close();
});

/** Starts a triage of the run and waits for it to reach review. */
async function triage(env: Env, projectId: string, runId: string, who: string | null = null) {
  const started = await env.send("POST", `/projects/${projectId}/jobs`, who, { scenario: "triage-failures", runId, title: "Triage test" });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  // A job still working holds one of two agent slots; waiting here keeps the next test clear of agent-busy.
  return until("the triage job to reach review", () => (getJob(env.db, started.json.id).status === "review" ? getJob(env.db, started.json.id) : false));
}

// ---------------------------------------------------------------- 7: a triage creates nothing

test("AC7: a finished triage job leaves the defect, quarantine and job counts as they were and sends the tracker nothing", async () => {
  const project = (await local.send("POST", "/projects", null, { name: "Seven" })).json.id as string;
  configureTracker(local, project);
  const run = failedRun(local.db, project);
  const before = { defects: count(local.db, "defects"), quarantine: count(local.db, "quarantine"), jobs: count(local.db, "agent_jobs"), tracker: local.trackerCalls };
  const job = await triage(local, project, run.id);
  assert.deepEqual(job.output?.items, [{ caseId: "L02", category: "defect", rationale: "The call is wrong.", nextStep: "File a bug." }], "the model's row is there, so the job did its work");
  assert.deepEqual({ defects: count(local.db, "defects"), quarantine: count(local.db, "quarantine"), jobs: count(local.db, "agent_jobs") - 1, tracker: local.trackerCalls }, before);
  // The same after the person reads it: marking it reviewed creates nothing either.
  assert.equal((await local.send("POST", `/jobs/${job.id}/acknowledge`, null, {})).status, 200);
  assert.deepEqual({ defects: count(local.db, "defects"), quarantine: count(local.db, "quarantine"), jobs: count(local.db, "agent_jobs") - 1, tracker: local.trackerCalls }, before);
});

// ---------------------------------------------------------------- 9, 19, 24: refusals by account

const REFUSED = [
  ["viewer.u", 403, "forbidden"],
  ["client.qa", 403, "forbidden"],
  ["custom.u", 403, "forbidden"],
  ["outsider", 404, "not-found"],
] as const;

test("AC9: POST jobs answers 403 for Viewer, an external account and a role without ai.use, 404 for a non-member; 401 without a session; a Member starts it", async () => {
  const body = { scenario: "triage-failures", runId: hostedRun, title: "Triage" };
  const before = count(hosted.db, "agent_jobs");
  assert.deepEqual([(await hosted.send("POST", `/projects/${shop}/jobs`, null, body)).status, (await hosted.send("POST", `/projects/${shop}/jobs`, null, body)).json.error], [401, "login-required"]);
  for (const [who, status, error] of REFUSED) {
    const reply = await hosted.send("POST", `/projects/${shop}/jobs`, who, body);
    assert.deepEqual([reply.status, reply.json.error], [status, error], who);
  }
  assert.equal(count(hosted.db, "agent_jobs"), before, "no refusal started a job");
  // Control: the default Member role holds ai.use, so the refusals above are the missing permission and not a broken setup.
  const permissions = JSON.parse((hosted.db.prepare("SELECT permissions FROM roles WHERE id = 'member'").get() as { permissions: string }).permissions) as string[];
  assert.ok(permissions.includes("ai.use") && permissions.includes("defects.write") && !permissions.includes("quarantine.manage"), "the default Member role: " + permissions.join(","));
  const job = await triage(hosted, shop, hostedRun, "member.u");
  assert.equal(job.projectId, shop);
});

test("AC19: both defect routes answer 403 for Viewer, an external account and a role without defects.write, 404 for a non-member; a Member and a Lead are served", async () => {
  const create = { title: "L02 fails", description: "x", caseKey: "L02", runId: hostedRun };
  const link = { key: "PROJ-1", caseKey: "L02", runId: hostedRun };
  const before = { defects: count(hosted.db, "defects"), tracker: hosted.trackerCalls };
  for (const [who, status, error] of REFUSED) {
    for (const [path, json] of [["/defects/create", create], ["/defects", link]] as const) {
      const reply = await hosted.send("POST", `/projects/${shop}${path}`, who, json);
      assert.deepEqual([reply.status, reply.json.error], [status, error], who + " " + path);
    }
  }
  assert.equal((await hosted.send("POST", `/projects/${shop}/defects`, null, link)).status, 401);
  assert.deepEqual({ defects: count(hosted.db, "defects"), tracker: hosted.trackerCalls }, before, "no refusal stored a defect or reached the tracker");
  // Controls.
  assert.equal((await hosted.send("POST", `/projects/${shop}/defects`, "member.u", link)).status, 201);
  assert.equal((await hosted.send("POST", `/projects/${shop}/defects/create`, "lead.one", create)).status, 201);
});

test("AC24: PUT quarantine answers 403 for a Member, Viewer and an external account, 404 for a non-member and 200 for a Lead", async () => {
  const body = { caseKey: "L02", reason: "Known defect", owner: "QA", days: 7 };
  const before = count(hosted.db, "quarantine");
  assert.equal((await hosted.send("PUT", `/projects/${shop}/quarantine`, null, body)).status, 401);
  for (const [who, status, error] of [["member.u", 403, "forbidden"], ...REFUSED] as const) {
    const reply = await hosted.send("PUT", `/projects/${shop}/quarantine`, who, body);
    assert.deepEqual([reply.status, reply.json.error], [status, error], who);
  }
  assert.equal(count(hosted.db, "quarantine"), before, "no refusal stored an entry");
  const ok = await hosted.send("PUT", `/projects/${shop}/quarantine`, "lead.one", body);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.caseKey, "L02");
  assert.equal(count(hosted.db, "quarantine"), before + 1);
  // Reading is open to every member, so the row marks work for a Viewer.
  assert.deepEqual((await hosted.send("GET", `/projects/${shop}/quarantine`, "viewer.u")).json.map((item: { caseKey: string }) => item.caseKey), ["L02"]);
  assert.equal((await hosted.send("GET", `/projects/${other}/quarantine`, "viewer.u")).status, 404, "another project stays hidden");
});

// ---------------------------------------------------------------- 14, 15: Create defect

test("AC14: defects/create stores the caseKey and runId it was sent, the key and link of the tracker's issue; without runId the stored runId is null", async () => {
  const project = (await local.send("POST", "/projects", null, { name: "Fourteen" })).json.id as string;
  configureTracker(local, project);
  const run = failedRun(local.db, project);
  const calls = local.trackerCalls;
  const withRun = await local.send("POST", `/projects/${project}/defects/create`, null, { title: "L02 fails: sign out", description: "Run " + run.id + "\nCase L02: sign out", caseKey: "L02", runId: run.id });
  assert.equal(withRun.status, 201, JSON.stringify(withRun.json));
  assert.deepEqual([withRun.json.key, withRun.json.url, withRun.json.title, withRun.json.caseKey, withRun.json.runId], ["team/app#42", "https://gitlab.example.test/team/app/-/issues/42", "L02 fails: sign out", "L02", run.id]);
  const history = await local.send("POST", `/projects/${project}/defects/create`, null, { title: "L02 flaky", description: "", caseKey: "L02" });
  assert.equal(history.status, 201);
  assert.deepEqual([history.json.caseKey, history.json.runId], ["L02", null]);
  assert.equal(local.trackerCalls, calls + 2);
  // What the row reads back: by run, and by case.
  assert.deepEqual((await local.send("GET", `/projects/${project}/defects?runId=${run.id}`, null)).json.map((item: { title: string }) => item.title), ["L02 fails: sign out"]);
  assert.equal((await local.send("GET", `/projects/${project}/defects?caseKey=L02`, null)).json.length, 2);
  // A run of another project is refused before the tracker sees anything.
  const foreign = failedRun(local.db, createProject(local.db, { name: "Fourteen other" }).id);
  const refused = await local.send("POST", `/projects/${project}/defects/create`, null, { title: "x", description: "", caseKey: "L02", runId: foreign.id });
  assert.deepEqual([refused.status, refused.json], [400, { error: "invalid", field: "runId" }]);
  assert.equal(local.trackerCalls, calls + 2);
});

test("AC15: with no tracker defects/create answers 400 tracker-not-configured and stores nothing; a typed key still links", async () => {
  const project = (await local.send("POST", "/projects", null, { name: "Fifteen" })).json.id as string;
  const run = failedRun(local.db, project);
  const before = count(local.db, "defects");
  const refused = await local.send("POST", `/projects/${project}/defects/create`, null, { title: "L02 fails", description: "x", caseKey: "L02", runId: run.id });
  assert.deepEqual([refused.status, refused.json], [400, { error: "tracker-not-configured", field: "tracker" }]);
  assert.equal(count(local.db, "defects"), before);
  const linked = await local.send("POST", `/projects/${project}/defects`, null, { key: "PROJ-123", url: "https://tracker.example.test/PROJ-123", caseKey: "L02", runId: run.id });
  assert.equal(linked.status, 201);
  assert.deepEqual([linked.json.key, linked.json.caseKey, linked.json.runId], ["PROJ-123", "L02", run.id]);
  assert.equal(count(local.db, "defects"), before + 1);
});

// ---------------------------------------------------------------- 21: quarantine validation

test("AC21: PUT quarantine refuses an empty reason, an empty owner, a 501-character reason, an 81-character owner and days 0, 91, 1.5 and \"x\", storing nothing", async () => {
  const project = (await local.send("POST", "/projects", null, { name: "TwentyOne" })).json.id as string;
  const valid = { caseKey: "L02", reason: "Known defect", owner: "QA", days: 3 };
  // The server checks caseKey, days, reason and owner in that order, so each case breaks one field and keeps the others valid.
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ["empty reason", { reason: "" }, "required", "reason"],
    ["empty owner", { owner: "" }, "required", "owner"],
    ["501-character reason", { reason: "r".repeat(501) }, "too-long", "reason"],
    ["81-character owner", { owner: "o".repeat(81) }, "too-long", "owner"],
    ["days 0", { days: 0 }, "invalid", "days"],
    ["days 91", { days: 91 }, "invalid", "days"],
    ["days 1.5", { days: 1.5 }, "invalid", "days"],
    ['days "x"', { days: "x" }, "invalid", "days"],
  ];
  const before = count(local.db, "quarantine");
  for (const [name, change, error, field] of cases) {
    const reply = await local.send("PUT", `/projects/${project}/quarantine`, null, { ...valid, ...change });
    assert.deepEqual([reply.status, reply.json], [400, { error, field }], name);
  }
  assert.equal(count(local.db, "quarantine"), before, "no row was stored");
  // The edges that are allowed: 500 and 80 characters, days 1 and 90.
  for (const change of [{ reason: "r".repeat(500), owner: "o".repeat(80), days: 1 }, { days: 90 }]) {
    const reply = await local.send("PUT", `/projects/${project}/quarantine`, null, { ...valid, ...change });
    assert.equal(reply.status, 200, JSON.stringify(change));
  }
  // The trap the web guards against: a missing or null days is stored as 14, not refused.
  const fallback = await local.send("PUT", `/projects/${project}/quarantine`, null, { caseKey: "L03", reason: "r", owner: "o", days: null });
  assert.equal(fallback.status, 200);
  const stored = Date.parse(fallback.json.expiresAt) - Date.now();
  assert.ok(stored > 13 * 86_400_000 && stored < 15 * 86_400_000, "null days became 14 days: " + stored);
});

// ---------------------------------------------------------------- 31: an imported run without a suite

test("AC31: an ingested run with no suite takes a defect with its runId, a quarantine and a triage job that reaches review", async () => {
  const project = (await local.send("POST", "/projects", null, { name: "Imported" })).json.id as string;
  configureTracker(local, project);
  const { token } = (await local.send("POST", `/projects/${project}/ingest-tokens`, null, { name: "CI" })).json;
  const upload = await local.ingest(token, JUNIT);
  assert.equal(upload.status, 201);
  const run = (await local.send("GET", `/runs/${upload.json.id}`, null)).json;
  assert.deepEqual([run.suiteId, run.source, run.failed], [null, "ingest", 1]);

  const defect = await local.send("POST", `/projects/${project}/defects/create`, null, { title: "L02 fails: sign out", description: "Run " + run.id, caseKey: "L02", runId: run.id });
  assert.equal(defect.status, 201, JSON.stringify(defect.json));
  assert.equal(defect.json.runId, run.id);
  assert.equal((await local.send("GET", `/projects/${project}/defects?runId=${run.id}`, null)).json.length, 1);
  const entry = await local.send("PUT", `/projects/${project}/quarantine`, null, { caseKey: "L02", reason: "Known defect", owner: "QA", days: 14 });
  assert.equal(entry.status, 200);
  assert.equal((await local.send("GET", `/runs/${run.id}/gate`, null)).json.passed, true, "the quarantine excuses the failure");

  const job = await triage(local, project, run.id);
  assert.equal(job.status, "review");
  assert.equal(job.input.runId, run.id);
  assert.equal((job.output as Json).items[0].caseId, "L02");
});

// ---------------------------------------------------------------- fix round: ids and secrets

test("TB-079a: a case id of another project is refused by start and by verify with 400 invalid on caseIds, and no job is made", async () => {
  const project = (await local.send("POST", "/projects", null, { name: "Own ids" })).json.id as string;
  const foreign = createCase(local.db, createProject(local.db, { name: "Foreign ids" }).id, { key: "F01", title: "Foreign" });
  const own = createCase(local.db, project, { key: "O01", title: "Own" });
  const repository = createRepository(local.db, project, { name: "repo", location: local.base });
  const suite = createSuite(local.db, project, { name: "Unit", kind: "vitest", repositoryId: repository.id });
  setCodeJobsAllowed(local.db, true);
  const before = count(local.db, "agent_jobs");
  for (const caseIds of [[own.id, foreign.id], [foreign.id]]) {
    const refused = await local.send("POST", `/projects/${project}/jobs`, null, { scenario: "automate-cases", title: "Automate", suiteId: suite.id, caseIds });
    assert.deepEqual([refused.status, refused.json], [400, { error: "invalid", field: "caseIds" }], JSON.stringify(caseIds));
  }
  assert.equal(count(local.db, "agent_jobs"), before, "no refusal made a job");
  // Control: the same request with only the project's own case starts a job, so the refusals are about the foreign id.
  const started = await local.send("POST", `/projects/${project}/jobs`, null, { scenario: "automate-cases", title: "Automate", suiteId: suite.id, caseIds: [own.id] });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  await until("the control job to stop", () => getJob(local.db, started.json.id).status !== "running");

  // verify reads the ids again: a job row that holds a foreign id (made before the check existed) is refused before anything is checked out.
  const old = createJob(local.db, { projectId: project, scenario: "automate-cases", title: "Old", provider: "script-write", agent: "script", input: { caseIds: [foreign.id] }, repositoryId: repository.id, suiteId: suite.id, baseBranch: "main" });
  updateJob(local.db, old.id, { status: "review", worktree: join(local.base, "no-such-worktree") });
  const verify = await local.send("POST", `/jobs/${old.id}/verify`, null, {});
  assert.deepEqual([verify.status, verify.json], [400, { error: "invalid", field: "caseIds" }]);
});

test("TB-079a: a secret of the project or of the run's environment inside a failure message never reaches the triage prompt", async () => {
  const project = (await local.send("POST", "/projects", null, { name: "Redact" })).json.id as string;
  const environment = createEnvironment(local.db, project, { name: "staging", baseUrl: "https://staging.example.test" });
  const projectSecret = "canary-project-secret-079-aaaa";
  const environmentSecret = "canary-environment-secret-079-bbbb";
  local.vault.set({ projectId: project, name: "API_TOKEN", value: projectSecret });
  local.vault.set({ projectId: project, environmentId: environment.id, name: "STAGING_KEY", value: environmentSecret });
  const run = createRun(local.db, { projectId: project, suiteId: null, label: "Redact", environmentId: environment.id });
  updateRunStatus(local.db, run.id, "running");
  saveResults(local.db, run.id, [
    { caseId: "L02", title: "sign out", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: `Expected token ${projectSecret} and key ${environmentSecret} to match; Timeout 5000ms` },
  ]);
  updateRunStatus(local.db, run.id, "failed");
  const log = join(local.base, "prompts.log");
  const seen = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  const before = seen().length;
  await triage(local, project, run.id);
  const prompt = seen().slice(before);
  assert.match(prompt, /Timeout 5000ms/, "the message reached the prompt, so the check below looks at the right text");
  assert.ok(!prompt.includes(projectSecret), "the project secret is in the prompt");
  assert.ok(!prompt.includes(environmentSecret), "the environment secret is in the prompt");
});

// ---------------------------------------------------------------- fix round: external accounts and the two lists

test("TB-079a: an external account gets 403 on the quarantine and defect lists; a Viewer, a Member and a non-member are served or hidden as before", async () => {
  await hosted.send("PUT", `/projects/${shop}/quarantine`, "lead.one", { caseKey: "L02", reason: "Known defect", owner: "QA", days: 7 });
  for (const path of [`/projects/${shop}/quarantine`, `/projects/${shop}/defects`, `/projects/${shop}/defects?runId=${hostedRun}`]) {
    const external = await hosted.send("GET", path, "client.qa");
    assert.deepEqual([external.status, external.json.error], [403, "forbidden"], "external " + path);
    assert.deepEqual([(await hosted.send("GET", path, null)).status], [401], "no session " + path);
    assert.equal((await hosted.send("GET", path, "outsider")).status, 404, "non-member " + path);
    for (const who of ["viewer.u", "member.u", "custom.u", "lead.one"]) assert.equal((await hosted.send("GET", path, who)).status, 200, who + " " + path);
  }
  // The body an internal member gets still names the entry.
  assert.deepEqual((await hosted.send("GET", `/projects/${shop}/quarantine`, "viewer.u")).json.map((item: { caseKey: string }) => item.caseKey), ["L02"]);
});
