// TB-075a (ADR 0060): a plan carries scope, environment, days, a pinned gate rule version and an edit counter.
// One local and one hosted server in this process; every read and write goes through HTTP, projects, cases, environments and
// gate rule versions are seeded with the core functions on the server's own database. No sleeps.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createCase, createCycle, createEnvironment, deleteCase, deleteEnvironment, type Db, openDb, prepareDataDir, saveGateRules, setMember, updateEnvironment } from "@test-bench/core";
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
const DEFAULT_RULES = RULES(0);
const STEPS = [{ action: "a", expected: "b" }];
const DAY = "00000000-0000-4000-8000-000000000000";

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};
let permProject = "";
let otherProject = "";

const unique = (label: string) => `${label} ${++counter}`;
const newProject = async (inst: Instance, cookie?: string) => (await inst.call("POST", "/projects", { ...(cookie ? { cookie } : {}), json: { name: unique("Plans"), ...(cookie ? { lead: "admin" } : {}) } })).json.id as string;
const mkCase = (inst: Instance, project: string, key: string, over: Record<string, unknown> = {}) => createCase(inst.db, project, { key, title: "Title " + key, steps: STEPS, ...over });
const mkEnv = (inst: Instance, project: string, name = unique("Env")) => createEnvironment(inst.db, project, { name, baseUrl: "http://localhost:3000" });
const rules = (inst: Instance, project: string, versions: number) => {
  for (let version = 1; version <= versions; version += 1) saveGateRules(inst.db, project, { baseVersion: version - 1, rules: RULES(version), note: "v" + version });
};
const auditRows = (db: Db, action: string) =>
  (db.prepare("SELECT target, detail, actor_kind, actor_name, project_id FROM audit_log WHERE action = ? ORDER BY id").all(action) as Array<Record<string, string | null>>).map((row) => ({
    target: row.target,
    actor_kind: row.actor_kind,
    actor_name: row.actor_name,
    project_id: row.project_id,
    detail: JSON.parse(row.detail!) as Record<string, unknown>,
  }));
const rawPlan = (db: Db, project: string, name: string) => {
  const id = randomUUID();
  // The five columns that existed before migration 25.
  db.prepare("INSERT INTO plans (id, project_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)").run(id, project, name, "", new Date().toISOString());
  return id;
};

const PLAN_KEYS = [
  "baseline", "createdAt", "currentRuleVersion", "decision", "description", "editCount", "endDate", "environmentDeleted", "environmentId", "environmentName",
  "exitCriteria", "exitRuleVersion", "id", "name", "projectId", "revisionOf", "scope", "startDate",
];

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-075a-plans-"));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + JSON.stringify(reply.json));
    return reply.cookie;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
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
    { name: "local", inst: local, cookie: undefined, project: await newProject(local) },
    { name: "hosted lead", inst: hosted, cookie: cookies.lena, project: fresh },
  ];
};
const withCookie = (mode: Mode, json?: unknown) => ({ ...(mode.cookie ? { cookie: mode.cookie } : {}), ...(json !== undefined ? { json } : {}) });
const create = (mode: Mode, body: Record<string, unknown> = {}) => mode.inst.call("POST", `/projects/${mode.project}/plans`, withCookie(mode, { name: unique("Release"), ...body }));
const read = (mode: Mode, id: string) => mode.inst.call("GET", `/plans/${id}`, withCookie(mode));
const patch = (mode: Mode, id: string, body: Record<string, unknown>) => mode.inst.call("PATCH", `/plans/${id}`, withCookie(mode, body));
const made = async (mode: Mode, body: Record<string, unknown> = {}) => {
  const reply = await create(mode, body);
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  return reply.json as Json;
};
const refused = (reply: Reply, status: number, error: string, field?: string, label = "") =>
  assert.deepEqual([reply.status, reply.json?.error, reply.json?.field], [status, error, field], label + " " + JSON.stringify(reply.json));

// ---------- AC1, AC2 ----------

