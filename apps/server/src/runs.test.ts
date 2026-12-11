import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createEnvironment,
  createProject,
  createRepository,
  createRun,
  createSuite,
  deleteRepositoryGit,
  getRepositoryGit,
  getRun,
  gitReady,
  insertRepositoryClone,
  insertRepositoryGit,
  type Db,
  listAudit,
  listEvents,
  listResults,
  openDb,
  prepareDataDir,
  recordFolderOwner,
  runCode,
  updateRepositoryClone,
  updateRepositoryGit,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { type FakeLauncher, full, resultLine, startFakeLauncher } from "../../web/e2e/fake-launcher.ts";
import { abortedBeforeInstall, type Job } from "./repositories.ts";
import { optionArgs, RunManager } from "./runs.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
// Playwright's own Chromium (`playwright install chromium`) and the system libraries it needs; a bare CI image has neither.
const playwright = createRequire(createRequire(join(SAMPLE, "package.json")).resolve("@playwright/test"))("playwright");
const pwBrowser: boolean = await playwright.chromium.launch().then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);
const TOKEN = "canary-runs-77aa-do-not-leak";
let base: string;
let db: Db;
let vault: Vault;
let runs: RunManager;
let projectId: string;
let repositoryId: string;
let environmentId: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-runs-api-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  projectId = createProject(db, { name: "Sample" }).id;
  repositoryId = createRepository(db, projectId, { name: "sample", location: SAMPLE }).id;
  environmentId = createEnvironment(db, projectId, { name: "local", baseUrl: "https://app.example.test" }).id;
});

after(async () => {
  await runs.stop();
  db.close();
  await rm(base, { recursive: true, force: true });
});

test("queued runs execute one after another with results, events and an audit entry", async () => {
  const suite = createSuite(db, projectId, {
    name: "Unit",
    kind: "vitest",
    repositoryId,
    targets: [
      { id: "all", label: "All", args: [] },
      { id: "sum", label: "Sum only", args: ["-t", "SUM"] },
    ],
    env: { SAMPLE_FAIL: "1" },
    secretNames: ["SAMPLE_TOKEN", "SAMPLE_KEY_FILE"],
  });
  vault.set({ projectId, name: "SAMPLE_TOKEN", value: TOKEN });
  vault.set({ projectId, name: "SAMPLE_KEY_FILE", kind: "file", value: '{"ok":true}' });
  const first = runs.enqueue({ suiteId: suite.id });
  const second = runs.enqueue({ suiteId: suite.id, target: "sum" });
  assert.deepEqual(runs.queued(), [second.id]);
  await runs.whenIdle();

  const done = getRun(db, first.id);
  assert.equal(done.status, "failed");
  assert.equal(done.failed, 1);
  assert.equal(getRun(db, second.id).status, "failed");
  assert.equal(getRun(db, second.id).label, "Unit · Sum only");
  assert.ok(listEvents(db, first.id).some((event) => event.code === "test-finished"));
  assert.equal(listResults(db, first.id, { status: "failed" }).items[0]?.caseId, "SUM02");
  const started = listAudit(db, 50).find((entry) => entry.action === "run.start");
  assert.equal(started?.detail.secrets, "SAMPLE_KEY_FILE,SAMPLE_TOKEN");
  assert.ok(!JSON.stringify(listAudit(db, 500)).includes(TOKEN));
});

test("refuses to start without its secrets, outside allowed origins or after the script changed", async () => {
  const refuse = async (input: Record<string, unknown>, code: string, environment: string | null = null) => {
    const suite = createSuite(db, projectId, { kind: "vitest", repositoryId, ...input });
    const run = runs.enqueue({ suiteId: suite.id, environmentId: environment });
    await runs.whenIdle();
    const after = getRun(db, run.id);
    assert.equal(after.status, "error");
    assert.equal(after.errorCode, code);
  };
  await refuse({ name: "Needs secret", secretNames: ["MISSING_SECRET"] }, "secret-missing");
  vault.set({ projectId, name: "TARGET_URL", value: "https://elsewhere.example.test/login" });
  await refuse({ name: "Wrong origin", secretNames: ["TARGET_URL"], originKeys: ["TARGET_URL"] }, "origin-not-allowed", environmentId);
  await refuse({ name: "No env", secretNames: ["TARGET_URL"], originKeys: ["TARGET_URL"] }, "environment-required");
  await refuse({ name: "Pinned", scriptPin: { script: "test", expected: "vitest run --changed" } }, "project-script-changed");
  await refuse({ name: "No repo", repositoryId: null }, "repository-required");
});

