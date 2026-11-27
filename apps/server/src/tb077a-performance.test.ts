// TB-077a (ADR 0061): Lighthouse metrics through the server. RunManager runs a stand-in for @lhci/cli that copies a prepared
// folder into .lighthouseci (manifest and reports in Lighthouse's layout); the rows, the URL redaction with project and
// environment secrets, the runs that must store nothing, and a metrics failure that must not fail the run are read from the
// database. The route is read over HTTP on a local and a hosted server in this process. Criteria numbers are the spec's.
// No sleeps: each wait is on a file or on RunManager.whenIdle.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, openDb as openReader, createEnvironment, createProject, createRepository, createRun, createSuite, type Db, getRun, ingestResults, listResults, openDb, prepareDataDir, saveRunMetrics, setMember } from "@test-bench/core";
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
  vault: Vault;
  runs: RunManager;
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
    dir,
    db,
    vault,
    runs,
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
  base = await realpath(await mkdtemp(join(tmpdir(), "tbq077-srv-")));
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
    { username: "lena", name: "Lena Display", password: PASSWORD },
    { username: "mia", name: "Mia Display", password: PASSWORD },
    { username: "nora", name: "Nora Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  for (const username of ["lena", "mia", "nora", "client"]) cookies[username] = await login(username);
});
after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// ---------------------------------------------------------------- fixtures: a project whose Lighthouse tool is a stand-in

const audit = (id: string, numericValue: unknown) => [id, { id, title: "Title of " + id, numericValue }] as const;
/** A report in Lighthouse's layout. */
const report = (lcp: number, perf = 0.9, extra: Record<string, unknown> = {}) => ({
  lighthouseVersion: "12.0.0",
  finalUrl: "https://marker-final.example.test/",
  audits: Object.fromEntries([audit("largest-contentful-paint", lcp), audit("first-contentful-paint", 900.4), audit("total-blocking-time", 120), audit("speed-index", 2000), audit("cumulative-layout-shift", 0.05)]),
  categories: { performance: { score: perf }, accessibility: { score: 0.8 }, "best-practices": { score: 0.9 }, seo: { score: 1 } },
  ...extra,
});
const SUMMARY = { performance: 0.9, accessibility: 0.8, "best-practices": 0.9, seo: 1 };
/** A manifest entry in the tool's layout; "$CWD" becomes the project folder when the tool copies it. */
const manifestEntry = (url: string, file: string) => ({ url, isRepresentativeRun: true, htmlPath: "$CWD/.lighthouseci/x.html", jsonPath: "$CWD/.lighthouseci/" + file, summary: SUMMARY });

const FAKE_TOOL = `const fs = require("node:fs"), path = require("node:path");
const cwd = process.cwd();
const mode = process.env.FAKE_MODE || "copy";
if (mode !== "none") {
  const dest = path.join(cwd, ".lighthouseci");
  fs.mkdirSync(dest, { recursive: true });
  const from = path.join(cwd, process.env.FAKE_FIXTURE || "fixture");
  for (const name of fs.readdirSync(from)) {
    let data = fs.readFileSync(path.join(from, name));
    if (name === "manifest.json") data = Buffer.from(data.toString().replaceAll("$CWD", JSON.stringify(cwd).slice(1, -1)));
    fs.writeFileSync(path.join(dest, name), data);
  }
}
if (mode === "hang") {
  fs.writeFileSync(path.join(cwd, "written.txt"), "1");
  setInterval(() => {}, 1000);
} else process.exit(Number(process.env.FAKE_EXIT || 0));
`;
// getBuiltinModule: the same text is a CommonJS cli.js and an ES module vitest.mjs.
const FAKE_TEST_TOOL = `const fs = process.getBuiltinModule("node:fs"), path = process.getBuiltinModule("node:path");
fs.mkdirSync(path.join(process.cwd(), ".lighthouseci"), { recursive: true });
for (const name of ["manifest.json", "lhr-1.json"]) fs.copyFileSync(path.join(process.cwd(), "fixture", name), path.join(process.cwd(), ".lighthouseci", name));
`;
const TOOL_PATH = { lighthouse: ["@lhci", "cli", "src", "cli.js"], vitest: ["vitest", "vitest.mjs"], playwright: ["@playwright", "test", "cli.js"] };

