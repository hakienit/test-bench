// TB-083c (ADR 0067): CI shard uploads with one `runKey` merge into one run of the token's project. Over HTTP on one local and one
// hosted server in this process, real ingest tokens. Heavy seeding (100 uploads, 99,990 results) goes through core `ingestResults` on
// the server's own database; every refusal is proven to store nothing (runs, results, run_keys, audit, notifications). The
// 24-hour window is driven by rewriting `run_keys.created_at` (the contract has no clock to inject). No sleeps. Criteria are the spec's.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, type Db, enableNotifications, ingestResults, type NewResult, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const REASON = "Release approved by the product owner";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  json: Json;
}
interface Options {
  cookie?: string;
  bearer?: string;
  json?: unknown;
  body?: Buffer;
}
interface Instance {
  db: Db;
  port: number;
  session: string;
  hosted: boolean;
  call(method: string, path: string, options?: Options): Promise<Reply>;
  /** Full control of the headers; `early` sends the headers with a promised body and never sends it. */
  send(method: string, path: string, headers: Record<string, string>, body?: Buffer, early?: boolean): Promise<Reply>;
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
  const send: Instance["send"] = (method, path, headers, body, early = false) =>
    new Promise((done, fail) => {
      let replied = false;
      const guard = early ? setTimeout(() => fail(new Error("no answer before the body was sent: the server waits for the body")), 15_000) : undefined;
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          replied = true;
          clearTimeout(guard);
          const text = Buffer.concat(chunks).toString("utf8");
          done({ status: res.statusCode ?? 0, json: text && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : null });
          if (early) req.destroy();
        });
      });
      req.on("error", (error) => {
        if (!replied) fail(error);
      });
      if (early) req.flushHeaders();
      else req.end(body);
    });
  const call: Instance["call"] = (method, path, options = {}) => {
    const body = options.body ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
    const session = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    return send(
      method,
      path,
      {
        ...(options.bearer ? { Authorization: "Bearer " + options.bearer } : session ? { Cookie: session } : {}),
        ...(method !== "GET" && !options.bearer ? { Origin: `http://127.0.0.1:${port}` } : {}),
        ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(options.body ? { "Content-Type": "application/octet-stream" } : {}),
      },
      body,
    );
  };
  return {
    db,
    port,
    session: bench.token,
    hosted,
    call,
    send,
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
let adminCookie = "";
let counter = 0;
const unique = (label: string) => `${label}-${++counter}-${randomUUID().slice(0, 8)}`;

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb083c-merge-"));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  enableNotifications(local.db);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  // The session cookie comes in Set-Cookie, which `call` does not return: read it through a raw request.
  adminCookie = await new Promise<string>((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port: hosted.port, method: "POST", path: "/api/v1/auth/login", agent: false, headers: { Host: `127.0.0.1:${hosted.port}`, "Content-Type": "application/json", Origin: `http://127.0.0.1:${hosted.port}` } }, (res) => {
      res.resume();
      res.on("end", () => done(String(res.headers["set-cookie"] ?? "").split(";")[0]!));
    });
    req.on("error", fail);
    req.end(JSON.stringify({ username: "admin", password: PASSWORD }));
  });
  assert.ok(adminCookie.includes("="), "an admin session cookie");
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

// ---------- builders ----------

interface T {
  name: string;
  status?: "passed" | "failed" | "skipped";
  /** CTRF `extra.caseId`; absent = the positional fallback id (a third-party report). */
  id?: string;
  file?: string;
  flaky?: boolean;
}
const ctrf = (tests: T[]) =>
  Buffer.from(
    JSON.stringify({
      reportFormat: "CTRF",
      results: {
        tests: tests.map((t) => ({
          name: t.name,
          status: t.status ?? "passed",
          duration: 5,
          ...(t.file ? { filePath: t.file } : {}),
          ...(t.flaky ? { flaky: true, retries: 1 } : {}),
          ...(t.id ? { extra: { caseId: t.id } } : {}),
        })),
      },
    }),
  );
/** JUnit: a name that starts with an id ("M01 login") makes that id the case id; `failed` marks the case failed. */
const junit = (cases: Array<[name: string, failed?: boolean]>) =>
  Buffer.from(`<testsuite>${cases.map(([name, failed]) => `<testcase name="${name}" time="1">${failed ? '<failure message="boom"/>' : ""}</testcase>`).join("")}</testsuite>`);
const NOT_A_REPORT = Buffer.from("not a report");

interface Ctx {
  name: string;
  inst: Instance;
  project: string;
  token: string;
  tokenId: string;
  tokenName: string;
}
const withAdmin = (inst: Instance): Options => (inst.hosted ? { cookie: adminCookie } : {});

async function newProject(inst: Instance, label: string): Promise<Ctx> {
  const name = unique(label);
  const made = await inst.call("POST", "/projects", { ...withAdmin(inst), json: { name, ...(inst.hosted ? { lead: "admin" } : {}) } });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const tokenName = "CI shard";
  const token = await inst.call("POST", `/projects/${made.json.id}/ingest-tokens`, { ...withAdmin(inst), json: { name: tokenName } });
  assert.equal(token.status, 201, JSON.stringify(token.json));
  return { name: inst.hosted ? "hosted" : "local", inst, project: made.json.id, token: token.json.token, tokenId: token.json.id, tokenName };
}

/** Runs the body once on a fresh project of the local and of the hosted instance; a failure names the instance. */
const each = (title: string, body: (ctx: Ctx) => Promise<void>) =>
  test(title, async () => {
    for (const inst of [local, hosted]) {
      const ctx = await newProject(inst, "P");
      try {
        await body(ctx);
      } catch (failure) {
        if (failure instanceof Error) failure.message = `[${ctx.name}] ${failure.message}`;
        throw failure;
      }
    }
  });