test("playwright: rerun only the failed cases and list screenshots by index", async (t) => {
  if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
  const suite = createSuite(db, projectId, { name: "UI", kind: "playwright", repositoryId, env: { SAMPLE_FAIL: "1" } });
  const run = runs.enqueue({ suiteId: suite.id });
  await runs.whenIdle();
  assert.equal(getRun(db, run.id).status, "failed");
  const images = await runs.images(run.id);
  assert.ok(images.some((image) => image.name.endsWith("page.png")));
  // A symlinked .png must not expose the file it points to (Windows may refuse symlinks without privileges: skip then).
  const linked = await symlink(join(base, "data", "bench.db"), join(runs.artifactsDir(run.id), "leak.png")).then(() => true, () => false);
  if (linked) assert.ok(!(await runs.images(run.id)).some((image) => image.name === "leak.png"));

  const rerun = runs.rerunFailed(run.id);
  assert.deepEqual(rerun.caseFilter, ["UI02"]);
  await runs.whenIdle();
  assert.deepEqual(listResults(db, rerun.id).items.map((item) => item.caseId), ["UI02"]);

  // Run this case: plain title IDs only, because they become a regular expression.
  for (const caseIds of [[], ["UI01|.*"], ["ui01"], ["UI01ab"], "UI01", Array(201).fill("UI01")])
    assert.throws(() => runs.runCases({ suiteId: suite.id, caseIds }), (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid");
  assert.deepEqual(runs.runCases({ suiteId: suite.id, caseIds: ["UI01a"] }).caseFilter, ["UI01a"]);
  await runs.whenIdle();
  const one = runs.runCases({ suiteId: suite.id, caseIds: ["UI01", "UI01"] });
  assert.deepEqual(one.caseFilter, ["UI01"]);
  assert.equal(one.label, "UI · UI01");
  await runs.whenIdle();
  assert.deepEqual(listResults(db, one.id).items.map((item) => item.caseId), ["UI01"]);
  const unit = createSuite(db, projectId, { name: "Unit only", kind: "vitest", repositoryId });
  // Run plan options: validated, stored with the run and turned into each tool's flags.
  assert.throws(() => runs.enqueue({ suiteId: unit.id, options: { workers: 0 } }), (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid");
  assert.throws(() => runs.enqueue({ suiteId: unit.id, options: { retries: 9 } }), (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid");
  assert.deepEqual(optionArgs("playwright", { workers: 2, retries: 0 }), ["--workers=2", "--retries=0"]);
  assert.deepEqual(optionArgs("vitest", { workers: 4, retries: 1 }), ["--maxWorkers=4", "--retry=1"]);
  assert.deepEqual(optionArgs("lighthouse", { workers: 4 }), []);
  const planned = runs.enqueue({ suiteId: unit.id, options: { workers: 1, retries: 1 } });
  assert.deepEqual(planned.options, { workers: 1, retries: 1 });
  await runs.whenIdle();
  assert.equal(getRun(db, planned.id).status, "passed");
  assert.throws(() => runs.runCases({ suiteId: unit.id, caseIds: ["SUM01"] }), (error: unknown) => error instanceof Error && "code" in error && error.code === "rerun-not-supported");
});

test("cancel a queued run and the active run", async () => {
  const suite = createSuite(db, projectId, { name: "Slow", kind: "vitest", repositoryId, env: { SAMPLE_SLOW: "1" } });
  const active = runs.enqueue({ suiteId: suite.id });
  const waiting = runs.enqueue({ suiteId: suite.id });
  runs.cancel(waiting.id);
  assert.equal(getRun(db, waiting.id).status, "cancelled");
  await new Promise((done) => setTimeout(done, 2500));
  runs.cancel(active.id);
  await runs.whenIdle();
  assert.equal(getRun(db, active.id).status, "cancelled");
});

// TB-008 (ADR 0005): hosted runs go to the launcher or nowhere. A stand-in test tool writes marker.txt when it is spawned here.
async function stubRepository(name: string) {
  const dir = join(base, name);
  await mkdir(join(dir, "node_modules", "vitest"), { recursive: true });
  await writeFile(
    join(dir, "node_modules", "vitest", "vitest.mjs"),
    'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("../../marker.txt", import.meta.url), "ran");\n',
  );
  const repository = createRepository(db, projectId, { name, location: dir });
  return { dir, marker: join(dir, "marker.txt"), repositoryId: repository.id };
}

const pipe = (name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\tb-${name}-${randomUUID()}` : join(base, name + ".sock"));

/** Counts how often the vault decrypts secrets while `work` runs. */
async function countResolves(work: () => Promise<void>): Promise<number> {
  const original = vault.resolve.bind(vault);
  let calls = 0;
  vault.resolve = (...args) => (calls++, original(...args));
  try {
    await work();
  } finally {
    vault.resolve = original;
  }
  return calls;
}

test("TB-008 C18: hosted without a launcher ends runner-unavailable: nothing spawned, no secret decrypted", async () => {
  const stub = await stubRepository("hosted-no-socket");
  vault.set({ projectId, name: "HOSTED_SECRET", value: TOKEN });
  const suite = createSuite(db, projectId, { name: "Hosted", kind: "vitest", repositoryId: stub.repositoryId, secretNames: ["HOSTED_SECRET"] });

  // The same suite on a local manager spawns the tool and decrypts the secret, so the checks below can fail.
  let local = "";
  const localResolves = await countResolves(async () => {
    local = runs.enqueue({ suiteId: suite.id }).id;
    await runs.whenIdle();
  });
  assert.equal(getRun(db, local).status, "passed");
  assert.equal(localResolves, 1);
  assert.ok(existsSync(stub.marker), "control: the local run spawned the tool");
  await rm(stub.marker);

  const hosted = new RunManager(db, vault, join(base, "data"), { required: true });
  let run = "";
  const resolves = await countResolves(async () => {
    run = hosted.enqueue({ suiteId: suite.id }).id;
    await hosted.whenIdle();
  });
  assert.equal(getRun(db, run).status, "error");
  assert.equal(getRun(db, run).errorCode, "runner-unavailable");
  assert.equal(resolves, 0, "no secret was decrypted");
  assert.ok(!existsSync(stub.marker), "nothing was spawned in this process");
  assert.ok(!listAudit(db, 500).some((entry) => entry.action === "run.start" && entry.target === run), "the run never started");
  assert.deepEqual(listEvents(db, run), []);
});

test("TB-008 C18: an unreachable launcher ends runner-unavailable before the vault decrypts anything", async () => {
  const stub = await stubRepository("hosted-dead-socket");
  vault.set({ projectId, name: "DEAD_SECRET", value: TOKEN });
  const suite = createSuite(db, projectId, { name: "Dead", kind: "vitest", repositoryId: stub.repositoryId, secretNames: ["DEAD_SECRET"] });
  const hosted = new RunManager(db, vault, join(base, "data"), { socket: pipe("nobody"), required: true });
  let run = "";
  const resolves = await countResolves(async () => {
    run = hosted.enqueue({ suiteId: suite.id }).id;
    await hosted.whenIdle();
  });
  assert.equal(getRun(db, run).status, "error");
  assert.equal(getRun(db, run).errorCode, "runner-unavailable");
  assert.equal(resolves, 0, "runnerReady is checked before vault.resolve");
  assert.ok(!existsSync(stub.marker), "the command did not start unconfined");
});

test("TB-008 C3/C4: with a launcher the run is posted to it, never spawned here, and secrets only travel in run.env", async () => {
  const stub = await stubRepository("hosted-launcher");
  vault.set({ projectId, name: "LAUNCH_SECRET", value: TOKEN });
  const suite = createSuite(db, projectId, {
    name: "Launched",
    kind: "vitest",
    repositoryId: stub.repositoryId,
    secretNames: ["LAUNCH_SECRET"],
    env: { SUITE_VAR: "suite-value-1" },
  });
  const socket = pipe("launcher");
  const seen: { body: string; env: string }[] = [];
  const launcher = createServer((request, response) => {
    if (request.url === "/healthz") return void response.writeHead(200).end("ok");
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      const { runId } = JSON.parse(body);
      seen.push({ body, env: await readFile(join(base, "data", "tmp", runId, "run.env"), "utf8") });
      response.writeHead(200, { "Content-Type": "application/x-ndjson" }).end('{"s":"stdout","d":"hello\\n"}\n{"exit":0}\n');
    });
  });
  await new Promise<void>((done) => launcher.listen(socket, done));
  try {
    const hosted = new RunManager(db, vault, join(base, "data"), { socket, required: true });
    const run = hosted.enqueue({ suiteId: suite.id });
    await hosted.whenIdle();
    assert.equal(getRun(db, run.id).status, "passed");
    assert.ok(!existsSync(stub.marker), "the tool was not spawned in this process");
    assert.equal(seen.length, 1);
    const request = JSON.parse(seen[0]!.body);
    assert.deepEqual(Object.keys(request).sort(), ["argv", "cwd", "repository", "runId"]);
    assert.equal(request.repository, stub.dir);
    assert.ok(!seen[0]!.body.includes(TOKEN) && !seen[0]!.body.includes("suite-value-1"), "no variable or secret in the request");
    assert.ok(seen[0]!.env.includes("LAUNCH_SECRET=" + TOKEN + "\0") && seen[0]!.env.includes("SUITE_VAR=suite-value-1\0"));
    assert.ok(!existsSync(join(base, "data", "tmp", run.id)), "the scratch folder with run.env is removed after the run");
  } finally {
    await new Promise((done) => launcher.close(done));
  }
});

test("TB-008 C3: a confined run of a repository another project also points at is refused before any secret or launcher call", async () => {
  const stub = await stubRepository("hosted-shared");
  const other = createProject(db, { name: "Shares the folder" }).id;
  vault.set({ projectId, name: "SHARED_SECRET", value: TOKEN });
  const suite = createSuite(db, projectId, { name: "Shared", kind: "vitest", repositoryId: stub.repositoryId, secretNames: ["SHARED_SECRET"] });
  const socket = pipe("shared");
  let posted = 0;
  const launcher = createServer((request, response) => {
    if (request.url === "/healthz") return void response.writeHead(200).end("ok");
    posted++;
    request.resume();
    request.on("end", () => response.writeHead(200, { "Content-Type": "application/x-ndjson" }).end('{"exit":0}\n'));
  });
  await new Promise<void>((done) => launcher.listen(socket, done));
  try {
    const hosted = new RunManager(db, vault, join(base, "data"), { socket, required: true });
    const attempt = async () => {
      let run = "";
      const resolves = await countResolves(async () => {
        run = hosted.enqueue({ suiteId: suite.id }).id;
        await hosted.whenIdle();
      });
      return { run: getRun(db, run), resolves };
    };
    // The same folder written three ways: identical, with a trailing slash, through a `..` step.
    for (const location of [stub.dir, stub.dir + "/", join(stub.dir, "node_modules", "..")]) {
      const shared = createRepository(db, other, { name: "same-" + posted + "-" + location.length, location });
      const refused = await attempt();
      assert.equal(refused.run.status, "error", location);
      assert.equal(refused.run.errorCode, "repository-not-allowed", location);
      assert.equal(refused.resolves, 0, "no secret was decrypted for " + location);
      assert.equal(posted, 0, "the launcher was never asked to run it");
      db.prepare("DELETE FROM repositories WHERE id = ?").run(shared.id);
    }
    // Control: once no other project points at the folder, the same suite goes to the launcher.
    const allowed = await attempt();
    assert.equal(allowed.run.status, "passed");
    assert.equal(posted, 1);
    // A local run (no launcher) is not affected: local mode keeps working as before.
    createRepository(db, other, { name: "same-local", location: stub.dir });
    const local = runs.enqueue({ suiteId: suite.id });
    await runs.whenIdle();
    assert.equal(getRun(db, local.id).status, "passed");
  } finally {
    await new Promise((done) => launcher.close(done));
  }
});

test("TB-008 B3: a hosted images() is empty while the run is live and lists them once it is over; a local one is unchanged", async () => {
  const suite = createSuite(db, projectId, { name: "Shots", kind: "vitest", repositoryId });
  const run = createRun(db, { projectId, suiteId: suite.id, label: "Shots" });
  await mkdir(runs.artifactsDir(run.id), { recursive: true });
  await writeFile(join(runs.artifactsDir(run.id), "shot.png"), "png");
  const hosted = new RunManager(db, vault, join(base, "data"), { socket: pipe("images"), required: true });
  for (const status of ["queued", "running"] as const) {
    updateRunStatus(db, run.id, status);
    assert.deepEqual(await hosted.images(run.id), [], status);
    assert.deepEqual((await runs.images(run.id)).map((image) => image.name), ["shot.png"], "local mode lists them as before: " + status);
  }
  updateRunStatus(db, run.id, "passed");
  assert.deepEqual((await hosted.images(run.id)).map((image) => image.name), ["shot.png"]);
});

// TB-003: repository jobs (clone, install) share the one slot with runs in their own lane, taking turns (TB-019).
test("TB-003: a repository job queued behind an active run runs before the runs queued after it; one job per repository", async () => {
  const suite = createSuite(db, projectId, { name: "Lane", kind: "vitest", repositoryId });
  const order: string[] = [];
  const first = runs.enqueue({ suiteId: suite.id });
  const second = runs.enqueue({ suiteId: suite.id });
  const other = createRepository(db, projectId, { name: "lane-other", location: SAMPLE + "-lane" }).id;
  runs.enqueueRepositoryJob(other, async () => void order.push("job:" + getRun(db, second.id).status), () => void order.push("dropped"));
  assert.equal(runs.repositoryBusy(other), true);
  assert.throws(() => runs.enqueueRepositoryJob(other, async () => {}, () => {}), (error: unknown) => error instanceof Error && error.message === "repository-busy");
  await runs.whenIdle();
  assert.deepEqual(order, ["job:queued"], "the job ran while the second run still waited");
  assert.equal(getRun(db, first.id).status === "passed" || getRun(db, first.id).status === "failed", true);
  assert.equal(runs.repositoryBusy(other), false);
});

test("TB-003: stop() ends the job that runs and tells each pending job it never ran", async () => {
  const one = createRepository(db, projectId, { name: "stop-one", location: SAMPLE + "-stop1" }).id;
  const two = createRepository(db, projectId, { name: "stop-two", location: SAMPLE + "-stop2" }).id;
  const events: string[] = [];
  let started!: () => void;
  const running = new Promise<void>((done) => (started = done));
  runs.enqueueRepositoryJob(
    one,
    (signal) => new Promise<void>((done) => {
      started();
      signal.addEventListener("abort", () => (events.push("aborted"), done()), { once: true });
    }),
    () => void events.push("dropped-one"),
  );
  await running;
  runs.enqueueRepositoryJob(two, async () => void events.push("ran-two"), () => void events.push("dropped-two"));
  await runs.stop();
  assert.deepEqual(events.sort(), ["aborted", "dropped-two"]);
  assert.equal(runs.repositoryBusy(one) || runs.repositoryBusy(two), false);
});

test("TB-003 AC58: a connected repository whose code is not on the VM refuses a run at enqueue with repository-not-ready; ready, it is accepted", async () => {
  const repository = createRepository(db, projectId, { name: "not-ready", location: SAMPLE }).id;
  const suite = createSuite(db, projectId, { name: "Not ready", kind: "vitest", repositoryId: repository });
  const insert = db.prepare(
    "INSERT INTO repository_git (repository_id, url, token_version, token_sealed, state, dependencies, created_at) VALUES (?, 'https://gitlab.example.com/g/p.git', 1, ?, ?, 'none', ?)",
  );
  insert.run(repository, Buffer.from("sealed"), "cloning", new Date().toISOString());
  for (const state of ["cloning", "waiting", "failed"]) {
    db.prepare("UPDATE repository_git SET state = ? WHERE repository_id = ?").run(state, repository);
    assert.throws(() => runs.enqueue({ suiteId: suite.id }), (error: unknown) => error instanceof Error && error.message === "repository-not-ready", state);
  }
  db.prepare("UPDATE repository_git SET state = 'up-to-date', commit_id = '0123456789ab' WHERE repository_id = ?").run(repository);
  const run = runs.enqueue({ suiteId: suite.id });
  await runs.whenIdle();
  assert.notEqual(getRun(db, run.id).errorCode, "repository-not-ready");
});

test("TB-042: a local clone that is cloning, failed or cancelled refuses a run with repository-not-ready; cloned, it is accepted", async () => {
  const repository = createRepository(db, projectId, { name: "local-clone", location: SAMPLE }).id;
  const suite = createSuite(db, projectId, { name: "Local clone", kind: "vitest", repositoryId: repository });
  insertRepositoryClone(db, repository, { url: "git@gitlab.example.com:g/sample.git", branch: null });
  for (const state of ["cloning", "failed", "cancelled"] as const) {
    updateRepositoryClone(db, repository, { state });
    assert.throws(() => runs.enqueue({ suiteId: suite.id }), (error: unknown) => error instanceof Error && error.message === "repository-not-ready", state);
  }
  updateRepositoryClone(db, repository, { state: "cloned", commit: "0123456789abcdef0123456789abcdef01234567" });
  const run = runs.enqueue({ suiteId: suite.id });
  await runs.whenIdle();
  assert.notEqual(getRun(db, run.id).errorCode, "repository-not-ready");
});

// TB-043: local git work of one repository (clone, start-up update, a run's update) goes through one queue.
const busy = (error: unknown) => error instanceof Error && error.message === "repository-busy";

test("TB-043 AC12: updates of one repository run one at a time in arrival order; busy while one waits; a clone is refused meanwhile", async () => {
  const manager = new RunManager(db, vault, join(base, "data"));
  const repository = createRepository(db, projectId, { name: "update-queue", location: SAMPLE + "-queue" }).id;
  const other = createRepository(db, projectId, { name: "update-other", location: SAMPLE + "-other" }).id;
  const order: string[] = [];
  const ends: Array<() => void> = [];
  manager.localUpdate = (id) =>
    new Promise<void>((done) => {
      const n = ends.length;
      order.push(`start${n}:${id === repository ? "same" : "other"}`);
      ends.push(() => (order.push(`end${n}`), done()));
    });
  const one = manager.updateClone(repository);
  const two = manager.updateClone(repository);
  const elsewhere = manager.updateClone(other);
  assert.deepEqual(order, ["start0:same", "start1:other"], "the second update of a repository waits; another repository does not");
  assert.equal(manager.repositoryBusy(repository), true);
  assert.throws(() => manager.startClone(repository, async () => {}), busy);
  ends[0]!();
  await one;
  assert.deepEqual(order, ["start0:same", "start1:other", "end0", "start2:same"]);
  assert.equal(manager.repositoryBusy(repository), true, "busy while the second runs");
  ends[2]!();
  ends[1]!();
  await Promise.all([two, elsewhere]);
  assert.equal(manager.repositoryBusy(repository), false);
  await manager.whenIdle();
});

test("TB-044 B1: localGit() counts the clones and updates that run or wait, in every repository, and falls back to 0; merging() is false while none merges", async () => {
  const manager = new RunManager(db, vault, join(base, "data"));
  const one = createRepository(db, projectId, { name: "count-one", location: SAMPLE + "-count-one" }).id;
  const two = createRepository(db, projectId, { name: "count-two", location: SAMPLE + "-count-two" }).id;
  assert.equal(manager.localGit(), 0);
  assert.equal(manager.merging(), false);
  const ends: Array<() => void> = [];
  const hold = () => new Promise<void>((done) => ends.push(done));
  manager.localUpdate = () => hold();
  manager.startClone(one, () => hold());
  assert.equal(manager.localGit(), 1, "a running clone");
  const waiting = manager.updateClone(one);
  assert.equal(manager.localGit(), 2, "an update waiting behind it counts too");
  const elsewhere = manager.updateClone(two);
  assert.equal(manager.localGit(), 3, "another repository's update runs beside it");
  assert.equal(manager.merging(), false, "none of these is a merge");
  ends[0]!();
  await until(() => manager.localGit() === 2, "the clone to end");
  assert.equal(manager.repositoryBusy(one), true, "the update behind it now runs");
  while (ends.length < 3) await new Promise((done) => setImmediate(done));
  ends[1]!();
  ends[2]!();
  await Promise.all([waiting, elsewhere]);
  assert.equal(manager.localGit(), 0);
  // An aborted waiting update leaves the count at once.
  manager.startClone(one, (signal) => new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true })));
  const dropped = new AbortController();
  const queued = manager.updateClone(one, dropped.signal);
  assert.equal(manager.localGit(), 2);
  dropped.abort();
  await queued;
  assert.equal(manager.localGit(), 1);
  await manager.stop();
  assert.equal(manager.localGit(), 0, "a stop ends them all");
});

async function until(read: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!read()) {
    if (Date.now() > end) assert.fail("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 10));
  }
}

test("TB-043: an aborted waiting update never runs and resolves at once; a running one gets the abort; stop() interrupts and whenIdle() waits", async () => {
  const manager = new RunManager(db, vault, join(base, "data"));
  const repository = createRepository(db, projectId, { name: "update-abort", location: SAMPLE + "-abort" }).id;
  const reasons: unknown[] = [];
  let finished = 0;
  manager.localUpdate = (_, signal) =>
    new Promise<void>((done) =>
      signal.addEventListener("abort", () => (reasons.push(signal.reason), setTimeout(() => (finished++, done()), 50)), { once: true }),
    );
  const cancel = new AbortController();
  const running = manager.updateClone(repository, cancel.signal);
  const dropped = new AbortController();
  const waiting = manager.updateClone(repository, dropped.signal);
  dropped.abort();
  await waiting;
  assert.deepEqual(reasons, [], "the dropped entry never ran; the first still runs");
  cancel.abort();
  await running;
  assert.deepEqual(reasons, ["cancelled"]);
  assert.equal(manager.repositoryBusy(repository), false);
  await manager.updateClone(repository, cancel.signal);
  assert.equal(reasons.length, 1, "an already aborted signal queues nothing");

  void manager.updateClone(repository);
  void manager.updateClone(repository);
  await manager.stop();
  assert.deepEqual(reasons, ["cancelled", "interrupted"], "stop interrupts the running one and drops the waiting one");
  assert.equal(finished, 2, "stop waited for the running one to end");
  assert.equal(manager.repositoryBusy(repository), false);
});

test("TB-043 AC2, AC7, AC8, AC21: a local run of a cloned repository updates first, then runs on what is on disk with the outcome in its code; a hand-made folder starts no update", async () => {
  const manager = new RunManager(db, vault, join(base, "data"));
  const cloned = createRepository(db, projectId, { name: "update-run", location: SAMPLE }).id;
  const handMade = createRepository(db, projectId, { name: "update-hand", location: SAMPLE }).id;
  insertRepositoryClone(db, cloned, { url: "git@gitlab.example.com:g/sample.git", branch: null });
  updateRepositoryClone(db, cloned, { state: "up-to-date", checkedOutBranch: "main", commit: "0123456789abcdef0123456789abcdef01234567" });
  const suite = createSuite(db, projectId, { name: "Update run", kind: "vitest", repositoryId: cloned });
  const plain = createSuite(db, projectId, { name: "Hand-made run", kind: "vitest", repositoryId: handMade });
  const seen: string[] = [];
  let outcome = { state: "update-skipped" as const, reason: "other-branch", checkedOutBranch: "feature", commit: "89abcdef0123456789abcdef0123456789abcdef" };
  manager.localUpdate = async (id) => {
    // Started synchronously inside enqueue, before `active` is assigned.
    await new Promise((done) => setImmediate(done));
    const run = getRun(db, active!);
    seen.push(`${id === cloned ? "cloned" : "other"}:${run.status}:${runCode(db, active!)?.phase}`);
    updateRepositoryClone(db, id, outcome);
  };
  let active: string | null = null;
  const started = () => listAudit(db, 500).filter((entry) => entry.action === "run.start" && entry.target === active).length;

  active = manager.enqueue({ suiteId: suite.id }).id;
  await manager.whenIdle();
  assert.deepEqual(seen, ["cloned:running:updating"], "the update ran in the run's turn, before the suite");
  assert.deepEqual(runCode(db, active), {
    phase: "ready",
    commit: "89abcdef0123",
    updateReason: "other-branch",
    dependenciesReason: null,
    local: { host: "gitlab.example.com", branch: "feature", defaultBranch: "main" },
  });
  assert.equal(started(), 1, "the run went ahead on what is on disk");

  outcome = { state: "up-to-date" as never, reason: null as never, checkedOutBranch: "main", commit: "0123456789abcdef0123456789abcdef01234567" };
  active = manager.enqueue({ suiteId: suite.id }).id;
  await manager.whenIdle();
  assert.equal(runCode(db, active)!.updateReason, null, "up to date: no warning");
  assert.equal(runCode(db, active)!.local!.branch, "main");

  active = manager.enqueue({ suiteId: plain.id }).id;
  await manager.whenIdle();
  assert.equal(seen.length, 2, "a hand-made folder starts no update");
  assert.equal(runCode(db, active), null);
  assert.equal(started(), 1);

  // A cancel while the update runs ends the run cancelled, before the suite.
  manager.localUpdate = (_, signal) => new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
  active = manager.enqueue({ suiteId: suite.id }).id;
  await new Promise((done) => setTimeout(done, 20));
  manager.cancel(active);
  await manager.whenIdle();
  assert.deepEqual([getRun(db, active).status, getRun(db, active).errorCode], ["cancelled", "cancelled"]);
  assert.equal(started(), 0);
});

// TB-004 (ADR 0008): a hosted run on a GitLab-connected repository updates its code in its turn. The runner is the
// fake launcher; a run that reaches its suite step ends `tool-not-installed` on this host (no /data/repos), so a run
// counts as "went ahead" when it ended that way after its `run.start` audit entry. Criterion numbers are the ticket's.
const GITLAB = "https://gitlab.example.com/g/web.git";
const CANARY = ["glpat", "canary-runs-update-0001"].join("-");
const USER_CANARY = "gitlab+deploy-token-canary-runs-17";
let fake!: FakeLauncher;
let fakeOpen = false;
let folders = 0;
let started: string[] = [];

// One fake launcher for all of these tests, started on first use. Each fake has its own random socket, so sharing one only saves time.
async function withFake<T>(work: () => Promise<T>): Promise<T> {
  if (!fakeOpen) {
    fake = await startFakeLauncher(join(base, "data"));
    fakeOpen = true;
  }
  fake.reset();
  started = [];
  return work();
}

after(async () => {
  if (fakeOpen) await fake.close();
});

/** The stored last good commit of most tests below: a full id (TB-017); runs record its first 12 characters. */
const FULL_A = full("aaaaaaaaaaaa");

/** A repository connected to GitLab at `commit`, its folder on the fake VM, and a suite on it. */
function connectedRepository(state = "up-to-date", commit: string | null = FULL_A) {
  const name = "update-" + ++folders;
  const repository = createRepository(db, projectId, { name, location: "/data/repos/" + name }, { hosted: true });
  recordFolderOwner(db, repository.location, projectId);
  insertRepositoryGit(db, repository.id, {
    url: GITLAB, branch: null, tokenVersion: 1, adopted: false, state: state as "up-to-date",
    tokenSealed: vault.sealRepositoryToken(repository.id, 1, { token: CANARY, username: USER_CANARY }),
  });
  updateRepositoryGit(db, repository.id, { commit, checkedOutBranch: commit ? "main" : null, updatedAt: "2026-10-01T00:00:00.000Z", dependencies: "installed" });
  fake.repositories.set(name, { origin: GITLAB, managed: true });
  const suite = createSuite(db, projectId, { name: "Suite " + name, kind: "vitest", repositoryId: repository.id });
  return { repository, suite };
}

const hostedManager = (gitHosts: string[] = ["gitlab.example.com"]) => new RunManager(db, vault, join(base, "data"), { socket: fake.socket, required: true, gitHosts });
const track = (run: { id: string }) => (started.push(run.id), run);
/** What reached the runner, in order; "run" for a suite step reached (see above). */
const sent = () => [
  ...fake.requests.filter((request) => request.method === "POST").map((request) => (request.path === "/run" ? "run" : String(request.body!.op))),
  ...started
    .filter((id) => getRun(db, id).errorCode === "tool-not-installed" && listAudit(db, 500).some((entry) => entry.action === "run.start" && entry.target === id))
    .map(() => "run"),
];

test("TB-004 AC1, AC10, AC62, AC52: a run updates before its suite from the last good commit: phase updating, repository busy, then code ready with the new commit, no warning; audit by run id", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository();
    const hosted = hostedManager();
    const gate = fake.gate();
    fake.script("update", { lines: [resultLine("main", full("bbbbbbbbbbbb"), false)], hold: gate });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    assert.equal(runCode(db, run.id)?.phase === "waiting" || runCode(db, run.id)?.phase === "updating", true, "the code is recorded from the start");
    await gate.reached;
    assert.equal(runCode(db, run.id)!.phase, "updating");
    assert.equal(hosted.repositoryBusy(repository.id), true, "no other writer touches the checkout during the run's update");
    assert.equal(getRepositoryGit(db, repository.id)!.state, "updating");
    gate.open();
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "run"], "the update first, then the suite");
    const [job] = fake.jobs("update");
    assert.equal(job!.body!.base, FULL_A, "AC5: the stored full id is the base");
    assert.ok(!job!.raw.includes(CANARY) && !job!.raw.includes(USER_CANARY), "no secret in the launcher body");
    assert.equal(job!.env?.TB_GIT_TOKEN, CANARY, "the token travels only in run.env");
    assert.deepEqual(runCode(db, run.id), { phase: "ready", commit: "bbbbbbbbbbbb", updateReason: null, dependenciesReason: null }, "AC11: the run records the first 12 characters of the new full id");
    assert.equal(getRepositoryGit(db, repository.id)!.commit, full("bbbbbbbbbbbb"), "AC2: the repository stores the full id");
    assert.equal(hosted.repositoryBusy(repository.id), false);
    const entry = listAudit(db, 100).find((item) => item.action === "repository.update" && item.detail.runId === run.id);
    assert.deepEqual(entry!.detail, { projectId, repository: repository.name, trigger: "run", runId: run.id, pruned: false, outcome: "up-to-date" }, "TB-018 AC20: pruned is always there");
    assert.ok(!JSON.stringify(listAudit(db, 500)).includes(CANARY) && !JSON.stringify(listAudit(db, 500)).includes(USER_CANARY));
  }));

test("AC13, AC14, AC11: a repository row stored before TB-017 (12 characters) is sent as it is; a successful update stores the full id and the run records 12", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository("up-to-date", "a1a1a1a1a1a1");
    assert.equal(getRepositoryGit(db, repository.id)!.commit, "a1a1a1a1a1a1", "nothing rewritten");
    const hosted = hostedManager();
    fake.script("update", { lines: [resultLine("main", full("b2b2b2b2b2b2"), false)] });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.equal(fake.jobs("update")[0]!.body!.base, "a1a1a1a1a1a1", "AC13: the 12-character base reaches the launcher");
    assert.equal(getRepositoryGit(db, repository.id)!.commit, full("b2b2b2b2b2b2"), "AC14: the full id replaces it");
    assert.equal(runCode(db, run.id)!.commit, "b2b2b2b2b2b2");
  }));

test("AC15: a failed update of a 12-character row keeps its commit; the next run sends it again; the run records it as it is", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository("up-to-date", "a1a1a1a1a1a1");
    const hosted = hostedManager();
    for (let round = 0; round < 2; round++) {
      fake.script("update", { exit: 12 });
      const run = track(hosted.enqueue({ suiteId: suite.id }));
      await hosted.whenIdle();
      assert.equal(getRepositoryGit(db, repository.id)!.commit, "a1a1a1a1a1a1");
      assert.equal(runCode(db, run.id)!.commit, "a1a1a1a1a1a1");
    }
    assert.deepEqual(fake.jobs("update").map((job) => job.body!.base), ["a1a1a1a1a1a1", "a1a1a1a1a1a1"]);
  }));

test("AC17: a run code written before TB-017 (12 characters) reads back unchanged", () =>
  withFake(async () => {
    const { suite } = connectedRepository();
    const run = createRun(db, { projectId, suiteId: suite.id, label: "Before TB-017" });
    const code = { phase: "ready", commit: "0123456789ab", updateReason: null, dependenciesReason: null };
    db.prepare("UPDATE runs SET code = ? WHERE id = ?").run(JSON.stringify(code), run.id);
    assert.deepEqual(runCode(db, run.id), code);
  }));

test("TB-004 AC7, AC8, AC12: a failed update does not stop the run: the suite is sent on the last good commit with updateReason; the repository is failed but ready", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository();
    const hosted = hostedManager();
    fake.script("update", { exit: 12 });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "run"]);
    assert.deepEqual(runCode(db, run.id), { phase: "ready", commit: "aaaaaaaaaaaa", updateReason: "branch-not-found", dependenciesReason: null });
    const git = getRepositoryGit(db, repository.id)!;
    assert.deepEqual([git.state, git.reason, git.commit, gitReady(git)], ["failed", "branch-not-found", FULL_A, true]);
    assert.notEqual(getRun(db, run.id).errorCode, "runner-unavailable");
  }));

test("TB-004 AC6, AC41, AC49: a changed lockfile: install and browsers run after the update and before the suite; phase installing is visible", () =>
  withFake(async () => {
    const { suite } = connectedRepository();
    const hosted = hostedManager();
    const gate = fake.gate();
    fake.script("update", { lines: [resultLine("main", full("cccccccccccc"), true)] });
    fake.script("install", { hold: gate });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await gate.reached;
    assert.equal(runCode(db, run.id)!.phase, "installing");
    gate.open();
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "install", "browsers", "run"]);
    assert.equal(runCode(db, run.id)!.commit, "cccccccccccc", "AC11: 12 characters");
    for (const job of fake.jobs().slice(1)) assert.equal(job.env?.TB_GIT_TOKEN, undefined, job.body!.op + ": no token");
  }));

const CLEANED = "Cleaned up git data: 1.4 GB to 610 MB";
const PRUNE_MARKER = "TEST_BENCH_PRUNE " + JSON.stringify({ before: 1_503_238_554, after: 639_631_360 });
const cleanup: Array<["stdout", string]> = [["stdout", CLEANED + "\n"], ["stdout", PRUNE_MARKER + "\n"]];

test("TB-018 AC11, AC10, AC8, AC20: a run whose update prunes shows updating until the update ends, then the suite; no warning; the cleanup line stays as the repository's output, also through the install", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository();
    const hosted = hostedManager();
    const gate = fake.gate();
    fake.script("update", { lines: [...cleanup, resultLine("main", full("bbbbbbbbbbbb"), false)], hold: gate });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await gate.reached;
    assert.equal(runCode(db, run.id)!.phase, "updating", "updating code while the prune runs");
    assert.equal(getRepositoryGit(db, repository.id)!.state, "updating");
    assert.ok(!sent().includes("run"), "no suite before the update ends");
    gate.open();
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "run"]);
    assert.deepEqual(runCode(db, run.id), { phase: "ready", commit: "bbbbbbbbbbbb", updateReason: null, dependenciesReason: null }, "no warning");
    const git = getRepositoryGit(db, repository.id)!;
    assert.deepEqual([git.state, git.reason, git.output], ["up-to-date", null, [CLEANED]]);
    const entry = listAudit(db, 100).find((item) => item.action === "repository.update" && item.detail.runId === run.id);
    assert.deepEqual(entry!.detail, { projectId, repository: repository.name, trigger: "run", runId: run.id, pruned: true, sizeBefore: 1_503_238_554, sizeAfter: 639_631_360, outcome: "up-to-date" });

    // A changed lockfile: the install's success keeps the line (it used to clear the output).
    fake.script("update", { lines: [...cleanup, resultLine("main", full("cccccccccccc"), true)] });
    const second = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.equal(runCode(db, second.id)!.updateReason, null);
    assert.deepEqual(getRepositoryGit(db, repository.id)!.output, [CLEANED], "kept through a successful install");
    assert.equal(getRepositoryGit(db, repository.id)!.dependencies, "installed");
  }));

test("TB-018 AC13, AC12: a run whose update prunes and is still too large (exit 14) goes on the last good commit with the too-large warning; the cleanup line stays, the marker does not", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository();
    const hosted = hostedManager();
    fake.script("update", { lines: cleanup, exit: 14 });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "run"]);
    assert.deepEqual(runCode(db, run.id), { phase: "ready", commit: "aaaaaaaaaaaa", updateReason: "too-large", dependenciesReason: null });
    const git = getRepositoryGit(db, repository.id)!;
    assert.deepEqual([git.state, git.reason, git.commit, gitReady(git)], ["failed", "too-large", FULL_A, true]);
    assert.ok(git.output.includes(CLEANED) && !git.output.some((line) => line.includes("TEST_BENCH_PRUNE")), JSON.stringify(git.output));
  }));

test("TB-004 AC43: dependencies that fail after the run's install: the run goes on with dependenciesReason and no update warning", () =>
  withFake(async () => {
    const { suite } = connectedRepository();
    const hosted = hostedManager();
    fake.script("update", { lines: [resultLine("main", full("dddddddddddd"), true)] });
    fake.script("install", { exit: 1 });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "install", "run"], "no browsers step after a failed install");
    const code = runCode(db, run.id)!;
    assert.deepEqual([code.updateReason, code.dependenciesReason], [null, "install-failed"]);
  }));

test("TB-020 AC8, AC6: a run whose update is killed for memory goes on: the suite is sent on the last good commit with updateReason out-of-memory; the repository is failed but ready; the run is not failed for it", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository();
    const hosted = hostedManager();
    fake.script("update", { outOfMemory: true });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "run"], "the suite still starts");
    assert.deepEqual(runCode(db, run.id), { phase: "ready", commit: "aaaaaaaaaaaa", updateReason: "out-of-memory", dependenciesReason: null });
    const git = getRepositoryGit(db, repository.id)!;
    assert.deepEqual([git.state, git.reason, git.commit, gitReady(git)], ["failed", "out-of-memory", FULL_A, true]);
    assert.ok(!["out-of-memory", "runner-unavailable", "update-failed", "repository-not-ready"].includes(getRun(db, run.id).errorCode ?? ""), "the run does not end in error because of the update: " + getRun(db, run.id).errorCode);
    const entry = listAudit(db, 100).find((item) => item.action === "repository.update" && item.detail.runId === run.id);
    assert.equal(entry!.detail.outcome, "out-of-memory");
    assert.ok(!JSON.stringify(entry).includes(CANARY) && !JSON.stringify(entry).includes(USER_CANARY));
    // The next run, with room, shows no warning; the earlier run keeps its own.
    fake.script("update", { lines: [resultLine("main", full("bbbbbbbbbbbb"), false)] });
    const next = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual(runCode(db, next.id), { phase: "ready", commit: "bbbbbbbbbbbb", updateReason: null, dependenciesReason: null });
    assert.equal(runCode(db, run.id)!.updateReason, "out-of-memory");
  }));

test("TB-020 AC8, AC7: a run whose install (after a changed lockfile) or browsers step is killed for memory goes on with dependenciesReason out-of-memory and no update warning; no browsers step after a killed install", () =>
  withFake(async () => {
    const { suite } = connectedRepository();
    const hosted = hostedManager();
    fake.script("update", { lines: [resultLine("main", full("dddddddddddd"), true)] });
    fake.script("install", { outOfMemory: true });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "install", "run"], "no browsers step after a killed install");
    let code = runCode(db, run.id)!;
    assert.deepEqual([code.updateReason, code.dependenciesReason], [null, "out-of-memory"]);
    // The browsers step killed.
    fake.script("update", { lines: [resultLine("main", full("eeeeeeeeeeee"), true)] });
    fake.script("browsers", { outOfMemory: true });
    const second = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    code = runCode(db, second.id)!;
    assert.deepEqual([code.updateReason, code.dependenciesReason], [null, "out-of-memory"]);
    assert.notEqual(getRun(db, second.id).errorCode, "out-of-memory");
  }));

test("TB-004 AC13: the runner cannot be reached at the run's update: error runner-unavailable, no suite sent, no update warning", () =>
  withFake(async () => {
    const { suite } = connectedRepository();
    const hosted = hostedManager();
    fake.presenceDown = true;
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual([getRun(db, run.id).status, getRun(db, run.id).errorCode], ["error", "runner-unavailable"]);
    assert.deepEqual(sent(), []);
    assert.equal(runCode(db, run.id)?.updateReason ?? null, null);
  }));

test("TB-004 AC50, AC51, AC20: cancel during the run's update: the run is cancelled, the repository failed interrupted on its previous commit, no suite sent", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository();
    const hosted = hostedManager();
    const gate = fake.gate();
    fake.script("update", { hold: gate });
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await gate.reached;
    hosted.cancel(run.id);
    await hosted.whenIdle();
    assert.deepEqual([getRun(db, run.id).status, getRun(db, run.id).errorCode], ["cancelled", "cancelled"]);
    const git = getRepositoryGit(db, repository.id)!;
    assert.deepEqual([git.state, git.reason, git.commit], ["failed", "interrupted", FULL_A]);
    assert.deepEqual(sent(), ["update"]);
    assert.equal(hosted.repositoryBusy(repository.id), false);
  }));

test("TB-004 AC14: a host that left --git-hosts: nothing is sent, the run goes on with updateReason host-not-allowed", () =>
  withFake(async () => {
    const { repository, suite } = connectedRepository();
    const hosted = hostedManager([]);
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["run"], "no update job, the suite still ran");
    assert.equal(runCode(db, run.id)!.updateReason, "host-not-allowed");
    assert.equal(getRepositoryGit(db, repository.id)!.reason, "host-not-allowed");
  }));

test("TB-004 AC21, AC22: a folder that is missing, or holds another origin: no update job is sent, the run goes on with folder-missing or folder-in-use", () =>
  withFake(async () => {
    const missing = connectedRepository();
    fake.repositories.delete(missing.repository.name);
    const hosted = hostedManager();
    const first = track(hosted.enqueue({ suiteId: missing.suite.id }));
    await hosted.whenIdle();
    assert.equal(fake.jobs("update").length, 0);
    assert.equal(runCode(db, first.id)!.updateReason, "folder-missing");
    const other = connectedRepository();
    fake.repositories.set(other.repository.name, { origin: "https://gitlab.example.com/other.git", managed: false });
    const second = track(hosted.enqueue({ suiteId: other.suite.id }));
    await hosted.whenIdle();
    assert.equal(fake.jobs("update").length, 0);
    assert.equal(runCode(db, second.id)!.updateReason, "folder-in-use");
  }));

test("TB-004 AC4, AC46: a repository whose state is waiting but has a commit accepts a run at enqueue; two queued runs each do their own update", () =>
  withFake(async () => {
    const hosted = hostedManager();
    const { repository, suite } = connectedRepository("waiting");
    const first = track(hosted.enqueue({ suiteId: suite.id }));
    const second = track(hosted.enqueue({ suiteId: suite.id }));
    await hosted.whenIdle();
    assert.deepEqual(sent(), ["update", "update", "run", "run"], "each run did its own update and ran");
    assert.equal(runCode(db, first.id)!.phase, "ready");
    assert.equal(runCode(db, second.id)!.phase, "ready");
    assert.equal(getRepositoryGit(db, repository.id)!.state, "up-to-date");
  }));

test("TB-004 AC3, AC5, AC70: no first clone: 409 repository-not-ready and no update; disconnected after enqueue: no code, no update; a local manager records no code", () =>
  withFake(async () => {
    const hosted = hostedManager();
    const none = connectedRepository("failed", null);
    assert.throws(() => hosted.enqueue({ suiteId: none.suite.id }), (error: unknown) => error instanceof Error && error.message === "repository-not-ready");
    assert.equal(fake.jobs("update").length, 0);
    // A run queued behind another, then disconnected before its turn.
    const { repository, suite } = connectedRepository();
    const blocker = connectedRepository();
    const gate = fake.gate();
    fake.script("update", { hold: gate });
    track(hosted.enqueue({ suiteId: blocker.suite.id }));
    await gate.reached;
    const run = track(hosted.enqueue({ suiteId: suite.id }));
    assert.equal(runCode(db, run.id)!.phase, "waiting");
    deleteRepositoryGit(db, repository.id);
    gate.open();
    await hosted.whenIdle();
    assert.equal(runCode(db, run.id), null, "no connection: no code");
    assert.equal(fake.jobs("update").filter((job) => String(job.body!.repository).endsWith(repository.name)).length, 0, "no update for it");
    // Local manager (no launcher): no code.
    const local = new RunManager(db, vault, join(base, "data"), {});
    const other = connectedRepository();
    const localRun = local.enqueue({ suiteId: other.suite.id });
    assert.equal(runCode(db, localRun.id), null);
    await local.whenIdle();
  }));

test("TB-004 AC41, AC27: a job aborted after a fetch that changed the lockfile ends dependencies failed/interrupted (Install again stays possible); otherwise nothing changes", () =>
  withFake(async () => {
    const { repository } = connectedRepository();
    const job = (signal: AbortSignal) => ({ db, vault, dataDir: join(base, "data"), socket: fake.socket, timeoutMs: 1000, user: "lee", repositoryId: repository.id, signal, gitHosts: [] }) as Job;
    const deps = () => {
      const git = getRepositoryGit(db, repository.id)!;
      return [git.dependencies, git.dependenciesReason ?? null];
    };
    // The fetch left the install pending: dependencies "waiting".
    const pending = () => updateRepositoryGit(db, repository.id, { dependencies: "waiting", dependenciesReason: null });
    const aborted = new AbortController();
    aborted.abort();
    pending();
    assert.equal(abortedBeforeInstall(job(aborted.signal), { lockfileChanged: true }), true);
    assert.deepEqual(deps(), ["failed", "interrupted"], "not stuck waiting: the buttons are enabled again");
    // No lockfile change (or no result): no install was pending; dependencies stay as they were.
    updateRepositoryGit(db, repository.id, { dependencies: "installed", dependenciesReason: null });
    assert.equal(abortedBeforeInstall(job(aborted.signal), { lockfileChanged: false }), true);
    assert.equal(abortedBeforeInstall(job(aborted.signal), null), true);
    assert.deepEqual(deps(), ["installed", null]);
    // Not aborted: the install goes on, nothing is touched.
    pending();
    assert.equal(abortedBeforeInstall(job(new AbortController().signal), { lockfileChanged: true }), false);
    assert.deepEqual(deps(), ["waiting", null]);
  }));

// TB-019: lane jobs and runs take turns. Each test has its own database and manager (the turn memory lives in the
// manager). The manager is hosted and `required` without a socket, so every run ends `runner-unavailable` at once;
// the order is read from the moment each run turns `running` (hook on the database) and each job's `work` call.
async function turns(options: { socket?: string; required?: boolean } = { required: true }) {
  const dir = await mkdtemp(join(tmpdir(), "tb-turns-"));
  const dataDir = await prepareDataDir(join(dir, "data"));
  const own = openDb(dataDir);
  const names = new Map<string, string>();
  const order: string[] = [];
  const prepare = own.prepare.bind(own);
  own.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (!sql.startsWith("UPDATE runs SET status = ?, started_at")) return statement;
    return { run: (...args: [string, string, string]) => (order.push(args[2]), statement.run(...args)) };
  }) as typeof own.prepare;
  const ownVault = Vault.open(own, new MemoryProvider());
  const manager = new RunManager(own, ownVault, dataDir, options);
  const project = createProject(own, { name: "Turns" }).id;
  const repositories = new Map<string, string>();
  const suites = new Map<string, string>();
  const repository = (name: string, projectId = project) => {
    if (!repositories.has(name)) repositories.set(name, createRepository(own, projectId, { name, location: "/lab/" + name }).id);
    return repositories.get(name)!;
  };
  return {
    db: own,
    vault: ownVault,
    manager,
    project,
    /** Turns so far, in start order (a run's name is known once `run()` returns, so ids are mapped here). */
    get order() {
      return order.map((entry) => names.get(entry) ?? entry);
    },
    repository,
    /** A run named `name` on repository `repo` (own project when given). */
    run(name: string, repo: string, projectId = project) {
      const repositoryId = repository(repo, projectId);
      if (!suites.has(repositoryId)) suites.set(repositoryId, createSuite(own, projectId, { name: "S-" + repo, kind: "vitest", repositoryId }).id);
      const created = manager.enqueue({ suiteId: suites.get(repositoryId)! });
      names.set(created.id, name);
      return created;
    },
    /** A lane job named `name` on repository `repo`; `work` runs after its name is recorded. */
    job(name: string, repo: string, work: (signal: AbortSignal) => Promise<void> = async () => {}) {
      manager.enqueueRepositoryJob(repository(repo), async (signal) => (order.push(name), work(signal)), () => void order.push("dropped:" + name));
    },
    /** A job that holds the slot until `release()` (or `fail()`: its work throws). */
    gated(name: string, repo: string) {
      let release!: () => void;
      let fail!: () => void;
      const gate = new Promise<void>((resolve, reject) => ((release = resolve), (fail = () => reject(new Error("job failed")))));
      this.job(name, repo, () => gate);
      return { release, fail };
    },
    async done() {
      await manager.whenIdle();
      own.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("TB-019 AC1: slot free and nothing waits: a lane job starts at once", async () => {
  const lab = await turns();
  let called = false;
  lab.job("J1", "a", async () => void (called = true));
  assert.equal(called, true, "work ran before enqueueRepositoryJob returned");
  assert.deepEqual(lab.order, ["J1"]);
  await lab.done();
});

test("TB-019 AC2: after a run's turn a waiting lane job goes before a waiting run", async () => {
  const lab = await turns();
  lab.run("R0", "z");
  lab.run("R1", "z");
  lab.job("J1", "a");
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["R0", "J1", "R1"]);
  await lab.done();
});

test("TB-019 AC3: after a lane job's turn a waiting run goes before another waiting lane job", async () => {
  const lab = await turns();
  const gate = lab.gated("G", "g");
  lab.job("J2", "b");
  lab.run("R1", "z");
  gate.release();
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["G", "R1", "J2"]);
  await lab.done();
});

test("TB-019 AC4: the same when the lane job's turn ended failed", async () => {
  const lab = await turns();
  const gate = lab.gated("G", "g");
  lab.job("J2", "b");
  lab.run("R1", "z");
  gate.fail();
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["G", "R1", "J2"]);
  await lab.done();
});

test("TB-019 AC5: after a lane job's turn another lane job goes at once when no run waits", async () => {
  const lab = await turns();
  const gate = lab.gated("G", "g");
  lab.job("J2", "b");
  gate.release();
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["G", "J2"]);
  await lab.done();
});

test("TB-019 AC6: after a run's turn the oldest waiting run goes when no lane job waits", async () => {
  const lab = await turns();
  lab.run("R0", "z");
  lab.run("R1", "z");
  lab.run("R2", "z");
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["R0", "R1", "R2"]);
  await lab.done();
});

test("TB-019 AC7: three lane jobs and three runs waiting behind a run start J1, R1, J2, R2, J3, R3", async () => {
  const lab = await turns();
  lab.run("R0", "z");
  for (const n of [1, 2, 3]) lab.job("J" + n, "j" + n);
  for (const n of [1, 2, 3]) lab.run("R" + n, "z");
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["R0", "J1", "R1", "J2", "R2", "J3", "R3"]);
  await lab.done();
});

test("TB-019 AC8: lane jobs waiting without a run start oldest first", async () => {
  const lab = await turns();
  const gate = lab.gated("G", "g");
  for (const n of [1, 2, 3]) lab.job("J" + n, "j" + n);
  gate.release();
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["G", "J1", "J2", "J3"]);
  await lab.done();
});

test("TB-019 AC9: project A has three lane jobs and project B one run waiting behind a run: J1, B's run, J2, J3", async () => {
  const lab = await turns();
  const other = createProject(lab.db, { name: "Project B" }).id;
  lab.run("R0", "z");
  for (const n of [1, 2, 3]) lab.job("J" + n, "a" + n);
  lab.run("RB", "b", other);
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["R0", "J1", "RB", "J2", "J3"]);
  await lab.done();
});

test("TB-019 AC12: local mode (no socket, not required): queued runs start one at a time in queue order", async () => {
  const lab = await turns({});
  const ids = ["R1", "R2", "R3"].map((name) => lab.run(name, "z").id);
  assert.deepEqual(lab.manager.queued(), ids.slice(1));
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["R1", "R2", "R3"]);
  await lab.done();
});

test("TB-019 AC13: on the run's turn a run whose repository has a waiting lane job is skipped for the oldest other run, then keeps its place", async () => {
  const lab = await turns();
  const gate = lab.gated("G", "g");
  lab.run("Rx", "x");
  lab.run("Ry", "y");
  lab.job("Jx", "x");
  gate.release();
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order, ["G", "Ry", "Jx", "Rx"]);
  await lab.done();
});

test("TB-019 AC14: on the run's turn only runs of repositories with a waiting lane job wait: the oldest lane job starts", async () => {
  const lab = await turns();
  const gate = lab.gated("G", "g");
  lab.run("Rx", "x");
  lab.job("Jx", "x");
  lab.job("J2", "b");
  gate.release();
  await lab.manager.whenIdle();
  // Jx first although Rx is the only run; then Rx (its repository is free) takes the run turn before J2.
  assert.deepEqual(lab.order, ["G", "Jx", "Rx", "J2"]);
  await lab.done();
});

test("TB-019 AC10, AC11: while a lane job waits behind another turn its repository row and the queued run's code phase stay `waiting`", async () => {
  const lab = await turns({ socket: join(tmpdir(), "tb-turns-no-socket-" + randomUUID() + ".sock"), required: true });
  const x = createRepository(lab.db, lab.project, { name: "conn", location: "/data/repos/conn" }, { hosted: true });
  recordFolderOwner(lab.db, x.location, lab.project);
  insertRepositoryGit(lab.db, x.id, {
    url: GITLAB, branch: null, tokenVersion: 1, adopted: false, state: "up-to-date",
    tokenSealed: lab.vault.sealRepositoryToken(x.id, 1, { token: CANARY, username: USER_CANARY }),
  });
  updateRepositoryGit(lab.db, x.id, { commit: FULL_A, checkedOutBranch: "main", updatedAt: "2026-10-01T00:00:00.000Z", dependencies: "installed" });
  const suite = createSuite(lab.db, lab.project, { name: "S-conn", kind: "vitest", repositoryId: x.id });
  const gate = lab.gated("G", "g");
  const rx = lab.manager.enqueue({ suiteId: suite.id });
  lab.run("Ry", "y");
  assert.equal(runCode(lab.db, rx.id)?.phase, "waiting");
  updateRepositoryGit(lab.db, x.id, { state: "waiting" });
  const seen: Array<string | undefined> = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  lab.manager.enqueueRepositoryJob(
    x.id,
    async () => {
      // Jx has the turn; Rx waited behind it and was not touched.
      seen.push(getRun(lab.db, rx.id).status, runCode(lab.db, rx.id)?.phase, getRepositoryGit(lab.db, x.id)?.state);
      await hold;
    },
    () => {},
  );
  assert.deepEqual(seen, [], "Jx waits behind G");
  assert.equal(getRepositoryGit(lab.db, x.id)?.state, "waiting");
  gate.release();
  await expectPoll(() => seen.length === 3);
  assert.deepEqual(seen, ["queued", "waiting", "waiting"]);
  release();
  await lab.manager.whenIdle();
  assert.deepEqual(lab.order.slice(0, 2), ["G", "Ry"], "Ry took the run turn while Jx waited");
  await lab.done();
});

async function expectPoll(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(check(), true);
}

// TB-023 (ADR 0015): a run killed for memory ends error / out-of-memory; the launcher's `outOfMemory` reply is the fake of its last line.
test("TB-023 AC15: a hosted run the launcher answers out-of-memory ends error / out-of-memory with no results and no exit code; the next run starts", () =>
  withFake(async () => {
    const stub = await stubRepository("tb023-oom-hosted");
    const suite = createSuite(db, projectId, { name: "Memory hog", kind: "vitest", repositoryId: stub.repositoryId });
    const hosted = hostedManager();
    fake.script("run", { lines: [["stdout", "Killed\n"]], outOfMemory: true });
    const run = hosted.enqueue({ suiteId: suite.id });
    await hosted.whenIdle();
    const ended = getRun(db, run.id);
    assert.deepEqual([ended.status, ended.errorCode], ["error", "out-of-memory"]);
    assert.deepEqual(listResults(db, run.id).items, [], "no results follow");
    assert.equal(fake.runs().length, 1, "the run reached the launcher");
    assert.ok(!existsSync(join(base, "data", "tmp", run.id)), "scratch removed");
    const next = hosted.enqueue({ suiteId: suite.id });
    await hosted.whenIdle();
    assert.deepEqual([getRun(db, next.id).status, getRun(db, next.id).errorCode], ["passed", null], "the slot is free: the next run goes through");
  }));

test("TB-023 AC16: a hosted run that exits 1 without an out-of-memory line is never relabelled out-of-memory", () =>
  withFake(async () => {
    const stub = await stubRepository("tb023-exit-1-hosted");
    const suite = createSuite(db, projectId, { name: "Plain exit 1", kind: "vitest", repositoryId: stub.repositoryId });
    fake.script("run", { exit: 1 }, { exit: 137 });
    const hosted = hostedManager();
    for (const exit of [1, 137]) {
      const run = hosted.enqueue({ suiteId: suite.id });
      await hosted.whenIdle();
      assert.deepEqual([getRun(db, run.id).status, getRun(db, run.id).errorCode], ["error", "runner-failed"], "exit " + exit);
    }
  }));

test("TB-023 AC19: local mode (no launcher): a tool that exits 137 ends error / runner-failed, never out-of-memory", async () => {
  const stub = await stubRepository("tb023-local-137");
  await writeFile(join(stub.dir, "node_modules", "vitest", "vitest.mjs"), "process.exit(137);\n");
  const suite = createSuite(db, projectId, { name: "Killed locally", kind: "vitest", repositoryId: stub.repositoryId });
  const run = runs.enqueue({ suiteId: suite.id });
  await runs.whenIdle();
  assert.deepEqual([getRun(db, run.id).status, getRun(db, run.id).errorCode], ["error", "runner-failed"]);
  assert.deepEqual(listResults(db, run.id).items, []);
});
