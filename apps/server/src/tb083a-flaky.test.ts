// TB-083a: the flaky rate per case over time. Two reads, GET projects/:id/flaky-rates (ranking) and GET projects/:id/flaky-trend
// (one case, a point per server-local day), over HTTP on a local and a hosted server in this process. Runs are seeded with
// createRun + saveResults (status and created_at set directly, local noon unless a test is about the day boundary), ingested
// runs go through the ingest route. Criteria numbers are the spec's. No sleeps; the clock is never moved, runs are.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  bootstrapAdmin,
  createCase,
  createEnvironment,
  createProject,
  createRun,
  deleteEnvironment,
  type Db,
  flakyRates,
  flakyTrend,
  type NewResult,
  openDb,
  prepareDataDir,
  type RunStatus,
  saveResults,
  setMember,
} from "@test-bench/core";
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
  dir: string;
  db: Db;
  call(method: string, path: string, options?: { cookie?: string; json?: unknown; binary?: Buffer; bearer?: string }): Promise<Reply>;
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
    const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
    const cookie = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.binary ? { "Content-Type": "application/octet-stream" } : {}),
      ...(options.bearer ? { Authorization: "Bearer " + options.bearer } : cookie ? { Cookie: cookie } : {}),
    };
    return new Promise((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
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
    dir,
    db,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tbq083a-srv-")));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username);
    return reply.cookie;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "mia", name: "Mia Display", password: PASSWORD },
    { username: "nora", name: "Nora Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  for (const username of ["mia", "nora", "client"]) cookies[username] = await login(username);
});
after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// ---------------------------------------------------------------- fixtures

/** Taken once, so every seed and every assertion counts days from the same day, even when the file runs across midnight. */
const NOW = new Date();
/** Local time `daysAgo` calendar days back at hour:minute (noon by default); daysAgo >= 1, so it is never in the future. */
const at = (daysAgo: number, hour = 12, minute = 0) => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - daysAgo, hour, minute);
const dayOf = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

type Outcome = "passed" | "failed" | "skipped";
/** [case id, outcome, flaky]; flaky is false when left out. */
type Row = [string, Outcome] | [string, Outcome, boolean];

interface Seed {
  projectId: string;
  /** Days back at local noon, or an exact time. */
  ago?: number;
  when?: Date;
  status?: RunStatus;
  environmentId?: string | null;
  results: Row[];
  db?: Db;
}
function seed(s: Seed) {
  const db = s.db ?? local.db;
  const run = createRun(db, { projectId: s.projectId, suiteId: null, label: "flaky seed " + counter++, status: s.status ?? "passed", environmentId: s.environmentId ?? null, createdAt: (s.when ?? at(s.ago ?? 1)).toISOString() });
  saveResults(
    db,
    run.id,
    s.results.map(([caseId, status, flaky = false]): NewResult => ({ caseId, title: "Title of " + caseId, file: null, status, durationMs: 1, retries: flaky ? 1 : 0, flaky, errorCode: status === "failed" ? "assertion-failed" : null, message: null })),
  );
  return run;
}
const project = (name: string) => createProject(local.db, { name: `${name} ${counter++}` }).id;

const ranking = (projectId: string, query = "", inst: Instance = local, cookie?: string) => inst.call("GET", `/projects/${projectId}/flaky-rates${query}`, { cookie });
const trend = (projectId: string, key: string, query = "", inst: Instance = local, cookie?: string) =>
  inst.call("GET", `/projects/${projectId}/flaky-trend?caseKey=${encodeURIComponent(key)}${query}`, { cookie });
const points = async (projectId: string, key: string, query = "") => {
  const reply = await trend(projectId, key, query);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return reply.json.points as Json[];
};

// ---------------------------------------------------------------- AC1-AC6: what a point is

test("AC1, AC2: 4 finished results of one case on one day, 1 flaky and 3 clean: one point {flaky 1, results 4, rate 0.25}", async () => {
  const p = project("AC1");
  seed({ projectId: p, ago: 2, results: [["FL01", "passed", true]] });
  for (let i = 0; i < 3; i++) seed({ projectId: p, ago: 2, results: [["FL01", "passed"]] });
  const reply = await trend(p, "FL01");
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json.points, [{ day: dayOf(at(2)), flaky: 1, results: 4, rate: 0.25 }]);
});

