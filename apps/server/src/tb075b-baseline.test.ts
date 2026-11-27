// TB-075b (ADR 0060): freeze a plan's baseline, revise it, pin the plan's cycles to it, and keep its cases from deletion.
// One local and one hosted server in this process; every freeze, revision and cycle goes through HTTP, projects, cases,
// environments and gate rule versions are seeded with the core functions on the server's own database. No sleeps.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createCase, createCycle, createEnvironment, deleteCase, deleteEnvironment, type Db, openDb, prepareDataDir, saveGateRules, setMember, setTesterName, transaction, updateCase } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  json: Json;
  cookie: string;
}
interface Instance {
  db: Db;
  call(method: string, path: string, options?: { cookie?: string; json?: unknown }): Promise<Reply>;
  close(): Promise<void>;
}
/** One way to run: the instance, the cookie of a user who may do everything in the project, and the project. */
interface Mode {
  name: string;
  inst: Instance;
  cookie: string | undefined;
  project: string;
  /** The person a freeze names: the tester name locally, the account's username (not its display name) when hosted. */
  person: string;
}

const freePort = () => {
  const probe = createServer();
  return new Promise<number>((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
};

async function start(base: string, name: string, hosted: boolean): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const call: Instance["call"] = (method, path, options = {}) => {
    const body = options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json));
    const cookie = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    };
    return new Promise((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          done({ status: res.statusCode ?? 0, json: text && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : null, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! });
        });
      });
      req.on("error", fail);
      req.end(body);
    });
  };
  return {
    db,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

const RULES = (maxFailed: number) => ({ maxFailed, minPassRate: null, maxFlaky: null, requireEnvironment: false });
const STEPS = [{ action: "a", expected: "b" }];
const GONE = "00000000-0000-4000-8000-000000000000";
const TESTER = "Tess Tester";

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};
let permProject = "";
let otherProject = "";

const unique = (label: string) => `${label} ${++counter}`;
const newProject = async (inst: Instance, cookie?: string) => (await inst.call("POST", "/projects", { ...(cookie ? { cookie } : {}), json: { name: unique("Baseline"), ...(cookie ? { lead: "admin" } : {}) } })).json.id as string;
const mkCase = (inst: Instance, project: string, key: string, over: Record<string, unknown> = {}) => createCase(inst.db, project, { key, title: "Title " + key, steps: STEPS, ...over });
const mkEnv = (inst: Instance, project: string, name = unique("Env")) => createEnvironment(inst.db, project, { name, baseUrl: "http://localhost:3000" });
const rawPlan = (db: Db, project: string, name: string) => {
  const id = randomUUID();
  db.prepare("INSERT INTO plans (id, project_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)").run(id, project, name, "", new Date().toISOString());
  return id;
};
const auditRows = (db: Db, action: string) =>
  (db.prepare("SELECT target, detail, actor_kind, actor_name, project_id FROM audit_log WHERE action = ? ORDER BY id").all(action) as Array<Record<string, string | null>>).map((row) => ({
    target: row.target,
    actor_kind: row.actor_kind,
    actor_name: row.actor_name,
    project_id: row.project_id,
    detail: JSON.parse(row.detail!) as Record<string, unknown>,
  }));
const count = (db: Db, sql: string, ...values: string[]) => (db.prepare(sql).get(...values) as { n: number }).n;
const storedItems = (db: Db, plan: string) => count(db, "SELECT COUNT(*) AS n FROM plan_baseline_items WHERE plan_id = ?", plan);
const storedHeaders = (db: Db, plan: string) => count(db, "SELECT COUNT(*) AS n FROM plan_baselines WHERE plan_id = ?", plan);

const PLAN_KEYS = [
  "baseline", "createdAt", "currentRuleVersion", "decision", "description", "editCount", "endDate", "environmentDeleted", "environmentId", "environmentName",
  "exitCriteria", "exitRuleVersion", "id", "name", "projectId", "revisionOf", "scope", "startDate",
];
const BASELINE_KEYS = ["count", "frozen", "frozenAt", "frozenByName", "items", "skipped"];
const ITEM_KEYS = ["caseId", "currentVersion", "frozenVersion", "key", "state", "title"];

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-075b-baseline-"));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  setTesterName(local.db, TESTER);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + JSON.stringify(reply.json));
    return reply.cookie;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  // Display names differ from the usernames: a freeze must name the username (as a gate override does).
  for (const body of [
    { username: "lena", name: "Lena Display", password: PASSWORD },
    { username: "mia", name: "Mia Display", password: PASSWORD },
    { username: "wanda", name: "Wanda Display", password: PASSWORD },
    { username: "nora", name: "Nora Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ]) {
    const made = await hosted.call("POST", "/users", { cookie: cookies.admin, json: body });
    assert.equal(made.status, 201, body.username);
  }
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  // A custom role that holds no manual.execute: a Member without it.
  const writers = await hosted.call("POST", "/roles", { cookie: cookies.admin, json: { name: "Writers", permissions: ["cases.write"] } });
  assert.equal(writers.status, 201, JSON.stringify(writers.json));
  permProject = await newProject(hosted, cookies.admin);
  otherProject = await newProject(hosted, cookies.admin);
  for (const [username, roleId] of [["lena", "lead"], ["mia", "member"], ["wanda", writers.json.id], ["client", "viewer"]] as const) setMember(hosted.db, permProject, { username, roleId });
  setMember(hosted.db, otherProject, { username: "nora", roleId: "lead" });
  for (const username of ["lena", "mia", "wanda", "nora", "client"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

/** A fresh project in each mode; hosted acts as the project's Lead. */
const modes = async (): Promise<Mode[]> => {
  const fresh = await newProject(hosted, cookies.admin);
  setMember(hosted.db, fresh, { username: "lena", roleId: "lead" });
  return [
    { name: "local", inst: local, cookie: undefined, project: await newProject(local), person: TESTER },
    { name: "hosted lead", inst: hosted, cookie: cookies.lena, project: fresh, person: "lena" },
  ];
};
const withCookie = (mode: { cookie: string | undefined }, json?: unknown) => ({ ...(mode.cookie ? { cookie: mode.cookie } : {}), ...(json !== undefined ? { json } : {}) });
const create = (mode: Mode, body: Record<string, unknown> = {}) => mode.inst.call("POST", `/projects/${mode.project}/plans`, withCookie(mode, { name: unique("Release"), ...body }));
const made = async (mode: Mode, body: Record<string, unknown> = {}) => {
  const reply = await create(mode, body);
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  return reply.json as Json;
};
const read = (mode: Mode, id: string) => mode.inst.call("GET", `/plans/${id}`, withCookie(mode));
const patch = (mode: Mode, id: string, body: Record<string, unknown>) => mode.inst.call("PATCH", `/plans/${id}`, withCookie(mode, body));
const baseline = (mode: Mode, id: string) => mode.inst.call("GET", `/plans/${id}/baseline`, withCookie(mode));
const freeze = (mode: Mode, id: string, body: unknown = {}) => mode.inst.call("POST", `/plans/${id}/baseline`, withCookie(mode, body));
const revise = (mode: Mode, id: string) => mode.inst.call("POST", `/plans/${id}/revisions`, withCookie(mode, {}));
const cycles = (mode: Mode) => mode.inst.call("GET", `/projects/${mode.project}/cycles`, withCookie(mode));
const newCycle = (mode: Mode, body: Record<string, unknown>) => mode.inst.call("POST", `/projects/${mode.project}/cycles`, withCookie(mode, { name: unique("Cycle"), ...body }));
const addItems = (mode: Mode, cycle: string, caseIds: string[]) => mode.inst.call("POST", `/cycles/${cycle}/items`, withCookie(mode, { caseIds }));
const readCycle = (mode: Mode, id: string) => mode.inst.call("GET", `/cycles/${id}`, withCookie(mode));
const refused = (reply: Reply, status: number, error: string, field?: string, label = "") =>
  assert.deepEqual([reply.status, reply.json?.error, reply.json?.field], [status, error, field], label + " " + JSON.stringify(reply.json));
const frozen = async (mode: Mode, keys: string[], body: Record<string, unknown> = {}) => {
  const plan = await made(mode, { scope: { caseKeys: keys, folders: [] }, ...body });
  const reply = await freeze(mode, plan.id);
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  return { plan, baseline: reply.json as Json };
};
const idsOf = (reply: Json) => (reply.items as Json[]).map((item) => item.caseId).sort();

// ---------- AC14, AC15, AC16, AC17: what a freeze stores ----------

test("AC14: a scope of 2 keys and a folder of 3 ready cases (one also named by key) freezes 4 distinct cases, each with its key and its version then", async () => {
  for (const mode of await modes()) {
    const label = mode.name;
    const picked = mkCase(mode.inst, mode.project, "K-1");
    const second = mkCase(mode.inst, mode.project, "K-2");
    updateCase(mode.inst.db, second.id, { title: "K-2 second edit" }); // version 2 at the freeze
    const inFolder = ["F-1", "F-2"].map((key) => mkCase(mode.inst, mode.project, key, { folder: "Checkout" }));
    updateCase(mode.inst.db, inFolder[0]!.id, { title: "F-1 edited" });
    updateCase(mode.inst.db, inFolder[0]!.id, { title: "F-1 edited again" }); // version 3
    mkCase(mode.inst, mode.project, "OUT-1", { folder: "Elsewhere" });
    mkCase(mode.inst, mode.project, "OUT-2");
    // The folder holds three ready cases; K-1 is one of them and is also named by key: counted once.
    updateCase(mode.inst.db, picked.id, { folder: "Checkout" }); // version 2
    const plan = await made(mode, { scope: { caseKeys: ["K-1", "K-2"], folders: ["Checkout"] } });

    // Before the freeze the baseline reads as a preview of what a freeze would store.
    const preview = await baseline(mode, plan.id);
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    assert.deepEqual(Object.keys(preview.json).sort(), BASELINE_KEYS, label);
    assert.deepEqual([preview.json.frozen, preview.json.frozenAt, preview.json.frozenByName, preview.json.count], [false, null, null, 4], label + " preview");
    assert.equal(storedHeaders(mode.inst.db, plan.id), 0, "a preview stores nothing");

    const before = Date.now();
    const reply = await freeze(mode, plan.id);
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    assert.deepEqual(Object.keys(reply.json).sort(), BASELINE_KEYS, label);
    assert.deepEqual([reply.json.frozen, reply.json.count, reply.json.skipped, reply.json.frozenByName], [true, 4, 0, mode.person], label);
    assert.ok(Date.parse(reply.json.frozenAt) >= before - 5_000 && Date.parse(reply.json.frozenAt) <= Date.now() + 5_000, "frozenAt is now");
    const items = (reply.json.items as Json[]).sort((a, b) => a.key.localeCompare(b.key));
    for (const item of items) assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS, label);
    assert.deepEqual(items.map((item) => [item.key, item.frozenVersion, item.currentVersion, item.state]), [["F-1", 3, 3, "unchanged"], ["F-2", 1, 1, "unchanged"], ["K-1", 2, 2, "unchanged"], ["K-2", 2, 2, "unchanged"]], label);
    assert.deepEqual(items.map((item) => item.title), ["F-1 edited again", "Title F-2", "Title K-1", "K-2 second edit"], label + ": the frozen version's title");
    assert.equal(new Set(items.map((item) => item.caseId)).size, 4);
    // The rows are stored once each, and the same answer reads back.
    assert.equal(storedItems(mode.inst.db, plan.id), 4, label);
    assert.equal(storedHeaders(mode.inst.db, plan.id), 1, label);
    const again = await baseline(mode, plan.id);
    assert.deepEqual({ ...again.json, items: idsOf(again.json) }, { ...reply.json, items: idsOf(reply.json) }, label + " (get after freeze)");
    // The plan reads the summary, in the single read and in the list.
    const summary = { frozenAt: reply.json.frozenAt, frozenByName: mode.person, caseCount: 4, skipped: 0 };
    assert.deepEqual((await read(mode, plan.id)).json.baseline, summary, label);
    assert.deepEqual((((await mode.inst.call("GET", `/projects/${mode.project}/plans`, withCookie(mode))).json as Json[]).find((item) => item.id === plan.id)).baseline, summary, label);
    assert.deepEqual(Object.keys((await read(mode, plan.id)).json).sort(), PLAN_KEYS, label);
  }
});

test("AC14: the request body of a freeze is ignored: the stored scope decides", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "BODY-1");
    mkCase(mode.inst, mode.project, "BODY-2");
    const plan = await made(mode, { scope: { caseKeys: ["BODY-1"], folders: [] } });
    const reply = await freeze(mode, plan.id, { scope: { caseKeys: ["BODY-2"], folders: [] }, caseKeys: ["BODY-2"], skipped: 7 });
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    assert.deepEqual([reply.json.items.map((item: Json) => item.key), reply.json.skipped], [["BODY-1"], 0], mode.name);
  }
});

