// TB-073 (ADR 0057): release gate rules are versioned project data and an override keeps the evaluation it overrode.
// One local and one hosted server in this process. Runs are stored with the core `ingestResults` on the server's own
// database (a finished run in one call); every rule, override and read goes through HTTP. No sleeps.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createRun, createSuite, type Db, ingestResults, openDb, prepareDataDir, saveResults, setMember, updateRunStatus } from "@test-bench/core";
import { renderHtml } from "@test-bench/reports";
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
  cookie: string;
}
interface Instance {
  db: Db;
  call(method: string, path: string, options?: { cookie?: string; json?: unknown }): Promise<Reply>;
  close(): Promise<void>;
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

const RULES = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
const result = (caseId: string, status: "passed" | "failed", flaky = false) => ({ caseId, title: caseId, file: null, status, durationMs: 1, retries: flaky ? 1 : 0, flaky, errorCode: status === "failed" ? "assertion-failed" : null, message: null });
const REASON = "Release approved by the product owner";

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};
let hostedProject = "";

/** A finished run (failed when any result failed) of a project on this instance. */
const finished = (instance: Instance, projectId: string, results: Array<ReturnType<typeof result>>) => ingestResults(instance.db, projectId, { label: "Gate " + ++counter, results }).id;
const failedRun = (instance: Instance, projectId: string) => finished(instance, projectId, [result("A01", "failed"), result("B01", "passed")]);
const newProject = async (instance: Instance, cookie?: string) => (await instance.call("POST", "/projects", { ...(cookie ? { cookie } : {}), json: { name: "Gate " + ++counter, ...(cookie ? { lead: "admin" } : {}) } })).json.id as string;
const auditRows = (db: Db, action: string) =>
  (db.prepare("SELECT target, detail, actor_kind, actor_name, project_id FROM audit_log WHERE action = ? ORDER BY id").all(action) as Array<Record<string, string | null>>).map((row) => ({
    target: row.target,
    actor_kind: row.actor_kind,
    actor_name: row.actor_name,
    project_id: row.project_id,
    detail: JSON.parse(row.detail!) as Record<string, unknown>,
  }));

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-073-gate-"));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + reply.json);
    return reply.cookie;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lena", name: "Lena Display", password: PASSWORD },
    { username: "mia", name: "Mia Display", password: PASSWORD },
    { username: "nora", name: "Nora Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ]) {
    const made = await hosted.call("POST", "/users", { cookie: cookies.admin, json: body });
    assert.equal(made.status, 201, body.username);
  }
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  hostedProject = await newProject(hosted, cookies.admin);
  for (const [username, roleId] of [["lena", "lead"], ["mia", "member"], ["client", "viewer"]] as const) setMember(hosted.db, hostedProject, { username, roleId });
  for (const username of ["lena", "mia", "nora", "client"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

// ---------- rules (local mode: same shapes, no checks) ----------

test("TB-073 AC2: PUT with baseVersion 0 stores version 1; GET returns it; history lists saved versions newest first", async () => {
  const project = await newProject(local);
  const P = `/projects/${project}`;
  const empty = await local.call("GET", P + "/gate-rules");
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { version: 0, rules: RULES, note: "", createdAt: null, createdByName: null });
  assert.deepEqual((await local.call("GET", P + "/gate-rules/history")).json, [], "version 0 is not a saved row");

  const first = await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 0, rules: { ...RULES, maxFailed: 2 } } });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.version, 1);
  assert.deepEqual(first.json.rules, { ...RULES, maxFailed: 2 });
  assert.equal(first.json.note, "");
  assert.ok(!Number.isNaN(Date.parse(first.json.createdAt)));
  assert.deepEqual((await local.call("GET", P + "/gate-rules")).json, first.json);

  const second = await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 1, rules: { maxFailed: 1, minPassRate: 95, maxFlaky: 0, requireEnvironment: true }, note: "Before the release" } });
  assert.equal(second.status, 200);
  assert.equal(second.json.version, 2);
  assert.equal(second.json.note, "Before the release");
  assert.deepEqual((await local.call("GET", P + "/gate-rules")).json, second.json);
  const history = (await local.call("GET", P + "/gate-rules/history")).json as Array<{ version: number; rules: unknown; note: string }>;
  assert.deepEqual(history.map((item) => item.version), [2, 1]);
  assert.deepEqual(history[1]!.rules, { ...RULES, maxFailed: 2 }, "a saved version keeps its own rules");
  assert.deepEqual(Object.keys(history[0]!).sort(), ["createdAt", "createdByName", "note", "rules", "version"]);

  // Rules are per project.
  const other = await newProject(local);
  assert.equal((await local.call("GET", `/projects/${other}/gate-rules`)).json.version, 0);
  // An unknown project is 404.
  assert.equal((await local.call("GET", "/projects/00000000-0000-4000-8000-000000000000/gate-rules")).status, 404);
  assert.equal((await local.call("GET", "/projects/00000000-0000-4000-8000-000000000000/gate-rules/history")).status, 404);
  assert.equal((await local.call("PUT", "/projects/00000000-0000-4000-8000-000000000000/gate-rules", { json: { baseVersion: 0, rules: RULES } })).status, 404);
});

