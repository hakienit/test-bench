// TB-055b (ADR 0073), criteria 33-41, 60 and 61 directly on previewWorkbook and applyWorkbookPreview, with hand-built
// WorkbookRead objects (no file, no server). The classes are the plan's section 3 table, line by line; apply is section 4.
// A link row is made either by a real apply (the flow tests) or by hand (the table lines, which need an exact hash and
// version). Every project has a workbook source row first: workbook_links refers to workbook_sources, so a link write
// without one would fail on the foreign key, not on the rule under test. No sleeps; the 5,000-row timing is in `PERF:`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyWorkbookPreview,
  caseVersions,
  createCase,
  createProject,
  createRequirement,
  deleteCase,
  deleteProject,
  deleteRequirement,
  deleteWorkbookSource,
  getCase,
  listCases,
  type MappingField,
  openDb,
  prepareDataDir,
  previewWorkbook,
  searchAudit,
  setTesterName,
  setWorkbookPath,
  updateCase,
  type WorkbookRead,
  type WorkbookSource,
} from "./index.ts";

type Db = ReturnType<typeof openDb>;
type Preview = ReturnType<typeof previewWorkbook>;

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb055b-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Shop" });
  setWorkbookPath(db, project.id, "/x/team.xlsx");
  return { db, project, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

// Mapped: key, title, priority, steps, requirement keys, tags. Not mapped: folder, owner, status, objective ("Owner" is a
// column of the sheet all the same, so a test can map it later).
const MAPPING: Partial<Record<MappingField, string>> = { key: "ID", title: "Title", priority: "Prio", stepAction: "Steps", stepExpected: "Expected", requirementKeys: "Reqs", tags: "Tags" };
const HEADER = ["ID", "Title", "Prio", "Owner", "Steps", "Expected", "Reqs", "Tags"];

const source = (over: Partial<WorkbookSource> = {}): WorkbookSource => ({
  path: "/x/team.xlsx",
  fileName: "team.xlsx",
  sheet: "Cases",
  headerRow: 1,
  layout: "one-cell",
  mapping: MAPPING,
  values: {},
  updatedAt: "",
  ...over,
});

function read(rows: Array<Record<string, string>>, extra: Partial<WorkbookRead> = {}): WorkbookRead {
  return {
    sheets: ["Cases"],
    header: HEADER,
    columns: HEADER.map((_, index) => index),
    rows: rows.map((row, index) => ({ row: index + 2, cells: HEADER.map((name) => row[name] ?? "") })),
    warnings: [],
    ...extra,
  };
}
const row = (key: string, over: Record<string, string> = {}) => ({ ID: key, Title: "Title " + key, Prio: "medium", ...over });

const check = (db: Db, id: string, rows: Array<Record<string, string>>, over: Partial<WorkbookSource> = {}, extra: Partial<WorkbookRead> = {}): Preview =>
  previewWorkbook(db, id, source(over), read(rows, extra));
const apply = (db: Db, id: string, preview: Preview, fileName = "team.xlsx") => applyWorkbookPreview(db, id, preview.record, fileName);
const classes = (preview: Preview) => Object.fromEntries(preview.rows.map((item) => [item.key, item.class]));
const relinks = (preview: Preview) => Object.fromEntries(preview.record.rows.map((item) => [item.key, item.relink]));
const found = (db: Db, id: string, key: string) => listCases(db, id).find((item) => item.key === key)!;
const rowsOf = (db: Db, sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as Array<Record<string, unknown>>).map((item) => ({ ...item }));
const count = (db: Db, sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { n: number }).n;
const links = (db: Db, id: string) => rowsOf(db, "SELECT case_id, hash, version FROM workbook_links WHERE project_id = ? ORDER BY case_id", id);
const linkOf = (db: Db, caseId: string) => rowsOf(db, "SELECT hash, version FROM workbook_links WHERE case_id = ?", caseId)[0];
const hashOf = (preview: Preview, key: string) => preview.record.rows.find((item) => item.key === key)!.hash!;
const versions = (db: Db, id: string) => Object.fromEntries(listCases(db, id).map((item) => [item.key, item.version]));
const writeLink = (db: Db, caseId: string, id: string, hash: string, version: number) =>
  db.prepare("INSERT INTO workbook_links (case_id, project_id, hash, version, applied_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (case_id) DO UPDATE SET hash = excluded.hash, version = excluded.version").run(caseId, id, hash, version, "2026-12-01T00:00:00.000Z");
/** Applies the rows as they are: every key becomes a case linked at version 1. */
function applied(db: Db, id: string, rows: Array<Record<string, string>>, over: Partial<WorkbookSource> = {}) {
  const preview = check(db, id, rows, over);
  const result = apply(db, id, preview);
  return { preview, result };
}
/** Everything that apply may write, to prove that a preview or a refused apply wrote nothing. */
const snapshot = (db: Db, id: string) =>
  JSON.stringify([
    rowsOf(db, "SELECT * FROM cases WHERE project_id = ? ORDER BY id", id),
    rowsOf(db, "SELECT v.* FROM case_versions v JOIN cases c ON c.id = v.case_id WHERE c.project_id = ? ORDER BY v.case_id, v.version", id),
    rowsOf(db, "SELECT * FROM workbook_links WHERE project_id = ? ORDER BY case_id", id),
    rowsOf(db, "SELECT * FROM workbook_sources WHERE project_id = ?", id),
    rowsOf(db, "SELECT action, target, detail FROM audit_log ORDER BY id"),
  ]);

// ---------- apply: new and changed rows, author, source (criteria 33, 34) ----------

test("TB-055b AC33, AC34: a new row becomes a case with source import, version 1, the tester name as author and a link to its row", async () => {
  const { db, project, close } = await setup();
  setTesterName(db, "Ana");
  const preview = check(db, project.id, [row("A01", { Title: "Sign in", Prio: "high", Steps: "open\nclick", Expected: "ok\ndone", Tags: "x;y" })]);
  assert.equal(classes(preview).A01, "new");
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 1, updated: 0, linked: 0, skipped: 0, rows: [] });
  const made = found(db, project.id, "A01");
  assert.deepEqual([made.source, made.version, made.updatedBy, made.title, made.priority, made.tags], ["import", 1, "Ana", "Sign in", "high", ["x", "y"]]);
  assert.deepEqual(made.steps.map((step) => [step.action, step.expected]), [["open", "ok"], ["click", "done"]]);
  assert.equal(caseVersions(db, made.id)[0]!.author, "Ana", "the version's author");
  assert.deepEqual(links(db, project.id), [{ case_id: made.id, hash: hashOf(preview, "A01"), version: 1 }]);
  await close();
});

