// TB-075c (ADR 0060): the go/no-go decision of a release plan, the live readiness it is made from, and the release readiness report
// for a chosen plan. One local and one hosted server in this process; every decision, readiness read and export goes through HTTP,
// projects, cases, suites, runs, environments, rules and quarantine are seeded with the core functions on the server's own database.
// No sleeps.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { bootstrapAdmin, createCase, createEnvironment, createRun, createSuite, deleteEnvironment, type Db, ingestResults, openDb, prepareDataDir, saveGateRules, saveResults, setMember, setQuarantine, setTesterName } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { buildReportData } from "./report-data.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  json: Json;
  text: string;
  body: Buffer;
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
  /** The person a record names: the tester name locally, the account's username (not its display name) when hosted. */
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
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString("utf8");
          const isJson = String(res.headers["content-type"] ?? "").includes("json");
          done({ status: res.statusCode ?? 0, json: text && isJson ? JSON.parse(text) : null, text: isJson ? text : text.length < 4_000_000 && /text|html/.test(String(res.headers["content-type"] ?? "")) ? text : "", body: buffer, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! });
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

/** One file out of a zip (DOCX), through the central directory. */
function unzip(zip: Buffer, name: string): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const skip = nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    if (zip.toString("utf8", at + 46, at + 46 + nameLength) === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    }
    at += 46 + skip;
  }
  throw new Error("not in zip: " + name);
}

const RULES = (maxFailed: number) => ({ maxFailed, minPassRate: null, maxFlaky: null, requireEnvironment: false });
const STEPS = [{ action: "a", expected: "b" }];
const GONE = "00000000-0000-4000-8000-000000000000";
const TESTER = "Tess Tester";
const REASON = "Release approved by the product owner";
// Usernames that are a substring of nothing else the API says, so "no name in the answer" cannot pass by accident.
const LEAD = "zelda.lead";
const MEMBER = "milo.member";
const DECIDER = "gary.gatekeeper";
const RESULT = (caseId: string, status: "passed" | "failed") => ({ caseId, title: caseId, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: status === "failed" ? "assertion-failed" : null, message: null });
const PASS = () => [RESULT("P1", "passed")];
const FAIL = () => [RESULT("F1", "failed"), RESULT("P1", "passed")];

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};
let otherProject = "";

const unique = (label: string) => `${label} ${++counter}`;
const newProject = async (inst: Instance, cookie?: string) => (await inst.call("POST", "/projects", { ...(cookie ? { cookie } : {}), json: { name: unique("Decision"), ...(cookie ? { lead: "admin" } : {}) } })).json.id as string;
const mkCase = (inst: Instance, project: string, key: string, over: Record<string, unknown> = {}) => createCase(inst.db, project, { key, title: "Title " + key, steps: STEPS, ...over });
const mkEnv = (inst: Instance, project: string, name = unique("Env")) => createEnvironment(inst.db, project, { name, baseUrl: "http://localhost:3000" });
const mkSuite = (inst: Instance, project: string, name = unique("Suite")) => createSuite(inst.db, project, { name, kind: "playwright" });
/** A finished run of the suite in the environment (by name), stored with its results. */
const ran = (inst: Instance, project: string, suite: { id: string }, env: { name: string } | null, results: Array<ReturnType<typeof RESULT>>) =>
  ingestResults(inst.db, project, { label: unique("Run"), suiteId: suite.id, ...(env ? { environment: env.name } : {}), results }).id;
const auditRows = (db: Db, action: string) =>
  (db.prepare("SELECT target, detail, actor_kind, actor_name, project_id FROM audit_log WHERE action = ? ORDER BY id").all(action) as Array<Record<string, string | null>>).map((row) => ({
    target: row.target,
    actor_kind: row.actor_kind,
    actor_name: row.actor_name,
    project_id: row.project_id,
    detail: JSON.parse(row.detail!) as Record<string, unknown>,
  }));
const count = (db: Db, sql: string, ...values: string[]) => (db.prepare(sql).get(...values) as { n: number }).n;
const storedDecisions = (db: Db, plan: string) => count(db, "SELECT COUNT(*) AS n FROM plan_decisions WHERE plan_id = ?", plan);
const stored = (db: Db, plan: string) => JSON.stringify(db.prepare("SELECT * FROM plan_decisions WHERE plan_id = ?").all(plan));