test("AC14: only the project's own cases are frozen: a folder or key of the same name in another project adds nothing", async () => {
  for (const mode of await modes()) {
    const elsewhere = await newProject(mode.inst, mode.cookie === undefined ? undefined : cookies.admin);
    mkCase(mode.inst, elsewhere, "SAME-1", { folder: "Shared name" });
    mkCase(mode.inst, mode.project, "SAME-1", { folder: "Shared name" });
    mkCase(mode.inst, mode.project, "OWN-2", { folder: "Shared name" });
    const plan = await made(mode, { scope: { caseKeys: ["SAME-1"], folders: ["Shared name"] } });
    const reply = await freeze(mode, plan.id);
    assert.deepEqual([reply.status, reply.json.count, reply.json.items.map((item: Json) => item.key).sort()], [201, 2, ["OWN-2", "SAME-1"]], mode.name);
    const foreign = (mode.inst.db.prepare("SELECT id FROM cases WHERE project_id = ?").all(elsewhere) as Array<{ id: string }>).map((row) => row.id);
    assert.ok(!idsOf(reply.json).some((id: string) => foreign.includes(id)), "no case of another project");
  }
});

test("AC15a: draft and deprecated cases, named by key or found in a folder, are not frozen; the answer counts each skipped case once", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "READY-1");
    mkCase(mode.inst, mode.project, "DRAFT-1", { status: "draft", folder: "Mixed" }); // by key and by folder: one skip
    mkCase(mode.inst, mode.project, "DEPR-1", { status: "deprecated" });
    mkCase(mode.inst, mode.project, "MIX-READY", { folder: "Mixed" });
    mkCase(mode.inst, mode.project, "MIX-DRAFT", { status: "draft", folder: "Mixed" });
    mkCase(mode.inst, mode.project, "MIX-DEPR", { status: "deprecated", folder: "Mixed" });
    const plan = await made(mode, { scope: { caseKeys: ["READY-1", "DRAFT-1", "DEPR-1"], folders: ["Mixed"] } });
    const preview = await baseline(mode, plan.id);
    assert.deepEqual([preview.json.frozen, preview.json.count, preview.json.skipped], [false, 2, 4], mode.name + " preview");
    const reply = await freeze(mode, plan.id);
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    assert.deepEqual([reply.json.items.map((item: Json) => item.key).sort(), reply.json.count, reply.json.skipped], [["MIX-READY", "READY-1"], 2, 4], mode.name);
    assert.equal(storedItems(mode.inst.db, plan.id), 2);
    assert.deepEqual((await read(mode, plan.id)).json.baseline!.skipped, 4);
  }
});

test("AC15b: a scoped key that was deleted or re-keyed after the scope was saved is skipped and counted, not refused", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "STAY-1");
    const deleted = mkCase(mode.inst, mode.project, "DEL-1");
    const rekeyed = mkCase(mode.inst, mode.project, "OLDKEY-1");
    const plan = await made(mode, { scope: { caseKeys: ["STAY-1", "DEL-1", "OLDKEY-1"], folders: [] } });
    deleteCase(mode.inst.db, deleted.id);
    updateCase(mode.inst.db, rekeyed.id, { key: "NEWKEY-1" });
    const reply = await freeze(mode, plan.id);
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    assert.deepEqual([reply.json.items.map((item: Json) => item.key), reply.json.count, reply.json.skipped], [["STAY-1"], 1, 2], mode.name);
  }
});

test("AC16a: an empty scope is 400 no-cases on scope and no baseline exists", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "UNSCOPED-1");
    const plan = await made(mode);
    refused(await freeze(mode, plan.id), 400, "no-cases", "scope", mode.name);
    assert.equal(storedHeaders(mode.inst.db, plan.id), 0);
    assert.equal(storedItems(mode.inst.db, plan.id), 0);
    const preview = await baseline(mode, plan.id);
    assert.deepEqual([preview.status, preview.json.frozen, preview.json.count, preview.json.items], [200, false, 0, []], mode.name);
    assert.equal((await read(mode, plan.id)).json.baseline, null);
  }
});

test("AC16b: a scope with no ready case (drafts, deprecated, an empty folder, an unknown folder) is 400 no-cases and no baseline exists; a later ready case can be frozen", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "D-1", { status: "draft", folder: "Only drafts" });
    mkCase(mode.inst, mode.project, "D-2", { status: "deprecated" });
    const plan = await made(mode, { scope: { caseKeys: ["D-1", "D-2"], folders: ["Only drafts", "No cases at all"] } });
    refused(await freeze(mode, plan.id), 400, "no-cases", "scope", mode.name);
    assert.deepEqual([storedHeaders(mode.inst.db, plan.id), storedItems(mode.inst.db, plan.id)], [0, 0]);
    assert.equal((await read(mode, plan.id)).json.baseline, null);
    // The refused freeze left the plan open: the draft is made ready and the freeze works.
    updateCase(mode.inst.db, (mode.inst.db.prepare("SELECT id FROM cases WHERE project_id = ? AND key = 'D-1'").get(mode.project) as { id: string }).id, { status: "ready" });
    const reply = await freeze(mode, plan.id);
    assert.deepEqual([reply.status, reply.json.count, reply.json.skipped], [201, 1, 1], mode.name + " " + JSON.stringify(reply.json));
  }
});

