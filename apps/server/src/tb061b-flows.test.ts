// TB-061 slice b, acceptance tests for the flow routes and the flow mapping (criteria 25-35, 43, 44 and 47 through HTTP; 36-42 reach the
// review routes). The rules themselves are proven in packages/core/src/tb061b-flows.test.ts; here the question is the route: status, error
// body, who may call it, what is written (and what is not), and that nothing crosses a project.
// Hosted and local servers are started with their own data; every test makes its own project.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, createCase, createFlow, createProject, createRequirement, createRole, type Db, getCase, listAudit, openDb, prepareDataDir, setMember, updateCase } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

useTestDeadline();

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const UNKNOWN = "00000000-0000-4000-8000-0000000000aa";

// ---------------------------------------------------------------- servers

interface Reply {
  status: number;
  json: Json;
}
interface Env {
  port: number;
  db: Db;
  hosted: boolean;
  close: () => Promise<void>;
  send: (method: string, path: string, who: string | null, body?: unknown) => Promise<Reply>;
  /** POST a JSON body announcing its size and wait for the answer before writing any of it (a refusal on the announced size must not depend on the body being sent). */
  sendAnnounced: (path: string, who: string, body: unknown) => Promise<Reply>;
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
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-061b-hosted-" : "tb-061b-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const cookies: Record<string, string> = {};
  const raw = (method: string, path: string, headers: Record<string, string>, body?: Buffer, announceOnly = false) =>
    new Promise<{ status: number; type: string; cookie: string; bytes: Buffer }>((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => (announceOnly && req.destroy(), done({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, bytes: Buffer.concat(chunks) })));
      });
      req.on("error", fail);
      // Announce only: the server answers on Content-Length and the unsent body leaves nothing for a reset to race with.
      if (announceOnly) req.flushHeaders();
      else req.end(body);
    });
  const send: Env["send"] = async (method, path, who, body) => {
    // A mapping is saved for the case version the person saw: tests that do not say otherwise send the current one (`version` in the body, even undefined, wins).
    const link = /^\/cases\/([0-9a-f-]{36})\/flow-link$/.exec(path);
    if (method === "PUT" && link && body && typeof body === "object" && !("version" in body)) {
      const row = db.prepare("SELECT version FROM cases WHERE id = ?").get(link[1]!) as { version: number } | undefined;
      if (row) body = { ...body, version: row.version };
    }
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(hosted ? (who ? { Cookie: cookies[who]! } : {}) : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, path, headers, body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
    return { status: res.status, json: res.type.includes("json") ? JSON.parse(res.bytes.toString("utf8")) : null };
  };
  const sendAnnounced: Env["sendAnnounced"] = async (path, who, body) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const headers = { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json", "Content-Length": String(bytes.length), Cookie: cookies[who]! };
    const res = await raw("POST", path, headers, bytes, true);
    return { status: res.status, json: res.type.includes("json") ? JSON.parse(res.bytes.toString("utf8")) : null };
  };
  const login = async (username: string) =>
    (await raw("POST", "/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ username, password: PASSWORD })))).cookie;
  const env: Env = {
    port, db, hosted, send, sendAnnounced,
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
      assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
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
  // A custom role without cases.write: reading a flow needs membership only, writing needs cases.write (criterion 47).
  bareRole = createRole(hosted.db, { name: "Executor only", permissions: ["manual.execute"] }).id;
});
after(async () => {
  await hosted.close();
  await local.close();
});

/** A project made in process; the hosted one has the standard members, the outsider is never one. */
function project(env: Env, members = true): string {
  const id = createProject(env.db, { name: "Flows " + Math.random().toString(36).slice(2, 8) }).id;
  if (env.hosted && members)
    for (const [username, roleId] of [["admin", "lead"], ["alice", "member"], ["lead", "lead"], ["viewer", "viewer"], ["custom", bareRole], ["client", "viewer"]] as const) setMember(env.db, id, { username, roleId });
  return id;
}

const STATES = [{ name: "Start", initial: true }, { name: "Login form" }, { name: "Locked" }, { name: "Home" }];
const TRANSITIONS = [
  { from: "Start", action: "Open sign-in", to: "Login form", kind: "main", guard: "", anchor: "§3.2.1" },
  { from: "Login form", action: "Fail three times", to: "Locked", kind: "negative", guard: "g".repeat(500), anchor: "" },
  { from: "Locked", action: "Admin unlocks", to: "Login form", kind: "alternative" },
  { from: "Login form", action: "Sign in", to: "Home", kind: "main" },
];
const flowBody = (extra: Record<string, unknown> = {}) => ({ name: "Sign-in", states: STATES, transitions: TRANSITIONS, ...extra });
const flowsUrl = (pid: string) => `/projects/${pid}/flows`;
let counter = 0;
const seedCase = (env: Env, pid: string, steps = 2, extra: Record<string, unknown> = {}) =>
  createCase(env.db, pid, {
    key: "TC-" + ++counter,
    title: "Locked user cannot sign in " + counter,
    objective: "Prove that a locked user is refused.",
    preconditions: ["A registered user"],
    testData: ["user: locked.user"],
    postconditions: ["The page shows the login form"],
    steps: Array.from({ length: steps }, (_, index) => ({ action: `Do thing ${index + 1}`, expected: `Result ${index + 1} shows` })),
    ...extra,
  });
const tid = (flow: Json, action: string): string => flow.transitions.find((item: Json) => item.action === action).id;
const steps = (...pairs: Array<[number, string]>) => pairs.map(([step, transitionId]) => ({ step, transitionId }));
const rows = (env: Env, table: string, where = "1 = 1", ...values: string[]) => (env.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...values) as { n: number }).n;
const check = (result: Json, id: string): Json => result.checks.find((item: Json) => item.id === id);

async function post(env: Env, pid: string, extra: Record<string, unknown> = {}, who = "alice"): Promise<Json> {
  const reply = await env.send("POST", flowsUrl(pid), who, flowBody(extra));
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  return reply.json;
}

// ---------------------------------------------------------------- criteria 25-31 over HTTP

test("AC25, AC26: POST a flow answers 201 and GET reads it back deep-equal with a coverage block; the list shows counts; guard and anchor survive", async () => {
  const pid = project(hosted);
  createRequirement(hosted.db, pid, { key: "FR-1", title: "One" });
  const flow = await post(hosted, pid, { requirementKeys: ["FR-1"] });
  assert.match(flow.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([flow.projectId, flow.name, flow.requirementKeys, flow.revision], [pid, "Sign-in", ["FR-1"], 1]);
  assert.equal(flow.transitions.length, 4);
  assert.equal(flow.transitions[0].anchor, "§3.2.1");
  assert.equal(flow.transitions[1].guard.length, 500);
  const read = await hosted.send("GET", `/flows/${flow.id}`, "viewer");
  assert.equal(read.status, 200, JSON.stringify(read.json));
  const { coverage, ...same } = read.json;
  assert.deepEqual(same, flow);
  assert.equal(coverage.transitions.length, 4);
  assert.deepEqual(coverage.summary.all, { covered: 0, total: 4 });
  const list = await hosted.send("GET", flowsUrl(pid), "viewer");
  assert.deepEqual(list.json, [{ id: flow.id, name: "Sign-in", requirementKeys: ["FR-1"], states: 4, transitions: 4, revision: 1, updatedAt: flow.updatedAt }]);
});

test("AC27-AC31: refusals answer 400 with the error code and the field; nothing is written", async () => {
  const pid = project(hosted);
  const expectations: Array<[string, Record<string, unknown>, string, string]> = [
    ["empty name", { name: "" }, "required", "name"],
    ["name of 121 characters", { name: "n".repeat(121) }, "too-long", "name"],
    ["no initial state", { states: [{ name: "A" }, { name: "B" }], transitions: [] }, "initial-state", "states"],
    ["two initial states", { states: [{ name: "A", initial: true }, { name: "B", initial: true }], transitions: [] }, "initial-state", "states"],
    ["transition to a missing state", { transitions: [{ from: "Start", action: "Go", to: "Nowhere", kind: "main" }] }, "unknown-state", "transitions"],
    ["states equal ignoring case", { states: [{ name: "Locked", initial: true }, { name: "locked" }], transitions: [] }, "duplicate", "states"],
    ["51 states", { states: Array.from({ length: 51 }, (_, index) => ({ name: "S" + index, initial: index === 0 })), transitions: [] }, "too-many", "states"],
    ["201 transitions", { transitions: Array.from({ length: 201 }, (_, index) => ({ from: "Start", action: "Go " + index, to: "Home", kind: "main" })) }, "too-many", "transitions"],
    ["unknown requirement key", { requirementKeys: ["FR-404"] }, "unknown-requirement", "requirementKeys"],
    ["guard of 501 characters", { transitions: [{ from: "Start", action: "Go", to: "Home", kind: "main", guard: "g".repeat(501) }] }, "too-long", "transitions"],
    ["anchor of 61 characters", { transitions: [{ from: "Start", action: "Go", to: "Home", kind: "main", anchor: "x".repeat(61) }] }, "too-long", "transitions"],
    ["unknown kind", { transitions: [{ from: "Start", action: "Go", to: "Home", kind: "side" }] }, "invalid", "transitions"],
  ];
  for (const [name, extra, code, field] of expectations) {
    const reply = await hosted.send("POST", flowsUrl(pid), "alice", flowBody(extra));
    assert.deepEqual([reply.status, reply.json], [400, { error: code, field }], name);
  }
  const noBody = await hosted.send("POST", flowsUrl(pid), "alice", {});
  assert.deepEqual([noBody.status, noBody.json.error, noBody.json.field], [400, "required", "name"], "an empty object names the first missing field");
  assert.equal(rows(hosted, "flows", "project_id = ?", pid), 0);
});

test("AC30: the 101st flow of a project is 400 too-many on flows; another project still accepts one", async () => {
  const pid = project(hosted);
  for (let index = 0; index < 100; index++) createFlow(hosted.db, pid, { name: "Bulk " + index, states: [{ name: "Start", initial: true }] });
  const reply = await hosted.send("POST", flowsUrl(pid), "alice", flowBody());
  assert.deepEqual([reply.status, reply.json], [400, { error: "too-many", field: "flows" }]);
  assert.equal(rows(hosted, "flows", "project_id = ?", pid), 100);
  assert.equal((await hosted.send("POST", flowsUrl(project(hosted)), "alice", flowBody())).status, 201);
});

test("AC30: a flow at its caps (50 states, 200 transitions with the longest texts) fits the request body limit and reads back whole", async () => {
  const pid = project(hosted);
  const states = Array.from({ length: 50 }, (_, index) => ({ name: "State " + "s".repeat(100) + index, initial: index === 0 }));
  const transitions = Array.from({ length: 200 }, (_, index) => ({ from: states[index % 50]!.name, action: "a".repeat(300), to: states[(index + 1) % 50]!.name, kind: "main", guard: "g".repeat(500), anchor: "x".repeat(60) }));
  assert.ok(JSON.stringify({ states, transitions }).length > 128 * 1024, "the fixture is over the default body limit");
  const reply = await hosted.send("POST", flowsUrl(pid), "alice", flowBody({ states, transitions }));
  assert.equal(reply.status, 201, JSON.stringify(reply.json).slice(0, 200));
  const read = await hosted.send("GET", `/flows/${reply.json.id}`, "alice");
  assert.deepEqual([read.json.states.length, read.json.transitions.length], [50, 200]);
});

test("AC30: a flow body over 1 MiB is refused 413 body-too-large and nothing is written", async () => {
  const pid = project(hosted);
  const reply = await hosted.sendAnnounced(flowsUrl(pid), "alice", flowBody({ name: "Huge", transitions: [{ from: "Start", action: "a".repeat(1024 * 1024 + 10), to: "Home", kind: "main" }] }));
  assert.deepEqual([reply.status, reply.json?.error], [413, "body-too-large"]);
  assert.equal(rows(hosted, "flows", "project_id = ?", pid), 0);
});

// ---------------------------------------------------------------- criterion 32

test("AC32: two PUTs from revision 1: the first answers 200 revision 2, the second 409 flow-changed, and GET shows the first's content only", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const first = await hosted.send("PUT", `/flows/${flow.id}`, "alice", flowBody({ name: "First", revision: 1 }));
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.revision, 2);
  const second = await hosted.send("PUT", `/flows/${flow.id}`, "lead", flowBody({ name: "Second", revision: 1, states: [{ name: "Only", initial: true }], transitions: [] }));
  assert.deepEqual([second.status, second.json.error], [409, "flow-changed"]);
  const read = await hosted.send("GET", `/flows/${flow.id}`, "alice");
  assert.deepEqual([read.json.name, read.json.revision, read.json.states.length, read.json.transitions.length], ["First", 2, 4, 4]);
  // A save with the new revision goes through; validation errors answer 400 and use no revision.
  assert.equal((await hosted.send("PUT", `/flows/${flow.id}`, "lead", flowBody({ name: "Second", revision: 2 }))).json.revision, 3);
  const bad = await hosted.send("PUT", `/flows/${flow.id}`, "lead", flowBody({ name: "", revision: 3 }));
  assert.deepEqual([bad.status, bad.json], [400, { error: "required", field: "name" }]);
  for (const revision of [undefined, 0, "3", 1.5]) {
    const reply = await hosted.send("PUT", `/flows/${flow.id}`, "lead", flowBody({ revision, name: "" }));
    assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "revision" }], "revision " + String(revision));
  }
  assert.equal((await hosted.send("GET", `/flows/${flow.id}`, "alice")).json.revision, 3);
  assert.deepEqual([(await hosted.send("PUT", `/flows/${UNKNOWN}`, "alice", flowBody({ revision: 1 }))).status, (await hosted.send("GET", `/flows/${UNKNOWN}`, "alice")).status], [404, 404]);
});

