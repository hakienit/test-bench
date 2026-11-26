// TB-057 slice a, acceptance tests for the sample project route (criteria 30, 31, 33, 35, 36, 37 and the `sample` flag of 34).
// Each test boots its own local (or hosted) server with its own data directory: the sample is a singleton per data directory
// (one `meta` row), so tests must not share one. Contract: ADR 0054, `POST /api/v1/sample-project`.
import assert from "node:assert/strict";
import cp, { ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { bootstrapAdmin, type Db, listAudit, openDb, prepareDataDir, setMember, setMeta } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Env {
  port: number;
  db: Db;
  dataDir: string;
  base: string;
  token: string;
  /** `who` is a hosted username (cookie from login), or null: local session, or no cookie on hosted. `raw` replaces the JSON body. */
  send: (method: string, path: string, who: string | null, body?: { json?: unknown; raw?: string }) => Promise<{ status: number; json: Json }>;
  close: () => Promise<void>;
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
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-057a-hosted-" : "tb-057a-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const cookies: Record<string, string> = {};
  const raw = (method: string, path: string, headers: Record<string, string>, body?: Buffer) =>
    new Promise<{ status: number; type: string; cookie: string; bytes: Buffer }>((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, bytes: Buffer.concat(chunks) }));
      });
      req.on("error", fail);
      req.end(body);
    });
  const send: Env["send"] = async (method, path, who, body = {}) => {
    const payload = body.raw ?? (body.json === undefined ? undefined : JSON.stringify(body.json));
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(hosted ? (who ? { Cookie: cookies[who]! } : {}) : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, path, headers, payload === undefined ? undefined : Buffer.from(payload));
    return { status: res.status, json: res.type.includes("json") && res.bytes.length ? JSON.parse(res.bytes.toString("utf8")) : null };
  };
  const login = async (username: string) => (await raw("POST", "/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ username, password: PASSWORD })))).cookie;
  const env: Env = {
    port, db, dataDir, base, token: bench.token, send,
    close: async () => {
      await agent.stop(5000);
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
    assert.equal((await send("POST", "/users", "admin", { json: { username: "alice", password: PASSWORD } })).status, 201);
    db.exec("UPDATE users SET must_change_password = 0");
    cookies.alice = await login("alice");
  }
  return env;
}

/** One server for the body of a test, closed afterwards even when an assertion throws. */
async function withEnv(hosted: boolean, run: (env: Env) => Promise<void>) {
  const env = await boot(hosted);
  try {
    await run(env);
  } finally {
    await env.close();
  }
}

const count = (db: Db, sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { n: number }).n;

/** Rows that belong to one project, per table of the sample (the nine tables of ADR 0054). */
const OWNED: Record<string, string> = {
  environments: "SELECT count(*) AS n FROM environments WHERE project_id = ?",
  requirements: "SELECT count(*) AS n FROM requirements WHERE project_id = ?",
  cases: "SELECT count(*) AS n FROM cases WHERE project_id = ?",
  case_versions: "SELECT count(*) AS n FROM case_versions WHERE case_id IN (SELECT id FROM cases WHERE project_id = ?)",
  case_requirements: "SELECT count(*) AS n FROM case_requirements WHERE case_id IN (SELECT id FROM cases WHERE project_id = ?)",
  cycles: "SELECT count(*) AS n FROM cycles WHERE project_id = ?",
  cycle_items: "SELECT count(*) AS n FROM cycle_items WHERE cycle_id IN (SELECT id FROM cycles WHERE project_id = ?)",
  runs: "SELECT count(*) AS n FROM runs WHERE project_id = ?",
  results: "SELECT count(*) AS n FROM results WHERE run_id IN (SELECT id FROM runs WHERE project_id = ?)",
};
const TABLES = ["projects", ...Object.keys(OWNED), "audit_log"];
const totals = (db: Db) => Object.fromEntries(TABLES.map((table) => [table, count(db, `SELECT count(*) AS n FROM ${table}`)]));

async function create(env: Env) {
  const created = await env.send("POST", "/sample-project", null);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  return created.json.id as string;
}

// ---------------------------------------------------------------- 30

test("AC30: local mode, POST /sample-project answers 201 with only the project id, and the project is the sample", () =>
  withEnv(false, async (env) => {
    const created = await env.send("POST", "/sample-project", null);
    assert.equal(created.status, 201);
    assert.deepEqual(Object.keys(created.json), ["id"]);
    assert.match(created.json.id, UUID);
    const project = (await env.send("GET", `/projects/${created.json.id}`, null)).json;
    assert.equal(project.name, "Sample project");
    assert.equal(project.description, "Demo data from Try the sample project. Delete it like any project.");
  }));

test("AC30: the request body is never read, so an unparsable body still gives 201", () =>
  withEnv(false, async (env) => {
    const created = await env.send("POST", "/sample-project", null, { raw: "{not json" });
    assert.equal(created.status, 201);
    assert.match(created.json.id, UUID);
  }));

test("AC30: a second call answers 200 with the same id and writes nothing", () =>
  withEnv(false, async (env) => {
    const id = await create(env);
    const before = totals(env.db);
    const again = await env.send("POST", "/sample-project", null);
    assert.equal(again.status, 200);
    assert.deepEqual(again.json, { id });
    assert.deepEqual(totals(env.db), before);
  }));

test("AC30: when the name is taken the sample is named Sample project 2, and a third name is 3", () =>
  withEnv(false, async (env) => {
    assert.equal((await env.send("POST", "/projects", null, { json: { name: "Sample project" } })).status, 201);
    const second = await create(env);
    assert.equal((await env.send("GET", `/projects/${second}`, null)).json.name, "Sample project 2");
    // Delete it: the stale meta id counts as none, the next call builds a new sample under the first free name.
    assert.equal((await env.send("DELETE", `/projects/${second}`, null)).status, 204);
    assert.equal((await env.send("POST", "/projects", null, { json: { name: "Sample project 2" } })).status, 201);
    const third = await create(env);
    assert.notEqual(third, second);
    assert.equal((await env.send("GET", `/projects/${third}`, null)).json.name, "Sample project 3");
  }));

test("AC30: after the sample is deleted the route builds a new one (201, a different id)", () =>
  withEnv(false, async (env) => {
    const id = await create(env);
    assert.equal((await env.send("DELETE", `/projects/${id}`, null)).status, 204);
    const second = await env.send("POST", "/sample-project", null);
    assert.equal(second.status, 201);
    assert.notEqual(second.json.id, id);
    assert.equal((await env.send("GET", `/projects/${second.json.id}`, null)).json.name, "Sample project");
  }));

// ---------------------------------------------------------------- 31

test("AC31: the sample holds 1 environment, 3 requirements, 2 manual cases linked to 2 of them, 1 finished run (5 passed, 1 failed), 1 open cycle with 2 untested items", () =>
  withEnv(false, async (env) => {
    const id = await create(env);
    const get = async (path: string) => {
      const res = await env.send("GET", path, null);
      assert.equal(res.status, 200, path);
      return res.json;
    };
    // Counted straight from the database as well, so a route that hides a row cannot hide an extra one.
    assert.deepEqual(Object.fromEntries(Object.entries(OWNED).map(([table, sql]) => [table, count(env.db, sql, id)])), {
      environments: 1, requirements: 3, cases: 2, case_versions: 2, case_requirements: 2, cycles: 1, cycle_items: 2, runs: 1, results: 6,
    });
    assert.equal(count(env.db, "SELECT count(*) AS n FROM projects"), 1);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM suites"), 0);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM repositories"), 0);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM secrets"), 0);
    assert.equal((await get("/projects")).length, 1);

    const environments = await get(`/projects/${id}/environments`);
    assert.equal(environments.length, 1);
    assert.equal(environments[0].name, "staging");
    assert.equal(new URL(environments[0].baseUrl).origin, "https://shop.example.test"); // core stores the URL normalised, with a trailing slash
    assert.equal(environments[0].production, false);

    const requirements = await get(`/projects/${id}/requirements`);
    assert.deepEqual(requirements.map((item: Json) => [item.key, item.title]).sort(), [["FR-1", "Sign in"], ["FR-2", "Apply a coupon"], ["FR-3", "Check out"]]);

    const cases = await get(`/projects/${id}/cases`);
    assert.equal(cases.length, 2);
    const byKey = Object.fromEntries(cases.map((item: Json) => [item.key, item]));
    assert.deepEqual(Object.keys(byKey).sort(), ["COUPON-01", "LOGIN-01"]);
    assert.equal(byKey["LOGIN-01"].title, "Sign in with email and password");
    assert.equal(byKey["COUPON-01"].title, "Apply a valid coupon at checkout");
    assert.deepEqual(byKey["LOGIN-01"].requirementKeys, ["FR-1"]);
    assert.deepEqual(byKey["COUPON-01"].requirementKeys, ["FR-2"]);
    for (const item of cases) {
      assert.equal(item.source, "manual");
      assert.equal(item.status, "ready");
      assert.equal(item.folder, "Shop");
      assert.ok(item.steps.length >= 2 && item.steps.length <= 3, item.key + " has 2 or 3 steps");
      for (const step of item.steps) assert.ok(step.expected, item.key + " step has an expected result");
    }

    const runs = await get(`/runs?projectId=${id}`);
    assert.equal(runs.total, 1);
    const run = runs.items[0];
    assert.equal(run.label, "Sample run");
    assert.equal(run.status, "failed");
    assert.equal(run.source, "ingest");
    assert.equal(run.suiteId, null);
    assert.deepEqual([run.passed, run.failed, run.total], [5, 1, 6]);
    assert.equal(run.durationMs, 4200);

    const results = (await get(`/runs/${run.id}/results?limit=100`)).items as Json[];
    assert.equal(results.length, 6);
    assert.deepEqual(results.filter((item) => item.status === "passed").map((item) => item.caseId).sort(), ["CART-01", "CART-02", "CART-03", "CART-04", "CART-05"]);
    const failed = results.filter((item) => item.status === "failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].caseId, "CART-06");
    assert.equal(failed[0].errorCode, "assertion-failed");
    assert.equal(failed[0].message, "AssertionError: expected total 36.00 after coupon SAVE10, received 40.00\n    at tests/cart.test.mjs:42:5");

    const cycles = await get(`/projects/${id}/cycles`);
    assert.equal(cycles.length, 1);
    assert.equal(cycles[0].name, "First manual round");
    assert.equal(cycles[0].status, "open");
    assert.equal(cycles[0].environmentId, environments[0].id);
    const cycle = await get(`/cycles/${cycles[0].id}`);
    assert.equal(cycle.items.length, 2);
    assert.ok(cycle.items.every((item: Json) => item.status === "untested"));
    assert.deepEqual(cycle.items.map((item: Json) => item.case.key).sort(), ["COUPON-01", "LOGIN-01"]);

    // The catalog: the two hand-written cases and the six automated ones (CART ids differ from case keys), so 8 entries.
    const catalog = (await get(`/projects/${id}/catalog`)) as Json[];
    assert.equal(catalog.length, 8);
    assert.equal(catalog.filter((entry) => entry.source === "manual").length, 2);
    assert.equal(catalog.filter((entry) => entry.source === "auto").length, 6);
  }));

test("AC31: deleting the sample removes every row it wrote", () =>
  withEnv(false, async (env) => {
    const id = await create(env);
    for (const [table, sql] of Object.entries(OWNED)) assert.ok(count(env.db, sql, id) > 0, table + " has rows before the delete");
    assert.equal((await env.send("DELETE", `/projects/${id}`, null)).status, 204);
    for (const [table, sql] of Object.entries(OWNED)) assert.equal(count(env.db, sql, id), 0, table + " is empty after the delete");
    // On a fresh data directory the whole tables are empty again, so no orphan row escaped the project filter.
    for (const table of ["projects", ...Object.keys(OWNED)]) assert.equal(count(env.db, `SELECT count(*) AS n FROM ${table}`), 0, table + " (all rows)");
    assert.deepEqual((await env.send("GET", "/projects", null)).json, []);
  }));

// ---------------------------------------------------------------- 34 (the `sample` flag; the panel and notice are web tests)

test("AC34: GET /projects marks only the sample with sample true, also after a rename, and nothing once it is deleted", () =>
  withEnv(false, async (env) => {
    const other = (await env.send("POST", "/projects", null, { json: { name: "Mine" } })).json.id as string;
    const sample = await create(env);
    const flagged = async () => ((await env.send("GET", "/projects", null)).json as Json[]).filter((item) => item.sample === true).map((item) => item.id);
    assert.deepEqual(await flagged(), [sample]);
    const mine = ((await env.send("GET", "/projects", null)).json as Json[]).find((item) => item.id === other)!;
    assert.notEqual(mine.sample, true);
    assert.equal((await env.send("PATCH", `/projects/${sample}`, null, { json: { name: "Renamed demo" } })).status, 200);
    assert.deepEqual(await flagged(), [sample]);
    // A user project given the sample's old name is not the sample.
    assert.equal((await env.send("POST", "/projects", null, { json: { name: "Sample project" } })).status, 201);
    assert.deepEqual(await flagged(), [sample]);
    assert.equal((await env.send("DELETE", `/projects/${sample}`, null)).status, 204);
    assert.deepEqual(await flagged(), []);
  }));

test("AC34: GET /projects has no sample flag before the sample exists", () =>
  withEnv(false, async (env) => {
    await env.send("POST", "/projects", null, { json: { name: "Mine" } });
    assert.deepEqual(((await env.send("GET", "/projects", null)).json as Json[]).filter((item) => item.sample === true), []);
  }));

// ---------------------------------------------------------------- 33

test("AC33: two simultaneous calls give one sample project, one 201 and one 200 with the same id", () =>
  withEnv(false, async (env) => {
    const [first, second] = await Promise.all([env.send("POST", "/sample-project", null), env.send("POST", "/sample-project", null)]);
    assert.deepEqual([first.status, second.status].sort(), [200, 201]);
    assert.equal(first.json.id, second.json.id);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM projects"), 1);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM runs"), 1);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM audit_log WHERE action = 'sample-project.create'"), 1);
  }));

