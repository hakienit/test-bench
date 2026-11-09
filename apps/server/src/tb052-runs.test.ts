// TB-052 slice a, acceptance tests over HTTP (criteria 1-9, 11, 12-25, 27, 42, 44 and the server half of 26 and 43).
// The unit tests of the code are in run-record.test.ts and packages/core/src/run-record.test.ts; each test here names its
// criterion. Real runs of the Playwright project in web/e2e/fixtures/tb052 (local server) for 1, 2, 12-25, 27; hosted
// accounts, queued runs and seeded rows for the refusals, the audit and the external-account rule on every read path.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bootstrapAdmin,
  createCase,
  createEnvironment,
  createProject,
  createRepository,
  createRun,
  createSuite,
  type Db,
  getRun,
  listAudit,
  listRuns,
  openDb,
  prepareDataDir,
  saveResults,
  setRunRecord,
  updateCase,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { HttpError } from "./http.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "../../web/e2e/fixtures/tb052");
const WEB = resolve(HERE, "../../web");
const CANARY = "canary-52-runs-do-not-leak";
const PASSWORD = "temporary password 1";
// Playwright's own Chromium; a bare CI image has none. The runs that need a browser are skipped there.
const playwright = createRequire(createRequire(join(WEB, "package.json")).resolve("@playwright/test"))("playwright");
const pwBrowser: boolean = await playwright.chromium.launch().then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

/** One HTTP call. `cookie` is the whole Cookie header; `agent: false` as idle keep-alive sockets close after 5 s. */
function send(port: number, method: string, path: string, options: { cookie?: string; json?: unknown } = {}): Promise<Reply> {
  const body = options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const parse = (reply: Reply): Json => JSON.parse(reply.body.toString("utf8"));
const statusAndCode = (reply: Reply) => [reply.status, parse(reply).error];
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();

/** The fixture's files with their bytes: a run must leave the project exactly as it was (criteria 1 and 13). */
async function snapshot(root: string, dir = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name === "node_modules") continue;
    if (entry.isDirectory()) Object.assign(out, await snapshot(root, path));
    else out[path] = (await readFile(join(root, path))).toString("base64");
  }
  return out;
}

let base: string;
let appServer: Server;
let appOrigin: string;
async function setupApp() {
  base = await mkdtemp(join(tmpdir(), "tb-052-runs-"));
  // The tested app: a version endpoint (JSON), a slow one (answers after the 5 s the run waits) and a page.
  appServer = createServer((request, response) => {
    if (request.url === "/version") return response.end(JSON.stringify({ version: "3.1.4", commit: "abc1234" }));
    if (request.url === "/delay") return void setTimeout(() => response.end(JSON.stringify({ version: "too-late" })), 6500).unref();
    response.end("ok");
  });
  await new Promise<void>((done) => appServer.listen(0, "127.0.0.1", done));
  appOrigin = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
}

/** Holds the one launcher slot with a repository job until `release()`, so runs queued meanwhile wait (and can be changed). */
async function holdSlot(runs: RunManager, repositoryId: string) {
  await runs.whenIdle();
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  runs.enqueueRepositoryJob(repositoryId, () => held, () => {});
  return release;
}

// ---------------------------------------------------------------- local server: real runs of the fixture

let dataDir: string;
let db: Db;
let vault: Vault;
let runs: RunManager;
let server: Server;
let port: number;
let token: string;
let projectId: string;
let repositoryId: string;
let suiteId: string;

const local = (method: string, path: string, json?: unknown) => send(port, method, "/api/v1" + path, { cookie: `test_bench_session=${token}`, json });
const results = async (runId: string): Promise<Json[]> => parse(await local("GET", `/runs/${runId}/results?limit=200`)).items;
const byKey = (items: Json[], key: string) => items.find((item) => item.caseId.replace(/-[A-F0-9]{6}$/, "") === key);

async function setupLocal() {
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  projectId = createProject(db, { name: "TB052" }).id;
  vault.set({ projectId, name: "TB052_TOKEN", value: CANARY });
  repositoryId = createRepository(db, projectId, { name: "fixture", location: FIXTURE }).id;
  suiteId = createSuite(db, projectId, {
    name: "TB052",
    kind: "playwright",
    repositoryId,
    secretNames: ["TB052_TOKEN"],
    targets: [
      { id: "steps", label: "Steps", args: ["steps\\.check"] },
      { id: "values", label: "Values", args: ["values\\.check"] },
      { id: "browser", label: "Browser", args: ["browser\\.check"] },
      { id: "projects", label: "Projects", args: ["--config=projects.config.mjs"] },
      { id: "broken", label: "Broken", args: ["--config=broken.config.mjs"] },
    ],
  }).id;
}

/** An environment of the local project by the API; `extra` adds fields (production, versionUrl). */
async function environment(name: string, extra: Record<string, unknown> = {}): Promise<Json> {
  const reply = await local("POST", `/projects/${projectId}/environments`, { name, baseUrl: appOrigin + "/", ...extra });
  assert.equal(reply.status, 201, reply.body.toString());
  return parse(reply);
}
/** Starts a run through the API, waits for the whole queue and returns the stored run. */
async function runAndRead(body: Record<string, unknown>, id = suiteId): Promise<Json> {
  const started = await local("POST", `/suites/${id}/runs`, body);
  assert.equal(started.status, 201, started.body.toString());
  await runs.whenIdle();
  return parse(await local("GET", `/runs/${parse(started).id}`));
}

