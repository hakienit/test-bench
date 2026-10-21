import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createEnvironment,
  createProject,
  createRepository,
  createSuite,
  getRun,
  type Db,
  listAudit,
  listEvents,
  listResults,
  openDb,
  prepareDataDir,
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
