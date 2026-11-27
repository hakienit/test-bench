// TB-077b (ADR 0061): performance budgets are optional keys of the gate rule versions and add checks to the gate of a Lighthouse
// run. One local and one hosted server in this process; rules, gates, overrides, plans and decisions go through HTTP, projects,
// suites, runs and metric rows are seeded with the core functions on the server's own database. No sleeps. Criteria numbers are
// the spec's; the rule maths at its edges is proven in packages/core/src/gate.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createCase, createEnvironment, createRun, createSuite, type Db, ingestResults, openDb, prepareDataDir, saveResults, saveRunMetrics, setMember, updateRunStatus } from "@test-bench/core";
import { renderDocx, renderHtml } from "@test-bench/reports";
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
}
interface Instance {
  db: Db;
  call(method: string, path: string, options?: { cookie?: string; json?: unknown }): Promise<Reply & { cookie: string }>;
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

const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
const FOUR_JSON = '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}';
const BUDGETS = { maxLcpMs: 2500, maxTbtMs: 200, maxCls: 0.1, minPerformanceScore: 80 };
const BUDGET_RULES = ["maxLcpMs", "maxTbtMs", "maxCls", "minPerformanceScore"];
const REASON = "Release approved by the product owner";
const STEPS = [{ action: "a", expected: "b" }];
const result = (caseId: string, status: "passed" | "failed") => ({ caseId, title: caseId, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: status === "failed" ? "assertion-failed" : null, message: null });
const NO_METRICS = { lcpMs: null, fcpMs: null, tbtMs: null, speedIndexMs: null, cls: null, performance: null, accessibility: null, bestPractices: null, seo: null };
const urlRow = (url: string, over: Record<string, number | null> = {}) => ({ url, runs: 1, ...NO_METRICS, lcpMs: 2000, fcpMs: 1000, tbtMs: 100, speedIndexMs: 3000, cls: 0.05, performance: 90, accessibility: 90, bestPractices: 90, seo: 90, ...over });
const SLOW = urlRow("https://shop.example.test/cart", { lcpMs: 3100, tbtMs: 400, cls: 0.4, performance: 72 });
const FAST = urlRow("https://shop.example.test/", { lcpMs: 1500, tbtMs: 50, cls: 0.01, performance: 95 });

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};
const unique = (label: string) => `${label} ${++counter}`;

