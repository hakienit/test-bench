import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCase, createProject, createRequirement, ingestResults, openDb, prepareDataDir, projectDashboard, traceability, updateCase } from "./index.ts";

// TB-067 slice d: criterion 67 (dashboard `requirements`) and 68 (traceability `resultOnlyCases`) at the data layer.

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-067d-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}

const step = { action: "Open the page", expected: "It loads" };
const result = (caseId: string) => ({ caseId, title: caseId, file: null, status: "passed" as const, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null });

test("AC67: dashboard.requirements counts 3 requirements, 2 covered", async () => {
  const { base, db, project } = await setup();
  try {
    for (const key of ["R-1", "R-2", "R-3"]) createRequirement(db, project.id, { key, title: "Requirement " + key });
    createCase(db, project.id, { key: "C01", title: "One", steps: [step], requirementKeys: ["R-1"] });
    createCase(db, project.id, { key: "C02", title: "Two", steps: [step], requirementKeys: ["R-2"] });
    assert.deepEqual(projectDashboard(db, project.id).requirements, { total: 3, covered: 2 });
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC67: a requirement linked by two cases counts once, a deprecated case still covers, and it matches the traceability rule", async () => {
  const { base, db, project } = await setup();
  try {
    for (const key of ["R-1", "R-2", "R-3"]) createRequirement(db, project.id, { key, title: "Requirement " + key });
    createCase(db, project.id, { key: "C01", title: "One", steps: [step], requirementKeys: ["R-1"] });
    createCase(db, project.id, { key: "C02", title: "Two", steps: [step], requirementKeys: ["R-1"] });
    const old = createCase(db, project.id, { key: "C03", title: "Old", steps: [step], requirementKeys: ["R-2"] });
    updateCase(db, old.id, { status: "deprecated" });
    createCase(db, project.id, { key: "C04", title: "Unlinked", steps: [step] });
    const { total, covered } = projectDashboard(db, project.id).requirements;
    assert.deepEqual([total, covered], [3, 2]);
    assert.equal(covered, traceability(db, project.id).requirements.filter((item) => item.covered).length);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC67: a project with no requirements, and a project with other projects' requirements only, reads 0 of 0", async () => {
  const { base, db, project } = await setup();
  try {
    assert.deepEqual(projectDashboard(db, project.id).requirements, { total: 0, covered: 0 });
    const other = createProject(db, { name: "Other" });
    createRequirement(db, other.id, { key: "R-1", title: "Elsewhere" });
    createCase(db, other.id, { key: "C01", title: "One", steps: [step], requirementKeys: ["R-1"] });
    assert.deepEqual(projectDashboard(db, project.id).requirements, { total: 0, covered: 0 });
    assert.deepEqual(projectDashboard(db, other.id).requirements, { total: 1, covered: 1 });
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC68: resultOnlyCases counts keys that exist only as automatic results, once each, and no saved case", async () => {
  const { base, db, project } = await setup();
  try {
    createCase(db, project.id, { key: "SAV01", title: "Saved", steps: [step] });
    assert.equal(traceability(db, project.id).resultOnlyCases, 0, "nothing ran yet");
    // SAVED has results too, so it is not result-only; AUTO-1 is in two runs and counts once.
    ingestResults(db, project.id, { label: "CI 1", results: [result("SAV01"), result("AUTO-1"), result("AUTO-2")] });
    ingestResults(db, project.id, { label: "CI 2", results: [result("AUTO-1")] });
    const matrix = traceability(db, project.id);
    assert.equal(matrix.resultOnlyCases, 2);
    assert.deepEqual(matrix.unlinkedCases.map((item) => item.key), ["SAV01"], "result-only keys are not in the matrix");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC68: 3 saved cases and 7 result-only cases give 7, and results of another project do not count", async () => {
  const { base, db, project } = await setup();
  try {
    for (const key of ["A01", "A02", "A03"]) createCase(db, project.id, { key, title: key, steps: [step] });
    ingestResults(db, project.id, { label: "CI", results: Array.from({ length: 7 }, (_, at) => result("AUTO-" + at)) });
    const other = createProject(db, { name: "Other" });
    ingestResults(db, other.id, { label: "CI", results: [result("ELSEWHERE")] });
    const matrix = traceability(db, project.id);
    assert.equal(matrix.resultOnlyCases, 7);
    assert.equal(matrix.unlinkedCases.length, 3);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