let snap: Json;
let snapRun: Json;
let snapBefore: Record<string, string>;
const browserOnly = (name: string, check: () => Promise<void>) =>
  test(name, { timeout: 300_000 }, async (t) => {
    if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
    await check();
  });

test("AC1, AC12, AC13: a run on an environment gives the tests its base URL, one project named after it and the evidence values, over a project config that says otherwise; the project is unchanged", { timeout: 240_000 }, async () => {
  createCase(db, projectId, { key: "STP01", title: "Saves the form", steps: [{ action: "Open", expected: "Open" }, { action: "Save", expected: "Saved" }] });
  const reword = createCase(db, projectId, { key: "STP04", title: "Flaky one" });
  updateCase(db, reword.id, { title: "Flaky one, reworded" });
  snap = await environment("snap", { versionUrl: appOrigin + "/version" });
  snapBefore = await snapshot(FIXTURE);
  // The VAL01 test fails unless baseURL = TEST_BENCH_BASE_URL = the environment's URL, its project is named "snap", the
  // project's own global setup ran and trace, screenshot and video read the wrapper's values (the config says "off").
  const run = await runAndRead({ environmentId: snap.id, target: "values" });
  assert.equal(run.status, "passed", JSON.stringify(run));
  const [value] = await results(run.id);
  assert.deepEqual([value.caseId.replace(/-[A-F0-9]{6}$/, ""), value.status], ["VAL01", "passed"]);
  assert.deepEqual(await snapshot(FIXTURE), snapBefore, "the project's files are as they were: nothing written, nothing edited");
});

test("AC12: a project config with projects of its own keeps their names and gives each the environment's base URL", { timeout: 240_000 }, async () => {
  const run = await runAndRead({ environmentId: snap.id, target: "projects" });
  const items = await results(run.id);
  assert.deepEqual([run.status, items.length, items.map((item) => item.status)], ["passed", 2, ["passed", "passed"]], JSON.stringify(run));
});

test("AC25, AC17, AC24, AC27, AC21, AC14: steps in order with the failed step's redacted error; a flaky test; case key and version; no steps for a test without N. steps; the reported version", { timeout: 240_000 }, async () => {
  snapRun = await runAndRead({ environmentId: snap.id, target: "steps", workers: 1, retries: 2 });
  assert.equal(snapRun.status, "failed");
  const items = await results(snapRun.id);
  assert.equal(items.length, 5);
  // AC25: both steps, in order, with number, title, status, duration; the failed one carries its error; step 3 never ran.
  const stp01 = byKey(items, "STP01");
  assert.equal(stp01.status, "failed");
  assert.deepEqual(stp01.steps.map((step: Json) => [step.number, step.title, step.status]), [[1, "Open the page", "passed"], [2, "Save", "failed"]]);
  assert.ok(stp01.steps.every((step: Json) => Number.isInteger(step.durationMs) && step.durationMs >= 0));
  assert.equal(stp01.steps[0].error, undefined, "a passed step has no error");
  assert.match(stp01.steps[1].error, /not saved/);
  assert.ok(stp01.steps[1].error.length <= 2000);
  assert.deepEqual(byKey(items, "STP02").steps.map((step: Json) => [step.number, step.status]), [[1, "passed"], [2, "passed"], [3, "passed"]]);
  // AC27: no N. step: no steps, and the result is what it was.
  const stp03 = byKey(items, "STP03");
  assert.deepEqual([stp03.status, stp03.steps], ["passed", []]);
  // AC17: failed twice, passed on the third attempt.
  const stp04 = byKey(items, "STP04");
  assert.deepEqual([stp04.status, stp04.flaky, stp04.retries], ["passed", true, 2]);
  // AC14 / AC25: the run's secret in a step error is redacted in the stored steps and the message.
  const stp05 = byKey(items, "STP05");
  assert.equal(stp05.steps[0].status, "failed");
  assert.match(stp05.steps[0].error, /sign-in rejected for \[secret\]/);
  assert.ok(!JSON.stringify(items).includes(CANARY), "no secret in any result");
  // AC24: the key of a case and the version current at run start; a key that is no case has version null.
  assert.deepEqual([stp01.caseKey, stp01.caseVersion], ["STP01", 1]);
  assert.deepEqual([stp04.caseKey, stp04.caseVersion], ["STP04", 2], "the case was reworded before the run");
  assert.deepEqual([byKey(items, "STP02").caseKey, byKey(items, "STP02").caseVersion], ["STP02", null]);
  // AC21: the version the app reported, read once from the environment's URL.
  assert.deepEqual(snapRun.record.appVersion, { version: "3.1.4", commit: "abc1234" });
  assert.equal(snapRun.errorCode, "suite-failed");
  // The version line is a run fact, not a progress event.
  const events = parse(await local("GET", `/runs/${snapRun.id}/events`));
  assert.ok(!JSON.stringify(events).includes("app-version"), "no app-version event in the run's events");
  // The case changes after the run: the stored version stays.
  updateCase(db, db.prepare("SELECT id FROM cases WHERE key = 'STP01'").get()!.id as string, { title: "Saves the form, reworded" });
  assert.equal(byKey(await results(snapRun.id), "STP01").caseVersion, 1);
});