const admin = (ctx: Ctx) => withAdmin(ctx.inst);
const up = (ctx: Ctx, query: string, body: Buffer = junit([["Z01 only", false]]), token = ctx.token) => ctx.inst.call("POST", "/ingest" + query, { body, bearer: token });
const getRun = async (ctx: Ctx, id: string) => (await ctx.inst.call("GET", `/runs/${id}`, admin(ctx))).json;
const getResults = async (ctx: Ctx, id: string) => {
  const reply = await ctx.inst.call("GET", `/runs/${id}/results?limit=500`, admin(ctx));
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return (reply.json.items as Json[]).sort((a, b) => a.seq - b.seq);
};
const q = (db: Db, sql: string, ...args: Array<string | number>) => db.prepare(sql).all(...args) as Json[];
const n = (db: Db, sql: string, ...args: Array<string | number>) => (db.prepare(sql).get(...args) as { n: number }).n;
const runCount = (ctx: Ctx) => n(ctx.inst.db, "SELECT COUNT(*) AS n FROM runs WHERE project_id = ?", ctx.project);
const keyRows = (ctx: Ctx) => q(ctx.inst.db, "SELECT * FROM run_keys WHERE project_id = ? ORDER BY run_key", ctx.project);
/** Everything a refusal must leave alone: the project's runs and results, every key row, the audit log and the notifications. */
const snapshot = (ctx: Ctx) => {
  const db = ctx.inst.db;
  return JSON.stringify([
    q(db, "SELECT * FROM runs WHERE project_id = ? ORDER BY id", ctx.project),
    q(db, "SELECT r.* FROM results r JOIN runs u ON u.id = r.run_id WHERE u.project_id = ? ORDER BY r.run_id, r.seq", ctx.project),
    q(db, "SELECT * FROM run_keys ORDER BY project_id, run_key"),
    q(db, "SELECT * FROM audit_log ORDER BY id"),
    q(db, "SELECT * FROM notifications ORDER BY id"),
  ]);
};
const keyOf = (ctx: Ctx, key: string) => (ctx.inst.db.prepare("SELECT run_id FROM run_keys WHERE project_id = ? AND run_key = ?").get(ctx.project, key) as { run_id: string } | undefined)?.run_id;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const setKeyRow = (ctx: Ctx, key: string, set: string, ...values: Array<string | number>) => ctx.inst.db.prepare(`UPDATE run_keys SET ${set} WHERE project_id = ? AND run_key = ?`).run(...values, ctx.project, key);
const post = (ctx: Ctx, path: string, json: unknown) => ctx.inst.call("POST", path, { ...admin(ctx), json });
const suiteOf = async (ctx: Ctx, name: string) => {
  const made = await post(ctx, `/projects/${ctx.project}/suites`, { name, kind: "vitest" });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return made.json.id as string;
};
const envOf = async (ctx: Ctx, name: string) => {
  const made = await post(ctx, `/projects/${ctx.project}/environments`, { name, baseUrl: `https://${name.toLowerCase()}.example.test` });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return made.json as { id: string; name: string };
};
const row = (over: Partial<NewResult> = {}): NewResult => ({ caseId: "SEED-1", title: "seed", file: null, status: "passed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null, ...over });
const SHA = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
const stable = (items: Json[]) => items.map((i) => [i.seq, i.caseId, i.title, i.file, i.status, i.flaky, i.durationMs]);

// ---------- 40-43, 66: first upload, second upload, one row in the history ----------

each("AC40, AC41: a new key answers 201 with runKey and uploads 1, creates one run and one key row; the run detail says uploads 1", async (ctx) => {
  const key = unique("pipe");
  const reply = await up(ctx, `?runKey=${key}&label=Shard%201`, junit([["A01 login"], ["A02 pay", true]]));
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  assert.deepEqual(Object.keys(reply.json).sort(), ["environment", "failed", "format", "id", "runKey", "total", "uploads"]);
  assert.deepEqual([reply.json.runKey, reply.json.uploads, reply.json.total, reply.json.failed, reply.json.format, reply.json.environment], [key, 1, 2, 1, "junit", null]);
  assert.equal(runCount(ctx), 1);
  const rows = keyRows(ctx);
  assert.deepEqual([rows.length, rows[0]!.run_key, rows[0]!.run_id, rows[0]!.uploads], [1, key, reply.json.id, 1]);
  const run = await getRun(ctx, reply.json.id);
  assert.deepEqual([run.uploads, run.total, run.status, run.label], [1, 2, "failed", "Shard 1"]);
  const reads = [run, (await ctx.inst.call("GET", `/runs?projectId=${ctx.project}`, admin(ctx))).json, await getResults(ctx, reply.json.id)];
  for (const body of reads) assert.ok(!JSON.stringify(body).includes(key), "the key is never returned by a read");
});

each("AC42, AC43, AC66: a second upload with 3 other cases (JUnit, then CTRF with positional ids) merges into the same run: 5 results, uploads 2, one row in the list", async (ctx) => {
  const junitKey = unique("junit");
  const first = await up(ctx, `?runKey=${junitKey}`, junit([["J01 a"], ["J02 b"]]));
  const second = await up(ctx, `?runKey=${junitKey}`, junit([["J03 c"], ["J04 d"], ["J05 e"]]));
  assert.equal(second.status, 201, JSON.stringify(second.json));
  assert.deepEqual([second.json.id, second.json.uploads, second.json.total, second.json.failed], [first.json.id, 2, 5, 0]);
  const run = await getRun(ctx, first.json.id);
  assert.deepEqual([run.total, run.uploads], [5, 2]);
  assert.equal((await getResults(ctx, first.json.id)).length, 5);

  // A third-party CTRF report has no case ids: both shards number their tests from 0, so the ids collide across shards.
  const ctrfKey = unique("ctrf");
  const c1 = await up(ctx, `?runKey=${ctrfKey}`, ctrf([{ name: "alpha" }, { name: "beta" }]));
  const c2 = await up(ctx, `?runKey=${ctrfKey}`, ctrf([{ name: "gamma" }, { name: "delta" }, { name: "epsilon" }]));
  assert.deepEqual([c2.status, c2.json.id, c2.json.total, c2.json.uploads], [201, c1.json.id, 5, 2], JSON.stringify(c2.json));
  const ctrfRows = await getResults(ctx, c1.json.id);
  assert.deepEqual(ctrfRows.map((r) => r.title).sort(), ["alpha", "beta", "delta", "epsilon", "gamma"]);
  assert.equal(new Set(ctrfRows.map((r) => r.caseId)).size, ctrfRows.length, "positional ids of the two shards stay unique in the merged run");

  // Mixed formats on one key.
  const mixedKey = unique("mixed");
  const m1 = await up(ctx, `?runKey=${mixedKey}`, junit([["X01 x"]]));
  const m2 = await up(ctx, `?runKey=${mixedKey}`, ctrf([{ name: "other", id: "X02" }]));
  assert.deepEqual([m2.status, m2.json.id, m2.json.total], [201, m1.json.id, 2]);

  // The history lists a merged run once; the other keys are other runs.
  const list = await ctx.inst.call("GET", `/runs?projectId=${ctx.project}`, admin(ctx));
  assert.equal(list.status, 200);
  assert.equal(list.json.total, 3);
  assert.equal((list.json.items as Json[]).filter((item) => item.id === first.json.id).length, 1);
});

// ---------- 44: a repeated case is replaced ----------

each("AC44: the same report sent twice leaves the same rows and counts (JUnit, JUnit listing one case twice, CTRF without ids)", async (ctx) => {
  const check = async (label: string, body: Buffer, expected: number) => {
    const key = unique(label);
    const first = await up(ctx, `?runKey=${key}`, body);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const before = [stable(await getResults(ctx, first.json.id)), (await getRun(ctx, first.json.id)).total];
    const again = await up(ctx, `?runKey=${key}`, body);
    assert.deepEqual([again.status, again.json.id, again.json.uploads, again.json.total], [201, first.json.id, 2, expected], label + JSON.stringify(again.json));
    assert.deepEqual([stable(await getResults(ctx, first.json.id)), (await getRun(ctx, first.json.id)).total], before, label);
    assert.equal(before[1], expected);
    const third = await up(ctx, `?runKey=${key}`, body);
    assert.deepEqual([third.json.total, third.json.uploads], [expected, 3], label);
  };
  await check("junit", junit([["D01 one"], ["D02 two", true]]), 2);
  await check("twice", junit([["D03 same title"], ["D03 same title"]]), 2); // one case listed twice in one upload is kept twice, as today
  await check("ctrf", ctrf([{ name: "no id one" }, { name: "no id two", status: "failed" }]), 2);
});

// ---------- 45: fail then pass is flaky ----------

each("AC45: a case that failed in one upload and passed in a later one is stored passed and flaky, and TB-083a's rate counts it (JUnit)", async (ctx) => {
  const key = unique("flaky");
  const first = await up(ctx, `?runKey=${key}`, junit([["FL01 checkout", true], ["FL02 refund"]]));
  const second = await up(ctx, `?runKey=${key}`, junit([["FL01 checkout"]]));
  assert.deepEqual([second.status, second.json.id, second.json.total, second.json.failed], [201, first.json.id, 2, 0], JSON.stringify(second.json));
  const rows = await getResults(ctx, first.json.id);
  const a = rows.find((r) => r.caseId === "FL01")!;
  assert.deepEqual([a.status, a.flaky], ["passed", true]);
  assert.deepEqual([rows.find((r) => r.caseId === "FL02")!.status, rows.find((r) => r.caseId === "FL02")!.flaky], ["passed", false]);
  const run = await getRun(ctx, first.json.id);
  assert.deepEqual([run.status, run.flaky, run.failed, run.passed], ["passed", 1, 0, 2]);
  assert.equal(n(ctx.inst.db, "SELECT COUNT(*) AS n FROM results WHERE run_id = ? AND status = 'passed' AND flaky = 1", first.json.id), 1, "the row TB-083a's rate reads");
  const rates = await ctx.inst.call("GET", `/projects/${ctx.project}/flaky-rates`, admin(ctx));
  assert.equal(rates.status, 200, JSON.stringify(rates.json));
  const found = (rates.json.items as Json[]).find((item) => item.caseKey === "FL01");
  assert.ok(found, "FL01 ranks: " + JSON.stringify(rates.json));
  assert.equal(found.flaky, 1);
  assert.ok(!(rates.json.items as Json[]).some((item) => item.caseKey === "FL02"));
  const trend = await ctx.inst.call("GET", `/projects/${ctx.project}/flaky-trend?caseKey=FL01`, admin(ctx));
  assert.equal(trend.status, 200, JSON.stringify(trend.json));
  assert.deepEqual((trend.json.points as Json[]).map((point) => [point.flaky, point.results]), [[1, 1]], "one finished result of FL01, flaky: " + JSON.stringify(trend.json));
});

each("AC45: a third-party CTRF retry shard (no case ids) holding only the failed test pairs it by title and file, not by its index", async (ctx) => {
  const key = unique("retry");
  // Shard 1: B at index 0, A at index 1 (CASE-...001). The retry shard lists only A, now at index 0 (CASE-...000).
  const first = await up(ctx, `?runKey=${key}`, ctrf([{ name: "B stays", file: "b.spec.ts" }, { name: "A retried", status: "failed", file: "a.spec.ts" }]));
  assert.equal((await getRun(ctx, first.json.id)).status, "failed");
  const stored = await getResults(ctx, first.json.id);
  const storedA = stored.find((r) => r.title === "A retried")!.caseId;
  const storedB = stored.find((r) => r.title === "B stays")!.caseId;
  assert.notEqual(storedA, storedB, "two tests of one report have two ids");
  const retry = await up(ctx, `?runKey=${key}`, ctrf([{ name: "A retried", file: "a.spec.ts" }]));
  assert.deepEqual([retry.status, retry.json.id, retry.json.total, retry.json.failed], [201, first.json.id, 2, 0], JSON.stringify(retry.json));
  const rows = await getResults(ctx, first.json.id);
  const a = rows.find((r) => r.title === "A retried")!;
  const b = rows.find((r) => r.title === "B stays")!;
  assert.deepEqual([a.status, a.flaky, b.status, b.flaky], ["passed", true, "passed", false], "the index-0 case is untouched");
  assert.equal(rows.length, 2);
  assert.equal((await getRun(ctx, first.json.id)).status, "passed");
  // Ids stay unique inside the run: A keeps the id it was stored with, B is untouched.
  assert.equal(new Set(rows.map((r) => r.caseId)).size, rows.length, "case ids are unique in the merged run");
  assert.deepEqual([a.caseId, b.caseId], [storedA, storedB]);
  assert.notEqual(a.caseId, b.caseId);
  // TB-083a's rate sees A and B as two cases: only A is flaky, with one finished result of its own.
  const rates = (await ctx.inst.call("GET", `/projects/${ctx.project}/flaky-rates`, admin(ctx))).json.items as Json[];
  assert.deepEqual(rates.map((item) => [item.flaky, item.results]), [[1, 1]], "A alone is flaky: " + JSON.stringify(rates));
});

each("AC45: every flaky transition: fail-pass is flaky, fail-pass-pass stays flaky, pass-fail is failed and not flaky, fail-pass-fail is failed and not flaky", async (ctx) => {
  const key = unique("moves");
  const one = await up(ctx, `?runKey=${key}`, junit([["F01 a", true], ["F02 b", true], ["F03 c"], ["F04 d", true]]));
  await up(ctx, `?runKey=${key}`, junit([["F01 a"], ["F02 b"], ["F03 c", true], ["F04 d"]]));
  const last = await up(ctx, `?runKey=${key}`, junit([["F02 b"], ["F04 d", true]]));
  assert.deepEqual([last.json.id, last.json.uploads, last.json.total], [one.json.id, 3, 4]);
  const by = Object.fromEntries((await getResults(ctx, one.json.id)).map((r) => [r.caseId, [r.status, r.flaky]]));
  assert.deepEqual(by, { F01: ["passed", true], F02: ["passed", true], F03: ["failed", false], F04: ["failed", false] });
  const run = await getRun(ctx, one.json.id);
  assert.deepEqual([run.status, run.total, run.passed, run.failed, run.flaky], ["failed", 4, 2, 2, 2]);
});

each("AC45: a stored failure that turns flaky through a merge keeps its earlier error code and message", async (ctx) => {
  const key = unique("evidence");
  const first = await up(ctx, `?runKey=${key}`, junit([["E01 broken", true]]));
  const failed = (await getResults(ctx, first.json.id))[0]!;
  assert.deepEqual([failed.status, failed.errorCode, failed.message], ["failed", "assertion-failed", "boom"]);
  await up(ctx, `?runKey=${key}`, junit([["E01 broken"]]));
  const [after] = await getResults(ctx, first.json.id);
  assert.deepEqual([after!.status, after!.flaky, after!.errorCode, after!.message], ["passed", true, "assertion-failed", "boom"], "the evidence of the earlier failure stays");
});

each("AC46: a failure replaced by a skipped result is no longer a failure: the later skipped result stays and the run can turn passed (accepted default)", async (ctx) => {
  const key = unique("skipped");
  const first = await up(ctx, `?runKey=${key}`, junit([["K01 later skipped", true]]));
  assert.equal((await getRun(ctx, first.json.id)).status, "failed");
  const skip = await up(ctx, `?runKey=${key}`, Buffer.from('<testsuite><testcase name="K01 later skipped"><skipped/></testcase></testsuite>'));
  assert.deepEqual([skip.status, skip.json.id, skip.json.total, skip.json.failed], [201, first.json.id, 1, 0], JSON.stringify(skip.json));
  const [row0] = await getResults(ctx, first.json.id);
  assert.deepEqual([row0!.status, row0!.flaky], ["skipped", false]);
  const run = await getRun(ctx, first.json.id);
  assert.deepEqual([run.status, run.failed, run.skipped, run.flaky], ["passed", 0, 1, 0]);
});

// ---------- 46, 47: status and counts follow the stored results ----------

each("AC46, AC47: a failed case turns a passed run failed; passed, failed, skipped, flaky and total equal the counts over the stored results", async (ctx) => {
  const key = unique("status");
  const first = await up(ctx, `?runKey=${key}`, ctrf([{ name: "p1", id: "S01" }, { name: "p2", id: "S02" }, { name: "sk", id: "S03", status: "skipped" }]));
  assert.equal((await getRun(ctx, first.json.id)).status, "passed");
  const second = await up(ctx, `?runKey=${key}`, ctrf([{ name: "bad", id: "S04", status: "failed" }, { name: "retried", id: "S05", flaky: true }]));
  assert.deepEqual([second.json.id, second.json.total, second.json.failed], [first.json.id, 5, 1]);
  const run = await getRun(ctx, first.json.id);
  assert.equal(run.status, "failed");
  const rows = await getResults(ctx, first.json.id);
  const count = (pick: (r: Json) => boolean) => rows.filter(pick).length;
  assert.deepEqual(
    [run.total, run.passed, run.failed, run.skipped, run.flaky],
    [rows.length, count((r) => r.status === "passed"), count((r) => r.status === "failed"), count((r) => r.status === "skipped"), count((r) => r.flaky)],
  );
  assert.deepEqual([run.total, run.passed, run.failed, run.skipped, run.flaky], [5, 3, 1, 1, 1]);
  // The merged run keeps its first upload's time facts; finished_at is set.
  assert.ok(run.finishedAt, "finished");
  // Fixing the failure in a later upload turns it passed again.
  await up(ctx, `?runKey=${key}`, ctrf([{ name: "bad", id: "S04" }]));
  assert.equal((await getRun(ctx, first.json.id)).status, "passed");
});

// ---------- 48, 49: keys belong to a project ----------

each("AC48, AC49: the same key in two projects is two runs; one project's closed, full or conflicting key never touches the other's", async (ctx) => {
  const other = await newProject(ctx.inst, "Q");
  const key = unique("shared");
  const p1 = await up(ctx, `?runKey=${key}&label=P`, junit([["P01 p"]]));
  const snap = async () => JSON.stringify([stable(await getResults(ctx, p1.json.id)), await getRun(ctx, p1.json.id), keyRows(ctx)]);
  const before = await snap();
  const q1 = await up(other, `?runKey=${key}&label=Q`, junit([["Q01 q"], ["Q02 q"]]), other.token);
  assert.deepEqual([q1.status, q1.json.uploads, q1.json.total], [201, 1, 2], JSON.stringify(q1.json));
  assert.notEqual(q1.json.id, p1.json.id);
  assert.equal(await snap(), before, "P's run is as it was");
  assert.deepEqual([runCount(ctx), runCount(other)], [1, 1]);
  // P's key becomes closed and full: P's token is refused, Q's token still merges into Q's own run with that key text.
  setKeyRow(ctx, key, "created_at = ?, uploads = 100", ago(25 * 60));
  const refused = await up(ctx, `?runKey=${key}`, junit([["P02 p"]]));
  assert.deepEqual([refused.status, refused.json], [409, { error: "run-key-closed" }]);
  // Q's refusal is Q's own conflict (its run lacks the environment), never P's closed state.
  const q2 = await up(other, `?runKey=${key}&environment=${(await envOf(other, "Qenv")).name}`, junit([["Q03 q"]]), other.token);
  assert.deepEqual([q2.status, q2.json], [409, { error: "run-key-conflict", field: "environment" }]);
  const q3 = await up(other, `?runKey=${key}`, junit([["Q03 q"]]), other.token);
  assert.deepEqual([q3.status, q3.json.id, q3.json.uploads, q3.json.total], [201, q1.json.id, 2, 3]);
  // A key only P has: Q's token opens a new run, nothing says it exists in P.
  const only = unique("only-p");
  await up(ctx, `?runKey=${only}`, junit([["P05 p"]]));
  setKeyRow(ctx, only, "created_at = ?, uploads = 100", ago(25 * 60));
  const fresh = await up(other, `?runKey=${only}`, junit([["Q05 q"]]), other.token);
  assert.deepEqual([fresh.status, fresh.json.uploads], [201, 1]);
});

// ---------- 50, 51, 52: parameters of a later upload ----------

each("AC50, AC51: a later upload naming another suite, environment, app version or commit is 409 run-key-conflict with that field and stores nothing; the same value or none is 201", async (ctx) => {
  const [s1, s2] = [await suiteOf(ctx, "Unit"), await suiteOf(ctx, "Smoke")];
  const [e1, e2] = [await envOf(ctx, "Staging"), await envOf(ctx, "Production")];
  const key = unique("params");
  const full = `suiteId=${s1}&environment=${e1.name}&appVersion=1.0.0&commit=${SHA}`;
  const first = await up(ctx, `?runKey=${key}&${full}`, junit([["C01 c"]]));
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const before = snapshot(ctx);
  const refuse = async (query: string, field: string) => {
    const reply = await up(ctx, `?runKey=${key}&${query}`, junit([["C99 more"]]));
    assert.deepEqual([reply.status, reply.json], [409, { error: "run-key-conflict", field }], query);
  };
  await refuse(`suiteId=${s2}`, "suiteId");
  await refuse(`environment=${e2.name}`, "environment");
  await refuse("appVersion=2.0.0", "appVersion");
  await refuse(`commit=${"a".repeat(40)}`, "commit");
  await refuse(`commit=${"a".repeat(64)}`, "commit");
  // The fields are checked in this order.
  await refuse(`commit=${"b".repeat(40)}&appVersion=3&environment=${e2.name}&suiteId=${s2}`, "suiteId");
  await refuse(`commit=${"b".repeat(40)}&appVersion=3&environment=${e2.name}`, "environment");
  await refuse(`commit=${"b".repeat(40)}&appVersion=3`, "appVersion");
  assert.equal(snapshot(ctx), before, "nothing stored by any refusal");
  // The same values (any case for the commit) or none: merged.
  const same = await up(ctx, `?runKey=${key}&${full.replace(SHA, SHA.toLowerCase())}`, junit([["C02 c"]]));
  assert.deepEqual([same.status, same.json.uploads, same.json.total], [201, 2, 2], JSON.stringify(same.json));
  const none = await up(ctx, `?runKey=${key}`, junit([["C03 c"]]));
  assert.deepEqual([none.status, none.json.uploads, none.json.total], [201, 3, 3]);
  const some = await up(ctx, `?runKey=${key}&appVersion=1.0.0`, junit([["C04 c"]]));
  assert.deepEqual([some.status, some.json.uploads], [201, 4]);
  const saved = await getRun(ctx, first.json.id);
  assert.deepEqual([saved.suiteId, saved.environmentId, saved.record.appVersion.version, saved.record.testCommit.sha], [s1, e1.id, "1.0.0", SHA.toLowerCase()]);

  // A run without an environment (or other parameter) refuses a later shard that names one.
  const bare = unique("bare");
  await up(ctx, `?runKey=${bare}`, junit([["C10 c"]]));
  const before2 = snapshot(ctx);
  for (const [query, field] of [[`environment=${e1.name}`, "environment"], ["appVersion=1.0.0", "appVersion"], [`commit=${SHA}`, "commit"], [`suiteId=${s1}`, "suiteId"]] as const) {
    const reply = await up(ctx, `?runKey=${bare}&${query}`, junit([["C11 c"]]));
    assert.deepEqual([reply.status, reply.json], [409, { error: "run-key-conflict", field }], query);
  }
  assert.equal(snapshot(ctx), before2);
});

each("AC52: a later label does not rename the run, nor change its created or started time", async (ctx) => {
  const key = unique("label");
  const first = await up(ctx, `?runKey=${key}&label=Shard%201`, junit([["L01 l"]]));
  const before = await getRun(ctx, first.json.id);
  const second = await up(ctx, `?runKey=${key}&label=Shard%202`, junit([["L02 l"]]));
  assert.equal(second.status, 201);
  const after = await getRun(ctx, first.json.id);
  assert.deepEqual([after.label, after.createdAt, after.startedAt, after.durationMs], [before.label, before.createdAt, before.startedAt, before.durationMs]);
  assert.equal(after.label, "Shard 1");
});

// ---------- 53, 54, 55: the limits ----------

each("AC53: a key opened more than 24 hours ago is 409 run-key-closed and stores nothing; 23 hours 59 minutes still merges", async (ctx) => {
  const key = unique("window");
  const first = await up(ctx, `?runKey=${key}`, junit([["W01 w"]]));
  setKeyRow(ctx, key, "created_at = ?", ago(24 * 60 + 1));
  const before = snapshot(ctx);
  const late = await up(ctx, `?runKey=${key}`, junit([["W02 w"]]));
  assert.deepEqual([late.status, late.json], [409, { error: "run-key-closed" }]);
  assert.equal(snapshot(ctx), before);
  const inside59 = ago(23 * 60 + 59);
  setKeyRow(ctx, key, "created_at = ?", inside59);
  const inside = await up(ctx, `?runKey=${key}`, junit([["W02 w"]]));
  assert.deepEqual([inside.status, inside.json.id, inside.json.uploads, inside.json.total], [201, first.json.id, 2, 2], JSON.stringify(inside.json));
  // The window counts from the first upload: a merge does not reopen it.
  assert.equal(keyRows(ctx).find((r) => r.run_key === key)!.created_at, inside59, "created_at is still the first upload's");
});

test("AC53: the window is exactly 24 hours: at 24 h an upload merges, 1 ms later it is run-key-closed (clock mocked, core calls only)", async (t) => {
  const ctx = await newProject(local, "Clock");
  const key = unique("exact");
  const result = [row({ caseId: "CLK-1", title: "clock 1" })];
  ingestResults(ctx.inst.db, ctx.project, { label: "Shard", runKey: key, results: result });
  const opened = "2026-11-03T10:00:00.000Z";
  setKeyRow(ctx, key, "created_at = ?", opened);
  const at = Date.parse(opened) + 24 * 3_600_000;
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const merged = ingestResults(ctx.inst.db, ctx.project, { label: "Shard", runKey: key, results: [row({ caseId: "CLK-2", title: "clock 2" })] });
  assert.equal(merged.uploads, 2, "exactly 24 hours after the first upload still merges");
  t.mock.timers.setTime(at + 1);
  assert.throws(() => ingestResults(ctx.inst.db, ctx.project, { label: "Shard", runKey: key, results: [row({ caseId: "CLK-3", title: "clock 3" })] }), { message: "run-key-closed" });
  t.mock.timers.reset();
  assert.equal(keyRows(ctx)[0]!.uploads, 2, "the refused upload stored nothing");
});

each("AC54: 100 uploads merge, the 101st is 409 run-key-full and stores nothing", async (ctx) => {
  const key = unique("hundred");
  for (let i = 0; i < 99; i++) ingestResults(ctx.inst.db, ctx.project, { label: "Shard", runKey: key, results: [row({ caseId: "SEED-" + i, title: "seed " + i })] });
  assert.equal(keyRows(ctx)[0]!.uploads, 99);
  const hundredth = await up(ctx, `?runKey=${key}`, junit([["H01 h"]]));
  assert.deepEqual([hundredth.status, hundredth.json.uploads, hundredth.json.total], [201, 100, 100], JSON.stringify(hundredth.json));
  const before = snapshot(ctx);
  const over = await up(ctx, `?runKey=${key}`, junit([["H02 h"]]));
  assert.deepEqual([over.status, over.json], [409, { error: "run-key-full" }]);
  assert.equal(snapshot(ctx), before);
  assert.equal(runCount(ctx), 1);
});

// Alone: about 1.8 s for the whole test per instance (3.6 s for both): five core uploads of up to 20,000 rows, then the HTTP steps. No time is asserted.
each("AC55: a run holding 99,990 results refuses 20 (even ones it already has), takes 10 new ones to exactly 100,000, then refuses 1 more", async (ctx) => {
  const key = unique("big");
  const bulk = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row({ caseId: "BULK-" + (from + i), title: `BULK-${from + i} title` }));
  for (const [from, to] of [[0, 20_000], [20_000, 40_000], [40_000, 60_000], [60_000, 80_000], [80_000, 99_990]] as const) ingestResults(ctx.inst.db, ctx.project, { label: "Bulk", runKey: key, results: bulk(from, to) });
  const runId = keyOf(ctx, key)!;
  const total = () => [n(ctx.inst.db, "SELECT COUNT(*) AS n FROM results WHERE run_id = ?", runId), n(ctx.inst.db, "SELECT total AS n FROM runs WHERE id = ?", runId), n(ctx.inst.db, "SELECT uploads AS n FROM run_keys WHERE run_id = ?", runId)];
  assert.deepEqual(total(), [99_990, 99_990, 5]);
  const names = (prefix: string, count: number, from = 0) => junit(Array.from({ length: count }, (_, i) => [`${prefix}-${from + i} title`] as [string]));
  const auditBefore = n(ctx.inst.db, "SELECT COUNT(*) AS n FROM audit_log");
  for (const body of [names("NEW", 20), names("BULK", 20)]) {
    const refused = await up(ctx, `?runKey=${key}`, body);
    assert.deepEqual([refused.status, refused.json], [409, { error: "run-key-full" }]);
    assert.deepEqual(total(), [99_990, 99_990, 5], "nothing stored");
  }
  assert.equal(n(ctx.inst.db, "SELECT COUNT(*) AS n FROM audit_log"), auditBefore);
  const exact = await up(ctx, `?runKey=${key}`, names("NEW", 10));
  assert.deepEqual([exact.status, exact.json.total, exact.json.uploads], [201, 100_000, 6], JSON.stringify(exact.json));
  assert.deepEqual(total(), [100_000, 100_000, 6]);
  const one = await up(ctx, `?runKey=${key}`, names("NEW", 1, 50));
  assert.deepEqual([one.status, one.json], [409, { error: "run-key-full" }]);
  assert.deepEqual(total(), [100_000, 100_000, 6]);
});

// ---------- 56, 57: judged evidence ----------

const failingKeyedRun = async (ctx: Ctx, key: string, query = "") => {
  const first = await up(ctx, `?runKey=${key}${query}`, junit([["J01 broken", true]]));
  assert.equal(first.status, 201, JSON.stringify(first.json));
  return first.json.id as string;
};
const override = async (ctx: Ctx, run: string) => {
  const gate = await ctx.inst.call("GET", `/runs/${run}/gate`, admin(ctx));
  assert.equal(gate.status, 200, JSON.stringify(gate.json));
  const made = await post(ctx, `/runs/${run}/gate/override`, { reason: REASON, fingerprint: gate.json.fingerprint });
  assert.equal(made.status, 201, JSON.stringify(made.json));
};

each("AC56: a run with a gate override takes no more uploads (409 run-key-judged, nothing stored); another run's override changes nothing", async (ctx) => {
  const [key, other] = [unique("judged"), unique("free")];
  const run = await failingKeyedRun(ctx, key);
  const free = await failingKeyedRun(ctx, other);
  await override(ctx, run);
  const before = snapshot(ctx);
  const refused = await up(ctx, `?runKey=${key}`, junit([["J02 more"]]));
  assert.deepEqual([refused.status, refused.json], [409, { error: "run-key-judged" }]);
  assert.equal(snapshot(ctx), before);
  const merged = await up(ctx, `?runKey=${other}`, junit([["J02 more"]]));
  assert.deepEqual([merged.status, merged.json.id, merged.json.uploads], [201, free, 2]);
});

each("AC57: a run that a recorded go/no-go decision names takes no more uploads; a decision that names other runs does not refuse", async (ctx) => {
  const suite = await suiteOf(ctx, "Release suite");
  const env = await envOf(ctx, "Release");
  const keyed = unique("decided");
  const bystander = unique("bystander");
  const named = await up(ctx, `?runKey=${keyed}&suiteId=${suite}&environment=${env.name}`, junit([["R01 r"]]));
  assert.equal(named.status, 201, JSON.stringify(named.json));
  // No suite: this run is never an evaluation of the plan.
  const other = await up(ctx, `?runKey=${bystander}`, junit([["R02 r"]]));
  const keyCase = "RL" + counter + "-1";
  const made = await post(ctx, `/projects/${ctx.project}/cases`, { key: keyCase, title: "Title", steps: [{ action: "a", expected: "b" }] });
  assert.ok([200, 201].includes(made.status), JSON.stringify(made.json));
  const plan = await post(ctx, `/projects/${ctx.project}/plans`, { name: unique("Release"), scope: { caseKeys: [keyCase], folders: [] }, environmentId: env.id });
  assert.equal(plan.status, 201, JSON.stringify(plan.json));
  const frozen = await post(ctx, `/plans/${plan.json.id}/baseline`, {});
  assert.equal(frozen.status, 201, JSON.stringify(frozen.json));
  const readiness = await ctx.inst.call("GET", `/plans/${plan.json.id}/readiness`, admin(ctx));
  assert.equal(readiness.status, 200, JSON.stringify(readiness.json));
  assert.ok((readiness.json.evaluations as Json[]).some((e) => e.runId === named.json.id), "the plan evaluates the keyed run: " + JSON.stringify(readiness.json.evaluations));
  // Before the decision, the key still merges.
  const early = await up(ctx, `?runKey=${keyed}&suiteId=${suite}&environment=${env.name}`, junit([["R03 r"]]));
  assert.deepEqual([early.status, early.json.uploads], [201, 2]);
  const decided = await post(ctx, `/plans/${plan.json.id}/decision`, { decision: "go", reason: REASON, fingerprint: readiness.json.fingerprint });
  assert.equal(decided.status, 201, JSON.stringify(decided.json));
  const before = snapshot(ctx);
  const refused = await up(ctx, `?runKey=${keyed}`, junit([["R04 r"]]));
  assert.deepEqual([refused.status, refused.json], [409, { error: "run-key-judged" }]);
  assert.equal(snapshot(ctx), before);
  // The decision names the run with the suite, not the bystander: the bystander key merges.
  const free = await up(ctx, `?runKey=${bystander}`, junit([["R05 r"]]));
  assert.deepEqual([free.status, free.json.id, free.json.uploads], [201, other.json.id, 2]);
});

// ---------- the order of refusals ----------

each("AC50, AC53, AC54, AC56: refusals come in order (judged, closed, full, conflict), after the other 400 checks and before the body is read", async (ctx) => {
  const [s1, s2] = [await suiteOf(ctx, "Unit"), await suiteOf(ctx, "Other")];
  const env = await envOf(ctx, "Staging");
  const key = unique("order");
  const run = await failingKeyedRun(ctx, key, `&suiteId=${s1}`);
  const conflicting = `suiteId=${s2}`;
  const ask = async (query: string) => {
    const before = snapshot(ctx);
    const reply = await ctx.inst.send("POST", "/ingest?" + query, { Authorization: "Bearer " + ctx.token, "Content-Type": "application/octet-stream", "Content-Length": "100000" }, undefined, true);
    assert.equal(snapshot(ctx), before, "nothing stored by " + query);
    return [reply.status, reply.json?.error, reply.json?.field];
  };
  // Answered with the body unsent: every refusal comes before the body is read.
  setKeyRow(ctx, key, "created_at = ?, uploads = 100", ago(25 * 60));
  assert.deepEqual(await ask(`runKey=${key}&${conflicting}`), [409, "run-key-closed", undefined], "closed before full and conflict");
  setKeyRow(ctx, key, "created_at = ?, uploads = 100", new Date().toISOString());
  assert.deepEqual(await ask(`runKey=${key}&${conflicting}`), [409, "run-key-full", undefined], "full before conflict");
  setKeyRow(ctx, key, "uploads = 1");
  assert.deepEqual(await ask(`runKey=${key}&${conflicting}`), [409, "run-key-conflict", "suiteId"]);
  assert.deepEqual(await ask(`runKey=${key}&suiteId=${s1}&environment=${env.name}&appVersion=1&commit=${SHA}`), [409, "run-key-conflict", "environment"]);
  assert.deepEqual(await ask(`runKey=${key}&suiteId=${s1}&appVersion=1&commit=${SHA}`), [409, "run-key-conflict", "appVersion"]);
  assert.deepEqual(await ask(`runKey=${key}&suiteId=${s1}&commit=${SHA}`), [409, "run-key-conflict", "commit"]);
  // The other 400 checks come first, whatever the key's state.
  assert.deepEqual(await ask(`runKey=${key}&commit=zz&${conflicting}`), [400, "invalid", "commit"]);
  assert.deepEqual(await ask(`runKey=${key}&environment=Nope&${conflicting}`), [400, "unknown", "environment"]);
  assert.deepEqual(await ask(`runKey=${key}%07&${conflicting}`), [400, "invalid", "runKey"]);
  // With a body that is not a report, the 409 still wins (the body is checked after).
  const beforeBody = snapshot(ctx);
  const withBody = await up(ctx, `?runKey=${key}&${conflicting}`, NOT_A_REPORT);
  assert.deepEqual([withBody.status, withBody.json], [409, { error: "run-key-conflict", field: "suiteId" }]);
  assert.equal(snapshot(ctx), beforeBody, "nothing stored by the refusal that read a body");
  // A judged run answers run-key-judged ahead of closed, full and conflict.
  await override(ctx, run);
  setKeyRow(ctx, key, "created_at = ?, uploads = 100", ago(25 * 60));
  assert.deepEqual(await ask(`runKey=${key}&${conflicting}`), [409, "run-key-judged", undefined]);
  assert.deepEqual(await ask(`runKey=${key}&commit=zz`), [400, "invalid", "commit"]);
});

// ---------- 58, 59: two uploads at once ----------

each("AC58, AC59: uploads of a new key sent at the same moment answer 201 with one run id, one run exists and it holds every result", async (ctx) => {
  const key = unique("race");
  const pair = await Promise.all([up(ctx, `?runKey=${key}`, junit([["Q01 a"], ["Q02 b"]])), up(ctx, `?runKey=${key}`, junit([["Q03 c"], ["Q04 d"]]))]);
  assert.deepEqual(pair.map((r) => r.status), [201, 201], JSON.stringify(pair.map((r) => r.json)));
  assert.equal(pair[0]!.json.id, pair[1]!.json.id);
  assert.equal(runCount(ctx), 1);
  assert.deepEqual(pair.map((r) => r.json.uploads).sort(), [1, 2]);
  assert.deepEqual((await getResults(ctx, pair[0]!.json.id)).map((r) => r.caseId).sort(), ["Q01", "Q02", "Q03", "Q04"]);
  assert.deepEqual([keyRows(ctx).length, keyRows(ctx)[0]!.uploads, (await getRun(ctx, pair[0]!.json.id)).total], [1, 2, 4]);

  const many = unique("crowd");
  const crowd = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => up(ctx, `?runKey=${many}`, junit([[`C0${i} case`, i % 2 === 0]]))));
  assert.ok(crowd.every((r) => r.status === 201), JSON.stringify(crowd.map((r) => r.json)));
  assert.equal(new Set(crowd.map((r) => r.json.id)).size, 1);
  const id = crowd[0]!.json.id;
  assert.equal(runCount(ctx), 2);
  assert.deepEqual([keyRows(ctx).find((r) => r.run_key === many)!.uploads, (await getResults(ctx, id)).length], [6, 6]);
  const run = await getRun(ctx, id);
  assert.deepEqual([run.total, run.failed, run.status], [6, 3, "failed"]);
});