test("TB-055b AC34 (Q13): with no tester name the author is empty and the apply goes through", async () => {
  const { db, project, close } = await setup();
  db.prepare("DELETE FROM meta WHERE key = 'tester_name'").run();
  const { result } = applied(db, project.id, [row("A01")]);
  assert.equal(result.created, 1);
  const made = found(db, project.id, "A01");
  assert.equal(made.updatedBy, "");
  assert.equal(caseVersions(db, made.id)[0]!.author, "");
  await close();
});

test("TB-055b AC33, AC34: a changed row is the case's next version with the workbook's content and the tester name; no other case is written", async () => {
  const { db, project, close } = await setup();
  setTesterName(db, "Ana");
  applied(db, project.id, [row("A01"), row("A02"), row("A03")]);
  createCase(db, project.id, { key: "H01", title: "By hand" });
  const before = versions(db, project.id);
  const other = found(db, project.id, "A03");
  const otherUpdated = other.updatedAt;
  setTesterName(db, "Bob");
  const preview = check(db, project.id, [row("A01", { Title: "Renamed", Prio: "high" }), row("A02"), row("A03")]);
  assert.deepEqual(classes(preview), { A01: "changed", A02: "unchanged", A03: "unchanged" }, "H01 is by hand: never missing");
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 0, updated: 1, linked: 0, skipped: 0, rows: [] });
  const after = found(db, project.id, "A01");
  assert.deepEqual([after.version, after.title, after.priority, after.updatedBy, after.source], [2, "Renamed", "high", "Bob", "import"]);
  assert.equal(caseVersions(db, after.id)[0]!.author, "Bob");
  assert.deepEqual(versions(db, project.id), { ...before, A01: 2 }, "no other version moves");
  assert.equal(found(db, project.id, "A03").updatedAt, otherUpdated, "an untouched case is not written");
  assert.deepEqual(linkOf(db, after.id), { hash: hashOf(preview, "A01"), version: 2 }, "the link follows the new version");
  await close();
});

test("TB-055b AC33: a changed apply sends only the mapped fields: unmapped fields (folder, owner, status, objective) keep the case's values", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const before = found(db, project.id, "A01");
  // Edit unmapped fields in place without moving the link: write them through SQL, so the version stays 1.
  db.prepare("UPDATE cases SET folder = 'Auth', owner = 'zed', status = 'draft', objective = 'Why' WHERE id = ?").run(before.id);
  const preview = check(db, project.id, [row("A01", { Title: "Renamed" })]);
  assert.equal(classes(preview).A01, "changed");
  assert.equal(apply(db, project.id, preview).updated, 1);
  const after = found(db, project.id, "A01");
  assert.deepEqual([after.title, after.folder, after.owner, after.status, after.objective, after.version], ["Renamed", "Auth", "zed", "draft", "Why", 2]);
  await close();
});

test("TB-055b AC33: a changed apply keeps a step's test data where the step at the same index has the same action and expected result", async () => {
  const { db, project, close } = await setup();
  const seeded = createCase(db, project.id, { key: "A01", title: "T", steps: [{ action: "a1", expected: "e1", data: "d1" }, { action: "a2", expected: "e2", data: "d2" }, { action: "a3", expected: "e3", data: "d3" }] });
  assert.deepEqual(seeded.steps.map((step) => step.data), ["d1", "d2", "d3"], "seed check: the steps hold data");
  // Link the case to the row it matches first, so that the next row is `changed`.
  const same = check(db, project.id, [row("A01", { Title: "T", Prio: "medium", Steps: "a1\na2\na3", Expected: "e1\ne2\ne3" })]);
  assert.equal(classes(same).A01, "unchanged");
  assert.equal(apply(db, project.id, same).linked, 1);
  const preview = check(db, project.id, [row("A01", { Title: "T", Steps: "a1\nchanged\na3", Expected: "e1\ne2\ne3" })]);
  assert.equal(classes(preview).A01, "changed");
  apply(db, project.id, preview);
  assert.deepEqual(
    found(db, project.id, "A01").steps.map((step) => [step.action, step.expected, step.data]),
    [["a1", "e1", "d1"], ["changed", "e2", ""], ["a3", "e3", "d3"]],
    "data stays on the same index with the same text, and is dropped where the step changed",
  );
  await close();
});

test("TB-055b AC33: a changed row with no mapped steps leaves the case's steps and their data alone", async () => {
  const { db, project, close } = await setup();
  const mapping = { key: "ID", title: "Title" };
  const seeded = createCase(db, project.id, { key: "A01", title: "Old", steps: [{ action: "a", expected: "e", data: "d" }] });
  const first = check(db, project.id, [row("A01", { Title: "Old" })], { mapping });
  assert.equal(apply(db, project.id, first).linked, 1);
  const preview = check(db, project.id, [row("A01", { Title: "New" })], { mapping });
  assert.equal(classes(preview).A01, "changed");
  apply(db, project.id, preview);
  const after = getCase(db, seeded.id);
  assert.deepEqual([after.title, after.version, after.steps.map((step) => [step.action, step.expected, step.data])], ["New", 2, [["a", "e", "d"]]]);
  await close();
});