const put = async (path: string, content: unknown) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
};

interface Setup {
  projectId: string;
  suiteId: string;
  dir: string;
  environmentId: string;
}
/** A project with a repository folder holding the stand-in tool of `kind`, one suite and one environment. */
async function lhProject(kind: "lighthouse" | "vitest" | "playwright" = "lighthouse", env: Record<string, string> = {}): Promise<Setup> {
  const n = counter++;
  const dir = join(base, "repo" + n);
  await put(join(dir, "node_modules", ...TOOL_PATH[kind]), kind === "lighthouse" ? FAKE_TOOL : FAKE_TEST_TOOL);
  const project = createProject(local.db, { name: "Perf " + n });
  const environment = createEnvironment(local.db, project.id, { name: "Staging " + n, baseUrl: "https://staging.example.test/" });
  const repository = createRepository(local.db, project.id, { name: "repo", location: dir });
  const suite = createSuite(local.db, project.id, { name: "Suite " + n, kind, repositoryId: repository.id, env });
  return { projectId: project.id, suiteId: suite.id, dir, environmentId: environment.id };
}
const fixture = (s: Setup, files: Record<string, unknown>, folder = "fixture") => Promise.all(Object.entries(files).map(([name, content]) => put(join(s.dir, folder, name), content)));
const rowsOf = (runId: string) => local.db.prepare("SELECT seq, url, report_count AS runs, lcp_ms AS lcpMs, performance, truncated FROM run_metrics WHERE run_id = ? ORDER BY seq").all(runId).map((row) => ({ ...row })) as Json[];
async function runIt(s: Setup, environmentId?: string) {
  const run = local.runs.enqueue({ suiteId: s.suiteId, ...(environmentId ? { environmentId } : {}) });
  await local.runs.whenIdle();
  return getRun(local.db, run.id);
}
const resolveRows = (db: Db) => (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'secret.resolve'").get() as { n: number }).n;

// ---------------------------------------------------------------- a run stores its rows

test("AC1, AC13, AC14, AC16: a Lighthouse run through RunManager stores a row per manifest URL; the results and the rows are there when the run reads passed", async () => {
  const s = await lhProject();
  await fixture(s, {
    "manifest.json": [manifestEntry("https://shop.example.test/", "lhr-1.json"), manifestEntry("https://shop.example.test/cart", "lhr-2.json"), manifestEntry("https://shop.example.test/cart", "lhr-3.json")],
    "lhr-1.json": report(2431.6, 0.93),
    "lhr-2.json": report(3000, 0.7),
    "lhr-3.json": report(1000, 0.5),
  });
  const run = await runIt(s);
  assert.deepEqual([run.status, run.errorCode], ["passed", null], JSON.stringify(run));
  assert.deepEqual(listResults(local.db, run.id).items.map((r) => r.caseId).sort(), ["LH-ACCESSIBILITY", "LH-BESTPRACTICES", "LH-PERFORMANCE", "LH-SEO"]);
  assert.deepEqual(rowsOf(run.id), [
    { seq: 0, url: "https://shop.example.test/", runs: 1, lcpMs: 2432, performance: 93, truncated: 0 },
    { seq: 1, url: "https://shop.example.test/cart", runs: 2, lcpMs: 2000, performance: 60, truncated: 0 },
  ]);
  const panel = await local.call("GET", `/runs/${run.id}/performance`);
  assert.equal(panel.status, 200);
  assert.deepEqual([panel.json.applicable, panel.json.truncated, panel.json.urls.map((u: Json) => u.url)], [true, false, ["https://shop.example.test/", "https://shop.example.test/cart"]]);
  assert.equal(panel.json.urls[0].rows[0].runId, run.id);
  assert.equal(panel.json.urls[0].rows[0].values.lcpMs, 2432);
  assert.equal(panel.json.urls[0].rows[0].environmentName, null);
  assert.ok(!JSON.stringify(panel.json).includes("marker-final"), "nothing of the report but the numbers and the URL");
});

test("AC14: a second run stores rows only for the URLs its own manifest lists; the first run's rows stay as they were", async () => {
  const s = await lhProject();
  await fixture(s, { "manifest.json": [manifestEntry("https://shop.example.test/a", "lhr-1.json"), manifestEntry("https://shop.example.test/b", "lhr-2.json")], "lhr-1.json": report(1000), "lhr-2.json": report(2000) });
  const first = await runIt(s, s.environmentId);
  await fixture(s, { "manifest.json": [manifestEntry("https://shop.example.test/b", "lhr-2.json")], "lhr-2.json": report(2500) });
  const second = await runIt(s, s.environmentId);
  assert.deepEqual(rowsOf(first.id).map((r) => r.url), ["https://shop.example.test/a", "https://shop.example.test/b"]);
  assert.deepEqual(rowsOf(second.id).map((r) => [r.url, r.lcpMs]), [["https://shop.example.test/b", 2500]]);
  const panel = (await local.call("GET", `/runs/${second.id}/performance`)).json;
  assert.deepEqual(panel.urls.map((u: Json) => u.url), ["https://shop.example.test/b"]);
  assert.deepEqual(panel.urls[0].rows.map((r: Json) => [r.runId, r.environmentName]), [[second.id, "Staging " + (counter - 1)], [first.id, "Staging " + (counter - 1)]]);
  assert.equal(panel.urls[0].rows[0].previous.lcpMs, 2000);
  // "Rerun failed" is refused for a Lighthouse suite: no run is made.
  assert.throws(() => local.runs.rerunFailed(second.id), (error: unknown) => error instanceof Error && "code" in error && error.code === "rerun-not-supported");
});

test("AC9: a manifest of 51 URLs stores 50 rows and the panel says so", async () => {
  const s = await lhProject();
  const files: Record<string, unknown> = { "manifest.json": Array.from({ length: 51 }, (_, n) => manifestEntry(`https://shop.example.test/p${n}`, `lhr-${n}.json`)) };
  for (let n = 0; n < 51; n++) files[`lhr-${n}.json`] = report(1000 + n);
  await fixture(s, files);
  const run = await runIt(s);
  assert.equal(run.status, "passed");
  assert.equal(rowsOf(run.id).length, 50);
  assert.ok(rowsOf(run.id).every((r) => r.truncated === 1));
  const panel = (await local.call("GET", `/runs/${run.id}/performance`)).json;
  assert.deepEqual([panel.truncated, panel.urls.length], [true, 50]);
});

test("AC11: a failed run (budgets) keeps its rows; a cancelled, an errored and a no-manifest run store none", async () => {
  // failed: the tool exits 1 with its category scores: the status is failed and the rows are kept.
  const failed = await lhProject("lighthouse", { FAKE_EXIT: "1" });
  await fixture(failed, { "manifest.json": [manifestEntry("https://shop.example.test/", "lhr-1.json")], "lhr-1.json": report(1500) });
  const failedRun = await runIt(failed);
  assert.equal(failedRun.status, "failed");
  assert.equal(rowsOf(failedRun.id).length, 1, "a failed run has rows");

  // error: exit 1 and a manifest with no category scores: no case, runner-failed, no rows.
  const errored = await lhProject("lighthouse", { FAKE_EXIT: "1" });
  await fixture(errored, { "manifest.json": [{ url: "https://shop.example.test/", jsonPath: "$CWD/.lighthouseci/lhr-1.json", summary: {} }], "lhr-1.json": report(1500) });
  const erroredRun = await runIt(errored);
  assert.deepEqual([erroredRun.status, erroredRun.errorCode], ["error", "runner-failed"]);
  assert.deepEqual(rowsOf(erroredRun.id), []);

  // no manifest: the tool writes nothing.
  const none = await lhProject("lighthouse", { FAKE_MODE: "none" });
  const noneRun = await runIt(none);
  assert.deepEqual(rowsOf(noneRun.id), []);
  assert.deepEqual((await local.call("GET", `/runs/${noneRun.id}/performance`)).json, { applicable: true, truncated: false, urls: [] }, "AC19: the panel has no value, not zero");

  // cancelled: the tool has written its manifest and report and is still running.
  const hang = await lhProject("lighthouse", { FAKE_MODE: "hang" });
  await fixture(hang, { "manifest.json": [manifestEntry("https://shop.example.test/", "lhr-1.json")], "lhr-1.json": report(1500) });
  const running = local.runs.enqueue({ suiteId: hang.suiteId });
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(hang.dir, "written.txt"))) {
    assert.ok(Date.now() < deadline, "the stand-in tool wrote its files");
    await new Promise((done) => setTimeout(done, 50));
  }
  local.runs.cancel(running.id);
  await local.runs.whenIdle();
  assert.equal(getRun(local.db, running.id).status, "cancelled");
  assert.deepEqual(rowsOf(running.id), []);
});