test("AC17: 2000 ready cases freeze (201); a scope that resolves to 2001 is 400 too-many on scope and stores nothing (local mode)", { timeout: 120_000 }, async () => {
  const project = await newProject(local);
  const mode: Mode = { name: "local", inst: local, cookie: undefined, project, person: TESTER };
  // 2001 cases in one folder, the last one a draft: 2000 ready cases.
  transaction(local.db, () => {
    for (let index = 0; index < 2001; index += 1) createCase(local.db, project, { key: "BIG-" + String(index).padStart(4, "0"), title: "Big " + index, steps: STEPS, folder: "Big", ...(index === 2000 ? { status: "draft" } : {}) });
  });
  const draft = (local.db.prepare("SELECT id FROM cases WHERE project_id = ? AND key = 'BIG-2000'").get(project) as { id: string }).id;
  const edge = await made(mode, { scope: { caseKeys: [], folders: ["Big"] } });
  const reply = await freeze(mode, edge.id);
  assert.equal(reply.status, 201, JSON.stringify(reply.json).slice(0, 300));
  assert.deepEqual([reply.json.count, reply.json.skipped, reply.json.items.length], [2000, 1, 2000]);
  assert.equal(storedItems(local.db, edge.id), 2000);

  updateCase(local.db, draft, { status: "ready" });
  const over = await made(mode, { scope: { caseKeys: [], folders: ["Big"] } });
  const preview = await baseline(mode, over.id);
  assert.deepEqual([preview.json.frozen, preview.json.count, preview.json.items.length], [false, 2001, 2000], "the preview states the count and holds the first 2000");
  refused(await freeze(mode, over.id), 400, "too-many", "scope", "2001");
  assert.deepEqual([storedHeaders(local.db, over.id), storedItems(local.db, over.id)], [0, 0], "nothing stored");
});

// ---------- AC18, AC19, AC22: one baseline, never changed ----------

test("AC18: a second freeze is 409 already-frozen and the baseline is unchanged, even after a case changed", async () => {
  for (const mode of await modes()) {
    const item = mkCase(mode.inst, mode.project, "ONCE-1");
    const { plan, baseline: first } = await frozen(mode, ["ONCE-1"]);
    updateCase(mode.inst.db, item.id, { title: "Changed after the freeze" });
    mkCase(mode.inst, mode.project, "ONCE-2");
    await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: ["ONCE-1", "ONCE-2"], folders: [] } }); // refused: locked
    refused(await freeze(mode, plan.id), 409, "already-frozen", undefined, mode.name);
    const after = await baseline(mode, plan.id);
    assert.deepEqual([after.json.frozenAt, after.json.count, after.json.items.map((entry: Json) => [entry.key, entry.frozenVersion, entry.title])], [first.frozenAt, 1, [["ONCE-1", 1, "Title ONCE-1"]]], mode.name);
    assert.deepEqual([storedHeaders(mode.inst.db, plan.id), storedItems(mode.inst.db, plan.id)], [1, 1]);
    assert.equal(auditRows(mode.inst.db, "plan.freeze").filter((row) => row.target === plan.id || row.detail.planId === plan.id).length, 1, "no second audit row");
  }
});

test("AC19: two freezes at the same moment give one 201 and one 409 already-frozen, and each case is stored once", async () => {
  for (const mode of await modes()) {
    for (const key of ["RACE-1", "RACE-2", "RACE-3"]) mkCase(mode.inst, mode.project, key);
    const plan = await made(mode, { scope: { caseKeys: ["RACE-1", "RACE-2", "RACE-3"], folders: [] } });
    const replies = await Promise.all([freeze(mode, plan.id), freeze(mode, plan.id)]);
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [201, 409], mode.name + " " + JSON.stringify(replies.map((reply) => reply.json)));
    assert.equal(replies.find((reply) => reply.status === 409)!.json.error, "already-frozen");
    assert.equal(storedHeaders(mode.inst.db, plan.id), 1);
    assert.equal(storedItems(mode.inst.db, plan.id), 3, "each case once");
    const rows = mode.inst.db.prepare("SELECT case_id, COUNT(*) AS n FROM plan_baseline_items WHERE plan_id = ? GROUP BY case_id").all(plan.id) as Array<{ n: number }>;
    assert.deepEqual(rows.map((row) => row.n), [1, 1, 1]);
    assert.equal(auditRows(mode.inst.db, "plan.freeze").filter((row) => row.detail.planId === plan.id).length, 1, "one audit row for one freeze");

    // A direct duplicate insert is refused by the keys, not only by the code path.
    const at = new Date().toISOString();
    assert.throws(() => mode.inst.db.prepare("INSERT INTO plan_baselines (plan_id, case_count, skipped, by_id, by_name, at) VALUES (?, 1, 0, NULL, '', ?)").run(plan.id, at), /UNIQUE|constraint/i, "second header");
    const one = mode.inst.db.prepare("SELECT case_id, case_key, case_version FROM plan_baseline_items WHERE plan_id = ? LIMIT 1").get(plan.id) as { case_id: string; case_key: string; case_version: number };
    assert.throws(() => mode.inst.db.prepare("INSERT INTO plan_baseline_items (plan_id, case_id, case_key, case_version) VALUES (?, ?, ?, ?)").run(plan.id, one.case_id, one.case_key, one.case_version), /UNIQUE|constraint/i, "second item for the case");
    assert.equal(storedItems(mode.inst.db, plan.id), 3);
  }
});

test("AC22: an UPDATE on a stored baseline header or item fails with append-only and leaves the rows as they were", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "FIXED-1");
    const { plan } = await frozen(mode, ["FIXED-1"]);
    const rows = () => JSON.stringify([mode.inst.db.prepare("SELECT * FROM plan_baselines WHERE plan_id = ?").all(plan.id), mode.inst.db.prepare("SELECT * FROM plan_baseline_items WHERE plan_id = ?").all(plan.id)]);
    const saved = rows();
    for (const sql of [
      "UPDATE plan_baselines SET case_count = 99",
      "UPDATE plan_baselines SET skipped = 5",
      "UPDATE plan_baselines SET by_name = 'someone else'",
      "UPDATE plan_baselines SET by_id = 'x'",
      "UPDATE plan_baselines SET at = '2000-01-01T00:00:00.000Z'",
      "UPDATE plan_baselines SET plan_id = 'other'",
      "UPDATE plan_baseline_items SET case_version = 9",
      "UPDATE plan_baseline_items SET case_key = 'EDITED'",
      "UPDATE plan_baseline_items SET case_id = 'other'",
      "UPDATE plan_baseline_items SET plan_id = 'other'",
    ])
      assert.throws(() => mode.inst.db.exec(sql), /append-only/, mode.name + " " + sql);
    assert.equal(rows(), saved);
    assert.equal((await baseline(mode, plan.id)).json.items[0].frozenVersion, 1);
  }
});

// ---------- AC20, AC21: what stays editable ----------

test("AC20: after a freeze a save that changes scope, environment or exit criteria is 409 baseline-frozen and stores nothing; the same value re-sent is accepted", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "LOCK-1");
    mkCase(mode.inst, mode.project, "LOCK-2");
    const env = mkEnv(mode.inst, mode.project);
    const other = mkEnv(mode.inst, mode.project);
    for (let version = 1; version <= 3; version += 1) saveGateRules(mode.inst.db, mode.project, { baseVersion: version - 1, rules: RULES(version), note: "v" + version });
    const { plan } = await frozen(mode, ["LOCK-1"], { environmentId: env.id, exitRuleVersion: 2 });
    const before = (await read(mode, plan.id)).json;
    for (const [label, body] of [
      ["scope: another key", { scope: { caseKeys: ["LOCK-1", "LOCK-2"], folders: [] } }],
      ["scope: a folder added", { scope: { caseKeys: ["LOCK-1"], folders: ["Anything"] } }],
      ["scope: emptied", { scope: { caseKeys: [], folders: [] } }],
      ["environment: another", { environmentId: other.id }],
      ["environment: cleared", { environmentId: null }],
      ["exit criteria: another version", { exitRuleVersion: 3 }],
      ["exit criteria: cleared", { exitRuleVersion: null }],
      ["name with a locked field", { name: "Renamed while changing scope " + mode.name, scope: { caseKeys: ["LOCK-2"], folders: [] } }],
    ] as const) {
      refused(await patch(mode, plan.id, { editCount: 0, ...body }), 409, "baseline-frozen", undefined, mode.name + " " + label);
      assert.deepEqual((await read(mode, plan.id)).json, before, mode.name + " " + label + ": nothing stored, the counter unchanged");
    }
    // The stored values re-sent (scope in another order and with a duplicate) are no change.
    const same = await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: ["LOCK-1", "LOCK-1"], folders: [] }, environmentId: env.id, exitRuleVersion: 2 });
    assert.equal(same.status, 200, JSON.stringify(same.json));
    assert.deepEqual([same.json.scope, same.json.environmentId, same.json.exitRuleVersion, same.json.editCount, same.json.baseline.caseCount], [before.scope, env.id, 2, 1, 1]);
  }
});