test("AC20: the run keeps its environment's name, base URL and production flag when the environment is renamed and then deleted", async () => {
  const before = parse(await local("GET", `/runs/${snapRun.id}`)).record.environment;
  assert.deepEqual(before, { id: snap.id, name: "snap", baseUrl: appOrigin + "/", production: false });
  assert.equal((await local("PATCH", `/environments/${snap.id}`, { name: "snap-renamed", baseUrl: "http://other.example.test/", production: true })).status, 200);
  assert.deepEqual(parse(await local("GET", `/runs/${snapRun.id}`)).record.environment, before, "renamed");
  assert.equal((await local("DELETE", `/environments/${snap.id}`)).status, 204);
  const gone = parse(await local("GET", `/runs/${snapRun.id}`));
  assert.deepEqual(gone.record.environment, before, "deleted");
  assert.ok(gone.record.environment && (await local("GET", `/runs?projectId=${projectId}`)).status === 200);
});

test("AC22, AC21: an environment without a version URL says not-exposed; a version URL that answers too late is unknown and the run still passes", { timeout: 240_000 }, async () => {
  const bare = await environment("bare");
  const none = await runAndRead({ environmentId: bare.id, target: "values" });
  assert.deepEqual([none.status, none.record.appVersion], ["passed", "not-exposed"]);
  const slow = await environment("slow", { versionUrl: appOrigin + "/delay" });
  const late = await runAndRead({ environmentId: slow.id, target: "values" });
  assert.deepEqual([late.status, late.record.appVersion], ["passed", "unknown"], JSON.stringify(late));
});

test("AC14: a project config that cannot be loaded ends error / config-invalid, with no secret anywhere the run reaches", { timeout: 240_000 }, async () => {
  const env = await environment("broken-env", { versionUrl: appOrigin + "/version" });
  const run = await runAndRead({ environmentId: env.id, target: "broken" });
  assert.deepEqual([run.status, run.errorCode], ["error", "config-invalid"], JSON.stringify(run));
  assert.equal(run.record.appVersion, null, "the config did not load: no version was read");
  const seen = [JSON.stringify(run), (await local("GET", `/runs/${run.id}/results`)).body.toString(), (await local("GET", `/runs/${run.id}/events`)).body.toString(), JSON.stringify(listAudit(db, 200))];
  const listed = parse(await local("GET", `/runs/${run.id}/artifacts`));
  for (const item of listed.items ?? []) seen.push((await local("GET", `/artifacts/${item.id}`)).body.toString("utf8"));
  assert.ok(!seen.join("\n").includes(CANARY), "no secret in the run, results, events, audit or log artifacts");
  assert.ok(seen.join("\n").includes("[secret]") || !listed.items?.length, "the logs hold the redacted text");
});

browserOnly("AC18, AC19, AC13: a failed test's trace, screenshot and video are listed with name and size; a test that passed first try leaves none, though the project's own config switched them off", async () => {
  const env = await environment("evidence");
  const run = await runAndRead({ environmentId: env.id, target: "browser" });
  const list = parse(await local("GET", `/runs/${run.id}/artifacts`));
  const of = (prefix: string) => list.items.filter((item: Json) => item.testTitle?.startsWith(prefix) && item.kind !== "error");
  assert.deepEqual(of("BRW01").map((item: Json) => item.kind).sort(), ["screenshot", "trace", "video"]);
  for (const item of of("BRW01")) assert.ok(item.name && item.size > 0, JSON.stringify(item));
  assert.deepEqual(of("BRW02"), [], "nothing for the test that passed");
});

test("AC15, AC16: keys that match a test run and the others are listed as not found; when every key matches nothing the run ends error / no-matching-tests", { timeout: 240_000 }, async () => {
  const env = await environment("subset");
  const some = await runAndRead({ environmentId: env.id, target: "steps", caseIds: ["ZZ99", "STP02"] });
  assert.deepEqual([some.status, some.record.notFound], ["passed", ["ZZ99"]]);
  assert.deepEqual((await results(some.id)).map((item) => item.caseId.replace(/-[A-F0-9]{6}$/, "")), ["STP02"], "only the test with a key ran");
  const none = await runAndRead({ environmentId: env.id, target: "steps", caseIds: ["ZZ99", "ZZ10"] });
  assert.deepEqual([none.status, none.errorCode, none.record.notFound], ["error", "no-matching-tests", ["ZZ10", "ZZ99"]]);
});

test("AC23: a run in a git checkout records the full commit and uncommitted changes; a folder that is no checkout records unknown", { timeout: 240_000 }, async () => {
  const copy = async (name: string) => {
    const root = join(base, name);
    await cp(FIXTURE, root, { recursive: true });
    await symlink(join(WEB, "node_modules"), join(root, "node_modules"), "junction");
    const repository = createRepository(db, projectId, { name, location: root }).id;
    const suite = createSuite(db, projectId, { name, kind: "playwright", repositoryId: repository, targets: [{ id: "values", label: "Values", args: ["values\\.check"] }] }).id;
    return { root, suite };
  };
  const env = await environment("commit-env");
  const plain = await copy("plain-copy");
  const unknown = await runAndRead({ environmentId: env.id }, plain.suite);
  assert.equal(unknown.record.testCommit, "unknown");
  const checkout = await copy("git-copy");
  await writeFile(join(checkout.root, ".gitignore"), "node_modules\n");
  git(checkout.root, "init", "-q");
  git(checkout.root, "add", ".");
  git(checkout.root, "commit", "-q", "-m", "fixture");
  const sha = git(checkout.root, "rev-parse", "HEAD");
  const clean = await runAndRead({ environmentId: env.id }, checkout.suite);
  assert.deepEqual([clean.status, clean.record.testCommit], ["passed", { sha, dirty: false }]);
  await writeFile(join(checkout.root, "specs", "values.check.mjs"), (await readFile(join(checkout.root, "specs", "values.check.mjs"), "utf8")) + "\n// edited\n");
  const dirty = await runAndRead({ environmentId: env.id }, checkout.suite);
  assert.deepEqual(dirty.record.testCommit, { sha, dirty: true });
});