test("AC2: a failed result counts in the results, a flaky one is a passed result with the retry flag; the rate is not rounded", async () => {
  const p = project("AC2");
  seed({ projectId: p, ago: 2, results: [["FL01", "passed", true], ["FL01", "failed"], ["FL01", "passed"]] });
  const [point] = await points(p, "FL01");
  assert.deepEqual([point.flaky, point.results], [1, 3]);
  assert.equal(point.rate, 1 / 3);
});

test("AC3: 1 flaky result and 1 skipped result on a day: 100% on 1 result", async () => {
  const p = project("AC3");
  seed({ projectId: p, ago: 2, results: [["FL01", "passed", true]] });
  seed({ projectId: p, ago: 2, results: [["FL01", "skipped"]] });
  assert.deepEqual(await points(p, "FL01"), [{ day: dayOf(at(2)), flaky: 1, results: 1, rate: 1 }]);
});

test("AC2: flaky means passed with the retry flag: a failed result carrying the flag counts in the results but not as flaky, in the trend and in the ranking", async () => {
  const p = project("failed flag");
  seed({ projectId: p, ago: 2, results: [["FL01", "failed", true], ["FL01", "passed", true], ["FL01", "passed"], ["ONLY01", "failed", true]] });
  assert.deepEqual(await points(p, "FL01"), [{ day: dayOf(at(2)), flaky: 1, results: 3, rate: 1 / 3 }]);
  assert.deepEqual(await points(p, "ONLY01"), [{ day: dayOf(at(2)), flaky: 0, results: 1, rate: 0 }]);
  assert.deepEqual((await ranking(p)).json.items, [{ caseKey: "FL01", flaky: 1, results: 3, rate: 1 / 3 }], "ONLY01 has no flaky result, so it is not ranked");
});

test("AC4: results of a cancelled, an error, a running and a queued run give no point; a finished run on another day still does", async () => {
  const p = project("AC4");
  for (const status of ["cancelled", "error", "running", "queued"] as const) seed({ projectId: p, ago: 3, status, results: [["FL01", "passed", true], ["FL01", "failed"]] });
  seed({ projectId: p, ago: 1, results: [["FL01", "passed", true]] });
  assert.deepEqual(await points(p, "FL01"), [{ day: dayOf(at(1)), flaky: 1, results: 1, rate: 1 }]);
  const rates = (await ranking(p)).json.items;
  assert.deepEqual(rates, [{ caseKey: "FL01", flaky: 1, results: 1, rate: 1 }], "the ranking leaves unfinished runs out as well");
});

test("AC5: results on two days with an empty day between: two points oldest first, the middle day is absent (a gap, not 0%)", async () => {
  const p = project("AC5");
  seed({ projectId: p, ago: 1, results: [["FL01", "passed", true]] });
  seed({ projectId: p, ago: 3, results: [["FL01", "passed"]] });
  const found = await points(p, "FL01");
  assert.deepEqual(found.map((point) => point.day), [dayOf(at(3)), dayOf(at(1))]);
  assert.ok(!found.some((point) => point.day === dayOf(at(2))));
});

test("AC5: the day is the server's local calendar day: 23:30 and 00:30 of the next day are two points; from and to are the local days of the window start and of now", async () => {
  const p = project("AC5 boundary");
  seed({ projectId: p, when: at(3, 23, 30), results: [["FL01", "passed", true]] });
  seed({ projectId: p, when: at(2, 0, 30), results: [["FL01", "passed"]] });
  const dayBefore = dayOf(NOW);
  const reply = await trend(p, "FL01");
  const dayAfter = dayOf(new Date()); // the clock may have crossed midnight since NOW
  assert.deepEqual(reply.json.points.map((point: Json) => [point.day, point.flaky, point.results]), [[dayOf(at(3)), 1, 1], [dayOf(at(2)), 0, 1]]);
  assert.ok([dayBefore, dayAfter].includes(reply.json.to), `to ${reply.json.to}`);
  const from = (days: number) => [dayOf(new Date(Date.now() - days * 86_400_000)), dayOf(new Date(Date.now() - days * 86_400_000 - 1000))];
  assert.ok(from(30).includes(reply.json.from), `from ${reply.json.from} for 30 days`);
  const week = await trend(p, "FL01", "&days=7");
  assert.ok(from(7).includes(week.json.from), `from ${week.json.from} for 7 days`);
});

// ---------------------------------------------------------------- AC6: the fold

