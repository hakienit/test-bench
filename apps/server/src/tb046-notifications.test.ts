// TB-046 (ADR 0023): in-app notifications, the server side. Criteria numbers are the spec's (1-35; hosted 36-43 are deferred).
// One local and one hosted server in this process (as tb074-starter.test.ts), plus a fresh database per test where a count
// must be exact. The hosted gate (nothing is ever written on a hosted instance) is the one test that spawns the real
// `main.ts`, because the gate is the `--public-origin` check in main.ts and nothing in-process reaches it.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bootstrapAdmin,
  connectShareFolder,
  createCase,
  createJob,
  createProject,
  createRepository,
  createRun,
  createSuite,
  type Db,
  getRun,
  deleteProject,
  enableNotifications,
  ingestResults,
  insertRepositoryClone,
  joinShareFolder,
  listCases,
  listNotifications,
  markNotificationRead,
  notificationSettings,
  notifyJob,
  notifyRun,
  openDb,
  prepareDataDir,
  resolveShare,
  saveResults,
  setNotificationSettings,
  setTesterName,
  syncCase,
  syncProject,
  updateCase,
  updateJob,
  updateRepositoryClone,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const OWN_PASSWORD = "the user's own password";
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// A URL, not a path: `--import` reads `D:\...` as a URL scheme on Windows.
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
const KINDS = ["run.passed", "run.failed", "run.error", "repository.cloned", "repository.failed", "ai.review", "ai.failed", "share.conflict", "schedule.missed", "quarantine.expiring"];
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  json: Json;
  cookie: string;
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