// ---------- the three-way classes, line by line (plan section 3) ----------

test("TB-055b section 3, line 1: no case with the key is `new`, and relink is false", async () => {
  const { db, project, close } = await setup();
  const preview = check(db, project.id, [row("A01")]);
  assert.deepEqual([classes(preview).A01, relinks(preview).A01, preview.counts.new], ["new", false, 1]);
  assert.deepEqual(preview.rows[0]!.differs, []);
  await close();
});

test("TB-055b section 3, line 2: equal content is `unchanged`; relink is true with no link, with another hash or with another version, and false when both match", async () => {
  const { db, project, close } = await setup();
  const keys = ["N01", "H01", "V01", "OK01"];
  const rows = keys.map((key) => row(key));
  for (const key of keys) createCase(db, project.id, { key, title: "Title " + key, priority: "medium" });
  const preview = check(db, project.id, rows);
  assert.deepEqual(Object.values(classes(preview)), ["unchanged", "unchanged", "unchanged", "unchanged"]);
  // N01: no link. H01: a link with another hash, same version. V01: the right hash, another version. OK01: both right.
  writeLink(db, found(db, project.id, "H01").id, project.id, "0".repeat(64), 1);
  writeLink(db, found(db, project.id, "V01").id, project.id, hashOf(preview, "V01"), 7);
  writeLink(db, found(db, project.id, "OK01").id, project.id, hashOf(preview, "OK01"), 1);
  const again = check(db, project.id, rows);
  assert.deepEqual(Object.values(classes(again)), ["unchanged", "unchanged", "unchanged", "unchanged"]);
  assert.deepEqual(relinks(again), { N01: true, H01: true, V01: true, OK01: false });
  await close();
});

test("TB-055b section 3, line 3: differing content with no link is `key-exists`, never relinked, with its differing fields", async () => {
  const { db, project, close } = await setup();
  createCase(db, project.id, { key: "A01", title: "Mine", priority: "low" });
  const preview = check(db, project.id, [row("A01", { Title: "Theirs", Prio: "high" })]);
  assert.deepEqual([classes(preview).A01, relinks(preview).A01], ["key-exists", false]);
  assert.deepEqual(preview.rows[0]!.differs, ["title", "priority"]);
  assert.equal(preview.counts["key-exists"], 1);
  await close();
});

test("TB-055b section 3, line 4: differing content, a link and the linked version is `changed`, with its differing fields", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const preview = check(db, project.id, [row("A01", { Title: "Renamed", Prio: "high" })]);
  assert.deepEqual([classes(preview).A01, relinks(preview).A01, preview.counts.changed], ["changed", false, 1]);
  assert.deepEqual(preview.rows[0]!.differs, ["title", "priority"]);
  assert.equal(preview.record.rows[0]!.caseVersion, 1);
  await close();
});

test("TB-055b section 3, line 5 (criterion 37): a case edited here with the row as at the last apply is `unchanged`, the edit stays, and relink is false so the link keeps the old version", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const mine = found(db, project.id, "A01");
  const linkBefore = linkOf(db, mine.id);
  updateCase(db, mine.id, { title: "Edited here" });
  const preview = check(db, project.id, [row("A01")]);
  assert.deepEqual([classes(preview).A01, relinks(preview).A01, preview.counts.unchanged, preview.counts["edited-here"]], ["unchanged", false, 1, 0]);
  assert.deepEqual(preview.rows[0]!.differs, ["title"], "the content still differs; the row is unchanged because the file is");
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.deepEqual([getCase(db, mine.id).title, getCase(db, mine.id).version], ["Edited here", 2], "the tester's edit stays");
  assert.deepEqual(linkOf(db, mine.id), linkBefore, "the link keeps hash and version 1");
  await close();
});

test("TB-055b section 3, line 6 (criterion 36): a case edited here whose row also changed is `edited-here` with its differing fields, listed on every later check, and apply leaves it", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const mine = found(db, project.id, "A01");
  updateCase(db, mine.id, { title: "Edited here" });
  const changedRow = row("A01", { Title: "Changed there", Prio: "high" });
  const preview = check(db, project.id, [changedRow]);
  assert.deepEqual([classes(preview).A01, relinks(preview).A01, preview.counts["edited-here"]], ["edited-here", false, 1]);
  assert.deepEqual(preview.rows[0]!.differs, ["title", "priority"]);
  const caseRow = () => JSON.stringify(rowsOf(db, "SELECT * FROM cases WHERE id = ?", mine.id));
  const before = caseRow();
  assert.deepEqual(apply(db, project.id, preview), { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] }, "not offered for writing, so not skipped");
  assert.equal(caseRow(), before, "the case row is as it was");
  assert.equal(getCase(db, mine.id).version, 2);
  for (let i = 0; i < 2; i++) assert.equal(classes(check(db, project.id, [changedRow])).A01, "edited-here", "still listed on a later check, and again after an apply");
  await close();
});

test("TB-055b AC36: edited-here ends when the tester edits the row back (unchanged), when the case matches the row (unchanged, relinked), and a later row change is then `changed`", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const mine = found(db, project.id, "A01");
  updateCase(db, mine.id, { title: "Edited here" });
  assert.equal(classes(check(db, project.id, [row("A01", { Title: "Theirs" })])).A01, "edited-here");
  // The workbook row goes back to the last applied content: line 5.
  assert.equal(classes(check(db, project.id, [row("A01")])).A01, "unchanged");
  // The case is edited to match the new row: content equal, the hash differs from the link's, so relink is true.
  updateCase(db, mine.id, { title: "Theirs" });
  const matching = check(db, project.id, [row("A01", { Title: "Theirs" })]);
  assert.deepEqual([classes(matching).A01, relinks(matching).A01], ["unchanged", true]);
  const result = apply(db, project.id, matching);
  assert.deepEqual([result.linked, result.updated, result.skipped], [1, 0, 0]);
  assert.deepEqual(linkOf(db, mine.id), { hash: hashOf(matching, "A01"), version: 3 });
  assert.equal(getCase(db, mine.id).version, 3, "no version made");
  assert.equal(classes(check(db, project.id, [row("A01", { Title: "Again" })])).A01, "changed", "the link is current again");
  await close();
});