test("AC17: retries 6 answers 400 invalid on retries", async () => {
  const reply = await local("POST", `/suites/${suiteId}/runs`, { retries: 6 });
  assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "retries" }]);
});

test("AC26 (server): the case page's result is the newest finished run's steps for the key, with its run, environment and version", async () => {
  const stp01 = db.prepare("SELECT id FROM cases WHERE key = 'STP01'").get()!.id as string;
  const reply = parse(await local("GET", `/cases/${stp01}/automated`));
  assert.equal(reply.result.runId, snapRun.id);
  assert.deepEqual([reply.result.environment, reply.result.status, reply.result.caseVersion], ["snap", "failed", 1]);
  assert.deepEqual(reply.result.steps.map((step: Json) => [step.number, step.status]), [[1, "passed"], [2, "failed"]]);
  const quiet = createCase(db, projectId, { key: "QUIET01", title: "Never automated" });
  assert.deepEqual(parse(await local("GET", `/cases/${quiet.id}/automated`)), { result: null });
  assert.equal((await local("GET", "/cases/00000000-0000-4000-8000-000000000000/automated")).status, 404);
});

test("AC44: a run and results made before this change read null for the new fields and nothing fails; local mode starts a run with no confirmation", async () => {
  const old = createRun(db, { projectId, suiteId: null, label: "Before TB-052" });
  updateRunStatus(db, old.id, "running");
  saveResults(db, old.id, [{ caseId: "OLD1", title: "OLD1 before", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: "boom" }]);
  updateRunStatus(db, old.id, "failed");
  const run = parse(await local("GET", `/runs/${old.id}`));
  assert.equal(run.record, null);
  assert.deepEqual((await results(old.id))[0], { seq: 0, caseId: "OLD1", title: "OLD1 before", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: "boom", caseKey: null, caseVersion: null, steps: null });
  assert.equal(parse(await local("GET", `/runs?projectId=${projectId}&limit=200`)).items.find((item: Json) => item.id === old.id).record, null);
  assert.equal((await local("GET", "/overview")).status, 200);
});

// ---------------------------------------------------------------- hosted: accounts, queued runs, the audit, the external rule

interface Hosted {
  port: number;
  db: Db;
  runs: RunManager;
  dir: string;
  cookies: Record<string, string>;
  project: string;
  other: string;
  repository: string;
  suite: string;
  close(): Promise<void>;
}
let hosted: Hosted;
const VERSION_CANARY = "v-canary-9.8.7";
const HOST_CANARY = "ext-host-canary.example.test";