test("AC33: a burst of eight calls still gives exactly one 201 and one project", () =>
  withEnv(false, async (env) => {
    const answers = await Promise.all(Array.from({ length: 8 }, () => env.send("POST", "/sample-project", null)));
    assert.equal(answers.filter((item) => item.status === 201).length, 1);
    assert.equal(answers.filter((item) => item.status === 200).length, 7);
    assert.equal(new Set(answers.map((item) => item.json.id)).size, 1);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM projects"), 1);
  }));

// ---------------------------------------------------------------- 35

/** Records every outbound connection, `fetch` call and child process start while a test runs, and refuses them. */
function guards(t: TestContext, allowedPort: number) {
  const seen = { connections: [] as string[], fetches: [] as string[], spawns: [] as string[] };
  const connect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, "connect", function (this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const options = (typeof first === "object" && first !== null ? first : { port: first, host: args[1] }) as { port?: number | string; host?: string; path?: string };
    const target = options.path ?? `${options.host ?? "localhost"}:${options.port}`;
    // The test's own client reaches the server on this one address; everything else is outbound.
    if (!(Number(options.port) === allowedPort && (options.host === "127.0.0.1" || options.host === "localhost"))) {
      seen.connections.push(target);
      throw new Error("outbound connection refused: " + target);
    }
    return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
  });
  t.mock.method(globalThis, "fetch", (input: unknown) => {
    seen.fetches.push(String(input));
    throw new Error("fetch refused");
  });
  // spawn, exec, execFile and fork start a ChildProcess through this one method.
  t.mock.method(ChildProcess.prototype as unknown as { spawn: (options: { file?: string }) => void }, "spawn", (options: { file?: string }) => {
    seen.spawns.push(String(options?.file));
    throw new Error("spawn refused");
  });
  // The sync forms do not: replace them on the module object and re-sync the ESM named exports the server imports.
  for (const name of ["spawnSync", "execSync", "execFileSync"] as const)
    t.mock.method(cp, name, (file: unknown) => {
      seen.spawns.push(name + ":" + String(file));
      throw new Error("spawn refused");
    });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return seen;
}