test("AC1: a plan saved with scope, environment, days and exit criteria version 2 reads those values (create, patch, get and list), in local and hosted mode", async () => {
  for (const mode of await modes()) {
    const label = mode.name;
    for (const key of ["B-2", "A-1", "C-3"]) mkCase(mode.inst, mode.project, key, { folder: key === "C-3" ? "Checkout" : "" });
    const env = mkEnv(mode.inst, mode.project, "Staging " + mode.name);
    rules(mode.inst, mode.project, 3);
    const body = { scope: { caseKeys: ["B-2", "A-1", "B-2"], folders: ["Checkout"] }, environmentId: env.id, startDate: "2026-12-01", endDate: "2026-12-15", exitRuleVersion: 2 };

    const plan = await made(mode, { ...body, description: "Release one" });
    assert.deepEqual(Object.keys(plan).sort(), PLAN_KEYS, label);
    const expected = {
      description: "Release one",
      scope: { caseKeys: ["A-1", "B-2"], folders: ["Checkout"] },
      environmentId: env.id,
      environmentName: env.name,
      environmentDeleted: false,
      startDate: "2026-12-01",
      endDate: "2026-12-15",
      exitRuleVersion: 2,
      exitCriteria: { version: 2, rules: RULES(2) },
      currentRuleVersion: 3,
      editCount: 0,
      revisionOf: null,
      baseline: null,
      decision: null,
    };
    assert.deepEqual({ ...plan, id: undefined, name: undefined, createdAt: undefined, projectId: undefined }, { ...expected, id: undefined, name: undefined, createdAt: undefined, projectId: undefined }, label + " (create answer)");
    assert.equal(plan.projectId, mode.project);
    assert.ok(!Number.isNaN(Date.parse(plan.createdAt)));

    // The same plan through the single read and the list.
    assert.deepEqual((await read(mode, plan.id)).json, plan, label + " (get)");
    const listed = (await mode.inst.call("GET", `/projects/${mode.project}/plans`, withCookie(mode))).json as Json[];
    assert.deepEqual(listed.find((item) => item.id === plan.id), plan, label + " (list)");

    // A plan made with only a name, then filled in by a save.
    const bare = await made(mode);
    assert.deepEqual([bare.scope, bare.environmentId, bare.startDate, bare.endDate, bare.exitRuleVersion, bare.editCount], [{ caseKeys: [], folders: [] }, null, null, null, null, 0], label);
    const saved = await patch(mode, bare.id, { editCount: 0, ...body });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual({ ...saved.json, id: undefined, name: undefined, createdAt: undefined, projectId: undefined, description: undefined, editCount: undefined }, { ...expected, id: undefined, name: undefined, createdAt: undefined, projectId: undefined, description: undefined, editCount: undefined }, label + " (patch answer)");
    assert.equal(saved.json.editCount, 1);
    assert.deepEqual((await read(mode, bare.id)).json, saved.json, label + " (patch then get)");
  }
});

test("AC1: a missing field keeps its stored value and null clears a nullable one", async () => {
  for (const mode of await modes()) {
    const env = mkEnv(mode.inst, mode.project);
    mkCase(mode.inst, mode.project, "K-1");
    const plan = await made(mode, { description: "Keep me", scope: { caseKeys: ["K-1"], folders: ["F"] }, environmentId: env.id, startDate: "2026-12-01", endDate: "2026-12-02", exitRuleVersion: 0 });
    const renamed = (await patch(mode, plan.id, { editCount: 0, name: "Renamed " + mode.name })).json;
    assert.deepEqual([renamed.name, renamed.description, renamed.scope, renamed.environmentId, renamed.startDate, renamed.endDate, renamed.exitRuleVersion], ["Renamed " + mode.name, "Keep me", plan.scope, env.id, "2026-12-01", "2026-12-02", 0], mode.name);
    const cleared = (await patch(mode, plan.id, { editCount: 1, environmentId: null, startDate: null, endDate: null, exitRuleVersion: null })).json;
    assert.deepEqual([cleared.environmentId, cleared.environmentName, cleared.environmentDeleted, cleared.startDate, cleared.endDate, cleared.exitRuleVersion, cleared.editCount], [null, null, false, null, null, null, 2], mode.name);
    assert.deepEqual(cleared.scope, plan.scope, "scope untouched");
  }
});

test("AC2: a plan created before the change reads empty scope and null fields, and its cycles list is unchanged", async () => {
  for (const mode of await modes()) {
    const item = mkCase(mode.inst, mode.project, "OLD-1");
    const id = rawPlan(mode.inst.db, mode.project, "Old plan");
    const cycle = createCycle(mode.inst.db, mode.project, { name: "Old cycle", caseIds: [item.id], planId: id });
    const cyclesBefore = (await mode.inst.call("GET", `/projects/${mode.project}/cycles`, withCookie(mode))).json;
    const plan = (await read(mode, id)).json;
    assert.deepEqual(Object.keys(plan).sort(), PLAN_KEYS, mode.name);
    assert.deepEqual(
      { ...plan, createdAt: undefined },
      {
        id, projectId: mode.project, name: "Old plan", description: "", createdAt: undefined,
        scope: { caseKeys: [], folders: [] },
        environmentId: null, environmentName: null, environmentDeleted: false, startDate: null, endDate: null, exitRuleVersion: null,
        exitCriteria: { version: 0, rules: DEFAULT_RULES }, currentRuleVersion: 0, editCount: 0, revisionOf: null, baseline: null, decision: null,
      },
      mode.name,
    );
    assert.deepEqual(((await mode.inst.call("GET", `/projects/${mode.project}/plans`, withCookie(mode))).json as Json[]).map((item) => item.id), [id]);
    assert.equal((cyclesBefore as Json[]).find((item) => item.id === cycle.id).planId, id, "the cycle still points at the plan");
    // Reading, and a later save of the plan, leave the cycles list as it was.
    await patch(mode, id, { editCount: 0, description: "Now described" });
    assert.deepEqual((await mode.inst.call("GET", `/projects/${mode.project}/cycles`, withCookie(mode))).json, cyclesBefore, mode.name);
  }
});

test("AC2: an unpinned plan reads the project's current rules as its exit criteria", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode);
    assert.deepEqual([plan.exitRuleVersion, plan.exitCriteria, plan.currentRuleVersion], [null, { version: 0, rules: DEFAULT_RULES }, 0], mode.name);
    rules(mode.inst, mode.project, 2);
    const later = (await read(mode, plan.id)).json;
    assert.deepEqual([later.exitRuleVersion, later.exitCriteria, later.currentRuleVersion], [null, { version: 2, rules: RULES(2) }, 2], mode.name);
  }
});

// ---------- AC3 to AC5: days ----------