const PLAN_KEYS = [
  "baseline", "createdAt", "currentRuleVersion", "decision", "description", "editCount", "endDate", "environmentDeleted", "environmentId", "environmentName",
  "exitCriteria", "exitRuleVersion", "id", "name", "projectId", "revisionOf", "scope", "startDate",
];
const DECISION_KEYS = ["at", "byName", "currentRuleVersion", "cycles", "decision", "environmentName", "evaluations", "gatePassed", "reason", "ruleVersion"];
const EVALUATION_KEYS = ["checks", "decision", "override", "quarantined", "ruleVersion", "runId", "source", "suite", "suiteId", "target", "total"];
const READINESS_KEYS = ["currentRuleVersion", "cycles", "environmentName", "evaluations", "fingerprint", "gatePassed", "ruleVersion", "startDate"];
const CYCLE_KEYS = ["counts", "cycleId", "name", "status"];

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-075c-decision-"));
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
  // Display names differ from the usernames: a record names the username (as a gate override does).
  for (const body of [
    { username: LEAD, name: "Zelda Display", password: PASSWORD },
    { username: MEMBER, name: "Milo Display", password: PASSWORD },
    { username: "wanda.writer", name: "Wanda Display", password: PASSWORD },
    { username: DECIDER, name: "Gary Display", password: PASSWORD },
    { username: "nora.other", name: "Nora Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ]) {
    const made = await hosted.call("POST", "/users", { cookie: cookies.admin, json: body });
    assert.equal(made.status, 201, body.username);
  }
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  // A role with manual.execute and no quarantine.manage, and one with quarantine.manage and nothing else.
  for (const [name, permissions] of [["Releasers", ["cases.write", "manual.execute"]], ["Gatekeepers", ["quarantine.manage"]]] as const) {
    const made = await hosted.call("POST", "/roles", { cookie: cookies.admin, json: { name, permissions } });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    cookies["role:" + name] = made.json.id;
  }
  otherProject = await newProject(hosted, cookies.admin);
  setMember(hosted.db, otherProject, { username: "nora.other", roleId: "lead" });
  for (const username of [LEAD, MEMBER, "wanda.writer", DECIDER, "nora.other", "client"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

/** A fresh project in each mode; hosted acts as the project's Lead and everyone else is a member of it. */
const hostedProject = async () => {
  const fresh = await newProject(hosted, cookies.admin);
  for (const [username, roleId] of [[LEAD, "lead"], [MEMBER, "member"], ["wanda.writer", cookies["role:Releasers"]!], [DECIDER, cookies["role:Gatekeepers"]!], ["client", "viewer"]] as const) setMember(hosted.db, fresh, { username, roleId });
  return fresh;
};
const modes = async (): Promise<Mode[]> => [
  { name: "local", inst: local, cookie: undefined, project: await newProject(local), person: TESTER },
  { name: "hosted lead", inst: hosted, cookie: cookies[LEAD], project: await hostedProject(), person: LEAD },
];
/** Another project in the same mode: readiness reads every suite of the project, so a scenario that needs its own suites takes a project of its own. */
const again = async (mode: Mode): Promise<Mode> => ({ ...mode, project: mode.cookie ? await hostedProject() : await newProject(mode.inst) });
const withCookie = (mode: { cookie: string | undefined }, json?: unknown) => ({ ...(mode.cookie ? { cookie: mode.cookie } : {}), ...(json !== undefined ? { json } : {}) });
const as = (who: string, json?: unknown) => ({ cookie: who === "" ? "" : cookies[who]!, ...(json !== undefined ? { json } : {}) });
const refused = (reply: Reply, status: number, error: string, field?: string, label = "") =>
  assert.deepEqual([reply.status, reply.json?.error, reply.json?.field], [status, error, field], label + " " + JSON.stringify(reply.json));

const readPlan = (mode: Mode, id: string) => mode.inst.call("GET", `/plans/${id}`, withCookie(mode));
const readiness = (mode: Mode, id: string) => mode.inst.call("GET", `/plans/${id}/readiness`, withCookie(mode));
const decide = (mode: Mode, id: string, body: unknown) => mode.inst.call("POST", `/plans/${id}/decision`, withCookie(mode, body));
const newCycle = (mode: Mode, body: Record<string, unknown>) => mode.inst.call("POST", `/projects/${mode.project}/cycles`, withCookie(mode, { name: unique("Cycle"), ...body }));
const saveResult = (mode: Mode, cycle: string, caseId: string, status: string) => mode.inst.call("POST", `/cycles/${cycle}/results`, withCookie(mode, { results: [{ caseId, status }] }));
const closeCycle = (mode: Mode, cycle: string) => mode.inst.call("POST", `/cycles/${cycle}/close`, withCookie(mode, {}));
const override = (mode: Mode, run: string) => mode.inst.call("POST", `/runs/${run}/gate/override`, withCookie(mode, { reason: "Accepted for the release by the owner" }));

interface Rel {
  mode: Mode;
  plan: Json;
  env: { id: string; name: string } | null;
  cases: Array<{ id: string; key: string }>;
  suites: Array<{ id: string; name: string }>;
}
/** A plan with three scoped cases, an environment and `suites` suites; frozen unless told otherwise. No run yet. */
const rel = async (mode: Mode, o: { suites?: number; freeze?: boolean; env?: boolean; plan?: Record<string, unknown>; as?: string } = {}): Promise<Rel> => {
  const tag = ++counter;
  const cases = [1, 2, 3].map((n) => mkCase(mode.inst, mode.project, `R${tag}-${n}`));
  const env = o.env === false ? null : mkEnv(mode.inst, mode.project);
  const created = await mode.inst.call("POST", `/projects/${mode.project}/plans`, withCookie(mode, { name: unique("Release"), scope: { caseKeys: cases.map((item) => item.key), folders: [] }, ...(env ? { environmentId: env.id } : {}), ...o.plan }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  if (o.freeze !== false) {
    const frozen = await mode.inst.call("POST", `/plans/${created.json.id}/baseline`, o.as ? as(o.as, {}) : withCookie(mode, {}));
    assert.equal(frozen.status, 201, JSON.stringify(frozen.json));
  }
  return { mode, plan: created.json, env, cases, suites: Array.from({ length: o.suites ?? 1 }, () => mkSuite(mode.inst, mode.project)) };
};
/** Reads the readiness and records the decision with its fingerprint, as the dialog does. */
const record = async (r: Rel, decision: "go" | "no-go" = "go", reason = REASON) => {
  const ready = (await readiness(r.mode, r.plan.id)).json;
  const reply = await decide(r.mode, r.plan.id, { decision, reason, fingerprint: ready.fingerprint });
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  return reply.json as Json;
};
const evaluationOf = (plan: Json, suite: string) => (plan.decision.evaluations as Json[]).find((item) => item.suite === suite)!;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

// ---------- AC34, AC50a, AC50b: what a decision stores ----------

test("AC34, AC50a, AC50b: a go on a frozen plan with two suites that ran in its environment stores decision, reason, time, the person and, per suite, run id, rule version, checks and decision", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode, { suites: 2 });
    const [a, b] = r.suites as [{ id: string; name: string }, { id: string; name: string }];
    const runA = ran(mode.inst, mode.project, a, r.env, PASS());
    const runB = ran(mode.inst, mode.project, b, r.env, PASS());
    const ready = await readiness(mode, r.plan.id);
    assert.equal(ready.status, 200, JSON.stringify(ready.json));
    assert.deepEqual(Object.keys(ready.json).sort(), READINESS_KEYS, mode.name);
    assert.deepEqual([ready.json.gatePassed, ready.json.ruleVersion, ready.json.currentRuleVersion, ready.json.environmentName, ready.json.startDate], [true, 0, 0, r.env!.name, null], mode.name);
    assert.match(ready.json.fingerprint, /^[0-9a-f]{64}$/, "a sha256");
    const before = Date.now();
    const reply = await decide(mode, r.plan.id, { decision: "go", reason: "Twelve chars", fingerprint: ready.json.fingerprint });
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
    assert.deepEqual(Object.keys(reply.json).sort(), PLAN_KEYS, mode.name);
    const decision = reply.json.decision;
    assert.deepEqual(Object.keys(decision).sort(), DECISION_KEYS, mode.name);
    assert.deepEqual([decision.decision, decision.reason, decision.byName, decision.gatePassed, decision.ruleVersion, decision.currentRuleVersion, decision.environmentName], ["go", "Twelve chars", mode.person, true, 0, 0, r.env!.name], mode.name + " (50a local: the tester name, 50b hosted: the username)");
    assert.ok(Date.parse(decision.at) >= before - 5_000 && Date.parse(decision.at) <= Date.now() + 5_000, "at is now");
    assert.equal(decision.evaluations.length, 2);
    for (const [suite, run] of [[a, runA], [b, runB]] as const) {
      const evaluation = evaluationOf(reply.json, suite.name);
      assert.deepEqual(Object.keys(evaluation).sort(), EVALUATION_KEYS, mode.name);
      assert.deepEqual([evaluation.suiteId, evaluation.runId, evaluation.ruleVersion, evaluation.decision, evaluation.override, evaluation.quarantined], [suite.id, run, 0, "passed", null, []], mode.name);
      assert.deepEqual(evaluation.checks.map((check: Json) => [check.rule, check.met]), [["maxFailed", true], ["minPassRate", true], ["maxFlaky", true], ["requireEnvironment", true]], mode.name);
    }
    assert.deepEqual(decision.cycles, [], "a plan with no cycle");
    // It reads back the same in the single read and the list, and one row is stored.
    assert.deepEqual((await readPlan(mode, r.plan.id)).json, reply.json, mode.name);
    assert.deepEqual((((await mode.inst.call("GET", `/projects/${mode.project}/plans`, withCookie(mode))).json as Json[]).find((item) => item.id === r.plan.id)).decision, decision, mode.name + " list");
    assert.equal(storedDecisions(mode.inst.db, r.plan.id), 1);
    // The plan before: no decision.
    assert.equal((await readPlan(mode, (await rel(mode)).plan.id)).json.decision, null);
  }
});

test("gatePassed is derived: every suite passed reads true; a failed, an overridden or a no-run suite reads false; a project with no suite reads true", async () => {
  for (const mode of await modes()) {
    const none = await rel(mode, { suites: 0 });
    const empty = (await readiness(mode, none.plan.id)).json;
    assert.deepEqual([empty.gatePassed, empty.evaluations], [true, []], mode.name + " no suites");
    const r = await rel(mode, { suites: 4 });
    const [passed, failed, overridden, norun] = r.suites as Array<{ id: string; name: string }>;
    ran(mode.inst, mode.project, passed!, r.env, PASS());
    ran(mode.inst, mode.project, failed!, r.env, FAIL());
    assert.equal((await override(mode, ran(mode.inst, mode.project, overridden!, r.env, FAIL()))).status, 201);
    const classes = (await readiness(mode, r.plan.id)).json;
    const byName = new Map((classes.evaluations as Json[]).map((item) => [item.suite, item.decision]));
    assert.deepEqual([byName.get(passed!.name), byName.get(failed!.name), byName.get(overridden!.name), byName.get(norun!.name)], ["passed", "failed", "overridden", "no-run"], mode.name);
    assert.equal(classes.gatePassed, false);
  }
});

test("readiness is live and works before a freeze and for a plan with no environment (every suite no-run); an unknown plan is 404", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode, { freeze: false, env: false, suites: 2 });
    ran(mode.inst, mode.project, r.suites[0]!, null, PASS());
    const view = await readiness(mode, r.plan.id);
    assert.equal(view.status, 200, JSON.stringify(view.json));
    assert.deepEqual([view.json.environmentName, view.json.gatePassed, (view.json.evaluations as Json[]).map((item) => [item.decision, item.runId, item.checks]).sort()], [null, false, [["no-run", null, []], ["no-run", null, []]]], mode.name);
    refused(await readiness(mode, GONE), 404, "not-found", undefined, mode.name);
    // A decided plan still reads live: after the decision a newer failing run shows in readiness and not in the record.
    const done = await rel(await again(mode), { suites: 1 });
    ran(done.mode.inst, done.mode.project, done.suites[0]!, done.env, PASS());
    const decided = await record(done);
    ran(done.mode.inst, done.mode.project, done.suites[0]!, done.env, FAIL());
    const live = (await readiness(mode, done.plan.id)).json;
    assert.deepEqual([live.gatePassed, live.evaluations[0].decision, (await readPlan(mode, done.plan.id)).json.decision.evaluations[0].decision, decided.decision.gatePassed], [false, "failed", "passed", true], mode.name);
  }
});

// ---------- AC35: the pinned rule version ----------

test("AC35: a plan pinned to rule version 2 while the project is at 4 freezes every evaluation at version 2; an unpinned plan uses the current rules; the record keeps both versions", async () => {
  for (const mode of await modes()) {
    for (const [version, maxFailed] of [[0, 3], [1, 1], [2, 1], [3, 0]] as const) saveGateRules(mode.inst.db, mode.project, { baseVersion: version, rules: RULES(maxFailed), note: "v" + (version + 1) });
    const pinned = await rel(mode, { plan: { exitRuleVersion: 2 } });
    const loose = { ...(await rel(mode, { suites: 0 })), suites: pinned.suites }; // one suite, each plan with its own environment
    // The project is at 4. v2 allows one failure; v4 allows none. One failing case in each run.
    for (const item of [pinned, loose]) ran(mode.inst, mode.project, item.suites[0]!, item.env, FAIL());
    const view = (await readiness(mode, pinned.plan.id)).json;
    assert.deepEqual([view.ruleVersion, view.currentRuleVersion, view.evaluations[0].ruleVersion, view.evaluations[0].decision, view.evaluations[0].checks[0].limit], [2, 4, 2, "passed", 1], mode.name + " pinned readiness");
    const decided = await record(pinned);
    assert.deepEqual([decided.decision.ruleVersion, decided.decision.currentRuleVersion, decided.currentRuleVersion, decided.exitCriteria.version, decided.decision.evaluations.map((item: Json) => item.ruleVersion)], [2, 4, 4, 2, [2]], mode.name);
    assert.equal(decided.decision.gatePassed, true, "passes at v2; it would fail at v4");
    // The unpinned plan's evaluation uses the project's current version (4), where the same failure blocks.
    const current = (await readiness(mode, loose.plan.id)).json;
    assert.deepEqual([current.ruleVersion, current.evaluations[0].decision], [4, "failed"], mode.name);
    const recorded = await record(loose, "no-go");
    assert.deepEqual([recorded.decision.ruleVersion, recorded.decision.evaluations[0].ruleVersion], [4, 4], mode.name);
    // Later rules change nothing that was frozen.
    saveGateRules(mode.inst.db, mode.project, { baseVersion: 4, rules: RULES(9), note: "v5" });
    const after = (await readPlan(mode, pinned.plan.id)).json;
    assert.deepEqual([after.decision.ruleVersion, after.decision.currentRuleVersion, after.currentRuleVersion, after.decision.evaluations[0].decision], [2, 4, 5, "passed"], mode.name);
    assert.equal((await readPlan(mode, loose.plan.id)).json.decision.evaluations[0].decision, "failed", "the frozen failure stays failed under rules that would pass it now");
  }
});

// ---------- AC36, AC37, AC38: override, cycles ----------

test("AC36: a run with a gate override freezes the override's reason, who and the evaluation it overrode; the gate counts as not passed", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    const run = ran(mode.inst, mode.project, r.suites[0]!, r.env, [RESULT("F1", "failed"), RESULT("F2", "failed"), RESULT("P1", "passed")]);
    assert.equal((await override(mode, run)).status, 201);
    const decided = await record(r);
    const evaluation = evaluationOf(decided, r.suites[0]!.name);
    assert.deepEqual([evaluation.decision, evaluation.runId, decided.decision.gatePassed], ["overridden", run, false], mode.name);
    assert.deepEqual([evaluation.override.reason, evaluation.override.byName, typeof evaluation.override.at], ["Accepted for the release by the owner", mode.person, "string"], mode.name);
    assert.deepEqual(Object.keys(evaluation.override).sort(), ["at", "byName", "evaluation", "reason"], mode.name);
    assert.deepEqual(Object.keys(evaluation.override.evaluation).sort(), ["checks", "quarantined", "ruleVersion"], mode.name);
    assert.deepEqual([evaluation.override.evaluation.ruleVersion, evaluation.override.evaluation.checks[0].actual, evaluation.override.evaluation.checks[0].met], [0, 2, false], "the checks it overrode");
    assert.deepEqual(evaluation.checks.map((check: Json) => [check.rule, check.met]), [["maxFailed", false], ["minPassRate", true], ["maxFlaky", true], ["requireEnvironment", true]], "the live checks at the decision are the failed ones");
  }
});