test("TB-073 AC3: a stale baseVersion answers 409 version-changed and stores nothing; two saves on one base give one 200 and one 409", async () => {
  const project = await newProject(local);
  const P = `/projects/${project}`;
  assert.equal((await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 0, rules: RULES } })).status, 200);
  const rows = () => (local.db.prepare("SELECT COUNT(*) AS n FROM gate_rules WHERE project_id = ?").get(project) as { n: number }).n;
  const audits = () => auditRows(local.db, "gate.rules").filter((row) => row.target === project).length;
  const [before, auditBefore] = [rows(), audits()];
  for (const baseVersion of [0, 2, 7]) {
    const stale = await local.call("PUT", P + "/gate-rules", { json: { baseVersion, rules: { ...RULES, maxFailed: 9 } } });
    assert.deepEqual([stale.status, stale.json], [409, { error: "version-changed" }], "baseVersion " + baseVersion);
  }
  assert.deepEqual([rows(), audits()], [before, auditBefore], "no row and no audit entry");
  assert.equal((await local.call("GET", P + "/gate-rules")).json.rules.maxFailed, 0);
  // Race: both on base 1.
  const both = await Promise.all([1, 2].map((n) => local.call("PUT", P + "/gate-rules", { json: { baseVersion: 1, rules: { ...RULES, maxFailed: n } } })));
  assert.deepEqual(both.map((reply) => reply.status).sort(), [200, 409]);
  assert.equal(rows(), before + 1);
});

test("TB-073 AC4: unknown key, missing key, wrong type, out of range: 400 invalid with field rules.<key>; the note over 500 characters: invalid {note}; nothing is stored", async () => {
  const project = await newProject(local);
  const P = `/projects/${project}`;
  const rejected = async (body: unknown, field: string) => {
    const reply = await local.call("PUT", P + "/gate-rules", { json: body });
    assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field }], JSON.stringify(body));
  };
  await rejected({ baseVersion: 0, rules: { ...RULES, extra: 1 } }, "rules.extra");
  for (const key of Object.keys(RULES)) {
    const without: Record<string, unknown> = { ...RULES };
    delete without[key];
    await rejected({ baseVersion: 0, rules: without }, "rules." + key);
  }
  for (const [key, value] of [
    ["maxFailed", "3"], ["maxFailed", null], ["maxFailed", true], ["maxFailed", -1], ["maxFailed", 100_001], ["maxFailed", 1.5],
    ["minPassRate", "95"], ["minPassRate", -0.1], ["minPassRate", 100.1], ["minPassRate", 95.55],
    ["maxFlaky", true], ["maxFlaky", "0"], ["maxFlaky", -1], ["maxFlaky", 100_001], ["maxFlaky", 0.5],
    ["requireEnvironment", "yes"], ["requireEnvironment", 1], ["requireEnvironment", null],
  ] as const)
    await rejected({ baseVersion: 0, rules: { ...RULES, [key]: value } }, "rules." + key);
  await rejected({ baseVersion: 0, rules: RULES, note: "n".repeat(501) }, "note");
  await rejected({ baseVersion: 0, rules: RULES, note: 5 }, "note");
  await rejected({ baseVersion: -1, rules: RULES }, "baseVersion");
  await rejected({ baseVersion: "0", rules: RULES }, "baseVersion");
  await rejected({ baseVersion: 0.5, rules: RULES }, "baseVersion");
  await rejected({ rules: RULES }, "baseVersion");
  await rejected({ baseVersion: 0 }, "rules");
  await rejected({ baseVersion: 0, rules: [] }, "rules");
  await rejected({ baseVersion: 0, rules: "all" }, "rules");
  assert.equal((await local.call("GET", P + "/gate-rules")).json.version, 0, "nothing was stored");
  assert.deepEqual((await local.call("GET", P + "/gate-rules/history")).json, []);

  // The edges are accepted: each in its own version.
  let version = 0;
  for (const [rules, note] of [
    [{ maxFailed: 100_000, minPassRate: 100, maxFlaky: 100_000, requireEnvironment: true }, "n".repeat(500)],
    [{ maxFailed: 0, minPassRate: 0, maxFlaky: 0, requireEnvironment: false }, ""],
    [{ maxFailed: 3, minPassRate: 99.9, maxFlaky: null, requireEnvironment: false }, undefined],
  ] as const) {
    const saved = await local.call("PUT", P + "/gate-rules", { json: { baseVersion: version, rules, ...(note === undefined ? {} : { note }) } });
    assert.equal(saved.status, 200, JSON.stringify(rules));
    assert.deepEqual(saved.json.rules, rules);
    version = saved.json.version;
  }
  assert.equal(version, 3);
});

// ---------- the gate of a run ----------