/** One HTTP call; `agent: false`, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one. */
function http(port: number, method: string, path: string, options: { cookie?: string; json?: unknown; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  const body = options.json !== undefined ? Buffer.from(JSON.stringify(options.json)) : options.body !== undefined ? Buffer.from(options.body) : undefined;
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" && !options.headers?.Authorization ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
    ...options.headers,
  };
  return new Promise((done, fail) => {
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
}

interface Instance {
  db: Db;
  dataDir: string;
  runs: RunManager;
  call(method: string, path: string, json?: unknown): Promise<Reply>;
  close(): Promise<void>;
}

/** Local: notifications enabled before the managers, as main.ts does. Hosted: never enabled (main.ts enables only without `--public-origin`). */
async function start(name: string, hosted: boolean): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  if (!hosted) enableNotifications(db);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  let cookie = hosted ? "" : "test_bench_session=" + bench.token;
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    cookie = (await http(port, "POST", "/auth/login", { json: { username: "admin", password: PASSWORD } })).cookie;
    assert.match(cookie, /^test_bench_session=.+/);
  }
  const instance: Instance = {
    db,
    dataDir: dir,
    runs,
    call: (method, path, json) => http(port, method, path, { cookie, json }),
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
  ports.set(instance, port);
  return instance;
}

const ports = new WeakMap<Instance, number>();

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const opened: Db[] = [];

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tbq046-"));
  local = await start("local-data", false);
  hosted = await start("hosted-data", true);
});
after(async () => {
  await local.close();
  await hosted.close();
  for (const db of opened) if (db.isOpen) db.close();
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

/** A database of its own with notifications enabled (or not), for counts that must be exact. */
async function fresh(options: { enable?: boolean } = {}): Promise<{ db: Db; dir: string; project: string }> {
  const dir = await prepareDataDir(join(base, "fresh-" + counter++));
  const db = openDb(dir);
  opened.push(db);
  if (options.enable !== false) enableNotifications(db);
  return { db, dir, project: createProject(db, { name: "Shop" }).id };
}

const rows = (db: Db, project: string): Array<{ id: number; kind: string; text: string; object_id: string; read_at: string | null }> =>
  db.prepare("SELECT id, kind, text, object_id, read_at FROM notifications WHERE project_id = ? ORDER BY id").all(project) as never;
const total = (db: Db) => (db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n;
const result = (status: string) => ({ caseId: "X", title: "X " + status, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: status === "failed" ? "assertion-failed" : null, message: null }) as never;

/** A run that ends as `status`; `failed` gives it that many failed results. */
function endRun(db: Db, project: string, label: string, status: "passed" | "failed" | "error" | "cancelled", extra: { failed?: number; code?: string | null } = {}) {
  const run = createRun(db, { projectId: project, suiteId: null, label, status: "running" });
  if (extra.failed) saveResults(db, run.id, Array.from({ length: extra.failed }, () => result("failed")));
  updateRunStatus(db, run.id, status, extra.code ?? null);
  return run;
}

// ---------------------------------------------------------------- runs (1-6)

test("AC1: a run that ends passed gives one run.passed notification with the run label and a link to the run", async () => {
  const { db, project } = await fresh();
  const run = endRun(db, project, "Nightly", "passed");
  assert.deepEqual(rows(db, project).map((row) => [row.kind, row.text, row.object_id]), [["run.passed", "Nightly passed", run.id]]);
  const [item] = listNotifications(db).items;
  assert.deepEqual([item!.kind, item!.projectName, item!.read, item!.link], ["run.passed", "Shop", false, "runs/" + run.id]);
});

test("AC2: a run that ends failed with 3 failed cases gives one run.failed notification whose text contains '3 failed'", async () => {
  const { db, project } = await fresh();
  const run = endRun(db, project, "Smoke", "failed", { failed: 3 });
  assert.deepEqual(rows(db, project).map((row) => [row.kind, row.text]), [["run.failed", "Smoke: 3 failed"]]);
  assert.equal(listNotifications(db).items[0]!.link, "runs/" + run.id);
});

test("AC3: a run that ends error with code secret-missing gives one run.error notification whose text contains the code; a value that is not a code is left out", async () => {
  const { db, project } = await fresh();
  endRun(db, project, "Refused", "error", { code: "secret-missing" });
  endRun(db, project, "Spaced", "error", { code: "has a space" });
  endRun(db, project, "Long", "error", { code: "a".repeat(41) });
  endRun(db, project, "Exact", "error", { code: "a".repeat(40) });
  endRun(db, project, "Bare", "error", { code: null });
  assert.deepEqual(
    rows(db, project).map((row) => [row.kind, row.text]),
    [
      ["run.error", "Refused stopped: secret-missing"],
      ["run.error", "Spaced stopped with an error"],
      ["run.error", "Long stopped with an error"],
      ["run.error", "Exact stopped: " + "a".repeat(40)],
      ["run.error", "Bare stopped with an error"],
    ],
  );
});

test("AC4: cancelling a queued run, the end a cancelled active run writes, and a stop of the server give no notification", async () => {
  const project = createProject(local.db, { name: "Cancel " + counter++ }).id;
  const queued = createRun(local.db, { projectId: project, suiteId: null, label: "Queued" });
  local.runs.cancel(queued.id);
  endRun(local.db, project, "Active cancel", "cancelled", { code: "cancelled" });
  endRun(local.db, project, "Server stop", "cancelled", { code: "server-stopped" });
  assert.deepEqual(rows(local.db, project), []);
  // The queued run really ended cancelled, so the empty list is not an unrelated failure.
  assert.equal((local.db.prepare("SELECT status FROM runs WHERE id = ?").get(queued.id) as { status: string }).status, "cancelled");
});

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");

/** Polls until `check` holds; 60 s, and the message names what was waited for (a wait bound only by the test's timeout hangs for minutes). */
async function until(what: string, check: () => boolean) {
  const end = Date.now() + 60_000;
  while (!check()) {
    if (Date.now() > end) assert.fail("timed out after 60 s waiting for " + what);
    await new Promise((done) => setTimeout(done, 50));
  }
}

test("AC1, AC3, AC4 through the run manager: a finished suite gives one run.passed, a refused start one run.error, and cancelling the active run gives none", async () => {
  const project = createProject(local.db, { name: "Manager " + counter++ }).id;
  const repositoryId = createRepository(local.db, project, { name: "sample", location: SAMPLE }).id;
  const suite = (name: string, extra: Record<string, unknown> = {}) => createSuite(local.db, project, { name, kind: "vitest", repositoryId, ...extra });

  const passed = local.runs.enqueue({ suiteId: suite("Unit").id });
  await local.runs.whenIdle();
  assert.equal(getRun(local.db, passed.id).status, "passed");
  assert.deepEqual(rows(local.db, project).map((row) => [row.kind, row.object_id]), [["run.passed", passed.id]]);

  const refused = local.runs.enqueue({ suiteId: suite("Needs secret", { secretNames: ["MISSING_SECRET"] }).id });
  await local.runs.whenIdle();
  assert.deepEqual(rows(local.db, project).slice(1).map((row) => [row.kind, row.text.endsWith("stopped: secret-missing"), row.object_id]), [["run.error", true, refused.id]]);

  const slow = local.runs.enqueue({ suiteId: suite("Slow", { env: { SAMPLE_SLOW: "1" } }).id });
  await until("the slow run to start", () => getRun(local.db, slow.id).status === "running");
  local.runs.cancel(slow.id);
  await local.runs.whenIdle();
  assert.equal(getRun(local.db, slow.id).status, "cancelled");
  assert.equal(rows(local.db, project).length, 2, "the cancel of the active run adds nothing");
});

test("AC5: a run that was running when the server stopped gives one run.error with server-restarted at the next start; a queued one gives none", async () => {
  const { db, dir, project } = await fresh();
  const running = createRun(db, { projectId: project, suiteId: null, label: "Cut off", status: "running" });
  createRun(db, { projectId: project, suiteId: null, label: "Waiting", status: "queued" });
  assert.deepEqual(rows(db, project), []);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  assert.deepEqual(rows(db, project).map((row) => [row.kind, row.text, row.object_id]), [["run.error", "Cut off stopped: server-restarted", running.id]]);
  await runs.stop();
  // A second start finds nothing left to recover: still one row.
  const again = new RunManager(db, vault, dir);
  assert.equal(rows(db, project).length, 1);
  await again.stop();
});

test("AC6: results uploaded by CI that make a run failed give one run.failed notification, in core and over the HTTP upload", async () => {
  const { db, project } = await fresh();
  ingestResults(db, project, { label: "Pipeline", results: [result("passed"), result("failed")] });
  assert.deepEqual(rows(db, project).map((row) => [row.kind, row.text]), [["run.failed", "Pipeline: 1 failed"]]);

  const pid = createProject(local.db, { name: "Upload " + counter++ }).id;
  const token = ((await local.call("POST", `/projects/${pid}/ingest-tokens`, { name: "CI" })).json as { token: string }).token;
  const upload = await uploadTo(local, token, "Pipeline");
  assert.equal(upload.status, 201);
  assert.deepEqual(rows(local.db, pid).map((row) => [row.kind, row.text, row.object_id]), [["run.failed", "Pipeline: 1 failed", upload.json.id]]);
});

const XML = '<testsuite><testcase name="L01 sign in" time="2"/><testcase name="L02 sign out"><failure message="Timeout 5000ms"/></testcase></testsuite>';
async function uploadTo(instance: Instance, token: string, label: string): Promise<Reply> {
  return http(ports.get(instance)!, "POST", `/ingest?label=${encodeURIComponent(label)}`, { headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: XML });
}

// ---------------------------------------------------------------- clones and updates (7-10)

async function withRepository(name = "web") {
  const made = await fresh();
  const repository = createRepository(made.db, made.project, { name, location: "/data/repos/" + name });
  insertRepositoryClone(made.db, repository.id, { url: "git@example.test:group/secret-" + name + ".git", branch: null });
  return { ...made, repository };
}

test("AC7: a clone that ends cloned gives one repository.cloned notification naming the repository, linked to the Repositories tab", async () => {
  const { db, project, repository } = await withRepository();
  updateRepositoryClone(db, repository.id, { state: "cloned", reason: null });
  assert.deepEqual(rows(db, project).map((row) => [row.kind, row.text]), [["repository.cloned", "web cloned"]]);
  assert.equal(listNotifications(db).items[0]!.link, `projects/${project}?tab=repositories`);
});

test("AC8: a clone that ends failed with network-failed gives one repository.failed notification with the code and neither the address nor any output", async () => {
  const { db, project, repository } = await withRepository();
  updateRepositoryClone(db, repository.id, { state: "failed", reason: "network-failed" });
  const [row] = rows(db, project);
  assert.deepEqual([row!.kind, row!.text], ["repository.failed", "web: clone failed (network-failed)"]);
  for (const forbidden of ["example.test", "git@", "secret-web", "ssh://", "fatal"]) assert.ok(!row!.text.includes(forbidden), forbidden);
});

test("AC8: a reason that is not a code (git output, a path) is left out of the text", async () => {
  const { db, project, repository } = await withRepository();
  updateRepositoryClone(db, repository.id, { state: "failed", reason: "fatal: Could not read from git@example.test:/srv/x.git" });
  assert.deepEqual(rows(db, project).map((row) => row.text), ["web: clone failed"]);
});

test("AC9: an update that ends update-failed gives one repository.failed notification; up-to-date and update-skipped give none", async () => {
  const { db, project, repository } = await withRepository();
  updateRepositoryClone(db, repository.id, { state: "up-to-date", reason: null });
  updateRepositoryClone(db, repository.id, { state: "update-skipped", reason: "has-local-changes" });
  assert.deepEqual(rows(db, project), []);
  updateRepositoryClone(db, repository.id, { state: "update-failed", reason: "network-failed" });
  assert.deepEqual(rows(db, project).map((row) => [row.kind, row.text]), [["repository.failed", "web: update failed (network-failed)"]]);
});

test("AC9: the run manager's update that fails gives one repository.failed notification (stand-in for the git work)", async () => {
  const project = createProject(local.db, { name: "Update " + counter++ }).id;
  const repository = createRepository(local.db, project, { name: "api", location: "/data/repos/api" });
  insertRepositoryClone(local.db, repository.id, { url: "https://example.test/g/api.git", branch: null });
  updateRepositoryClone(local.db, repository.id, { state: "updating" });
  const original = local.runs.localUpdate;
  local.runs.localUpdate = async (id) => void updateRepositoryClone(local.db, id, { state: "update-failed", reason: "network-failed" });
  try {
    await local.runs.updateClone(repository.id);
  } finally {
    local.runs.localUpdate = original;
  }
  assert.deepEqual(rows(local.db, project).map((row) => [row.kind, row.text]), [["repository.failed", "api: update failed (network-failed)"]]);
});

test("AC10: cancelling a clone or an update gives no notification; neither does an end cut off by a restart (reason interrupted)", async () => {
  const { db, project, repository } = await withRepository();
  updateRepositoryClone(db, repository.id, { state: "cancelled", reason: "cancelled" });
  updateRepositoryClone(db, repository.id, { state: "failed", reason: "interrupted" });
  updateRepositoryClone(db, repository.id, { state: "update-failed", reason: "interrupted" });
  updateRepositoryClone(db, repository.id, { state: "cloning" });
  updateRepositoryClone(db, repository.id, { state: "updating" });
  assert.deepEqual(rows(db, project), []);
});

// ---------------------------------------------------------------- AI jobs (11)

const job = (db: Db, project: string, title = "Checkout cases") => createJob(db, { projectId: project, scenario: "cases-from-requirements", title, provider: "claude", agent: "text", input: {} });

test("AC11: a job that reaches review gives one ai.review notification linked to the job; failed gives one ai.failed; cancelled and later steps give none", async () => {
  const { db, project } = await fresh();
  const reviewed = job(db, project);
  updateJob(db, reviewed.id, { status: "review", output: {} });
  const failed = job(db, project, "Broken job");
  updateJob(db, failed.id, { status: "failed", errorCode: "agent-failed" });
  const cancelled = job(db, project, "Stopped job");
  updateJob(db, cancelled.id, { status: "cancelled", errorCode: "cancelled" });
  for (const status of ["accepted", "committed", "pushed"] as const) updateJob(db, reviewed.id, { status });
  assert.deepEqual(rows(db, project).map((row) => [row.kind, row.text, row.object_id]), [
    ["ai.review", "Checkout cases finished", reviewed.id],
    ["ai.failed", "Broken job failed (agent-failed)", failed.id],
  ]);
  assert.deepEqual(listNotifications(db).items.map((item) => item.link).sort(), ["ai/jobs/" + failed.id, "ai/jobs/" + reviewed.id].sort());
});

test("AC11: a rework that is cancelled goes back to review with code cancelled and gives no notification", async () => {
  const { db, project } = await fresh();
  const item = job(db, project);
  updateJob(db, item.id, { status: "review", output: {} });
  assert.equal(rows(db, project).length, 1);
  updateJob(db, item.id, { status: "running", errorCode: null });
  updateJob(db, item.id, { status: "review", errorCode: "cancelled" });
  assert.equal(rows(db, project).length, 1, "only the first review");
});

test("AC11: a job running when the server stopped gives one notification at the next start (failed, or review for a cut-off rework)", async (t) => {
  // The notification key of a review holds the job's updated_at, and the restart sets updated_at to its own clock reading. Before
  // and after a restart a real clock has moved on; a test that runs both inside one millisecond gets the same key, and the second
  // notification is dropped (about 1 run in 7 on a quiet machine). The clock is frozen and moved by hand, so no millisecond is shared.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T09:00:00.000Z") });
  try {
    const { db, dir, project } = await fresh();
    job(db, project, "Lost job");
    const rework = job(db, project, "Rework job");
    updateJob(db, rework.id, { status: "review", output: { summary: "s", files: [] }, worktree: join(dir, "worktrees", "w") });
    updateJob(db, rework.id, { status: "running", errorCode: null });
    const before = rows(db, project).length;
    assert.equal(before, 1, "the first review of the rework job");
    t.mock.timers.tick(60_000);
    const vault = Vault.open(db, new MemoryProvider());
    const runs = new RunManager(db, vault, dir);
    new AgentManager(db, vault, runs, dir);
    const added = rows(db, project).slice(before).map((row) => [row.kind, row.text]);
    assert.deepEqual(added.sort(), [["ai.failed", "Lost job failed (server-restarted)"], ["ai.review", "Rework job finished"]].sort());
    await runs.stop();
  } finally {
    t.mock.timers.reset();
  }
});

// ---------------------------------------------------------------- shared folder (12)

test("AC12: a sync that ends with more conflicts than it began with gives one share.conflict notification with the count; the same count gives none; a resolve gives none", async () => {
  const folder = join(base, "shared-" + counter++);
  await mkdir(folder);
  const dirA = await prepareDataDir(join(base, "share-a-" + counter));
  const dirB = await prepareDataDir(join(base, "share-b-" + counter));
  const a = openDb(dirA);
  const b = openDb(dirB);
  opened.push(a, b);
  enableNotifications(b);
  setTesterName(a, "Alice");
  setTesterName(b, "Bob");
  const pa = createProject(a, { name: "Team" }).id;
  createCase(a, pa, { key: "TC01", title: "Base 1" });
  createCase(a, pa, { key: "TC02", title: "Base 2" });
  await connectShareFolder(a, dirA, pa, folder);
  const pb = (await joinShareFolder(b, dirB, folder)).project.id;
  const byKey = (db: Db, project: string, key: string) => listCases(db, project).find((item) => item.key === key)!;
  const diverge = async (key: string, n: number) => {
    const mine = byKey(a, pa, key);
    updateCase(a, mine.id, { title: `Alice ${key} ${n}` });
    await syncCase(a, mine.id);
    const theirs = byKey(b, pb, key);
    updateCase(b, theirs.id, { title: `Bob ${key} ${n}` });
    await syncCase(b, theirs.id);
  };
  const texts = () => rows(b, pb).filter((row) => row.kind === "share.conflict").map((row) => row.text);
  assert.deepEqual(texts(), [], "joining notifies nothing");

  await diverge("TC01", 1);
  assert.equal((await syncProject(b, pb)).conflicts, 1);
  assert.deepEqual(texts(), ["1 conflict in the shared folder"]);

  await diverge("TC02", 1);
  assert.equal((await syncProject(b, pb)).conflicts, 2);
  assert.deepEqual(texts(), ["1 conflict in the shared folder", "2 conflicts in the shared folder"], "1 -> 2 notifies, text holds 2");
  assert.equal(listNotifications(b).items[0]!.link, `projects/${pb}?tab=share`);

  assert.equal((await syncProject(b, pb)).conflicts, 2);
  assert.equal(texts().length, 2, "2 -> 2 does not notify");

  // Resolve one of the two: the stored last_sync still says 2, the live count is 1, and a resolve never notifies.
  await resolveShare(b, pb, { shareId: byKey(a, pa, "TC01").id, choice: "mine" });
  assert.equal(texts().length, 2, "a resolve notifies nothing");
  await syncProject(a, pa);
  await diverge("TC01", 2);
  assert.equal((await syncProject(b, pb)).conflicts, 2);
  assert.deepEqual(texts().slice(2), ["2 conflicts in the shared folder"], "1 -> 2 after a resolve notifies, whatever the stored result said");
});

// ---------------------------------------------------------------- dedupe, mute (13, 14)

test("AC13: the same end processed twice leaves one notification", async () => {
  const { db, project } = await fresh();
  const run = endRun(db, project, "Twice", "failed", { failed: 1 });
  updateRunStatus(db, run.id, "failed", null);
  updateRunStatus(db, run.id, "failed", null);
  assert.equal(rows(db, project).length, 1);
  // A restart replay of the same end: a new database handle, the run already recorded.
  notifyRun(db, run.id);
  assert.equal(rows(db, project).length, 1);
  const item = job(db, project);
  updateJob(db, item.id, { status: "failed", errorCode: "agent-failed" });
  notifyJob(db, item.id);
  assert.equal(rows(db, project).filter((row) => row.kind === "ai.failed").length, 1);
});

test("AC14: a muted kind stores nothing and no other kind is affected; unmuting brings it back", async () => {
  const { db, project } = await fresh();
  setNotificationSettings(db, { kinds: { "run.failed": false } });
  endRun(db, project, "Muted", "failed", { failed: 2 });
  assert.deepEqual(rows(db, project), []);
  endRun(db, project, "Fine", "passed");
  endRun(db, project, "Broken", "error", { code: "runner-unavailable" });
  assert.deepEqual(rows(db, project).map((row) => row.kind), ["run.passed", "run.error"]);
  setNotificationSettings(db, { kinds: { "run.failed": true } });
  endRun(db, project, "Back", "failed", { failed: 1 });
  assert.equal(rows(db, project).at(-1)!.kind, "run.failed");
});

// ---------------------------------------------------------------- the HTTP list (18, 25-27, 31-33)

test("AC18: asking for what is newer than an id returns only newer ones, oldest first; without it, newest first", async () => {
  const project = createProject(local.db, { name: "After " + counter++ }).id;
  const top = (await local.call("GET", "/notifications")).json.items[0]?.id ?? 0;
  for (const n of [1, 2, 3]) endRun(local.db, project, "Run " + n, "passed");
  const newest = await local.call("GET", "/notifications");
  assert.equal(newest.status, 200);
  const mine = newest.json.items.filter((item: Json) => item.projectId === project);
  assert.deepEqual(mine.map((item: Json) => item.text), ["Run 3 passed", "Run 2 passed", "Run 1 passed"], "newest first");
  assert.ok(mine[0].id > mine[1].id && mine[1].id > mine[2].id);
  const after = await local.call("GET", `/notifications?after=${mine[2].id}`);
  assert.deepEqual(after.json.items.map((item: Json) => item.text), ["Run 2 passed", "Run 3 passed"], "only newer, oldest first");
  assert.equal((await local.call("GET", `/notifications?after=${mine[0].id}`)).json.items.length, 0);
  assert.equal((await local.call("GET", `/notifications?after=${top}`)).json.items.filter((item: Json) => item.projectId === project).length, 3);
  assert.equal(typeof after.json.unread, "number");
});

test("AC18: a bad after is 400 invalid on the field after", async () => {
  for (const after of ["abc", "-1", "1.5", "", "1234567890123456", "1%20or%201"]) {
    const reply = await local.call("GET", "/notifications?after=" + after);
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid", "after"], "after=" + after);
  }
  assert.equal((await local.call("GET", "/notifications?after=123456789012345")).status, 200, "15 digits is allowed");
});

test("AC20: the list holds at most 50, newest first, and the unread count covers all of them", async () => {
  const server = await start("cap-" + counter++, false);
  try {
    const pid = createProject(server.db, { name: "Cap" }).id;
    for (let n = 1; n <= 51; n++) endRun(server.db, pid, "Run " + n, "passed");
    const reply = await server.call("GET", "/notifications");
    assert.equal(reply.json.items.length, 50);
    assert.equal(reply.json.items[0].text, "Run 51 passed");
    assert.equal(reply.json.items[49].text, "Run 2 passed");
    assert.equal(reply.json.unread, 51);
    const older = await server.call("GET", "/notifications?after=0");
    assert.equal(older.json.items.length, 50, "with after, at most 50 as well");
    assert.equal(older.json.items[0].text, "Run 1 passed");
  } finally {
    await server.close();
  }
});

test("AC25: reading marks one notification read and answers the new count; reading again gives the same answer; an unknown id is 404", async () => {
  const project = createProject(local.db, { name: "Read " + counter++ }).id;
  endRun(local.db, project, "One", "passed");
  endRun(local.db, project, "Two", "passed");
  const [two, one] = rows(local.db, project).reverse();
  const before = (await local.call("GET", "/notifications")).json.unread as number;
  const first = await local.call("POST", `/notifications/${one!.id}/read`);
  assert.deepEqual([first.status, first.json], [200, { unread: before - 1 }]);
  const again = await local.call("POST", `/notifications/${one!.id}/read`);
  assert.deepEqual([again.status, again.json], [200, { unread: before - 1 }], "pressing again changes nothing");
  const items = (await local.call("GET", "/notifications")).json.items.filter((item: Json) => item.projectId === project);
  assert.deepEqual(items.map((item: Json) => [item.text, item.read]), [["Two passed", false], ["One passed", true]]);
  const unknown = await local.call("POST", "/notifications/999999999/read");
  assert.deepEqual([unknown.status, unknown.json.error], [404, "not-found"]);
  void two;
});

test("AC26: read-all marks every notification read and answers 0", async () => {
  const project = createProject(local.db, { name: "ReadAll " + counter++ }).id;
  for (let n = 0; n < 5; n++) endRun(local.db, project, "Run " + n, "failed", { failed: 1 });
  assert.ok(((await local.call("GET", "/notifications")).json.unread as number) >= 5);
  const reply = await local.call("POST", "/notifications/read-all");
  assert.deepEqual([reply.status, reply.json], [200, { unread: 0 }]);
  const list = (await local.call("GET", "/notifications")).json;
  assert.equal(list.unread, 0);
  assert.ok(list.items.every((item: Json) => item.read));
});

test("AC27: a notification whose run, repository or job is gone lists with link null; deleting a project removes its notifications", async () => {
  const { db, project, repository } = await withRepository("gone");
  const run = endRun(db, project, "Gone run", "passed");
  const item = job(db, project, "Gone job");
  updateJob(db, item.id, { status: "failed", errorCode: "agent-failed" });
  updateRepositoryClone(db, repository.id, { state: "cloned", reason: null });
  const links = () => Object.fromEntries(listNotifications(db).items.map((entry) => [entry.kind, entry.link]));
  assert.deepEqual(links(), {
    "run.passed": "runs/" + run.id,
    "ai.failed": "ai/jobs/" + item.id,
    "repository.cloned": `projects/${project}?tab=repositories`,
  });
  db.prepare("DELETE FROM runs WHERE id = ?").run(run.id);
  db.prepare("DELETE FROM agent_jobs WHERE id = ?").run(item.id);
  db.prepare("DELETE FROM repository_clones WHERE repository_id = ?").run(repository.id);
  db.prepare("DELETE FROM repositories WHERE id = ?").run(repository.id);
  assert.deepEqual(links(), { "run.passed": null, "ai.failed": null, "repository.cloned": null });
  assert.equal(rows(db, project).length, 3, "the rows stay: the person can still read what happened");
  deleteProject(db, project);
  assert.equal(total(db), 0, "a project takes its notifications");
  assert.deepEqual(listNotifications(db), { items: [], unread: 0 });
});

test("AC31, AC32: the settings list all 10 kinds on; a kind switched off stays off; an unknown kind is 400 unknown-kind and stores nothing", async () => {
  const server = await start("settings-" + counter++, false);
  try {
    const initial = await server.call("GET", "/notifications/settings");
    assert.equal(initial.status, 200);
    assert.deepEqual(Object.keys(initial.json.kinds), KINDS);
    assert.ok(Object.values(initial.json.kinds).every((on) => on === true));

    const off = await server.call("PUT", "/notifications/settings", { kinds: { "run.failed": false } });
    assert.equal(off.status, 200);
    assert.deepEqual(off.json.kinds, { ...initial.json.kinds, "run.failed": false }, "partial: the other kinds keep their value");

    // Every refusal stores nothing, also when one entry of the same body was valid.
    for (const [body, error] of [
      [{ kinds: { "run.nope": false } }, "unknown-kind"],
      [{ kinds: { "run.passed": false, "run.nope": true } }, "unknown-kind"],
      [{ kinds: { "run.passed": "no" } }, "invalid"],
      [{ kinds: { "run.passed": false, "run.error": 1 } }, "invalid"],
      [{ kinds: [] }, "invalid"],
      [{ kinds: null }, "invalid"],
      [{ kinds: "run.passed" }, "invalid"],
      [{}, "invalid"],
    ] as const) {
      const reply = await server.call("PUT", "/notifications/settings", body);
      assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, error, "kinds"], JSON.stringify(body));
    }
    assert.deepEqual((await server.call("GET", "/notifications/settings")).json.kinds, off.json.kinds, "nothing was stored by a refusal");
  } finally {
    await server.close();
  }
});

test("AC31, AC33: after a restart on the same folder the list, every read state and the muted kind are unchanged", async () => {
  const { db, dir, project } = await fresh();
  const first = endRun(db, project, "First", "passed");
  endRun(db, project, "Second", "failed", { failed: 2 });
  const [one] = rows(db, project);
  markNotificationRead(db, one!.id);
  setNotificationSettings(db, { kinds: { "ai.failed": false } });
  const before = { list: listNotifications(db), settings: notificationSettings(db) };
  assert.equal(before.list.unread, 1);
  db.close();

  const reopened = openDb(dir);
  opened.push(reopened);
  enableNotifications(reopened);
  assert.deepEqual(listNotifications(reopened), before.list);
  assert.deepEqual(notificationSettings(reopened), before.settings);
  assert.equal(notificationSettings(reopened).kinds["ai.failed"], false);
  assert.equal(listNotifications(reopened).items.find((item) => item.text === "First passed")!.read, true);
  // The same end after the restart is still one row, and the next id is higher than any before.
  updateRunStatus(reopened, first.id, "passed");
  const top = rows(reopened, project).at(-1)!.id;
  endRun(reopened, project, "Third", "passed");
  assert.equal(rows(reopened, project).length, 3);
  assert.ok(rows(reopened, project).at(-1)!.id > top);
});

// ---------------------------------------------------------------- retention (34), existing data (35)

test("AC34: with 200 notifications a new one deletes the oldest and leaves 200; with 199 nothing goes", async () => {
  const { db, project } = await fresh();
  const insert = db.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at) VALUES ('run.passed', ?, 'run', ?, ?, ?, ?)");
  const now = new Date().toISOString();
  for (let n = 1; n <= 199; n++) insert.run(project, "RUN-" + n, "seed:" + n, "Seed " + n, now);
  endRun(db, project, "The 200th", "passed");
  assert.equal(total(db), 200, "at the limit nothing is deleted");
  assert.equal(rows(db, project)[0]!.text, "Seed 1");
  endRun(db, project, "The 201st", "passed");
  assert.equal(total(db), 200, "never 201");
  const texts = rows(db, project).map((row) => row.text);
  assert.ok(!texts.includes("Seed 1"), "the oldest is gone");
  assert.ok(texts.includes("Seed 2") && texts.includes("The 200th passed") && texts.includes("The 201st passed"));
});