test("AC36: at a laxer pinned version an overridden run can read passed and still carries its override; a run that still fails at the pinned version reads overridden", async () => {
  for (const mode of await modes()) {
    saveGateRules(mode.inst.db, mode.project, { baseVersion: 0, rules: RULES(5), note: "laxer" }); // v1
    saveGateRules(mode.inst.db, mode.project, { baseVersion: 1, rules: RULES(0), note: "strict" }); // v2, the project is at 2
    const r = await rel(mode, { suites: 2, plan: { exitRuleVersion: 1 } });
    const [lax, hard] = r.suites as [{ id: string; name: string }, { id: string; name: string }];
    const two = ran(mode.inst, mode.project, lax, r.env, [RESULT("F1", "failed"), RESULT("F2", "failed"), RESULT("P1", "passed")]);
    const six = ran(mode.inst, mode.project, hard, r.env, [..."123456"].map((n) => RESULT("H" + n, "failed")));
    for (const run of [two, six]) assert.equal((await override(mode, run)).status, 201, "both fail under the current rules, so both can be overridden");
    const view = (await readiness(mode, r.plan.id)).json;
    assert.deepEqual([view.ruleVersion, view.currentRuleVersion], [1, 2], mode.name);
    const decided = await record(r);
    const passed = evaluationOf(decided, lax.name);
    assert.deepEqual([passed.decision, passed.ruleVersion, passed.override?.reason, passed.override?.evaluation.ruleVersion], ["passed", 1, "Accepted for the release by the owner", 2], mode.name + ": passes at v1, carries the override of v2");
    const stillFailing = evaluationOf(decided, hard.name);
    assert.deepEqual([stillFailing.decision, stillFailing.ruleVersion, stillFailing.override?.evaluation.ruleVersion], ["overridden", 1, 2], mode.name + ": still failing at v1");
    assert.deepEqual([decided.decision.gatePassed, decided.decision.ruleVersion, decided.decision.currentRuleVersion], [false, 1, 2], mode.name + ": an overridden suite is not a pass");
  }
});

test("AC37, AC38: the record holds each cycle of the plan (name, status, counts) as of the decision and nothing else; later saves leave it unchanged while the cycle itself moves", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
    const first = (await newCycle(mode, { planId: r.plan.id, name: "Cycle one " + counter })).json;
    const second = (await newCycle(mode, { planId: r.plan.id, name: "Cycle two " + counter })).json;
    const other = await rel(mode);
    await newCycle(mode, { planId: other.plan.id, name: "Other plan cycle" });
    await newCycle(mode, { name: "No plan cycle " + counter, caseIds: [r.cases[0]!.id] });
    assert.equal((await saveResult(mode, first.id, r.cases[0]!.id, "passed")).status, 200);
    assert.equal((await saveResult(mode, first.id, r.cases[1]!.id, "failed")).status, 200);
    assert.equal((await saveResult(mode, second.id, r.cases[2]!.id, "blocked")).status, 200);
    assert.equal((await closeCycle(mode, second.id)).status, 200);
    const ready = (await readiness(mode, r.plan.id)).json;
    assert.deepEqual(ready.cycles.map((item: Json) => item.name).sort(), [first.name, second.name].sort(), mode.name + " readiness lists this plan's cycles only");
    const decided = await record(r);
    const snapshot = decided.decision.cycles as Json[];
    assert.equal(snapshot.length, 2, mode.name);
    for (const item of snapshot) assert.deepEqual(Object.keys(item).sort(), CYCLE_KEYS, "no tester or other field");
    const of = (name: string) => snapshot.find((item) => item.name === name)!;
    assert.deepEqual([of(first.name).cycleId, of(first.name).status, of(first.name).counts], [first.id, "open", { untested: 1, passed: 1, failed: 1, blocked: 0, skipped: 0 }], mode.name);
    assert.deepEqual([of(second.name).cycleId, of(second.name).status, of(second.name).counts], [second.id, "closed", { untested: 2, passed: 0, failed: 0, blocked: 1, skipped: 0 }], mode.name);
    // AC38: a tester saves a result in the open cycle of the decided plan.
    const frozen = JSON.stringify(decided.decision.cycles);
    const saved = await saveResult(mode, first.id, r.cases[2]!.id, "passed");
    assert.equal(saved.status, 200, "results can still be saved in an open cycle of a decided plan: " + JSON.stringify(saved.json));
    assert.equal(JSON.stringify((await readPlan(mode, r.plan.id)).json.decision.cycles), frozen, mode.name + ": the stored counts did not move");
    assert.equal((await mode.inst.call("GET", `/cycles/${first.id}`, withCookie(mode))).json.counts.passed, 2, "the cycle itself did");
    assert.equal(((await readiness(mode, r.plan.id)).json.cycles as Json[]).find((item) => item.cycleId === first.id)!.counts.passed, 2, "and the live readiness");
  }
});

// ---------- AC39: quarantine after the decision ----------

test("AC39: freeze, decide, then quarantine the failing case: the live gate of the run reads passed, the decision still holds the failed checks", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    const run = ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    assert.deepEqual([(await mode.inst.call("GET", `/runs/${run}/gate`, withCookie(mode))).json.decision], ["failed"], mode.name + " before");
    const decided = await record(r);
    setQuarantine(mode.inst.db, mode.project, { caseKey: "F1", reason: "Known flake", owner: "QA", days: 7 });
    const live = (await mode.inst.call("GET", `/runs/${run}/gate`, withCookie(mode))).json;
    assert.deepEqual([live.decision, live.passed, live.quarantined], ["passed", true, ["F1"]], mode.name + ": the live gate passes now");
    const record2 = (await readPlan(mode, r.plan.id)).json.decision;
    const frozen = evaluationOf({ decision: record2 }, r.suites[0]!.name);
    assert.deepEqual([frozen.decision, frozen.quarantined, record2.gatePassed], ["failed", [], false], mode.name + ": the decision still holds what it froze");
    assert.deepEqual([frozen.checks[0].rule, frozen.checks[0].actual, frozen.checks[0].met], ["maxFailed", 1, false]);
    assert.deepEqual(record2, decided.decision, "unchanged");
    assert.equal(((await readiness(mode, r.plan.id)).json.evaluations as Json[])[0]!.decision, "passed", "while the live readiness reads the quarantine");
  }
});

// ---------- AC40: which run counts ----------

test("AC40: a suite with no finished full run in the plan's environment since the start day is listed no-run; the newest qualifying run wins; a run without a suite does not count", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode, { suites: 6, plan: { startDate: day(-3) } });
    const [none, otherEnv, running, rerun, old, newest] = r.suites as Array<{ id: string; name: string }>;
    const elsewhere = mkEnv(mode.inst, mode.project);
    ran(mode.inst, mode.project, otherEnv!, elsewhere, PASS());
    createRun(mode.inst.db, { projectId: mode.project, suiteId: running!.id, label: "Running", environmentId: r.env!.id, status: "running" });
    const partial = createRun(mode.inst.db, { projectId: mode.project, suiteId: rerun!.id, label: "Rerun failed", environmentId: r.env!.id, status: "passed", caseFilter: ["F1"] });
    saveResults(mode.inst.db, partial.id, [RESULT("F1", "passed")]);
    const stale = ran(mode.inst, mode.project, old!, r.env, PASS());
    mode.inst.db.prepare("UPDATE runs SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 10 * 86_400_000).toISOString(), stale);
    ran(mode.inst, mode.project, newest!, r.env, FAIL());
    const fresh = ran(mode.inst, mode.project, newest!, r.env, PASS());
    ingestResults(mode.inst.db, mode.project, { label: "No suite", environment: r.env!.name, results: FAIL() }); // not counted
    const view = (await readiness(mode, r.plan.id)).json;
    const by = new Map((view.evaluations as Json[]).map((item) => [item.suite, item]));
    assert.equal(view.evaluations.length, 6, mode.name + ": one evaluation per suite, none for a run without a suite");
    for (const suite of [none, otherEnv, running, rerun, old]) assert.deepEqual([by.get(suite!.name).decision, by.get(suite!.name).runId, by.get(suite!.name).checks, by.get(suite!.name).override], ["no-run", null, [], null], `${mode.name}: ${suite!.name}`);
    assert.deepEqual([by.get(newest!.name).decision, by.get(newest!.name).runId], ["passed", fresh], mode.name + ": the newest run wins");
    const decided = await record(r);
    const { source, target, total, ...listed } = evaluationOf(decided, none!.name);
    assert.deepEqual(listed, { suiteId: none!.id, suite: none!.name, runId: null, ruleVersion: 0, checks: [], quarantined: [], decision: "no-run", override: null }, mode.name + " (40: the suite is listed with no-run)");
    assert.ok(source == null && target == null && total == null, mode.name + ": no run, no source, target or total");
    assert.equal(decided.decision.gatePassed, false, "a suite with no run is not a pass");
  }
});

// ---------- AC41: go despite a failed gate ----------

test("AC41: go on a failed gate is stored (201) with gatePassed false and reads as a go; no-go on a passed gate is stored too", async () => {
  for (const mode of await modes()) {
    const failed = await rel(mode);
    ran(mode.inst, mode.project, failed.suites[0]!, failed.env, FAIL());
    const go = await record(failed, "go");
    assert.deepEqual([go.decision.decision, go.decision.gatePassed, go.decision.evaluations[0].decision], ["go", false, "failed"], mode.name);
    const ok = await rel(await again(mode));
    ran(ok.mode.inst, ok.mode.project, ok.suites[0]!, ok.env, PASS());
    const stop = await record(ok, "no-go");
    assert.deepEqual([stop.decision.decision, stop.decision.gatePassed], ["no-go", true], mode.name);
    // A go with a suite that never ran in the environment is not a pass either.
    const missing = await rel(await again(mode), { suites: 2 });
    ran(missing.mode.inst, missing.mode.project, missing.suites[0]!, missing.env, PASS());
    assert.equal((await record(missing, "go")).decision.gatePassed, false, mode.name);
  }
});