/** One way to run: the instance, the cookie of a person who may do everything in the project, and the project. */
interface Mode {
  name: string;
  inst: Instance;
  cookie: string | undefined;
  project: string;
}
const withCookie = (mode: { cookie: string | undefined }, json?: unknown) => ({ ...(mode.cookie ? { cookie: mode.cookie } : {}), ...(json !== undefined ? { json } : {}) });
const newHostedProject = async () => {
  const id = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: unique("Budget"), lead: "admin" } })).json.id as string;
  for (const [username, roleId] of [["lena", "lead"], ["mia", "member"], ["client", "viewer"]] as const) setMember(hosted.db, id, { username, roleId });
  return id;
};
const modes = async (): Promise<Mode[]> => [
  { name: "local", inst: local, cookie: undefined, project: (await local.call("POST", "/projects", { json: { name: unique("Budget") } })).json.id },
  { name: "hosted lead", inst: hosted, cookie: cookies.lena, project: await newHostedProject() },
];
const putRules = (mode: Mode, baseVersion: number, rules: unknown, note?: string) => mode.inst.call("PUT", `/projects/${mode.project}/gate-rules`, withCookie(mode, { baseVersion, rules, ...(note === undefined ? {} : { note }) }));
const getGate = (mode: Mode, run: string, cookie = mode.cookie) => mode.inst.call("GET", `/runs/${run}/gate`, { ...(cookie ? { cookie } : {}) });
const storedRules = (db: Db, project: string, version: number) => (db.prepare("SELECT rules FROM gate_rules WHERE project_id = ? AND version = ?").get(project, version) as { rules: string } | undefined)?.rules;
const versionCount = (db: Db, project: string) => (db.prepare("SELECT COUNT(*) AS n FROM gate_rules WHERE project_id = ?").get(project) as { n: number }).n;
const auditCount = (db: Db, project: string) => (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'gate.rules' AND target = ?").get(project) as { n: number }).n;
const budgetOf = (gate: Json) => (gate.checks as Json[]).filter((check) => BUDGET_RULES.includes(check.rule)).map((check) => [check.rule, check.limit, check.actual, check.met]);

/** A native Lighthouse suite and a finished run of it with one passed result and these rows (none: no rows). */
const lighthouse = (mode: Mode, rows: unknown[] | null, over: { environmentId?: string | null; suiteId?: string; status?: "passed" | "failed"; failing?: boolean } = {}) => {
  const db = mode.inst.db;
  const suiteId = over.suiteId ?? createSuite(db, mode.project, { name: unique("Lighthouse"), kind: "lighthouse" }).id;
  const run = createRun(db, { projectId: mode.project, suiteId, label: unique("LH"), target: "all", status: "running", environmentId: over.environmentId ?? null });
  saveResults(db, run.id, [result("P1", over.failing ? "failed" : "passed")]);
  if (rows) assert.equal(saveRunMetrics(db, run.id, suiteId, { rows: rows as never, truncated: false }), true);
  updateRunStatus(db, run.id, over.status ?? "passed");
  return { id: run.id, suiteId };
};

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-077b-"));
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
    { username: "nora", name: "Nora Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ]) assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  for (const username of ["lena", "mia", "nora", "client"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

// ---------- 25, 26, 27: saving rules ----------

test("AC25, AC26: a save with the four keys only is version n+1 and stores exactly the four-key JSON; GET and history carry no budget key", async () => {
  for (const mode of await modes()) {
    const saved = await putRules(mode, 0, FOUR);
    assert.equal(saved.status, 200, mode.name + JSON.stringify(saved.json));
    assert.equal(saved.json.version, 1);
    assert.equal(storedRules(mode.inst.db, mode.project, 1), FOUR_JSON, mode.name + ": the same bytes the code before this change stored");
    // Explicit nulls mean off and are not stored either.
    const nulls = await putRules(mode, 1, { ...FOUR, maxLcpMs: null, maxTbtMs: null, maxCls: null, minPerformanceScore: null });
    assert.equal(nulls.status, 200, mode.name);
    assert.equal(storedRules(mode.inst.db, mode.project, 2), FOUR_JSON, mode.name);
    for (const body of [saved.json.rules, nulls.json.rules, (await mode.inst.call("GET", `/projects/${mode.project}/gate-rules`, withCookie(mode))).json.rules, ...(await mode.inst.call("GET", `/projects/${mode.project}/gate-rules/history`, withCookie(mode))).json.map((item: Json) => item.rules)])
      assert.deepEqual(Object.keys(body), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"], mode.name);
  }
});

test("AC25: a four-key version already stored, on a Lighthouse run with rows that would breach any budget: checks, passed and fingerprint equal the TB-073 formula over the HTTP answer", async () => {
  const { createHash } = await import("node:crypto");
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    const run = lighthouse(mode, [urlRow("https://shop.example.test/", { lcpMs: 99_999, cls: 9, performance: 1 })]);
    const gate = (await getGate(mode, run.id)).json;
    const checks = '[{"rule":"maxFailed","limit":0,"actual":0,"met":true},{"rule":"minPassRate","limit":null,"actual":100,"met":true},{"rule":"maxFlaky","limit":null,"actual":0,"met":true},{"rule":"requireEnvironment","limit":false,"actual":null,"met":true}]';
    assert.equal(JSON.stringify(gate.checks), checks, mode.name);
    assert.equal(gate.passed, true, mode.name);
    assert.equal(gate.fingerprint, createHash("sha256").update(`{"ruleVersion":1,"checks":${checks},"quarantined":[]}`).digest("hex"), mode.name);
  }
});

test("AC27: budgets in range are the next version in the contract's key order; earlier versions read unchanged; the audit row is as before", async () => {
  for (const mode of await modes()) {
    const first = await putRules(mode, 0, FOUR);
    assert.equal(first.status, 200);
    const scrambled = { minPerformanceScore: 85, maxCls: 0.25, requireEnvironment: true, maxTbtMs: 300, maxLcpMs: 4000, maxFlaky: null, minPassRate: 99.5, maxFailed: 2 };
    const second = await putRules(mode, 1, scrambled, "Budgets on");
    assert.equal(second.status, 200, mode.name + JSON.stringify(second.json));
    assert.equal(second.json.version, 2);
    assert.deepEqual(Object.keys(second.json.rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "maxLcpMs", "maxTbtMs", "maxCls", "minPerformanceScore"], mode.name);
    assert.equal(storedRules(mode.inst.db, mode.project, 2), '{"maxFailed":2,"minPassRate":99.5,"maxFlaky":null,"requireEnvironment":true,"maxLcpMs":4000,"maxTbtMs":300,"maxCls":0.25,"minPerformanceScore":85}');
    assert.equal(second.json.note, "Budgets on");
    assert.deepEqual((await mode.inst.call("GET", `/projects/${mode.project}/gate-rules`, withCookie(mode))).json, second.json, mode.name);
    const history = (await mode.inst.call("GET", `/projects/${mode.project}/gate-rules/history`, withCookie(mode))).json as Json[];
    assert.deepEqual(history.map((item) => item.version), [2, 1]);
    assert.deepEqual(history[1].rules, FOUR, "version 1 reads unchanged");
    assert.equal(storedRules(mode.inst.db, mode.project, 1), FOUR_JSON);
    // Only the budgets that are on are in the answer.
    const third = await putRules(mode, 2, { ...FOUR, maxCls: 0 });
    assert.deepEqual(third.json.rules, { ...FOUR, maxCls: 0 }, "zero is a limit");
    const audit = (mode.inst.db.prepare("SELECT detail FROM audit_log WHERE action = 'gate.rules' AND target = ? ORDER BY id").all(mode.project) as Array<{ detail: string }>).map((row) => row.detail);
    assert.deepEqual(audit.map((detail) => JSON.parse(detail)), [1, 2, 3].map((version) => ({ projectId: mode.project, version })), mode.name);
    assert.ok(!audit.join("").includes("4000") && !audit.join("").includes("Budgets on"), "no budget value and no note in the audit log");
  }
});

// ---------- 28: refusals ----------

test("AC28: every bad kind of every budget, a fourth decimal on maxCls and an unknown key answer 400 invalid with field rules.<key>; nothing is stored", async () => {
  for (const mode of await modes()) {
    const bad: Array<[string, unknown[]]> = [
      ["maxLcpMs", [0, -1, 600_001, 1.5, "2500", true, false, [], {}]],
      ["maxTbtMs", [0, -1, 600_001, 0.5, "200", true, [], {}]],
      ["maxCls", [-0.001, 10.001, 11, 0.0001, 0.1234, 1.0005, "0.1", true, [], {}]],
      ["minPerformanceScore", [-1, 101, 50.5, 0.5, "90", true, [], {}]],
    ];
    for (const [key, values] of bad)
      for (const value of values) {
        const reply = await putRules(mode, 0, { ...FOUR, [key]: value });
        assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "rules." + key }], `${mode.name} ${key}: ${JSON.stringify(value)}`);
      }
    for (const key of ["maxLcp", "maxInpMs", "minAccessibilityScore"]) {
      const reply = await putRules(mode, 0, { ...FOUR, [key]: 1 });
      assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "rules." + key }], mode.name + " unknown " + key);
    }
    assert.deepEqual((await putRules(mode, 0, { ...FOUR, maxLcpMs: 2500, maxCls: 99 })).json, { error: "invalid", field: "rules.maxCls" }, "one bad budget refuses the whole save");
    assert.equal(versionCount(mode.inst.db, mode.project), 0, mode.name + ": nothing stored");
    assert.equal(auditCount(mode.inst.db, mode.project), 0, mode.name);
    assert.equal((await mode.inst.call("GET", `/projects/${mode.project}/gate-rules`, withCookie(mode))).json.version, 0);
    // The edges are accepted, and the same save with the budget removed is fine.
    assert.equal((await putRules(mode, 0, { ...FOUR, maxLcpMs: 1, maxTbtMs: 600_000, maxCls: 10, minPerformanceScore: 0 })).status, 200, mode.name);
    assert.equal((await putRules(mode, 1, { ...FOUR, maxCls: 0.001, minPerformanceScore: 100 })).status, 200, mode.name);
  }
});