test("AC3: an end day before the start day is 400 invalid on endDate and nothing is stored, on create, on a save, and when only one side is sent", async () => {
  for (const mode of await modes()) {
    refused(await create(mode, { startDate: "2026-12-10", endDate: "2026-12-09" }), 400, "invalid", "endDate", mode.name + " create");
    const plan = await made(mode, { startDate: "2026-12-10", endDate: "2026-12-20" });
    const before = (await read(mode, plan.id)).json;
    for (const [label, body] of [
      ["both", { startDate: "2026-12-10", endDate: "2026-12-09" }],
      ["end only, before the stored start", { endDate: "2026-12-09" }],
      ["start only, after the stored end", { startDate: "2026-12-21" }],
    ] as const) {
      refused(await patch(mode, plan.id, { editCount: 0, name: "Should not stick", ...body }), 400, "invalid", "endDate", mode.name + " " + label);
      assert.deepEqual((await read(mode, plan.id)).json, before, mode.name + " " + label + ": nothing stored, the counter unchanged");
    }
    // A plan with a start only: an end before it is refused too; clearing the start frees the end.
    const open = await made(mode, { startDate: "2026-12-10" });
    refused(await patch(mode, open.id, { editCount: 0, endDate: "2026-12-01" }), 400, "invalid", "endDate", mode.name + " end against stored start");
    assert.equal((await patch(mode, open.id, { editCount: 0, startDate: null, endDate: "2026-12-01" })).status, 200, mode.name);
  }
});

test("AC4: the same day for start and end is saved (200)", async () => {
  for (const mode of await modes()) {
    assert.equal((await made(mode, { startDate: "2026-12-10", endDate: "2026-12-10" })).endDate, "2026-12-10", mode.name);
    const plan = await made(mode);
    const saved = await patch(mode, plan.id, { editCount: 0, startDate: "2026-12-10", endDate: "2026-12-10" });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual([saved.json.startDate, saved.json.endDate], ["2026-12-10", "2026-12-10"]);
  }
});

test("AC5: a day that is not a real calendar day, or not in the YYYY-MM-DD form, is 400 invalid on that date; real leap days pass", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode);
    for (const field of ["startDate", "endDate"])
      for (const value of ["2026-02-30", "2027-02-29", "2026-13-01", "2026-00-10", "2026-04-31", "2026-1-1", "20261201", "2026-12-01T00:00:00Z", " 2026-12-01", "", 20261201, true, {}])
        refused(await patch(mode, plan.id, { editCount: 0, [field]: value }), 400, "invalid", field, `${mode.name} ${field}=${JSON.stringify(value)}`);
    refused(await create(mode, { startDate: "2026-02-30" }), 400, "invalid", "startDate", mode.name + " create");
    refused(await create(mode, { endDate: "2026-02-30" }), 400, "invalid", "endDate", mode.name + " create");
    assert.deepEqual((await read(mode, plan.id)).json.editCount, 0, "no refused save counted");
    const leap = await patch(mode, plan.id, { editCount: 0, startDate: "2028-02-29", endDate: "2028-03-01" });
    assert.equal(leap.status, 200, JSON.stringify(leap.json));
  }
});

// ---------- AC6, AC7: scope ----------

test("AC6: a case key that exists in no case of the project is 400 unknown-case on scope, including another project's key; any status is accepted", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "OK-1");
    mkCase(mode.inst, mode.project, "DRAFT-1", { status: "draft" });
    mkCase(mode.inst, mode.project, "OLD-1", { status: "deprecated" });
    const elsewhere = await newProject(mode.inst, mode.cookie === undefined ? undefined : cookies.admin);
    mkCase(mode.inst, elsewhere, "OTHER-1");
    const plan = await made(mode);
    for (const keys of [["NOPE-1"], ["OK-1", "NOPE-1"], ["OTHER-1"], ["ok-1"]]) {
      refused(await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: keys, folders: [] } }), 400, "unknown-case", "scope", mode.name + " " + keys);
      refused(await create(mode, { scope: { caseKeys: keys, folders: [] } }), 400, "unknown-case", "scope", mode.name + " create " + keys);
    }
    assert.equal((await read(mode, plan.id)).json.editCount, 0);
    const saved = await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: ["OLD-1", "DRAFT-1", "OK-1"], folders: [] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual(saved.json.scope.caseKeys, ["DRAFT-1", "OK-1", "OLD-1"], "sorted");
  }
});

test("AC6: scope of the wrong shape is 400 invalid on scope; a missing array counts as empty; a folder of no cases is accepted", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode);
    for (const scope of [
      "x", 5, [], { caseKeys: "A-1", folders: [] }, { caseKeys: [], folders: "F" }, { caseKeys: [5], folders: [] }, { caseKeys: [], folders: [5] }, { caseKeys: [null], folders: [] },
      { caseKeys: [], folders: [""] }, { caseKeys: [], folders: ["x".repeat(121)] }, { caseKeys: [], folders: ["bad\u0007folder"] }, { caseKeys: [], folders: ["bad\nfolder"] },
    ])
      refused(await patch(mode, plan.id, { editCount: 0, scope }), 400, "invalid", "scope", `${mode.name} ${JSON.stringify(scope)}`);
    const bounds = await patch(mode, plan.id, { editCount: 0, scope: { folders: ["x".repeat(120), "No cases here"] } });
    assert.equal(bounds.status, 200, JSON.stringify(bounds.json));
    assert.deepEqual(bounds.json.scope, { caseKeys: [], folders: ["No cases here", "x".repeat(120)] });
    const keysOnly = await patch(mode, plan.id, { editCount: 1, scope: { caseKeys: [] } });
    assert.deepEqual([keysOnly.status, keysOnly.json.scope], [200, { caseKeys: [], folders: [] }], "a missing array is []");
  }
});