test("AC21: after a freeze a save that changes only dates, name or description is saved (200); the baseline is untouched", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "OPEN-1");
    const { plan, baseline: frozenNow } = await frozen(mode, ["OPEN-1"]);
    const saved = await patch(mode, plan.id, { editCount: 0, name: "Renamed " + mode.name + " " + counter, description: "New text", startDate: "2026-12-01", endDate: "2026-12-20" });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual([saved.json.description, saved.json.startDate, saved.json.endDate, saved.json.editCount, saved.json.baseline.caseCount], ["New text", "2026-12-01", "2026-12-20", 1, 1], mode.name);
    const dates = await patch(mode, plan.id, { editCount: 1, startDate: null, endDate: "2026-12-31" });
    assert.deepEqual([dates.status, dates.json.startDate, dates.json.endDate], [200, null, "2026-12-31"], mode.name);
    assert.equal((await baseline(mode, plan.id)).json.frozenAt, frozenNow.frozenAt);
  }
});

// ---------- AC23, AC24a: a changed case; a case that cannot be deleted ----------

test("AC23: a baseline case edited to a higher version reads its frozen version and title, the current version and the state changed; others stay unchanged", async () => {
  for (const mode of await modes()) {
    const edited = mkCase(mode.inst, mode.project, "EDIT-1");
    mkCase(mode.inst, mode.project, "EDIT-2");
    const { plan } = await frozen(mode, ["EDIT-1", "EDIT-2"]);
    updateCase(mode.inst.db, edited.id, { title: "Edited later", key: "EDIT-1-RENAMED" });
    updateCase(mode.inst.db, edited.id, { priority: "high" });
    const items = (await baseline(mode, plan.id)).json.items as Json[];
    const byId = new Map(items.map((item) => [item.caseId, item]));
    assert.deepEqual(byId.get(edited.id), { caseId: edited.id, key: "EDIT-1", title: "Title EDIT-1", frozenVersion: 1, currentVersion: 3, state: "changed" }, mode.name + ": the key and title are those at the freeze");
    assert.deepEqual(items.filter((item) => item.caseId !== edited.id).map((item) => [item.key, item.frozenVersion, item.currentVersion, item.state]), [["EDIT-2", 1, 1, "unchanged"]], mode.name);
  }
});

test("AC24a: a case in a frozen baseline cannot be deleted through the cases API (409 case-in-baseline) and stays; a case outside deletes; the plan's deletion frees it", async () => {
  for (const mode of await modes()) {
    const held = mkCase(mode.inst, mode.project, "HELD-1");
    const free = mkCase(mode.inst, mode.project, "FREE-1");
    const both = mkCase(mode.inst, mode.project, "BOTH-1");
    const { plan } = await frozen(mode, ["HELD-1", "BOTH-1"]);
    createCycle(mode.inst.db, mode.project, { name: unique("Holds"), caseIds: [both.id], planId: plan.id });
    for (const [label, id] of [["in the baseline", held.id], ["in the baseline and in a cycle (the baseline is named first)", both.id]] as const) {
      const reply = await mode.inst.call("DELETE", `/cases/${id}`, withCookie(mode));
      assert.deepEqual([reply.status, reply.json], [409, { error: "case-in-baseline" }], mode.name + " " + label);
      assert.equal((await mode.inst.call("GET", `/cases/${id}`, withCookie(mode))).status, 200, "the case stays");
    }
    assert.equal(count(mode.inst.db, "SELECT COUNT(*) AS n FROM cases WHERE project_id = ?", mode.project), 3);
    assert.equal(auditRows(mode.inst.db, "case.delete").filter((row) => row.target === held.id).length, 0, "no audit row for a refused delete");
    assert.equal((await mode.inst.call("DELETE", `/cases/${free.id}`, withCookie(mode))).status, 204, mode.name + ": a case outside the baseline deletes");
    // Deleting the plan (frozen, undecided) removes the baseline rows, and its cases are free again; the cycle still holds BOTH-1.
    assert.equal((await mode.inst.call("DELETE", `/plans/${plan.id}`, withCookie(mode))).status, 204, mode.name);
    assert.deepEqual([storedHeaders(mode.inst.db, plan.id), storedItems(mode.inst.db, plan.id)], [0, 0]);
    assert.equal((await mode.inst.call("DELETE", `/cases/${held.id}`, withCookie(mode))).status, 204, mode.name + ": free after the plan is gone");
  }
});

test("deleting a frozen, undecided plan is 204 and leaves no baseline row; the project's other baselines stay", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "PLANDEL-1");
    mkCase(mode.inst, mode.project, "PLANDEL-2");
    const first = await frozen(mode, ["PLANDEL-1"]);
    const second = await frozen(mode, ["PLANDEL-2"]);
    assert.equal((await mode.inst.call("DELETE", `/plans/${first.plan.id}`, withCookie(mode))).status, 204, mode.name);
    assert.deepEqual([storedHeaders(mode.inst.db, first.plan.id), storedItems(mode.inst.db, first.plan.id)], [0, 0]);
    assert.deepEqual([storedHeaders(mode.inst.db, second.plan.id), storedItems(mode.inst.db, second.plan.id)], [1, 1], "the other plan's baseline is untouched");
    assert.equal((await read(mode, first.plan.id)).status, 404);
  }
});

test("deleting a project that has a frozen plan succeeds and leaves no plan, baseline, item or case row (the case key has no ON DELETE clause)", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "PROJ-1");
    mkCase(mode.inst, mode.project, "PROJ-2", { folder: "F" });
    const { plan } = await frozen(mode, ["PROJ-1"]);
    const second = await made(mode, { scope: { caseKeys: [], folders: ["F"] } });
    assert.equal((await freeze(mode, second.id)).status, 201);
    // A plan and baseline of another project must survive.
    const keep = await newProject(mode.inst, mode.cookie === undefined ? undefined : cookies.admin);
    const keptCase = mkCase(mode.inst, keep, "KEEP-1");
    const keptPlan = (await mode.inst.call("POST", `/projects/${keep}/plans`, { ...(mode.cookie ? { cookie: cookies.admin } : {}), json: { name: unique("Kept"), scope: { caseKeys: ["KEEP-1"], folders: [] } } })).json;
    assert.equal((await mode.inst.call("POST", `/plans/${keptPlan.id}/baseline`, { ...(mode.cookie ? { cookie: cookies.admin } : {}), json: {} })).status, 201);
    const reply = await mode.inst.call("DELETE", `/projects/${mode.project}`, mode.cookie ? { cookie: cookies.admin } : {});
    assert.equal(reply.status, 204, mode.name + " " + JSON.stringify(reply.json));
    for (const id of [plan.id, second.id]) assert.deepEqual([storedHeaders(mode.inst.db, id), storedItems(mode.inst.db, id)], [0, 0], mode.name);
    assert.equal(count(mode.inst.db, "SELECT COUNT(*) AS n FROM plans WHERE project_id = ?", mode.project), 0);
    assert.equal(count(mode.inst.db, "SELECT COUNT(*) AS n FROM cases WHERE project_id = ?", mode.project), 0);
    assert.deepEqual([storedHeaders(mode.inst.db, keptPlan.id), storedItems(mode.inst.db, keptPlan.id), count(mode.inst.db, "SELECT COUNT(*) AS n FROM cases WHERE id = ?", keptCase.id)], [1, 1, 1], "another project's baseline stays");
  }
});

// ---------- AC25, AC26: revisions ----------