async function setupHosted() {
  const dir = await prepareDataDir(join(base, "hosted"));
  const hdb = openDb(dir);
  const hvault = Vault.open(hdb, new MemoryProvider());
  const hruns = new RunManager(hdb, hvault, dir);
  const hport = await freePort();
  const bench = createBenchServer({ db: hdb, vault: hvault, runs: hruns, agent: new AgentManager(hdb, hvault, hruns, dir), dataDir: dir, version: "test", port: hport, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(hport, "127.0.0.1", done));
  bootstrapAdmin(hdb, "admin", PASSWORD);
  hdb.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await send(hport, "POST", "/api/v1/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username);
    return String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  const cookies: Record<string, string> = { admin: await login("admin") };
  const api = (method: string, path: string, json?: unknown) => send(hport, method, path, { cookie: cookies.admin, json });
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lead.one", password: PASSWORD },
    { username: "runner", password: PASSWORD },
    { username: "tester", password: PASSWORD },
    { username: "viewer.u", password: PASSWORD },
    { username: "outsider", password: PASSWORD },
    { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await api("POST", "/api/v1/users", body)).status, 201, body.username);
  hdb.exec("UPDATE users SET must_change_password = 0");
  const runnerRole = parse(await api("POST", "/api/v1/roles", { name: "Runner", permissions: ["runs.start"] })).id;
  const testerRole = parse(await api("POST", "/api/v1/roles", { name: "Tester", permissions: ["manual.execute"] })).id;
  const project = parse(await api("POST", "/api/v1/projects", { name: "Hosted52", lead: "lead.one" })).id as string;
  const other = parse(await api("POST", "/api/v1/projects", { name: "Other52", lead: "outsider" })).id as string;
  const lead = await login("lead.one");
  for (const [username, roleId] of [["runner", runnerRole], ["tester", testerRole], ["viewer.u", "viewer"], ["client.qa", "viewer"]] as const)
    assert.equal((await send(hport, "PUT", `/api/v1/projects/${project}/members`, { cookie: lead, json: { username, roleId } })).status, 200, username);
  for (const username of ["lead.one", "runner", "tester", "viewer.u", "outsider", "client.qa"]) cookies[username] = await login(username);
  await mkdir(join(base, "hosted-repo"));
  const repository = createRepository(hdb, project, { name: "plain", location: join(base, "hosted-repo") }).id;
  const suite = createSuite(hdb, project, { name: "Plain", kind: "vitest", repositoryId: repository }).id;
  hosted = {
    port: hport,
    db: hdb,
    runs: hruns,
    dir,
    cookies,
    project,
    other,
    repository,
    suite,
    close: async () => {
      await new Promise((done) => bench.server.close(done));
      await hruns.stop();
      hdb.close();
    },
  };
}

before(async () => {
  await setupApp();
  await setupLocal();
  await setupHosted();
});
after(async () => {
  await hosted?.close();
  await new Promise((done) => (server ? server.close(done) : done(null)));
  await runs?.stop();
  db?.close();
  appServer.closeAllConnections();
  appServer.close();
  await rm(base, { recursive: true, force: true });
});

const as = (who: string | null, method: string, path: string, json?: unknown) => send(hosted.port, method, "/api/v1" + path, { cookie: who ? hosted.cookies[who] : undefined, json });
const hostedEnv = async (name: string, extra: Record<string, unknown> = {}): Promise<Json> => {
  const reply = await as("lead.one", "POST", `/projects/${hosted.project}/environments`, { name, baseUrl: `https://${name}.example.test`, ...extra });
  assert.equal(reply.status, 201, reply.body.toString());
  return parse(reply);
};
const hostedSuite = (name: string, environmentId: string | null, kind = "vitest") => createSuite(hosted.db, hosted.project, { name, kind, repositoryId: hosted.repository, environmentId }).id;
const rowCount = () => listRuns(hosted.db, { projectId: hosted.project, limit: 500 }).total;

test("AC4, AC21: settings.manage marks an environment production and audits it; a Member gets 403, a non-member 404; a version URL must use an allowed origin", async () => {
  const env = await hostedEnv("dev-flag");
  assert.deepEqual([env.production, env.versionUrl], [false, null], "created unmarked");
  const marked = await as("lead.one", "PATCH", `/environments/${env.id}`, { production: true });
  assert.deepEqual([marked.status, parse(marked).production], [200, true]);
  const entry = listAudit(hosted.db, 20).find((row) => row.action === "environment.update" && row.target === env.id);
  assert.deepEqual(entry?.detail, { projectId: hosted.project, name: "dev-flag", production: true, manualBrowser: false });
  assert.ok((parse(await as("viewer.u", "GET", `/projects/${hosted.project}/environments`)) as Json[]).find((item) => item.id === env.id)?.production === true, "listed");
  for (const who of ["runner", "tester", "viewer.u", "client.qa"]) assert.deepEqual(statusAndCode(await as(who, "PATCH", `/environments/${env.id}`, { production: false })), [403, "forbidden"], who);
  assert.deepEqual(statusAndCode(await as("outsider", "PATCH", `/environments/${env.id}`, { production: false })), [404, "not-found"]);
  assert.equal(parse(await as("lead.one", "GET", `/projects/${hosted.project}/environments`)).find((item: Json) => item.id === env.id).production, true, "nothing changed by the refusals");
  // The create route takes the same fields.
  const created = await as("lead.one", "POST", `/projects/${hosted.project}/environments`, { name: "prod-create", baseUrl: "https://prod-create.example.test", production: true });
  assert.deepEqual([created.status, parse(created).production], [201, true]);
  assert.equal(listAudit(hosted.db, 20).find((row) => row.action === "environment.create" && row.detail.name === "prod-create")?.detail.production, true);
  // Validation, with the exact code and field.
  const bad = (json: unknown) => as("lead.one", "PATCH", `/environments/${env.id}`, json).then((reply) => [reply.status, parse(reply)]);
  assert.deepEqual(await bad({ production: "yes" }), [400, { error: "invalid", field: "production" }]);
  assert.deepEqual(await bad({ versionUrl: "https://elsewhere.example.test/v" }), [400, { error: "origin-not-allowed", field: "versionUrl" }]);
  assert.deepEqual(await bad({ versionUrl: "ftp://dev-flag.example.test/v" }), [400, { error: "invalid", field: "versionUrl" }]);
  assert.deepEqual(await bad({ versionUrl: "https://dev-flag.example.test/" + "a".repeat(2000) }), [400, { error: "invalid", field: "versionUrl" }]);
  const withUrl = await as("lead.one", "PATCH", `/environments/${env.id}`, { versionUrl: "https://dev-flag.example.test/version" });
  assert.equal(parse(withUrl).versionUrl, "https://dev-flag.example.test/version");
  assert.deepEqual(await bad({ baseUrl: "https://moved.example.test", allowedOrigins: [] }), [400, { error: "origin-not-allowed", field: "versionUrl" }], "removing the origin the version URL uses is refused too");
  assert.equal(parse(await as("lead.one", "PATCH", `/environments/${env.id}`, { versionUrl: null })).versionUrl, null, "null clears it");
});

test("AC5: an environment made before this change lists as not production and a run on it needs no confirmation", async () => {
  hosted.db.prepare("INSERT INTO environments (id, project_id, name, base_url, allowed_origins, created_at) VALUES (?, ?, ?, ?, ?, ?)").run("00000000-0000-4000-8000-0000000000e5", hosted.project, "legacy", "https://legacy.example.test/", '["https://legacy.example.test"]', new Date().toISOString());
  const listed = parse(await as("viewer.u", "GET", `/projects/${hosted.project}/environments`)).find((item: Json) => item.name === "legacy");
  assert.deepEqual([listed.production, listed.versionUrl], [false, null]);
  const release = await holdSlot(hosted.runs, hosted.repository);
  try {
    const started = await as("runner", "POST", `/suites/${hostedSuite("On legacy", listed.id)}/runs`, {});
    assert.equal(started.status, 201, started.body.toString());
    await as("runner", "POST", `/runs/${parse(started).id}/cancel`);
  } finally {
    release();
  }
});

test("AC2, AC3: with no environment given a run uses the suite's default; null uses none; an environment of another project answers 400 invalid on environmentId", async () => {
  const dev = await hostedEnv("dev-default");
  const suite = hostedSuite("With default", dev.id);
  const foreign = parse(await as("outsider", "POST", `/projects/${hosted.other}/environments`, { name: "foreign", baseUrl: "https://foreign.example.test" }));
  const release = await holdSlot(hosted.runs, hosted.repository);
  try {
    const used = parse(await as("runner", "POST", `/suites/${suite}/runs`, {}));
    const none = parse(await as("runner", "POST", `/suites/${suite}/runs`, { environmentId: null }));
    assert.deepEqual([used.environmentId, used.record.environment.name], [dev.id, "dev-default"]);
    assert.deepEqual([none.environmentId, none.record.environment], [null, null]);
    const rows = rowCount();
    const reply = await as("runner", "POST", `/suites/${suite}/runs`, { environmentId: foreign.id });
    assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "environmentId" }]);
    assert.equal(rowCount(), rows, "no run row");
    for (const run of [used, none]) await as("runner", "POST", `/runs/${run.id}/cancel`);
  } finally {
    release();
  }
});