test("TB-073 AC1, AC5: GET gate names the rule version and every check; with no saved rules it answers as before, version 0", async () => {
  const project = await newProject(local);
  const P = `/projects/${project}`;
  const run = failedRun(local, project);
  const before = (await local.call("GET", `/runs/${run}/gate`)).json;
  for (const key of ["passed", "blockingFailures", "quarantinedFailures", "quarantined", "ruleVersion", "evaluatedAt", "checks", "decision", "override"]) assert.ok(key in before, key);
  assert.deepEqual([before.passed, before.blockingFailures, before.quarantinedFailures, before.quarantined, before.ruleVersion, before.decision, before.override], [false, 1, 0, [], 0, "failed", null]);
  assert.ok(!Number.isNaN(Date.parse(before.evaluatedAt)));
  assert.deepEqual(before.checks.map((check: { rule: string }) => check.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"]);
  for (const check of before.checks) assert.deepEqual(Object.keys(check).sort(), ["actual", "limit", "met", "rule"]);
  assert.deepEqual(before.checks[0], { rule: "maxFailed", limit: 0, actual: 1, met: false });

  // The current version is used and named; the run itself is not changed.
  await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 0, rules: { maxFailed: 1, minPassRate: 50, maxFlaky: 0, requireEnvironment: false } } });
  const after = (await local.call("GET", `/runs/${run}/gate`)).json;
  assert.equal(after.ruleVersion, 1);
  assert.equal(after.passed, true);
  assert.equal(after.decision, "passed");
  assert.deepEqual(after.checks, [
    { rule: "maxFailed", limit: 1, actual: 1, met: true },
    { rule: "minPassRate", limit: 50, actual: 50, met: true },
    { rule: "maxFlaky", limit: 0, actual: 0, met: true },
    { rule: "requireEnvironment", limit: false, actual: null, met: true },
  ]);
  // One check unmet fails the gate (pass rate 50 against 51).
  await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 1, rules: { maxFailed: 1, minPassRate: 51, maxFlaky: 0, requireEnvironment: false } } });
  const strict = (await local.call("GET", `/runs/${run}/gate`)).json;
  assert.deepEqual([strict.ruleVersion, strict.passed, strict.decision, strict.checks[1].met], [2, false, "failed", false]);
  await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 2, rules: RULES } });

  // Quarantine: failures are reported but not blocking; its expiry is read live.
  const quarantined = (await local.call("PUT", P + "/quarantine", { json: { caseKey: "A01", reason: "Known flake", owner: "QA", days: 7 } }));
  assert.equal(quarantined.status, 200, JSON.stringify(quarantined.json));
  const withQuarantine = (await local.call("GET", `/runs/${run}/gate`)).json;
  assert.deepEqual([withQuarantine.blockingFailures, withQuarantine.quarantinedFailures, withQuarantine.quarantined], [0, 1, ["A01"]]);
  local.db.prepare("UPDATE quarantine SET expires_at = ? WHERE project_id = ?").run(new Date(Date.now() - 60_000).toISOString(), project);
  assert.deepEqual([(await local.call("GET", `/runs/${run}/gate`)).json.blockingFailures, (await local.call("GET", `/runs/${run}/gate`)).json.quarantinedFailures], [1, 0]);

  // A run that has not finished has one check, "completed", not met.
  const queued = createRun(local.db, { projectId: project, suiteId: null, label: "Queued " + ++counter });
  const waiting = (await local.call("GET", `/runs/${queued.id}/gate`)).json;
  assert.deepEqual(waiting.checks.map((check: { rule: string; met: boolean }) => [check.rule, check.met]), [["completed", false]]);
  assert.equal(waiting.passed, false);
  assert.equal((await local.call("GET", "/runs/RUN-20261021T000000Z-ABCDEF12/gate")).status, 404);
});

// ---------- the override ----------

test("TB-073 AC7: override of a failed gate: 201 overridden with reason, name and time; second 409; passed gate 409; unfinished run 409; short reason 400", async () => {
  const project = await newProject(local);
  const run = failedRun(local, project);
  const override = (id: string, reason: unknown) => local.call("POST", `/runs/${id}/gate/override`, { json: { reason } });
  const stored = () => (local.db.prepare("SELECT COUNT(*) AS n FROM gate_overrides").get() as { n: number }).n;

  // Reason length: 9 refused, 10 accepted at the edge on another run, 500 accepted, 501 refused, blanks refused.
  const count = stored();
  for (const reason of ["123456789", "", "          ", "x".repeat(501), undefined, 12345, ["a reason that is long enough"]]) {
    const refused = await override(run, reason);
    assert.deepEqual([refused.status, refused.json], [400, { error: "invalid", field: "reason" }], JSON.stringify(reason));
  }
  assert.equal(stored(), count, "a refused override stores nothing");
  const edge = failedRun(local, project);
  assert.equal((await override(edge, "1234567890")).status, 201);
  const longest = failedRun(local, project);
  assert.equal((await override(longest, "y".repeat(500))).status, 201);

  const before = Date.now();
  const made = await override(run, REASON);
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(made.json.decision, "overridden");
  assert.equal(made.json.passed, false, "an override never reads as passed");
  assert.equal(made.json.override.reason, REASON);
  assert.ok(Date.parse(made.json.override.at) >= before - 5_000 && Date.parse(made.json.override.at) <= Date.now() + 5_000);
  assert.ok(typeof made.json.override.byName === "string" || made.json.override.byName === null);
  assert.deepEqual((await local.call("GET", `/runs/${run}/gate`)).json.override, made.json.override);

  // Second override: 409, the first row stays.
  const second = await override(run, "Another long enough reason");
  assert.deepEqual([second.status, second.json], [409, { error: "already-overridden" }]);
  assert.equal((await local.call("GET", `/runs/${run}/gate`)).json.override.reason, REASON);

  // A passing gate.
  const green = finished(local, project, [result("B01", "passed")]);
  assert.deepEqual([(await override(green, REASON)).status, (await override(green, REASON)).json], [409, { error: "gate-passed" }]);
  // A queued run.
  const queued = createRun(local.db, { projectId: project, suiteId: null, label: "Queued " + ++counter });
  const waiting = await override(queued.id, REASON);
  assert.deepEqual([waiting.status, waiting.json], [409, { error: "run-not-finished" }]);
  assert.equal((await local.call("GET", `/runs/${queued.id}/gate`)).json.override, null);
  // Unknown run.
  assert.equal((await override("RUN-20261021T000000Z-ABCDEF12", REASON)).status, 404);
  // Two overrides at once on a fresh run: one 201, one 409.
  const raced = failedRun(local, project);
  const both = await Promise.all([override(raced, REASON), override(raced, REASON + " again")]);
  assert.deepEqual(both.map((reply) => reply.status).sort(), [201, 409]);
});