test("AC10: a project secret an environment overrides, an environment secret, ?token= and userinfo are all hidden in the stored URL", async () => {
  const s = await lhProject();
  const PROJECT_SHARED = "projectvalue-AAA-111";
  const ENV_SHARED = "environmentvalue-BBB-222";
  const ENV_ONLY = "envonlyvalue-CCC-333";
  const PROJECT_ONLY = "projectonlyvalue-DDD-444";
  local.vault.set({ projectId: s.projectId, name: "SHARED", value: PROJECT_SHARED });
  local.vault.set({ projectId: s.projectId, environmentId: s.environmentId, name: "SHARED", value: ENV_SHARED });
  local.vault.set({ projectId: s.projectId, environmentId: s.environmentId, name: "ENV_ONLY", value: ENV_ONLY });
  local.vault.set({ projectId: s.projectId, name: "PROJECT_ONLY", value: PROJECT_ONLY });
  const urls = [
    `https://shop.example.test/a/${PROJECT_SHARED}/x`,
    `https://shop.example.test/b/${ENV_SHARED}/x`,
    `https://shop.example.test/c/${ENV_ONLY}/x`,
    `https://shop.example.test/d/${PROJECT_ONLY}/x`,
    "https://shop.example.test/e?token=abc123",
    "https://user:pw-in-url@shop.example.test/f#frag-part",
    `https://shop.example.test/g?page=${encodeURIComponent(ENV_SHARED + " x")}`,
  ];
  const files: Record<string, unknown> = { "manifest.json": urls.map((url, n) => manifestEntry(url, `lhr-${n}.json`)) };
  urls.forEach((_, n) => (files[`lhr-${n}.json`] = report(1000 + n)));
  await fixture(s, files);
  const before = resolveRows(local.db);
  const run = await runIt(s, s.environmentId);
  assert.equal(run.status, "passed");
  const stored = rowsOf(run.id).map((r) => r.url);
  assert.deepEqual(stored.slice(0, 4), ["a", "b", "c", "d"].map((p) => `https://shop.example.test/${p}/[redacted]/x`), "each secret value, in its scope, is [redacted]");
  assert.equal(stored[4], "https://shop.example.test/e?token=[redacted]");
  assert.equal(stored[5], "https://shop.example.test/f", "no userinfo, no fragment");
  assert.ok(!stored[6]!.includes("environmentvalue") && !stored[6]!.includes(encodeURIComponent(ENV_SHARED)), stored[6]);
  const everything = JSON.stringify([stored, (await local.call("GET", `/runs/${run.id}/performance`)).json, local.db.prepare("SELECT * FROM audit_log").all(), local.db.prepare("SELECT * FROM run_metrics").all()]);
  for (const secret of [PROJECT_SHARED, ENV_SHARED, ENV_ONLY, PROJECT_ONLY, "abc123", "pw-in-url", "frag-part"]) assert.ok(!everything.includes(secret), "stored or audited somewhere: " + secret);
  // One secret read for the run itself and at most two for the URLs (project scope, environment scope).
  const reads = resolveRows(local.db) - before;
  assert.ok(reads >= 1 && reads <= 3, "secret.resolve audit rows added by the run: " + reads);
});