test("AC25: a revision of a frozen plan is a new, unfrozen plan with the same scope, environment and exit criteria, linked to the original, which is unchanged", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "REV-1");
    mkCase(mode.inst, mode.project, "REV-2", { folder: "Revised" });
    const env = mkEnv(mode.inst, mode.project, "Revision env " + mode.name);
    for (let version = 1; version <= 2; version += 1) saveGateRules(mode.inst.db, mode.project, { baseVersion: version - 1, rules: RULES(version), note: "v" + version });
    const source = await made(mode, { name: "Spring " + mode.name, description: "Original text", scope: { caseKeys: ["REV-1"], folders: ["Revised"] }, environmentId: env.id, exitRuleVersion: 1, startDate: "2026-12-01", endDate: "2026-12-10" });
    assert.equal((await freeze(mode, source.id)).status, 201);
    const originalBefore = (await read(mode, source.id)).json;

    const reply = await revise(mode, source.id);
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    const plan = reply.json;
    assert.deepEqual(Object.keys(plan).sort(), PLAN_KEYS, mode.name);
    assert.deepEqual(
      [plan.name, plan.description, plan.scope, plan.environmentId, plan.environmentName, plan.exitRuleVersion, plan.exitCriteria, plan.startDate, plan.endDate, plan.editCount, plan.baseline, plan.decision, plan.revisionOf, plan.projectId],
      [source.name + " (revision 1)", "", { caseKeys: ["REV-1"], folders: ["Revised"] }, env.id, env.name, 1, { version: 1, rules: RULES(1) }, null, null, 0, null, null, { id: source.id, name: source.name }, mode.project],
      mode.name,
    );
    assert.notEqual(plan.id, source.id);
    assert.deepEqual((await read(mode, plan.id)).json, plan, "the new plan reads back the same");
    assert.deepEqual((await baseline(mode, plan.id)).json.frozen, false);
    assert.equal(storedHeaders(mode.inst.db, plan.id), 0);
    // The original is unchanged: fields, counter and baseline.
    assert.deepEqual((await read(mode, source.id)).json, originalBefore, mode.name + " original unchanged");
    assert.equal(((await mode.inst.call("GET", `/projects/${mode.project}/plans`, withCookie(mode))).json as Json[]).find((item) => item.id === plan.id).revisionOf.id, source.id, "the list carries the link");
    // The new plan can be edited and frozen on its own.
    const saved = await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: ["REV-1", "REV-2"], folders: [] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal((await freeze(mode, plan.id)).status, 201, mode.name);
    // The audit row names the new plan and the original, with no name or text.
    const rows = auditRows(mode.inst.db, "plan.revise").filter((row) => row.detail.planId === plan.id);
    assert.equal(rows.length, 1, mode.name);
    assert.deepEqual(rows[0]!.detail, { projectId: mode.project, planId: plan.id, revisionOf: source.id });
    assert.ok(!JSON.stringify(rows[0]).includes("Original text") && !JSON.stringify(rows[0]).includes(source.name));
  }
});

test("AC25: revision names count up from the base name, a revision of a revision keeps the base, the name fits 80 characters, and deleting the original clears the link", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "NAME-1");
    const { plan: first } = await frozen(mode, ["NAME-1"], { name: "Autumn " + mode.name });
    const one = (await revise(mode, first.id)).json;
    assert.equal(one.name, first.name + " (revision 1)", mode.name);
    // Revising a revision (it needs a baseline first) names the base, not the revision.
    assert.equal((await freeze(mode, one.id)).status, 201);
    const two = (await revise(mode, one.id)).json;
    assert.deepEqual([two.name, two.revisionOf], [first.name + " (revision 2)", { id: one.id, name: one.name }], mode.name);
    // The smallest free number is used: revision 1 is gone, so the next revision of the original takes it.
    assert.equal((await mode.inst.call("DELETE", `/plans/${one.id}`, withCookie(mode))).status, 204);
    assert.equal((await revise(mode, first.id)).json.name, first.name + " (revision 1)", mode.name + " smallest free number");
    assert.equal((await revise(mode, first.id)).json.name, first.name + " (revision 3)", mode.name);
    // The link reads null once the original is deleted; the revision stays.
    assert.equal(two.revisionOf.id, one.id);
    assert.equal((await read(mode, two.id)).json.revisionOf, null, mode.name + " original gone");

    // A name of 80 characters is shortened so that the whole name fits.
    mkCase(mode.inst, mode.project, "NAME-2");
    const long = "L".repeat(79) + (mode.cookie ? "H" : "O");
    const { plan: wide } = await frozen(mode, ["NAME-2"], { name: long });
    const shortened = (await revise(mode, wide.id)).json;
    assert.ok(shortened.name.length <= 80, shortened.name.length + " characters");
    assert.ok(shortened.name.endsWith(" (revision 1)"), shortened.name);
    assert.ok(shortened.name.startsWith("L".repeat(60)), shortened.name);
    assert.equal(shortened.revisionOf.id, wide.id);
  }
});

test("AC25: a revision of a plan whose environment was deleted keeps the environment id and its saved name", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "ENVGONE-1");
    const env = mkEnv(mode.inst, mode.project, "Retired " + mode.name);
    const { plan } = await frozen(mode, ["ENVGONE-1"], { environmentId: env.id });
    deleteEnvironment(mode.inst.db, env.id);
    const reply = await revise(mode, plan.id);
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    assert.deepEqual([reply.json.environmentId, reply.json.environmentName, reply.json.environmentDeleted], [env.id, "Retired " + mode.name, true], mode.name);
  }
});

test("AC25: the 200-plan limit applies to a revision: 400 too-many on plans", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "LIMIT-1");
    const { plan } = await frozen(mode, ["LIMIT-1"]);
    for (let index = 0; index < 199; index += 1) rawPlan(mode.inst.db, mode.project, "Seed " + index);
    refused(await revise(mode, plan.id), 400, "too-many", "plans", mode.name);
    assert.equal(count(mode.inst.db, "SELECT COUNT(*) AS n FROM plans WHERE project_id = ?", mode.project), 200, "nothing created");
    assert.equal((await mode.inst.call("DELETE", `/plans/${(mode.inst.db.prepare("SELECT id FROM plans WHERE project_id = ? AND name = 'Seed 0'").get(mode.project) as { id: string }).id}`, withCookie(mode))).status, 204);
    assert.equal((await revise(mode, plan.id)).status, 201, mode.name + ": a place is free again");
  }
});

test("AC26: a revision of a plan that is not frozen is 409 not-frozen and creates nothing; an unknown plan is 404", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "NOTFROZEN-1");
    const plan = await made(mode, { scope: { caseKeys: ["NOTFROZEN-1"], folders: [] } });
    const before = count(mode.inst.db, "SELECT COUNT(*) AS n FROM plans WHERE project_id = ?", mode.project);
    refused(await revise(mode, plan.id), 409, "not-frozen", undefined, mode.name);
    assert.equal(count(mode.inst.db, "SELECT COUNT(*) AS n FROM plans WHERE project_id = ?", mode.project), before);
    refused(await revise(mode, GONE), 404, "not-found", undefined, mode.name + " unknown plan");
    refused(await freeze(mode, GONE), 404, "not-found", undefined, mode.name + " unknown plan, freeze");
    refused(await baseline(mode, GONE), 404, "not-found", undefined, mode.name + " unknown plan, read");
  }
});

// ---------- AC27 to AC32: the plan's cycles ----------

test("AC27: a cycle of a frozen plan pins each item to the frozen version, not the current one; the item shows that version's content", async () => {
  for (const mode of await modes()) {
    const moved = mkCase(mode.inst, mode.project, "PIN-1");
    mkCase(mode.inst, mode.project, "PIN-2");
    updateCase(mode.inst.db, moved.id, { title: "Version two" });
    updateCase(mode.inst.db, moved.id, { title: "Version three" });
    const { plan } = await frozen(mode, ["PIN-1", "PIN-2"]);
    for (const title of ["Version four", "Version five"]) updateCase(mode.inst.db, moved.id, { title });
    assert.equal((await mode.inst.call("GET", `/cases/${moved.id}`, withCookie(mode))).json.version, 5);
    const made = await newCycle(mode, { planId: plan.id });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const items = (await readCycle(mode, made.json.id)).json.items as Json[];
    const pinned = items.find((item) => item.caseId === moved.id)!;
    assert.deepEqual([pinned.caseVersion, pinned.case.version, pinned.case.title, pinned.baselineVersion, pinned.differsFromBaseline], [3, 3, "Version three", 3, false], mode.name);
    assert.deepEqual(items.map((item) => item.case.key).sort(), ["PIN-1", "PIN-2"], "the baseline cases are the candidates");
    assert.ok(items.every((item) => item.differsFromBaseline === false && item.baselineVersion === item.caseVersion));
    // The single item read answers the same fields.
    const single = (await mode.inst.call("GET", `/cycles/${made.json.id}/items/${moved.id}`, withCookie(mode))).json;
    assert.deepEqual([single.caseVersion, single.baselineVersion, single.differsFromBaseline], [3, 3, false], mode.name);
  }
});