test("TB-073 AC8: the override keeps the evaluation it overrode; later rules or quarantine change the live answer, not override.evaluation; a live pass reads passed and keeps the override listed", async () => {
  const project = await newProject(local);
  const P = `/projects/${project}`;
  const run = failedRun(local, project);
  const made = (await local.call("POST", `/runs/${run}/gate/override`, { json: { reason: REASON } })).json;
  const frozen = made.override.evaluation;
  assert.equal(frozen.ruleVersion, 0);
  assert.deepEqual(frozen.checks, made.checks, "what the person saw");
  assert.deepEqual(frozen.quarantined, []);

  // Rules change: the live answer passes, the evidence does not move.
  await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 0, rules: { ...RULES, maxFailed: 5 } } });
  const loose = (await local.call("GET", `/runs/${run}/gate`)).json;
  assert.deepEqual([loose.passed, loose.decision, loose.ruleVersion], [true, "passed", 1]);
  assert.ok(loose.override, "the override stays listed");
  assert.deepEqual(loose.override.evaluation, frozen);
  assert.equal(loose.override.reason, REASON);

  // Stricter again and a quarantine entry: the override is back in force, still the same evidence.
  await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 1, rules: RULES } });
  assert.equal((await local.call("GET", `/runs/${run}/gate`)).json.decision, "overridden");
  await local.call("PUT", P + "/quarantine", { json: { caseKey: "A01", reason: "Known flake", owner: "QA", days: 7 } });
  const quarantined = (await local.call("GET", `/runs/${run}/gate`)).json;
  assert.deepEqual([quarantined.decision, quarantined.quarantined], ["passed", ["A01"]]);
  assert.deepEqual(quarantined.override.evaluation, frozen);
  await local.call("DELETE", P + "/quarantine/A01");
  const removed = (await local.call("GET", `/runs/${run}/gate`)).json;
  assert.deepEqual([removed.decision, removed.override.evaluation], ["overridden", frozen]);
});

// ---------- hosted permissions ----------

test("TB-073 AC9: hosted, saving rules needs settings.manage (Member 403, Lead 200); external accounts and non-members are refused as specified", async () => {
  const P = `/projects/${hostedProject}`;
  const put = (who: string, baseVersion: number, maxFailed: number) => hosted.call("PUT", P + "/gate-rules", { cookie: cookies[who], json: { baseVersion, rules: { ...RULES, maxFailed } } });
  const version = () => (hosted.db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM gate_rules WHERE project_id = ?").get(hostedProject) as { v: number }).v;
  assert.equal(version(), 0);
  // No session: login-required.
  const anonymous = await hosted.call("PUT", P + "/gate-rules", { json: { baseVersion: 0, rules: RULES } });
  assert.deepEqual([anonymous.status, anonymous.json?.error], [401, "login-required"]);
  for (const who of ["mia", "client"]) {
    const refused = await put(who, 0, 1);
    assert.deepEqual([refused.status, refused.json?.error], [403, "forbidden"], who);
  }
  const hidden = await put("nora", 0, 1);
  assert.equal(hidden.status, 404, "a non-member does not learn that the project exists");
  assert.equal(version(), 0, "nothing stored by a refused save");

  const saved = await put("lena", 0, 1);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.createdByName, "lena", "the account that saved");
  assert.equal(version(), 1);

  // Reads: a member and the lead see who saved; an external account reads the rules but not who; a non-member gets 404.
  for (const who of ["lena", "mia", "admin"]) {
    const read = await hosted.call("GET", P + "/gate-rules", { cookie: cookies[who] });
    assert.deepEqual([read.status, read.json.version, read.json.createdByName], [200, 1, "lena"], who);
    assert.deepEqual((await hosted.call("GET", P + "/gate-rules/history", { cookie: cookies[who] })).json.map((item: { createdByName: string }) => item.createdByName), ["lena"], who);
  }
  const external = await hosted.call("GET", P + "/gate-rules", { cookie: cookies.client });
  assert.deepEqual([external.status, external.json.version, external.json.rules.maxFailed, external.json.createdByName], [200, 1, 1, null]);
  const externalHistory = await hosted.call("GET", P + "/gate-rules/history", { cookie: cookies.client });
  assert.deepEqual([externalHistory.status, externalHistory.json.map((item: { createdByName: unknown }) => item.createdByName)], [200, [null]]);
  assert.equal(JSON.stringify(external.json).includes("lena") || JSON.stringify(externalHistory.json).includes("lena"), false, "the name is nowhere in what an external account reads");
  for (const path of [P + "/gate-rules", P + "/gate-rules/history"]) assert.equal((await hosted.call("GET", path, { cookie: cookies.nora })).status, 404, path);
  assert.equal((await hosted.call("GET", P + "/gate-rules", { json: undefined })).status, 401);
});