test("TB-055b AC37 then AC36 (the rebase trap): an edit of a mapped field here, an apply while the row is as before, then a row change is `edited-here`, never `changed`", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const mine = found(db, project.id, "A01");
  updateCase(db, mine.id, { priority: "low" });
  const quiet = check(db, project.id, [row("A01")]);
  assert.equal(classes(quiet).A01, "unchanged");
  apply(db, project.id, quiet);
  assert.equal(getCase(db, mine.id).priority, "low");
  const later = check(db, project.id, [row("A01", { Title: "Changed in file" })]);
  assert.equal(classes(later).A01, "edited-here");
  const result = apply(db, project.id, later);
  assert.deepEqual([result.updated, getCase(db, mine.id).title, getCase(db, mine.id).priority, getCase(db, mine.id).version], [0, "Title A01", "low", 2], "the tester's work survives");
  await close();
});

test("TB-055b section 3 (unmapped edit): an edit of an unmapped field is `unchanged` and relinked on apply; a later row change is `changed`, takes the mapped fields and keeps the unmapped edit", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const mine = found(db, project.id, "A01");
  updateCase(db, mine.id, { owner: "zed", folder: "Auth" });
  const quiet = check(db, project.id, [row("A01")]);
  assert.deepEqual([classes(quiet).A01, relinks(quiet).A01], ["unchanged", true]);
  assert.deepEqual(quiet.rows[0]!.differs, [], "owner and folder are not compared");
  const refreshed = apply(db, project.id, quiet);
  assert.deepEqual([refreshed.linked, refreshed.updated], [1, 0]);
  assert.deepEqual(linkOf(db, mine.id), { hash: hashOf(quiet, "A01"), version: 2 }, "the link follows the case's version");
  const changed = check(db, project.id, [row("A01", { Title: "From file" })]);
  assert.equal(classes(changed).A01, "changed");
  assert.equal(apply(db, project.id, changed).updated, 1);
  const after = getCase(db, mine.id);
  assert.deepEqual([after.title, after.owner, after.folder, after.version], ["From file", "zed", "Auth", 3]);
  await close();
});

test("TB-055b section 3 (mapping change): after a newly mapped field, an unedited case is `changed` and a case with an edited mapped field is `edited-here`", async () => {
  const { db, project, close } = await setup();
  const rows = [row("A01", { Owner: "zed" }), row("A02", { Owner: "zed" })];
  applied(db, project.id, rows);
  updateCase(db, found(db, project.id, "A02").id, { title: "Edited here" });
  const wider = { ...MAPPING, owner: "Owner" };
  const preview = check(db, project.id, rows, { mapping: wider });
  assert.deepEqual(classes(preview), { A01: "changed", A02: "edited-here" });
  assert.deepEqual(preview.rows.map((item) => item.differs), [["owner"], ["title", "owner"]]);
  assert.equal(apply(db, project.id, preview).updated, 1);
  assert.deepEqual([found(db, project.id, "A01").owner, found(db, project.id, "A02").owner], ["zed", ""]);
  await close();
});

test("TB-055b section 3: an invalid row is `invalid`, linked or not, and a linked case with an invalid row is not `missing`", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02")]);
  const preview = check(db, project.id, [row("A01", { Prio: "nonsense" }), row("A02", { Title: "x".repeat(301) }), row("B01", { Prio: "nonsense" })]);
  assert.deepEqual(classes(preview), { A01: "invalid", A02: "invalid", B01: "invalid" });
  assert.deepEqual(Object.values(relinks(preview)), [false, false, false]);
  assert.equal(preview.counts.missing, 0);
  assert.deepEqual(preview.record.rows.map((item) => item.input), [null, null, null]);
  const before = snapshot(db, project.id);
  assert.deepEqual(apply(db, project.id, preview), { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.equal(JSON.stringify(JSON.parse(snapshot(db, project.id)).slice(0, 4)), JSON.stringify(JSON.parse(before).slice(0, 4)), "nothing written for invalid rows");
  await close();
});

test("TB-055b AC38: a hand-made case equal to the row is `unchanged` and linked by apply; one that differs is `key-exists` and apply leaves it", async () => {
  const { db, project, close } = await setup();
  createCase(db, project.id, { key: "A01", title: "Title A01", priority: "medium" });
  createCase(db, project.id, { key: "A02", title: "Mine", priority: "medium" });
  const preview = check(db, project.id, [row("A01"), row("A02")]);
  assert.deepEqual(classes(preview), { A01: "unchanged", A02: "key-exists" });
  assert.deepEqual(relinks(preview), { A01: true, A02: false });
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 0, updated: 0, linked: 1, skipped: 0, rows: [] }, "key-exists is not skipped: it was never offered for writing");
  assert.deepEqual(versions(db, project.id), { A01: 1, A02: 1 });
  assert.equal(found(db, project.id, "A02").title, "Mine");
  assert.deepEqual(links(db, project.id).map((item) => item.case_id), [found(db, project.id, "A01").id], "only the equal case is linked");
  // Linked now: a row change is `changed`; the case that differs stays key-exists until it matches.
  const next = check(db, project.id, [row("A01", { Title: "Renamed" }), row("A02")]);
  assert.deepEqual(classes(next), { A01: "changed", A02: "key-exists" });
  // The row is removed: the linked case is `missing`, the other never was.
  const gone = check(db, project.id, [row("A02")]);
  assert.deepEqual(classes(gone), { A02: "key-exists", A01: "missing" });
  await close();
});