test("AC7a: more than 200 case keys is 400 too-many on scope, checked before any lookup; 200 pass", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "REAL-1");
    const plan = await made(mode);
    // 201 keys that name no case: too-many, not unknown-case.
    const unknown = Array.from({ length: 201 }, (_, index) => "NOPE-" + index);
    refused(await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: unknown, folders: [] } }), 400, "too-many", "scope", mode.name + " patch");
    refused(await create(mode, { scope: { caseKeys: unknown, folders: [] } }), 400, "too-many", "scope", mode.name + " create");
    // The limit is on the raw length: 201 copies of one real key are still too many.
    refused(await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: Array(201).fill("REAL-1"), folders: [] } }), 400, "too-many", "scope", mode.name + " copies");
    // 200 copies of one real key are accepted and stored once.
    const ok = await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: Array(200).fill("REAL-1"), folders: [] } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual(ok.json.scope.caseKeys, ["REAL-1"]);
    // 200 distinct real keys.
    const keys = Array.from({ length: 200 }, (_, index) => "BULK-" + String(index).padStart(3, "0"));
    for (const key of keys) mkCase(mode.inst, mode.project, key);
    const full = await patch(mode, plan.id, { editCount: 1, scope: { caseKeys: keys, folders: [] } });
    assert.equal(full.status, 200, JSON.stringify(full.json));
    assert.equal(full.json.scope.caseKeys.length, 200);
  }
});

test("AC7b: more than 50 folders is 400 too-many on scope; 50 pass", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode);
    const folders = (count: number) => Array.from({ length: count }, (_, index) => "Folder " + String(index).padStart(2, "0"));
    refused(await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: [], folders: folders(51) } }), 400, "too-many", "scope", mode.name + " patch");
    refused(await create(mode, { scope: { caseKeys: [], folders: folders(51) } }), 400, "too-many", "scope", mode.name + " create");
    refused(await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: [], folders: Array(51).fill("Same") } }), 400, "too-many", "scope", mode.name + " copies");
    const ok = await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: [], folders: folders(50) } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.scope.folders.length, 50);
  }
});

// ---------- AC8, AC9, AC10: environment and exit criteria ----------

test("AC8: an environment of another project, an unknown id or a value of the wrong type is 400 invalid on environmentId", async () => {
  for (const mode of await modes()) {
    const elsewhere = await newProject(mode.inst, mode.cookie === undefined ? undefined : cookies.admin);
    const foreign = mkEnv(mode.inst, elsewhere);
    const own = mkEnv(mode.inst, mode.project);
    const plan = await made(mode, { environmentId: own.id });
    for (const value of [foreign.id, DAY, "not-an-id", 5, true, "", {}]) {
      refused(await patch(mode, plan.id, { editCount: 0, environmentId: value }), 400, "invalid", "environmentId", `${mode.name} ${JSON.stringify(value)}`);
      refused(await create(mode, { environmentId: value }), 400, "invalid", "environmentId", `${mode.name} create ${JSON.stringify(value)}`);
    }
    const unchanged = (await read(mode, plan.id)).json;
    assert.deepEqual([unchanged.environmentId, unchanged.editCount], [own.id, 0], "nothing stored");
  }
});

test("AC8: the environment's name is the current name while it exists, and the saved one is kept when the environment is renamed", async () => {
  for (const mode of await modes()) {
    const env = mkEnv(mode.inst, mode.project, "Before " + mode.name);
    const plan = await made(mode, { environmentId: env.id });
    assert.equal(plan.environmentName, "Before " + mode.name);
    updateEnvironment(mode.inst.db, env.id, { name: "After " + mode.name });
    const renamed = (await read(mode, plan.id)).json;
    assert.deepEqual([renamed.environmentName, renamed.environmentDeleted], ["After " + mode.name, false], "the environment's current name");
  }
});

test("AC9a: pinning a rule version above the project's current one, or a value that is not a whole number, is 400 invalid on exitRuleVersion", async () => {
  for (const mode of await modes()) {
    rules(mode.inst, mode.project, 3);
    const plan = await made(mode);
    for (const value of [9, 4, -1, 1.5, "2", true, {}, []]) {
      refused(await patch(mode, plan.id, { editCount: 0, exitRuleVersion: value }), 400, "invalid", "exitRuleVersion", `${mode.name} ${JSON.stringify(value)}`);
      refused(await create(mode, { exitRuleVersion: value }), 400, "invalid", "exitRuleVersion", `${mode.name} create ${JSON.stringify(value)}`);
    }
    const top = await patch(mode, plan.id, { editCount: 0, exitRuleVersion: 3 });
    assert.deepEqual([top.status, top.json.exitRuleVersion], [200, 3], "the current version itself is accepted");
  }
});