test("AC35 control: the guards see a foreign connection, a fetch and a child process", async (t) => {
  const seen = guards(t, 1);
  assert.throws(() => net.connect(9, "203.0.113.1"), /outbound connection refused/);
  assert.throws(() => globalThis.fetch("http://203.0.113.1/"), /fetch refused/);
  assert.throws(() => spawn(process.execPath, ["-v"]), /spawn refused/);
  // The sync forms, through the named ESM imports (the way the server imports them).
  assert.throws(() => spawnSync(process.execPath, ["-v"]), /spawn refused/);
  assert.throws(() => execFileSync(process.execPath, ["-v"]), /spawn refused/);
  assert.deepEqual(seen, { connections: ["203.0.113.1:9"], fetches: ["http://203.0.113.1/"], spawns: [process.execPath, "spawnSync:" + process.execPath, "execFileSync:" + process.execPath] });
});

test("AC35: creating the sample starts no child process, makes no fetch and opens no outbound connection", async (t) => {
  await withEnv(false, async (env) => {
    const seen = guards(t, env.port);
    const created = await env.send("POST", "/sample-project", null);
    assert.equal(created.status, 201);
    // The second call and the reads of the new project run under the same guards.
    assert.equal((await env.send("POST", "/sample-project", null)).status, 200);
    assert.equal((await env.send("GET", `/runs?projectId=${created.json.id}`, null)).status, 200);
    assert.deepEqual(seen, { connections: [], fetches: [], spawns: [] });
  });
});