test("AC27: a baseline case deprecated or made a draft after the freeze is still a candidate; a ready case outside the baseline is not; the request filter narrows by current fields", async () => {
  for (const mode of await modes()) {
    const deprecated = mkCase(mode.inst, mode.project, "LATE-1", { priority: "high" });
    const drafted = mkCase(mode.inst, mode.project, "LATE-2", { priority: "high" });
    mkCase(mode.inst, mode.project, "LATE-3", { priority: "low" });
    mkCase(mode.inst, mode.project, "LATE-OUT"); // ready, in no scope
    const { plan } = await frozen(mode, ["LATE-1", "LATE-2", "LATE-3"]);
    updateCase(mode.inst.db, deprecated.id, { status: "deprecated" });
    updateCase(mode.inst.db, drafted.id, { status: "draft" });
    const all = await newCycle(mode, { planId: plan.id });
    assert.equal(all.status, 201, JSON.stringify(all.json));
    const items = (await readCycle(mode, all.json.id)).json.items as Json[];
    assert.deepEqual(items.map((item) => [item.case.key, item.caseVersion]).sort(), [["LATE-1", 1], ["LATE-2", 1], ["LATE-3", 1]], mode.name);
    // Narrowed by the current field values (priority is high on the two edited cases, low on the third).
    const narrowed = await newCycle(mode, { planId: plan.id, filter: { priority: "low" } });
    assert.equal(narrowed.status, 201, JSON.stringify(narrowed.json));
    assert.deepEqual(((await readCycle(mode, narrowed.json.id)).json.items as Json[]).map((item) => item.case.key), ["LATE-3"], mode.name);
    // A filter that matches no baseline case gives no cycle.
    refused(await newCycle(mode, { planId: plan.id, filter: { priority: "critical" } }), 400, "no-cases", "caseIds", mode.name);
    // Chosen cases inside the baseline: only those.
    const chosen = await newCycle(mode, { planId: plan.id, caseIds: [deprecated.id] });
    assert.deepEqual([chosen.status, ((await readCycle(mode, chosen.json.id)).json.items as Json[]).map((item) => item.case.key)], [201, ["LATE-1"]], mode.name);
  }
});

test("AC28: a cycle for a frozen plan naming a case outside the baseline is 400 not-in-baseline on caseIds and no cycle exists", async () => {
  for (const mode of await modes()) {
    const inside = mkCase(mode.inst, mode.project, "IN-1");
    const outside = mkCase(mode.inst, mode.project, "OUT-1");
    const draft = mkCase(mode.inst, mode.project, "OUT-DRAFT", { status: "draft" });
    const { plan } = await frozen(mode, ["IN-1"]);
    const before = ((await cycles(mode)).json as Json[]).length;
    for (const [label, caseIds] of [["a case outside", [inside.id, outside.id]], ["only a case outside", [outside.id]], ["a draft outside", [inside.id, draft.id]], ["an id that is no case", [inside.id, GONE]]] as const) {
      const reply = await newCycle(mode, { planId: plan.id, caseIds });
      refused(reply, 400, "not-in-baseline", "caseIds", mode.name + " " + label);
    }
    assert.equal(((await cycles(mode)).json as Json[]).length, before, mode.name + ": no cycle was made");
    assert.equal(count(mode.inst.db, "SELECT COUNT(*) AS n FROM cycles WHERE plan_id = ?", plan.id), 0);
    const ok = await newCycle(mode, { planId: plan.id, caseIds: [inside.id] });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
  }
});

test("AC29 (reading: no-case id is invalid, a real outside case is not-in-baseline): cases outside the baseline cannot be added to an open cycle of a frozen plan (400 not-in-baseline); baseline cases are added at their frozen version, even when deprecated since", async () => {
  for (const mode of await modes()) {
    const a = mkCase(mode.inst, mode.project, "ADD-A");
    const b = mkCase(mode.inst, mode.project, "ADD-B");
    const c = mkCase(mode.inst, mode.project, "ADD-C");
    const outside = mkCase(mode.inst, mode.project, "ADD-OUT");
    const { plan } = await frozen(mode, ["ADD-A", "ADD-B", "ADD-C"]);
    const cycle = (await newCycle(mode, { planId: plan.id, caseIds: [a.id] })).json;
    updateCase(mode.inst.db, b.id, { title: "B changed" });
    updateCase(mode.inst.db, c.id, { status: "deprecated" });
    const itemsOf = async () => ((await readCycle(mode, cycle.id)).json.items as Json[]).map((item) => item.caseId).sort();
    for (const [label, caseIds] of [["outside only", [outside.id]], ["a baseline case and an outside one", [b.id, outside.id]]] as const) {
      refused(await addItems(mode, cycle.id, [...caseIds]), 400, "not-in-baseline", "caseIds", mode.name + " " + label);
      assert.deepEqual(await itemsOf(), [a.id], mode.name + " " + label + ": nothing was added");
    }
    // EM reading: an id that is no case of the project keeps its answer from before 075b (400 invalid, checked first);
    // not-in-baseline is only for a real case of the project outside the baseline (two inputs, two codes).
    refused(await addItems(mode, cycle.id, [GONE]), 400, "invalid", "caseIds", mode.name + " an id that is no case: invalid");
    refused(await addItems(mode, cycle.id, [outside.id]), 400, "not-in-baseline", "caseIds", mode.name + " a real case outside the baseline: not-in-baseline");
    assert.deepEqual(await itemsOf(), [a.id], mode.name + ": nothing was added");
    const added = await addItems(mode, cycle.id, [b.id, c.id]);
    assert.equal(added.status, 200, JSON.stringify(added.json));
    assert.deepEqual([added.json.added, added.json.skipped], [2, 0], mode.name);
    const items = (await readCycle(mode, cycle.id)).json.items as Json[];
    assert.deepEqual(items.filter((item) => item.caseId !== a.id).map((item) => [item.case.key, item.caseVersion, item.baselineVersion, item.differsFromBaseline]).sort(), [["ADD-B", 1, 1, false], ["ADD-C", 1, 1, false]], mode.name);
    assert.equal(items.find((item) => item.caseId === b.id).case.title, "Title ADD-B", "the frozen version's content");
    // Adding one that is already there is skipped, as before.
    const again = await addItems(mode, cycle.id, [a.id]);
    assert.deepEqual([again.status, again.json.added, again.json.skipped], [200, 0, 1], mode.name);
  }
});

test("AC30: a cycle made before the freeze shows the baseline version and differsFromBaseline true where its item is at another version; equal items and cycles without a frozen plan show null and false", async () => {
  for (const mode of await modes()) {
    const old = mkCase(mode.inst, mode.project, "DIFF-1");
    for (const title of ["v2", "v3", "v4"]) updateCase(mode.inst.db, old.id, { title });
    const same = mkCase(mode.inst, mode.project, "DIFF-2");
    const extra = mkCase(mode.inst, mode.project, "DIFF-EXTRA");
    const plan = await made(mode, { scope: { caseKeys: ["DIFF-1", "DIFF-2"], folders: [] } });
    const beforeFreeze = (await newCycle(mode, { planId: plan.id, caseIds: [old.id, same.id, extra.id] })).json; // item at version 4
    const planless = (await newCycle(mode, { caseIds: [old.id] })).json;
    // Before the freeze nothing is marked.
    const unfrozen = (await readCycle(mode, beforeFreeze.id)).json.items as Json[];
    assert.ok(unfrozen.every((item) => item.baselineVersion === null && item.differsFromBaseline === false), mode.name + " plan not frozen");
    updateCase(mode.inst.db, old.id, { title: "v5" });
    assert.equal((await freeze(mode, plan.id)).status, 201);
    const items = new Map(((await readCycle(mode, beforeFreeze.id)).json.items as Json[]).map((item) => [item.case.key, item]));
    const pick = (key: string) => [items.get(key).caseVersion, items.get(key).baselineVersion, items.get(key).differsFromBaseline];
    assert.deepEqual(pick("DIFF-1"), [4, 5, true], mode.name + ": item at 4, baseline 5");
    assert.deepEqual(pick("DIFF-2"), [1, 1, false], mode.name + ": equal");
    assert.deepEqual(pick("DIFF-EXTRA"), [1, null, true], mode.name + ": not in the baseline: no version, differs");
    const single = (await mode.inst.call("GET", `/cycles/${beforeFreeze.id}/items/${old.id}`, withCookie(mode))).json;
    assert.deepEqual([single.caseVersion, single.baselineVersion, single.differsFromBaseline], [4, 5, true], mode.name + " single item");
    // The item keeps its pinned version; only the mark is new.
    assert.equal(items.get("DIFF-1").case.title, "v4");
    // A cycle with no plan: null and false.
    const loose = (await readCycle(mode, planless.id)).json.items as Json[];
    assert.deepEqual(loose.map((item) => [item.baselineVersion, item.differsFromBaseline]), [[null, false]], mode.name);
  }
});