test("AC32: a transition id of another flow in a PUT body is 400 invalid on transitions; an own id keeps its transition", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const other = await post(hosted, pid, { name: "Other" });
  const own = flow.transitions[0];
  const kept = await hosted.send("PUT", `/flows/${flow.id}`, "alice", flowBody({ revision: 1, transitions: [{ ...own, guard: "changed" }] }));
  assert.equal(kept.status, 200, JSON.stringify(kept.json));
  assert.deepEqual([kept.json.transitions[0].id, kept.json.transitions[0].guard], [own.id, "changed"]);
  const stolen = await hosted.send("PUT", `/flows/${flow.id}`, "alice", flowBody({ revision: 2, transitions: [{ ...other.transitions[0] }] }));
  assert.deepEqual([stolen.status, stolen.json], [400, { error: "invalid", field: "transitions" }]);
});

// ---------------------------------------------------------------- criteria 33-35

test("AC33: DELETE answers 204; both mappings go; no case version, updatedAt or version row changes; one flow.delete audit row counts 2 mappings; a second DELETE is 404", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const one = seedCase(hosted, pid);
  const two = seedCase(hosted, pid);
  for (const item of [one, two]) assert.equal((await hosted.send("PUT", `/cases/${item.id}/flow-link`, "alice", { flowId: flow.id, steps: steps([1, tid(flow, "Open sign-in")]) })).status, 200);
  const before = [one, two].map((item) => ({ ...getCase(hosted.db, item.id) }));
  const versions = rows(hosted, "case_versions");
  const gone = await hosted.send("DELETE", `/flows/${flow.id}`, "alice");
  assert.deepEqual([gone.status, gone.json], [204, null]);
  assert.equal(rows(hosted, "case_flow_links", "flow_id = ?", flow.id), 0);
  for (const item of [one, two]) assert.deepEqual((await hosted.send("GET", `/cases/${item.id}/flow-link`, "alice")).json, { link: null });
  assert.deepEqual([one, two].map((item) => ({ ...getCase(hosted.db, item.id) })), before);
  assert.equal(rows(hosted, "case_versions"), versions);
  const entry = listAudit(hosted.db, 500).filter((row) => row.action === "flow.delete" && row.target === flow.id);
  assert.equal(entry.length, 1);
  assert.deepEqual(entry[0]!.detail, { projectId: pid, name: "Sign-in", mappings: 2 });
  assert.deepEqual([entry[0]!.actor?.kind, entry[0]!.actor?.name], ["account", "alice"], "hosted: the actor is the account");
  assert.equal((await hosted.send("GET", `/flows/${flow.id}`, "alice")).status, 404);
  assert.equal((await hosted.send("DELETE", `/flows/${flow.id}`, "alice")).status, 404);
});