test("AC10: two stored URLs that are equal after hiding keep a row each, told apart by occurrence", async () => {
  const s = await lhProject();
  await fixture(s, { "manifest.json": [manifestEntry("https://shop.example.test/p?keyword=one", "lhr-1.json"), manifestEntry("https://shop.example.test/p?keyword=two", "lhr-2.json")], "lhr-1.json": report(1000), "lhr-2.json": report(3000) });
  const run = await runIt(s);
  assert.deepEqual(rowsOf(run.id).map((r) => [r.url, r.runs, r.lcpMs]), [["https://shop.example.test/p?keyword=[redacted]", 1, 1000], ["https://shop.example.test/p?keyword=[redacted]", 1, 3000]]);
  const panel = (await local.call("GET", `/runs/${run.id}/performance`)).json;
  assert.deepEqual(panel.urls.map((u: Json) => [u.occurrence, u.rows[0].values.lcpMs]), [[1, 1000], [2, 3000]]);
});

test("AC13: RunManager writes the results and the metric rows in one commit: when the rows are written the results are in the open transaction and no other connection sees them yet", async (t) => {
  const s = await lhProject();
  await fixture(s, { "manifest.json": [manifestEntry("https://shop.example.test/", "lhr-1.json")], "lhr-1.json": report(1500) });
  const reader = openReader(local.dir, "bench.db", { readOnly: true });
  const seen: Array<{ inTransaction: boolean; own: number; other: number }> = [];
  const original = local.db.exec.bind(local.db);
  const count = (db: Db, runId: string) => (db.prepare("SELECT COUNT(*) AS n FROM results WHERE run_id = ?").get(runId) as { n: number }).n;
  let runId = "";
  t.mock.method(local.db, "exec", (sql: string) => {
    if (sql === "SAVEPOINT run_metrics") seen.push({ inTransaction: local.db.isTransaction, own: count(local.db, runId), other: count(reader, runId) });
    return original(sql);
  });
  try {
    runId = local.runs.enqueue({ suiteId: s.suiteId }).id;
    await local.runs.whenIdle();
  } finally {
    reader.close();
  }
  assert.deepEqual(seen, [{ inTransaction: true, own: 4, other: 0 }], "the savepoint of the rows is inside the transaction that holds the results");
  assert.equal(count(local.db, runId), 4);
  assert.equal(rowsOf(runId).length, 1);
});