test("AC6: login-A1B2C3 and login are one case `login` in the trend and in the ranking; login-foo, lower-case and short suffixes, login! and loginX are other cases", async () => {
  const p = project("AC6");
  seed({ projectId: p, ago: 2, results: [["login", "passed", true], ["login-A1B2C3", "passed"], ["login-foo", "passed", true], ["login-a1b2c3", "passed", true], ["login-A1B2C", "passed", true], ["login!", "passed", true], ["loginX", "passed", true]] });
  assert.deepEqual(await points(p, "login"), [{ day: dayOf(at(2)), flaky: 1, results: 2, rate: 0.5 }]);
  for (const other of ["login-foo", "login-a1b2c3", "login-A1B2C", "login!", "loginX"]) assert.deepEqual((await points(p, other)).map((point) => [point.flaky, point.results]), [[1, 1]], other);
  const keys = (await ranking(p)).json.items.map((item: Json) => [item.caseKey, item.flaky, item.results]);
  assert.deepEqual(keys.find((item: Json) => item[0] === "login"), ["login", 1, 2]);
  assert.deepEqual(keys.map((item: Json) => item[0]).sort(), ["login", "login!", "login-A1B2C", "login-a1b2c3", "login-foo", "loginX"]);
  assert.deepEqual(await points(p, "login-A1B2C3"), [], "the hash-suffixed id is not itself a key");
});

test("AC6: a case whose flaky result sits under a hash-suffixed id is ranked under the folded key with its clean results summed", async () => {
  const p = project("AC6 ranking");
  seed({ projectId: p, ago: 2, results: [["FL01-A1B2C3", "passed", true]] });
  seed({ projectId: p, ago: 2, results: [["FL01", "passed"]] });
  assert.deepEqual((await ranking(p)).json.items, [{ caseKey: "FL01", flaky: 1, results: 2, rate: 0.5 }]);
});

// ---------------------------------------------------------------- AC7-AC10: the environment

async function twoEnvironments() {
  const p = project("Env");
  const staging = createEnvironment(local.db, p, { name: "Staging", baseUrl: "https://staging.example.test/" });
  const prod = createEnvironment(local.db, p, { name: "Prod", baseUrl: "https://prod.example.test/" });
  seed({ projectId: p, ago: 2, environmentId: staging.id, results: [["FL01", "passed", true]] });
  seed({ projectId: p, ago: 2, environmentId: staging.id, results: [["FL01", "passed"]] });
  seed({ projectId: p, ago: 2, environmentId: null, results: [["FL01", "passed", true]] });
  return { p, staging: staging.id, prod: prod.id };
}
const shape = (items: Json[]) => items.map((point) => [point.flaky, point.results]);

test("AC7, AC8, AC9, AC10: staging id counts staging only, another environment's id gives an empty series, `none` counts the run without one, no parameter counts all", async () => {
  const { p, staging, prod } = await twoEnvironments();
  assert.deepEqual(shape(await points(p, "FL01", `&environmentId=${staging}`)), [[1, 2]]);
  assert.deepEqual(await points(p, "FL01", `&environmentId=${prod}`), []);
  assert.deepEqual(shape(await points(p, "FL01", "&environmentId=none")), [[1, 1]]);
  assert.deepEqual(shape(await points(p, "FL01")), [[2, 3]]);
});

test("AC7-AC10 on the ranking: the same environment choice", async () => {
  const { p, staging, prod } = await twoEnvironments();
  const rates = async (query: string) => (await ranking(p, query)).json.items.map((item: Json) => [item.caseKey, item.flaky, item.results]);
  assert.deepEqual(await rates(`?environmentId=${staging}`), [["FL01", 1, 2]]);
  assert.deepEqual(await rates(`?environmentId=${prod}`), []);
  assert.deepEqual(await rates("?environmentId=none"), [["FL01", 1, 1]]);
  assert.deepEqual(await rates(""), [["FL01", 2, 3]]);
});

test("AC7 (ADR 0055): a deleted environment's id still matches its runs, and they are not runs without an environment", async () => {
  const { p, staging } = await twoEnvironments();
  deleteEnvironment(local.db, staging);
  assert.deepEqual(shape(await points(p, "FL01", `&environmentId=${staging}`)), [[1, 2]]);
  assert.deepEqual(shape(await points(p, "FL01", "&environmentId=none")), [[1, 1]]);
  assert.deepEqual((await ranking(p, `?environmentId=${staging}`)).json.items, [{ caseKey: "FL01", flaky: 1, results: 2, rate: 0.5 }]);
});

// ---------------------------------------------------------------- AC11-AC14: window and refused values