test("AC34: PUT a link answers 200 and GET reads it back; the case version, updatedAt and versions do not change; the audit row names the case, flow and step count; DELETE answers 204 and audits once", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const item = seedCase(hosted, pid, 3);
  assert.deepEqual((await hosted.send("GET", `/cases/${item.id}/flow-link`, "viewer")).json, { link: null });
  const before = { kase: { ...getCase(hosted.db, item.id) }, versions: rows(hosted, "case_versions") };
  const put = await hosted.send("PUT", `/cases/${item.id}/flow-link`, "alice", { flowId: flow.id, steps: steps([1, tid(flow, "Open sign-in")], [3, tid(flow, "Fail three times")]) });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.deepEqual([put.json.link.flowId, put.json.link.flowName, put.json.link.forVersion], [flow.id, "Sign-in", 1]);
  assert.deepEqual(put.json.link.steps, steps([1, tid(flow, "Open sign-in")], [3, tid(flow, "Fail three times")]));
  assert.deepEqual((await hosted.send("GET", `/cases/${item.id}/flow-link`, "viewer")).json, put.json);
  assert.deepEqual({ ...getCase(hosted.db, item.id) }, before.kase);
  assert.equal(rows(hosted, "case_versions"), before.versions);
  const entry = listAudit(hosted.db, 500).find((row) => row.action === "case.flow-link" && row.target === item.id)!;
  assert.deepEqual(entry.detail, { projectId: pid, key: item.key, version: 1, flowId: flow.id, linked: true, steps: 2 });
  assert.equal(entry.actor?.name, "alice");
  const gone = await hosted.send("DELETE", `/cases/${item.id}/flow-link`, "alice");
  assert.deepEqual([gone.status, gone.json], [204, null]);
  assert.deepEqual((await hosted.send("GET", `/cases/${item.id}/flow-link`, "alice")).json, { link: null });
  assert.equal((await hosted.send("DELETE", `/cases/${item.id}/flow-link`, "alice")).status, 204, "also when there was no link");
  assert.equal(listAudit(hosted.db, 500).filter((row) => row.action === "case.flow-link" && row.target === item.id && row.detail.linked === false).length, 1);
  assert.equal((await hosted.send("GET", `/cases/${UNKNOWN}/flow-link`, "alice")).status, 404);
  assert.equal((await hosted.send("PUT", `/cases/${UNKNOWN}/flow-link`, "alice", { flowId: flow.id, steps: [] })).status, 404);
});