// ---------- missing (criteria 39, 40) ----------

test("TB-055b AC39: a linked case whose key is not in the sheet is a `missing` row after the sheet rows, ordered by key, counted, with no row number; apply deletes and changes nothing", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A05"), row("A02"), row("A04"), row("A01")]);
  const preview = check(db, project.id, [row("A04"), row("A09")]);
  assert.deepEqual(preview.rows.map((item) => [item.key, item.class]), [["A04", "unchanged"], ["A09", "new"], ["A01", "missing"], ["A02", "missing"], ["A05", "missing"]]);
  assert.deepEqual(preview.rows.slice(2).map((item) => [item.row, item.title, item.differs, item.errors, item.warnings]), [
    [null, "Title A01", [], [], []],
    [null, "Title A02", [], [], []],
    [null, "Title A05", [], [], []],
  ]);
  assert.equal(preview.counts.missing, 3);
  assert.equal(preview.record.rows.some((item) => item.class === "missing"), false, "missing rows are not in the record");
  const before = versions(db, project.id);
  const ids = listCases(db, project.id).map((item) => item.id).sort();
  const result = apply(db, project.id, preview);
  assert.deepEqual([result.created, result.updated, result.skipped], [1, 0, 0]);
  assert.deepEqual(versions(db, project.id), { ...before, A09: 1 }, "nothing deleted, nothing changed");
  assert.deepEqual(listCases(db, project.id).map((item) => item.id).filter((id) => ids.includes(id)).sort(), ids);
  assert.equal(links(db, project.id).length, 5, "a missing case keeps its link");
  await close();
});

test("TB-055b AC39: a case that returns to the sheet is not missing; an empty sheet makes every linked case missing", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02")]);
  assert.deepEqual(classes(check(db, project.id, [])), { A01: "missing", A02: "missing" });
  assert.deepEqual(classes(check(db, project.id, [row("A01"), row("A02")])), { A01: "unchanged", A02: "unchanged" });
  await close();
});

test("TB-055b AC40: a case made by hand, by file import or by AI is never `missing`, with a link or not", async () => {
  const { db, project, close } = await setup();
  createCase(db, project.id, { key: "M01", title: "By hand" });
  createCase(db, project.id, { key: "I01", title: "By file" }, "import");
  createCase(db, project.id, { key: "AI01", title: "By AI" }, "ai");
  applied(db, project.id, [row("A01")]);
  const preview = check(db, project.id, [row("A01")]);
  assert.deepEqual(classes(preview), { A01: "unchanged" });
  assert.equal(preview.counts.missing, 0);
  await close();
});

test("TB-055b AC39: a blank key does not hide a linked case, and an invalid key group counts as present", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02")]);
  const preview = check(db, project.id, [row("", { Title: "blank key" }), row("A02", { Prio: "nonsense" })]);
  assert.deepEqual(preview.rows.map((item) => [item.key, item.class]), [["", "invalid"], ["A02", "invalid"], ["A01", "missing"]]);
  await close();
});

test("TB-055b AC31: a preview of a linked project writes nothing: no case, version, link, source or audit row", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02")]);
  updateCase(db, found(db, project.id, "A02").id, { title: "Edited here" });
  const before = snapshot(db, project.id);
  const preview = check(db, project.id, [row("A01", { Title: "x" }), row("A02", { Title: "y" }), row("A03")]);
  assert.deepEqual(classes(preview), { A01: "changed", A02: "edited-here", A03: "new" });
  assert.equal(snapshot(db, project.id), before);
  await close();
});

// ---------- apply: sequence, skips, counts (criteria 35, 41) ----------

test("TB-055b AC35: after an apply the check has no `new` or `changed` row, and applying again creates and updates nothing", async () => {
  const { db, project, close } = await setup();
  const rows = [row("A01"), row("A02", { Steps: "a\nb", Expected: "c\nd" }), row("A03", { Tags: "p,q", Reqs: "" })];
  createCase(db, project.id, { key: "A02", title: "Title A02", steps: [{ action: "a", expected: "c" }, { action: "b", expected: "d" }] });
  const first = apply(db, project.id, check(db, project.id, rows));
  assert.deepEqual([first.created, first.updated, first.linked, first.skipped], [2, 0, 1, 0]);
  const before = versions(db, project.id);
  const again = check(db, project.id, rows);
  assert.deepEqual([again.counts.new, again.counts.changed, again.counts.unchanged], [0, 0, 3]);
  assert.deepEqual(Object.values(relinks(again)), [false, false, false], "every link is current");
  assert.deepEqual(apply(db, project.id, again), { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.deepEqual(versions(db, project.id), before);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM case_versions v JOIN cases c ON c.id = v.case_id WHERE c.project_id = ?", project.id), 3, "one version per case");
  await close();
});

test("TB-055b AC41: a `changed` case saved after the check is skipped as edited-here and the other rows apply", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02")]);
  const preview = check(db, project.id, [row("A01", { Title: "File 1" }), row("A02", { Title: "File 2" }), row("A03")]);
  assert.deepEqual(classes(preview), { A01: "changed", A02: "changed", A03: "new" });
  updateCase(db, found(db, project.id, "A01").id, { title: "Saved here after the check" });
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 1, updated: 1, linked: 0, skipped: 1, rows: [{ row: 2, key: "A01", class: "edited-here" }] });
  assert.deepEqual([found(db, project.id, "A01").title, found(db, project.id, "A01").version], ["Saved here after the check", 2]);
  assert.equal(found(db, project.id, "A02").title, "File 2");
  assert.equal(found(db, project.id, "A03").version, 1);
  assert.equal(linkOf(db, found(db, project.id, "A01").id)!.version, 1, "a skipped case keeps its link");
  await close();
});