// ---------- 29: races ----------

test("AC29: two saves on one base version give one 200 and one 409 version-changed; a stale base stores nothing", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    const both = await Promise.all([putRules(mode, 1, { ...FOUR, maxLcpMs: 2500 }), putRules(mode, 1, { ...FOUR, maxCls: 0.2 })]);
    assert.deepEqual(both.map((reply) => reply.status).sort(), [200, 409], mode.name);
    assert.deepEqual(both.find((reply) => reply.status === 409)!.json, { error: "version-changed" });
    assert.equal(versionCount(mode.inst.db, mode.project), 2, mode.name);
    assert.equal(auditCount(mode.inst.db, mode.project), 2, mode.name);
    for (const baseVersion of [0, 1, 7]) assert.deepEqual((await putRules(mode, baseVersion, { ...FOUR, maxTbtMs: 100 })).json, { error: "version-changed" }, mode.name + " base " + baseVersion);
    assert.equal(versionCount(mode.inst.db, mode.project), 2);
  }
});

// ---------- 30: permissions ----------

test("AC30: hosted, saving budgets needs settings.manage: no session 401, Member 403, external 403, non-member 404, Lead 200; a refusal comes before the body is read and stores nothing", async () => {
  const project = await newHostedProject();
  const put = (cookie: string | undefined, rules: unknown) => hosted.call("PUT", `/projects/${project}/gate-rules`, { ...(cookie ? { cookie } : {}), json: { baseVersion: 0, rules } });
  const anonymous = await put(undefined, { ...FOUR, maxLcpMs: 2500 });
  assert.deepEqual([anonymous.status, anonymous.json?.error], [401, "login-required"]);
  for (const [who, status, error] of [["mia", 403, "forbidden"], ["client", 403, "forbidden"], ["nora", 404, "not-found"]] as const) {
    for (const rules of [{ ...FOUR, maxLcpMs: 2500 }, { ...FOUR, maxLcpMs: -5 }]) {
      const refused = await put(cookies[who], rules);
      assert.deepEqual([refused.status, refused.json?.error], [status, error], `${who} ${JSON.stringify(rules)}`);
    }
  }
  assert.equal(versionCount(hosted.db, project), 0);
  assert.equal(auditCount(hosted.db, project), 0);
  const saved = await put(cookies.lena, { ...FOUR, maxLcpMs: 2500 });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.createdByName, "lena");
  assert.equal(saved.json.rules.maxLcpMs, 2500);
  // Reads: a member and an external account see the budget; the author is withheld from the external account as before.
  const member = await hosted.call("GET", `/projects/${project}/gate-rules`, { cookie: cookies.mia });
  assert.deepEqual([member.status, member.json.rules.maxLcpMs, member.json.createdByName], [200, 2500, "lena"]);
  const external = await hosted.call("GET", `/projects/${project}/gate-rules`, { cookie: cookies.client });
  assert.deepEqual([external.status, external.json.rules.maxLcpMs, external.json.createdByName], [200, 2500, null]);
  assert.equal((await hosted.call("GET", `/projects/${project}/gate-rules`, { cookie: cookies.nora })).status, 404);
});