test("AC35: a step above the step count and a foreign transition are 400 on steps; a flow of another project (or an unknown one) is 400 on flowId and names nothing of it; nothing is written", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const sibling = await post(hosted, pid, { name: "Sibling" });
  // Another project the caller is not a member of: the foreign flow must not be reachable through the link body either.
  const otherPid = project(hosted, false);
  setMember(hosted.db, otherPid, { username: "lead", roleId: "lead" });
  const foreign = createFlow(hosted.db, otherPid, { name: "Secret flow name", states: [{ name: "Start", initial: true }, { name: "End" }], transitions: [{ from: "Start", action: "Hidden action", to: "End", kind: "main" }] }) as Json;
  const item = seedCase(hosted, pid, 3);
  const put = (body: unknown) => hosted.send("PUT", `/cases/${item.id}/flow-link`, "alice", body);
  const t1 = tid(flow, "Open sign-in");
  const cases: Array<[string, unknown, string]> = [
    ["step 9 of 3", { flowId: flow.id, steps: steps([9, t1]) }, "steps"],
    ["step 4 of 3", { flowId: flow.id, steps: steps([4, t1]) }, "steps"],
    ["a transition of another flow", { flowId: flow.id, steps: steps([1, tid(sibling, "Open sign-in")]) }, "steps"],
    ["a repeated step", { flowId: flow.id, steps: steps([1, t1], [1, t1]) }, "steps"],
    ["step zero", { flowId: flow.id, steps: steps([0, t1]) }, "steps"],
    ["steps not a list", { flowId: flow.id, steps: "all" }, "steps"],
    ["a flow of another project", { flowId: foreign.id, steps: [] }, "flowId"],
    ["a flow of another project with its transition", { flowId: foreign.id, steps: steps([1, foreign.transitions[0].id]) }, "flowId"],
    ["an unknown flow", { flowId: UNKNOWN, steps: [] }, "flowId"],
    ["no flow id", { steps: [] }, "flowId"],
  ];
  for (const [name, body, field] of cases) {
    const reply = await put(body);
    assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field }], name);
    assert.ok(!JSON.stringify(reply.json).includes("Secret flow name") && !JSON.stringify(reply.json).includes("Hidden action"), "nothing of the other flow is named: " + name);
  }
  assert.equal(rows(hosted, "case_flow_links", "case_id = ?", item.id), 0);
  assert.equal(listAudit(hosted.db, 500).filter((row) => row.action === "case.flow-link" && row.target === item.id).length, 0, "a refusal writes no audit row");
  // The caller who is no member of the other project cannot read the flow either.
  assert.equal((await hosted.send("GET", `/flows/${foreign.id}`, "alice")).status, 404);
  assert.equal((await hosted.send("PUT", `/flows/${foreign.id}`, "alice", flowBody({ revision: 1 }))).status, 404);
  assert.equal((await hosted.send("DELETE", `/flows/${foreign.id}`, "alice")).status, 404);
  assert.equal(rows(hosted, "flows", "id = ?", foreign.id), 1);
});