test("TB-073 AC9: hosted, the override needs quarantine.manage (Member 403, Lead 201); external accounts 403 and read no name; a non-member gets 404", async () => {
  // The rules saved by the test above allow one failure: two failures fail the gate.
  const run = finished(hosted, hostedProject, [result("A01", "failed"), result("A02", "failed")]);
  const O = `/runs/${run}/gate/override`;
  const stored = () => (hosted.db.prepare("SELECT COUNT(*) AS n FROM gate_overrides WHERE run_id = ?").get(run) as { n: number }).n;
  const anonymous = await hosted.call("POST", O, { json: { reason: REASON } });
  assert.deepEqual([anonymous.status, anonymous.json?.error], [401, "login-required"]);
  for (const who of ["mia", "client"]) {
    const refused = await hosted.call("POST", O, { cookie: cookies[who], json: { reason: REASON } });
    assert.deepEqual([refused.status, refused.json?.error], [403, "forbidden"], who);
  }
  assert.equal((await hosted.call("POST", O, { cookie: cookies.nora, json: { reason: REASON } })).status, 404);
  assert.equal(stored(), 0, "refused overrides store nothing");
  // A refused permission comes before the body: a Member with a bad reason is 403, not 400.
  assert.equal((await hosted.call("POST", O, { cookie: cookies.mia, json: { reason: "no" } })).status, 403);

  const made = await hosted.call("POST", O, { cookie: cookies.lena, json: { reason: REASON } });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(made.json.decision, "overridden");
  assert.equal(made.json.override.byName, "lena");
  assert.equal(stored(), 1);
  for (const who of ["lena", "mia"]) assert.equal((await hosted.call("GET", `/runs/${run}/gate`, { cookie: cookies[who] })).json.override.byName, "lena", who);
  const external = await hosted.call("GET", `/runs/${run}/gate`, { cookie: cookies.client });
  assert.equal(external.status, 200);
  assert.equal(external.json.decision, "overridden");
  assert.equal(external.json.override.byName, null);
  assert.equal(JSON.stringify(external.json).includes("lena"), false);
  assert.equal((await hosted.call("GET", `/runs/${run}/gate`, { cookie: cookies.nora })).status, 404);
  // A second Lead override is the 409, not a second row.
  const again = await hosted.call("POST", O, { cookie: cookies.lena, json: { reason: REASON + " again" } });
  assert.deepEqual([again.status, again.json.error], [409, "already-overridden"]);
});

// ---------- audit and integrity ----------

test("TB-073 AC12: gate.rules {projectId, version} and gate.override {projectId, runId} name the actor and never carry the reason or the note", async () => {
  const project = await newProject(hosted, cookies.admin);
  setMember(hosted.db, project, { username: "lena", roleId: "lead" });
  const note = "Note text that must not be copied into the audit log";
  const reason = "Reason text that must not be copied into the audit log";
  const saved = await hosted.call("PUT", `/projects/${project}/gate-rules`, { cookie: cookies.lena, json: { baseVersion: 0, rules: { ...RULES, maxFailed: 3 }, note } });
  assert.equal(saved.status, 200);
  const run = failedRun(hosted, project);
  await hosted.call("PUT", `/projects/${project}/gate-rules`, { cookie: cookies.lena, json: { baseVersion: 1, rules: RULES } });
  assert.equal((await hosted.call("POST", `/runs/${run}/gate/override`, { cookie: cookies.lena, json: { reason } })).status, 201);

  const rules = auditRows(hosted.db, "gate.rules").filter((row) => row.target === project);
  assert.deepEqual(rules.map((row) => row.detail), [{ projectId: project, version: 1 }, { projectId: project, version: 2 }]);
  const overrides = auditRows(hosted.db, "gate.override").filter((row) => row.target === run);
  assert.equal(overrides.length, 1);
  assert.deepEqual(overrides[0]!.detail, { projectId: project, runId: run });
  for (const row of [...rules, ...overrides]) {
    assert.equal(row.actor_kind, "account");
    assert.equal(row.actor_name, "lena");
    assert.equal(row.project_id, project, "the project filter finds it");
  }
  const everything = JSON.stringify(hosted.db.prepare("SELECT * FROM audit_log").all());
  assert.ok(!everything.includes(reason) && !everything.includes(note), "neither text is anywhere in the audit log");
  // Refused calls leave no row.
  const count = () => auditRows(hosted.db, "gate.override").length + auditRows(hosted.db, "gate.rules").length;
  const total = count();
  await hosted.call("POST", `/runs/${run}/gate/override`, { cookie: cookies.lena, json: { reason } });
  await hosted.call("PUT", `/projects/${project}/gate-rules`, { cookie: cookies.lena, json: { baseVersion: 0, rules: RULES } });
  await hosted.call("PUT", `/projects/${project}/gate-rules`, { cookie: cookies.mia, json: { baseVersion: 2, rules: RULES } });
  assert.equal(count(), total);

  // Local mode names the local actor.
  const localProject = await newProject(local);
  await local.call("PUT", `/projects/${localProject}/gate-rules`, { json: { baseVersion: 0, rules: RULES } });
  const localRun = failedRun(local, localProject);
  await local.call("POST", `/runs/${localRun}/gate/override`, { json: { reason } });
  assert.ok(auditRows(local.db, "gate.rules").some((row) => row.target === localProject && row.actor_kind === "local"));
  assert.ok(auditRows(local.db, "gate.override").some((row) => row.target === localRun && row.actor_kind === "local"));
});