test("AC10: secret values the URL serializer half-encodes (space, @, |) are hidden in a path and in a query: a project secret an environment overrides, and an environment secret", async () => {
  const s = await lhProject();
  const PROJECT_SHARED = "pro@jectXYZ val|ueAAA";
  const ENV_SHARED = "env@ironXYZ val|ueBBB";
  const ENV_ONLY = "env@onlyXYZ val|ueCCC";
  local.vault.set({ projectId: s.projectId, name: "SHARED", value: PROJECT_SHARED });
  local.vault.set({ projectId: s.projectId, environmentId: s.environmentId, name: "SHARED", value: ENV_SHARED });
  local.vault.set({ projectId: s.projectId, environmentId: s.environmentId, name: "ENV_ONLY", value: ENV_ONLY });
  const urls = [
    `https://shop.example.test/a/${PROJECT_SHARED}/x`,
    `https://shop.example.test/b?q=${PROJECT_SHARED}`,
    `https://shop.example.test/c/${ENV_SHARED}/x`,
    `https://shop.example.test/d?q=${ENV_SHARED}&page=2`,
    `https://shop.example.test/e/${ENV_ONLY}/x`,
    `https://shop.example.test/f?q=${ENV_ONLY}`,
    "https://shop.example.test/g's?x=`&token=abc123",
  ];
  const files: Record<string, unknown> = { "manifest.json": urls.map((url, n) => manifestEntry(url, `lhr-${n}.json`)) };
  urls.forEach((_, n) => (files[`lhr-${n}.json`] = report(1000 + n)));
  await fixture(s, files);
  const run = await runIt(s, s.environmentId);
  assert.equal(run.status, "passed");
  const stored = rowsOf(run.id).map((r) => r.url);
  assert.equal(stored.length, urls.length);
  for (const url of stored.slice(0, 6)) assert.ok(url.includes("[redacted]"), url);
  const everything = JSON.stringify([stored, local.db.prepare("SELECT url FROM run_metrics").all()]);
  for (const piece of ["jectXYZ", "ironXYZ", "onlyXYZ", "ueAAA", "ueBBB", "ueCCC", "abc123"]) assert.ok(!everything.includes(piece), "stored: " + piece);
  assert.ok(!stored[6]!.includes("'") && !stored[6]!.includes("`") && stored[6]!.includes("token=[redacted]"), stored[6]);
});