test("TB-055b AC41: a save that changes nothing makes no version, so the changed row still applies", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const preview = check(db, project.id, [row("A01", { Title: "File" })]);
  const mine = found(db, project.id, "A01");
  updateCase(db, mine.id, { title: mine.title });
  assert.equal(getCase(db, mine.id).version, 1, "seed check: the save made no version");
  assert.deepEqual(apply(db, project.id, preview), { created: 0, updated: 1, linked: 0, skipped: 0, rows: [] });
  await close();
});

test("TB-055b AC41: a case deleted after the check is skipped as edited-here", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02")]);
  const preview = check(db, project.id, [row("A01", { Title: "File 1" }), row("A02", { Title: "File 2" })]);
  deleteCase(db, found(db, project.id, "A01").id);
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 0, updated: 1, linked: 0, skipped: 1, rows: [{ row: 2, key: "A01", class: "edited-here" }] });
  await close();
});

test("TB-055b AC41: a `new` row whose key was taken after the check is skipped as key-exists and is not overwritten", async () => {
  const { db, project, close } = await setup();
  const preview = check(db, project.id, [row("A01", { Title: "File" }), row("A02")]);
  const mine = createCase(db, project.id, { key: "A01", title: "Made by hand" });
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 1, updated: 0, linked: 0, skipped: 1, rows: [{ row: 2, key: "A01", class: "key-exists" }] });
  assert.deepEqual([getCase(db, mine.id).title, getCase(db, mine.id).source, getCase(db, mine.id).version], ["Made by hand", "manual", 1]);
  assert.equal(links(db, project.id).length, 1, "only A02 is linked");
  await close();
});

test("TB-055b AC41: a requirement removed after the check skips the `new` row and the `changed` row as invalid with unknown-requirement", async () => {
  const { db, project, close } = await setup();
  const gone = createRequirement(db, project.id, { key: "REQ-1", title: "Gone" });
  createRequirement(db, project.id, { key: "REQ-2", title: "Stays" });
  applied(db, project.id, [row("A01", { Reqs: "REQ-1" })]);
  assert.deepEqual(found(db, project.id, "A01").requirementKeys, ["REQ-1"], "seed check");
  const preview = check(db, project.id, [row("A01", { Title: "File", Reqs: "REQ-1" }), row("A02", { Reqs: "REQ-1" }), row("A03", { Reqs: "REQ-2" })]);
  assert.deepEqual(classes(preview), { A01: "changed", A02: "new", A03: "new" });
  deleteRequirement(db, gone.id);
  const result = apply(db, project.id, preview);
  assert.deepEqual(result.rows, [
    { row: 2, key: "A01", class: "invalid", code: "unknown-requirement" },
    { row: 3, key: "A02", class: "invalid", code: "unknown-requirement" },
  ]);
  assert.deepEqual([result.created, result.updated, result.skipped], [1, 0, 2]);
  assert.deepEqual([found(db, project.id, "A01").title, found(db, project.id, "A01").version], ["Title A01", 1]);
  assert.equal(listCases(db, project.id).some((item) => item.key === "A02"), false);
  assert.deepEqual(found(db, project.id, "A03").requirementKeys, ["REQ-2"]);
  await close();
});

test("TB-055b AC41: `skipped` is the length of `rows` and counts only rows offered for writing; edited-here, key-exists, invalid and missing rows of the preview are not skipped", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02"), row("A04")]);
  updateCase(db, found(db, project.id, "A01").id, { title: "Edited here" });
  createCase(db, project.id, { key: "K01", title: "Mine" });
  const preview = check(db, project.id, [row("A01", { Title: "File" }), row("A02"), row("K01", { Title: "Theirs" }), row("B01", { Prio: "nonsense" })]);
  assert.deepEqual(classes(preview), { A01: "edited-here", A02: "unchanged", K01: "key-exists", B01: "invalid", A04: "missing" });
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.equal(result.skipped, result.rows.length);
  await close();
});

test("TB-055b AC33: `linked` counts only real link writes: a first match counts, a current link does not, and an unchanged row whose case moved is left alone without a count", async () => {
  const { db, project, close } = await setup();
  createCase(db, project.id, { key: "H01", title: "Title H01" });
  createCase(db, project.id, { key: "H02", title: "Title H02" });
  const preview = check(db, project.id, [row("H01"), row("H02")]);
  assert.deepEqual(relinks(preview), { H01: true, H02: true });
  updateCase(db, found(db, project.id, "H02").id, { title: "Moved after the check" });
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 0, updated: 0, linked: 1, skipped: 0, rows: [] }, "a moved case is not skipped: no write was planned for it");
  assert.deepEqual(links(db, project.id).map((item) => item.case_id), [found(db, project.id, "H01").id]);
  assert.equal(found(db, project.id, "H02").title, "Moved after the check");
  const next = check(db, project.id, [row("H01"), row("H02")]);
  assert.deepEqual(classes(next), { H01: "unchanged", H02: "key-exists" }, "the next check classes the moved case again");
  assert.deepEqual(apply(db, project.id, next), { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  await close();
});

test("TB-055b AC33: `updated` does not count a no-op: a changed row whose patch matches the case makes no version and still refreshes the link", async () => {
  const { db, project, close } = await setup();
  createCase(db, project.id, { key: "A01", title: "Title A01" });
  const quiet = check(db, project.id, [row("A01")]);
  apply(db, project.id, quiet);
  const mine = found(db, project.id, "A01");
  // A record that claims `changed` for content that equals the case (a hand-edited record, since a real one cannot).
  const preview = check(db, project.id, [row("A01")]);
  preview.record.rows[0]!.class = "changed";
  preview.record.rows[0]!.caseId = mine.id;
  preview.record.rows[0]!.caseVersion = mine.version;
  const result = apply(db, project.id, preview);
  assert.deepEqual([result.created, result.updated, result.skipped], [0, 0, 0]);
  assert.equal(getCase(db, mine.id).version, 1);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM case_versions WHERE case_id = ?", mine.id), 1);
  await close();
});