test("AC6, AC7, AC8, AC42: on a production environment a run needs confirmProduction naming the environment's id; the answer is 409 and no run row otherwise; a confirmed run audits production true; reruns and run-this-case ask too", { timeout: 60_000 }, async () => {
  const prod = await hostedEnv("prod-runs", { production: true });
  const suite = hostedSuite("On prod", prod.id, "playwright");
  const rows = rowCount();
  const other = await hostedEnv("not-this-one");
  for (const body of [{}, { confirmProduction: false }, { confirmProduction: true }, { confirmProduction: "true" }, { confirmProduction: 1 }, { confirmProduction: "" }, { confirmProduction: other.id }, { confirmProduction: prod.name }, { caseIds: ["K1"] }, { caseIds: ["K1"], confirmProduction: true }])
    assert.deepEqual(statusAndCode(await as("runner", "POST", `/suites/${suite}/runs`, body)), [409, "production-confirmation-required"], JSON.stringify(body));
  // The environment given by id has the same rule as the suite's default.
  const free = hostedSuite("No default", null);
  assert.deepEqual(statusAndCode(await as("runner", "POST", `/suites/${free}/runs`, { environmentId: prod.id })), [409, "production-confirmation-required"]);
  assert.equal(rowCount(), rows, "no run is created by a refusal");
  // A confirmed run is created; its audit entry is written when it starts.
  const started = await as("runner", "POST", `/suites/${suite}/runs`, { confirmProduction: prod.id });
  assert.equal(started.status, 201, started.body.toString());
  await hosted.runs.whenIdle();
  const entry = listAudit(hosted.db, 50).find((row) => row.action === "run.start" && row.target === parse(started).id);
  assert.equal(entry?.detail.production, true);
  assert.equal(parse(await as("runner", "GET", `/runs/${parse(started).id}`)).record.environment.production, true);
  // A run on an environment that is not production keeps the audit shape it had.
  const dev = await hostedEnv("dev-runs");
  const plain = await as("runner", "POST", `/suites/${hostedSuite("On dev", dev.id)}/runs`, {});
  assert.equal(plain.status, 201);
  await hosted.runs.whenIdle();
  const old = listAudit(hosted.db, 50).find((row) => row.action === "run.start" && row.target === parse(plain).id);
  assert.ok(old && !("production" in old.detail), JSON.stringify(old?.detail));

  // AC8: a failed run on production is rerun only with the confirmation; a body-less rerun on dev still works.
  const failed = createRun(hosted.db, { projectId: hosted.project, suiteId: suite, label: "Failed on prod", target: "all", environmentId: prod.id });
  updateRunStatus(hosted.db, failed.id, "running");
  saveResults(hosted.db, failed.id, [{ caseId: "K1", title: "K1 fails", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: "x" }]);
  updateRunStatus(hosted.db, failed.id, "failed");
  const before = rowCount();
  const noBody = await as("runner", "POST", `/runs/${failed.id}/rerun-failed`);
  assert.deepEqual([noBody.status, parse(noBody)], [409, { error: "production-confirmation-required" }], "no body");
  assert.deepEqual(statusAndCode(await as("runner", "POST", `/runs/${failed.id}/rerun-failed`, {})), [409, "production-confirmation-required"], "empty body");
  assert.equal(rowCount(), before);
  const release = await holdSlot(hosted.runs, hosted.repository);
  try {
    const again = await as("runner", "POST", `/runs/${failed.id}/rerun-failed`, { confirmProduction: prod.id });
    assert.equal(again.status, 201, again.body.toString());
    assert.equal(parse(again).rerunOf, failed.id);
    await as("runner", "POST", `/runs/${parse(again).id}/cancel`);
  } finally {
    release();
  }

  // AC42: no runs.start, 403; a non-member, 404; nothing is created.
  const after = rowCount();
  for (const who of ["tester", "viewer.u", "client.qa"]) {
    assert.deepEqual(statusAndCode(await as(who, "POST", `/suites/${suite}/runs`, { confirmProduction: prod.id })), [403, "forbidden"], who);
    assert.deepEqual(statusAndCode(await as(who, "POST", `/suites/${free}/runs`, {})), [403, "forbidden"], who + " on an environment that is not production");
  }
  assert.deepEqual(statusAndCode(await as("outsider", "POST", `/suites/${suite}/runs`, { confirmProduction: prod.id })), [404, "not-found"]);
  assert.deepEqual(statusAndCode(await as(null, "POST", `/suites/${suite}/runs`, {})), [401, "login-required"]);
  assert.equal(rowCount(), after);
});

