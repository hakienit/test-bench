// TB-051b (ADR 0031/0032): a save stores who and when, appends history, checks the revision and links typed defect keys.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  ConflictError,
  createCase,
  createCycle,
  createProject,
  cycleItems,
  type Db,
  getCycleItem,
  InputError,
  listAudit,
  listDefects,
  NotFoundError,
  openDb,
  prepareDataDir,
  recordResults,
  updateCase,
} from "./index.ts";

let base: string;
let db: Db;
const ann = { executedBy: "ann", executedByName: "Ann K", mayLinkDefects: true };
const bob = { executedBy: "bob", executedByName: "Bob K", mayLinkDefects: false };

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-cycles-"));
  db = openDb(await prepareDataDir(join(base, "data")));
});

after(async () => {
  db.close();
  await rm(base, { recursive: true, force: true });
});

function cycleOf(...keys: string[]) {
  const project = createProject(db, { name: "P" + Math.random() });
  const cases = keys.map((key) => createCase(db, project.id, { key, title: key }));
  return { project, cases, cycle: createCycle(db, project.id, { name: "C", caseIds: cases.map((item) => item.id) }) };
}

test("a save stores executor, time, revision and a history row; the answer has counts and the saved items only", () => {
  const { cycle, cases } = cycleOf("A01", "A02");
  const first = recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed" }], ann);
  assert.deepEqual(first.counts, { untested: 1, passed: 0, failed: 1, blocked: 0, skipped: 0 });
  assert.ok(!("items" in first));
  assert.equal(first.saved.length, 1);
  const saved = first.saved[0]!;
  assert.deepEqual([saved.caseId, saved.status, saved.executedBy, saved.executedByName, saved.revision], [cases[0]!.id, "failed", "ann", "Ann K", 1]);
  assert.ok(saved.executedAt);
  assert.deepEqual(saved.history, [{ status: "failed", executedBy: "ann", executedByName: "Ann K", at: saved.executedAt }]);

  // Saved again: the newest entry comes first, the earlier one stays.
  const second = recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "passed", revision: 1 }], { ...ann, executedBy: "cy", executedByName: "cy" }).saved[0]!;
  assert.deepEqual([second.revision, second.executedBy], [2, "cy"]);
  assert.deepEqual(second.history.map((entry) => [entry.status, entry.executedBy]), [["passed", "cy"], ["failed", "ann"]]);
  const item = getCycleItem(db, cycle.id, cases[0]!.id);
  assert.deepEqual([item.executedByName, item.revision, item.history.length, item.case.key], ["cy", 2, 2, "A01"]);
  assert.deepEqual(cycleItems(db, cycle.id).map((row) => [row.executedBy, row.revision]), [["cy", 2], [null, 0]]);
});

test("a reset to untested clears executor and time and still records who reset it", () => {
  const { cycle, cases } = cycleOf("R01");
  recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "passed" }], ann);
  const reset = recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "untested" }], ann).saved[0]!;
  assert.deepEqual([reset.status, reset.executedAt, reset.executedBy, reset.executedByName, reset.revision], ["untested", null, null, null, 2]);
  assert.deepEqual(reset.history.map((entry) => [entry.status, entry.executedBy]), [["untested", "ann"], ["passed", "ann"]]);
});

test("the default executor is nobody: older callers keep working", () => {
  const { cycle, cases } = cycleOf("N01");
  const saved = recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "passed" }]).saved[0]!;
  assert.deepEqual([saved.executedBy, saved.executedByName, saved.history.length], [null, null, 1]);
});

test("a stale revision fails the whole request with conflict and stores nothing; without revision there is no check", () => {
  const { cycle, cases } = cycleOf("V01", "V02");
  recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "passed" }], ann);
  assert.throws(
    () => recordResults(db, cycle.id, [{ caseId: cases[1]!.id, status: "failed", revision: 0 }, { caseId: cases[0]!.id, status: "failed", revision: 0 }], bob),
    (error) => error instanceof ConflictError && error.message === "conflict",
  );
  assert.deepEqual(cycleItems(db, cycle.id).map((item) => [item.status, item.revision]), [["passed", 1], ["untested", 0]]);
  assert.equal(getCycleItem(db, cycle.id, cases[1]!.id).history.length, 0);
  assert.equal(recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed" }], bob).saved[0]!.revision, 2);
  for (const revision of [-1, 1.5, "1", true])
    assert.throws(() => recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed", revision }], bob), (error) => error instanceof InputError && error.field === "revision" && error.code === "invalid");
});