test("TB-055b Q14: a row with only a warning is created with the empty value", async () => {
  const { db, project, close } = await setup();
  // The Tags cell of row 2 was a formula with no cached value: the worker hands an empty cell and a warning.
  const preview = check(db, project.id, [row("A01", { Tags: "" })], {}, { warnings: [{ row: 2, column: HEADER.indexOf("Tags"), code: "no-cached-value" }] });
  assert.equal(classes(preview).A01, "new");
  assert.deepEqual(preview.rows[0]!.warnings.map((item) => [item.field, item.code]), [["tags", "no-cached-value"]]);
  assert.deepEqual(apply(db, project.id, preview), { created: 1, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.deepEqual(found(db, project.id, "A01").tags, []);
  await close();
});

// ---------- atomicity ----------

test("TB-055b atomicity: an unexpected error on row 3 rolls back every case, link and audit entry of the apply, the connection is out of its transaction, and a fresh apply works", async () => {
  const { db, project, close } = await setup();
  setTesterName(db, "Ana");
  const preview = check(db, project.id, [row("X-01"), row("X-02"), row("X-03"), row("X-04")]);
  assert.equal(preview.counts.new, 4);
  const before = snapshot(db, project.id);
  const auditBefore = count(db, "SELECT COUNT(*) AS n FROM audit_log");
  db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON cases WHEN NEW.key = 'X-03' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => apply(db, project.id, preview), /boom/);
  assert.equal(db.isTransaction, false, "the transaction is closed");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM cases WHERE project_id = ?", project.id), 0, "no case");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM workbook_links WHERE project_id = ?", project.id), 0, "no link");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_log"), auditBefore, "no audit entry (no case.create, no workbook.apply)");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM case_versions"), 0);
  assert.equal(snapshot(db, project.id), before);
  // Control: the fixture is valid. The same rows apply once the trigger is gone.
  db.exec("DROP TRIGGER boom");
  const result = apply(db, project.id, check(db, project.id, [row("X-01"), row("X-02"), row("X-03"), row("X-04")]));
  assert.deepEqual([result.created, result.skipped], [4, 0]);
  assert.equal(links(db, project.id).length, 4);
  await close();
});

test("TB-055b atomicity: an error in a `changed` write rolls back the rows written before it", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02")]);
  const preview = check(db, project.id, [row("A01", { Title: "File 1" }), row("A02", { Title: "File 2" }), row("A03")]);
  const before = snapshot(db, project.id);
  db.exec("CREATE TEMP TRIGGER boom BEFORE UPDATE ON cases WHEN NEW.title = 'File 2' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => apply(db, project.id, preview), /boom/);
  db.exec("DROP TRIGGER boom");
  assert.equal(db.isTransaction, false);
  assert.equal(snapshot(db, project.id), before, "A01's new version, A03 and the audit entries are gone");
  await close();
});

// ---------- audit (criteria 60, 61) ----------

test("TB-055b AC60: an apply writes one workbook.apply entry with the project id, the file name and the counts, and no key or cell text", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("SECRET-KEY-1", { Title: "Distinctive cell text" })]);
  const first = searchAudit(db, { action: "workbook.apply", projectId: project.id });
  assert.equal(first.length, 1);
  const preview = check(db, project.id, [row("SECRET-KEY-1", { Title: "Another distinctive text" }), row("SECRET-KEY-2")]);
  const result = apply(db, project.id, preview, "team.xlsx");
  const entries = searchAudit(db, { action: "workbook.apply", projectId: project.id });
  assert.equal(entries.length, 2, "exactly one new entry");
  assert.deepEqual(entries[0]!.detail, { projectId: project.id, fileName: "team.xlsx", created: result.created, updated: result.updated, linked: result.linked, skipped: result.skipped });
  assert.deepEqual([result.created, result.updated], [1, 1]);
  assert.equal(entries[0]!.target, project.id);
  const text = JSON.stringify(entries);
  for (const secret of ["SECRET-KEY", "distinctive", "Distinctive"]) assert.equal(text.includes(secret), false, secret);
  assert.equal(/[\\/]/.test(entries[0]!.detail.fileName as string), false, "a base name, no folder");
  await close();
});

test("TB-055b AC60: an apply that skips rows counts them in the entry", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01")]);
  const preview = check(db, project.id, [row("A01", { Title: "File" }), row("A02")]);
  updateCase(db, found(db, project.id, "A01").id, { title: "Here" });
  apply(db, project.id, preview);
  const [entry] = searchAudit(db, { action: "workbook.apply", projectId: project.id });
  assert.deepEqual(entry!.detail, { projectId: project.id, fileName: "team.xlsx", created: 1, updated: 0, linked: 0, skipped: 1 });
  await close();
});

test("TB-055b AC60: the file name in the entry is the base name it was given, and an apply with nothing to write still writes its entry", async () => {
  const { db, project, close } = await setup();
  const preview = check(db, project.id, []);
  apply(db, project.id, preview, "plain.xlsx");
  const entries = searchAudit(db, { action: "workbook.apply", projectId: project.id });
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0]!.detail, { projectId: project.id, fileName: "plain.xlsx", created: 0, updated: 0, linked: 0, skipped: 0 });
  await close();
});