// ---------- 60, 61, 62: bad body, bad key, bad token ----------

each("AC60: an invalid body on an existing key is 400 report-invalid and the run, results, counts and uploads are unchanged", async (ctx) => {
  const key = unique("bad-body");
  const first = await up(ctx, `?runKey=${key}`, junit([["B01 b"], ["B02 b", true]]));
  const before = snapshot(ctx);
  for (const body of [NOT_A_REPORT, Buffer.from('{"reportFormat":"CTRF"}'), Buffer.from("<html></html>")]) {
    const reply = await up(ctx, `?runKey=${key}`, body);
    assert.deepEqual([reply.status, reply.json], [400, { error: "report-invalid" }], body.toString());
  }
  assert.equal(snapshot(ctx), before);
  assert.deepEqual([(await getRun(ctx, first.json.id)).uploads, (await getRun(ctx, first.json.id)).total], [1, 2]);
});

each("AC61: a key that is empty, blank, over 80 characters or holds a control or Unicode format character is 400 invalid {runKey} before the body is read, and stores nothing", async (ctx) => {
  const before = snapshot(ctx);
  const bad = ["", "%20%20", "k".repeat(81), "k%07", "k%00", "k%C2%85", "a%E2%80%AEb", "a%E2%80%8Bb", "a%EF%BB%BFb", "a%0Ab"];
  for (const value of bad) {
    // Headers only: the server must answer without waiting for the promised body.
    const early = await ctx.inst.send("POST", "/ingest?runKey=" + value, { Authorization: "Bearer " + ctx.token, "Content-Type": "application/octet-stream", "Content-Length": "100000" }, undefined, true);
    assert.deepEqual([early.status, early.json], [400, { error: "invalid", field: "runKey" }], JSON.stringify(value));
    const reply = await up(ctx, "?runKey=" + value, junit([["K01 k"]]));
    assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "runKey" }], JSON.stringify(value));
  }
  // A body over the report limit with a bad key still answers 400, or the socket closes once the server has answered.
  const huge = Buffer.alloc(20 * 1024 * 1024 + 1, 0x20);
  const oversized = await up(ctx, "?runKey=", huge).catch((failure: NodeJS.ErrnoException) => failure);
  if (oversized instanceof Error) assert.match(String(oversized.code), /ECONNRESET|EPIPE/);
  else assert.deepEqual([oversized.status, oversized.json], [400, { error: "invalid", field: "runKey" }]);
  assert.equal(snapshot(ctx), before);
  // 80 characters is fine, the text is trimmed and echoed trimmed, and it is case-sensitive.
  const long = await up(ctx, "?runKey=" + "k".repeat(80), junit([["K02 k"]]));
  assert.deepEqual([long.status, long.json.runKey], [201, "k".repeat(80)]);
  const key = unique("Trim");
  const padded = await up(ctx, `?runKey=%20%20${key}%20`, junit([["K03 k"]]));
  assert.deepEqual([padded.status, padded.json.runKey, padded.json.uploads], [201, key, 1]);
  const plain = await up(ctx, `?runKey=${key}`, junit([["K04 k"]]));
  assert.deepEqual([plain.json.id, plain.json.uploads], [padded.json.id, 2], "the trimmed text is the key");
  const lower = await up(ctx, `?runKey=${key.toLowerCase()}`, junit([["K05 k"]]));
  assert.notEqual(lower.json.id, padded.json.id, "case-sensitive");
  // The first value of a repeated parameter counts.
  const repeated = await up(ctx, `?runKey=${key}&runKey=other`, junit([["K06 k"]]));
  assert.equal(repeated.json.id, padded.json.id);
});