test("AC34: PUT a link needs the case version the dialog loaded: missing or not an integer is 400 invalid on version; a case changed since is 409 case-changed and nothing is written; the current version saves", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const item = seedCase(hosted, pid, 2);
  const body = (extra: Record<string, unknown>) => ({ flowId: flow.id, steps: steps([1, tid(flow, "Open sign-in")]), ...extra });
  const put = (extra: Record<string, unknown>) => hosted.send("PUT", `/cases/${item.id}/flow-link`, "alice", body(extra));
  for (const version of [undefined, null, "1", 1.5]) {
    const reply = await put({ version });
    assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "version" }], "version " + String(version));
  }
  assert.deepEqual((await hosted.send("GET", `/cases/${item.id}/flow-link`, "alice")).json, { link: null });
  const first = await put({ version: 1 });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.link.forVersion, 1);
  // Someone edits the case while the dialog is open.
  updateCase(hosted.db, item.id, { title: "A second version of the title" });
  const audits = listAudit(hosted.db, 500).filter((row) => row.action === "case.flow-link").length;
  const stale = await put({ version: 1, steps: steps([2, tid(flow, "Sign in")]) });
  assert.deepEqual([stale.status, stale.json.error], [409, "case-changed"]);
  assert.deepEqual((await hosted.send("GET", `/cases/${item.id}/flow-link`, "alice")).json, first.json, "the stored link is the earlier one");
  assert.equal(listAudit(hosted.db, 500).filter((row) => row.action === "case.flow-link").length, audits);
  const fresh = await put({ version: 2 });
  assert.deepEqual([fresh.status, fresh.json.link.forVersion], [200, 2]);
  // The conflict is also what a Viewer would not reach: the permission is checked before the version.
  assert.equal((await hosted.send("PUT", `/cases/${item.id}/flow-link`, "viewer", body({ version: 1 }))).status, 403);
});

