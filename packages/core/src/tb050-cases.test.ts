// TB-050 slice a, acceptance tests for the data half of criteria 1-15, 17, 18 and 29 (ADR 0028, 0029). The unit tests of the
// code are in case-template.test.ts; here each test names its criterion. The HTTP half is apps/server/src/tb050-cases.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { caseVersions, createCase, createCycle, createProject, cycleItems, getCase, InputError, listAudit, listCases, openDb, prepareDataDir, updateCase } from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-tb050-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}

const step = { action: "Open the page", expected: "It loads" };
const three = [
  { action: "One", expected: "1 done" },
  { action: "Two", expected: "2 done" },
  { action: "Three", expected: "3 done" },
];
const link = { specFile: "e2e/login.spec.ts", testTitle: "LOGIN-01 signs in", commit: "abc1234", forVersion: 1 };
const FULL = {
  objective: "Prove that a locked user cannot sign in.",
  testData: ["user: locked.user", "password: stored in the vault"],
  postconditions: ["The account stays locked"],
  riskKeys: ["RISK-7"],
  executionType: "automation_candidate",
  estimateMinutes: 15,
};

/** The InputError a call throws, as [field, code]. */
function refusal(run: () => unknown): [string, string] {
  try {
    run();
  } catch (error) {
    if (error instanceof InputError) return [error.field, error.code];
    throw error;
  }
  assert.fail("the call was accepted");
}

const rowsOf = (db: ReturnType<typeof openDb>, sql: string, ...values: string[]) => db.prepare(sql).all(...values).map((row) => ({ ...row }));
const auditOf = (db: ReturnType<typeof openDb>, action: string) => listAudit(db, 100).filter((entry) => entry.action === action);