// ---------- AC42, AC43: validation ----------

test("AC42a, AC42b, AC42c, AC43: a reason of 9 or 501 characters or with a control character, a bad decision and a bad fingerprint are 400 with the field and store nothing; 10 and 500 characters and a newline are stored", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
    const bad: Array<[string, unknown, string]> = [
      ["9 characters", { decision: "go", reason: "123456789" }, "reason"],
      ["501 characters", { decision: "go", reason: "x".repeat(501) }, "reason"],
      ["empty", { decision: "go", reason: "" }, "reason"],
      ["missing", { decision: "go" }, "reason"],
      ["not text", { decision: "go", reason: 1234567890123 }, "reason"],
      ["a bell character", { decision: "go", reason: "Shipping now \u0007 as agreed" }, "reason"],
      ["a null character", { decision: "go", reason: "Shipping now \u0000 as agreed" }, "reason"],
      ["an escape character", { decision: "go", reason: "Shipping now \u001b[31m as agreed" }, "reason"],
      ["decision maybe", { decision: "maybe", reason: REASON }, "decision"],
      ["decision upper case", { decision: "GO", reason: REASON }, "decision"],
      ["decision missing", { reason: REASON }, "decision"],
      ["decision not text", { decision: true, reason: REASON }, "decision"],
      ["fingerprint a number", { decision: "go", reason: REASON, fingerprint: 5 }, "fingerprint"],
    ];
    for (const [label, body, field] of bad) {
      refused(await decide(mode, r.plan.id, body), 400, "invalid", field, mode.name + " " + label);
      assert.equal(storedDecisions(mode.inst.db, r.plan.id), 0, mode.name + " " + label + ": nothing stored");
    }
    assert.equal(auditRows(mode.inst.db, "plan.decide").filter((row) => row.target === r.plan.id).length, 0, "no audit row for a refused decision");
    const ten = await decide(mode, r.plan.id, { decision: "go", reason: "1234567890" });
    assert.deepEqual([ten.status, ten.json?.decision?.reason], [201, "1234567890"], mode.name + " 10 characters");
    const other = await rel(mode);
    const five = await decide(mode, other.plan.id, { decision: "no-go", reason: "y".repeat(500) });
    assert.deepEqual([five.status, five.json?.decision?.reason.length], [201, 500], mode.name + " 500 characters");
    const third = await rel(mode);
    const lines = await decide(mode, third.plan.id, { decision: "go", reason: "Line one of the reason\nLine two of the reason" });
    assert.deepEqual([lines.status, lines.json?.decision?.reason], [201, "Line one of the reason\nLine two of the reason"], mode.name + " a newline is allowed");
  }
});

// ---------- AC44a, AC44b, AC44c ----------

test("AC44a: a plan that is not frozen cannot be decided: 409 baseline-missing", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode, { freeze: false });
    refused(await decide(mode, r.plan.id, { decision: "go", reason: REASON }), 409, "baseline-missing", undefined, mode.name);
    assert.equal(storedDecisions(mode.inst.db, r.plan.id), 0);
    refused(await decide(mode, GONE, { decision: "go", reason: REASON }), 404, "not-found", undefined, mode.name + " unknown plan");
  }
});

test("AC44b: a frozen plan that never had an environment cannot be decided: 409 environment-missing", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode, { env: false });
    refused(await decide(mode, r.plan.id, { decision: "go", reason: REASON }), 409, "environment-missing", undefined, mode.name);
    assert.equal(storedDecisions(mode.inst.db, r.plan.id), 0);
  }
});

test("AC44c: a frozen plan whose environment was deleted afterwards is decided (201) and its runs are found by their environment key", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    const run = ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    const name = r.env!.name;
    deleteEnvironment(mode.inst.db, r.env!.id);
    assert.equal(mode.inst.db.prepare("SELECT environment_id FROM runs WHERE id = ?").get(run)?.environment_id, null, "the run lost its environment id and kept its snapshot");
    const gone = (await readPlan(mode, r.plan.id)).json;
    assert.deepEqual([gone.environmentDeleted, gone.environmentName], [true, name], mode.name);
    const view = (await readiness(mode, r.plan.id)).json;
    assert.deepEqual([view.environmentName, view.evaluations[0].runId, view.evaluations[0].decision], [name, run, "failed"], mode.name + " the run is found");
    const decided = await record(r);
    assert.deepEqual([decided.decision.environmentName, evaluationOf(decided, r.suites[0]!.name).runId], [name, run], mode.name);
  }
});

// ---------- AC45, AC46: one decision per plan ----------

test("AC45: a second decision on a decided plan is 409 already-decided and the first record is unchanged", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
    const first = await record(r, "go", "The first decision stands");
    const rows = stored(mode.inst.db, r.plan.id);
    refused(await decide(mode, r.plan.id, { decision: "no-go", reason: "A different second decision" }), 409, "already-decided", undefined, mode.name);
    assert.equal(stored(mode.inst.db, r.plan.id), rows, "the row is unchanged");
    assert.deepEqual((await readPlan(mode, r.plan.id)).json.decision, first.decision, mode.name);
    assert.equal(auditRows(mode.inst.db, "plan.decide").filter((row) => row.target === r.plan.id).length, 1, "one audit row");
  }
});

test("AC46: two decisions sent at the same time (Promise.all on HTTP) give exactly one 201 and one 409, and one row", async () => {
  for (const mode of await modes()) {
    for (let round = 0; round < 3; round += 1) {
      const r = await rel(mode);
      ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
      const replies = await Promise.all([decide(mode, r.plan.id, { decision: "go", reason: "Concurrent go decision" }), decide(mode, r.plan.id, { decision: "no-go", reason: "Concurrent no-go decision" })]);
      assert.deepEqual(replies.map((reply) => reply.status).sort(), [201, 409], `${mode.name} round ${round}: ` + JSON.stringify(replies.map((reply) => reply.json)));
      const loser = replies.find((reply) => reply.status === 409)!;
      assert.equal(loser.json.error, "already-decided");
      const winner = replies.find((reply) => reply.status === 201)!;
      assert.equal(storedDecisions(mode.inst.db, r.plan.id), 1);
      assert.equal((await readPlan(mode, r.plan.id)).json.decision.decision, winner.json.decision.decision, "the stored one is the winner's");
      assert.equal(auditRows(mode.inst.db, "plan.decide").filter((row) => row.target === r.plan.id).length, 1, "one audit row");
    }
  }
});

// ---------- AC47: the fingerprint ----------