test("AC44: a requirement whose only flow has no transition is C2 not applicable 'flow has no transitions' on the checks route", async () => {
  const pid = project(hosted);
  createRequirement(hosted.db, pid, { key: "FR-1", title: "One" });
  await post(hosted, pid, { requirementKeys: ["FR-1"], states: [{ name: "Start", initial: true }], transitions: [] });
  const block = (await hosted.send("GET", `/projects/${pid}/checks?requirement=FR-1`, "viewer")).json.requirement;
  assert.deepEqual([block.c2.outcome, block.c2.hint, block.flows.length], ["not-applicable", "flow has no transitions", 1]);
});

// ---------------------------------------------------------------- criteria 36-44: the checks routes

test("AC36, AC37: a link for an older version is F1 not met 'mapping written for v3, case is v5'; without a link F1-F4 are 'no flow linked' and flow is null; the project route carries the same", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const item = seedCase(hosted, pid);
  const lonely = seedCase(hosted, pid);
  const none = (await hosted.send("GET", `/cases/${item.id}/checks`, "viewer")).json;
  assert.equal(none.flow, null);
  for (const id of ["F1", "F2", "F3", "F4"]) assert.deepEqual([check(none, id).outcome, check(none, id).hint], ["not-applicable", "no flow linked"], id);
  updateCase(hosted.db, item.id, { title: "Version two of the title" });
  updateCase(hosted.db, item.id, { title: "Version three of the title" });
  await hosted.send("PUT", `/cases/${item.id}/flow-link`, "alice", { flowId: flow.id, steps: steps([1, tid(flow, "Open sign-in")]) });
  updateCase(hosted.db, item.id, { title: "Version four of the title" });
  updateCase(hosted.db, item.id, { title: "Version five of the title" });
  const stale = (await hosted.send("GET", `/cases/${item.id}/checks`, "viewer")).json;
  assert.deepEqual(stale.flow, { flowId: flow.id, name: "Sign-in", forVersion: 3 });
  assert.deepEqual([check(stale, "F1").outcome, check(stale, "F1").hint], ["not-met", "mapping written for v3, case is v5"]);
  const all = (await hosted.send("GET", `/projects/${pid}/checks`, "viewer")).json;
  assert.deepEqual(all.cases.map((row: Json) => [row.key, row.flow?.forVersion ?? null]).sort(), [[item.key, 3], [lonely.key, null]].sort());
  assert.equal(all.requirement ?? null, null, "no requirement block unless asked");
  assert.equal(check(all.cases.find((row: Json) => row.key === lonely.key), "F2").hint, "no flow linked");
});