test("AC11: runs 5 and 20 days old: days=7 counts the 5-day-old run only; days=30 and no parameter count both; the ranking follows", async () => {
  const p = project("AC11");
  seed({ projectId: p, ago: 5, results: [["FL01", "passed", true]] });
  seed({ projectId: p, ago: 20, results: [["FL01", "passed"], ["FL01", "passed", true]] });
  assert.deepEqual(await points(p, "FL01", "&days=7"), [{ day: dayOf(at(5)), flaky: 1, results: 1, rate: 1 }]);
  for (const query of ["&days=30", ""]) assert.deepEqual((await points(p, "FL01", query)).map((point) => point.day), [dayOf(at(20)), dayOf(at(5))], query || "default");
  const counts = async (query: string) => (await ranking(p, query)).json.items.map((item: Json) => [item.flaky, item.results]);
  assert.deepEqual(await counts("?days=7"), [[1, 1]]);
  assert.deepEqual(await counts("?days=30"), [[2, 3]]);
  assert.deepEqual(await counts(""), [[2, 3]]);
});

test("AC11: a run older than 30 days never counts, one just inside the window does", async () => {
  const p = project("AC11 edge");
  seed({ projectId: p, when: new Date(Date.now() - 31 * 86_400_000), results: [["FL01", "passed", true]] });
  seed({ projectId: p, when: new Date(Date.now() - 29 * 86_400_000), results: [["FL01", "passed", true]] });
  assert.deepEqual(shape(await points(p, "FL01")), [[1, 1]]);
  assert.deepEqual((await ranking(p)).json.items.map((item: Json) => item.results), [1]);
});

test("AC12: days must be exactly 7 or 30: 14, an empty value, 30.0, 0, -7 and 007 give 400 invalid {days} on both routes", async () => {
  const p = project("AC12");
  for (const days of ["14", "", "30.0", "0", "-7", "007", "7.0", "1e1", "abc"]) {
    const a = await trend(p, "FL01", `&days=${days}`);
    assert.deepEqual([a.status, a.json], [400, { error: "invalid", field: "days" }], "trend days=" + days);
    const b = await ranking(p, `?days=${days}`);
    assert.deepEqual([b.status, b.json], [400, { error: "invalid", field: "days" }], "ranking days=" + days);
  }
  for (const days of ["7", "30"]) assert.equal((await trend(p, "FL01", `&days=${days}`)).status, 200, days);
});

test("AC13: environmentId=abc gives 400 invalid {environmentId} on both routes; a uuid-shaped value that no run has is a valid, empty choice", async () => {
  const p = project("AC13");
  for (const value of ["abc", "", "NONE", "none "]) {
    const a = await trend(p, "FL01", `&environmentId=${encodeURIComponent(value)}`);
    assert.deepEqual([a.status, a.json], [400, { error: "invalid", field: "environmentId" }], "trend " + JSON.stringify(value));
    const b = await ranking(p, `?environmentId=${encodeURIComponent(value)}`);
    assert.deepEqual([b.status, b.json], [400, { error: "invalid", field: "environmentId" }], "ranking " + JSON.stringify(value));
  }
  const unknown = await ranking(p, "?environmentId=" + randomUUID());
  assert.deepEqual([unknown.status, unknown.json], [200, { items: [] }]);
});

test("AC13: caseKey absent, empty or 501 characters gives 400 invalid {caseKey}; 500 characters is accepted; the key is never echoed; the checks run caseKey, days, environmentId", async () => {
  const p = project("caseKey");
  const bare = await local.call("GET", `/projects/${p}/flaky-trend`);
  assert.deepEqual([bare.status, bare.json], [400, { error: "invalid", field: "caseKey" }], "absent");
  for (const [label, key] of [["empty", ""], ["501 characters", "K".repeat(501)]] as const) {
    const reply = await trend(p, key);
    assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "caseKey" }], label);
  }
  const edge = await trend(p, "K".repeat(500));
  assert.deepEqual([edge.status, edge.json.points], [200, []]);
  const order = await trend(p, "", "&days=14&environmentId=abc");
  assert.equal(order.json.field, "caseKey", "caseKey first");
  const second = await trend(p, "FL01", "&days=14&environmentId=abc");
  assert.equal(second.json.field, "days", "days before environmentId");
  const third = await ranking(p, "?days=14&environmentId=abc");
  assert.equal(third.json.field, "days", "days before environmentId on the ranking");
});