each("AC62: a missing, malformed, unknown or deleted token is 401 token-invalid for an upload with a key; nothing is stored", async (ctx) => {
  const key = unique("token");
  await up(ctx, `?runKey=${key}`, junit([["T01 t"]]));
  const spare = await post(ctx, `/projects/${ctx.project}/ingest-tokens`, { name: "Spare" });
  assert.equal((await ctx.inst.call("DELETE", `/ingest-tokens/${spare.json.id}`, admin(ctx))).status, 204);
  const before = snapshot(ctx);
  const type = { "Content-Type": "application/octet-stream" };
  const attempts: Array<[string, Record<string, string>]> = [
    ["no header", type],
    ["empty bearer", { ...type, Authorization: "Bearer " }],
    ["not a token", { ...type, Authorization: "Bearer nope" }],
    ["basic", { ...type, Authorization: "Basic dGJpOnNlY3JldA==" }],
    ["unknown", { ...type, Authorization: "Bearer tbi_" + "x".repeat(32) }],
    ["short", { ...type, Authorization: "Bearer tbi_" + "x".repeat(31) }],
    ["deleted", { ...type, Authorization: "Bearer " + spare.json.token }],
    ...(ctx.inst.hosted ? [] : ([["session cookie, no bearer", { ...type, Cookie: "test_bench_session=" + ctx.inst.session }]] as Array<[string, Record<string, string>]>)),
  ];
  for (const [what, headers] of attempts) {
    const reply = await ctx.inst.send("POST", `/ingest?runKey=${key}`, headers, junit([["T02 t"]]));
    assert.deepEqual([reply.status, reply.json], [401, { error: "token-invalid" }], what);
  }
  assert.equal(snapshot(ctx), before);
  // The load-summary path answers the same without a token (it was 403 same-origin-required).
  for (const headers of [type, { ...type, Authorization: "Bearer nope" }]) {
    const reply = await ctx.inst.send("POST", "/ingest/load?runId=none", headers, Buffer.from("{}"));
    assert.deepEqual([reply.status, reply.json], [401, { error: "token-invalid" }]);
  }
  // A foreign Origin is still refused, whatever the token.
  const foreign = await ctx.inst.send("POST", `/ingest?runKey=${key}`, { ...type, Authorization: "Bearer " + ctx.token, Origin: "https://evil.example" }, junit([["T03 t"]]));
  assert.deepEqual([foreign.status, foreign.json], [403, { error: "same-origin-required" }]);
  assert.equal(snapshot(ctx), before);
});