test("AC38-AC42: a chained mapping is F2/F3/F4 met with the unmapped-step suffix; a broken pair names steps 1 and 2; an end state missing from the postconditions is F4 not met", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const item = seedCase(hosted, pid, 4, { postconditions: ["The Login form is shown again"] });
  const set = (...pairs: Array<[number, string]>) => hosted.send("PUT", `/cases/${item.id}/flow-link`, "alice", { flowId: flow.id, steps: steps(...pairs) });
  const review = async () => (await hosted.send("GET", `/cases/${item.id}/checks?group=flow`, "viewer")).json;
  await set([1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")], [3, tid(flow, "Admin unlocks")]);
  let result = await review();
  assert.deepEqual(result.checks.map((row: Json) => row.id), ["F1", "F2", "F3", "F4"]);
  for (const id of ["F2", "F3", "F4"]) {
    assert.equal(check(result, id).outcome, "met", id);
    assert.match(check(result, id).hint, /; 1 step not mapped$/, id);
  }
  await set([1, tid(flow, "Open sign-in")], [2, tid(flow, "Admin unlocks")]);
  result = await review();
  assert.deepEqual([check(result, "F2").outcome, check(result, "F2").steps], ["not-met", [1, 2]]);
  await set([1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")]);
  result = await review();
  assert.deepEqual([check(result, "F4").outcome, check(result, "F4").steps], ["not-met", [2]]);
  assert.ok(check(result, "F4").hint.includes('"Locked"'));
  assert.equal(check(result, "F3").outcome, "met");
});

test("AC43: GET flows/:id marks a negative transition mapped only by a deprecated case as not covered and gives covered/total by kind", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const live = seedCase(hosted, pid);
  const retired = seedCase(hosted, pid, 2, { status: "deprecated" });
  await hosted.send("PUT", `/cases/${live.id}/flow-link`, "alice", { flowId: flow.id, steps: steps([1, tid(flow, "Open sign-in")], [2, tid(flow, "Admin unlocks")]) });
  await hosted.send("PUT", `/cases/${retired.id}/flow-link`, "alice", { flowId: flow.id, steps: steps([1, tid(flow, "Fail three times")]) });
  const { coverage } = (await hosted.send("GET", `/flows/${flow.id}`, "viewer")).json;
  const casesOf = (action: string) => coverage.transitions.find((row: Json) => row.id === tid(flow, action)).cases;
  assert.deepEqual(casesOf("Open sign-in"), [live.key]);
  assert.deepEqual(casesOf("Admin unlocks"), [live.key]);
  assert.deepEqual(casesOf("Fail three times"), [], "only a deprecated case maps the negative transition");
  assert.deepEqual(casesOf("Sign in"), []);
  assert.deepEqual(coverage.summary, { main: { covered: 1, total: 2 }, alternative: { covered: 1, total: 1 }, negative: { covered: 0, total: 1 }, all: { covered: 2, total: 4 } });
});

test("AC44: GET projects/:id/checks?requirement=KEY carries the C2 block: met when every transition is mapped, not met with the count, n/a without a flow or for an unknown key", async () => {
  const pid = project(hosted);
  createRequirement(hosted.db, pid, { key: "FR-1", title: "One" });
  createRequirement(hosted.db, pid, { key: "FR-2", title: "Two" });
  const flow = await post(hosted, pid, { requirementKeys: ["FR-1"] });
  const item = seedCase(hosted, pid, 4, { requirementKeys: ["FR-1"] });
  const all = ["Open sign-in", "Fail three times", "Admin unlocks", "Sign in"].map((action, index) => [index + 1, tid(flow, action)] as [number, string]);
  const block = async (key: string) => (await hosted.send("GET", `/projects/${pid}/checks?requirement=${key}`, "viewer")).json.requirement;
  await hosted.send("PUT", `/cases/${item.id}/flow-link`, "alice", { flowId: flow.id, steps: steps(...all) });
  assert.deepEqual(await block("FR-1"), { key: "FR-1", c2: { outcome: "met", hint: "Every flow transition is walked by a case" }, flows: [{ flowId: flow.id, name: "Sign-in", covered: 4, total: 4 }] });
  await hosted.send("PUT", `/cases/${item.id}/flow-link`, "alice", { flowId: flow.id, steps: steps(...all.slice(0, 3)) });
  const notMet = await block("FR-1");
  assert.deepEqual([notMet.c2.outcome, notMet.c2.hint, notMet.flows[0].covered], ["not-met", "1 of 4 transitions not covered", 3]);
  assert.equal((await block("FR-2")).c2.outcome, "not-applicable");
  assert.equal((await block("FR-404")).c2.outcome, "not-applicable");
});

// ---------------------------------------------------------------- criterion 47: who may call what

test("AC47: Viewer and a custom role without cases.write read (200) but cannot create, edit, delete or map (403); a Member with cases.write can; nothing is written by a refused call", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid);
  const item = seedCase(hosted, pid);
  const link = { flowId: flow.id, steps: steps([1, tid(flow, "Open sign-in")]) };
  const written = () => [rows(hosted, "flows"), rows(hosted, "case_flow_links"), rows(hosted, "audit_log")];
  const before = written();
  for (const account of ["viewer", "custom"]) {
    for (const path of [flowsUrl(pid), `/flows/${flow.id}`, `/cases/${item.id}/flow-link`]) assert.equal((await hosted.send("GET", path, account)).status, 200, `${account} GET ${path}`);
    const refused: Array<[string, string, unknown?]> = [
      ["POST", flowsUrl(pid), flowBody()],
      ["PUT", `/flows/${flow.id}`, flowBody({ revision: 1 })],
      ["DELETE", `/flows/${flow.id}`],
      ["PUT", `/cases/${item.id}/flow-link`, link],
      ["DELETE", `/cases/${item.id}/flow-link`],
    ];
    for (const [method, path, body] of refused) {
      const reply = await hosted.send(method, path, account, body);
      assert.deepEqual([reply.status, reply.json?.error], [403, "forbidden"], `${account} ${method} ${path}`);
    }
  }
  assert.deepEqual(written(), before, "refused calls write nothing, not even an audit row");
  for (const account of ["admin", "alice", "lead"]) {
    assert.equal((await hosted.send("GET", flowsUrl(pid), account)).status, 200, account);
    assert.equal((await hosted.send("PUT", `/cases/${item.id}/flow-link`, account, link)).status, 200, account + " maps");
  }
  assert.equal((await hosted.send("DELETE", `/cases/${item.id}/flow-link`, "alice")).status, 204);
});

