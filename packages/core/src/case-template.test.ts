// Unit tests of the case template v2 storage rules (TB-050, ADR 0028/0029); acceptance tests are in tb050-cases.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { caseDefaults, caseVersions, createCase, createProject, getCase, listAudit, openDb, prepareDataDir, updateCase } from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-template-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}

const link = { specFile: "e2e/a.spec.ts", testTitle: "A01 works", commit: null };

test("steps are stored without numbers and without empty data; snapshots hold no link", async () => {
  const { base, db, project } = await setup();
  try {
    const steps = [
      { action: "One", expected: "1", data: "", number: 7 },
      { action: "Two", expected: "2", data: "x" },
    ];
    const item = createCase(db, project.id, { key: "A01", title: "A", steps, automation: link });
    const row = db.prepare("SELECT steps, automation FROM cases WHERE id = ?").get(item.id) as { steps: string; automation: string };
    assert.equal(row.steps, JSON.stringify([{ action: "One", expected: "1" }, { action: "Two", expected: "2", data: "x" }]));
    assert.deepEqual(JSON.parse(row.automation), { ...link, forVersion: 1 });
    const { data } = db.prepare("SELECT data FROM case_versions WHERE case_id = ?").get(item.id) as { data: string };
    const snapshot = JSON.parse(data);
    assert.ok(!("automation" in snapshot));
    assert.deepEqual(snapshot.steps, [{ action: "One", expected: "1" }, { action: "Two", expected: "2", data: "x" }]);
    assert.deepEqual(item.steps, [
      { number: 1, action: "One", expected: "1", data: "" },
      { number: 2, action: "Two", expected: "2", data: "x" },
    ]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("resending the read case with its defaults and numbered steps makes no version", async () => {
  const { base, db, project } = await setup();
  try {
    const item = createCase(db, project.id, { key: "A01", title: "A", steps: [{ action: "One", expected: "1" }] });
    const { id: _id, projectId: _p, createdAt: _c, updatedAt: _u, ...form } = item;
    const same = updateCase(db, item.id, { ...form, testData: [""], postconditions: [] });
    assert.equal(same.version, 1);
    assert.equal(same.updatedAt, item.updatedAt);
    assert.equal(caseVersions(db, item.id).length, 1);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a link-only change keeps version, updatedAt and snapshots; a content change with it writes both audits", async () => {
  const { base, db, project } = await setup();
  try {
    const item = createCase(db, project.id, { key: "A01", title: "A" });
    const linked = updateCase(db, item.id, { automation: link });
    assert.equal(linked.version, 1);
    assert.equal(linked.updatedAt, item.updatedAt);
    assert.deepEqual(linked.automation, { ...link, forVersion: 1 });
    assert.equal(caseVersions(db, item.id).length, 1);
    assert.equal(listAudit(db).filter((entry) => entry.action === "case.automation").length, 1);

    // Same link resent: nothing changes.
    assert.equal(updateCase(db, item.id, { automation: { ...link, forVersion: 1 } }).version, 1);
    assert.equal(listAudit(db).filter((entry) => entry.action === "case.automation").length, 1);

    // Content and link in one save: the omitted forVersion takes the new version.
    const both = updateCase(db, item.id, { objective: "Proves A", automation: { ...link, commit: "abcdef1" } });
    assert.equal(both.version, 2);
    assert.deepEqual(both.automation, { ...link, commit: "abcdef1", forVersion: 2 });
    assert.deepEqual(
      listAudit(db).filter((entry) => entry.target === item.id).map((entry) => entry.action).sort(),
      ["case.automation", "case.automation", "case.create", "case.update"],
    );
    // A later content change keeps the link pinned to the version it was written for.
    assert.equal(updateCase(db, item.id, { title: "B" }).automation?.forVersion, 2);
    assert.throws(() => updateCase(db, item.id, { automation: { ...link, forVersion: 4 } }), { field: "automation", code: "invalid" });
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("field rules", async () => {
  const { base, db, project } = await setup();
  try {
    const refused = (input: Record<string, unknown>, field: string, code: string) =>
      assert.throws(() => createCase(db, project.id, { key: "A01", title: "A", ...input }), { field, code });
    refused({ objective: "x".repeat(1001) }, "objective", "too-long");
    refused({ testData: Array(101).fill("x") }, "testData", "invalid");
    refused({ riskKeys: ["x".repeat(61)] }, "riskKeys", "too-long");
    refused({ steps: [{ action: "a", expected: "b", data: "x".repeat(2001) }] }, "steps", "too-long");
    refused({ executionType: "auto" }, "executionType", "invalid");
    for (const estimateMinutes of [0, 1441, 1.5, "abc"]) refused({ estimateMinutes }, "estimateMinutes", "invalid");
    refused({ executionType: "automated" }, "automation", "automation-link-required");
    refused({ automation: { specFile: "a", testTitle: " " } }, "automation", "automation-link-required");
    refused({ automation: { ...link, commit: "xyz1234" } }, "automation", "invalid");
    refused({ automation: { ...link, forVersion: 2 } }, "automation", "invalid");
    refused({ automation: { ...link, forVersion: 1.5 } }, "automation", "invalid");
    const made = createCase(db, project.id, { key: "A01", title: "A", testData: ["a", " ", "b"], estimateMinutes: 1440, executionType: "automated", automation: link });
    assert.deepEqual([made.testData, made.estimateMinutes, made.executionType], [["a", "b"], 1440, "automated"]);
    assert.throws(() => updateCase(db, made.id, { automation: null }), { field: "automation", code: "automation-link-required" });
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("caseDefaults fills an old snapshot", () => {
  assert.deepEqual(caseDefaults({ steps: [{ action: "a", expected: "b" }] }), {
    objective: "",
    testData: [],
    postconditions: [],
    riskKeys: [],
    executionType: "manual",
    estimateMinutes: null,
    steps: [{ number: 1, action: "a", expected: "b", data: "" }],
  });
});

test("an old row read through a database without the v2 columns gets the defaults", async () => {
  const { base, db, project } = await setup();
  try {
    const item = createCase(db, project.id, { key: "A01", title: "A" });
    for (const column of ["objective", "test_data", "postconditions", "risk_keys", "execution_type", "estimate_minutes", "automation"])
      db.exec(`ALTER TABLE cases DROP COLUMN ${column}`);
    const read = getCase(db, item.id);
    assert.deepEqual([read.objective, read.testData, read.executionType, read.estimateMinutes, read.automation], ["", [], "manual", null, null]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