// ---------- 63, 64: no key, and runs from before ----------

each("AC63: an upload without a key behaves as before: a new run each time, no key row, the old 201 body, no `uploads` in the audit row", async (ctx) => {
  const keysBefore = n(ctx.inst.db, "SELECT COUNT(*) AS n FROM run_keys");
  const body = junit([["N01 n"]]);
  const a = await up(ctx, "?label=Same", body);
  const b = await up(ctx, "?label=Same", body);
  assert.deepEqual([a.status, b.status], [201, 201]);
  assert.notEqual(a.json.id, b.json.id);
  assert.deepEqual(Object.keys(a.json).sort(), ["environment", "failed", "format", "id", "total"]);
  assert.deepEqual([a.json.total, b.json.total, runCount(ctx)], [1, 1, 2]);
  assert.equal(n(ctx.inst.db, "SELECT COUNT(*) AS n FROM run_keys"), keysBefore);
  assert.equal((await getRun(ctx, a.json.id)).uploads, null);
  const audit = q(ctx.inst.db, "SELECT * FROM audit_log WHERE action = 'run.ingest' AND target = ?", a.json.id);
  assert.equal(audit.length, 1);
  assert.deepEqual(JSON.parse(audit[0]!.detail), { projectId: ctx.project, results: 1 });
});

