import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendEvent,
  createProject,
  createRun,
  createSuite,
  deleteProject,
  flakyCases,
  InputError,
  listEvents,
  listResults,
  listRuns,
  MAX_RUN_EVENTS,
  openDb,
  prepareDataDir,
  saveResults,
  updateRunStatus,
  updateSuite,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-runs-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}

const result = (caseId: string, status: "passed" | "failed", flaky = false) => ({
  caseId,
  title: caseId + " title",
  file: null,
  status,
  durationMs: 1,
  retries: flaky ? 1 : 0,
  flaky,
  errorCode: status === "failed" ? "assertion-failed" : null,
  message: null,
});

test("suite validation keeps reports, paths and secrets under Test Bench's control", async () => {
  const { base, db, project } = await setup();
  try {
    const bad = (input: Record<string, unknown>, code: string) =>
      assert.throws(() => createSuite(db, project.id, { name: "S", kind: "vitest", ...input }), (e: unknown) => e instanceof InputError && e.code === code);
    bad({ kind: "jest" }, "invalid");
    bad({ workingDir: "../other" }, "relative-path-required");
    bad({ targets: [{ id: "a", args: ["--reporter=dot"] }] }, "reserved-argument");
    bad({ targets: [{ id: "a" }, { id: "a" }] }, "invalid-target-id");
    bad({ env: { NODE_OPTIONS: "--inspect" } }, "invalid-variable");
    bad({ secretNames: ["TOKEN"], env: { TOKEN: "x" } }, "secret-as-variable");
    bad({ originKeys: ["E2E_URL"] }, "unknown-key");
    const suite = createSuite(db, project.id, {
      name: "Live",
      kind: "playwright",
      workingDir: "apps/web",
      targets: [{ id: "auth", label: "Auth", args: ["--project", "auth-live"] }],
      env: { E2E_LIVE: "1" },
      secretNames: ["E2E_URL"],
      originKeys: ["E2E_URL"],
    });
    assert.equal(suite.workingDir.replaceAll("\\", "/"), "apps/web");
    assert.equal(updateSuite(db, suite.id, { timeoutMinutes: 5 }).timeoutMinutes, 5);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("runs record results, keep the newest events and reveal flaky cases", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "Unit", kind: "vitest" });
    const outcomes: Array<Array<ReturnType<typeof result>>> = [
      [result("A01", "passed"), result("B01", "passed"), result("C01", "passed")],
      [result("A01", "failed"), result("B01", "passed"), result("C01", "passed", true)],
    ];
    for (const items of outcomes) {
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "Unit" });
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, items);
      updateRunStatus(db, run.id, items.some((i) => i.status === "failed") ? "failed" : "passed");
    }
    const runs = listRuns(db, { suiteId: suite.id });
    assert.equal(runs.total, 2);
    assert.equal(runs.items.find((r) => r.status === "failed")?.failed, 1);
    assert.deepEqual(flakyCases(db, suite.id).map((c) => c.caseId), ["A01", "C01"]);

    const failedRun = runs.items.find((r) => r.status === "failed")!;
    const filtered = listResults(db, failedRun.id, { search: "A0" });
    assert.deepEqual(filtered.items.map((r) => r.caseId), ["A01"]);
    assert.equal(listResults(db, failedRun.id, { search: "%" }).total, 0);
    // Passed and flaky split the passed cases; a flaky run is one with any flaky case.
    assert.deepEqual(listResults(db, failedRun.id, { status: "flaky" }).items.map((r) => r.caseId), ["C01"]);
    assert.deepEqual(listResults(db, failedRun.id, { status: "passed" }).items.map((r) => r.caseId), ["B01"]);
    assert.deepEqual(listRuns(db, { suiteId: suite.id, status: "flaky" }).items.map((r) => r.id), [failedRun.id]);
    assert.equal(listRuns(db, { suiteId: suite.id, from: "2999-01-01" }).total, 0);
    assert.equal(listRuns(db, { suiteId: suite.id, to: "2999-01-01" }).total, 2);

    for (let seq = 0; seq < MAX_RUN_EVENTS + 5; seq++) appendEvent(db, failedRun.id, seq, { code: "test-started" });
    const events = listEvents(db, failedRun.id, -1, 1000);
    assert.equal(events.length, MAX_RUN_EVENTS);
    assert.equal(events[0]!.seq, 5);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a project with queued or running work cannot be deleted", async () => {
  const { base, db, project } = await setup();
  try {
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Unit" });
    assert.throws(() => deleteProject(db, project.id), (e: unknown) => e instanceof InputError && e.code === "project-busy");
    updateRunStatus(db, run.id, "running");
    assert.throws(() => deleteProject(db, project.id), (e: unknown) => e instanceof InputError && e.code === "project-busy");
    updateRunStatus(db, run.id, "cancelled");
    deleteProject(db, project.id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