test("AC34: a notification older than 30 days is deleted when any notification is created; one of 29 days stays", async () => {
  const { db, project } = await fresh();
  const insert = db.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at) VALUES ('run.passed', ?, 'run', ?, ?, ?, ?)");
  const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  insert.run(project, "RUN-old", "seed:old", "Thirty-one days", days(31));
  insert.run(project, "RUN-new", "seed:new", "Twenty-nine days", days(29));
  assert.equal(total(db), 2, "nothing is cleaned until a notification is created");
  endRun(db, project, "Today", "passed");
  assert.deepEqual(rows(db, project).map((row) => row.text), ["Twenty-nine days", "Today passed"]);
  // A muted or duplicate end creates nothing, so it cleans nothing either.
  insert.run(project, "RUN-old2", "seed:old2", "Another old one", days(40));
  setNotificationSettings(db, { kinds: { "run.passed": false } });
  endRun(db, project, "Muted today", "passed");
  assert.equal(total(db), 3);
});

test("AC35: runs, clones and jobs that finished before the notifications existed give no notification at start-up, and start-up succeeds", async () => {
  const { db, dir, project } = await fresh({ enable: false });
  endRun(db, project, "Old failed", "failed", { failed: 2 });
  endRun(db, project, "Old error", "error", { code: "secret-missing" });
  const repository = createRepository(db, project, { name: "web", location: "/data/repos/web" });
  insertRepositoryClone(db, repository.id, { url: "https://example.test/g/web.git", branch: null });
  updateRepositoryClone(db, repository.id, { state: "failed", reason: "network-failed" });
  const old = job(db, project);
  updateJob(db, old.id, { status: "review", output: {} });
  const lost = job(db, project, "Old lost");
  updateJob(db, lost.id, { status: "failed", errorCode: "agent-failed" });
  assert.equal(total(db), 0, "nothing is written while notifications are off");
  db.close();

  // The next start: the database opens, notifications are on, the managers sweep their recovery.
  const reopened = openDb(dir);
  opened.push(reopened);
  enableNotifications(reopened);
  const vault = Vault.open(reopened, new MemoryProvider());
  const runs = new RunManager(reopened, vault, dir);
  new AgentManager(reopened, vault, runs, dir);
  assert.equal(total(reopened), 0);
  assert.deepEqual(listNotifications(reopened), { items: [], unread: 0 });
  await runs.stop();
});