test("AC13: a caseKey is only a bound value: LIKE and quote characters match nothing and break nothing", async () => {
  const p = project("injection");
  seed({ projectId: p, ago: 2, results: [["FL01", "passed", true]] });
  for (const key of ["%", "_", "F%", "FL0_", "' OR 1=1 --", "FL01' --", "*", "FL01\\"]) assert.deepEqual(await points(p, key), [], JSON.stringify(key));
});

test("AC14: a saved case with no results and a key no case has: 200 with an empty series; an unknown project is 404 not-found on both routes", async () => {
  const p = project("AC14");
  createCase(local.db, p, { key: "SAVED01", title: "Saved" });
  for (const key of ["SAVED01", "NOPE99"]) {
    const reply = await trend(p, key);
    assert.deepEqual([reply.status, reply.json.points], [200, []], key);
    assert.match(reply.json.from, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(reply.json.to, /^\d{4}-\d{2}-\d{2}$/);
  }
  const ghost = randomUUID();
  for (const reply of [await trend(ghost, "FL01"), await ranking(ghost)]) assert.deepEqual([reply.status, reply.json], [404, { error: "not-found" }]);
});

// ---------------------------------------------------------------- AC15: the ranking

test("AC15: three cases with flaky results (1 of 2, 1 of 4, 2 of 8) and one with only clean passes: highest rate first, equal rates by key, counts and rate on each, the clean case absent", async () => {
  const p = project("AC15");
  const flakyOf = (caseId: string, flaky: number, total: number) => {
    for (let i = 0; i < total; i++) seed({ projectId: p, ago: 1 + (i % 3), results: [[caseId, "passed", i < flaky]] });
  };
  flakyOf("ZULU", 1, 2);
  flakyOf("MIKE", 1, 4);
  flakyOf("ALPHA", 2, 8);
  flakyOf("CLEAN", 0, 5);
  const reply = await ranking(p);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, {
    items: [
      { caseKey: "ZULU", flaky: 1, results: 2, rate: 0.5 },
      { caseKey: "ALPHA", flaky: 2, results: 8, rate: 0.25 },
      { caseKey: "MIKE", flaky: 1, results: 4, rate: 0.25 },
    ],
  });
});

test("AC15: the order is by exact rate, then key, after the fold: 1/3, 2/6 and a folded 1/3 tie and go by key, 3/10 comes after them", async () => {
  const p = project("AC15 order");
  const rows: Row[][] = [
    [["B1", "passed", true], ["B1", "passed"], ["B1", "passed"]],
    [["A1", "passed", true], ["A1", "passed", true], ["A1", "passed"], ["A1", "passed"], ["A1", "passed"], ["A1", "passed"]],
    [["C1", "passed", true], ["C1", "passed", true], ["C1", "passed", true], ...Array.from({ length: 7 }, (): Row => ["C1", "passed"])],
    // Alone each half is 1/2; folded: 1 of 3.
    [["D1-A1B2C3", "passed", true], ["D1", "passed"], ["D1", "passed"]],
  ];
  for (const results of rows) seed({ projectId: p, ago: 2, results });
  assert.deepEqual((await ranking(p)).json.items.map((item: Json) => item.caseKey), ["A1", "B1", "D1", "C1"]);
});

test("AC15: an empty project and a project with no flaky result answer 200 {items: []}; another project's runs with the same key never count", async () => {
  const mine = project("AC15 mine");
  const theirs = project("AC15 theirs");
  assert.deepEqual((await ranking(mine)).json, { items: [] });
  seed({ projectId: mine, ago: 2, results: [["FL01", "passed"]] });
  seed({ projectId: theirs, ago: 2, results: [["FL01", "passed", true], ["FL01", "passed", true]] });
  assert.deepEqual((await ranking(mine)).json, { items: [] });
  assert.deepEqual(await points(mine, "FL01"), [{ day: dayOf(at(2)), flaky: 0, results: 1, rate: 0 }]);
  assert.deepEqual((await ranking(theirs)).json.items, [{ caseKey: "FL01", flaky: 2, results: 2, rate: 1 }]);
  assert.deepEqual((await points(theirs, "FL01")).map((point) => [point.flaky, point.results]), [[2, 2]]);
});