test("AC9b: pinning version 0 is saved and reads the built-in default rules", async () => {
  for (const mode of await modes()) {
    rules(mode.inst, mode.project, 3);
    const plan = await made(mode, { exitRuleVersion: 0 });
    assert.deepEqual([plan.exitRuleVersion, plan.exitCriteria, plan.currentRuleVersion], [0, { version: 0, rules: DEFAULT_RULES }, 3], mode.name);
    const other = await made(mode);
    const saved = await patch(mode, other.id, { editCount: 0, exitRuleVersion: 0 });
    assert.deepEqual([saved.status, saved.json.exitRuleVersion, saved.json.exitCriteria.version], [200, 0, 0], mode.name);
  }
});

test("AC10a, AC10b: a plan pinned to version 2 keeps version 2's thresholds when the project saves version 4, and also shows the current version", async () => {
  for (const mode of await modes()) {
    rules(mode.inst, mode.project, 2);
    const plan = await made(mode, { exitRuleVersion: 2 });
    assert.deepEqual([plan.exitCriteria, plan.currentRuleVersion], [{ version: 2, rules: RULES(2) }, 2], mode.name);
    for (let version = 3; version <= 4; version += 1) saveGateRules(mode.inst.db, mode.project, { baseVersion: version - 1, rules: RULES(version), note: "v" + version });
    for (const reply of [await read(mode, plan.id), { json: ((await mode.inst.call("GET", `/projects/${mode.project}/plans`, withCookie(mode))).json as Json[]).find((item) => item.id === plan.id) }]) {
      assert.deepEqual([reply.json.exitRuleVersion, reply.json.exitCriteria, reply.json.currentRuleVersion], [2, { version: 2, rules: RULES(2) }, 4], mode.name);
    }
    // The pin can be moved to the new current version, and back to "the project's current".
    const moved = await patch(mode, plan.id, { editCount: 0, exitRuleVersion: 4 });
    assert.deepEqual([moved.json.exitCriteria, moved.json.currentRuleVersion], [{ version: 4, rules: RULES(4) }, 4]);
    const unpinned = await patch(mode, plan.id, { editCount: 1, exitRuleVersion: null });
    assert.deepEqual([unpinned.json.exitRuleVersion, unpinned.json.exitCriteria], [null, { version: 4, rules: RULES(4) }]);
  }
});

// ---------- AC11, AC12, AC13 ----------

test("AC11: with 200 plans the 201st create is 400 too-many on plans; deleting one frees a place", async () => {
  for (const mode of await modes()) {
    for (let index = 0; index < 199; index += 1) rawPlan(mode.inst.db, mode.project, "Seed " + index);
    const last = await create(mode, { name: "The 200th" });
    assert.equal(last.status, 201, JSON.stringify(last.json));
    refused(await create(mode, { name: "The 201st" }), 400, "too-many", "plans", mode.name);
    assert.equal(((await mode.inst.call("GET", `/projects/${mode.project}/plans`, withCookie(mode))).json as Json[]).length, 200);
    // An existing plan can still be saved at the limit.
    assert.equal((await patch(mode, last.json.id, { editCount: 0, description: "still editable" })).status, 200, mode.name);
    assert.equal((await mode.inst.call("DELETE", `/plans/${last.json.id}`, withCookie(mode))).status, 204);
    assert.equal((await create(mode, { name: "The 201st again" })).status, 201, mode.name);
  }
});

test("AC11: the limit is per project", async () => {
  const [mode] = await modes();
  for (let index = 0; index < 200; index += 1) rawPlan(mode!.inst.db, mode!.project, "Seed " + index);
  refused(await create(mode!, {}), 400, "too-many", "plans");
  const second = await newProject(local);
  assert.equal((await local.call("POST", `/projects/${second}/plans`, { json: { name: "Fresh" } })).status, 201);
});

test("AC12: a second save that sends an outdated edit counter is 409 plan-changed, and it stores nothing", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode, { description: "first" });
    const first = await patch(mode, plan.id, { editCount: 0, description: "from person A" });
    assert.deepEqual([first.status, first.json.editCount, first.json.description], [200, 1, "from person A"], mode.name);
    const second = await patch(mode, plan.id, { editCount: 0, description: "from person B", name: "B's name " + mode.name });
    refused(second, 409, "plan-changed", undefined, mode.name);
    const current = (await read(mode, plan.id)).json;
    assert.deepEqual([current.description, current.name, current.editCount], ["from person A", plan.name, 1], "person B's save did not land");
    // A save that sends the new counter works and raises it again.
    const third = await patch(mode, plan.id, { editCount: 1, description: "from person B, reloaded" });
    assert.deepEqual([third.status, third.json.editCount], [200, 2], mode.name);
    // A counter from the future is as stale as one from the past.
    refused(await patch(mode, plan.id, { editCount: 5, description: "x" }), 409, "plan-changed", undefined, mode.name + " future");
  }
});

test("AC12: two saves at the same moment on one counter give one 200 and one 409, and the counter rises once", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode);
    const replies = await Promise.all([patch(mode, plan.id, { editCount: 0, description: "A" }), patch(mode, plan.id, { editCount: 0, description: "B" })]);
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 409], mode.name + " " + JSON.stringify(replies.map((reply) => reply.json)));
    const loser = replies.find((reply) => reply.status === 409)!;
    assert.equal(loser.json.error, "plan-changed");
    const winner = replies.find((reply) => reply.status === 200)!;
    const current = (await read(mode, plan.id)).json;
    assert.deepEqual([current.editCount, current.description], [1, winner.json.description], "only the winner's text is stored");
  }
});