test("AC47: a fingerprint that is no longer the live one is 409 evaluation-changed and stores nothing, for each part of what the person saw; unrelated changes and no fingerprint decide", async () => {
  for (const mode of await modes()) {
    const attempt = async (label: string, change: (r: Rel, run: string) => Promise<void> | void, expected: "changed" | "same", over: Parameters<typeof rel>[1] = {}) => {
      const r = await rel(mode, over);
      const run = ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
      const seen = (await readiness(mode, r.plan.id)).json.fingerprint as string;
      assert.equal((await readiness(mode, r.plan.id)).json.fingerprint, seen, label + ": stable while nothing changes");
      await change(r, run);
      const reply = await decide(mode, r.plan.id, { decision: "go", reason: REASON, fingerprint: seen });
      if (expected === "changed") {
        refused(reply, 409, "evaluation-changed", undefined, `${mode.name} ${label}`);
        assert.equal(storedDecisions(mode.inst.db, r.plan.id), 0, label + ": nothing stored");
        assert.equal(auditRows(mode.inst.db, "plan.decide").filter((row) => row.target === r.plan.id).length, 0, label + ": no audit row");
        const fresh = (await readiness(mode, r.plan.id)).json.fingerprint;
        assert.notEqual(fresh, seen, label);
        assert.equal((await decide(mode, r.plan.id, { decision: "go", reason: REASON, fingerprint: fresh })).status, 201, label + ": the fresh fingerprint decides");
      } else assert.equal(reply.status, 201, `${mode.name} ${label}: ${JSON.stringify(reply.json)}`);
    };
    await attempt("a newer run", (r) => void ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS()), "changed");
    await attempt("an override", async (_r, run) => assert.equal((await override(mode, run)).status, 201), "changed");
    await attempt("a quarantine that excuses the failure", (r) => void setQuarantine(mode.inst.db, mode.project, { caseKey: "F1", reason: "Known", owner: "QA", days: 7 }), "changed");
    await attempt("a new project rule version when the plan is not pinned", () => void saveGateRules(mode.inst.db, mode.project, { baseVersion: (mode.inst.db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM gate_rules WHERE project_id = ?").get(mode.project) as { v: number }).v, rules: RULES(0), note: "stricter" }), "changed");
    // Not part of what the person saw: cycle results (the record freezes them anyway) and a rule version the plan is not pinned to.
    await attempt("a saved cycle result", async (r) => {
      const cycle = (await newCycle(mode, { planId: r.plan.id })).json;
      assert.equal((await saveResult(mode, cycle.id, r.cases[0]!.id, "passed")).status, 200);
    }, "same");
    await attempt("a new rule version when the plan is pinned to an older one", () => void saveGateRules(mode.inst.db, mode.project, { baseVersion: (mode.inst.db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM gate_rules WHERE project_id = ?").get(mode.project) as { v: number }).v, rules: RULES(7), note: "later" }), "same", { plan: { exitRuleVersion: 0 } });
    // No fingerprint: nothing to compare, the decision is recorded.
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    assert.equal((await decide(mode, r.plan.id, { decision: "go", reason: REASON })).status, 201, mode.name);
    // A made-up fingerprint is stale too.
    const s = await rel(mode);
    refused(await decide(mode, s.plan.id, { decision: "go", reason: REASON, fingerprint: "not-the-live-one" }), 409, "evaluation-changed", undefined, mode.name);
  }
});

// ---------- 409 order, 400 before 409, permission before state ----------

test("the 409 checks run in order: already-decided, baseline-missing, environment-missing, evaluation-changed; 400 comes before every 409", async () => {
  for (const mode of await modes()) {
    const stale = { decision: "go", reason: REASON, fingerprint: "stale" };
    const unfrozenNoEnv = await rel(mode, { freeze: false, env: false });
    refused(await decide(mode, unfrozenNoEnv.plan.id, stale), 409, "baseline-missing", undefined, mode.name + " no baseline, no environment, stale");
    const frozenNoEnv = await rel(mode, { env: false });
    refused(await decide(mode, frozenNoEnv.plan.id, stale), 409, "environment-missing", undefined, mode.name + " no environment, stale");
    const ready = await rel(mode);
    refused(await decide(mode, ready.plan.id, stale), 409, "evaluation-changed", undefined, mode.name + " stale only");
    assert.equal((await decide(mode, ready.plan.id, { decision: "go", reason: REASON })).status, 201);
    refused(await decide(mode, ready.plan.id, stale), 409, "already-decided", undefined, mode.name + " decided, stale");
    // Decided and frozen without an environment is not possible, so the first check is shown on a plan that has both.
    // 400 before 409: a bad body is refused first whatever the plan's state.
    for (const [label, plan] of [["decided", ready.plan.id], ["unfrozen", unfrozenNoEnv.plan.id], ["no environment", frozenNoEnv.plan.id]] as const) {
      refused(await decide(mode, plan, { decision: "go", reason: "short" }), 400, "invalid", "reason", mode.name + " " + label);
      refused(await decide(mode, plan, { decision: "stop", reason: REASON }), 400, "invalid", "decision", mode.name + " " + label);
    }
    // Decision is validated before reason; both before fingerprint.
    refused(await decide(mode, ready.plan.id, { decision: "stop", reason: "x", fingerprint: 3 }), 400, "invalid", "decision", mode.name);
    refused(await decide(mode, ready.plan.id, { decision: "go", reason: "x", fingerprint: 3 }), 400, "invalid", "reason", mode.name);
    refused(await decide(mode, GONE, { decision: "go", reason: REASON }), 404, "not-found", undefined, mode.name);
  }
});

// ---------- AC33, AC49: a decided plan stays and takes no new cycle ----------

test("AC33: a cycle for a decided plan is 409 plan-decided and no cycle is made; a plan without a decision and a plan-less cycle still create", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
    const open = (await newCycle(mode, { planId: r.plan.id })).json;
    await record(r);
    const before = count(mode.inst.db, "SELECT COUNT(*) AS n FROM cycles WHERE project_id = ?", mode.project);
    refused(await newCycle(mode, { planId: r.plan.id }), 409, "plan-decided", undefined, mode.name);
    refused(await newCycle(mode, { planId: r.plan.id, caseIds: [r.cases[0]!.id] }), 409, "plan-decided", undefined, mode.name + " with chosen cases");
    assert.equal(count(mode.inst.db, "SELECT COUNT(*) AS n FROM cycles WHERE project_id = ?", mode.project), before, "no cycle was made");
    assert.equal((await mode.inst.call("GET", `/cycles/${open.id}`, withCookie(mode))).status, 200, "the plan's earlier cycle is still there");
    const undecided = await rel(mode);
    assert.equal((await newCycle(mode, { planId: undecided.plan.id })).status, 201, mode.name + " another plan");
    assert.equal((await newCycle(mode, { caseIds: [r.cases[0]!.id] })).status, 201, mode.name + " no plan");
    // A revision of the decided plan is a new plan and takes cycles.
    const revision = await mode.inst.call("POST", `/plans/${r.plan.id}/revisions`, withCookie(mode, {}));
    assert.equal(revision.status, 201, JSON.stringify(revision.json));
    assert.equal(revision.json.decision, null);
    assert.equal((await newCycle(mode, { planId: revision.json.id })).status, 201, mode.name + " a revision");
  }
});

test("AC49: a decided plan cannot be deleted: 409 plan-decided, the plan and its record stay and no plan.delete is audited; an undecided frozen plan can; a project with decided plans can", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
    await newCycle(mode, { planId: r.plan.id });
    await record(r);
    const rows = stored(mode.inst.db, r.plan.id);
    refused(await mode.inst.call("DELETE", `/plans/${r.plan.id}`, withCookie(mode)), 409, "plan-decided", undefined, mode.name);
    assert.deepEqual([(await readPlan(mode, r.plan.id)).status, stored(mode.inst.db, r.plan.id)], [200, rows], mode.name);
    assert.equal(auditRows(mode.inst.db, "plan.delete").filter((row) => row.target === r.plan.id).length, 0);
    // A frozen plan that was not decided is deleted as before.
    const open = await rel(mode);
    assert.equal((await mode.inst.call("DELETE", `/plans/${open.plan.id}`, withCookie(mode))).status, 204, mode.name);
    refused(await mode.inst.call("DELETE", `/plans/${GONE}`, withCookie(mode)), 404, "not-found", undefined, mode.name);
  }
});

test("deleting a project that has a decided plan succeeds and removes the plan, its baseline, its record and its cycles; another project's decided plan stays", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
    await newCycle(mode, { planId: r.plan.id });
    await record(r);
    const second = await rel(mode);
    ran(mode.inst, mode.project, second.suites[0]!, second.env, FAIL());
    await record(second, "no-go");
    const keep = mode.cookie ? await hostedProject() : await newProject(mode.inst);
    const kept = await rel({ ...mode, project: keep });
    ran(mode.inst, keep, kept.suites[0]!, kept.env, PASS());
    await record(kept);
    const reply = await mode.inst.call("DELETE", `/projects/${mode.project}`, mode.cookie ? { cookie: cookies.admin } : {});
    assert.equal(reply.status, 204, mode.name + " " + JSON.stringify(reply.json));
    for (const id of [r.plan.id, second.plan.id]) assert.deepEqual([storedDecisions(mode.inst.db, id), count(mode.inst.db, "SELECT COUNT(*) AS n FROM plan_baselines WHERE plan_id = ?", id), count(mode.inst.db, "SELECT COUNT(*) AS n FROM plans WHERE id = ?", id)], [0, 0, 0], mode.name);
    assert.equal(count(mode.inst.db, "SELECT COUNT(*) AS n FROM cycles WHERE project_id = ?", mode.project), 0);
    assert.deepEqual([storedDecisions(mode.inst.db, kept.plan.id), count(mode.inst.db, "SELECT COUNT(*) AS n FROM plans WHERE id = ?", kept.plan.id)], [1, 1], "another project's decision stays");
  }
});

// ---------- AC48: append-only ----------

test("AC48: an UPDATE on plan_decisions fails with append-only for every column, a second row for a plan is refused, and no route changes or removes a decision", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    await record(r);
    const rows = stored(mode.inst.db, r.plan.id);
    for (const column of ["decision = 'no-go'", "reason = 'an edited reason text'", "rule_version = 9", "current_rule_version = 9", "environment_id = 'x'", "environment_name = 'x'", "evaluations = '[]'", "cycles = '[1]'", "by_id = 'x'", "by_name = 'someone else'", "at = '2000-01-01T00:00:00.000Z'", "plan_id = 'other'"])
      assert.throws(() => mode.inst.db.exec(`UPDATE plan_decisions SET ${column}`), /append-only/, mode.name + " " + column);
    assert.equal(stored(mode.inst.db, r.plan.id), rows, "the row is unchanged");
    assert.throws(
      () => mode.inst.db.prepare("INSERT INTO plan_decisions (plan_id, decision, reason, rule_version, current_rule_version, environment_id, environment_name, evaluations, cycles, by_id, by_name, at) VALUES (?, 'go', 'a second decision', 0, 0, 'e', 'e', '[]', '[]', NULL, '', ?)").run(r.plan.id, new Date().toISOString()),
      /UNIQUE|constraint/i,
      "a second row for the plan",
    );
    // No route: PUT, PATCH and DELETE on the decision are refused whoever asks.
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const reply = await mode.inst.call(method, `/plans/${r.plan.id}/decision`, withCookie(mode, method === "DELETE" ? undefined : { decision: "no-go", reason: "Changing the record later" }));
      assert.ok(reply.status >= 400 && reply.status < 500, `${mode.name} ${method}: ${reply.status}`);
    }
    assert.equal(stored(mode.inst.db, r.plan.id), rows, "still unchanged");
    // The plan's PATCH is refused after a decision (and could not carry one).
    const patched = await mode.inst.call("PATCH", `/plans/${r.plan.id}`, withCookie(mode, { editCount: 0, name: unique("Renamed"), decision: null }));
    refused(patched, 409, "plan-decided", undefined, mode.name + " a plan edit after the decision");
    assert.equal(stored(mode.inst.db, r.plan.id), rows, "still unchanged after a plan edit");
  }
});

// ---------- AC54, AC55b, AC57, AC58, AC61: hosted access ----------