test("TB-055b AC61: setting the path writes one workbook.connect entry with the project id and the base name; removing the source writes one workbook.disconnect, and removing none writes nothing", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb055b-core-audit-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "Audit" });
    const connects = () => searchAudit(db, { action: "workbook.connect", projectId: project.id });
    const disconnects = () => searchAudit(db, { action: "workbook.disconnect", projectId: project.id });
    assert.deepEqual([connects().length, disconnects().length], [0, 0]);
    deleteWorkbookSource(db, project.id);
    assert.deepEqual([connects().length, disconnects().length], [0, 0], "no source, no entry");
    setWorkbookPath(db, project.id, "/some/deep/folder/team.xlsx");
    assert.equal(connects().length, 1);
    assert.deepEqual(connects()[0]!.detail, { projectId: project.id, fileName: "team.xlsx" });
    setWorkbookPath(db, project.id, "/other/folder/second.xlsx");
    assert.equal(connects().length, 2, "every successful set");
    assert.deepEqual(connects()[0]!.detail, { projectId: project.id, fileName: "second.xlsx" });
    deleteWorkbookSource(db, project.id);
    assert.equal(disconnects().length, 1);
    assert.deepEqual(disconnects()[0]!.detail, { projectId: project.id, fileName: "second.xlsx" });
    deleteWorkbookSource(db, project.id);
    assert.equal(disconnects().length, 1, "a second removal finds no source and writes nothing");
    for (const entry of [...connects(), ...disconnects()]) assert.equal(/[\\/]/.test(JSON.stringify(entry.detail)), false, "no folder path in the detail");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

// ---------- links: lifetime (criterion 59 with links) ----------

test("TB-055b AC59: links survive a change of path; removing the source removes the project's links and leaves every case; a case or its project takes its links", async () => {
  const { db, project, close } = await setup();
  applied(db, project.id, [row("A01"), row("A02"), row("A03")]);
  assert.equal(links(db, project.id).length, 3);
  setWorkbookPath(db, project.id, "/elsewhere/new.xlsx");
  assert.equal(links(db, project.id).length, 3, "an upsert, not a replace: the cascade does not fire");
  deleteCase(db, found(db, project.id, "A03").id);
  assert.equal(links(db, project.id).length, 2, "a deleted case takes its link");
  const before = versions(db, project.id);
  deleteWorkbookSource(db, project.id);
  assert.equal(links(db, project.id).length, 0);
  assert.deepEqual(versions(db, project.id), before, "the cases stay as they were");
  // Reconnected: a case that equals its row is unchanged (and relinked), nothing is `missing` any more.
  setWorkbookPath(db, project.id, "/x/team.xlsx");
  const preview = check(db, project.id, [row("A01"), row("A02", { Title: "Differs" })]);
  assert.deepEqual(classes(preview), { A01: "unchanged", A02: "key-exists" });
  const other = createProject(db, { name: "Other" });
  setWorkbookPath(db, other.id, "/x/other.xlsx");
  applied(db, other.id, [row("B01")]);
  assert.equal(links(db, other.id).length, 1);
  deleteProject(db, project.id);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM workbook_links WHERE project_id = ?", project.id), 0);
  assert.equal(links(db, other.id).length, 1, "another project's links stay");
  await close();
});

test("TB-055b: a link never crosses projects: the same key in another project is its own case and link", async () => {
  const { db, project, close } = await setup();
  const other = createProject(db, { name: "Other" });
  setWorkbookPath(db, other.id, "/x/other.xlsx");
  applied(db, project.id, [row("A01")]);
  const preview = check(db, other.id, [row("A01")]);
  assert.deepEqual([classes(preview).A01, preview.counts.missing], ["new", 0]);
  apply(db, other.id, preview);
  assert.equal(links(db, project.id).length, 1);
  assert.equal(links(db, other.id).length, 1);
  assert.notEqual(links(db, project.id)[0]!.case_id, links(db, other.id)[0]!.case_id);
  await close();
});

// ---------- 5,000 rows ----------

function bigRows(n: number) {
  return Array.from({ length: n }, (_, i) => row("TC-" + String(i + 1).padStart(5, "0"), { Steps: "open\nclick", Expected: "ok\ndone", Tags: "a;b", Prio: "high" }));
}

// Alone: 0.6 s of CPU for the apply, 0.75 s for the test (measured 2026-12-07), so the whole sheet stays in the gate; the CPU bound is the PERF twin.
test("TB-055b AC33: 5,000 new rows apply in one call: every case is created at version 1 and linked, and the next check has nothing to do (no time assertion)", async () => {
  const { db, project, close } = await setup();
  const preview = check(db, project.id, bigRows(5000));
  const result = apply(db, project.id, preview);
  assert.deepEqual(result, { created: 5000, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM workbook_links WHERE project_id = ?", project.id), 5000);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM cases WHERE project_id = ? AND version = 1 AND source = 'import'", project.id), 5000);
  const again = check(db, project.id, bigRows(5000));
  assert.deepEqual([again.counts.new, again.counts.changed, again.counts.unchanged], [0, 0, 5000]);
  await close();
});

test("PERF: 5,000 new rows apply in one call (plan section 4, risk 6: about one to two seconds of CPU)", async () => {
  const { db, project, close } = await setup();
  const rows = bigRows(5000);
  const prepared = process.cpuUsage();
  const preview = check(db, project.id, rows);
  const previewed = process.cpuUsage(prepared);
  const started = process.cpuUsage();
  const result = apply(db, project.id, preview);
  const used = process.cpuUsage(started);
  const cpu = (usage: NodeJS.CpuUsage) => ((usage.user + usage.system) / 1e6).toFixed(2) + " s";
  console.log(`PERF: 5,000 rows: preview ${cpu(previewed)} CPU, apply ${cpu(used)} CPU`);
  assert.deepEqual(result, { created: 5000, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM workbook_links WHERE project_id = ?", project.id), 5000);
  assert.ok((used.user + used.system) / 1e6 < 10, "apply CPU time: " + cpu(used));
  const again = check(db, project.id, rows);
  assert.deepEqual([again.counts.new, again.counts.changed, again.counts.unchanged], [0, 0, 5000]);
  await close();
});