// ---------------------------------------------------------------- 12: metrics never fail a run

test("AC12: a metrics failure leaves the run passed with its results, and is logged by run id only", async (t) => {
  const s = await lhProject();
  await fixture(s, { "manifest.json": [manifestEntry("https://shop.example.test/", "lhr-1.json")], "lhr-1.json": report(1500) });
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => (lines.push(String(chunk)), true));
  local.db.exec("CREATE TRIGGER test_metrics_fail BEFORE INSERT ON run_metrics BEGIN SELECT RAISE(ABORT, 'boom-secret-text'); END");
  try {
    const run = await runIt(s);
    assert.deepEqual([run.status, run.errorCode], ["passed", null]);
    assert.deepEqual(listResults(local.db, run.id).items.map((r) => r.caseId).sort(), ["LH-ACCESSIBILITY", "LH-BESTPRACTICES", "LH-PERFORMANCE", "LH-SEO"]);
    assert.deepEqual([run.total, run.passed], [4, 4], "the summary is saved");
    assert.deepEqual(rowsOf(run.id), []);
    assert.ok(lines.some((line) => line === `runner: metrics-failed ${run.id}\n`), lines.join(""));
    assert.ok(!lines.join("").includes("boom-secret-text"));
    assert.deepEqual((await local.call("GET", `/runs/${run.id}/performance`)).json, { applicable: true, truncated: false, urls: [] });
  } finally {
    local.db.exec("DROP TRIGGER IF EXISTS test_metrics_fail");
  }
});

test("AC12: a failure while the URLs are prepared (a secret that cannot be read) gives a run without metrics, not runner-failed", async (t) => {
  const s = await lhProject();
  await fixture(s, { "manifest.json": [manifestEntry("https://shop.example.test/", "lhr-1.json")], "lhr-1.json": report(1500) });
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => (lines.push(String(chunk)), true));
  // The suite names no secret, so only the URL preparation reads the vault: a failure there is its own.
  const original = local.vault.list.bind(local.vault);
  local.vault.list = () => {
    throw new Error("vault unavailable");
  };
  try {
    const run = await runIt(s);
    assert.deepEqual([run.status, run.errorCode], ["passed", null]);
    assert.equal(run.total, 4);
    assert.deepEqual(rowsOf(run.id), [], "no rows rather than rows with unredacted URLs");
  } finally {
    local.vault.list = original;
  }
});

// ---------------------------------------------------------------- 15: other runners

test("AC15: a Vitest and a Playwright run store no metric row, and their run page has no panel", async () => {
  for (const kind of ["vitest", "playwright"] as const) {
    const s = await lhProject(kind);
    await fixture(s, { "manifest.json": [manifestEntry("https://shop.example.test/", "lhr-1.json")], "lhr-1.json": report(1500) });
    const run = await runIt(s);
    assert.ok(existsSync(join(s.dir, ".lighthouseci", "lhr-1.json")), "the trap is in place: " + kind);
    assert.deepEqual(rowsOf(run.id), [], kind);
    assert.deepEqual((await local.call("GET", `/runs/${run.id}/performance`)).json, { applicable: false, truncated: false, urls: [] }, kind);
  }
});

// ---------------------------------------------------------------- the route

test("local mode: the route has no checks, answers the same shape, and 404 not-found for an unknown run", async () => {
  const unknown = await local.call("GET", "/runs/RUN-20260101T000000Z-ABCDEF12/performance");
  assert.deepEqual([unknown.status, unknown.json], [404, { error: "not-found" }]);
  const s = await lhProject();
  const run = createRun(local.db, { projectId: s.projectId, suiteId: s.suiteId, label: "seeded", status: "passed" });
  assert.equal(saveRunMetrics(local.db, run.id, s.suiteId, { rows: [{ url: "https://shop.example.test/", runs: 2, lcpMs: 2000, fcpMs: 1000, tbtMs: 100, speedIndexMs: 2500, cls: 0.02, performance: 91, accessibility: 80, bestPractices: 90, seo: 100 }], truncated: false }), true);
  const reply = await local.call("GET", `/runs/${run.id}/performance`);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json.urls[0].rows[0].values, { lcpMs: 2000, fcpMs: 1000, tbtMs: 100, speedIndexMs: 2500, cls: 0.02, performance: 91, accessibility: 80, bestPractices: 90, seo: 100 });
  assert.equal(reply.json.urls[0].rows[0].runs, 2);
  assert.equal(reply.json.urls[0].rows[0].previous, null);
  // Other methods are not opened (a write would fall to admin-only and has no handler).
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const refused = await local.call(method, `/runs/${run.id}/performance`, { json: {} });
    assert.ok(refused.status >= 400 && refused.status < 500, method + ": " + refused.status);
  }
  assert.equal(rowsOf(run.id).length, 1, "no method changed the rows");
  assert.equal(getRun(local.db, run.id).id, run.id);
});