test("a typed defect key becomes one defect of the pinned case key; clearing keeps it; a long key stores nothing", () => {
  const { project, cycle, cases } = cycleOf("D01");
  updateCase(db, cases[0]!.id, { key: "D01-RENAMED" });
  recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed", defectKey: "BUG-12" }], ann);
  recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed", defectKey: "BUG-12" }], ann);
  const defects = listDefects(db, project.id);
  assert.deepEqual(defects.map((defect) => [defect.key, defect.caseKey, defect.title, defect.url]), [["BUG-12", "D01", "BUG-12", null]]);
  assert.equal(listAudit(db, 500).filter((entry) => entry.action === "defect.link" && entry.target === defects[0]!.id).length, 1);
  const cleared = recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed", defectKey: "" }], ann).saved[0]!;
  assert.equal(cleared.defectKey, null);
  assert.equal(listDefects(db, project.id).length, 1);
  assert.throws(
    () => recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed", defectKey: "X".repeat(61) }], ann),
    (error) => error instanceof InputError && error.field === "defectKey" && error.code === "too-long",
  );
  assert.equal(getCycleItem(db, cycle.id, cases[0]!.id).revision, 3);
});

test("without defects.write only a new key is refused (nothing stored); the stored key and clearing it are saved", () => {
  const { project, cycle, cases } = cycleOf("F01", "F02");
  recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed", defectKey: "BUG-1" }], ann);
  assert.throws(
    () => recordResults(db, cycle.id, [{ caseId: cases[1]!.id, status: "passed" }, { caseId: cases[0]!.id, status: "failed", defectKey: "BUG-2" }], bob),
    (error) => error instanceof InputError && error.field === "defectKey" && error.code === "forbidden",
  );
  assert.deepEqual(cycleItems(db, cycle.id).map((item) => [item.status, item.defectKey, item.revision]), [["failed", "BUG-1", 1], ["untested", null, 0]]);
  assert.equal(recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "failed", defectKey: "BUG-1" }], bob).saved[0]!.executedBy, "bob");
  assert.equal(recordResults(db, cycle.id, [{ caseId: cases[0]!.id, status: "passed", defectKey: null }], bob).saved[0]!.defectKey, null);
  assert.deepEqual(listDefects(db, project.id).map((defect) => defect.key), ["BUG-1"]);
});

test("getCycleItem: a case outside the cycle is not found", () => {
  const { cycle } = cycleOf("G01");
  const { cases } = cycleOf("G02");
  assert.throws(() => getCycleItem(db, cycle.id, cases[0]!.id), NotFoundError);
});

test("a request naming one item twice is refused and stores nothing", () => {
  const { cycle, cases } = cycleOf("T01", "T02");
  assert.throws(
    () => recordResults(db, cycle.id, [{ caseId: cases[1]!.id, status: "passed" }, { caseId: cases[0]!.id, status: "passed" }, { caseId: cases[0]!.id, status: "failed" }], ann),
    (error) => error instanceof InputError && error.field === "results" && error.code === "invalid",
  );
  assert.deepEqual(cycleItems(db, cycle.id).map((item) => [item.status, item.revision]), [["untested", 0], ["untested", 0]]);
});

test("an item with 10,000 history rows reads its newest 50 through the index", () => {
  const { cycle, cases } = cycleOf("H01");
  const caseId = cases[0]!.id;
  const insert = db.prepare("INSERT INTO cycle_item_history (cycle_id, case_id, status, executed_by, executed_by_name, at) VALUES (?, ?, 'passed', ?, ?, ?)");
  db.exec("BEGIN");
  for (let n = 0; n < 10_000; n++) insert.run(cycle.id, caseId, "u" + n, "U" + n, new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString());
  db.exec("COMMIT");
  const item = getCycleItem(db, cycle.id, caseId);
  assert.equal(item.history.length, 50);
  assert.deepEqual([item.history[0]!.executedBy, item.history[49]!.executedBy], ["u9999", "u9950"]);
  const saved = recordResults(db, cycle.id, [{ caseId, status: "failed" }], ann).saved[0]!;
  assert.deepEqual([saved.history.length, saved.history[0]!.executedBy, saved.history[1]!.executedBy], [50, "ann", "u9999"]);
  const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT status FROM cycle_item_history WHERE cycle_id = ? AND case_id = ? ORDER BY id DESC LIMIT 50").all(cycle.id, caseId) as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join("\n");
  assert.match(plan, /SEARCH cycle_item_history USING INDEX cycle_item_history_item \(cycle_id=\? AND case_id=\?\)/);
  assert.doesNotMatch(plan, /TEMP B-TREE/, "the index gives the order: no sort of all rows");
});