// ---------------------------------------------------------------- 36

test("AC36: hosted, an admin gets 404 and nothing is written", () =>
  withEnv(true, async (env) => {
    const before = totals(env.db);
    const metaBefore = count(env.db, "SELECT count(*) AS n FROM meta");
    const answer = await env.send("POST", "/sample-project", "admin");
    assert.equal(answer.status, 404);
    assert.equal(answer.json.error, "not-found");
    assert.deepEqual(totals(env.db), before);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM meta"), metaBefore);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM meta WHERE key = 'sample_project'"), 0);
  }));

test("AC36: hosted, a Member of a project gets 404 (not 403) and nothing is written", () =>
  withEnv(true, async (env) => {
    const projectId = (await env.send("POST", "/projects", "admin", { json: { name: "Team", lead: "admin" } })).json.id as string;
    setMember(env.db, projectId, { username: "alice", roleId: "member" });
    const before = totals(env.db);
    const answer = await env.send("POST", "/sample-project", "alice");
    assert.equal(answer.status, 404);
    assert.equal(answer.json.error, "not-found");
    assert.deepEqual(totals(env.db), before);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM meta WHERE key = 'sample_project'"), 0);
  }));

test("AC36: hosted, an account that belongs to no project also gets 404, and with no session the answer is 401 login-required", () =>
  withEnv(true, async (env) => {
    assert.equal((await env.send("POST", "/sample-project", "alice")).status, 404);
    const anonymous = await env.send("POST", "/sample-project", null);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.json.error, "login-required");
    assert.equal(count(env.db, "SELECT count(*) AS n FROM projects"), 0);
  }));