test("AC8: no text holds an address, a path, an output line or a stack line, whatever the reason, code or error said", async () => {
  const { db, project, repository } = await withRepository("api");
  const hostile = ["git@example.test:g/x.git", "ssh://example.test/g/x.git", "/srv/repos/x", "C:\\Users\\x", "Error: boom\n    at run (file:///x.js:1:1)", "fatal: unable to access", "../etc/passwd"];
  for (const reason of hostile) {
    updateRepositoryClone(db, repository.id, { state: "failed", reason });
    updateRepositoryClone(db, repository.id, { state: "update-failed", reason });
    endRun(db, project, "Run", "error", { code: reason });
    const item = job(db, project, "Job");
    updateJob(db, item.id, { status: "failed", errorCode: reason });
  }
  const texts = rows(db, project).map((row) => row.text);
  // Runs and jobs end once each; the clone's two ends can share a millisecond and so a key, which is why this is a lower bound.
  assert.ok(texts.length >= hostile.length * 2);
  for (const text of texts)
    for (const forbidden of ["git@", "ssh://", "/", "\\", "\n", "    at ", "fatal", "Error:"]) assert.ok(!text.includes(forbidden), `${JSON.stringify(text)} holds ${JSON.stringify(forbidden)}`);
});

// ---------------------------------------------------------------- hosted: every route is 404 (hosted gate, part one)