test("AC12: the edit counter is required and must be a whole number of 0 or more: otherwise 400 invalid on editCount", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode);
    for (const body of [{}, { editCount: null }, { editCount: -1 }, { editCount: 1.5 }, { editCount: "0" }, { editCount: true }, { editCount: [] }, { editCount: Number.MAX_SAFE_INTEGER + 2 }])
      refused(await patch(mode, plan.id, { description: "x", ...body }), 400, "invalid", "editCount", `${mode.name} ${JSON.stringify(body)}`);
    assert.deepEqual((await read(mode, plan.id)).json.editCount, 0);
  }
});

test("AC13: when the environment is deleted the plan reads the saved name with environmentDeleted true, and a save that re-sends it is still accepted", async () => {
  for (const mode of await modes()) {
    const env = mkEnv(mode.inst, mode.project, "Gone " + mode.name);
    mkCase(mode.inst, mode.project, "SCOPED-1");
    const plan = await made(mode, { environmentId: env.id, scope: { caseKeys: ["SCOPED-1"], folders: [] } });
    assert.deepEqual([plan.environmentName, plan.environmentDeleted], ["Gone " + mode.name, false]);
    deleteEnvironment(mode.inst.db, env.id);
    for (const reply of [await read(mode, plan.id), { json: ((await mode.inst.call("GET", `/projects/${mode.project}/plans`, withCookie(mode))).json as Json[]).find((item) => item.id === plan.id) }])
      assert.deepEqual([reply.json.environmentId, reply.json.environmentName, reply.json.environmentDeleted], [env.id, "Gone " + mode.name, true], mode.name);
    // The form sends everything again, so the deleted environment and a scope key deleted later must not be refused (a save only validates what changed).
    const scoped = mkCase(mode.inst, mode.project, "LATER-1");
    const second = (await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: ["SCOPED-1", "LATER-1"], folders: [] } })).json;
    assert.equal(second.editCount, 1, JSON.stringify(second));
    deleteCase(mode.inst.db, scoped.id);
    const resent = await patch(mode, plan.id, { editCount: 1, name: "Renamed " + mode.name, description: "d", scope: second.scope, environmentId: env.id, startDate: null, endDate: null, exitRuleVersion: null });
    assert.equal(resent.status, 200, JSON.stringify(resent.json));
    assert.deepEqual([resent.json.environmentDeleted, resent.json.environmentName, resent.json.scope.caseKeys], [true, "Gone " + mode.name, ["LATER-1", "SCOPED-1"]]);
    // A different deleted environment cannot be named: it no longer exists.
    refused(await patch(mode, plan.id, { editCount: 2, environmentId: DAY }), 400, "invalid", "environmentId", mode.name);
    // Clearing the field works.
    const cleared = await patch(mode, plan.id, { editCount: 2, environmentId: null });
    assert.deepEqual([cleared.status, cleared.json.environmentId, cleared.json.environmentDeleted, cleared.json.environmentName], [200, null, false, null], mode.name);
  }
});

// ---------- plan names and text ----------

test("the existing name rules still hold on create and a save: required, 80 characters, unique within the project; description 1000", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode, { name: "x".repeat(80) });
    refused(await create(mode, { name: "" }), 400, "required", "name", mode.name);
    refused(await create(mode, { name: "x".repeat(81) }), 400, "too-long", "name", mode.name);
    refused(await create(mode, { name: "x".repeat(80) }), 400, "taken", "name", mode.name);
    refused(await create(mode, { description: "d".repeat(1001) }), 400, "too-long", "description", mode.name);
    const other = await made(mode);
    refused(await patch(mode, other.id, { editCount: 0, name: "x".repeat(80) }), 400, "taken", "name", mode.name + " save onto an existing name");
    refused(await patch(mode, other.id, { editCount: 0, name: "" }), 400, "required", "name", mode.name);
    refused(await patch(mode, other.id, { editCount: 0, name: "y".repeat(81) }), 400, "too-long", "name", mode.name);
    refused(await patch(mode, other.id, { editCount: 0, description: "d".repeat(1001) }), 400, "too-long", "description", mode.name);
    assert.equal((await patch(mode, plan.id, { editCount: 0, name: plan.name })).status, 200, mode.name + ": its own name is not taken");
    assert.equal((await read(mode, other.id)).json.editCount, 0);
  }
});

// ---------- audit ----------

test("a save writes one plan.update audit row naming the project and no free text; create keeps its plan.create row", async () => {
  for (const mode of await modes()) {
    const plan = await made(mode);
    const secret = "Secret plan text " + mode.name;
    const before = auditRows(mode.inst.db, "plan.update").length;
    assert.equal((await patch(mode, plan.id, { editCount: 0, name: secret, description: secret })).status, 200);
    refused(await patch(mode, plan.id, { editCount: 0, name: "stale " + mode.name }), 409, "plan-changed", undefined, mode.name);
    refused(await patch(mode, plan.id, { editCount: 1, endDate: "2026-02-30" }), 400, "invalid", "endDate", mode.name);
    const rows = auditRows(mode.inst.db, "plan.update").slice(before);
    assert.equal(rows.length, 1, mode.name + ": only the successful save is audited");
    assert.deepEqual([rows[0]!.target, rows[0]!.detail, rows[0]!.project_id], [plan.id, { projectId: mode.project }, mode.project], mode.name);
    assert.ok(!JSON.stringify(rows[0]).includes("Secret"), "no name or description in the row");
    if (mode.cookie) assert.deepEqual([rows[0]!.actor_kind, rows[0]!.actor_name], ["account", "lena"]);
    else assert.equal(rows[0]!.actor_kind, "local");
    assert.ok(auditRows(mode.inst.db, "plan.create").some((row) => row.target === plan.id && row.detail.projectId === mode.project), "plan.create stays");
  }
});