test("AC9: an AI run (a run with a worktree) on a production environment is refused 409 production-blocked-for-ai, confirmed or not, and no run row is written", async () => {
  const prod = await hostedEnv("prod-ai", { production: true });
  const suite = hostedSuite("AI on prod", prod.id);
  const worktree = join(hosted.dir, "worktrees", "job-52");
  const rows = rowCount();
  for (const confirmProduction of [undefined, prod.id])
    assert.throws(() => hosted.runs.enqueue({ suiteId: suite, worktree, confirmProduction }), (error: unknown) => error instanceof HttpError && error.status === 409 && error.message === "production-blocked-for-ai");
  assert.equal(rowCount(), rows);
  // Marked production after the run was queued: it ends at its turn, before anything runs.
  const dev = await hostedEnv("dev-ai");
  const queued = hostedSuite("AI queued", dev.id);
  const release = await holdSlot(hosted.runs, hosted.repository);
  const run = hosted.runs.enqueue({ suiteId: queued, worktree });
  assert.equal((await as("lead.one", "PATCH", `/environments/${dev.id}`, { production: true })).status, 200);
  release();
  await hosted.runs.whenIdle();
  assert.deepEqual([getRun(hosted.db, run.id).status, getRun(hosted.db, run.id).errorCode], ["error", "production-blocked-for-ai"]);
  assert.ok(!listAudit(hosted.db, 100).some((row) => row.action === "run.start" && row.target === run.id), "it never started");
});

test("AC11: a run queued on an environment that is deleted ends error / environment-missing and keeps the name it was queued with; one queued on an environment marked production meanwhile ends error / production-confirmation-required", async () => {
  const gone = await hostedEnv("to-delete");
  const flipped = await hostedEnv("to-flip");
  const release = await holdSlot(hosted.runs, hosted.repository);
  const deleted = parse(await as("runner", "POST", `/suites/${hostedSuite("Gone", gone.id)}/runs`, {}));
  const person = parse(await as("runner", "POST", `/suites/${hostedSuite("Flipped", flipped.id)}/runs`, {}));
  assert.equal((await as("lead.one", "DELETE", `/environments/${gone.id}`)).status, 204);
  assert.equal((await as("lead.one", "PATCH", `/environments/${flipped.id}`, { production: true })).status, 200);
  release();
  await hosted.runs.whenIdle();
  const ended = async (id: string) => parse(await as("runner", "GET", `/runs/${id}`));
  const first = await ended(deleted.id);
  assert.deepEqual([first.status, first.errorCode, first.record.environment.name], ["error", "environment-missing", "to-delete"]);
  const second = await ended(person.id);
  assert.deepEqual([second.status, second.errorCode], ["error", "production-confirmation-required"]);
});

test("AC20 (server), AC44: a finished run keeps its snapshot when the environment is renamed; a run made before this change reads record null", async () => {
  const env = await hostedEnv("snapshot-me", { production: true });
  const run = createRun(hosted.db, { projectId: hosted.project, suiteId: null, label: "Seeded", environmentId: env.id });
  setRunRecord(hosted.db, run.id, { environment: { id: env.id, name: "snapshot-me", baseUrl: "https://snapshot-me.example.test/", production: true }, appVersion: "not-exposed", testCommit: "unknown", notFound: [] });
  updateRunStatus(hosted.db, run.id, "passed");
  await as("lead.one", "PATCH", `/environments/${env.id}`, { name: "renamed", production: false });
  assert.deepEqual(parse(await as("viewer.u", "GET", `/runs/${run.id}`)).record.environment, { id: env.id, name: "snapshot-me", baseUrl: "https://snapshot-me.example.test/", production: true });
  const old = createRun(hosted.db, { projectId: hosted.project, suiteId: null, label: "Old" });
  updateRunStatus(hosted.db, old.id, "passed");
  for (const who of ["viewer.u", "client.qa"]) assert.equal(parse(await as(who, "GET", `/runs/${old.id}`)).record, null, who);
});

test("AC26 (server), AC43: GET cases/:id/automated needs view: a Viewer and an external account read it, a non-member gets 404, no session 401", async () => {
  const kase = createCase(hosted.db, hosted.project, { key: "AUT01", title: "Automated" });
  const run = createRun(hosted.db, { projectId: hosted.project, suiteId: null, label: "Steps run" });
  updateRunStatus(hosted.db, run.id, "running");
  saveResults(hosted.db, run.id, [{ caseId: "AUT01", title: "AUT01 saves", file: null, status: "failed", durationMs: 5, retries: 0, flaky: false, errorCode: null, message: null, caseKey: "AUT01", caseVersion: 1, steps: [{ number: 1, title: "Open", status: "passed", durationMs: 1 }, { number: 2, title: "Save", status: "failed", durationMs: 2, error: "no" }] }]);
  updateRunStatus(hosted.db, run.id, "failed");
  for (const who of ["viewer.u", "client.qa", "lead.one"]) {
    const reply = await as(who, "GET", `/cases/${kase.id}/automated`);
    assert.equal(reply.status, 200, who);
    assert.deepEqual(parse(reply).result.steps.map((step: Json) => step.number), [1, 2]);
  }
  assert.deepEqual(statusAndCode(await as("outsider", "GET", `/cases/${kase.id}/automated`)), [404, "not-found"]);
  assert.deepEqual(statusAndCode(await as(null, "GET", `/cases/${kase.id}/automated`)), [401, "login-required"]);
});