test("AC36: hosted, a stale or foreign meta row never flags a project in GET /projects", () =>
  withEnv(true, async (env) => {
    const projectId = (await env.send("POST", "/projects", "admin", { json: { name: "Team", lead: "admin" } })).json.id as string;
    setMeta(env.db, "sample_project", projectId);
    const list = (await env.send("GET", "/projects", "admin")).json as Json[];
    assert.equal(list.length, 1);
    assert.ok(list.every((item) => !("sample" in item)), "no sample key on a hosted list");
  }));

// ---------------------------------------------------------------- 37

test("AC37: the call writes one sample-project.create entry for the project, with no path or secret in any entry it wrote", () =>
  withEnv(false, async (env) => {
    const lastBefore = listAudit(env.db, 1)[0]?.id ?? 0;
    const id = await create(env);
    const written = listAudit(env.db, 500).filter((entry) => entry.id > lastBefore);
    const own = written.filter((entry) => entry.action === "sample-project.create");
    assert.equal(own.length, 1);
    assert.equal(own[0]!.target, id);
    assert.deepEqual(own[0]!.detail, { projectId: id });
    // The core functions keep writing their own entries next to it.
    for (const action of ["project.create", "environment.create", "requirement.create", "case.create", "cycle.create", "run.ingest"])
      assert.ok(written.some((entry) => entry.action === action), action + " is audited");
    // Raw values, not JSON text: JSON doubles the backslashes of a Windows path and a plain includes() would never match.
    const text = written.map((entry) => [entry.action, entry.target, ...Object.values(entry.detail).map(String)].join("\n")).join("\n");
    for (const secret of [env.dataDir, env.base, env.token, tmpdir()]) assert.ok(!text.includes(secret), "audit text holds " + secret);
    assert.ok(!/\b[A-Za-z]:[\\/]/.test(text.replaceAll("https://", "")), "no drive path in the audit text");
    assert.ok(!/tbi_[A-Za-z0-9_-]{8}|BEGIN [A-Z ]*PRIVATE|[A-Za-z0-9_-]{48,}/.test(text), "no token-like value in the audit text");
  }));

test("AC37: a second call (200) and a refused hosted call add no audit entry", async () => {
  await withEnv(false, async (env) => {
    await create(env);
    const before = count(env.db, "SELECT count(*) AS n FROM audit_log");
    assert.equal((await env.send("POST", "/sample-project", null)).status, 200);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM audit_log"), before);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM audit_log WHERE action = 'sample-project.create'"), 1);
  });
  await withEnv(true, async (env) => {
    const before = count(env.db, "SELECT count(*) AS n FROM audit_log");
    assert.equal((await env.send("POST", "/sample-project", "admin")).status, 404);
    assert.equal(count(env.db, "SELECT count(*) AS n FROM audit_log"), before);
  });
});