test("Hosted: each of the five notification routes answers 404 not-found for a signed-in admin, and a signed-out call is 401 login-required", async () => {
  for (const [method, path, json] of [
    ["GET", "/notifications"],
    ["GET", "/notifications?after=1"],
    ["POST", "/notifications/1/read"],
    ["POST", "/notifications/read-all"],
    ["GET", "/notifications/settings"],
    ["PUT", "/notifications/settings", { kinds: { "run.failed": false } }],
  ] as Array<[string, string, unknown?]>) {
    const reply = await hosted.call(method, path, json);
    assert.deepEqual([reply.status, reply.json?.error], [404, "not-found"], method + " " + path);
  }
  const anonymous = await http(ports.get(hosted)!, "GET", "/notifications");
  assert.deepEqual([anonymous.status, anonymous.json.error], [401, "login-required"]);
  // A failed PUT must not have stored anything either.
  assert.equal((hosted.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'notifications.%'").get() as { n: number }).n, 0);
});

// A notice must never change what it follows: the run and its results are committed as failed, whatever the notice code does.
test("AC6 (status integrity): a CI upload still commits the run and its results as failed when the notice code throws or its table is gone", async () => {
  const server = await start("integrity-" + counter++, false);
  try {
    const project = createProject(server.db, { name: "Integrity" }).id;
    const token = ((await server.call("POST", `/projects/${project}/ingest-tokens`, { name: "CI" })).json as { token: string }).token;
    const runs = () => server.db.prepare("SELECT id, status, total, failed FROM runs WHERE project_id = ? AND source = 'ingest' ORDER BY created_at, rowid").all(project) as Array<{ id: string; status: string; total: number; failed: number }>;

    // A `changed` hook that throws (the server's push to the shell, had it failed).
    enableNotifications(server.db, { changed: () => { throw new Error("hook failed"); } });
    const first = await uploadTo(server, token, "Throwing");
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.deepEqual(runs().map((run) => [run.status, run.total, run.failed]), [["failed", 2, 1]]);
    assert.equal((server.db.prepare("SELECT COUNT(*) AS n FROM results WHERE run_id = ?").get(first.json.id) as { n: number }).n, 2, "the results are stored");

    // The notifications table is gone altogether.
    server.db.exec("DROP TABLE notifications");
    const second = await uploadTo(server, token, "No table");
    assert.equal(second.status, 201, JSON.stringify(second.json));
    assert.deepEqual(runs().map((run) => [run.status, run.total, run.failed]), [["failed", 2, 1], ["failed", 2, 1]]);
    assert.equal((server.db.prepare("SELECT COUNT(*) AS n FROM results WHERE run_id = ?").get(second.json.id) as { n: number }).n, 2);
    assert.equal(runs().length, 2, "no run was lost or turned into error");
  } finally {
    await server.close();
  }
});

test("AC9 (repeats): the same clone or update failure for the same repository twice gives one notification; another reason, or a failure after a success, gives a new one", async () => {
  const { db, project, repository } = await withRepository();
  const texts = () => rows(db, project).map((row) => row.text);
  updateRepositoryClone(db, repository.id, { state: "failed", reason: "network-failed" });
  updateRepositoryClone(db, repository.id, { state: "cloning", reason: null });
  updateRepositoryClone(db, repository.id, { state: "failed", reason: "network-failed" });
  assert.deepEqual(texts(), ["web: clone failed (network-failed)"], "a repeated identical failure is not inserted again");

  updateRepositoryClone(db, repository.id, { state: "cloning", reason: null });
  updateRepositoryClone(db, repository.id, { state: "failed", reason: "timeout" });
  assert.deepEqual(texts(), ["web: clone failed (network-failed)", "web: clone failed (timeout)"], "another reason is a new notification");

  updateRepositoryClone(db, repository.id, { state: "updating", reason: null });
  updateRepositoryClone(db, repository.id, { state: "update-failed", reason: "network-failed" });
  updateRepositoryClone(db, repository.id, { state: "updating", reason: null });
  updateRepositoryClone(db, repository.id, { state: "update-failed", reason: "network-failed" });
  assert.equal(texts().filter((text) => text === "web: update failed (network-failed)").length, 1, "the same holds for an update");

  updateRepositoryClone(db, repository.id, { state: "cloned", reason: null });
  updateRepositoryClone(db, repository.id, { state: "update-failed", reason: "network-failed" });
  assert.equal(texts().filter((text) => text === "web: update failed (network-failed)").length, 2, "after a success the same failure is news again");
  assert.equal(texts().filter((text) => text === "web cloned").length, 1);
});

// ---------------------------------------------------------------- the gate in main.ts, spawned

interface Child {
  child: ChildProcess;
  ready: Promise<Json>;
  exit: Promise<number | null>;
  stderr: () => string;
}

function spawnServer(args: string[]): Child {
  const child = spawn(process.execPath, ["--import", HOOK, MAIN, ...args], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
  const exit = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  const ready = new Promise<Json>((done, fail) => {
    const timer = setTimeout(() => fail(new Error("no ready message in 60 s; stderr: " + stderr)), 60_000);
    child.on("message", (message: Json) => {
      if (message?.type === "ready") (clearTimeout(timer), done(message));
    });
    void exit.then(() => (clearTimeout(timer), fail(new Error("exited before ready; stderr: " + stderr))));
  });
  return { child, ready, exit, stderr: () => stderr };
}

/** The server stops itself on `shutdown` (a hard kill on Windows could leave the database file open and unflushed). */
async function stop(server: Child) {
  server.child.send({ type: "shutdown" });
  const code = await Promise.race([server.exit, new Promise<"timeout">((done) => setTimeout(() => done("timeout"), 30_000).unref())]);
  if (code === "timeout") (server.child.kill("SIGKILL"), assert.fail("the server did not stop in 30 s; stderr: " + server.stderr()));
}

/** Creates a project and an ingest token with `cookie`, uploads one failed result and returns the run the upload made. */
async function failedUpload(port: number, cookie: string): Promise<{ status: number; runId: string }> {
  const project = await http(port, "POST", "/projects", { cookie, json: { name: "Gate " + counter++ } });
  assert.equal(project.status, 201, JSON.stringify(project.json));
  const token = await http(port, "POST", `/projects/${project.json.id}/ingest-tokens`, { cookie, json: { name: "CI" } });
  assert.equal(token.status, 201, JSON.stringify(token.json));
  const upload = await http(port, "POST", "/ingest?label=Pipeline", { headers: { Authorization: "Bearer " + token.json.token, "Content-Type": "application/octet-stream" }, body: XML });
  return { status: upload.status, runId: upload.json?.id };
}

test("Hosted gate: a server started with --public-origin never writes a notification, even for an upload that makes a failed run; without it the same upload gives one", { timeout: 240_000 }, async () => {
  // Local first: the control that shows the setup can make a notification at all.
  const localDir = join(base, "gate-local");
  const localServer = spawnServer(["--port", String(await freePort()), "--data-dir", localDir, "--insecure-memory-key"]);
  const localRuns: Json[] = [];
  try {
    const ready = await localServer.ready;
    const port = Number(new URL(ready.origin).port);
    const upload = await failedUpload(port, "test_bench_session=" + ready.token);
    assert.equal(upload.status, 201, "the local upload is accepted");
    const list = await http(port, "GET", "/notifications", { cookie: "test_bench_session=" + ready.token });
    localRuns.push(list.json);
  } finally {
    await stop(localServer);
  }
  const localDb = openDb(localDir);
  opened.push(localDb);
  assert.equal((localDb.prepare("SELECT status FROM runs WHERE source = 'ingest'").get() as { status: string }).status, "failed");
  assert.equal(total(localDb), 1, "without --public-origin the failed upload gives one row");
  assert.equal(localRuns[0].items[0].kind, "run.failed");
  localDb.close();

  const hostedDir = join(base, "gate-hosted");
  const passwordFile = join(base, "gate-admin-password");
  await writeFile(passwordFile, PASSWORD + "\n");
  const hostedServer = spawnServer([
    "--port", String(await freePort()), "--data-dir", hostedDir, "--insecure-memory-key",
    "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", passwordFile,
  ]);
  try {
    const ready = await hostedServer.ready;
    const port = Number(new URL(ready.origin).port);
    const login = await http(port, "POST", "/auth/login", { json: { username: "admin", password: PASSWORD } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const changed = await http(port, "PUT", "/me/password", { cookie: login.cookie, json: { current: PASSWORD, password: OWN_PASSWORD } });
    assert.equal(changed.status, 204, JSON.stringify(changed.json));
    const session = (await http(port, "POST", "/auth/login", { json: { username: "admin", password: OWN_PASSWORD } })).cookie;
    assert.match(session, /^test_bench_session=.+/);
    const upload = await failedUpload(port, session);
    assert.equal(upload.status, 201, "the hosted upload is accepted");
    const read = await http(port, "GET", "/notifications", { cookie: session });
    assert.deepEqual([read.status, read.json.error], [404, "not-found"], "the route is hidden on hosted");
  } finally {
    await stop(hostedServer);
  }
  const hostedDb = openDb(hostedDir);
  opened.push(hostedDb);
  assert.equal((hostedDb.prepare("SELECT status FROM runs WHERE source = 'ingest'").get() as { status: string }).status, "failed", "the run was really made as failed");
  assert.equal(total(hostedDb), 0, "a hosted instance never writes a notification row");
  hostedDb.close();
});
