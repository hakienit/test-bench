import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import {
  createCase,
  createEnvironment,
  createProject,
  createRepository,
  createSuite,
  type Db,
  deleteEnvironment,
  getRun,
  insertRepositoryGit,
  listAudit,
  listResults,
  listRuns,
  openDb,
  prepareDataDir,
  type RunRecord,
  updateEnvironment,
  updateRepositoryGit,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { type ApiContext, shownRun } from "./api.ts";
import { HttpError } from "./http.ts";
import { notFoundKeys, testCommitOf } from "./run-record.ts";
import { RunManager } from "./runs.ts";

let base: string;
let dataDir: string;
let db: Db;
let runs: RunManager;
let projectId: string;
let repositoryId: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-run-record-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  runs = new RunManager(db, Vault.open(db, new MemoryProvider()), dataDir);
  projectId = createProject(db, { name: "Record" }).id;
  await mkdir(join(base, "repo"));
  repositoryId = createRepository(db, projectId, { name: "repo", location: join(base, "repo") }).id;
});

after(async () => {
  await runs.stop();
  db.close();
  await rm(base, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();

/** Holds the one launcher slot with a repository job until `release` is called, so runs queued meanwhile wait. */
async function holdSlot() {
  await runs.whenIdle();
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  runs.enqueueRepositoryJob(repositoryId, () => held, () => {});
  return release;
}

const refusal = (work: () => unknown, code: string) => assert.throws(work, (error: unknown) => error instanceof HttpError && error.status === 409 && error.message === code);

test("TB-052 AC15: notFoundKeys lists the requested keys no result names, by case ID suffix, title or file; none without a filter", () => {
  const results = [
    { caseId: "K1-0A1B2C", title: "opens", file: null },
    { caseId: "unit", title: "K2 saves the form", file: null },
    { caseId: "other", title: "plain", file: "tests/K3.spec.ts" },
    { caseId: "K44", title: "K4x is not K4", file: null },
  ];
  assert.deepEqual(notFoundKeys(["K9", "K3", "K1", "K2", "K5"], results), ["K5", "K9"]);
  assert.deepEqual(notFoundKeys(["K4"], results), [], "K4 is a word of the last title");
  assert.deepEqual(notFoundKeys(["K4"], results.slice(0, 3)), ["K4"]);
  assert.deepEqual(notFoundKeys(["A.B"], [{ caseId: "x", title: "AxB", file: null }]), ["A.B"], "a key is matched literally");
  assert.deepEqual(notFoundKeys(null, []), []);
  assert.deepEqual(notFoundKeys(["K1"], []), ["K1"]);
});

test("TB-052 AC23: local testCommitOf records the full commit and uncommitted changes of a checkout; unknown for a plain folder or without git", async () => {
  const repo = join(base, "checkout");
  await mkdir(repo);
  git(repo, "init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "first");
  const sha = git(repo, "rev-parse", "HEAD");
  const local = { db, confined: false, repositoryId, root: repo, runCode: null };
  assert.deepEqual(await testCommitOf(local), { sha, dirty: false });
  // An untracked file is no uncommitted change of the test code; a changed tracked file is.
  await writeFile(join(repo, "new.txt"), "untracked\n");
  assert.deepEqual(await testCommitOf(local), { sha, dirty: false });
  await writeFile(join(repo, "a.txt"), "two\n");
  assert.deepEqual(await testCommitOf(local), { sha, dirty: true });

  const plain = join(base, "plain");
  await mkdir(plain);
  assert.equal(await testCommitOf({ ...local, root: plain }), "unknown");
  assert.equal(await testCommitOf({ ...local, root: join(base, "missing") }), "unknown");

  const path = process.env.PATH;
  process.env.PATH = "";
  try {
    assert.equal(await testCommitOf(local), "unknown", "no git on the PATH");
  } finally {
    process.env.PATH = path;
  }
});

test("TB-052 AC23: hosted testCommitOf never runs git: the connection's full commit after the run's own update, unknown otherwise", async () => {
  const id = createRepository(db, projectId, { name: "hosted", location: "/data/repos/hosted" }).id;
  const hosted = { db, confined: true, repositoryId: id, root: join(base, "checkout"), runCode: null };
  const code = { phase: "ready" as const, commit: "c".repeat(12), updateReason: null, dependenciesReason: null };
  assert.equal(await testCommitOf({ ...hosted, runCode: code }), "unknown", "no GitLab connection");
  insertRepositoryGit(db, id, { url: "https://gitlab.example.test/a/b.git", branch: "main", tokenVersion: 1, tokenSealed: new Uint8Array([1]), adopted: false, state: "up-to-date" });
  updateRepositoryGit(db, id, { commit: "c".repeat(40) });
  assert.equal(await testCommitOf(hosted), "unknown", "the run did not update its code (no run code)");
  assert.deepEqual(await testCommitOf({ ...hosted, runCode: code }), { sha: "c".repeat(40), dirty: false });
  assert.deepEqual(await testCommitOf({ ...hosted, runCode: { ...code, updateReason: "network-failed" } }), { sha: "c".repeat(40), dirty: null });
  // A row from before TB-017 keeps 12 characters: not a full commit.
  updateRepositoryGit(db, id, { commit: "c".repeat(12) });
  assert.equal(await testCommitOf({ ...hosted, runCode: code }), "unknown");
});

test("TB-052 AC6, AC7, AC9: a production environment refuses unconfirmed and AI runs at queue time with no run row; a confirmed run records it", async () => {
  const prod = createEnvironment(db, projectId, { name: "prod-queue", baseUrl: "https://prod.example.test", production: true });
  const suite = createSuite(db, projectId, { name: "On prod", kind: "vitest", repositoryId, environmentId: prod.id, targets: [{ id: "all", label: "All", args: [] }] });
  const before = listRuns(db, { projectId, limit: 200 }).total;
  refusal(() => runs.enqueue({ suiteId: suite.id }), "production-confirmation-required");
  refusal(() => runs.enqueue({ suiteId: suite.id, confirmProduction: "true" }), "production-confirmation-required");
  refusal(() => runs.enqueue({ suiteId: suite.id, confirmProduction: true as unknown as string }), "production-confirmation-required");
  refusal(() => runs.enqueue({ suiteId: suite.id, confirmProduction: "00000000-0000-4000-8000-000000000000" }), "production-confirmation-required");
  const worktree = join(dataDir, "worktrees", "job");
  refusal(() => runs.enqueue({ suiteId: suite.id, worktree }), "production-blocked-for-ai");
  refusal(() => runs.enqueue({ suiteId: suite.id, worktree, confirmProduction: prod.id }), "production-blocked-for-ai");
  assert.equal(listRuns(db, { projectId, limit: 200 }).total, before, "no run row on a refusal");
  // A suite without a default and no environment given, or null: no production, no question.
  const release = await holdSlot();
  try {
    const run = runs.enqueue({ suiteId: suite.id, confirmProduction: prod.id });
    assert.deepEqual(run.record, { environment: { id: prod.id, name: "prod-queue", baseUrl: "https://prod.example.test/", production: true }, appVersion: null, testCommit: null, notFound: [] });
    const none = runs.enqueue({ suiteId: suite.id, environmentId: null });
    assert.equal(none.record!.environment, null);
    runs.cancel(run.id);
    runs.cancel(none.id);
  } finally {
    release();
  }
});

test("TB-052 AC8: a rerun of failed cases on a production environment needs the confirmation too", async () => {
  const prod = createEnvironment(db, projectId, { name: "prod-rerun", baseUrl: "https://rerun.example.test", production: true });
  const suite = createSuite(db, projectId, { name: "Rerun prod", kind: "playwright", repositoryId, environmentId: prod.id, targets: [{ id: "all", label: "All", args: [] }] });
  const release = await holdSlot();
  try {
    const first = runs.enqueue({ suiteId: suite.id, confirmProduction: prod.id });
    runs.cancel(first.id);
    db.prepare("INSERT INTO results (run_id, seq, case_id, title, status) VALUES (?, 0, 'K1', 'K1 fails', 'failed')").run(first.id);
    refusal(() => runs.rerunFailed(first.id), "production-confirmation-required");
    refusal(() => runs.runCases({ suiteId: suite.id, caseIds: ["K1"] }), "production-confirmation-required");
    const rerun = runs.rerunFailed(first.id, { confirmProduction: prod.id });
    assert.deepEqual([rerun.rerunOf, rerun.caseFilter, rerun.record!.environment!.production], [first.id, ["K1"], true]);
    runs.cancel(rerun.id);
  } finally {
    release();
  }
});

test("TB-052 AC11, ADR 0034: at its turn a queued run ends environment-missing, production-confirmation-required or production-blocked-for-ai", async () => {
  const gone = createEnvironment(db, projectId, { name: "gone", baseUrl: "https://gone.example.test" });
  const flipped = createEnvironment(db, projectId, { name: "flipped", baseUrl: "https://flipped.example.test" });
  const suite = createSuite(db, projectId, { name: "Turn", kind: "vitest", repositoryId, targets: [{ id: "all", label: "All", args: [] }] });
  const release = await holdSlot();
  const deleted = runs.enqueue({ suiteId: suite.id, environmentId: gone.id });
  const person = runs.enqueue({ suiteId: suite.id, environmentId: flipped.id });
  const ai = runs.enqueue({ suiteId: suite.id, environmentId: flipped.id, worktree: join(dataDir, "worktrees", "job") });
  deleteEnvironment(db, gone.id);
  updateEnvironment(db, flipped.id, { production: true });
  release();
  await runs.whenIdle();
  const ended = (id: string) => [getRun(db, id).status, getRun(db, id).errorCode];
  assert.deepEqual(ended(deleted.id), ["error", "environment-missing"]);
  assert.deepEqual(getRun(db, deleted.id).record!.environment!.name, "gone", "the snapshot stays");
  assert.deepEqual(ended(person.id), ["error", "production-confirmation-required"]);
  assert.deepEqual(ended(ai.id), ["error", "production-blocked-for-ai"]);
  assert.ok(!listAudit(db, 500).some((entry) => entry.action === "run.start" && [deleted.id, person.id, ai.id].includes(entry.target)), "none of them started");
});

test("TB-052: the record as an account reads it: external accounts see the environment name only; the commit only where the run code's commit shows", () => {
  const record: RunRecord = {
    environment: { id: "e1", name: "staging", baseUrl: "https://staging.example.test/", production: false },
    appVersion: { version: "1.2.3", commit: "abc" },
    testCommit: { sha: "a".repeat(40), dirty: false },
    notFound: ["K9"],
  };
  const run = { ...getRun(db, listRuns(db, { projectId, limit: 1 }).items[0]!.id), record };
  const as = (user?: object) => shownRun({ db, user } as unknown as ApiContext, run).record;
  assert.deepEqual(as(), record, "local: everything");
  assert.deepEqual(as({ id: "admin", kind: "internal", admin: true }), record);
  assert.deepEqual(as({ id: "nobody", kind: "internal", admin: false }), { environment: record.environment, appVersion: record.appVersion, notFound: ["K9"] });
  assert.deepEqual(as({ id: "client", kind: "external", admin: false }), { environment: { name: "staging" }, notFound: ["K9"] });
  assert.equal(shownRun({ db, user: { id: "client", kind: "external", admin: false } } as unknown as ApiContext, { ...run, record: null }).record, null);
});

test("TB-052 AC16, AC22, AC23, AC24: a run records not-found keys, app version and test commit; results get the case key and version", async () => {
  const sample = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
  const project = createProject(db, { name: "Sample record" }).id;
  const repository = createRepository(db, project, { name: "sample", location: sample }).id;
  const environment = createEnvironment(db, project, { name: "dev", baseUrl: "https://dev.example.test" });
  createCase(db, project, { key: "SUM01", title: "Sums", steps: [{ action: "Add", expected: "Sum" }] });
  await runs.whenIdle();

  // Playwright, every key unknown: no test runs (no browser needed), so the run says so.
  const ui = createSuite(db, project, { name: "UI", kind: "playwright", repositoryId: repository, environmentId: environment.id });
  const none = runs.runCases({ suiteId: ui.id, caseIds: ["ZZ99", "ZZ98"] });
  await runs.whenIdle();
  const ended = getRun(db, none.id);
  assert.deepEqual([ended.status, ended.errorCode], ["error", "no-matching-tests"]);
  assert.deepEqual([ended.record!.environment!.name, ended.record!.appVersion, ended.record!.notFound], ["dev", "not-exposed", ["ZZ98", "ZZ99"]]);
  const commit = ended.record!.testCommit as { sha: string; dirty: boolean | null };
  assert.match(commit.sha, /^[0-9a-f]{40}$/, "the sample project is inside this repository's checkout");
  assert.equal(typeof commit.dirty, "boolean");

  // Vitest: not Playwright, so no app version and no steps; the case key and its version at run start are stored.
  const unit = createSuite(db, project, { name: "Unit", kind: "vitest", repositoryId: repository });
  const run = runs.enqueue({ suiteId: unit.id });
  await runs.whenIdle();
  const done = getRun(db, run.id);
  assert.deepEqual([done.status, done.record!.environment, done.record!.appVersion, done.record!.notFound], ["passed", null, null, []]);
  const results = listResults(db, run.id).items;
  const sum = results.find((item) => item.caseId.startsWith("SUM01"))!;
  assert.deepEqual([sum.caseKey, sum.caseVersion, sum.steps], ["SUM01", 1, null]);
  assert.ok(results.filter((item) => !item.caseId.startsWith("SUM01")).every((item) => item.caseVersion === null), "keys that are no case have no version");
});