test("core: flakyRates and flakyTrend answer what the routes answer (the contract's internal functions)", async () => {
  const p = project("core");
  seed({ projectId: p, ago: 2, results: [["FL01", "passed", true], ["FL01", "passed"]] });
  assert.deepEqual(flakyRates(local.db, p, { days: 30 }), (await ranking(p)).json.items);
  const direct = flakyTrend(local.db, p, "FL01", { days: 30 });
  assert.deepEqual(direct.points, await points(p, "FL01"));
  assert.deepEqual(flakyTrend(local.db, p, "FL01", { days: 7, environmentId: null }).points.map((point) => point.results), [2]);
  assert.throws(() => flakyRates(local.db, randomUUID(), { days: 30 }), { message: "project" });
});

// ---------------------------------------------------------------- AC19: rows written before this change

const ctrf = (tests: Array<{ id: string; status: string; flaky?: boolean }>) =>
  Buffer.from(JSON.stringify({ reportFormat: "CTRF", results: { tests: tests.map((item) => ({ name: "test " + item.id, status: item.status, duration: 5, ...(item.flaky ? { flaky: true } : {}), extra: { caseId: item.id } })) } }));

test("AC19: rows written the way older code wrote them (plain saveResults, ingest uploads with no new parameter, a native run with results.case_key null) are counted with no backfill step", async () => {
  const p = project("AC19");
  const token = (await local.call("POST", `/projects/${p}/ingest-tokens`, { json: { name: "CI" } })).json.token as string;
  const upload = async (body: Buffer, query = "") => {
    const reply = await local.call("POST", "/ingest" + query, { binary: body, bearer: token });
    assert.equal(reply.status, 201, JSON.stringify(reply.json));
  };
  await upload(ctrf([{ id: "FL01", status: "passed", flaky: true }, { id: "FL02", status: "passed" }]));
  await upload(ctrf([{ id: "FL01", status: "passed" }, { id: "FL02", status: "failed" }]), "?label=Nightly");
  const native = seed({ projectId: p, ago: 1, results: [["FL01", "passed"]] });
  const nullKeys = local.db.prepare("SELECT COUNT(*) AS n FROM results WHERE run_id = ? AND case_key IS NULL").get(native.id) as { n: number };
  assert.equal(nullKeys.n, 1, "the native run's row has no case key, as before TB-052");
  const ingested = local.db.prepare("SELECT COUNT(*) AS n FROM results r JOIN runs u ON u.id = r.run_id WHERE u.project_id = ? AND u.source = 'ingest' AND r.case_key IS NOT NULL").get(p) as { n: number };
  assert.equal(ingested.n, 0, "ingested rows carry no case key either");
  const found = await points(p, "FL01");
  assert.deepEqual(found.map((point) => [point.flaky, point.results]), [[0, 1], [1, 2]], "yesterday's native run, then today's two uploads");
  assert.deepEqual((await ranking(p)).json.items, [{ caseKey: "FL01", flaky: 1, results: 3, rate: 1 / 3 }]);
});

// ---------------------------------------------------------------- AC20-AC22: hosted access

test("AC20, AC21, AC22: hosted: a member and an external member read the same keys-and-counts body on both routes; a non-member gets 404 not-found; no session gets 401 login-required", async () => {
  const created = await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: "Hosted flaky " + counter++, lead: "admin" } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const p = created.json.id as string;
  for (const [username, roleId] of [["mia", "member"], ["client", "viewer"]] as const) setMember(hosted.db, p, { username, roleId });
  const staging = createEnvironment(hosted.db, p, { name: "Secret staging", baseUrl: "https://staging.example.test/" });
  seed({ db: hosted.db, projectId: p, ago: 2, environmentId: staging.id, results: [["FL01", "passed", true], ["FL01", "passed"]] });
  seed({ db: hosted.db, projectId: p, ago: 1, results: [["FL01", "passed", true]] });
  const routes: Array<[string, (who?: string) => Promise<Reply>]> = [
    ["flaky-rates", (who) => ranking(p, "", hosted, who ? cookies[who] : undefined)],
    ["flaky-trend", (who) => trend(p, "FL01", "", hosted, who ? cookies[who] : undefined)],
  ];
  for (const [name, read] of routes) {
    const bodies: Json[] = [];
    for (const who of ["admin", "mia", "client"]) {
      const reply = await read(who);
      assert.equal(reply.status, 200, `${name} ${who}: ${JSON.stringify(reply.json)}`);
      bodies.push(reply.json);
    }
    assert.deepEqual(bodies[1], bodies[0], name + ": a member");
    assert.deepEqual(bodies[2], bodies[0], name + ": the external account gets the same body");
    const text = JSON.stringify(bodies[2]);
    for (const secret of ["Title of", "Secret staging", "Mia", "client", "flaky seed", "RUN-"]) assert.ok(!text.includes(secret), `${name}: no ${secret}`);
    const outsider = await read("nora");
    assert.deepEqual([outsider.status, outsider.json], [404, { error: "not-found" }], name + ": a non-member, the project stays hidden");
    const anonymous = await read();
    assert.deepEqual([anonymous.status, anonymous.json], [401, { error: "login-required" }], name + ": no session");
  }
  assert.deepEqual((await ranking(p, "", hosted, cookies.client)).json.items, [{ caseKey: "FL01", flaky: 2, results: 3, rate: 2 / 3 }]);
  assert.deepEqual((await trend(p, "FL01", `&environmentId=${staging.id}`, hosted, cookies.client)).json.points.map((point: Json) => [point.flaky, point.results]), [[1, 2]]);
  const invalid = await trend(p, "FL01", "&days=14", hosted, cookies.client);
  assert.deepEqual([invalid.status, invalid.json], [400, { error: "invalid", field: "days" }]);
});