const PERSON_FREE = ["applicable", "truncated", "urls", "url", "occurrence", "rows", "runId", "createdAt", "environmentName", "runs", "values", "previous", "drops", "metric", "current", "change", "lcpMs", "fcpMs", "tbtMs", "speedIndexMs", "cls", "performance", "accessibility", "bestPractices", "seo"];
function keysOf(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) keysOf(item, into);
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      into.add(key);
      keysOf(item, into);
    }
  return into;
}

test("AC24, AC24a: hosted: a member, a Lead, the admin and an external account read the same body with no person field; a non-member gets 404 not-found; no session gets 401 login-required", async () => {
  const created = await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: "Hosted perf " + counter++, lead: "admin" } });
  const projectId = created.json.id as string;
  for (const [username, roleId] of [["lena", "lead"], ["mia", "member"], ["client", "viewer"]] as const) setMember(hosted.db, projectId, { username, roleId });
  const suite = createSuite(hosted.db, projectId, { name: "Lighthouse", kind: "lighthouse" });
  const environment = createEnvironment(hosted.db, projectId, { name: "Staging", baseUrl: "https://staging.example.test/" });
  const ids: string[] = [];
  for (const [index, performance] of [90, 70].entries()) {
    const run = createRun(hosted.db, { projectId, suiteId: suite.id, label: "run " + index, status: "passed", environmentId: environment.id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString() });
    saveRunMetrics(hosted.db, run.id, suite.id, { rows: [{ url: "https://shop.example.test/", runs: 1, lcpMs: 2000 + index * 900, fcpMs: 1000, tbtMs: 100, speedIndexMs: 2500, cls: 0.02, performance, accessibility: 80, bestPractices: 90, seo: 100 }], truncated: false });
    ids.push(run.id);
  }
  const path = `/runs/${ids[1]}/performance`;
  const bodies: Json[] = [];
  for (const who of ["admin", "lena", "mia", "client"]) {
    const reply = await hosted.call("GET", path, { cookie: cookies[who] });
    assert.equal(reply.status, 200, who);
    bodies.push(reply.json);
  }
  assert.deepEqual(bodies[1], bodies[0]);
  assert.deepEqual(bodies[2], bodies[0]);
  assert.deepEqual(bodies[3], bodies[0], "the external account gets the same values");
  const body = bodies[3];
  assert.equal(body.applicable, true);
  assert.deepEqual(body.urls[0].rows.map((r: Json) => r.runId), [ids[1], ids[0]]);
  assert.deepEqual(body.urls[0].rows[0].drops.map((d: Json) => d.metric), ["performance", "lcpMs"]);
  assert.deepEqual([...keysOf(body)].filter((key) => !PERSON_FREE.includes(key)), [], "only the contract's fields: no name, id of a person, author");
  const text = JSON.stringify(body);
  for (const person of ["Lena", "Mia", "lena", "mia", "client", "admin"]) assert.ok(!text.includes(person), person);

  const outsider = await hosted.call("GET", path, { cookie: cookies.nora });
  assert.deepEqual([outsider.status, outsider.json], [404, { error: "not-found" }], "a non-member: the project stays hidden");
  const anonymous = await hosted.call("GET", path);
  assert.deepEqual([anonymous.status, anonymous.json], [401, { error: "login-required" }]);
  const unknown = await hosted.call("GET", "/runs/RUN-20260101T000000Z-ABCDEF12/performance", { cookie: cookies.mia });
  assert.equal(unknown.status, 404);
  // A hosted run of another kind: a member gets "not applicable", not an error.
  const playwright = createSuite(hosted.db, projectId, { name: "UI", kind: "playwright" });
  const other = createRun(hosted.db, { projectId, suiteId: playwright.id, label: "ui", status: "passed" });
  assert.deepEqual((await hosted.call("GET", `/runs/${other.id}/performance`, { cookie: cookies.client })).json, { applicable: false, truncated: false, urls: [] });
  // An ingested run: no panel either.
  const ingested = ingestResults(hosted.db, projectId, { label: "Imported", suiteId: suite.id, results: [] });
  assert.equal((await hosted.call("GET", `/runs/${ingested.id}/performance`, { cookie: cookies.mia })).json.applicable, false);
});