// ---------- access (hosted) ----------

test("AC51: a role without manual.execute, an external account and a non-member cannot save plan fields; a Lead and a Member can", async () => {
  const body = { editCount: 0, description: "from the test", scope: { caseKeys: [], folders: ["F"] } };
  const plan = (await hosted.call("POST", `/projects/${permProject}/plans`, { cookie: cookies.lena, json: { name: unique("Perm") } })).json;
  const before = (await hosted.call("GET", `/plans/${plan.id}`, { cookie: cookies.lena })).json;
  const anonymous = await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: "", json: body });
  refused(anonymous, 401, "login-required", undefined, "no session");
  refused(await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.wanda, json: body }), 403, "forbidden", undefined, "role without manual.execute");
  refused(await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.client, json: body }), 403, "forbidden", undefined, "external viewer");
  refused(await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.nora, json: body }), 404, "not-found", undefined, "non-member");
  assert.deepEqual((await hosted.call("GET", `/plans/${plan.id}`, { cookie: cookies.lena })).json, before, "nothing stored by a refused save");
  assert.equal(auditRows(hosted.db, "plan.update").filter((row) => row.target === plan.id).length, 0, "no audit row for a refused save");
  const member = await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.mia, json: body });
  assert.deepEqual([member.status, member.json.editCount, member.json.scope.folders], [200, 1, ["F"]], JSON.stringify(member.json));
  const lead = await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.lena, json: { editCount: 1, name: "Led " + counter } });
  assert.equal(lead.status, 200, JSON.stringify(lead.json));
  // A refused role is refused before the body is read: an invalid body from the role without permission is 403, not 400.
  refused(await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.wanda, json: { editCount: "x" } }), 403, "forbidden", undefined, "403 before validation");
  refused(await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.nora, json: { editCount: "x" } }), 404, "not-found", undefined, "404 before validation");
});

test("AC51: the reads stay open to every member, an external account included; a non-member gets 404 and a missing plan 404", async () => {
  const plan = (await hosted.call("POST", `/projects/${permProject}/plans`, { cookie: cookies.lena, json: { name: unique("Reads"), scope: { caseKeys: [], folders: ["F"] } } })).json;
  for (const who of ["lena", "mia", "wanda", "client"]) {
    const one = await hosted.call("GET", `/plans/${plan.id}`, { cookie: cookies[who] });
    assert.deepEqual([who, one.status, one.json.id, Object.keys(one.json).sort()], [who, 200, plan.id, PLAN_KEYS]);
    const list = await hosted.call("GET", `/projects/${permProject}/plans`, { cookie: cookies[who] });
    assert.deepEqual([who, list.status, (list.json as Json[]).some((item) => item.id === plan.id)], [who, 200, true]);
  }
  refused(await hosted.call("GET", `/plans/${plan.id}`, { cookie: cookies.nora }), 404, "not-found", undefined, "non-member get");
  refused(await hosted.call("GET", `/projects/${permProject}/plans`, { cookie: cookies.nora }), 404, "not-found", undefined, "non-member list");
  refused(await hosted.call("GET", `/plans/${plan.id}`, { cookie: "" }), 401, "login-required", undefined, "no session");
  refused(await hosted.call("GET", `/plans/${DAY}`, { cookie: cookies.lena }), 404, "not-found", undefined, "no such plan");
  refused(await hosted.call("PATCH", `/plans/${DAY}`, { cookie: cookies.lena, json: { editCount: 0 } }), 404, "not-found", undefined, "no such plan, save");
  // A plan of another project is hidden from a member of this one.
  const foreign = (await hosted.call("POST", `/projects/${otherProject}/plans`, { cookie: cookies.nora, json: { name: unique("Foreign") } })).json;
  refused(await hosted.call("GET", `/plans/${foreign.id}`, { cookie: cookies.lena }), 404, "not-found", undefined, "other project's plan, get");
  refused(await hosted.call("PATCH", `/plans/${foreign.id}`, { cookie: cookies.lena, json: { editCount: 0, description: "x" } }), 404, "not-found", undefined, "other project's plan, save");
  assert.equal((await hosted.call("GET", `/plans/${foreign.id}`, { cookie: cookies.nora })).json.editCount, 0);
});

