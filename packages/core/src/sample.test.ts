import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createProject,
  createSampleProject,
  cycleItems,
  deleteProject,
  getMeta,
  listAudit,
  listCases,
  listCycles,
  listEnvironments,
  listRequirements,
  listResults,
  listRuns,
  openDb,
  prepareDataDir,
  SAMPLE_KEY,
  sampleProjectId,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-sample-"));
  return { base, db: openDb(await prepareDataDir(join(base, "data"))) };
}

const TABLES = ["environments", "requirements", "cases", "case_versions", "case_requirements", "cycles", "cycle_items", "runs", "results"];

test("the sample project holds the contract's data and one sample audit entry", async () => {
  const { base, db } = await setup();
  try {
    const { id, created } = createSampleProject(db);
    assert.equal(created, true);
    assert.equal(sampleProjectId(db), id);
    assert.equal(getMeta(db, SAMPLE_KEY), id);
    assert.equal(listEnvironments(db, id).length, 1);
    assert.deepEqual(listRequirements(db, id).map((item) => item.key), ["FR-1", "FR-2", "FR-3"]);
    const cases = listCases(db, id);
    assert.deepEqual(cases.map((item) => [item.key, item.source, item.status, item.folder, item.requirementKeys]), [
      ["COUPON-01", "manual", "ready", "Shop", ["FR-2"]],
      ["LOGIN-01", "manual", "ready", "Shop", ["FR-1"]],
    ]);
    assert.ok(cases.every((item) => item.steps.length >= 2 && item.steps.every((step) => step.expected)));
    const runs = listRuns(db, { projectId: id }).items;
    assert.equal(runs.length, 1);
    assert.deepEqual([runs[0]!.status, runs[0]!.source, runs[0]!.suiteId, runs[0]!.total, runs[0]!.passed, runs[0]!.failed], ["failed", "ingest", null, 6, 5, 1]);
    const failed = listResults(db, runs[0]!.id, { status: "failed" }).items;
    assert.deepEqual(failed.map((item) => [item.caseId, item.errorCode]), [["CART-06", "assertion-failed"]]);
    const cycles = listCycles(db, id);
    assert.deepEqual(cycles.map((cycle) => [cycle.name, cycle.status]), [["First manual round", "open"]]);
    assert.deepEqual(cycleItems(db, cycles[0]!.id).map((item) => item.status), ["untested", "untested"]);
    const entries = listAudit(db, 500).filter((entry) => entry.action === "sample-project.create");
    assert.deepEqual(entries.map((entry) => [entry.target, entry.detail]), [[id, { projectId: id }]]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a second call answers the same project and writes nothing", async () => {
  const { base, db } = await setup();
  try {
    const first = createSampleProject(db);
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
    const before = count();
    assert.deepEqual(createSampleProject(db), { id: first.id, created: false });
    assert.equal(count(), before);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n, 1);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a taken name moves the sample to the first free number", async () => {
  const { base, db } = await setup();
  try {
    createProject(db, { name: "Sample project" });
    createProject(db, { name: "Sample project 2" });
    createProject(db, { name: "sample project 3" });
    const { id } = createSampleProject(db);
    // "sample project 3" differs in case only, so "Sample project 3" is free.
    assert.equal((db.prepare("SELECT name FROM projects WHERE id = ?").get(id) as { name: string }).name, "Sample project 3");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("deleting the sample removes every row it wrote, and a stale marker creates a new one", async () => {
  const { base, db } = await setup();
  try {
    const first = createSampleProject(db);
    deleteProject(db, first.id);
    for (const table of TABLES) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
    assert.equal(sampleProjectId(db), null);
    const second = createSampleProject(db);
    assert.equal(second.created, true);
    assert.notEqual(second.id, first.id);
    assert.equal(sampleProjectId(db), second.id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