// ---------- 31, 32, 33, 33a, 34: the gate of a run ----------

test("AC31, AC32: a Lighthouse run under budgets has one check per budget that is on, after the four, with the worst value over its URLs", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, ...BUDGETS })).status, 200);
    const within = lighthouse(mode, [FAST, urlRow("https://shop.example.test/about", { lcpMs: 2500, tbtMs: 200, cls: 0.1, performance: 80 })]);
    const ok = (await getGate(mode, within.id)).json;
    assert.deepEqual(ok.checks.map((check: Json) => check.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", ...BUDGET_RULES], mode.name);
    for (const check of ok.checks) assert.deepEqual(Object.keys(check), ["rule", "limit", "actual", "met"], mode.name + " " + check.rule);
    assert.deepEqual(budgetOf(ok), [["maxLcpMs", 2500, 2500, true], ["maxTbtMs", 200, 200, true], ["maxCls", 0.1, 0.1, true], ["minPerformanceScore", 80, 80, true]], mode.name + ": equal to the limit is met");
    assert.deepEqual([ok.passed, ok.decision], [true, "passed"]);
    // One URL breaches, the other is within: not met, the actual is the breaching value.
    const mixed = lighthouse(mode, [FAST, SLOW]);
    const bad = (await getGate(mode, mixed.id)).json;
    assert.deepEqual(budgetOf(bad), [["maxLcpMs", 2500, 3100, false], ["maxTbtMs", 200, 400, false], ["maxCls", 0.1, 0.4, false], ["minPerformanceScore", 80, 72, false]], mode.name);
    assert.deepEqual([bad.passed, bad.decision], [false, "failed"]);
    // Only the budgets that are on.
    assert.equal((await putRules(mode, 1, { ...FOUR, maxCls: 0.5 })).status, 200);
    assert.deepEqual(budgetOf((await getGate(mode, mixed.id)).json), [["maxCls", 0.5, 0.4, true]], mode.name);
  }
});

test("AC33, AC33a: no metric rows fail every budget that is set with actual null; a null on one URL is never a pass and a breaching value wins over it", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, ...BUDGETS })).status, 200);
    const none = (await getGate(mode, lighthouse(mode, null).id)).json;
    assert.deepEqual(budgetOf(none), [["maxLcpMs", 2500, null, false], ["maxTbtMs", 200, null, false], ["maxCls", 0.1, null, false], ["minPerformanceScore", 80, null, false]], mode.name);
    assert.deepEqual([none.passed, none.decision], [false, "failed"], mode.name);
    const NULLS = urlRow("https://shop.example.test/nulls", { lcpMs: null, tbtMs: null, cls: null, performance: null });
    const withinAndNull = (await getGate(mode, lighthouse(mode, [NULLS, FAST]).id)).json;
    assert.deepEqual(budgetOf(withinAndNull), [["maxLcpMs", 2500, null, false], ["maxTbtMs", 200, null, false], ["maxCls", 0.1, null, false], ["minPerformanceScore", 80, null, false]], mode.name);
    assert.equal(withinAndNull.passed, false);
    const breachAndNull = (await getGate(mode, lighthouse(mode, [NULLS, SLOW]).id)).json;
    assert.deepEqual(budgetOf(breachAndNull), [["maxLcpMs", 2500, 3100, false], ["maxTbtMs", 200, 400, false], ["maxCls", 0.1, 0.4, false], ["minPerformanceScore", 80, 72, false]], mode.name);
  }
});