test("AC1: a case with only today's fields reads back with the new fields at their defaults", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T01", title: "Old shape", steps: [step] });
    for (const read of [made, getCase(db, made.id), listCases(db, project.id)[0]!]) {
      assert.equal(read.objective, "");
      assert.deepEqual(read.testData, []);
      assert.deepEqual(read.postconditions, []);
      assert.deepEqual(read.riskKeys, []);
      assert.equal(read.automation, null);
      assert.equal(read.executionType, "manual");
      assert.equal(read.estimateMinutes, null);
    }
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC2: a case with every new field valid reads back with each value unchanged", async () => {
  const { base, db, project } = await setup();
  try {
    const steps = [{ action: "Type the name", expected: "It is accepted", data: "locked.user" }, step];
    const made = createCase(db, project.id, { key: "T02", title: "Full", steps, ...FULL, automation: link });
    const read = getCase(db, made.id);
    assert.equal(read.objective, FULL.objective);
    assert.deepEqual(read.testData, FULL.testData);
    assert.deepEqual(read.postconditions, FULL.postconditions);
    assert.deepEqual(read.riskKeys, FULL.riskKeys);
    assert.equal(read.executionType, "automation_candidate");
    assert.equal(read.estimateMinutes, 15);
    assert.deepEqual(read.automation, link);
    assert.equal(read.steps[0]!.data, "locked.user");
    assert.deepEqual(listCases(db, project.id)[0]!.automation, link);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC2: automation without commit or forVersion reads back with commit null and forVersion the version it was saved at", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T02", title: "Link", executionType: "automated", automation: { specFile: "a.spec.ts", testTitle: "T02 x" } });
    assert.deepEqual(made.automation, { specFile: "a.spec.ts", testTitle: "T02 x", commit: null, forVersion: 1 });
    const edited = updateCase(db, made.id, { title: "Link, edited" });
    assert.equal(edited.version, 2);
    assert.equal(edited.automation!.forVersion, 1, "a later edit leaves the link pinned to the version it was written for");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC3: objective over 1000 characters is refused naming objective; 1000 is accepted and keeps its line breaks", async () => {
  const { base, db, project } = await setup();
  try {
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T03", title: "x", objective: "o".repeat(1001) })), ["objective", "too-long"]);
    const kept = createCase(db, project.id, { key: "T03", title: "x", objective: "line one\nline two" + "o".repeat(1000 - 17) });
    assert.equal(kept.objective.length, 1000);
    assert.match(kept.objective, /^line one\nline two/);
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T04", title: "x", objective: "a\u0000b" })), ["objective", "invalid"]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC4: testData, postconditions and riskKeys over their count or item limit are refused naming that field", async () => {
  const { base, db, project } = await setup();
  try {
    const make = (extra: Record<string, unknown>) => () => createCase(db, project.id, { key: "T04", title: "x", ...extra });
    assert.deepEqual(refusal(make({ testData: Array.from({ length: 101 }, (_, n) => "d" + n) })), ["testData", "invalid"]);
    assert.deepEqual(refusal(make({ postconditions: Array.from({ length: 101 }, (_, n) => "p" + n) })), ["postconditions", "invalid"]);
    assert.deepEqual(refusal(make({ riskKeys: Array.from({ length: 51 }, (_, n) => "R-" + n) })), ["riskKeys", "invalid"]);
    assert.deepEqual(refusal(make({ testData: "not a list" })), ["testData", "invalid"]);
    assert.deepEqual(refusal(make({ testData: ["d".repeat(2001)] })), ["testData", "too-long"]);
    assert.deepEqual(refusal(make({ postconditions: ["p".repeat(2001)] })), ["postconditions", "too-long"]);
    assert.deepEqual(refusal(make({ riskKeys: ["R".repeat(61)] })), ["riskKeys", "too-long"]);
    // The limits themselves are accepted; empty items are dropped.
    const edge = make({ testData: [...Array.from({ length: 99 }, (_, n) => "d" + n), "d".repeat(2000)], postconditions: Array.from({ length: 100 }, (_, n) => "p" + n), riskKeys: Array.from({ length: 50 }, (_, n) => "R" + n) })();
    assert.equal(edge.testData.length, 100);
    assert.equal(edge.postconditions.length, 100);
    assert.equal(edge.riskKeys.length, 50);
    assert.deepEqual(createCase(db, project.id, { key: "T05", title: "x", testData: ["a", "  ", "", "b"] }).testData, ["a", "b"], "empty items are dropped");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC5: a step data over 2000 characters is refused naming steps; 2000 is accepted", async () => {
  const { base, db, project } = await setup();
  try {
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T05", title: "x", steps: [{ ...step, data: "d".repeat(2001) }] })), ["steps", "too-long"]);
    const edge = createCase(db, project.id, { key: "T05", title: "x", steps: [{ ...step, data: "d".repeat(2000) }] });
    assert.equal(edge.steps[0]!.data!.length, 2000);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC6: an executionType outside the list is refused naming executionType; each of the three is accepted", async () => {
  const { base, db, project } = await setup();
  try {
    for (const bad of ["bogus", "Manual", "", 1]) assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T06", title: "x", executionType: bad })), ["executionType", "invalid"], String(bad));
    createCase(db, project.id, { key: "T06", title: "x", executionType: "manual" });
    createCase(db, project.id, { key: "T07", title: "x", executionType: "automation_candidate" });
    createCase(db, project.id, { key: "T08", title: "x", executionType: "automated", automation: link });
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC7: estimateMinutes of 0, 1441, 1.5 or a string is refused naming estimateMinutes; 1, 1440 and null are accepted", async () => {
  const { base, db, project } = await setup();
  try {
    for (const bad of [0, 1441, 1.5, "abc", "15", -3, NaN, true]) assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T07", title: "x", estimateMinutes: bad })), ["estimateMinutes", "invalid"], String(bad));
    assert.equal(createCase(db, project.id, { key: "T07", title: "x", estimateMinutes: 1 }).estimateMinutes, 1);
    assert.equal(createCase(db, project.id, { key: "T08", title: "x", estimateMinutes: 1440 }).estimateMinutes, 1440);
    assert.equal(createCase(db, project.id, { key: "T09", title: "x", estimateMinutes: null }).estimateMinutes, null);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC8: executionType automated without a spec file and test title is refused with automation-link-required, on create and on update", async () => {
  const { base, db, project } = await setup();
  try {
    const code = ["automation", "automation-link-required"];
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T08", title: "x", executionType: "automated" })), code);
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T08", title: "x", executionType: "automated", automation: null })), code);
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T08", title: "x", executionType: "automated", automation: { specFile: "a.spec.ts", testTitle: "" } })), code);
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T08", title: "x", executionType: "automated", automation: { specFile: "", testTitle: "T08 x" } })), code);
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T08", title: "x", automation: { specFile: "", testTitle: "" } })), code, "a link needs both names even when the type is manual");
    assert.equal(listCases(db, project.id).length, 0, "nothing was saved");
    const made = createCase(db, project.id, { key: "T08", title: "x" });
    assert.deepEqual(refusal(() => updateCase(db, made.id, { executionType: "automated" })), code);
    assert.equal(getCase(db, made.id).version, 1);
    // A case already linked can become automated; removing the link of an automated case is refused.
    const linked = updateCase(db, made.id, { executionType: "automated", automation: link });
    assert.equal(linked.executionType, "automated");
    assert.deepEqual(refusal(() => updateCase(db, made.id, { automation: null })), code);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC9: an automation commit that is not 7 to 40 hex characters is refused naming automation; null and empty are accepted", async () => {
  const { base, db, project } = await setup();
  try {
    const make = (commit: unknown, key = "T09") => () => createCase(db, project.id, { key, title: "x", automation: { specFile: "a.spec.ts", testTitle: "T09 x", commit } });
    for (const bad of ["abc123", "a".repeat(41), "xyz1234", "abc 1234", 1234567]) assert.deepEqual(refusal(make(bad)), ["automation", "invalid"], String(bad));
    assert.equal(make("abc1234", "A01")().automation!.commit, "abc1234");
    assert.equal(make("A".repeat(40), "A02")().automation!.commit, "A".repeat(40));
    assert.equal(make(null, "A03")().automation!.commit, null);
    assert.equal(make("", "A04")().automation!.commit, null);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC9: spec file and test title over 300 characters are refused naming automation", async () => {
  const { base, db, project } = await setup();
  try {
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T09", title: "x", automation: { specFile: "s".repeat(301), testTitle: "T09" } })), ["automation", "too-long"]);
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T09", title: "x", automation: { specFile: "a.spec.ts", testTitle: "t".repeat(301) } })), ["automation", "too-long"]);
    createCase(db, project.id, { key: "T09", title: "x", automation: { specFile: "s".repeat(300), testTitle: "t".repeat(300) } });
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC10: an automation forVersion above the case's version is refused naming automation; the version after this save counts", async () => {
  const { base, db, project } = await setup();
  try {
    const at = (forVersion: unknown) => ({ specFile: "a.spec.ts", testTitle: "T10 x", forVersion });
    assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T10", title: "x", automation: at(2) })), ["automation", "invalid"]);
    for (const bad of [0, -1, 1.5, "1"]) assert.deepEqual(refusal(() => createCase(db, project.id, { key: "T10", title: "x", automation: at(bad) })), ["automation", "invalid"], String(bad));
    const made = createCase(db, project.id, { key: "T10", title: "x", automation: at(1) });
    // Link-only change: no new version, so 2 is still above it.
    assert.deepEqual(refusal(() => updateCase(db, made.id, { automation: at(2) })), ["automation", "invalid"]);
    // A change that makes version 2 in the same save may name version 2.
    const both = updateCase(db, made.id, { title: "x, edited", automation: at(2) });
    assert.equal(both.version, 2);
    assert.equal(both.automation!.forVersion, 2);
    assert.deepEqual(refusal(() => updateCase(db, made.id, { title: "x, again", automation: at(4) })), ["automation", "invalid"]);
    assert.equal(getCase(db, made.id).version, 2, "the refused save left no version");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC11: a PATCH of only the title keeps every new field", async () => {
  const { base, db, project } = await setup();
  try {
    const steps = [{ ...step, data: "locked.user" }];
    const made = createCase(db, project.id, { key: "T11", title: "Before", steps, ...FULL, automation: link });
    const edited = updateCase(db, made.id, { title: "After" });
    assert.equal(edited.title, "After");
    assert.equal(edited.version, 2);
    const { title: _t, version: _v, updatedAt: _u, steps: editedSteps, ...rest } = edited;
    const { title: _t2, version: _v2, updatedAt: _u2, steps: madeSteps, ...before } = made;
    assert.deepEqual(rest, before);
    assert.deepEqual(editedSteps, madeSteps);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC12: a case of 3 steps reads with the numbers 1, 2, 3, on the row, in the list and in every version", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T12", title: "x", steps: three });
    for (const steps of [made.steps, getCase(db, made.id).steps, listCases(db, project.id)[0]!.steps, caseVersions(db, made.id)[0]!.steps])
      assert.deepEqual(steps.map((item) => [item.number, item.action]), [[1, "One"], [2, "Two"], [3, "Three"]]);
    // The number is read, never stored: a sent number is ignored.
    const lie = createCase(db, project.id, { key: "T13", title: "x", steps: [{ ...step, number: 9 }, { ...step, number: 9 }] });
    assert.deepEqual(lie.steps.map((item) => item.number), [1, 2]);
    assert.ok(rowsOf(db, "SELECT steps FROM cases WHERE id = ?", lie.id).every((row) => !String(row.steps).includes("number")), "number is not stored");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC13: moving step 3 to first place numbers the response by the new order and makes version 2", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T13", title: "x", steps: three });
    const [a, b, c] = three;
    const moved = updateCase(db, made.id, { steps: [c, a, b] });
    assert.equal(moved.version, 2);
    assert.deepEqual(moved.steps.map((item) => [item.number, item.action]), [[1, "Three"], [2, "One"], [3, "Two"]]);
    // Version 1 never changes: its numbers are still the old ones.
    const versions = caseVersions(db, made.id);
    assert.deepEqual(versions.find((v) => v.version === 1)!.steps.map((item) => [item.number, item.action]), [[1, "One"], [2, "Two"], [3, "Three"]]);
    assert.deepEqual(versions.find((v) => v.version === 2)!.steps.map((item) => [item.number, item.action]), [[1, "Three"], [2, "One"], [3, "Two"]]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC14: a change to each versioned new field raises the version by 1 and that snapshot holds the new value", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T14", title: "x", steps: [{ ...step, data: "old" }], ...FULL });
    const changes: Array<[string, Record<string, unknown>, (v: Record<string, any>) => unknown, unknown]> = [
      ["objective", { objective: "A new objective" }, (v) => v.objective, "A new objective"],
      ["testData", { testData: ["new line"] }, (v) => v.testData, ["new line"]],
      ["step data", { steps: [{ ...step, data: "new" }] }, (v) => v.steps[0].data, "new"],
      ["postconditions", { postconditions: ["Cleaned up"] }, (v) => v.postconditions, ["Cleaned up"]],
      ["riskKeys", { riskKeys: ["RISK-8"] }, (v) => v.riskKeys, ["RISK-8"]],
      ["executionType", { executionType: "manual" }, (v) => v.executionType, "manual"],
      ["estimateMinutes", { estimateMinutes: 45 }, (v) => v.estimateMinutes, 45],
    ];
    let version = made.version;
    for (const [name, input, read, wanted] of changes) {
      const next = updateCase(db, made.id, input);
      assert.equal(next.version, version + 1, name);
      version = next.version;
      const snapshot = caseVersions(db, made.id).find((item) => item.version === version)!;
      assert.deepEqual(read(snapshot), wanted, name + " in the snapshot");
      assert.deepEqual(read(next), wanted, name + " on the case");
    }
    assert.equal(auditOf(db, "case.update").length, changes.length);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC15: a change to only the automation link keeps version and updatedAt, writes no snapshot and audits case.automation", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T15", title: "x", steps: [step] });
    const versionRows = () => rowsOf(db, "SELECT version, data, created_at, author FROM case_versions WHERE case_id = ?", made.id);
    const before = versionRows();
    const stamped = db.prepare("SELECT updated_at, updated_by FROM cases WHERE id = ?").get(made.id);
    const linked = updateCase(db, made.id, { automation: link });
    assert.equal(linked.version, 1);
    assert.equal(linked.updatedAt, made.updatedAt);
    assert.deepEqual(linked.automation, link);
    assert.deepEqual(versionRows(), before, "no case_versions row written");
    assert.deepEqual({ ...(db.prepare("SELECT updated_at, updated_by FROM cases WHERE id = ?").get(made.id) as object) }, { ...(stamped as object) });
    const [entry] = auditOf(db, "case.automation");
    assert.equal(entry!.target, made.id);
    assert.deepEqual(entry!.detail, { projectId: project.id, key: "T15", version: 1, linked: true });
    assert.equal(auditOf(db, "case.update").length, 0);
    // Clearing the link is a link-only change too.
    const cleared = updateCase(db, made.id, { automation: null });
    assert.equal(cleared.version, 1);
    assert.equal(cleared.automation, null);
    assert.deepEqual(versionRows(), before);
    assert.deepEqual(auditOf(db, "case.automation")[0]!.detail, { projectId: project.id, key: "T15", version: 1, linked: false });
    // Sending the same link again is no change: no second audit entry.
    updateCase(db, made.id, { automation: link });
    const count = auditOf(db, "case.automation").length;
    updateCase(db, made.id, { automation: link });
    assert.equal(auditOf(db, "case.automation").length, count);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC15: a PATCH that changes the title and the link makes one version and writes both audit entries; snapshots never hold the link", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T15", title: "x" });
    const both = updateCase(db, made.id, { title: "y", automation: { ...link, forVersion: 2 } });
    assert.equal(both.version, 2);
    assert.equal(auditOf(db, "case.update").length, 1);
    assert.equal(auditOf(db, "case.automation").length, 1);
    for (const row of rowsOf(db, "SELECT data FROM case_versions WHERE case_id = ?", made.id)) assert.ok(!("automation" in JSON.parse(String(row.data))), "the stored snapshot has no automation");
    for (const version of caseVersions(db, made.id)) assert.ok(!("automation" in version), "caseVersions has no automation");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC17: a snapshot written before this release reads with the defaults and numbered steps; a cycle opened on it shows the same steps", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T17", title: "Old", steps: three });
    const cycle = createCycle(db, project.id, { name: "Before", caseIds: [made.id] });
    // Rewrite the stored snapshot to the exact v1 shape: no new keys at all.
    const row = db.prepare("SELECT data FROM case_versions WHERE case_id = ? AND version = 1").get(made.id) as { data: string };
    const old = JSON.parse(row.data) as Record<string, unknown>;
    for (const key of ["objective", "testData", "postconditions", "riskKeys", "executionType", "estimateMinutes", "automation"]) delete old[key];
    old.steps = three;
    db.prepare("UPDATE case_versions SET data = ? WHERE case_id = ? AND version = 1").run(JSON.stringify(old), made.id);
    const [version] = caseVersions(db, made.id);
    assert.equal(version!.objective, "");
    assert.deepEqual([version!.testData, version!.postconditions, version!.riskKeys], [[], [], []]);
    assert.equal(version!.executionType, "manual");
    assert.equal(version!.estimateMinutes, null);
    assert.deepEqual(version!.steps.map((item) => [item.number, item.action, item.data ?? ""]), [[1, "One", ""], [2, "Two", ""], [3, "Three", ""]]);
    const item = cycleItems(db, cycle.id)[0]!;
    assert.equal(item.case.objective, "");
    assert.deepEqual([item.case.testData, item.case.postconditions], [[], []]);
    assert.deepEqual(item.case.steps.map((entry) => [entry.number, entry.action, entry.expected]), [[1, "One", "1 done"], [2, "Two", "2 done"], [3, "Three", "3 done"]]);
    assert.ok(!("automation" in item.case), "a cycle item never carries the link");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC18: a PATCH that resends every field of an old case with its defaults makes no new version", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T18", title: "Old", steps: three, tags: ["a"], preconditions: ["p"] });
    const everything = { ...getCase(db, made.id) };
    assert.equal(updateCase(db, made.id, everything).version, 1, "the whole case sent back, numbers and nulls included");
    const defaults = { key: "T18", title: "Old", folder: "", category: "functional", priority: "medium", owner: "", preconditions: ["p"], tags: ["a"], status: "ready", requirementKeys: [], steps: three.map((item) => ({ ...item, data: "" })), objective: "", testData: [], postconditions: [], riskKeys: [], executionType: "manual", estimateMinutes: null, automation: null };
    assert.equal(updateCase(db, made.id, defaults).version, 1, "empty data on each step is the same as no data");
    assert.equal(caseVersions(db, made.id).length, 1);
    assert.equal(auditOf(db, "case.update").length, 0);
    assert.equal(auditOf(db, "case.automation").length, 0);
    // Padding and blank list items normalise away on both sides.
    assert.equal(updateCase(db, made.id, { testData: ["  ", ""], riskKeys: [" "] }).version, 1);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC29: listCases filters by executionType; an unknown value lists nothing; the other filters still work", async () => {
  const { base, db, project } = await setup();
  try {
    createCase(db, project.id, { key: "F01", title: "Manual one", tags: ["x"] });
    createCase(db, project.id, { key: "F02", title: "Candidate", executionType: "automation_candidate", tags: ["x"] });
    createCase(db, project.id, { key: "F03", title: "Candidate two", executionType: "automation_candidate" });
    createCase(db, project.id, { key: "F04", title: "Automated", executionType: "automated", automation: link });
    const keys = (filters: Parameters<typeof listCases>[2]) => listCases(db, project.id, filters).map((item) => item.key);
    assert.deepEqual(keys({ executionType: "automation_candidate" }), ["F02", "F03"]);
    assert.deepEqual(keys({ executionType: "manual" }), ["F01"]);
    assert.deepEqual(keys({ executionType: "automated" }), ["F04"]);
    assert.deepEqual(keys({ executionType: "bogus" }), []);
    assert.deepEqual(keys({ executionType: "automation_candidate", tag: "x" }), ["F02"]);
    assert.deepEqual(keys({}), ["F01", "F02", "F03", "F04"]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC30: a cycle item carries objective, test data, postconditions and numbered steps with data, from the pinned snapshot", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T30", title: "x", steps: [{ ...step, data: "locked.user" }, step], ...FULL, automation: link });
    const cycle = createCycle(db, project.id, { name: "Run", caseIds: [made.id] });
    updateCase(db, made.id, { objective: "Changed after the cycle was made", steps: [step] });
    const item = cycleItems(db, cycle.id)[0]!;
    assert.equal(item.caseVersion, 1);
    assert.equal(item.case.objective, FULL.objective);
    assert.deepEqual(item.case.testData, FULL.testData);
    assert.deepEqual(item.case.postconditions, FULL.postconditions);
    assert.deepEqual(item.case.steps.map((entry) => [entry.number, entry.data ?? ""]), [[1, "locked.user"], [2, ""]]);
    assert.ok(!("automation" in item.case));
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-050: the stored shape has no step number and no empty step data, and the snapshot has no automation", async () => {
  const { base, db, project } = await setup();
  try {
    const made = createCase(db, project.id, { key: "T99", title: "x", steps: [{ ...step, data: "d" }, { ...step, data: "" }, step], automation: link });
    const stored = JSON.parse(String((db.prepare("SELECT steps FROM cases WHERE id = ?").get(made.id) as { steps: string }).steps));
    assert.deepEqual(stored, [{ action: step.action, expected: step.expected, data: "d" }, { ...step }, { ...step }]);
    const snapshot = JSON.parse(String((db.prepare("SELECT data FROM case_versions WHERE case_id = ?").get(made.id) as { data: string }).data));
    assert.ok(!("automation" in snapshot));
    assert.deepEqual(snapshot.steps, stored);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