test("AC47: an external account gets 403 forbidden on every flow route including the reads, and no flow data in the refusal; a non-member gets 404; no session is 401 login-required", async () => {
  const pid = project(hosted);
  const flow = await post(hosted, pid, { name: "Secret sign-in flow" });
  const item = seedCase(hosted, pid);
  const link = { flowId: flow.id, steps: steps([1, tid(flow, "Open sign-in")]) };
  const calls: Array<[string, string, unknown?]> = [
    ["GET", flowsUrl(pid)],
    ["POST", flowsUrl(pid), flowBody()],
    ["GET", `/flows/${flow.id}`],
    ["PUT", `/flows/${flow.id}`, flowBody({ revision: 1 })],
    ["DELETE", `/flows/${flow.id}`],
    ["GET", `/cases/${item.id}/flow-link`],
    ["PUT", `/cases/${item.id}/flow-link`, link],
    ["DELETE", `/cases/${item.id}/flow-link`],
  ];
  const flows = rows(hosted, "flows");
  for (const [method, path, body] of calls) {
    const external = await hosted.send(method, path, "client", body);
    assert.deepEqual([external.status, external.json?.error], [403, "forbidden"], `external ${method} ${path}`);
    assert.ok(!JSON.stringify(external.json).includes("Secret sign-in flow") && !JSON.stringify(external.json).includes(item.key), "no data in the refusal");
    const outsider = await hosted.send(method, path, "outsider", body);
    assert.equal(outsider.status, 404, `non-member ${method} ${path}`);
    const anonymous = await hosted.send(method, path, null, body);
    assert.deepEqual([anonymous.status, anonymous.json?.error], [401, "login-required"], `anonymous ${method} ${path}`);
  }
  assert.equal(rows(hosted, "flows"), flows, "no refused call deleted or created a flow");
  assert.equal(rows(hosted, "case_flow_links", "case_id = ?", item.id), 0);
});

test("AC47: local mode needs no account: every flow route works, the same shapes and refusals, and the audit actor is the local tester", async () => {
  const pid = project(local);
  const created = await local.send("POST", flowsUrl(pid), null, flowBody());
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const flow = created.json;
  assert.equal((await local.send("GET", flowsUrl(pid), null)).json.length, 1);
  assert.equal((await local.send("GET", `/flows/${flow.id}`, null)).status, 200);
  const item = seedCase(local, pid);
  const put = await local.send("PUT", `/cases/${item.id}/flow-link`, null, { flowId: flow.id, steps: steps([1, tid(flow, "Open sign-in")]) });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal((await local.send("GET", `/cases/${item.id}/flow-link`, null)).json.link.flowId, flow.id);
  assert.equal(check((await local.send("GET", `/cases/${item.id}/checks`, null)).json, "F1").outcome, "met");
  assert.deepEqual((await local.send("PUT", `/flows/${flow.id}`, null, flowBody({ revision: 9 }))).json, { error: "flow-changed" });
  assert.deepEqual((await local.send("POST", flowsUrl(pid), null, flowBody({ name: "" }))).json, { error: "required", field: "name" });
  assert.equal((await local.send("PUT", `/flows/${flow.id}`, null, flowBody({ revision: 1, name: "Renamed" }))).json.revision, 2);
  const actors = listAudit(local.db, 500).filter((row) => ["flow.create", "flow.update", "case.flow-link"].includes(row.action)).map((row) => row.actor?.kind);
  assert.deepEqual(new Set(actors), new Set(["local"]));
  assert.equal((await local.send("DELETE", `/flows/${flow.id}`, null)).status, 204);
  assert.deepEqual((await local.send("GET", `/cases/${item.id}/flow-link`, null)).json, { link: null });
  assert.equal((await local.send("GET", `/flows/${flow.id}`, null)).status, 404);
  assert.equal((await local.send("GET", `/cases/${UNKNOWN}/flow-link`, null)).status, 404);
});

test("AC25: flow text is returned as data: markup in a name, state, action, guard and anchor comes back unchanged inside JSON", async () => {
  const pid = project(hosted);
  const markup = "<script>alert(1)</script>";
  const reply = await hosted.send("POST", flowsUrl(pid), "alice", { name: markup, states: [{ name: markup, initial: true }, { name: "End" }], transitions: [{ from: markup, action: markup, to: "End", kind: "main", guard: markup, anchor: "<b>x</b>" }] });
  assert.equal(reply.status, 201);
  const read = (await hosted.send("GET", `/flows/${reply.json.id}`, "viewer")).json;
  assert.deepEqual([read.name, read.states[0].name, read.transitions[0].action, read.transitions[0].guard, read.transitions[0].anchor], [markup, markup, markup, markup, "<b>x</b>"]);
  assert.equal((await hosted.send("GET", flowsUrl(pid), "viewer")).json[0].name, markup);
});
