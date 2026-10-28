import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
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
  getRun,
  type Db,
  listAudit,
  listEvents,
  listResults,
  openDb,
  prepareDataDir,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { optionArgs, RunManager } from "./runs.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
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

test("playwright: rerun only the failed cases and list screenshots by index", async () => {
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

// TB-003: repository jobs (clone, install) share the one slot with runs, in their own lane served first.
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
