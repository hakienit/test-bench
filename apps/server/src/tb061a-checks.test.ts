// TB-061 slice a, acceptance tests for the review routes (criteria 1, 7, 17-20 through HTTP, and 22, 23, 24).
// The check rules themselves are proven in packages/core/src/tb061a-checks.test.ts; here the question is the route:
// shape, filters, writes, who may read, and the 2-second budget for a folder of 500 cases.
// Hosted and local servers are started with their own data; every test makes its own project.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, createCase, createProject, createRequirement, createRole, type Db, getCase, openDb, prepareDataDir, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

useTestDeadline();

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const IDS = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "B1", "B2", "B3", "F1", "F2", "F3", "F4", "C3", "A1"];

// ---------------------------------------------------------------- servers

interface Env {
  port: number;
  db: Db;
  hosted: boolean;
  cookies: Record<string, string>;
  close: () => Promise<void>;
  send: (method: string, path: string, who: string | null) => Promise<{ status: number; json: Json }>;
}

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

async function boot(hosted: boolean): Promise<Env> {
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-061a-hosted-" : "tb-061a-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const cookies: Record<string, string> = {};
  const raw = (method: string, path: string, headers: Record<string, string>, body?: Buffer) =>
    new Promise<{ status: number; type: string; cookie: string; bytes: Buffer }>((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, bytes: Buffer.concat(chunks) }));
      });
      req.on("error", fail);
      req.end(body);
    });
  const send: Env["send"] = async (method, path, who) => {
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(hosted ? (who ? { Cookie: cookies[who]! } : {}) : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, path, headers);
    return { status: res.status, json: res.type.includes("json") ? JSON.parse(res.bytes.toString("utf8")) : null };
  };
  const login = async (username: string) =>
    (await raw("POST", "/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ username, password: PASSWORD })))).cookie;
  const post = (path: string, who: string, body: unknown) =>
    raw("POST", path, { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json", Cookie: cookies[who]! }, Buffer.from(JSON.stringify(body)));
  const env: Env = {
    port, db, hosted, cookies, send,
    close: async () => {
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  };
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    cookies.admin = await login("admin");
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [
      { username: "alice", password: PASSWORD },
      { username: "lead", password: PASSWORD },
      { username: "viewer", password: PASSWORD },
      { username: "custom", password: PASSWORD },
      { username: "outsider", password: PASSWORD },
      { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await post("/users", "admin", body)).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["alice", "lead", "viewer", "custom", "outsider", "client"]) cookies[username] = await login(username);
  }
  return env;
}

let hosted: Env;
let local: Env;
let bareRole: string;

before(async () => {
  hosted = await boot(true);
  local = await boot(false);
  // A custom role holding no permission the review needs: reading a review needs membership only (criterion 23).
  bareRole = createRole(hosted.db, { name: "Executor only", permissions: ["manual.execute"] }).id;
});
after(async () => {
  await hosted.close();
  await local.close();
});

/** A project made in process (a fast seed); the hosted one has the standard members, the outsider is never one. */
async function project(env: Env): Promise<string> {
  const id = createProject(env.db, { name: "Checks " + Math.random().toString(36).slice(2, 8) }).id;
  if (env.hosted)
    for (const [username, roleId] of [["admin", "lead"], ["alice", "member"], ["lead", "lead"], ["viewer", "viewer"], ["custom", bareRole], ["client", "viewer"]] as const) setMember(env.db, id, { username, roleId });
  return id;
}

const REQUIREMENT_TEXT = 'When the account is locked the sign-in page shows "Account locked" after 3 failed attempts.';
const FULL = {
  title: "Locked user cannot sign in",
  objective: "Prove that a locked user is refused at sign in.",
  preconditions: ["A registered user whose account is locked"],
  testData: ["user: locked.user"],
  postconditions: ["The account stays locked"],
  steps: [
    { action: "Open the sign-in page", expected: "The sign-in form shows a user field and a password field" },
    { action: "Enter the locked user name and submit", expected: 'The message "Account locked" shows' },
  ],
  requirementKeys: ["FR-1"],
};

let counter = 0;
/** A case with a unique key; FR-1 is created on first use with text. */
function seedCase(env: Env, projectId: string, extra: Record<string, unknown> = {}) {
  if (!env.db.prepare("SELECT 1 FROM requirements WHERE project_id = ? AND key = 'FR-1'").get(projectId)) {
    createRequirement(env.db, projectId, { key: "FR-1", title: "Locked accounts" });
    env.db.prepare("UPDATE requirements SET body = ? WHERE project_id = ? AND key = 'FR-1'").run(REQUIREMENT_TEXT, projectId);
  }
  return createCase(env.db, projectId, { key: "TC-" + ++counter, ...FULL, ...extra });
}

const caseUrl = (id: string, query = "") => `/cases/${id}/checks${query}`;
const projectUrl = (pid: string, query = "") => `/projects/${pid}/checks${query}`;

// ---------------------------------------------------------------- criteria

test("AC1: GET cases/:id/checks answers 200 with the case header, score, verdict, group scores, counts and one result per check", async () => {
  const pid = await project(hosted);
  const made = seedCase(hosted, pid);
  const reply = await hosted.send("GET", caseUrl(made.id), "alice");
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  const body = reply.json;
  assert.deepEqual([body.caseId, body.key, body.title, body.status, body.version, body.executionType, body.skipped], [made.id, made.key, FULL.title, "ready", 1, "manual", null]);
  assert.deepEqual(body.checks.map((item: Json) => item.id), IDS);
  for (const item of body.checks) {
    assert.ok(["structure", "business", "flow", "coverage", "automation"].includes(item.group), item.id);
    assert.ok(["blocker", "major", "minor"].includes(item.severity), item.id);
    assert.ok(["met", "not-met", "flag", "not-applicable"].includes(item.outcome), item.id);
    assert.equal(typeof item.hint, "string", item.id);
    assert.ok(item.hint, item.id);
    assert.equal(item.heuristic, item.outcome === "flag", item.id);
  }
  assert.equal(body.score, 100);
  assert.equal(body.verdict, "Clear");
  assert.deepEqual(Object.keys(body.counts).sort(), ["flag", "met", "notApplicable", "notMet"]);
  assert.deepEqual(Object.keys(body.groupScores).sort(), ["automation", "business", "coverage", "flow", "structure"]);
});

test("AC1: the project route returns every case of the folder with the same shape, ordered by folder then key", async () => {
  const pid = await project(hosted);
  const b = seedCase(hosted, pid, { key: "TC-902", folder: "B" });
  const a = seedCase(hosted, pid, { key: "TC-901", folder: "A", title: "Unlock by an administrator works" });
  const all = await hosted.send("GET", projectUrl(pid), "alice");
  assert.equal(all.status, 200, JSON.stringify(all.json));
  assert.deepEqual(all.json.cases.map((item: Json) => item.key), ["TC-901", "TC-902"]);
  assert.deepEqual(all.json.cases.map((item: Json) => item.checks.length), [16, 16]);
  assert.deepEqual((await hosted.send("GET", projectUrl(pid, "?folder=B"), "alice")).json.cases.map((item: Json) => item.caseId), [b.id]);
  assert.deepEqual((await hosted.send("GET", projectUrl(pid, "?requirement=FR-1"), "alice")).json.cases.map((item: Json) => item.caseId), [a.id, b.id]);
  assert.deepEqual((await hosted.send("GET", projectUrl(pid, "?folder=Nowhere"), "alice")).json, { cases: [], requirement: null }, "TB-061b adds the requirement block, null unless ?requirement= is given");
});

test("AC7: planted credentials in test data and step data appear nowhere in either response body", async () => {
  const pid = await project(hosted);
  const made = seedCase(hosted, pid, {
    testData: ["user: locked.user", "password=Hunter2!x"],
    steps: [{ action: "Call the API", expected: "The call is accepted", data: "Authorization: " + ["glpat", "a1B2c3D4e5F6g7H8i9J0"].join("-") }],
  });
  for (const reply of [await hosted.send("GET", caseUrl(made.id), "alice"), await hosted.send("GET", projectUrl(pid), "alice")]) {
    assert.equal(reply.status, 200);
    const text = JSON.stringify(reply.json);
    for (const secret of ["Hunter2", "glpat-", "a1B2c3D4e5F6g7H8i9J0"]) assert.ok(!text.includes(secret), "leaked " + secret.slice(0, 4));
    const s4 = (reply.json.checks ?? reply.json.cases[0].checks).find((item: Json) => item.id === "S4");
    assert.deepEqual([s4.outcome, s4.label, s4.heuristic], ["flag", "secret-like", true]);
  }
});

test("AC17: reading a review through either route leaves the case version, updatedAt, versions and audit log unchanged", async () => {
  const pid = await project(hosted);
  const made = seedCase(hosted, pid);
  const count = (table: string) => (hosted.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const before = { kase: getCase(hosted.db, made.id), versions: count("case_versions"), audits: count("audit_log") };
  for (const path of [caseUrl(made.id), caseUrl(made.id, "?group=business"), projectUrl(pid), projectUrl(pid, "?folder=")]) assert.equal((await hosted.send("GET", path, "alice")).status, 200, path);
  const after = getCase(hosted.db, made.id);
  assert.deepEqual([after.version, after.updatedAt], [before.kase.version, before.kase.updatedAt]);
  assert.deepEqual([count("case_versions"), count("audit_log")], [before.versions, before.audits]);
});

test("AC18: a deprecated case answers 200 skipped 'deprecated' with no score", async () => {
  const pid = await project(hosted);
  const made = seedCase(hosted, pid, { status: "deprecated" });
  const reply = await hosted.send("GET", caseUrl(made.id), "alice");
  assert.equal(reply.status, 200);
  assert.deepEqual([reply.json.skipped, reply.json.score, reply.json.verdict, reply.json.checks], ["deprecated", null, null, []]);
});

test("AC19: a case written before TB-050 answers 200 and its empty fields are not met", async () => {
  const pid = await project(hosted);
  const legacyId = randomUUID();
  hosted.db.prepare("INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES (?, ?, 'OLD-1', 'Old case', '[{\"action\":\"Open\",\"expected\":\"It loads\"}]', ?, ?)").run(legacyId, pid, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  const reply = await hosted.send("GET", caseUrl(legacyId), "alice");
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  const outcome = (id: string) => reply.json.checks.find((item: Json) => item.id === id).outcome;
  assert.deepEqual([outcome("S4"), outcome("S5"), outcome("B1")], ["not-met", "not-met", "not-met"]);
  assert.equal(reply.json.verdict, "Blocked");
});

test("AC20: ?group= returns only that group on both routes, with the whole-case score; an unknown group is 400 invalid on group", async () => {
  const pid = await project(hosted);
  const made = seedCase(hosted, pid, { postconditions: [] });
  const all = (await hosted.send("GET", caseUrl(made.id), "alice")).json;
  const business = await hosted.send("GET", caseUrl(made.id, "?group=business"), "alice");
  assert.equal(business.status, 200);
  assert.deepEqual(business.json.checks.map((item: Json) => item.id), ["B1", "B2", "B3"]);
  assert.deepEqual([business.json.score, business.json.verdict], [all.score, all.verdict]);
  const flow = (await hosted.send("GET", projectUrl(pid, "?group=flow"), "alice")).json;
  assert.deepEqual(flow.cases[0].checks.map((item: Json) => item.id), ["F1", "F2", "F3", "F4"]);
  for (const path of [caseUrl(made.id, "?group=nonsense"), projectUrl(pid, "?group=nonsense")]) {
    const bad = await hosted.send("GET", path, "alice");
    assert.deepEqual([bad.status, bad.json], [400, { error: "invalid", field: "group" }], path);
  }
});

async function reviewFolder(t: TestContext, count: number, boundMs?: number) {
  const pid = await project(hosted);
  const filler = (word: string) => (word + " rule text with ordinary words. ").repeat(Math.ceil(20_000 / (word.length + 28))).slice(0, 20_000);
  for (const key of ["PF-1", "PF-2", "PF-3"]) {
    createRequirement(hosted.db, pid, { key, title: "Performance " + key });
    hosted.db.prepare("UPDATE requirements SET body = ? WHERE project_id = ? AND key = ?").run(filler(key), pid, key);
  }
  for (let index = 1; index <= count; index++)
    createCase(hosted.db, pid, {
      key: "PERF-" + index,
      title: `Case number ${index} checks behaviour ${index * 7} of module ${index % 13}`,
      folder: "Bulk",
      objective: "Objective " + index,
      preconditions: ["A user exists " + index],
      testData: ["value: " + index],
      postconditions: ["Nothing is left over " + index],
      steps: [
        { action: `Open screen ${index}`, expected: `Screen ${index} shows` },
        { action: `Submit form ${index * 3}`, expected: `Message ${index * 5} shows` },
      ],
      requirementKeys: ["PF-1", "PF-2", "PF-3"],
    });
  // The server runs in this process: CPU time measures the work, not how busy the machine is.
  const started = process.cpuUsage();
  const reply = await hosted.send("GET", projectUrl(pid, "?folder=Bulk"), "alice");
  const spent = process.cpuUsage(started);
  const took = Math.round((spent.user + spent.system) / 1000);
  t.diagnostic(`${count} cases reviewed in ${took} ms of CPU on ${cpus()[0]?.model ?? "unknown cpu"} (${cpus().length} cores)`);
  assert.equal(reply.status, 200);
  assert.equal(reply.json.cases.length, count);
  if (boundMs !== undefined) assert.ok(took < boundMs, `took ${took} ms of CPU`);
}

test("AC22: a folder of 40 cases with three requirements of 20,000 characters is reviewed in one request", (t) => reviewFolder(t, 40));

test("PERF: AC22: a folder of 500 cases with three requirements of 20,000 characters is reviewed in one request within 2 seconds", (t) => reviewFolder(t, 500, 2000));

test("AC23: any internal member reads a review (Viewer, a role without review permissions, Member, Lead); external 403 forbidden; non-member 404; no session 401", async () => {
  const pid = await project(hosted);
  const made = seedCase(hosted, pid);
  for (const path of [caseUrl(made.id), projectUrl(pid)])
    for (const account of ["admin", "alice", "lead", "viewer", "custom"]) {
      const reply = await hosted.send("GET", path, account);
      assert.equal(reply.status, 200, `${account} ${path}: ${JSON.stringify(reply.json)}`);
    }
  for (const path of [caseUrl(made.id), caseUrl(made.id, "?group=business"), projectUrl(pid), projectUrl(pid, "?folder=")]) {
    const external = await hosted.send("GET", path, "client");
    assert.deepEqual([external.status, external.json.error], [403, "forbidden"], "external " + path);
    assert.ok(!JSON.stringify(external.json).includes(made.key), "no case data in the refusal");
    assert.equal((await hosted.send("GET", path, "outsider")).status, 404, "non-member " + path);
    const anonymous = await hosted.send("GET", path, null);
    assert.deepEqual([anonymous.status, anonymous.json.error], [401, "login-required"], "anonymous " + path);
  }
  assert.equal((await hosted.send("GET", caseUrl("00000000-0000-4000-8000-0000000000aa"), "alice")).status, 404, "unknown case");
});

test("AC24: local mode answers both routes without an account and keeps the same shapes and refusals", async () => {
  const pid = await project(local);
  const made = seedCase(local, pid);
  const one = await local.send("GET", caseUrl(made.id), null);
  assert.equal(one.status, 200, JSON.stringify(one.json));
  assert.deepEqual(one.json.checks.map((item: Json) => item.id), IDS);
  assert.equal(one.json.score, 100);
  const many = await local.send("GET", projectUrl(pid, "?folder="), null);
  assert.equal(many.status, 200);
  assert.deepEqual(many.json.cases.map((item: Json) => item.key), [made.key]);
  assert.equal((await local.send("GET", caseUrl(made.id, "?group=automation"), null)).json.checks.length, 1);
  assert.deepEqual((await local.send("GET", caseUrl(made.id, "?group=x"), null)).json, { error: "invalid", field: "group" });
  assert.equal((await local.send("GET", caseUrl("00000000-0000-4000-8000-0000000000aa"), null)).status, 404);
});