test("AC54, AC55b, AC57: only quarantine.manage decides: a Member and a role with manual.execute are 403, an external account is 403, a non-member is 404, no session is 401; a role with only quarantine.manage and a Lead can", async () => {
  const project = await hostedProject();
  const mk = async () => {
    const r = await rel({ name: "hosted", inst: hosted, cookie: cookies[LEAD], project, person: LEAD });
    ran(hosted, project, r.suites[0]!, r.env, PASS());
    return r;
  };
  const r = await mk();
  const body = { decision: "go", reason: REASON };
  const path = `/plans/${r.plan.id}/decision`;
  refused(await hosted.call("POST", path, as("", body)), 401, "login-required", undefined, "no session");
  for (const [who, status, error] of [[MEMBER, 403, "forbidden"], ["wanda.writer", 403, "forbidden"], ["client", 403, "forbidden"], ["nora.other", 404, "not-found"]] as const) {
    refused(await hosted.call("POST", path, as(who, body)), status, error, undefined, who);
    assert.equal(storedDecisions(hosted.db, r.plan.id), 0, who + ": no record");
  }
  refused(await hosted.call("POST", `/plans/${GONE}/decision`, as("nora.other", body)), 404, "not-found", undefined, "non-member, unknown plan");
  assert.equal(auditRows(hosted.db, "plan.decide").filter((row) => row.target === r.plan.id).length, 0, "no audit row for a refused decision");
  // Permission before state: a refused role learns nothing about a bad body or a decided plan.
  refused(await hosted.call("POST", path, as(MEMBER, { decision: "x", reason: "y" })), 403, "forbidden", undefined, "403 before 400");
  const gate = await hosted.call("POST", path, as(DECIDER, body));
  assert.equal(gate.status, 201, "quarantine.manage alone is enough: " + JSON.stringify(gate.json));
  assert.equal(gate.json.decision.byName, DECIDER, "the username, not the display name");
  refused(await hosted.call("POST", path, as(MEMBER, body)), 403, "forbidden", undefined, "403 before already-decided");
  refused(await hosted.call("POST", path, as("client", body)), 403, "forbidden", undefined, "external, decided plan");
  refused(await hosted.call("POST", path, as("nora.other", body)), 404, "not-found", undefined, "non-member, decided plan");
  const second = await mk();
  assert.equal((await hosted.call("POST", `/plans/${second.plan.id}/decision`, as(LEAD, body))).status, 201, "Lead");
  // Reads: every member reads the readiness, a non-member does not.
  const third = await mk();
  for (const who of [LEAD, MEMBER, "wanda.writer", DECIDER, "client"]) assert.equal((await hosted.call("GET", `/plans/${third.plan.id}/readiness`, as(who))).status, 200, who);
  refused(await hosted.call("GET", `/plans/${third.plan.id}/readiness`, as("nora.other")), 404, "not-found", undefined, "non-member readiness");
  refused(await hosted.call("GET", `/plans/${third.plan.id}/readiness`, as("")), 401, "login-required", undefined, "no session readiness");
  // A Lead of another project cannot decide this project's plan.
  refused(await hosted.call("POST", `/plans/${third.plan.id}/decision`, as("nora.other", body)), 404, "not-found", undefined, "a Lead of another project");
});

test("AC58a, AC58b: an external account reads the outcome, time, reason, baseline and frozen evaluations of a decided plan with no person name anywhere (freezer, decider, override author); internal members read the names", async () => {
  const project = await hostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies[LEAD], project, person: LEAD };
  const r = await rel(mode, { as: MEMBER }); // frozen by the member
  const run = ran(hosted, project, r.suites[0]!, r.env, FAIL());
  assert.equal((await override(mode, run)).status, 201); // overridden by the lead
  const cycle = (await newCycle(mode, { planId: r.plan.id })).json;
  assert.equal((await saveResult(mode, cycle.id, r.cases[0]!.id, "passed")).status, 200);
  const decided = await hosted.call("POST", `/plans/${r.plan.id}/decision`, as(DECIDER, { decision: "go", reason: "External readers see this reason", fingerprint: (await readiness(mode, r.plan.id)).json.fingerprint }));
  assert.equal(decided.status, 201, JSON.stringify(decided.json));
  // The internal twin sees all three names.
  const internal = (await hosted.call("GET", `/plans/${r.plan.id}`, as(MEMBER))).json;
  assert.deepEqual([internal.baseline.frozenByName, internal.decision.byName, internal.decision.evaluations[0].override.byName], [MEMBER, DECIDER, LEAD]);
  const internalReady = (await hosted.call("GET", `/plans/${r.plan.id}/readiness`, as(MEMBER))).json;
  assert.equal(internalReady.evaluations[0].override.byName, LEAD);
  // The external account reads the record itself.
  const plan = (await hosted.call("GET", `/plans/${r.plan.id}`, as("client"))).json;
  assert.deepEqual([plan.decision.decision, plan.decision.reason, typeof plan.decision.at, plan.decision.gatePassed, plan.decision.evaluations[0].decision, plan.decision.evaluations[0].override.reason, plan.baseline.caseCount, plan.decision.cycles.length], ["go", "External readers see this reason", "string", false, "overridden", "Accepted for the release by the owner", 3, 1], "58a");
  assert.ok(plan.decision.evaluations[0].checks.length > 0, "the frozen checks are there");
  assert.deepEqual([plan.baseline.frozenByName, plan.decision.byName, plan.decision.evaluations[0].override.byName], [null, null, null], "58b");
  const listed = ((await hosted.call("GET", `/projects/${project}/plans`, as("client"))).json as Json[]).find((item) => item.id === r.plan.id);
  const ready = (await hosted.call("GET", `/plans/${r.plan.id}/readiness`, as("client"))).json;
  assert.equal(ready.evaluations[0].override.byName, null, "readiness");
  const baseline = (await hosted.call("GET", `/plans/${r.plan.id}/baseline`, as("client"))).json;
  const gate = (await hosted.call("GET", `/runs/${run}/gate`, as("client"))).json;
  const everything = JSON.stringify([plan, listed, ready, baseline, gate]);
  for (const name of [LEAD, MEMBER, DECIDER, "Zelda Display", "Milo Display", "Gary Display"]) assert.ok(!everything.includes(name), `no "${name}" anywhere an external account reads`);
  // A cycle's tester is not stored in the record at all.
  assert.ok(!JSON.stringify(plan.decision.cycles).includes("tester"));
});

// ---------- AC60: audit ----------

test("AC60: a decision writes one plan.decide audit row with the acting account, project, plan and the value, and the reason appears in no audit row", async () => {
  for (const mode of await modes()) {
    const marker = "UniqueReasonMarker" + ++counter;
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    const before = auditRows(mode.inst.db, "plan.decide").length;
    refused(await decide(mode, GONE, { decision: "go", reason: marker + " refused" }), 404, "not-found", undefined, mode.name);
    refused(await decide(mode, r.plan.id, { decision: "go", reason: marker + " stale", fingerprint: "stale" }), 409, "evaluation-changed", undefined, mode.name);
    assert.equal(auditRows(mode.inst.db, "plan.decide").length, before, "refused attempts write no row");
    assert.equal((await decide(mode, r.plan.id, { decision: "go", reason: "Reason " + marker })).status, 201);
    refused(await decide(mode, r.plan.id, { decision: "no-go", reason: marker + " second" }), 409, "already-decided", undefined, mode.name);
    const rows = auditRows(mode.inst.db, "plan.decide").slice(before);
    assert.equal(rows.length, 1, mode.name + ": one row for one decision");
    assert.deepEqual(rows[0]!.detail, { projectId: mode.project, planId: r.plan.id, decision: "go" }, mode.name);
    assert.deepEqual([rows[0]!.project_id, rows[0]!.target], [mode.project, r.plan.id]);
    if (mode.cookie) assert.deepEqual([rows[0]!.actor_kind, rows[0]!.actor_name], ["account", LEAD]);
    else assert.deepEqual([rows[0]!.actor_kind, rows[0]!.actor_name], ["local", TESTER]);
    const whole = JSON.stringify(mode.inst.db.prepare("SELECT * FROM audit_log").all());
    assert.ok(!whole.includes(marker), "the reason is in no audit row at all");
    // The audit read route does not show it either (hosted: admin).
    if (mode.cookie) assert.ok(!JSON.stringify((await hosted.call("GET", `/audit?limit=200`, { cookie: cookies.admin })).json ?? "").includes(marker));
  }
});

// ---------- AC62 to AC67: the report for a plan (server side) ----------

const reportPath = (project: string, query: string) => `/projects/${project}/reports/gate?${query}`;
const WINDOW = () => ({ from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString() });

test("AC62, AC63: the report for a decided plan prints the plan, the baseline and the frozen record (not the live gate) in html, docx and pdf, with the reason escaped", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode, { plan: { startDate: day(-1), endDate: day(5) } });
    const run = ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    const hostile = "Go now <b>owner</b> =HYPERLINK(1) & agreed";
    await newCycle(mode, { planId: r.plan.id, name: "Frozen cycle " + counter });
    await record(r, "go", hostile);
    setQuarantine(mode.inst.db, mode.project, { caseKey: "F1", reason: "Known", owner: "QA", days: 7 }); // the live gate passes now
    assert.equal((await mode.inst.call("GET", `/runs/${run}/gate`, withCookie(mode))).json.decision, "passed");
    const data = buildReportData(mode.inst.db, { projectId: mode.project, kind: "gate", planId: r.plan.id, ...WINDOW() });
    assert.equal(data.plan?.decision?.evaluations[0]?.decision, "failed", mode.name + ": the frozen record");
    assert.equal(data.gates?.find((gate) => gate.runId === run)?.decision, "passed", mode.name + ": the live section is kept as it is");
    for (const style of ["executive", "formal", "analysis"]) {
      const reply = await mode.inst.call("GET", reportPath(mode.project, `format=html&style=${style}&planId=${r.plan.id}`), withCookie(mode));
      assert.equal(reply.status, 200, `${mode.name} ${style}: ${reply.text.slice(0, 200)}`);
      const text = reply.text.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
      for (const word of [r.plan.name, r.env!.name, day(-1), day(5), r.cases[0]!.key, "Go despite a failed gate", hostile, "Frozen cycle", mode.person]) assert.ok(text.includes(word), `${mode.name} ${style}: ${word}`);
      assert.ok(!reply.text.includes("<b>owner</b>"), `${mode.name} ${style}: the reason is escaped`);
      assert.ok(reply.text.includes("&lt;b&gt;owner&lt;/b&gt;"), `${mode.name} ${style}`);
    }
    const docx = await mode.inst.call("GET", reportPath(mode.project, `format=docx&planId=${r.plan.id}`), withCookie(mode));
    assert.equal(docx.status, 200, mode.name);
    const xml = unzip(docx.body, "word/document.xml");
    for (const word of [r.plan.name, "Go despite a failed gate", "&lt;b&gt;owner&lt;/b&gt;", r.cases[0]!.key]) assert.ok(xml.includes(word), `${mode.name} docx: ${word}`);
    if (await findBrowser()) {
      const pdf = await mode.inst.call("GET", reportPath(mode.project, `format=pdf&planId=${r.plan.id}`), withCookie(mode));
      assert.equal(pdf.status, 200, mode.name + " pdf");
      assert.equal(pdf.body.subarray(0, 5).toString(), "%PDF-");
    }
  }
});