test("AC34: with budgets set, a Vitest, a Playwright and an ingested run have no budget check and read as before", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, ...BUDGETS })).status, 200);
    const db = mode.inst.db;
    const native = (kind: "vitest" | "playwright") => {
      const suite = createSuite(db, mode.project, { name: unique(kind), kind });
      const run = createRun(db, { projectId: mode.project, suiteId: suite.id, label: kind, status: "running" });
      saveResults(db, run.id, [result("P1", "passed")]);
      updateRunStatus(db, run.id, "passed");
      return run.id;
    };
    const runs: Array<[string, string]> = [
      ["vitest", native("vitest")],
      ["playwright", native("playwright")],
      ["ingested", ingestResults(db, mode.project, { label: unique("CI"), results: [result("A", "passed")] }).id],
    ];
    for (const [label, id] of runs) {
      const gate = (await getGate(mode, id)).json;
      assert.deepEqual(gate.checks.map((check: Json) => check.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"], mode.name + " " + label);
      assert.deepEqual([gate.passed, gate.ruleVersion], [true, 1], mode.name + " " + label);
    }
  }
});

test("AC31, AC33: hosted, a member and an external account read the same budget checks; a non-member gets 404", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted lead", inst: hosted, cookie: cookies.lena, project };
  assert.equal((await putRules(mode, 0, { ...FOUR, ...BUDGETS })).status, 200);
  const run = lighthouse(mode, [FAST, SLOW]);
  const bodies = [];
  for (const who of ["lena", "mia", "client", "admin"]) {
    const reply = await getGate(mode, run.id, cookies[who]);
    assert.equal(reply.status, 200, who);
    bodies.push(reply.json);
  }
  for (const body of bodies.slice(1)) assert.deepEqual(body.checks, bodies[0].checks);
  assert.equal(bodies[2].passed, false);
  assert.equal((await getGate(mode, run.id, cookies.nora)).status, 404);
});

// ---------- 35a: the report ----------