test("TB-073 AC13: no route changes or removes a rule version or an override; an UPDATE in SQL fails and leaves the row", async () => {
  const project = await newProject(local);
  const P = `/projects/${project}`;
  await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 0, rules: RULES, note: "kept" } });
  const run = failedRun(local, project);
  await local.call("POST", `/runs/${run}/gate/override`, { json: { reason: REASON } });
  const snapshot = () => JSON.stringify([local.db.prepare("SELECT * FROM gate_rules WHERE project_id = ?").all(project), local.db.prepare("SELECT * FROM gate_overrides WHERE run_id = ?").all(run)]);
  const before = snapshot();
  // The same URLs with other methods: no route answers them.
  for (const [method, path, json] of [
    ["PATCH", P + "/gate-rules", { baseVersion: 1, rules: RULES }],
    ["DELETE", P + "/gate-rules", undefined],
    ["PUT", P + "/gate-rules/history", { baseVersion: 1, rules: RULES }],
    ["DELETE", P + "/gate-rules/history", undefined],
    ["PUT", `/runs/${run}/gate/override`, { reason: "A changed reason text" }],
    ["PATCH", `/runs/${run}/gate/override`, { reason: "A changed reason text" }],
    ["DELETE", `/runs/${run}/gate/override`, undefined],
    ["PUT", `/runs/${run}/gate`, { passed: true }],
    ["DELETE", `/runs/${run}/gate`, undefined],
  ] as const) {
    const reply = await local.call(method, path, json === undefined ? {} : { json });
    assert.ok(reply.status >= 400 && reply.status < 500, `${method} ${path}: ${reply.status}`);
  }
  assert.equal(snapshot(), before);
  for (const sql of ["UPDATE gate_rules SET rules = '{}'", "UPDATE gate_rules SET note = 'x'", "UPDATE gate_overrides SET reason = 'x'", "UPDATE gate_overrides SET evaluation = '{}'", "UPDATE gate_overrides SET by_name = 'x'"])
    assert.throws(() => local.db.exec(sql), /append-only/, sql);
  assert.equal(snapshot(), before);
});

test("TB-073 AC1: local mode needs no account for any gate call; a run of another project is not affected by this project's rules", async () => {
  const [a, b] = [await newProject(local), await newProject(local)];
  const runB = failedRun(local, b);
  await local.call("PUT", `/projects/${a}/gate-rules`, { json: { baseVersion: 0, rules: { ...RULES, maxFailed: 50 } } });
  const gate = (await local.call("GET", `/runs/${runB}/gate`)).json;
  assert.deepEqual([gate.ruleVersion, gate.passed, gate.checks[0].limit], [0, false, 0]);
  // The run list and report of a run still answer (the existing flows hold).
  assert.equal((await local.call("GET", `/runs/${runB}`)).status, 200);
  assert.equal((await local.call("GET", `/runs/${runB}/results`)).status, 200);
});

// ---------- the release readiness report ----------