test("AC64: the report for a frozen plan without a decision prints 'No decision recorded' and the baseline", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    for (const style of ["executive", "formal", "analysis"]) {
      const reply = await mode.inst.call("GET", reportPath(mode.project, `format=html&style=${style}&planId=${r.plan.id}`), withCookie(mode));
      assert.equal(reply.status, 200, mode.name);
      assert.ok(reply.text.includes("No decision recorded") && reply.text.includes(r.cases[1]!.key) && reply.text.includes(r.plan.name), `${mode.name} ${style}`);
      assert.ok(!reply.text.includes("Go despite a failed gate"));
    }
    const docx = await mode.inst.call("GET", reportPath(mode.project, `format=docx&planId=${r.plan.id}`), withCookie(mode));
    assert.ok(unzip(docx.body, "word/document.xml").includes("No decision recorded"), mode.name);
  }
});

test("AC65: with no plan chosen the report has no plan section and its data is exactly what it is with a plan minus the plan; every other section is unchanged by choosing one", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    await record(r);
    const window = WINDOW();
    const without = buildReportData(mode.inst.db, { projectId: mode.project, kind: "gate", ...window });
    const withPlan = buildReportData(mode.inst.db, { projectId: mode.project, kind: "gate", planId: r.plan.id, ...window });
    assert.equal("plan" in without && without.plan !== undefined, false, mode.name + ": no plan key without a plan");
    assert.ok(withPlan.plan);
    const strip = (data: Json) => {
      const { plan: _plan, generatedAt: _at, ...rest } = data;
      return rest;
    };
    assert.deepEqual(strip(withPlan), strip(without), mode.name + ": every existing section is the same");
    for (const style of ["executive", "formal", "analysis"]) {
      const reply = await mode.inst.call("GET", reportPath(mode.project, `format=html&style=${style}`), withCookie(mode));
      assert.equal(reply.status, 200);
      assert.ok(!/No decision recorded|Exit rule version|Go despite a failed gate/.test(reply.text.replace(/<style[\s\S]*?<\/style>/g, "")), `${mode.name} ${style}: no plan text`);
    }
    // Other report kinds never carry a plan.
    assert.equal(buildReportData(mode.inst.db, { projectId: mode.project, kind: "summary", ...window }).plan, undefined);
  }
});

test("AC66: a plan of another project, an unknown plan and a malformed id are 400 invalid on planId, in every mode", async () => {
  for (const mode of await modes()) {
    const elsewhere = mode.cookie ? otherProject : await newProject(mode.inst);
    const foreign = await mode.inst.call("POST", `/projects/${elsewhere}/plans`, mode.cookie ? { cookie: cookies["nora.other"], json: { name: unique("Foreign") } } : { json: { name: unique("Foreign") } });
    assert.equal(foreign.status, 201, JSON.stringify(foreign.json));
    for (const [label, planId] of [["another project's plan", foreign.json.id], ["an unknown plan", GONE], ["a malformed id", "not-a-plan"], ["a path-like id", "../../etc"], ["an empty id", ""]] as const) {
      for (const format of ["html", "docx"]) refused(await mode.inst.call("GET", reportPath(mode.project, `format=${format}&planId=${encodeURIComponent(planId)}`), withCookie(mode)), 400, "invalid", "planId", `${mode.name} ${label} ${format}`);
    }
    // The summary report ignores a plan; the project's own plan still works on the gate report.
    assert.equal((await mode.inst.call("GET", reportPath(mode.project, `format=html&planId=${encodeURIComponent(foreign.json.id)}`).replace("/gate", "/summary"), withCookie(mode))).status, 200, mode.name + " summary ignores planId");
    const own = await rel(mode);
    assert.equal((await mode.inst.call("GET", reportPath(mode.project, `format=html&planId=${own.plan.id}`), withCookie(mode))).status, 200, mode.name);
  }
});

test("AC67: an external account exports the report for a decided plan with no person name in it, in html and docx; the reason and the frozen evaluations are there", async () => {
  const project = await hostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies[LEAD], project, person: LEAD };
  const r = await rel(mode, { as: MEMBER });
  const run = ran(hosted, project, r.suites[0]!, r.env, FAIL());
  assert.equal((await override(mode, run)).status, 201);
  const decided = await hosted.call("POST", `/plans/${r.plan.id}/decision`, as(DECIDER, { decision: "go", reason: "External report reason text" }));
  assert.equal(decided.status, 201, JSON.stringify(decided.json));
  const names = [LEAD, MEMBER, DECIDER, "Zelda Display", "Milo Display", "Gary Display"];
  for (const style of ["executive", "formal", "analysis"]) {
    const internal = await hosted.call("GET", reportPath(project, `format=html&style=${style}&planId=${r.plan.id}`), as(MEMBER));
    assert.ok(internal.text.includes(DECIDER) && internal.text.includes(LEAD), `${style}: an internal reader sees the decider and the override author`);
    const external = await hosted.call("GET", reportPath(project, `format=html&style=${style}&planId=${r.plan.id}`), as("client"));
    assert.equal(external.status, 200, style);
    for (const name of names) assert.ok(!external.text.includes(name), `${style}: no "${name}"`);
    assert.ok(external.text.includes("External report reason text") && external.text.includes(r.suites[0]!.name) && external.text.includes("Go despite a failed gate"), style);
  }
  const docx = await hosted.call("GET", reportPath(project, `format=docx&planId=${r.plan.id}`), as("client"));
  const xml = unzip(docx.body, "word/document.xml");
  for (const name of names) assert.ok(!xml.includes(name), `docx: no "${name}"`);
  assert.ok(xml.includes("External report reason text"));
  if (await findBrowser()) {
    const pdf = await hosted.call("GET", reportPath(project, `format=pdf&planId=${r.plan.id}`), as("client"));
    assert.equal(pdf.status, 200, "pdf");
    assert.equal(pdf.body.subarray(0, 5).toString(), "%PDF-");
    // The printed text is compressed, so what is proved for the PDF is the html it is printed from: the same data, the same nulls.
    assert.ok(!pdf.body.toString("latin1").includes(DECIDER), "no name in the PDF bytes");
  }
  // The data itself carries the nulls.
  const data = buildReportData(hosted.db, { projectId: project, kind: "gate", planId: r.plan.id, external: true, ...WINDOW() });
  assert.deepEqual([data.plan?.decision?.byName, data.plan?.decision?.evaluations[0]?.override?.byName], [null, null]);
  // A non-member cannot export the project's report at all.
  assert.ok([403, 404].includes((await hosted.call("GET", reportPath(project, `format=html&planId=${r.plan.id}`), as("nora.other"))).status));
});

// ---------- local mode ----------

test("local mode: readiness and decision answer the same shapes with no permission check and name the tester", async () => {
  const mode: Mode = { name: "local", inst: local, cookie: undefined, project: await newProject(local), person: TESTER };
  const r = await rel(mode);
  ran(local, mode.project, r.suites[0]!, r.env, PASS());
  const view = await readiness(mode, r.plan.id);
  assert.deepEqual(Object.keys(view.json).sort(), READINESS_KEYS);
  const reply = await decide(mode, r.plan.id, { decision: "go", reason: REASON, fingerprint: view.json.fingerprint });
  assert.deepEqual([reply.status, reply.json.decision.byName, Object.keys(reply.json.decision).sort()], [201, TESTER, DECISION_KEYS]);
});

// ---------- round 2: run selection, a decided plan is not editable, the report names what was recorded ----------

test("round 2: a native run counts only on the suite's full target (a later passing smoke run does not stand in), an uploaded run counts, a run with no result is no-run; each evaluation carries source, target and total, in readiness and in the record", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode, { suites: 0 });
    const targets = [{ id: "all", label: "All", args: [] }, { id: "smoke", label: "Smoke", args: ["--grep", "smoke"] }];
    const suite = (name: string) => createSuite(mode.inst.db, mode.project, { name: name + " " + ++counter, kind: "playwright", targets });
    const native = (s: { id: string }, target: string, results: Array<ReturnType<typeof RESULT>>, status: "passed" | "failed") => {
      const run = createRun(mode.inst.db, { projectId: mode.project, suiteId: s.id, label: "Native " + ++counter, target, environmentId: r.env!.id, status });
      saveResults(mode.inst.db, run.id, results);
      return run.id;
    };
    const full = suite("A full");
    const upload = suite("B upload");
    const empty = suite("C empty");
    const newestEmpty = suite("E newest is empty");
    const smokeOnly = suite("D smoke only");
    const failedFull = native(full, "all", FAIL(), "failed");
    native(full, "smoke", PASS(), "passed"); // newer, passing, on the wrong target
    const uploaded = ran(mode.inst, mode.project, upload, r.env, PASS());
    ran(mode.inst, mode.project, empty, r.env, []);
    ran(mode.inst, mode.project, newestEmpty, r.env, PASS()); // an older real run; the newest finished run decides, and it holds nothing
    ran(mode.inst, mode.project, newestEmpty, r.env, []);
    native(smokeOnly, "smoke", PASS(), "passed");
    const view = (await readiness(mode, r.plan.id)).json;
    const by = (plan: Json, s: { name: string }) => (plan.evaluations as Json[]).find((item) => item.suite === s.name)!;
    const row = (id: string) => mode.inst.db.prepare("SELECT source, target, total FROM runs WHERE id = ?").get(id) as { source: string; target: string; total: number };
    const stands = by(view, full);
    assert.deepEqual([stands.runId, stands.decision, stands.source, stands.target, stands.total], [failedFull, "failed", "native", "all", 2], mode.name + ": the failed full run is the one that counts");
    const sent = by(view, upload);
    assert.deepEqual([sent.runId, sent.decision, sent.source, sent.target, sent.total], [uploaded, "passed", row(uploaded).source, row(uploaded).target, 1], mode.name + ": an uploaded run counts");
    for (const [label, s] of [["a run with no result", empty], ["a newest run with no result (an older real run is not used)", newestEmpty], ["a run of another target only", smokeOnly]] as const) {
      const item = by(view, s);
      assert.deepEqual([item.decision, item.runId, item.checks], ["no-run", null, []], `${mode.name}: ${label}`);
      assert.ok(item.source == null && item.target == null && item.total == null, `${mode.name}: ${label} carries no source, target or total`);
    }
    assert.equal(view.gatePassed, false);
    // The record freezes the same evaluations, with the same fields.
    const decided = await record(r);
    for (const s of [full, upload, empty, newestEmpty, smokeOnly]) assert.deepEqual(evaluationOf(decided, s.name), by(view, s), `${mode.name}: ${s.name} in the record`);
  }
});