test("AC35a: the release readiness report data and its HTML form carry each budget check with its label, never the raw key; a run with no values reads Not measured", async () => {
  const mode = (await modes())[1]!;
  assert.equal((await putRules(mode, 0, { ...FOUR, ...BUDGETS })).status, 200);
  lighthouse(mode, [FAST, SLOW]);
  lighthouse(mode, null); // another suite whose run has no values
  const day = 86_400_000;
  const data = buildReportData(hosted.db, { projectId: mode.project, kind: "gate", from: new Date(Date.now() - day).toISOString(), to: new Date(Date.now() + day).toISOString() });
  assert.equal(data.gates?.length, 2);
  assert.deepEqual(data.gates![0]!.checks.map((check) => check.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", ...BUDGET_RULES]);
  const html = renderHtml("gate", "formal", data);
  const text = html.replace(/<[^>]+>/g, " ");
  for (const label of ["LCP at most (ms)", "TBT at most (ms)", "CLS at most", "Performance score at least"]) assert.ok(text.includes(label), label);
  for (const key of BUDGET_RULES) assert.ok(!html.includes(key), "no raw key " + key);
  assert.ok(text.includes("2500 ms") && text.includes("3100 ms"), "limit and actual with the unit");
  assert.ok(text.includes("Not met") && text.includes("Not measured"));
});

// ---------- 36, 36a: overrides ----------

test("AC36, AC36a, AC37: an override under a budget keeps its budget checks; changing the limit changes the live gate only; an override made before budgets keeps four checks", async () => {
  for (const mode of await modes()) {
    // Overridden before any budget exists: its evidence has the four checks.
    const before = lighthouse(mode, [FAST, SLOW], { status: "failed", failing: true });
    const old = await mode.inst.call("POST", `/runs/${before.id}/gate/override`, withCookie(mode, { reason: REASON }));
    assert.equal(old.status, 201, mode.name + JSON.stringify(old.json));
    assert.deepEqual(old.json.override.evaluation.checks.map((check: Json) => check.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"], mode.name);
    const oldEvidence = old.json.override.evaluation;

    assert.equal((await putRules(mode, 0, { ...FOUR, maxFailed: 5, maxLcpMs: 2500, minPerformanceScore: 80 })).status, 200);
    const afterRules = (await getGate(mode, before.id)).json;
    assert.deepEqual(afterRules.override.evaluation, oldEvidence, mode.name + " AC37: four checks as recorded");
    assert.deepEqual(budgetOf(afterRules).map((row) => row[0]), ["maxLcpMs", "minPerformanceScore"], "the live gate has the budgets");

    // A run overridden under the budget.
    const run = lighthouse(mode, [FAST, SLOW]);
    const made = await mode.inst.call("POST", `/runs/${run.id}/gate/override`, withCookie(mode, { reason: REASON, fingerprint: (await getGate(mode, run.id)).json.fingerprint }));
    assert.equal(made.status, 201, mode.name + JSON.stringify(made.json));
    const frozen = made.json.override.evaluation;
    assert.deepEqual(frozen.checks.filter((check: Json) => BUDGET_RULES.includes(check.rule)), [{ rule: "maxLcpMs", limit: 2500, actual: 3100, met: false }, { rule: "minPerformanceScore", limit: 80, actual: 72, met: false }], mode.name);
    const stored = () => (mode.inst.db.prepare("SELECT evaluation FROM gate_overrides WHERE run_id = ?").get(run.id) as { evaluation: string }).evaluation;
    const bytes = stored();
    // The limits move (AC36a): the live answer follows, the evidence is the same bytes.
    assert.equal((await putRules(mode, 1, { ...FOUR, maxFailed: 5, maxLcpMs: 4000, minPerformanceScore: 50 })).status, 200);
    const after = (await getGate(mode, run.id)).json;
    assert.deepEqual([after.decision, after.ruleVersion], ["passed", 2], mode.name);
    assert.deepEqual(budgetOf(after), [["maxLcpMs", 4000, 3100, true], ["minPerformanceScore", 50, 72, true]]);
    assert.deepEqual(after.override.evaluation, frozen, mode.name);
    assert.equal(stored(), bytes, mode.name + ": the stored row did not change");
  }
});

// ---------- 36b, 38: plans ----------

interface Rel {
  plan: Json;
  env: { id: string; name: string };
  suiteId: string;
}
/** A frozen plan with three scoped cases in an environment; `exitRuleVersion` pins its rules. */
const release = async (mode: Mode, exitRuleVersion?: number): Promise<Rel> => {
  const cases = [1, 2, 3].map((n) => createCase(mode.inst.db, mode.project, { key: `B${++counter}-${n}`, title: "Title", steps: STEPS }));
  const env = createEnvironment(mode.inst.db, mode.project, { name: unique("Env"), baseUrl: "http://localhost:3000" });
  const created = await mode.inst.call("POST", `/projects/${mode.project}/plans`, withCookie(mode, { name: unique("Release"), scope: { caseKeys: cases.map((item) => item.key), folders: [] }, environmentId: env.id, ...(exitRuleVersion === undefined ? {} : { exitRuleVersion }) }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const frozen = await mode.inst.call("POST", `/plans/${created.json.id}/baseline`, withCookie(mode, {}));
  assert.equal(frozen.status, 201, JSON.stringify(frozen.json));
  const suite = createSuite(mode.inst.db, mode.project, { name: unique("Lighthouse"), kind: "lighthouse" });
  return { plan: created.json, env, suiteId: suite.id };
};

test("AC36b: a decision recorded while a budget check failed keeps that check (limit, actual) in its stored evaluation; a later rule change does not alter it", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, maxLcpMs: 2500, minPerformanceScore: 80 })).status, 200);
    const r = await release(mode);
    lighthouse(mode, [FAST, SLOW], { suiteId: r.suiteId, environmentId: r.env.id });
    const ready = await mode.inst.call("GET", `/plans/${r.plan.id}/readiness`, withCookie(mode));
    assert.equal(ready.status, 200, JSON.stringify(ready.json));
    assert.equal(ready.json.gatePassed, false, mode.name);
    const evaluation = (ready.json.evaluations as Json[]).find((item) => item.suiteId === r.suiteId)!;
    assert.deepEqual(budgetOf(evaluation), [["maxLcpMs", 2500, 3100, false], ["minPerformanceScore", 80, 72, false]], mode.name);
    const decided = await mode.inst.call("POST", `/plans/${r.plan.id}/decision`, withCookie(mode, { decision: "no-go", reason: REASON, fingerprint: ready.json.fingerprint }));
    assert.equal(decided.status, 201, mode.name + JSON.stringify(decided.json));
    const recorded = (decided.json.decision.evaluations as Json[]).find((item) => item.suiteId === r.suiteId)!;
    assert.deepEqual(budgetOf(recorded), [["maxLcpMs", 2500, 3100, false], ["minPerformanceScore", 80, 72, false]], mode.name);
    assert.equal(decided.json.decision.gatePassed, false);
    const bytes = () => (mode.inst.db.prepare("SELECT * FROM plan_decisions WHERE plan_id = ?").all(r.plan.id) as unknown[]).map((row) => JSON.stringify(row)).join("|");
    const before = bytes();
    // The rule changes: the live readiness follows, the decision does not.
    assert.equal((await putRules(mode, 1, { ...FOUR, maxLcpMs: 5000, minPerformanceScore: 10 })).status, 200);
    const read = (await mode.inst.call("GET", `/plans/${r.plan.id}`, withCookie(mode))).json;
    assert.deepEqual(read.decision, decided.json.decision, mode.name);
    assert.equal(bytes(), before, mode.name + ": the stored decision is the same bytes");
    const live = (await mode.inst.call("GET", `/plans/${r.plan.id}/readiness`, withCookie(mode))).json;
    assert.deepEqual(budgetOf((live.evaluations as Json[]).find((item) => item.suiteId === r.suiteId)), [["maxLcpMs", 5000, 3100, true], ["minPerformanceScore", 10, 72, true]], mode.name);
  }
});