test("AC20: a member of another project cannot read this project's flaky data (404), and its own project's data does not show this project's", async () => {
  const mine = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: "Hosted mine " + counter++, lead: "admin" } })).json.id as string;
  const theirs = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: "Hosted theirs " + counter++, lead: "admin" } })).json.id as string;
  setMember(hosted.db, mine, { username: "mia", roleId: "member" });
  setMember(hosted.db, theirs, { username: "nora", roleId: "member" });
  seed({ db: hosted.db, projectId: mine, ago: 2, results: [["FL01", "passed", true]] });
  seed({ db: hosted.db, projectId: theirs, ago: 2, results: [["FL01", "passed", true], ["FL01", "passed", true]] });
  assert.equal((await ranking(mine, "", hosted, cookies.nora)).status, 404);
  assert.equal((await trend(mine, "FL01", "", hosted, cookies.nora)).status, 404);
  assert.deepEqual((await ranking(mine, "", hosted, cookies.mia)).json.items, [{ caseKey: "FL01", flaky: 1, results: 1, rate: 1 }]);
  assert.deepEqual((await trend(theirs, "FL01", "", hosted, cookies.nora)).json.points.map((point: Json) => point.results), [2]);
});

test("local mode: the same routes answer the same shapes with no session checks", async () => {
  const p = project("local shape");
  seed({ projectId: p, ago: 2, results: [["FL01", "passed", true]] });
  const rates = await ranking(p);
  assert.deepEqual(Object.keys(rates.json), ["items"]);
  assert.deepEqual(Object.keys(rates.json.items[0]).sort(), ["caseKey", "flaky", "rate", "results"]);
  const series = await trend(p, "FL01");
  assert.deepEqual(Object.keys(series.json).sort(), ["from", "points", "to"]);
  assert.deepEqual(Object.keys(series.json.points[0]).sort(), ["day", "flaky", "rate", "results"]);
});

// ---------------------------------------------------------------- the run list keeps its environment filter

test("run list unchanged by the shared helper: GET runs?environmentId=abc is 400 {field: environmentId}; none and an id still filter", async () => {
  const p = project("run list");
  const env = createEnvironment(local.db, p, { name: "Staging", baseUrl: "https://staging.example.test/" });
  const withEnv = seed({ projectId: p, ago: 2, environmentId: env.id, results: [["FL01", "passed"]] });
  const without = seed({ projectId: p, ago: 2, results: [["FL01", "passed"]] });
  const bad = await local.call("GET", `/runs?projectId=${p}&environmentId=abc`);
  assert.deepEqual([bad.status, bad.json], [400, { error: "invalid", field: "environmentId" }]);
  const ids = async (query: string) => ((await local.call("GET", `/runs?projectId=${p}${query}`)).json.items as Json[]).map((run) => run.id);
  assert.deepEqual(await ids(`&environmentId=${env.id}`), [withEnv.id]);
  assert.deepEqual(await ids("&environmentId=none"), [without.id]);
  assert.deepEqual((await ids("")).sort(), [withEnv.id, without.id].sort());
  deleteEnvironment(local.db, env.id);
  assert.deepEqual(await ids(`&environmentId=${env.id}`), [withEnv.id], "a deleted environment's id still filters");
});

// ---------------------------------------------------------------- query plans (the cost claim; the timing is PERF below)