test("External-account rule: an external account reads the environment's name only on the run list, one run, the overview, live runs and the JSON and CSV exports; a member beyond Viewer reads the whole record", { timeout: 60_000 }, async () => {
  const env = await hostedEnv("staging-ext", { production: true });
  const record = {
    environment: { id: env.id, name: "staging-ext", baseUrl: `https://${HOST_CANARY}/`, production: true },
    appVersion: { version: VERSION_CANARY, commit: "abcdef0" },
    testCommit: { sha: "a".repeat(40), dirty: true },
    notFound: ["K9"],
  };
  const suite = hostedSuite("External rule", env.id);
  const run = createRun(hosted.db, { projectId: hosted.project, suiteId: suite, label: "External rule run", environmentId: env.id });
  setRunRecord(hosted.db, run.id, record);
  updateRunStatus(hosted.db, run.id, "running");
  saveResults(hosted.db, run.id, [{ caseId: "K1", title: "K1 fails", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: "x", caseKey: "K1", caseVersion: 2, steps: [{ number: 1, title: "Open", status: "failed", durationMs: 1, error: "no" }] }]);
  updateRunStatus(hosted.db, run.id, "failed");
  // A queued run with a record for the live view and the queue (the slot is held).
  const release = await holdSlot(hosted.runs, hosted.repository);
  try {
    const queued = parse(await as("runner", "POST", `/suites/${suite}/runs`, { confirmProduction: env.id }));
    const read = async (who: string) => {
      const list = parse(await as(who, "GET", `/runs?projectId=${hosted.project}&limit=200`)).items as Json[];
      const overview = (parse(await as(who, "GET", "/overview")) as Json[]).find((item) => item.project.id === hosted.project);
      const overviewRuns = overview.suites.flatMap((item: Json) => (item.latestRun ? [item.latestRun] : []));
      const live = parse(await as(who, "GET", "/live"));
      return {
        list: list.find((item) => item.id === run.id),
        one: parse(await as(who, "GET", `/runs/${run.id}`)),
        overview: overviewRuns,
        queued: live.queued.find((item: Json) => item.id === queued.id),
        json: (await as(who, "GET", `/runs/${run.id}/report?format=json`)).body.toString("utf8"),
        csv: (await as(who, "GET", `/runs/${run.id}/report?format=csv`)).body.toString("utf8"),
        html: (await as(who, "GET", `/runs/${run.id}/report?format=html&style=formal`)).body.toString("utf8"),
      };
    };
    const outside = await read("client.qa");
    for (const [path, shown] of [["runs", outside.list], ["run", outside.one], ["live", outside.queued]] as const) {
      assert.ok(shown, path + " is readable");
      assert.deepEqual(shown.record.environment, { name: "staging-ext" }, path + ": the name only");
      assert.ok(!("appVersion" in shown.record), path + ": no app version");
    }
    for (const item of outside.overview) if (item.record?.environment) assert.deepEqual(Object.keys(item.record.environment), ["name"], "overview: the name only");
    for (const [path, text] of Object.entries(outside)) {
      const body = JSON.stringify(text);
      for (const secret of [HOST_CANARY, VERSION_CANARY, "abcdef0", "a".repeat(40)]) assert.ok(!body.includes(secret), `${path} leaks ${secret} to an external account`);
    }
    assert.ok(outside.html.includes("staging-ext") && outside.html.includes("Traceability"), "the formal report names the environment");
    // A Viewer sees the record without the commit (as the run code's commit); a member with a role beyond Viewer sees all.
    const viewer = await read("viewer.u");
    assert.ok(!("testCommit" in viewer.one.record), "a Viewer reads no test commit");
    assert.deepEqual(viewer.one.record.appVersion, record.appVersion, "but the app version");
    const inside = await read("runner");
    assert.deepEqual(inside.list.record.environment, record.environment, "runs");
    assert.deepEqual(inside.one.record.appVersion, record.appVersion, "run");
    assert.deepEqual(inside.queued.record.environment.name, "staging-ext", "live");
    // AC28: the JSON export carries the record and, per result, case key, version and steps.
    const exported = JSON.parse(inside.json).runs[0];
    assert.deepEqual([exported.record.environment.baseUrl, exported.record.appVersion.version, exported.record.testCommit.sha], [record.environment.baseUrl, VERSION_CANARY, "a".repeat(40)]);
    assert.deepEqual([exported.results[0].caseKey, exported.results[0].caseVersion, exported.results[0].steps[0].number], ["K1", 2, 1]);
    assert.ok(inside.json.includes(HOST_CANARY), "the JSON export of an internal account carries the record");
    assert.ok(inside.html.includes(VERSION_CANARY) && inside.html.includes(HOST_CANARY), "and so does its formal report");
    await as("runner", "POST", `/runs/${queued.id}/cancel`);
  } finally {
    release();
  }
});
