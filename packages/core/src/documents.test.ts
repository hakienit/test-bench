// TB-058 slice a fix round: createDocument is all or nothing, and its two refusals leave no trace.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearReviewFlags,
  ConflictError,
  confirmVersion,
  createCase,
  createDocument,
  createProject,
  createRequirement,
  type Db,
  diffRequirements,
  DOCUMENT_ROWS_MAX,
  documentCoverage,
  projectDashboard,
  traceability,
  getCase,
  getRequirement,
  InputError,
  listAudit,
  listDocuments,
  listRequirements,
  openDb,
  prepareDataDir,
  reviewFlags,
  type StoredRequirement,
  updateCase,
  type VersionCandidate,
  type VersionItem,
} from "./index.ts";

const SHA = "a".repeat(64);
const row = (key: string) => ({ key, title: "Title of " + key, anchor: "§1", text: "The system shall do " + key + "." });
const input = (name: string, rows: Array<ReturnType<typeof row>>) => ({ name, format: "md", sha256: SHA, size: 10, prefix: "DOC", rows });
const imports = (db: Db) => listAudit(db, 100).filter((entry) => entry.action === "requirement.import");

async function withProject(work: (db: Db, projectId: string) => void) {
  const base = await mkdtemp(join(tmpdir(), "tb-documents-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    work(db, createProject(db, { name: "Documents" }).id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

test("TB-058: a key already in the project is 400 taken; no document, no requirement of the file, no audit entry", async () => {
  await withProject((db, projectId) => {
    createRequirement(db, projectId, { key: "FR-1", title: "Existing" });
    // The taken key is the second row, so the first row has been written inside the transaction when it fails.
    assert.throws(
      () => createDocument(db, projectId, input("frd.md", [row("FR-2"), row("FR-1")])),
      (error: unknown) => error instanceof InputError && error.field === "rows" && error.code === "taken",
    );
    assert.deepEqual(listDocuments(db, projectId), []);
    assert.deepEqual(listRequirements(db, projectId).map((item) => item.key), ["FR-1"]);
    assert.deepEqual(imports(db), []);
  });
});

test("TB-058: a second document of the same name is ConflictError document-exists and changes nothing", async () => {
  await withProject((db, projectId) => {
    const first = createDocument(db, projectId, input("frd.md", [row("FR-1")]));
    assert.throws(
      () => createDocument(db, projectId, input("frd.md", [row("FR-2")])),
      (error: unknown) => error instanceof ConflictError && error.message === "document-exists",
    );
    assert.deepEqual(listDocuments(db, projectId).map((item) => [item.id, item.requirementCount]), [[first.id, 1]]);
    assert.deepEqual(listRequirements(db, projectId).map((item) => item.key), ["FR-1"]);
    assert.equal(imports(db).length, 1, "the first document's entry only");
    // Another name is fine in the same project.
    assert.equal(createDocument(db, projectId, input("other.md", [row("FR-2")])).requirementCount, 1);
  });
});

// TB-058d (ADR 0051): the version diff and its confirm.
const stored = (key: string, title: string, body: string, extra: Partial<StoredRequirement> = {}): StoredRequirement => ({
  id: "id-" + key,
  key,
  title,
  anchor: "",
  section: "",
  body,
  documentVersion: 1,
  removedAt: null,
  ...extra,
});
const cand = (index: number, key: string, title: string, text: string, extra: Partial<VersionCandidate> = {}): VersionCandidate => ({
  index,
  key,
  ownKey: false,
  title,
  anchor: "",
  section: null,
  text,
  ...extra,
});
const brief = (items: VersionItem[]) => items.map((item) => [item.status, item.index, item.key, item.match]);

test("TB-058d diff: own ID, then section and title (a § anchor counts as the section), then a title unique on both sides", () => {
  const items = diffRequirements(
    [stored("FR-7", "Login", "a"), stored("DOC-2", "Logout", "b", { anchor: "§2, p.4" }), stored("DOC-3", "Audit", "c", { section: "3" }), stored("DOC-4", "Export", "d")],
    [cand(0, "DOC-9", "AUDIT ", "c", { section: "3" }), cand(1, "FR-7", "Sign in", "a", { ownKey: true }), cand(2, "DOC-5", "  export", "d"), cand(3, "DOC-2", "Logout", "b", { section: "2" })],
    { nextVersion: 2, taken: [] },
  );
  assert.deepEqual(brief(items), [
    ["unchanged", 0, "DOC-3", "section-title"],
    ["unchanged", 1, "FR-7", "own-id"],
    ["unchanged", 2, "DOC-4", "title"],
    ["unchanged", 3, "DOC-2", "section-title"],
  ]);
  // Unchanged keeps the stored title even when the new one differs.
  assert.equal(items[1]!.title, "Login");
});

test("TB-058d diff: one-to-one; a title two rows share does not match by title, so they are new and removed; removed rows already gone stay out", () => {
  const items = diffRequirements(
    [stored("DOC-1", "Rules", "a"), stored("DOC-2", "Rules", "b"), stored("DOC-5", "Rules", "e"), stored("DOC-3", "Gone", "c"), stored("DOC-4", "Old", "x", { removedAt: "2026-11-01T00:00:00.000Z" })],
    [cand(0, "DOC-1", "Rules", "a", { ownKey: true }), cand(1, "DOC-1", "Rules", "z", { ownKey: true }), cand(2, "DOC-8", "Fresh", "f")],
    { nextVersion: 2, taken: [] },
  );
  // The first own-ID candidate takes DOC-1; the second keeps its own ID as a new row (checked as duplicate later), since
  // "Rules" is not unique among the rows left.
  assert.deepEqual(brief(items), [
    ["unchanged", 0, "DOC-1", "own-id"],
    ["new", 1, "DOC-1", null],
    ["new", 2, "DOC-8", null],
    ["removed", null, "DOC-2", null],
    ["removed", null, "DOC-3", null],
    ["removed", null, "DOC-5", null],
  ]);
  // With one row left of that title, the title pass takes it.
  const unique = diffRequirements([stored("DOC-1", "Rules", "a"), stored("DOC-2", "Rules", "b")], [cand(0, "DOC-1", "Rules", "a", { ownKey: true }), cand(1, "DOC-1", "Rules", "z", { ownKey: true })], {
    nextVersion: 2,
    taken: [],
  });
  assert.deepEqual(brief(unique), [["unchanged", 0, "DOC-1", "own-id"], ["changed", 1, "DOC-2", "title"]]);
});

test("TB-058d diff: a generated key taken in the project gets -v<N>; an own ID or a taken suffix stays as it is", () => {
  const items = diffRequirements(
    [stored("SRS-3.3", "Moved", "m", { section: "3.3" })],
    [cand(0, "SRS-3.4", "Moved", "m", { section: "3.4" }), cand(1, "SRS-3.3", "Inserted", "i", { section: "3.3" }), cand(2, "SRS-5", "Other", "o"), cand(3, "FR-1", "Own", "x", { ownKey: true })],
    { nextVersion: 3, taken: ["SRS-3.3", "SRS-5", "SRS-5-v3", "FR-1"] },
  );
  assert.deepEqual(items.map((item) => [item.status, item.key]), [["unchanged", "SRS-3.3"], ["new", "SRS-3.3-v3"], ["new", "SRS-5"], ["new", "FR-1"]]);
});

test("TB-058d diff: whitespace-only text is unchanged; other text is changed with the new title; a matched removed row is restored", () => {
  const items = diffRequirements(
    [stored("DOC-1", "One", "The  user\nlogs in."), stored("DOC-2", "Two", "Old text", { anchor: "§2" }), stored("DOC-3", "Three", "Back", { removedAt: "2026-11-01T00:00:00.000Z" })],
    [cand(0, "DOC-1", "One", " The user logs\tin. ", { ownKey: true }), cand(1, "DOC-2", "Two renamed", "New text", { ownKey: true, anchor: "§3" }), cand(2, "DOC-3", "Three", "Back", { ownKey: true })],
    { nextVersion: 2, taken: [] },
  );
  assert.deepEqual(items.map((item) => [item.status, item.title, item.previousAnchor, item.restored]), [
    ["unchanged", "One", null, false],
    ["changed", "Two renamed", "§2", false],
    ["unchanged", "Three", null, true],
  ]);
  // Case counts as a change.
  assert.equal(diffRequirements([stored("DOC-1", "One", "Logs in")], [cand(0, "DOC-1", "One", "logs in", { ownKey: true })], { nextVersion: 2, taken: [] })[0]!.status, "changed");
});

test("TB-058d confirm: a version writes revisions, removals and flags once; a second confirm from the same base is document-busy and writes nothing", async () => {
  await withProject((db, projectId) => {
    const doc = createDocument(db, projectId, input("frd.md", [row("FR-1"), row("FR-2"), row("FR-3")]));
    const fr = Object.fromEntries(listRequirements(db, projectId).map((item) => [item.key, item.id]));
    const live = createCase(db, projectId, { key: "C01", title: "Live", requirementKeys: ["FR-1"] });
    createCase(db, projectId, { key: "C02", title: "Old", status: "deprecated", requirementKeys: ["FR-1"] });
    const v2 = {
      baseVersion: 1,
      name: "frd-v2.md",
      format: "md",
      sha256: "b".repeat(64),
      size: 12,
      prefix: "DOC",
      candidates: [
        cand(0, "FR-1", "Title of FR-1", "Changed text.", { ownKey: true }),
        cand(1, "FR-2", "Title of FR-2", "The system shall do FR-2.", { ownKey: true }),
        cand(2, "DOC-1", "Brand new", "New."),
      ],
    };
    // An override may name a new row only.
    assert.throws(
      () => confirmVersion(db, projectId, doc.id, { ...v2, keys: new Map([[0, "X-1"]]) }),
      (error: unknown) => error instanceof InputError && error.field === "keys" && error.code === "invalid",
    );
    assert.equal(listDocuments(db, projectId)[0]!.version, 1, "the refused confirm rolled back");
    const done = confirmVersion(db, projectId, doc.id, { ...v2, titles: new Map([[2, "Edited new"]]) });
    assert.deepEqual([done.version.number, done.version.counts, done.created], [2, { new: 1, changed: 1, removed: 1, unchanged: 1 }, 1]);
    assert.deepEqual(done.version.toReview, [{ caseId: live.id, key: "C01", title: "Live", requirementKeys: ["FR-1"] }]);
    assert.deepEqual([done.document.name, done.document.version, done.document.requirementCount, done.document.toReview], ["frd-v2.md", 2, 3, 1]);
    assert.deepEqual(
      listRequirements(db, projectId).map((item) => [item.key, item.title, item.documentVersion, !!item.removedAt]),
      [["DOC-1", "Edited new", 2, false], ["FR-1", "Title of FR-1", 2, false], ["FR-2", "Title of FR-2", 1, false], ["FR-3", "Title of FR-3", 1, true]],
    );
    const flags = reviewFlags(db, projectId);
    assert.deepEqual([flags.items.map((item) => [item.caseKey, item.requirementKey, item.documentVersion]), flags.total], [[["C01", "FR-1", 2]], 1]);
    assert.equal(done.version.toReviewTotal, 1);
    const entry = listAudit(db, 100).find((item) => item.action === "document.version")!;
    assert.deepEqual(entry.detail, { projectId, documentId: doc.id, version: 2, new: 1, changed: 1, removed: 1, unchanged: 1, flagged: 1 });

    const counts = () => ({ ...db.prepare("SELECT (SELECT COUNT(*) FROM requirement_revisions) AS r, (SELECT COUNT(*) FROM case_review_flags) AS f, (SELECT COUNT(*) FROM audit_log) AS a").get() });
    const before = counts();
    assert.throws(
      () => confirmVersion(db, projectId, doc.id, { ...v2, sha256: "e".repeat(64) }),
      (error: unknown) => error instanceof ConflictError && error.message === "document-busy",
    );
    assert.deepEqual(counts(), before);
    assert.equal(listDocuments(db, projectId)[0]!.version, 2);
    // Core has no identical branch (the server answers an identical file first): the same file from the old base is busy too.
    assert.throws(() => confirmVersion(db, projectId, doc.id, v2), (error: unknown) => error instanceof ConflictError && error.message === "document-busy");
    assert.deepEqual(counts(), before);
    const requirement = getRequirement(db, fr["FR-1"]!);
    assert.deepEqual([requirement.revisions[0]!.text, requirement.revisionsTotal], ["The system shall do FR-1.", 1]);

    // Still valid clears without a version and audits once; an edit of the case clears too.
    assert.deepEqual(clearReviewFlags(db, live.id), { cleared: 1 });
    assert.deepEqual(clearReviewFlags(db, live.id), { cleared: 0 });
    assert.equal(listAudit(db, 100).filter((item) => item.action === "case.still-valid").length, 1);
    assert.equal(getCase(db, live.id).version, 1);
    db.prepare("INSERT INTO case_review_flags (case_id, requirement_id, document_version, created_at) VALUES (?, ?, 2, 'x')").run(live.id, fr["FR-1"]!);
    updateCase(db, live.id, { title: "Live, edited" });
    assert.deepEqual(reviewFlags(db, projectId), { items: [], total: 0 });
  });
});

test("TB-058d: removed requirements stay listed but leave the project's requirement counts and the traceability matrix", async () => {
  await withProject((db, projectId) => {
    const doc = createDocument(db, projectId, input("frd.md", [row("FR-1"), row("FR-2")]));
    createCase(db, projectId, { key: "C01", title: "Covers FR-2", requirementKeys: ["FR-2"] });
    confirmVersion(db, projectId, doc.id, { baseVersion: 1, name: "frd.md", format: "md", sha256: "b".repeat(64), size: 1, prefix: "DOC", candidates: [cand(0, "FR-1", "Title of FR-1", "The system shall do FR-1.", { ownKey: true })] });
    assert.deepEqual(listRequirements(db, projectId).map((item) => [item.key, !!item.removedAt]), [["FR-1", false], ["FR-2", true]]);
    assert.deepEqual(projectDashboard(db, projectId).requirements, { total: 1, covered: 0 });
    assert.deepEqual(traceability(db, projectId).requirements.map((item) => item.key), ["FR-1"]);
    // The document matrix lists the removed row apart, with its case.
    const coverage = documentCoverage(db, projectId, doc.id);
    assert.deepEqual([coverage.summary, coverage.requirements.map((item) => [item.key, item.cases, item.flag])], ["0 of 1 requirements covered", [["FR-1", 0, "No cases"], ["FR-2", 1, "Removed from document"]]]);
  });
});

test("TB-058d: a file of more than 20,000 requirements is 400 too-many-requirements, as a first file and as a version", async () => {
  await withProject((db, projectId) => {
    const many = Array.from({ length: DOCUMENT_ROWS_MAX + 1 }, (_, i) => row("FR-" + i));
    assert.throws(() => createDocument(db, projectId, input("big.md", many)), (error: unknown) => error instanceof InputError && error.field === "requirements" && error.code === "too-many-requirements");
    const doc = createDocument(db, projectId, input("frd.md", [row("FR-1")]));
    const candidates = many.map((item, index) => cand(index, item.key, item.title, item.text, { ownKey: true }));
    assert.throws(
      () => confirmVersion(db, projectId, doc.id, { baseVersion: 1, name: "frd.md", format: "md", sha256: "b".repeat(64), size: 1, prefix: "DOC", candidates }),
      (error: unknown) => error instanceof InputError && error.code === "too-many-requirements",
    );
    assert.equal(listDocuments(db, projectId)[0]!.version, 1);
  });
});

// Security review 058d: one heading inserted at the top shifts every automatic section number, so every row falls to the
// title pass; rows sharing a section and title all land in one bucket. Both must stay linear.
const shifted = (n: number) => ({
  stored: Array.from({ length: n }, (_, i) => stored("DOC-" + (i + 1), "Heading " + i, "b" + i, { section: String(i + 1) })),
  candidates: [cand(0, "DOC-1", "Intro", "x", { section: "1" }), ...Array.from({ length: n }, (_, i) => cand(i + 1, "DOC-" + (i + 2), "Heading " + i, "b" + i, { section: String(i + 2) }))],
});
const sameBucket = (n: number) => ({
  stored: Array.from({ length: n }, (_, i) => stored("K-" + i, "Same title", "b" + i, { section: "1.1" })),
  candidates: Array.from({ length: n }, (_, i) => cand(i, "X-" + i, "Same title", "c" + i, { section: "1.1" })),
});

test("TB-058d diff: a shifted outline matches every row by title and one bucket of equal section and title matches in order", () => {
  const a = shifted(2_000);
  const items = diffRequirements(a.stored, a.candidates, { nextVersion: 2, taken: a.stored.map((item) => item.key) });
  assert.deepEqual([items.filter((item) => item.match === "title").length, items.filter((item) => item.status === "new").length, items.length], [2_000, 1, 2_001]);
  const b = sameBucket(2_000);
  const same = diffRequirements(b.stored, b.candidates, { nextVersion: 2, taken: [] });
  assert.ok(same.every((item) => item.match === "section-title"));
  assert.equal(same[1_999]!.requirementId, b.stored.map((item) => item).sort((x, y) => (x.key < y.key ? -1 : 1))[1_999]!.id);
});

test("PERF: TB-058d diff of 20,000 shifted rows and of 20,000 rows in one bucket each take well under a second of CPU", () => {
  for (const { stored: rows, candidates } of [shifted(DOCUMENT_ROWS_MAX), sameBucket(DOCUMENT_ROWS_MAX)]) {
    const start = process.cpuUsage();
    diffRequirements(rows, candidates, { nextVersion: 2, taken: rows.map((item) => item.key) });
    const used = process.cpuUsage(start);
    assert.ok((used.user + used.system) / 1000 < 1_000, `${(used.user + used.system) / 1000} ms`);
  }
});