test("round 2: after a decision every PATCH of a plan field is 409 plan-decided, before the edit-counter check; the plan is unchanged; a revision is editable; permission still comes first", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
    await record(r);
    const before = (await readPlan(mode, r.plan.id)).json;
    const patch = (body: unknown) => mode.inst.call("PATCH", `/plans/${r.plan.id}`, withCookie(mode, body));
    const fields: Array<[string, unknown]> = [
      ["name", unique("Renamed")],
      ["description", "A later description"],
      ["scope", { caseKeys: [r.cases[0]!.key], folders: [] }],
      ["environmentId", r.env!.id], // the same value re-sent is refused too
      ["startDate", day(1)],
      ["endDate", day(9)],
      ["exitRuleVersion", 0],
    ];
    for (const [field, value] of fields)
      for (const editCount of [before.editCount, before.editCount + 7]) refused(await patch({ editCount, [field]: value }), 409, "plan-decided", undefined, `${mode.name} ${field} editCount ${editCount}`);
    assert.deepEqual((await readPlan(mode, r.plan.id)).json, before, mode.name + ": nothing changed, the counter included");
    // A revision of it is a new plan and is editable.
    const revision = await mode.inst.call("POST", `/plans/${r.plan.id}/revisions`, withCookie(mode, {}));
    assert.equal(revision.status, 201, JSON.stringify(revision.json));
    const edited = await mode.inst.call("PATCH", `/plans/${revision.json.id}`, withCookie(mode, { editCount: 0, name: unique("Revised") }));
    assert.equal(edited.status, 200, mode.name + " " + JSON.stringify(edited.json));
    // A plan that was not decided is edited as before.
    const open = await rel(mode);
    assert.equal((await mode.inst.call("PATCH", `/plans/${open.plan.id}`, withCookie(mode, { editCount: 0, description: "Still open" }))).status, 200, mode.name);
  }
  // Permission before state: an external account and a non-member learn nothing about a decided plan.
  const project = await hostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies[LEAD], project, person: LEAD };
  const r = await rel(mode);
  ran(hosted, project, r.suites[0]!, r.env, PASS());
  await record(r);
  refused(await hosted.call("PATCH", `/plans/${r.plan.id}`, as("client", { editCount: 0, name: "x" })), 403, "forbidden", undefined, "external");
  refused(await hosted.call("PATCH", `/plans/${r.plan.id}`, as("nora.other", { editCount: 0, name: "x" })), 404, "not-found", undefined, "non-member");
  refused(await hosted.call("PATCH", `/plans/${r.plan.id}`, as(MEMBER, { editCount: 0, name: "x" })), 409, "plan-decided", undefined, "a Member holding manual.execute");
});

test("round 2: the report names the environment as it was when decided, shows the recorded decision first and calls the computed verdict a live recommendation, in every layout and in Word; without a decision or a plan the verdict is not relabelled", async () => {
  const text = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    const undecided = await rel(mode);
    const frozenName = r.env!.name;
    const decided = await record(r, "go");
    assert.equal(decided.decision.gatePassed, false);
    const renamed = "Renamed " + frozenName;
    assert.equal((await mode.inst.call("PATCH", `/environments/${r.env!.id}`, withCookie(mode, { name: renamed }))).status, 200, mode.name + " rename");
    assert.equal((await readPlan(mode, r.plan.id)).json.environmentName, renamed, "the plan page reads the live name");
    const data = buildReportData(mode.inst.db, { projectId: mode.project, kind: "gate", planId: r.plan.id, ...WINDOW() });
    assert.equal(data.plan?.environment, frozenName, mode.name + ": the report holds the name the decision recorded");
    for (const style of ["executive", "formal", "analysis"]) {
      const html = (await mode.inst.call("GET", reportPath(mode.project, `format=html&style=${style}&planId=${r.plan.id}`), withCookie(mode))).text;
      const plain = text(html);
      assert.ok(plain.includes(frozenName) && !plain.includes(renamed), `${mode.name} ${style}: the frozen environment name`);
      assert.ok(plain.includes("Live recommendation"), `${mode.name} ${style}: the computed verdict is labelled`);
      assert.ok(plain.indexOf("Go despite a failed gate") < plain.indexOf("Release plan"), `${mode.name} ${style}: the recorded decision comes before the plan section (the hero)`);
      const none = text((await mode.inst.call("GET", reportPath(mode.project, `format=html&style=${style}&planId=${undecided.plan.id}`), withCookie(mode))).text);
      assert.ok(!none.includes("Live recommendation"), `${mode.name} ${style}: a plan with no decision leaves the verdict as it was`);
      const bare = text((await mode.inst.call("GET", reportPath(mode.project, `format=html&style=${style}`), withCookie(mode))).text);
      assert.ok(!bare.includes("Live recommendation"), `${mode.name} ${style}: no plan, no relabel`);
    }
    const docx = unzip((await mode.inst.call("GET", reportPath(mode.project, `format=docx&planId=${r.plan.id}`), withCookie(mode))).body, "word/document.xml");
    assert.ok(docx.includes("Live recommendation") && docx.includes("Go despite a failed gate"), mode.name + " docx");
    assert.ok(!unzip((await mode.inst.call("GET", reportPath(mode.project, "format=docx"), withCookie(mode))).body, "word/document.xml").includes("Live recommendation"), mode.name + " docx without a plan");
    // A no-go is the hero as written.
    const stop = await rel(mode);
    ran(mode.inst, mode.project, stop.suites[0]!, stop.env, PASS());
    await record(stop, "no-go");
    const stopped = text((await mode.inst.call("GET", reportPath(mode.project, `format=html&style=formal&planId=${stop.plan.id}`), withCookie(mode))).text);
    assert.ok(stopped.indexOf("No-go") < stopped.indexOf("Release plan") && stopped.includes("Live recommendation"), mode.name + " no-go");
  }
});

// ---------- round 2, last items ----------

test("a pinned rule version that is gone falls back to the built-in default rules in both the plan read and the gate read, with no error", async () => {
  for (const mode of await modes()) {
    saveGateRules(mode.inst.db, mode.project, { baseVersion: 0, rules: RULES(5), note: "laxer" }); // v1 allows five failures
    const r = await rel(mode, { plan: { exitRuleVersion: 1 } });
    ran(mode.inst, mode.project, r.suites[0]!, r.env, FAIL());
    const present = (await readiness(mode, r.plan.id)).json;
    assert.deepEqual([present.evaluations[0].decision, present.evaluations[0].checks[0].limit], ["passed", 5], mode.name + " with the version");
    mode.inst.db.prepare("DELETE FROM gate_rules WHERE project_id = ? AND version = 1").run(mode.project);
    const plan = await readPlan(mode, r.plan.id);
    assert.equal(plan.status, 200, mode.name + " the plan still reads");
    assert.deepEqual(plan.json.exitCriteria.rules, RULES(0), mode.name + ": the plan read uses the defaults");
    const view = await readiness(mode, r.plan.id);
    assert.equal(view.status, 200, mode.name + " " + JSON.stringify(view.json));
    assert.deepEqual([view.json.evaluations[0].decision, view.json.evaluations[0].checks[0].limit, view.json.ruleVersion], ["failed", 0, plan.json.exitCriteria.version], mode.name + ": the gate read uses the same defaults, under the same version");
    const gate = (await mode.inst.call("GET", `/runs/${view.json.evaluations[0].runId}/gate`, withCookie(mode))).json;
    assert.equal(gate.checks[0].limit, 0, "the run's own gate view too");
    assert.equal((await record(r, "no-go")).decision.evaluations[0].checks[0].limit, 0, mode.name + ": a decision can still be recorded");
  }
});

test("a run of the legacy source counts like an upload; the evaluation of a suite with no run carries source, target and total all null", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode, { suites: 2 });
    const [old, idle] = r.suites as [{ id: string; name: string }, { id: string; name: string }];
    const run = createRun(mode.inst.db, { projectId: mode.project, suiteId: old.id, label: "Imported " + ++counter, environmentId: r.env!.id, status: "passed", source: "legacy" });
    saveResults(mode.inst.db, run.id, PASS());
    const view = (await readiness(mode, r.plan.id)).json;
    const counted = (view.evaluations as Json[]).find((item) => item.suite === old.name);
    assert.deepEqual([counted.runId, counted.decision, counted.source, counted.total], [run.id, "passed", "legacy", 1], mode.name);
    const none = (view.evaluations as Json[]).find((item) => item.suite === idle.name);
    assert.deepEqual([none.decision, none.runId, none.source, none.target, none.total], ["no-run", null, null, null, null], mode.name + ": all null, not undefined");
  }
});

test("a PATCH of a decided plan with a bad edit counter is 400 invalid on editCount, not 409", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    ran(mode.inst, mode.project, r.suites[0]!, r.env, PASS());
    await record(r);
    for (const body of [{ editCount: "x" }, { editCount: -1 }, { editCount: 1.5 }, {}]) refused(await mode.inst.call("PATCH", `/plans/${r.plan.id}`, withCookie(mode, { name: unique("Late"), ...body })), 400, "invalid", "editCount", `${mode.name} ${JSON.stringify(body)}`);
    refused(await mode.inst.call("PATCH", `/plans/${r.plan.id}`, withCookie(mode, { editCount: 0, name: unique("Late") })), 409, "plan-decided", undefined, mode.name + " a good counter");
  }
});

test("a report for an undecided plan carries the plan's environment in its header (the data and the page)", async () => {
  for (const mode of await modes()) {
    const r = await rel(mode);
    const data = buildReportData(mode.inst.db, { projectId: mode.project, kind: "gate", planId: r.plan.id, ...WINDOW() });
    assert.equal(data.environment, r.env!.name, mode.name + ": data.environment");
    for (const style of ["executive", "formal", "analysis"]) {
      const html = (await mode.inst.call("GET", reportPath(mode.project, `format=html&style=${style}&planId=${r.plan.id}`), withCookie(mode))).text;
      assert.ok(html.includes(r.env!.name), `${mode.name} ${style}`);
    }
    // Without a plan the header names no environment (nothing chose one).
    assert.equal(buildReportData(mode.inst.db, { projectId: mode.project, kind: "gate", ...WINDOW() }).environment, null, mode.name);
  }
});
