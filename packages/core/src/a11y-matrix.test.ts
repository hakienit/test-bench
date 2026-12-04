import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  a11yDetail,
  a11yMatrix,
  a11yReportData,
  addA11yEvidence,
  checkA11yEvidence,
  ConflictError,
  createProject,
  deleteA11yEvidence,
  getA11yEvidence,
  InputError,
  NotFoundError,
  openDb,
  pinA11yTarget,
  prepareDataDir,
  saveA11yResult,
  withActor,
  type Db,
} from "./index.ts";

async function setup(work: (db: Db, projectId: string) => void | Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-a11y-matrix-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    await withActor({ kind: "local", id: null, name: "Ann" }, () => work(db, createProject(db, { name: "Shop" }).id));
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

const code = (field: string, value: string) => (error: unknown) => error instanceof InputError && error.field === field && error.code === value;
const conflict = (value: string) => (error: unknown) => error instanceof ConflictError && error.message === value;
const audits = (db: Db, action: string) => (db.prepare("SELECT detail FROM audit_log WHERE action = ?").all(action) as Array<{ detail: string }>).map((row) => JSON.parse(row.detail));

test("a project starts with no target; an unknown stored id reads as no target", () =>
  setup((db, projectId) => {
    const matrix = a11yMatrix(db, projectId);
    assert.equal(matrix.target, null);
    assert.deepEqual(matrix.rows, []);
    assert.deepEqual(Object.values(matrix.counts), [0, 0, 0, 0, 0]);
    assert.deepEqual(
      matrix.targets.map((target) => [target.id, target.criteria]),
      [
        ["wcag-2.1-aa", 50],
        ["wcag-2.2-aa", 55],
        ["en-301-549-3.2.1", 50],
        ["en-301-549-4.1.1", 55],
      ],
    );
    db.prepare("UPDATE projects SET a11y_target = 'wcag-9.9-aa' WHERE id = ?").run(projectId);
    assert.equal(a11yMatrix(db, projectId).target, null);
    assert.throws(() => a11yDetail(db, projectId, "1.1.1"), conflict("target-not-set"));
    assert.throws(() => a11yReportData(db, projectId), conflict("target-not-set"));
    assert.throws(() => a11yMatrix(db, "00000000-0000-0000-0000-000000000000"), NotFoundError);
  }));

test("pinning checks the catalogue, audits a change and writes nothing for the same target", () =>
  setup((db, projectId) => {
    for (const target of [undefined, 7, "wcag-9.9-aa"]) assert.throws(() => pinA11yTarget(db, projectId, { target }), code("target", "invalid"));
    assert.equal(a11yMatrix(db, projectId).target, null);
    const matrix = pinA11yTarget(db, projectId, { target: "wcag-2.2-aa" });
    assert.equal(matrix.rows.length, 55);
    assert.equal(matrix.counts["not evaluated"], 55);
    assert.ok(matrix.rows.every((row) => row.value === "not evaluated" && row.by === null && row.at === null));
    pinA11yTarget(db, projectId, { target: "wcag-2.2-aa" });
    assert.deepEqual(audits(db, "a11y.target"), [{ projectId, target: "wcag-2.2-aa" }]);
  }));

test("the newest record is current, every record stays in the history, and the table refuses an update", () =>
  setup((db, projectId) => {
    pinA11yTarget(db, projectId, { target: "wcag-2.1-aa" });
    saveA11yResult(db, projectId, { target: "wcag-2.1-aa", criterion: "1.1.1", value: "does not support", note: "Logo has no text" });
    const saved = saveA11yResult(db, projectId, { target: "wcag-2.1-aa", criterion: "1.1.1", value: "partially supports", note: " Icons\r\nmissing " });
    assert.deepEqual({ ...saved, at: undefined }, { criterion: "1.1.1", value: "partially supports", note: "Icons\nmissing", by: "Ann", at: undefined });
    const row = a11yMatrix(db, projectId).rows.find((item) => item.criterion === "1.1.1")!;
    assert.deepEqual([row.value, row.note, row.by, row.at], ["partially supports", "Icons\nmissing", "Ann", saved.at]);
    assert.equal(a11yMatrix(db, projectId).counts["partially supports"], 1);
    assert.deepEqual(
      a11yDetail(db, projectId, "1.1.1").history.map((item) => item.value),
      ["partially supports", "does not support"],
    );
    assert.throws(() => db.prepare("UPDATE a11y_results SET value = 'supports'").run(), /append-only/);
  }));

test("a save checks in the contract's order and stores nothing on a refusal", () =>
  setup((db, projectId) => {
    const save = (input: Record<string, unknown>) => () => saveA11yResult(db, projectId, { target: "wcag-2.1-aa", criterion: "1.1.1", value: "supports", ...input });
    assert.throws(save({}), conflict("target-not-set"));
    pinA11yTarget(db, projectId, { target: "wcag-2.1-aa" });
    assert.throws(save({ target: 1, criterion: "nope" }), code("target", "invalid"));
    assert.throws(save({ target: "wcag-2.2-aa", criterion: "nope" }), conflict("target-changed"));
    assert.throws(save({ criterion: "2.5.8", value: "nope" }), code("criterion", "invalid")); // 2.2 only
    assert.throws(save({ value: "passes", note: 3 }), code("value", "invalid"));
    assert.throws(save({ note: 3 }), code("note", "invalid"));
    assert.throws(save({ note: "x".repeat(2001) }), code("note", "invalid"));
    assert.throws(save({ note: "bad\u0007" }), code("note", "invalid"));
    assert.throws(save({ value: "does not support", note: "  " }), code("note", "note-required"));
    assert.throws(save({ value: "partially supports" }), code("note", "note-required"));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM a11y_results").get() as { n: number }).n, 0);
    save({ note: "x".repeat(2000) })();
    save({ value: "not applicable" })();
  }));

test("a re-pin keeps the old target's records unshown, and pinning it again shows them", () =>
  setup((db, projectId) => {
    pinA11yTarget(db, projectId, { target: "wcag-2.1-aa" });
    saveA11yResult(db, projectId, { target: "wcag-2.1-aa", criterion: "4.1.1", value: "supports" });
    const other = pinA11yTarget(db, projectId, { target: "en-301-549-3.2.1" });
    assert.equal(other.counts["not evaluated"], 50);
    assert.equal(other.rows[0]!.criterion, "9.1.1.1");
    const back = pinA11yTarget(db, projectId, { target: "wcag-2.1-aa" });
    assert.equal(back.rows.find((row) => row.criterion === "4.1.1")!.value, "supports");
  }));

test("evidence rows: the cap of 20 per criterion, the project check, the audit and the report names", () =>
  setup((db, projectId) => {
    assert.throws(() => checkA11yEvidence(db, projectId, "wcag-2.2-aa", "1.1.1"), conflict("target-not-set"));
    pinA11yTarget(db, projectId, { target: "wcag-2.2-aa" });
    assert.throws(() => checkA11yEvidence(db, projectId, null, "1.1.1"), code("target", "invalid"));
    assert.throws(() => checkA11yEvidence(db, projectId, "wcag-2.1-aa", "1.1.1"), conflict("target-changed"));
    assert.throws(() => checkA11yEvidence(db, projectId, "wcag-2.2-aa", "4.1.1"), code("criterion", "invalid"));
    const add = (n: number) =>
      addA11yEvidence(db, {
        id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
        projectId,
        target: "wcag-2.2-aa",
        criterion: "1.1.1",
        name: `shot-${n}.png`,
        type: "image/png",
        size: 10,
        sha256: "0".repeat(64),
        path: `evidence/a11y/${projectId}/x.png`,
        createdBy: null,
      });
    for (let n = 1; n <= 20; n++) add(n);
    assert.throws(() => checkA11yEvidence(db, projectId, "wcag-2.2-aa", "1.1.1"), code("file", "too-many-files"));
    assert.throws(() => add(21), code("file", "too-many-files"));
    db.prepare("DELETE FROM a11y_evidence WHERE id LIKE '%0020'").run();
    db.prepare("UPDATE a11y_evidence SET size = 50 * 1024 * 1024 / 19 + 1 WHERE criterion = '1.1.1'").run();
    assert.throws(() => add(20), code("file", "item-quota-exceeded"));
    db.prepare("UPDATE a11y_evidence SET size = 10 WHERE criterion = '1.1.1'").run();
    add(20);
    assert.equal(a11yMatrix(db, projectId).rows[0]!.evidence, 20);
    assert.deepEqual(a11yDetail(db, projectId, "1.1.1").evidence[0]!.name, "shot-1.png");
    assert.deepEqual(a11yReportData(db, projectId).rows[0]!.evidence.slice(0, 2), ["shot-1.png", "shot-2.png"]);
    assert.deepEqual(audits(db, "a11y.evidence")[0], { projectId, target: "wcag-2.2-aa", criterion: "1.1.1", name: "shot-1.png", size: 10 });

    const other = createProject(db, { name: "Other" }).id;
    const id = "00000000-0000-4000-8000-000000000001";
    assert.throws(() => getA11yEvidence(db, other, id), NotFoundError);
    assert.throws(() => deleteA11yEvidence(db, other, id), NotFoundError);
    assert.equal(deleteA11yEvidence(db, projectId, id).name, "shot-1.png");
    assert.deepEqual(audits(db, "a11y.evidence-delete"), [{ projectId, target: "wcag-2.2-aa", criterion: "1.1.1", name: "shot-1.png", size: 10 }]);
    assert.throws(() => getA11yEvidence(db, projectId, id), NotFoundError);
  }));

test("deleting the project removes its target, records and evidence rows", () =>
  setup(async (db, projectId) => {
    pinA11yTarget(db, projectId, { target: "wcag-2.1-aa" });
    saveA11yResult(db, projectId, { target: "wcag-2.1-aa", criterion: "1.1.1", value: "supports" });
    const { target, criterion } = checkA11yEvidence(db, projectId, "wcag-2.1-aa", "1.1.1");
    addA11yEvidence(db, { id: "00000000-0000-4000-8000-000000000001", projectId, target, criterion, name: "a.png", type: "image/png", size: 1, sha256: "0".repeat(64), path: "x", createdBy: null });
    db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    for (const table of ["a11y_results", "a11y_evidence"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
  }));