test("TB-073 AC10: the release readiness report data holds the live gate of each suite and the override with the checks it overrode; an external account gets no name", async () => {
  const project = await newProject(hosted, cookies.admin);
  setMember(hosted.db, project, { username: "lena", roleId: "lead" });
  const suite = createSuite(hosted.db, project, { name: "UI", kind: "playwright" });
  const run = createRun(hosted.db, { projectId: project, suiteId: suite.id, label: "UI" });
  updateRunStatus(hosted.db, run.id, "running");
  saveResults(hosted.db, run.id, [result("A01", "failed"), result("B01", "passed")]);
  updateRunStatus(hosted.db, run.id, "failed");
  const reason = "Accepted for the beta: =SUM(1+1) <b>owner</b> signed off";
  assert.equal((await hosted.call("POST", `/runs/${run.id}/gate/override`, { cookie: cookies.lena, json: { reason } })).status, 201);
  // Rules change afterwards: the live checks move, the override keeps what it saw.
  assert.equal((await hosted.call("PUT", `/projects/${project}/gate-rules`, { cookie: cookies.lena, json: { baseVersion: 0, rules: { maxFailed: 0, minPassRate: 99, maxFlaky: null, requireEnvironment: true } } })).status, 200);

  const day = 86_400_000;
  const request = { projectId: project, kind: "gate" as const, from: new Date(Date.now() - day).toISOString(), to: new Date(Date.now() + day).toISOString() };
  const internal = buildReportData(hosted.db, request);
  assert.equal(internal.gates?.length, 1);
  const gate = internal.gates![0]!;
  assert.deepEqual([gate.suite, gate.runId, gate.ruleVersion, gate.decision], ["UI", run.id, 1, "overridden"]);
  assert.deepEqual(gate.checks.map((check) => [check.rule, check.met]), [["maxFailed", false], ["minPassRate", false], ["maxFlaky", true], ["requireEnvironment", false]]);
  assert.deepEqual([gate.override?.reason, gate.override?.byName, gate.override?.ruleVersion], [reason, "lena", 0]);
  assert.deepEqual(gate.override?.checks.map((check) => [check.rule, check.limit, check.met]), [["maxFailed", 0, false], ["minPassRate", null, true], ["maxFlaky", null, true], ["requireEnvironment", false, true]]);

  const external = buildReportData(hosted.db, { ...request, external: true });
  assert.equal(external.gates![0]!.override?.byName, null);
  assert.ok(!JSON.stringify(external.gates).includes("lena"));

  // Rendered: the reason is text, the name is there for an internal reader and not for an external one.
  const html = renderHtml("gate", "formal", internal);
  assert.ok(html.includes("Accepted for the beta"));
  assert.ok(!html.includes("<b>owner</b>") && html.includes("&lt;b&gt;owner&lt;/b&gt;"));
  assert.ok(html.includes("lena"));
  assert.ok(!renderHtml("gate", "formal", external).includes("lena"));
  // A project without suites that ran: no gate rows, and the report still builds.
  const bare = await newProject(local);
  assert.deepEqual(buildReportData(local.db, { ...request, projectId: bare }).gates, []);
  // Other kinds carry no gate section.
  assert.equal(buildReportData(hosted.db, { ...request, kind: "summary" }).gates, undefined);
});

// ---------- round 2: the gate the person read, and runs that did not finish ----------

test("TB-073: override with the fingerprint the person read: after the quarantine or the rules change, the old one is 409 gate-changed and stores nothing; the new one is 201; none means the live gate", async () => {
  const project = await newProject(local);
  const P = `/projects/${project}`;
  const run = finished(local, project, [result("A01", "failed"), result("B01", "failed"), result("C01", "passed")]);
  const read = async () => (await local.call("GET", `/runs/${run}/gate`)).json as { fingerprint: string; decision: string };
  const stored = () => (local.db.prepare("SELECT COUNT(*) AS n FROM gate_overrides WHERE run_id = ?").get(run) as { n: number }).n;
  const post = (fingerprint?: unknown) => local.call("POST", `/runs/${run}/gate/override`, { json: { reason: REASON, ...(fingerprint === undefined ? {} : { fingerprint }) } });

  const first = (await read()).fingerprint;
  assert.equal(typeof first, "string");
  assert.equal((await read()).fingerprint, first, "stable across reads");
  assert.equal((await local.call("PUT", P + "/quarantine", { json: { caseKey: "A01", reason: "Known flake", owner: "QA", days: 7 } })).status, 200);
  const second = await read();
  assert.equal(second.decision, "failed", "B01 still blocks");
  assert.notEqual(second.fingerprint, first);
  const stale = await post(first);
  assert.deepEqual([stale.status, stale.json], [409, { error: "gate-changed" }]);
  assert.equal(stored(), 0);

  // Rules change too.
  assert.equal((await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 0, rules: { ...RULES, minPassRate: 10 } } })).status, 200);
  const third = (await read()).fingerprint;
  assert.notEqual(third, second.fingerprint);
  assert.equal((await post(second.fingerprint)).status, 409);
  assert.equal((await post("not a fingerprint")).status, 409);
  assert.deepEqual([(await post(12345)).status, (await post(12345)).json], [400, { error: "invalid", field: "fingerprint" }]);
  assert.equal(stored(), 0);

  const made = await post(third);
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(made.json.decision, "overridden");
  assert.equal(made.json.override.evaluation.ruleVersion, 1);
  assert.equal(stored(), 1);

  // No fingerprint: the live gate (a fresh run).
  const other = finished(local, project, [result("D01", "failed"), result("E01", "failed")]);
  assert.equal((await local.call("POST", `/runs/${other}/gate/override`, { json: { reason: REASON } })).status, 201);
});