each("AC64: an ingested run from before (no key) is never merged into: an upload with any key is a new run and the old one is untouched", async (ctx) => {
  const old = await up(ctx, "?label=Old", junit([["O01 o"], ["O02 o", true]]));
  const snap = async () => JSON.stringify([await getRun(ctx, old.json.id), stable(await getResults(ctx, old.json.id))]);
  const before = await snap();
  for (const key of [unique("any"), old.json.id, "Old", "CI upload"]) {
    const reply = await up(ctx, `?runKey=${encodeURIComponent(key)}&label=Old`, junit([["O01 o"], ["O02 o", true]]));
    assert.deepEqual([reply.status, reply.json.uploads], [201, 1], key);
    assert.notEqual(reply.json.id, old.json.id);
  }
  assert.equal(await snap(), before);
  assert.equal(runCount(ctx), 5);
});

// ---------- 65: the gate ----------

each("AC65: the gate of a merged run counts the failures of every upload not under quarantine", async (ctx) => {
  const key = unique("gate");
  const first = await up(ctx, `?runKey=${key}`, junit([["G01 g"], ["G02 g"]]));
  const quarantine = await ctx.inst.call("PUT", `/projects/${ctx.project}/quarantine`, { ...admin(ctx), json: { caseKey: "G04", reason: "Known unstable test", owner: "qa", days: 7 } });
  assert.ok([200, 201].includes(quarantine.status), JSON.stringify(quarantine.json));
  const second = await up(ctx, `?runKey=${key}`, junit([["G03 g", true], ["G04 g", true], ["G05 g", false]]));
  assert.deepEqual([second.json.id, second.json.total, second.json.failed], [first.json.id, 5, 2]);
  const gate = await ctx.inst.call("GET", `/runs/${first.json.id}/gate`, admin(ctx));
  assert.equal(gate.status, 200, JSON.stringify(gate.json));
  assert.deepEqual([gate.json.blockingFailures, gate.json.quarantinedFailures], [1, 1]);
});