test("the production statements: runs_project drives the ranking and results_case the trend, for all environments, none and an id", () => {
  const p = project("plans");
  const env = createEnvironment(local.db, p, { name: "Staging", baseUrl: "https://staging.example.test/" }).id;
  const db = local.db;
  const original = db.prepare.bind(db);
  const captured: string[] = [];
  // The spy records the SQL the functions really prepare and calls through; it is put back in finally.
  db.prepare = ((sql: string) => (captured.push(sql), original(sql))) as typeof db.prepare;
  const read = (run: (environmentId?: string | null) => unknown) => {
    captured.length = 0;
    for (const environmentId of [undefined, null, env]) run(environmentId);
    return captured.filter((sql) => /FROM (runs|results) /.test(sql));
  };
  let ranking: string[];
  let trending: string[];
  try {
    ranking = read((environmentId) => flakyRates(db, p, { days: 30, environmentId }));
    trending = read((environmentId) => flakyTrend(db, p, "FL01", { days: 30, environmentId }));
  } finally {
    db.prepare = original as typeof db.prepare;
  }
  assert.equal(ranking.length, 3, "one statement per variant: " + ranking.join(" | "));
  assert.equal(trending.length, 3, "one statement per variant: " + trending.join(" | "));
  const plan = (sql: string) =>
    (original("EXPLAIN QUERY PLAN " + sql).all(...Array.from({ length: sql.split("?").length - 1 }, () => "x")) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
  for (const sql of ranking) assert.match(plan(sql), /SEARCH u USING INDEX runs_project/, sql);
  for (const sql of trending) assert.match(plan(sql), /SEARCH r USING INDEX results_case/, sql);
});

// ---------------------------------------------------------------- PERF

// PERF: the bound is the architect's (083a decision 7). In process, so the CPU time of the read is measured, not the wall time.
// Raw INSERTs seed 10,000 finished runs inside the 30-day window with 20 results each (200,000 rows, 500 distinct cases plus one
// case, PF-HOT, in every run so its trend reads 10,000 rows). The gate keeps the small-fixture twins above, with no time assertion.
// Alone (measured): ranking 188 ms of CPU time (251 cases), trend 93 ms (10,000 rows); the whole test about 6 s with its seeding.
test("PERF: 10,000 finished runs of 20 results inside 30 days: the ranking costs under 1 s of CPU time and one case's trend under 200 ms", { timeout: 300_000 }, async (t) => {
  const p = project("PERF");
  const db = local.db;
  const insertRun = db.prepare("INSERT INTO runs (id, project_id, label, status, source, created_at) VALUES (?, ?, 'perf', 'passed', 'ingest', ?)");
  const insertResult = db.prepare("INSERT INTO results (run_id, seq, case_id, title, status, flaky) VALUES (?, ?, ?, 'T', ?, ?)");
  const start = Date.now() - 28 * 86_400_000;
  db.exec("BEGIN");
  try {
    for (let i = 0; i < 10_000; i++) {
      const id = "RUN-PERF-" + p.slice(0, 8) + "-" + i;
      insertRun.run(id, p, new Date(start + i * 242_000).toISOString());
      for (let j = 0; j < 20; j++) insertResult.run(id, j, j === 0 ? "PF-HOT" : "PF-" + ((i * 19 + j) % 500), (i + j) % 17 === 0 ? "failed" : "passed", (i + j) % 20 === 3 ? 1 : 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const cpu = <T>(run: () => T): [T, number] => {
    const before = process.cpuUsage();
    const value = run();
    const spent = process.cpuUsage(before);
    return [value, (spent.user + spent.system) / 1000];
  };
  const [items, rankingMs] = cpu(() => flakyRates(db, p, { days: 30 }));
  t.diagnostic(`ranking: ${Math.round(rankingMs)} ms of CPU time, ${items.length} cases`);
  assert.ok(items.length > 100, "the fixture has flaky cases");
  assert.ok(rankingMs < 1000, `the ranking took ${Math.round(rankingMs)} ms of CPU time (bound 1000 ms)`);
  const [series, trendMs] = cpu(() => flakyTrend(db, p, "PF-HOT", { days: 30 }));
  t.diagnostic(`trend: ${Math.round(trendMs)} ms of CPU time, ${series.points.length} days`);
  assert.equal(series.points.reduce((sum, point) => sum + point.results, 0), 10_000, "every run's PF-HOT result is read");
  assert.ok(trendMs < 200, `the trend took ${Math.round(trendMs)} ms of CPU time (bound 200 ms)`);
});