test("AC31: a plan with no baseline creates cycles exactly as before: any ready case at its current version, deprecated and draft cases left out", async () => {
  for (const mode of await modes()) {
    const scoped = mkCase(mode.inst, mode.project, "FREE-A");
    const other = mkCase(mode.inst, mode.project, "FREE-B");
    mkCase(mode.inst, mode.project, "FREE-DRAFT", { status: "draft" });
    mkCase(mode.inst, mode.project, "FREE-DEPR", { status: "deprecated" });
    updateCase(mode.inst.db, other.id, { title: "Moved on" });
    const plan = await made(mode, { scope: { caseKeys: ["FREE-A"], folders: [] } });
    const all = await newCycle(mode, { planId: plan.id });
    assert.equal(all.status, 201, JSON.stringify(all.json));
    const items = (await readCycle(mode, all.json.id)).json.items as Json[];
    assert.deepEqual(items.map((item) => [item.case.key, item.caseVersion, item.baselineVersion, item.differsFromBaseline]).sort(), [["FREE-A", 1, null, false], ["FREE-B", 2, null, false]], mode.name + ": scope does not limit an unfrozen plan's cycle");
    const chosen = await newCycle(mode, { planId: plan.id, caseIds: [other.id, scoped.id] });
    assert.equal(chosen.status, 201, mode.name);
    refused(await newCycle(mode, { planId: plan.id, caseIds: [(mode.inst.db.prepare("SELECT id FROM cases WHERE key = 'FREE-DEPR' AND project_id = ?").get(mode.project) as { id: string }).id] }), 400, "no-cases", "caseIds", mode.name + " deprecated as before");
    const added = await addItems(mode, chosen.json.id, [(mode.inst.db.prepare("SELECT id FROM cases WHERE key = 'FREE-DEPR' AND project_id = ?").get(mode.project) as { id: string }).id]);
    refused(added, 400, "case-deprecated", "caseIds", mode.name + " add as before");
    // Adding any case works on an unfrozen plan's cycle.
    const draft = (mode.inst.db.prepare("SELECT id FROM cases WHERE key = 'FREE-DRAFT' AND project_id = ?").get(mode.project) as { id: string }).id;
    assert.equal((await addItems(mode, chosen.json.id, [draft])).status, 200, mode.name);
  }
});

test("AC32: a cycle created for a plan with an environment and none of its own takes the plan's environment; an explicit one wins; a deleted one leaves none", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "ENV-1");
    const env = mkEnv(mode.inst, mode.project, "Plan env " + mode.name);
    const mine = mkEnv(mode.inst, mode.project, "Own env " + mode.name);
    const open = await made(mode, { scope: { caseKeys: ["ENV-1"], folders: [] }, environmentId: env.id });
    const { plan: locked } = await frozen(mode, ["ENV-1"], { environmentId: env.id });
    for (const [label, plan] of [["unfrozen", open], ["frozen", locked]] as const) {
      const omitted = await newCycle(mode, { planId: plan.id });
      assert.deepEqual([omitted.status, omitted.json.environmentId], [201, env.id], mode.name + " " + label + ": absent");
      const nulled = await newCycle(mode, { planId: plan.id, environmentId: null });
      assert.deepEqual([nulled.status, nulled.json.environmentId], [201, env.id], mode.name + " " + label + ": null");
      const chosen = await newCycle(mode, { planId: plan.id, environmentId: mine.id });
      assert.deepEqual([chosen.status, chosen.json.environmentId], [201, mine.id], mode.name + " " + label + ": explicit");
    }
    // No environment on the plan: none on the cycle.
    const bare = await made(mode);
    assert.equal((await newCycle(mode, { planId: bare.id })).json.environmentId, null, mode.name);
    // The plan's environment is gone: the cycle still creates, with no environment.
    deleteEnvironment(mode.inst.db, env.id);
    const gone = await newCycle(mode, { planId: locked.id });
    assert.deepEqual([gone.status, gone.json.environmentId], [201, null], mode.name + " " + JSON.stringify(gone.json));
    const goneOpen = await newCycle(mode, { planId: open.id });
    assert.deepEqual([goneOpen.status, goneOpen.json.environmentId], [201, null], mode.name);
  }
});

// ---------- AC52, AC53, AC55a, AC56, AC58b, AC61: hosted access ----------

test("AC52, AC53, AC55a, AC56: a role without manual.execute (403), an external account (403) and a non-member (404) cannot freeze or revise; a Lead and a Member can", async () => {
  mkCase(hosted, permProject, "PERM-1");
  const plan = (await hosted.call("POST", `/projects/${permProject}/plans`, { cookie: cookies.lena, json: { name: unique("Perm"), scope: { caseKeys: ["PERM-1"], folders: [] } } })).json;
  const before = (await hosted.call("GET", `/plans/${plan.id}`, { cookie: cookies.lena })).json;
  const call = (method: string, who: string | null, path: string) => hosted.call(method, path, { cookie: who === null ? "" : cookies[who]!, json: {} });
  refused(await call("POST", null, `/plans/${plan.id}/baseline`), 401, "login-required", undefined, "no session");
  for (const [who, status, error] of [["wanda", 403, "forbidden"], ["client", 403, "forbidden"], ["nora", 404, "not-found"]] as const) {
    refused(await call("POST", who, `/plans/${plan.id}/baseline`), status, error, undefined, who + " freeze");
    refused(await call("POST", who, `/plans/${plan.id}/revisions`), status, error, undefined, who + " revise");
  }
  refused(await call("POST", "nora", `/plans/${GONE}/baseline`), 404, "not-found", undefined, "non-member, unknown plan");
  assert.equal(storedHeaders(hosted.db, plan.id), 0, "no baseline from a refused freeze");
  assert.deepEqual((await hosted.call("GET", `/plans/${plan.id}`, { cookie: cookies.lena })).json, before, "nothing stored");
  assert.equal(auditRows(hosted.db, "plan.freeze").filter((row) => row.detail.planId === plan.id).length, 0, "no audit row for a refused freeze");
  // A refused revision needs a frozen source to be tested: freeze as the Member first (a role holding manual.execute may).
  const member = await call("POST", "mia", `/plans/${plan.id}/baseline`);
  assert.equal(member.status, 201, JSON.stringify(member.json));
  assert.equal(member.json.frozenByName, "mia", "the username, not the display name");
  const plansBefore = count(hosted.db, "SELECT COUNT(*) AS n FROM plans WHERE project_id = ?", permProject);
  for (const [who, status, error] of [["wanda", 403, "forbidden"], ["client", 403, "forbidden"], ["nora", 404, "not-found"]] as const) refused(await call("POST", who, `/plans/${plan.id}/revisions`), status, error, undefined, who + " revise a frozen plan");
  assert.equal(count(hosted.db, "SELECT COUNT(*) AS n FROM plans WHERE project_id = ?", permProject), plansBefore, "no revision made");
  const lead = await call("POST", "lena", `/plans/${plan.id}/revisions`);
  assert.equal(lead.status, 201, JSON.stringify(lead.json));
  const memberRevision = await call("POST", "mia", `/plans/${plan.id}/revisions`);
  assert.equal(memberRevision.status, 201, JSON.stringify(memberRevision.json));
  // 403 comes before 409: a refused role learns nothing about the state.
  refused(await call("POST", "wanda", `/plans/${plan.id}/baseline`), 403, "forbidden", undefined, "role without permission, frozen plan");
  refused(await call("POST", "client", `/plans/${lead.json.id}/revisions`), 403, "forbidden", undefined, "external, unfrozen plan");
});

test("AC58b: an external account reads the baseline and the plan with the freezer's name null; internal members read it", async () => {
  mkCase(hosted, permProject, "NAMES-1");
  const plan = (await hosted.call("POST", `/projects/${permProject}/plans`, { cookie: cookies.lena, json: { name: unique("Names"), scope: { caseKeys: ["NAMES-1"], folders: [] } } })).json;
  assert.equal((await hosted.call("POST", `/plans/${plan.id}/baseline`, { cookie: cookies.lena, json: {} })).status, 201);
  for (const who of ["lena", "mia", "wanda"]) {
    const reply = await hosted.call("GET", `/plans/${plan.id}/baseline`, { cookie: cookies[who] });
    assert.deepEqual([who, reply.status, reply.json.frozen, reply.json.frozenByName, reply.json.count], [who, 200, true, "lena", 1]);
    assert.equal((await hosted.call("GET", `/plans/${plan.id}`, { cookie: cookies[who] })).json.baseline.frozenByName, "lena", who);
  }
  const external = await hosted.call("GET", `/plans/${plan.id}/baseline`, { cookie: cookies.client });
  assert.deepEqual([external.status, external.json.frozen, external.json.frozenByName, external.json.count, external.json.items.map((item: Json) => item.key)], [200, true, null, 1, ["NAMES-1"]], "the baseline itself is readable");
  const readPlan = (await hosted.call("GET", `/plans/${plan.id}`, { cookie: cookies.client })).json;
  assert.deepEqual([readPlan.baseline.frozenByName, readPlan.baseline.caseCount, typeof readPlan.baseline.frozenAt], [null, 1, "string"]);
  const listed = ((await hosted.call("GET", `/projects/${permProject}/plans`, { cookie: cookies.client })).json as Json[]).find((item) => item.id === plan.id);
  assert.equal(listed.baseline.frozenByName, null, "the list too");
  assert.ok(!JSON.stringify([external.json, readPlan, listed]).includes("lena"), "no account name anywhere in what the external account reads");
  // A non-member reads nothing.
  refused(await hosted.call("GET", `/plans/${plan.id}/baseline`, { cookie: cookies.nora }), 404, "not-found", undefined, "non-member read");
  refused(await hosted.call("GET", `/plans/${plan.id}/baseline`, { cookie: "" }), 401, "login-required", undefined, "no session");
});