test("AC51: scope keys and environments resolve inside the plan's own project only, in hosted mode", async () => {
  mkCase(hosted, otherProject, "FOREIGN-" + ++counter);
  const foreignKey = (hosted.db.prepare("SELECT key FROM cases WHERE project_id = ? ORDER BY created_at DESC LIMIT 1").get(otherProject) as { key: string }).key;
  const foreignEnv = mkEnv(hosted, otherProject);
  const plan = (await hosted.call("POST", `/projects/${permProject}/plans`, { cookie: cookies.mia, json: { name: unique("Isolated") } })).json;
  refused(await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.mia, json: { editCount: 0, scope: { caseKeys: [foreignKey], folders: [] } } }), 400, "unknown-case", "scope");
  refused(await hosted.call("PATCH", `/plans/${plan.id}`, { cookie: cookies.mia, json: { editCount: 0, environmentId: foreignEnv.id } }), 400, "invalid", "environmentId");
  refused(await hosted.call("POST", `/projects/${permProject}/plans`, { cookie: cookies.mia, json: { name: unique("Isolated"), environmentId: foreignEnv.id } }), 400, "invalid", "environmentId");
});

test("AC51: creating a plan keeps its rule: a role without manual.execute, an external account and a non-member are refused", async () => {
  for (const [who, status] of [["wanda", 403], ["client", 403], ["nora", 404]] as const) {
    const reply = await hosted.call("POST", `/projects/${permProject}/plans`, { cookie: cookies[who], json: { name: unique("Refused") } });
    assert.equal(reply.status, status, who);
  }
});

// ---------- local mode ----------

test("local mode: the same shapes with no permission check, and an unknown plan or malformed body is answered like hosted", async () => {
  const project = await newProject(local);
  const plan = (await local.call("POST", `/projects/${project}/plans`, { json: { name: unique("Local") } })).json;
  assert.deepEqual(Object.keys(plan).sort(), PLAN_KEYS);
  refused(await local.call("GET", `/plans/${DAY}`), 404, "not-found");
  refused(await local.call("PATCH", `/plans/${DAY}`, { json: { editCount: 0 } }), 404, "not-found");
  refused(await local.call("PATCH", `/plans/${plan.id}`, { json: { editCount: 0, name: 7 } }), 400, "required", "name");
  assert.equal((await local.call("PATCH", `/plans/${plan.id}`, { json: { editCount: 0, description: "ok" } })).status, 200);
  // The plan is read through the project list too, and an old-shaped request (name and description only) still works.
  const old = await local.call("POST", `/projects/${project}/plans`, { json: { name: unique("Old shape"), description: "Scope text" } });
  assert.deepEqual([old.status, old.json.description, old.json.scope], [201, "Scope text", { caseKeys: [], folders: [] }]);
});

// ---------- scope entries and the order of checks ----------

test("AC6: scope keys and folders are trimmed; an empty key, a key over 60 characters or a control character is 400 invalid on scope, not unknown-case", async () => {
  for (const mode of await modes()) {
    mkCase(mode.inst, mode.project, "TRIM-1");
    const plan = await made(mode);
    const trimmed = await patch(mode, plan.id, { editCount: 0, scope: { caseKeys: ["  TRIM-1  ", "TRIM-1"], folders: ["  Checkout ", "Checkout"] } });
    assert.equal(trimmed.status, 200, JSON.stringify(trimmed.json));
    assert.deepEqual(trimmed.json.scope, { caseKeys: ["TRIM-1"], folders: ["Checkout"] }, mode.name);
    for (const key of ["", "   ", "K".repeat(61), "TRIM\u00071", "TRIM\n1"])
      refused(await patch(mode, plan.id, { editCount: 1, scope: { caseKeys: [key], folders: [] } }), 400, "invalid", "scope", `${mode.name} ${JSON.stringify(key)}`);
    assert.equal((await read(mode, plan.id)).json.editCount, 1, "nothing counted");
  }
});

test("a bad edit counter is 400 before a missing plan is 404, and a stale counter with an otherwise invalid body is 400, not 409", async () => {
  for (const mode of await modes()) {
    // Hosted answers 404 for an unknown plan before the handler runs (the access check cannot find its project); local reaches the handler.
    if (!mode.cookie) refused(await patch(mode, DAY, { editCount: "x" }), 400, "invalid", "editCount", mode.name + " unknown plan, bad counter");
    refused(await patch(mode, DAY, { editCount: 0 }), 404, "not-found", undefined, mode.name + " unknown plan");
    const plan = await made(mode);
    assert.equal((await patch(mode, plan.id, { editCount: 0, description: "one" })).status, 200);
    refused(await patch(mode, plan.id, { editCount: 0, startDate: "2026-02-30" }), 400, "invalid", "startDate", mode.name + " stale and invalid");
    refused(await patch(mode, plan.id, { editCount: 0, description: "two" }), 409, "plan-changed", undefined, mode.name + " stale and valid");
  }
});

test("AC13: re-sending the same environment id keeps what is stored; the read shows the live name while the environment exists", async () => {
  for (const mode of await modes()) {
    const env = mkEnv(mode.inst, mode.project, "Live " + mode.name);
    const plan = await made(mode, { environmentId: env.id });
    updateEnvironment(mode.inst.db, env.id, { name: "Renamed " + mode.name });
    const resent = await patch(mode, plan.id, { editCount: 0, environmentId: env.id, description: "x" });
    assert.deepEqual([resent.status, resent.json.environmentName, resent.json.environmentDeleted], [200, "Renamed " + mode.name, false], mode.name);
    // The name saved at creation stays the fallback once the environment is gone.
    deleteEnvironment(mode.inst.db, env.id);
    assert.deepEqual([(await read(mode, plan.id)).json.environmentName], ["Live " + mode.name], mode.name + ": the saved name, not the renamed one");
  }
});