// ---------- 67: audit ----------

each("AC67: a merge writes run.merge naming the token, the run and this upload's results; the first upload writes run.ingest with uploads 1; no token or key text is in any audit row", async (ctx) => {
  const key = unique("audit-key-secret");
  const first = await up(ctx, `?runKey=${key}`, junit([["U01 u"], ["U02 u"]]));
  const second = await up(ctx, `?runKey=${key}`, junit([["U03 u"], ["U04 u"], ["U05 u"]]));
  const rows = q(ctx.inst.db, "SELECT * FROM audit_log WHERE target = ? ORDER BY id", first.json.id);
  assert.deepEqual(rows.map((r) => r.action), ["run.ingest", "run.merge"]);
  assert.deepEqual(JSON.parse(rows[0]!.detail), { projectId: ctx.project, results: 2, uploads: 1 });
  assert.deepEqual(JSON.parse(rows[1]!.detail), { projectId: ctx.project, results: 3, uploads: 2 });
  for (const r of rows) assert.deepEqual([r.actor_kind, r.actor_id, r.actor_name], ["token", ctx.tokenId, ctx.tokenName]);
  assert.equal(second.json.uploads, 2);
  const all = JSON.stringify(q(ctx.inst.db, "SELECT * FROM audit_log"));
  assert.ok(!all.includes(key), "no key text in the audit log");
  assert.ok(!all.includes(ctx.token), "no token in the audit log");
  assert.ok(!JSON.stringify(q(ctx.inst.db, "SELECT * FROM notifications")).includes(key), "no key text in a notification");
});