test("TB-073: an errored or a cancelled run answers 409 run-not-finished to an override and stores nothing", async () => {
  const project = await newProject(local);
  for (const status of ["error", "cancelled"] as const) {
    const run = createRun(local.db, { projectId: project, suiteId: null, label: status + " " + ++counter });
    updateRunStatus(local.db, run.id, "running");
    updateRunStatus(local.db, run.id, status);
    const refused = await local.call("POST", `/runs/${run.id}/gate/override`, { json: { reason: REASON } });
    assert.deepEqual([refused.status, refused.json], [409, { error: "run-not-finished" }], status);
    assert.equal((local.db.prepare("SELECT COUNT(*) AS n FROM gate_overrides WHERE run_id = ?").get(run.id) as { n: number }).n, 0);
    assert.equal((await local.call("GET", `/runs/${run.id}/gate`)).json.override, null);
  }
});

test("TB-073: a hosted Lead's override with a stale fingerprint is 409 and a Member is still 403 first", async () => {
  const run = finished(hosted, hostedProject, [result("A01", "failed"), result("A02", "failed"), result("A03", "failed")]);
  const read = async () => (await hosted.call("GET", `/runs/${run}/gate`, { cookie: cookies.lena })).json.fingerprint as string;
  const old = await read();
  await hosted.call("PUT", `/projects/${hostedProject}/quarantine`, { cookie: cookies.lena, json: { caseKey: "A01", reason: "Known flake", owner: "QA", days: 7 } });
  assert.equal((await hosted.call("POST", `/runs/${run}/gate/override`, { cookie: cookies.mia, json: { reason: REASON, fingerprint: old } })).status, 403);
  assert.equal((await hosted.call("POST", `/runs/${run}/gate/override`, { cookie: cookies.lena, json: { reason: REASON, fingerprint: old } })).status, 409);
  assert.equal((await hosted.call("POST", `/runs/${run}/gate/override`, { cookie: cookies.lena, json: { reason: REASON, fingerprint: await read() } })).status, 201);
});

test("TB-073: the run report data carries the gate decision, the checks and the override; an external account gets no name", async () => {
  const project = await newProject(local);
  const run = failedRun(local, project);
  const before = buildReportData(local.db, { projectId: project, kind: "run", runId: run }).run!.gate!;
  assert.deepEqual([before.decision, before.passed, before.blocking, before.override ?? null], ["failed", false, 1, null]);
  assert.deepEqual(before.checks?.map((check) => check.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"]);
  assert.equal((await local.call("POST", `/runs/${run}/gate/override`, { json: { reason: REASON } })).status, 201);
  const after = buildReportData(local.db, { projectId: project, kind: "run", runId: run }).run!.gate!;
  assert.deepEqual([after.decision, after.passed, after.override?.reason], ["overridden", false, REASON]);
  const external = buildReportData(local.db, { projectId: project, kind: "run", runId: run, external: true }).run!.gate!;
  assert.equal(external.override?.byName, null);
});

test("TB-073: an override is refused in a fixed order: reason 400, then run-not-finished, gate-passed, already-overridden, gate-changed", async () => {
  const project = await newProject(local);
  const P = `/projects/${project}`;
  const post = (run: string, reason: unknown, fingerprint?: unknown) => local.call("POST", `/runs/${run}/gate/override`, { json: { reason, ...(fingerprint === undefined ? {} : { fingerprint }) } });
  const answer = async (run: string, reason: unknown, fingerprint?: unknown) => {
    const reply = await post(run, reason, fingerprint);
    return [reply.status, reply.json?.error, reply.json?.field];
  };
  const stale = "0".repeat(64);
  // 1. A bad reason is 400 before anything else, even on a queued run with a stale fingerprint.
  const queued = createRun(local.db, { projectId: project, suiteId: null, label: "Queued " + ++counter });
  assert.deepEqual(await answer(queued.id, "short", stale), [400, "invalid", "reason"]);
  // 2. Then run-not-finished (before gate-passed and gate-changed).
  assert.deepEqual(await answer(queued.id, REASON, stale), [409, "run-not-finished", undefined]);
  // 3. Then gate-passed (before gate-changed).
  const green = finished(local, project, [result("B01", "passed")]);
  assert.deepEqual(await answer(green, REASON, stale), [409, "gate-passed", undefined]);
  // 4. Then already-overridden (before gate-changed).
  const run = failedRun(local, project);
  assert.equal((await post(run, REASON)).status, 201);
  assert.deepEqual(await answer(run, REASON, stale), [409, "already-overridden", undefined]);
  // gate-passed comes before already-overridden: once the live gate passes, there is nothing to override.
  await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 0, rules: { ...RULES, maxFailed: 9 } } });
  assert.deepEqual(await answer(run, REASON), [409, "gate-passed", undefined]);
  // 5. Last, gate-changed, with nothing stored.
  const other = failedRun(local, project);
  await local.call("PUT", P + "/gate-rules", { json: { baseVersion: 1, rules: RULES } });
  assert.deepEqual(await answer(other, REASON, stale), [409, "gate-changed", undefined]);
  assert.equal((local.db.prepare("SELECT COUNT(*) AS n FROM gate_overrides WHERE run_id = ?").get(other) as { n: number }).n, 0);
  assert.deepEqual(await answer(other, REASON, 12345), [400, "invalid", "fingerprint"]);
  assert.deepEqual(await answer(other, REASON, ["x"]), [400, "invalid", "fingerprint"]);
});