test("AC38: a plan pinned to a version without budgets reads that version's rules: no budget check and a passing gate; a plan on a version with budgets lists them", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200); // v1: none
    assert.equal((await putRules(mode, 1, { ...FOUR, maxLcpMs: 2500 })).status, 200); // v2: a budget
    const pinned = await release(mode, 1);
    const budgeted = await release(mode, 2);
    // One run of each plan's own suite (readiness reads every suite of the project, so both plans see both suites).
    const a = lighthouse(mode, [FAST, SLOW], { suiteId: pinned.suiteId, environmentId: pinned.env.id });
    lighthouse(mode, [FAST, SLOW], { suiteId: budgeted.suiteId, environmentId: budgeted.env.id });
    const readA = (await mode.inst.call("GET", `/plans/${pinned.plan.id}/readiness`, withCookie(mode))).json;
    const mine = (readA.evaluations as Json[]).find((item) => item.suiteId === pinned.suiteId)!;
    assert.equal(readA.ruleVersion, 1, mode.name);
    assert.deepEqual(mine.checks.map((check: Json) => check.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"], mode.name + ": budgets off on the pinned version");
    assert.equal(mine.runId, a.id);
    assert.equal(mine.decision, "passed");
    assert.equal(readA.currentRuleVersion, 2);
    const planA = (await mode.inst.call("GET", `/plans/${pinned.plan.id}`, withCookie(mode))).json;
    assert.deepEqual(Object.keys(planA.exitCriteria.rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"], mode.name);
    // The plan on version 2 has the budget in its exit criteria and in the check.
    const readB = (await mode.inst.call("GET", `/plans/${budgeted.plan.id}/readiness`, withCookie(mode))).json;
    assert.equal(readB.ruleVersion, 2);
    assert.deepEqual(budgetOf((readB.evaluations as Json[]).find((item) => item.suiteId === budgeted.suiteId)), [["maxLcpMs", 2500, 3100, false]], mode.name);
    assert.equal(readB.gatePassed, false);
    assert.equal((await mode.inst.call("GET", `/plans/${budgeted.plan.id}`, withCookie(mode))).json.exitCriteria.rules.maxLcpMs, 2500);
    // A plan with no pin follows the current rules: v2.
    const open = await release(mode);
    assert.equal((await mode.inst.call("GET", `/plans/${open.plan.id}/readiness`, withCookie(mode))).json.ruleVersion, 2, mode.name);
  }
});

test("AC35a: the Word form of the gate report carries the budget labels too", async () => {
  const mode = (await modes())[0]!;
  assert.equal((await putRules(mode, 0, { ...FOUR, ...BUDGETS })).status, 200);
  lighthouse(mode, [FAST, SLOW]);
  const day = 86_400_000;
  const data = buildReportData(mode.inst.db, { projectId: mode.project, kind: "gate", from: new Date(Date.now() - day).toISOString(), to: new Date(Date.now() + day).toISOString() });
  const docx = await renderDocx("gate", data);
  // A DOCX is a zip: the labels are in word/document.xml, stored deflated; read it through the reports package test helper's way.
  const { inflateRawSync } = await import("node:zlib");
  const end = docx.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = docx.readUInt32LE(end + 16);
  let xml = "";
  for (let i = docx.readUInt16LE(end + 10); i > 0; i--) {
    const method = docx.readUInt16LE(at + 10);
    const size = docx.readUInt32LE(at + 20);
    const nameLength = docx.readUInt16LE(at + 28);
    const skip = nameLength + docx.readUInt16LE(at + 30) + docx.readUInt16LE(at + 32);
    const local = docx.readUInt32LE(at + 42);
    if (docx.toString("utf8", at + 46, at + 46 + nameLength) === "word/document.xml") {
      const start = local + 30 + docx.readUInt16LE(local + 26) + docx.readUInt16LE(local + 28);
      const part = docx.subarray(start, start + size);
      xml = (method === 8 ? inflateRawSync(part) : part).toString("utf8");
    }
    at += 46 + skip;
  }
  for (const label of ["LCP at most (ms)", "TBT at most (ms)", "CLS at most", "Performance score at least"]) assert.ok(xml.includes(label), label);
  for (const key of BUDGET_RULES) assert.ok(!xml.includes(key), "no raw key " + key);
});

// ---------- the suite's kind is edited afterwards (security review) ----------

test("AC31, AC33, AC34: a suite edited from lighthouse to playwright keeps the budget checks of its runs that have metric rows (gate, readiness, report stay failed); a run without rows gets none; a suite edited to lighthouse gives its old runs checks that fail Not measured", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, maxLcpMs: 2500, minPerformanceScore: 80 })).status, 200);
    const r = await release(mode); // a Lighthouse suite, a frozen plan and an environment
    const slow = lighthouse(mode, [FAST, SLOW], { suiteId: r.suiteId, environmentId: r.env.id });
    const suiteName = () => (mode.inst.db.prepare("SELECT name FROM suites WHERE id = ?").get(r.suiteId) as { name: string }).name;
    const setKind = async (id: string, kind: string) => {
      const name = (mode.inst.db.prepare("SELECT name FROM suites WHERE id = ?").get(id) as { name: string }).name;
      const reply = await mode.inst.call("PATCH", "/suites/" + id, withCookie(mode, { name, kind }));
      assert.equal(reply.status, 200, mode.name + " " + kind + JSON.stringify(reply.json));
    };
    const day = 86_400_000;
    const report = () => buildReportData(mode.inst.db, { projectId: mode.project, kind: "gate", from: new Date(Date.now() - day).toISOString(), to: new Date(Date.now() + day).toISOString() });
    const reportGate = () => report().gates!.find((gate) => gate.suite === suiteName())!;
    const ready = async () => (await mode.inst.call("GET", "/plans/" + r.plan.id + "/readiness", withCookie(mode))).json;
    const expected = [["maxLcpMs", 2500, 3100, false], ["minPerformanceScore", 80, 72, false]];
    const before = (await getGate(mode, slow.id)).json;
    assert.deepEqual([budgetOf(before), before.decision], [expected, "failed"], mode.name);

    await setKind(r.suiteId, "playwright");
    const after = (await getGate(mode, slow.id)).json;
    assert.deepEqual([budgetOf(after), after.decision, after.passed], [expected, "failed", false], mode.name + ": rows keep the checks after the kind changes");
    assert.equal(after.fingerprint, before.fingerprint, mode.name);
    const readiness = await ready();
    assert.equal(readiness.gatePassed, false, mode.name);
    assert.deepEqual(budgetOf((readiness.evaluations as Json[]).find((item) => item.suiteId === r.suiteId)), expected, mode.name);
    const gate = reportGate();
    assert.deepEqual([gate.decision, gate.checks.filter((check) => BUDGET_RULES.includes(check.rule)).map((check) => [check.rule, check.limit, check.actual, check.met])], ["failed", expected], mode.name + ": the report");

    // A later run of the now-Playwright suite has no rows: no budget check.
    const later = lighthouse(mode, null, { suiteId: r.suiteId, environmentId: r.env.id });
    assert.deepEqual((await getGate(mode, later.id)).json.checks.map((check: Json) => check.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"], mode.name);

    // A Playwright suite whose runs have no rows: none. Edited to lighthouse, its old run fails the budgets as Not measured; back again, none.
    const plain = createSuite(mode.inst.db, mode.project, { name: unique("Plain"), kind: "playwright" });
    const old = lighthouse(mode, null, { suiteId: plain.id });
    assert.equal((await getGate(mode, old.id)).json.checks.length, 4, mode.name);
    await setKind(plain.id, "lighthouse");
    const flipped = (await getGate(mode, old.id)).json;
    assert.deepEqual([budgetOf(flipped), flipped.passed], [[["maxLcpMs", 2500, null, false], ["minPerformanceScore", 80, null, false]], false], mode.name);
    await setKind(plain.id, "vitest");
    assert.equal((await getGate(mode, old.id)).json.checks.length, 4, mode.name);
  }
});