test("AC24a: a member of another project cannot read this project's panel (404), and a project's rows are not found through another project's id", async () => {
  const mine = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: "Mine " + counter++, lead: "admin" } })).json.id as string;
  const theirs = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: "Theirs " + counter++, lead: "admin" } })).json.id as string;
  setMember(hosted.db, mine, { username: "mia", roleId: "member" });
  setMember(hosted.db, theirs, { username: "nora", roleId: "member" });
  const suite = createSuite(hosted.db, theirs, { name: "Lighthouse", kind: "lighthouse" });
  const run = createRun(hosted.db, { projectId: theirs, suiteId: suite.id, label: "theirs", status: "passed" });
  saveRunMetrics(hosted.db, run.id, suite.id, { rows: [{ url: "https://theirs.example.test/", runs: 1, lcpMs: 1, fcpMs: 1, tbtMs: 1, speedIndexMs: 1, cls: 0, performance: 1, accessibility: 1, bestPractices: 1, seo: 1 }], truncated: false });
  const reply = await hosted.call("GET", `/runs/${run.id}/performance`, { cookie: cookies.mia });
  assert.deepEqual([reply.status, reply.json], [404, { error: "not-found" }]);
  assert.ok(!JSON.stringify(reply.json).includes("theirs.example"));
  assert.equal((await hosted.call("GET", `/runs/${run.id}/performance`, { cookie: cookies.nora })).status, 200);
});

// ---------------------------------------------------------------- round 2: the run carries its suite's kind

test("AC20: GET /runs/:id carries suiteKind: the suite's kind for a native run, null for an ingested run, a deleted suite or no suite; the run's other fields are as before", async () => {
  for (const instance of [local, hosted]) {
    const cookie = instance === hosted ? cookies.admin : undefined;
    const projectId = instance === hosted ? ((await hosted.call("POST", "/projects", { cookie, json: { name: "Kind " + counter++, lead: "admin" } })).json.id as string) : createProject(local.db, { name: "Kind " + counter++ }).id;
    const kinds = ["lighthouse", "vitest", "playwright"] as const;
    const read = async (id: string) => (await instance.call("GET", `/runs/${id}`, { cookie })).json;
    for (const kind of kinds) {
      const suite = createSuite(instance.db, projectId, { name: kind, kind });
      const run = createRun(instance.db, { projectId, suiteId: suite.id, label: kind, status: "passed" });
      const body = await read(run.id);
      assert.equal(body.suiteKind, kind, kind);
      assert.deepEqual([body.id, body.suiteId, body.source, body.status, body.label], [run.id, suite.id, "native", "passed", kind]);
    }
    const lighthouse = createSuite(instance.db, projectId, { name: "gone", kind: "lighthouse" });
    const ingested = ingestResults(instance.db, projectId, { label: "Imported", suiteId: lighthouse.id, results: [] });
    assert.equal((await read(ingested.id)).suiteKind, null, "an ingested run of a Lighthouse suite");
    const orphan = createRun(instance.db, { projectId, suiteId: null, label: "none", status: "passed" });
    assert.equal((await read(orphan.id)).suiteKind, null);
    const doomed = createRun(instance.db, { projectId, suiteId: lighthouse.id, label: "doomed", status: "passed" });
    assert.equal((await read(doomed.id)).suiteKind, "lighthouse");
    instance.db.prepare("DELETE FROM suites WHERE id = ?").run(lighthouse.id);
    assert.equal((await read(doomed.id)).suiteKind, null, "the suite is gone");
  }
});