// ---------- 72, 73: notifications (local mode) ----------

test("AC72, AC73: a keyed run notifies when its status changes (event key run:<id>:<uploads>); fail, pass, fail is three notices; an unchanged status and a refusal add none; the key is not in the text", async () => {
  const ctx = await newProject(local, "N");
  const env = await envOf(ctx, "Staging");
  const notices = () => q(local.db, "SELECT kind, event_key, text FROM notifications WHERE project_id = ? ORDER BY id", ctx.project) as Array<{ kind: string; event_key: string; text: string }>;
  const seen = () => notices().map((item) => [item.kind, item.event_key]);

  const key = unique("notify-secret-key");
  const first = await up(ctx, `?runKey=${key}&label=Shard`, junit([["N01 n"]]));
  const id = first.json.id as string;
  assert.deepEqual(seen(), [["run.passed", `run:${id}:1`]], "the first upload's notice exists and is keyed by its upload count");
  await up(ctx, `?runKey=${key}`, junit([["N02 n", true]]));
  assert.deepEqual(seen(), [["run.passed", `run:${id}:1`], ["run.failed", `run:${id}:2`]], "passed to failed: one run.failed");
  const afterFailed = notices().length;
  await up(ctx, `?runKey=${key}`, junit([["N03 n"]]));
  await up(ctx, `?runKey=${key}`, junit([["N04 n", true]]));
  assert.equal(notices().length, afterFailed, "a status that stays failed adds nothing");
  // A refusal notifies nothing, though the upload fails.
  const refused = await up(ctx, `?runKey=${key}&environment=${env.name}`, junit([["N05 n", true]]));
  assert.equal(refused.status, 409);
  assert.equal(notices().length, afterFailed);
  // Fixing every failure turns the run passed again: a status change, so a second run.passed (the 5th upload).
  await up(ctx, `?runKey=${key}`, junit([["N02 n"], ["N04 n"]]));
  assert.equal((await getRun(ctx, id)).status, "passed");
  assert.deepEqual(seen(), [["run.passed", `run:${id}:1`], ["run.failed", `run:${id}:2`], ["run.passed", `run:${id}:5`]]);

  // Fail, pass, fail: three notices; a fourth upload that stays failed adds none.
  const second = unique("fixed");
  const two = await up(ctx, `?runKey=${second}&label=Second`, junit([["M01 m", true]]));
  const before = notices().length;
  await up(ctx, `?runKey=${second}`, junit([["M01 m"]]));
  await up(ctx, `?runKey=${second}`, junit([["M02 m", true]]));
  await up(ctx, `?runKey=${second}`, junit([["M02 m", true]]));
  const mine = notices().slice(before - 1).map((item) => [item.kind, item.event_key]);
  assert.deepEqual(mine, [["run.failed", `run:${two.json.id}:1`], ["run.passed", `run:${two.json.id}:2`], ["run.failed", `run:${two.json.id}:3`]], "fail, pass, fail");
  assert.equal(notices().length, before + 2, "failing again adds none");
  assert.ok(!JSON.stringify(notices()).includes("secret-key"), "the key is not in a notice");

  // Without a key the event key is the run's, as before.
  const plain = await up(ctx, "?label=Plain", junit([["P01 p"]]));
  assert.ok(notices().some((item) => item.event_key === `run:${plain.json.id}`), "an unkeyed run keeps run:<id>");
});

test("AC72: hosted instances stay silent: a keyed run that fails writes no notification", async () => {
  const ctx = await newProject(hosted, "N");
  const key = unique("quiet");
  await up(ctx, `?runKey=${key}`, junit([["Q01 q"]]));
  await up(ctx, `?runKey=${key}`, junit([["Q02 q", true]]));
  assert.equal(n(hosted.db, "SELECT COUNT(*) AS n FROM notifications"), 0);
});

// ---------- cost of a merge follows the incoming size ----------

/** A keyed run of `rows` stored results: one core upload, the rest raw INSERTs (fast), counts set to match. */
const bigKeyedRun = (ctx: Ctx, key: string, rows: number) => {
  const db = ctx.inst.db;
  const run = ingestResults(db, ctx.project, { label: "Big", runKey: key, results: [row({ caseId: "PF-0", title: "pf 0" })] });
  const insert = db.prepare("INSERT INTO results (run_id, seq, case_id, title, file, status, duration_ms, retries, flaky) VALUES (?, ?, ?, ?, NULL, 'passed', 1, 0, 0)");
  db.exec("BEGIN");
  for (let i = 1; i < rows; i++) insert.run(run.id, i, "PF-" + i, "pf " + i);
  db.exec("COMMIT");
  db.prepare("UPDATE runs SET total = ?, passed = ? WHERE id = ?").run(rows, rows, run.id);
  return run.id;
};

test("TB-083c: a 1-result merge into a keyed run of 2,000 stored rows replaces that row only and appends the new one (behavioural twin of the PERF test)", async () => {
  const ctx = await newProject(local, "Twin");
  const key = unique("twin");
  const id = bigKeyedRun(ctx, key, 2_000);
  const before = q(ctx.inst.db, "SELECT seq, case_id, title, status, flaky FROM results WHERE run_id = ? ORDER BY seq", id);
  const merged = ingestResults(ctx.inst.db, ctx.project, { label: "Big", runKey: key, results: [row({ caseId: "PF-1500", title: "pf 1500", status: "failed", errorCode: "assertion-failed", message: "x" }), row({ caseId: "PF-NEW", title: "pf new" })] });
  assert.deepEqual([merged.id, merged.total, merged.failed, merged.uploads], [id, 2_001, 1, 2]);
  const after = q(ctx.inst.db, "SELECT seq, case_id, title, status, flaky FROM results WHERE run_id = ? ORDER BY seq", id);
  assert.equal(after.length, 2_001);
  const changed = after.filter((item, i) => JSON.stringify(item) !== JSON.stringify(before[i]));
  assert.deepEqual(changed.map((item) => [item.seq, item.case_id, item.status]), [[1500, "PF-1500", "failed"], [2000, "PF-NEW", "passed"]]);
});

// Alone: the merge itself is about 5 ms of CPU after the 1.5 s seeding; the old full read of the run's rows cost about 480 ms. CPU time of this process.
test("PERF: a 1-result merge into a keyed run of 99,999 stored rows costs far less CPU than reading the whole run (bound 150 ms)", async () => {
  const ctx = await newProject(local, "Perf");
  const key = unique("perf");
  const id = bigKeyedRun(ctx, key, 99_999);
  const start = process.cpuUsage();
  const merged = ingestResults(ctx.inst.db, ctx.project, { label: "Big", runKey: key, results: [row({ caseId: "PF-77777", title: "pf 77777", status: "failed", errorCode: "assertion-failed", message: "x" })] });
  const used = process.cpuUsage(start);
  assert.deepEqual([merged.id, merged.total, merged.failed], [id, 99_999, 1]);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 150, `a 1-result merge into 99,999 rows used ${ms.toFixed(0)} ms of CPU`);
});