test("AC56: freezing a plan of another project is 404 for a member who is not in that project, and stores nothing", async () => {
  mkCase(hosted, otherProject, "FOREIGN-FREEZE-1");
  const foreign = (await hosted.call("POST", `/projects/${otherProject}/plans`, { cookie: cookies.nora, json: { name: unique("Foreign"), scope: { caseKeys: ["FOREIGN-FREEZE-1"], folders: [] } } })).json;
  refused(await hosted.call("POST", `/plans/${foreign.id}/baseline`, { cookie: cookies.lena, json: {} }), 404, "not-found", undefined, "Lead of another project");
  refused(await hosted.call("POST", `/plans/${foreign.id}/revisions`, { cookie: cookies.lena, json: {} }), 404, "not-found", undefined, "Lead of another project, revise");
  assert.equal(storedHeaders(hosted.db, foreign.id), 0);
});

// ---------- AC59: audit ----------

test("AC59: a freeze writes one plan.freeze audit row with the acting account, project, plan and case count, and no name, description or case text", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "AUD-1", { title: "Secret case title " + mode.name });
    mkCase(mode.inst, mode.project, "AUD-2");
    mkCase(mode.inst, mode.project, "AUD-DRAFT", { status: "draft" });
    const secret = "Secret plan text " + mode.name;
    const real = await made(mode, { name: secret, description: secret, scope: { caseKeys: ["AUD-1", "AUD-2", "AUD-DRAFT"], folders: [] } });
    const before = auditRows(mode.inst.db, "plan.freeze").length;
    refused(await freeze(mode, GONE), 404, "not-found", undefined, mode.name);
    assert.equal(auditRows(mode.inst.db, "plan.freeze").length, before, "a refused freeze writes no row");
    const reply = await freeze(mode, real.id);
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    refused(await freeze(mode, real.id), 409, "already-frozen", undefined, mode.name);
    const rows = auditRows(mode.inst.db, "plan.freeze").slice(before);
    assert.equal(rows.length, 1, mode.name + ": one row for one freeze");
    assert.deepEqual(rows[0]!.detail, { projectId: mode.project, planId: real.id, cases: 2 }, mode.name);
    assert.equal(rows[0]!.project_id, mode.project);
    if (mode.cookie) assert.deepEqual([rows[0]!.actor_kind, rows[0]!.actor_name], ["account", "lena"]);
    else assert.deepEqual([rows[0]!.actor_kind, rows[0]!.actor_name], ["local", TESTER]);
    assert.ok(!JSON.stringify(rows[0]).includes("Secret"), "no plan name, description or case title in the row");
  }
});

// ---------- local mode ----------

test("local mode: freeze, revision and the baseline read answer the same shapes with no permission check", async () => {
  const project = await newProject(local);
  mkCase(local, project, "LOC-1");
  const plan = (await local.call("POST", `/projects/${project}/plans`, { json: { name: unique("Local"), scope: { caseKeys: ["LOC-1"], folders: [] } } })).json;
  assert.equal((await local.call("GET", `/plans/${plan.id}/baseline`)).json.frozen, false);
  const reply = await local.call("POST", `/plans/${plan.id}/baseline`, { json: {} });
  assert.deepEqual([reply.status, Object.keys(reply.json).sort(), reply.json.frozenByName], [201, BASELINE_KEYS, TESTER]);
  assert.equal((await local.call("POST", `/plans/${plan.id}/revisions`, { json: {} })).status, 201);
});


// ---------- pins of the backend's readings ----------

test("pins: a second freeze is 409 already-frozen even when the scope would now be refused; includeDrafts has no effect on a frozen plan; an outside case already in a cycle from before the freeze is still refused on add; an empty environmentId takes the plan's; audit targets are the plan ids", async () => {
  for (const mode of await modes()) {
    const inside = mkCase(mode.inst, mode.project, "PIN-IN");
    const outside = mkCase(mode.inst, mode.project, "PIN-OUT");
    mkCase(mode.inst, mode.project, "PIN-DRAFT", { status: "draft" });
    const env = mkEnv(mode.inst, mode.project);
    const plan = await made(mode, { scope: { caseKeys: ["PIN-IN"], folders: [] }, environmentId: env.id });
    // A cycle from before the freeze holds the outside case.
    const early = (await newCycle(mode, { planId: plan.id, caseIds: [inside.id, outside.id] })).json;
    assert.equal((await freeze(mode, plan.id)).status, 201);
    // The scope would give no ready case now, and the second freeze still answers already-frozen.
    updateCase(mode.inst.db, inside.id, { status: "deprecated" });
    refused(await freeze(mode, plan.id), 409, "already-frozen", undefined, mode.name);
    // Outside case already in the cycle: refused on add, nothing changes.
    refused(await addItems(mode, early.id, [outside.id]), 400, "not-in-baseline", "caseIds", mode.name);
    // includeDrafts adds no draft to a frozen plan's cycle.
    const drafts = await newCycle(mode, { planId: plan.id, includeDrafts: true });
    assert.deepEqual([drafts.status, ((await readCycle(mode, drafts.json.id)).json.items as Json[]).map((entry) => entry.case.key)], [201, ["PIN-IN"]], mode.name);
    // An empty environment id means none chosen: the plan's environment is taken.
    const blank = await newCycle(mode, { planId: plan.id, environmentId: "" });
    assert.deepEqual([blank.status, blank.json.environmentId], [201, env.id], mode.name);
    const revision = (await revise(mode, plan.id)).json;
    assert.deepEqual(auditRows(mode.inst.db, "plan.freeze").filter((row) => row.target === plan.id).map((row) => row.detail), [{ projectId: mode.project, planId: plan.id, cases: 1 }], mode.name);
    assert.equal(auditRows(mode.inst.db, "plan.revise").filter((row) => row.target === revision.id).length, 1, mode.name + ": plan.revise targets the new plan");
  }
});

test("AC25: a revision name cut at an emoji leaves no broken surrogate, and a cut after a space leaves no trailing space; the name still fits 80 characters", async () => {
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "CUT-1");
    // 66 letters, an emoji (two UTF-16 units) and 12 letters: 80 units, and the room for the base is 67, which splits the emoji.
    const emoji = "L".repeat(66) + "\u{1F600}" + "M".repeat(12);
    // 66 letters, a space and 13 letters: the cut at 67 ends in the space.
    const spaced = "S".repeat(66) + " " + "T".repeat(13);
    for (const [label, name] of [["emoji", emoji], ["space", spaced]] as const) {
      assert.equal(name.length, 80, label);
      const { plan } = await frozen(mode, ["CUT-1"], { name });
      const reply = await revise(mode, plan.id);
      assert.equal(reply.status, 201, JSON.stringify(reply.json));
      const made = reply.json.name as string;
      assert.ok(made.length <= 80, `${mode.name} ${label}: ${made.length} characters`);
      assert.ok(made.endsWith(" (revision 1)"), made);
      assert.ok(!LONE.test(made), `${mode.name} ${label}: a lone surrogate in ${JSON.stringify(made)}`);
      const base = made.slice(0, -" (revision 1)".length);
      assert.equal(base, base.trimEnd(), `${mode.name} ${label}: no trailing space before the suffix`);
      assert.ok(!made.includes("  "), `${mode.name} ${label}: no double space`);
      assert.ok(name.startsWith(base), `${mode.name} ${label}: the base is a prefix of the source name`);
      assert.ok(base.length >= 60, `${mode.name} ${label}: the base was not cut more than needed`);
      // The revision can itself be revised: the suffix is taken off, so the base stays the same.
      assert.equal((await freeze(mode, reply.json.id)).status, 201);
      assert.equal((await revise(mode, reply.json.id)).json.name, base + " (revision 2)", `${mode.name} ${label}`);
    }
  }
});

test("AC25: two long names that cut to the same base get (revision 1) and (revision 2), each within 80 characters", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "COLL-1");
    const first = "K".repeat(67) + "a".repeat(13);
    const second = "K".repeat(67) + "b".repeat(13);
    const { plan: one } = await frozen(mode, ["COLL-1"], { name: first });
    const { plan: two } = await frozen(mode, ["COLL-1"], { name: second });
    const a = (await revise(mode, one.id)).json;
    const b = (await revise(mode, two.id)).json;
    assert.deepEqual([a.name, b.name], ["K".repeat(67) + " (revision 1)", "K".repeat(67) + " (revision 2)"], mode.name);
    assert.ok(a.name.length <= 80 && b.name.length <= 80);
    assert.deepEqual([a.revisionOf.id, b.revisionOf.id], [one.id, two.id], "each links to its own source");
  }
});
