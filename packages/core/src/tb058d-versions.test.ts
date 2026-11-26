// TB-058 slice d at the core layer: what a version writes (in one transaction or not at all), what it never touches, the
// flags and how a case save, "still valid" and a case import clear them (criteria 86-90, 92 and the cascade rules of ADR 0051).
// The matcher is unit-tested in documents.test.ts; the routes, roles and concurrency over HTTP are in apps/server/src/tb058d-versions.test.ts.
// Fixtures are written through createDocument and createCase, with SQL only to read tables or to plant a flag.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearReviewFlags,
  confirmVersion,
  ConflictError,
  connectShareFolder,
  createCase,
  createDocument,
  createProject,
  createRequirement,
  deleteCase,
  deleteRequirement,
  type Db,
  projectDashboard,
  getCase,
  getRequirement,
  importCanonicalCases,
  InputError,
  joinShareFolder,
  listRequirements,
  openDb,
  prepareDataDir,
  reviewFlags,
  setTesterName,
  traceability,
  syncCase,
  syncProject,
  updateCase,
} from "./index.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-tb058d-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Versions" });
  return { base, db, project, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

/** The review flags of a project, the first page (core answers { items, total }). */
const flagsOf = (db: Db, projectId: string, filter: { documentId?: string; caseId?: string } = {}) => reviewFlags(db, projectId, filter).items;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const count = (db: Db, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const audits = (db: Db, action: string) => (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action) as { n: number }).n;

/** A document of three requirements (FR-1 Login, FR-2 Lockout, FR-3 Unlock), version 1. */
function loaded(db: Db, projectId: string, name = "frd.md") {
  const document = createDocument(db, projectId, {
    name, format: "md", sha256: sha("v1"), size: 10, prefix: "FR",
    rows: [
      { key: "FR-1", title: "Login", anchor: "Login", section: "1", text: "Users sign in." },
      { key: "FR-2", title: "Lockout", anchor: "Login > Lockout", section: "1.1", text: "The account locks after five attempts." },
      { key: "FR-3", title: "Unlock", anchor: "Login > Unlock", section: "1.2", text: "An administrator can unlock it." },
    ],
  });
  return document;
}
const candidate = (index: number, title: string, text: string, section: string, key = "FR-X") => ({ index, key, ownKey: false, title, anchor: title, section, text });
/** v2: Lockout changed, Unlock removed, Audit new. */
const V2 = [candidate(0, "Login", "Users sign in.", "1", "FR-1"), candidate(1, "Lockout", "The account locks after three attempts.", "1.1", "FR-2"), candidate(2, "Audit", "Sign ins are logged.", "2", "FR-4")];
const versionOf = (db: Db, documentId: string, candidates = V2, extra: Record<string, unknown> = {}) =>
  confirmVersion(db, (db.prepare("SELECT project_id FROM documents WHERE id = ?").get(documentId) as { project_id: string }).project_id, documentId, {
    baseVersion: 1, name: "frd.md", format: "md", sha256: sha("v2"), size: 12, prefix: "FR", candidates, ...extra,
  });
const caseOn = (db: Db, projectId: string, key: string, requirementKeys: string[], extra: Record<string, unknown> = {}) =>
  createCase(db, projectId, { key, title: "Case " + key, steps: [{ action: "Open the page", expected: "The page loads" }], requirementKeys, ...extra });

test("AC87 AC88: a version updates rows in place, keeps the replaced text as a revision, marks the missing row removed and flags the linked non-deprecated cases", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    const before = Object.fromEntries(listRequirements(db, project.id).map((item) => [item.key, item]));
    const live = caseOn(db, project.id, "TC-1", ["FR-2", "FR-3"]);
    const old = caseOn(db, project.id, "TC-2", ["FR-2"], { status: "deprecated" });
    const done = versionOf(db, document.id);
    assert.deepEqual([done.created, done.version.number, done.version.identical, done.version.counts], [1, 2, false, { new: 1, changed: 1, removed: 1, unchanged: 1 }]);
    assert.deepEqual(done.version.toReview, [{ caseId: live.id, key: "TC-1", title: "Case TC-1", requirementKeys: ["FR-2"] }], "the deprecated case is not listed, a removal flags nothing");
    assert.deepEqual([done.document.version, done.document.toReview, done.document.requirementCount], [2, 1, 3], "removed rows are not counted");
    const after = Object.fromEntries(listRequirements(db, project.id).map((item) => [item.key, item]));
    assert.equal(after["FR-2"]!.id, before["FR-2"]!.id, "the same row");
    assert.deepEqual([after["FR-2"]!.documentVersion, after["FR-1"]!.documentVersion, after["FR-4"]!.documentVersion], [2, 1, 2]);
    assert.ok(after["FR-3"]!.removedAt);
    assert.equal(after["FR-1"]!.removedAt, null);
    const read = getRequirement(db, before["FR-2"]!.id);
    assert.equal(read.text, "The account locks after three attempts.");
    assert.deepEqual(read.revisions.map((item) => [item.version, item.title, item.text]), [[1, "Lockout", "The account locks after five attempts."]]);
    assert.equal(getRequirement(db, before["FR-3"]!.id).text, "An administrator can unlock it.", "a removed row keeps its text");
    assert.deepEqual(flagsOf(db, project.id).map((item) => [item.caseKey, item.requirementKey, item.documentVersion, item.documentName]), [["TC-1", "FR-2", 2, "frd.md"]]);
    assert.deepEqual(flagsOf(db, project.id, { caseId: old.id }), []);
    assert.deepEqual([getCase(db, live.id).requirementKeys, getCase(db, live.id).version], [["FR-2", "FR-3"], 1], "links and versions are untouched");
    assert.deepEqual(getCase(db, old.id).requirementKeys, ["FR-2"]);
    const entry = db.prepare("SELECT detail FROM audit_log WHERE action = 'document.version'").get() as { detail: string };
    assert.deepEqual(JSON.parse(entry.detail), { projectId: project.id, documentId: document.id, version: 2, new: 1, changed: 1, removed: 1, unchanged: 1, flagged: 1 });
  } finally {
    await close();
  }
});

test("AC87 (no partial version): a row error rolls the whole version back, so no update, revision, removal or flag is left", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    caseOn(db, project.id, "TC-1", ["FR-2"]);
    const snapshot = () => JSON.stringify([db.prepare("SELECT * FROM documents").all(), db.prepare("SELECT * FROM requirements ORDER BY key").all(), count(db, "requirement_revisions"), count(db, "case_review_flags"), count(db, "audit_log")]);
    const before = snapshot();
    // The new row's own key is taken by another document's requirement; the matched changes are written before it, so only a rollback hides them.
    const other = createDocument(db, project.id, { name: "other.md", format: "md", sha256: sha("o"), size: 1, prefix: "OT", rows: [{ key: "FR-4", title: "Other", anchor: "x", text: "Other text." }] });
    const mid = snapshot();
    assert.throws(() => versionOf(db, document.id, [...V2.slice(0, 2), { ...V2[2]!, ownKey: true }]), (error: unknown) => error instanceof InputError && error.field === "rows" && error.code === "taken");
    assert.equal(snapshot(), mid);
    assert.notEqual(before, mid, "the other document did change the snapshot");
    assert.equal(other.version, 1);
    // An override on a matched row is refused the same way, before any write.
    assert.throws(() => versionOf(db, document.id, V2, { keys: new Map([[1, "FR-9"]]) }), (error: unknown) => error instanceof InputError && error.field === "keys" && error.code === "invalid");
    assert.throws(() => versionOf(db, document.id, V2, { titles: new Map([[0, "Renamed"]]) }), (error: unknown) => error instanceof InputError && error.field === "titles" && error.code === "invalid");
    assert.equal(snapshot(), mid);
  } finally {
    await close();
  }
});

// The identical-file answer (same SHA-256, nothing written) is the server's; it is proven in apps/server/src/tb058d-versions.test.ts.
// Core keeps the row-level half: a version whose every row is unchanged writes no row, no revision and no flag.
test("AC86 (core half): a version with every row unchanged changes no requirement, writes no revision or flag and lists nothing to review", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    caseOn(db, project.id, "TC-1", ["FR-2"]);
    // Anchors as stored: a moved anchor is an update of the row, which this test is not about.
    const same = [candidate(0, "Login", "Users sign in.", "1", "FR-1"), { ...candidate(1, "Lockout", "The account locks after five attempts.", "1.1", "FR-2"), anchor: "Login > Lockout" }, { ...candidate(2, "Unlock", "An administrator can unlock it.", "1.2", "FR-3"), anchor: "Login > Unlock" }];
    const snapshot = () => JSON.stringify([db.prepare("SELECT * FROM requirements ORDER BY key").all(), count(db, "requirement_revisions"), count(db, "case_review_flags")]);
    const before = snapshot();
    const done = confirmVersion(db, project.id, document.id, { baseVersion: 1, name: "frd.md", format: "md", sha256: sha("v1-reformatted"), size: 10, prefix: "FR", candidates: same });
    assert.deepEqual([done.created, done.version.counts, done.version.toReview], [0, { new: 0, changed: 0, removed: 0, unchanged: 3 }, []]);
    assert.equal(snapshot(), before);
  } finally {
    await close();
  }
});

test("AC92: a second version confirmed from the same base is ConflictError document-busy and writes nothing; one revision per changed row", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    caseOn(db, project.id, "TC-1", ["FR-2"]);
    versionOf(db, document.id);
    const other = [candidate(0, "Login", "Users sign in.", "1", "FR-1"), candidate(1, "Lockout", "The account locks after ten attempts.", "1.1", "FR-2")];
    const snapshot = () => JSON.stringify([db.prepare("SELECT * FROM documents").all(), db.prepare("SELECT * FROM requirements ORDER BY key").all(), count(db, "requirement_revisions"), count(db, "case_review_flags")]);
    const before = snapshot();
    assert.throws(() => versionOf(db, document.id, other, { sha256: sha("v2-other") }), (error: unknown) => error instanceof ConflictError && error.message === "document-busy");
    assert.equal(snapshot(), before);
    assert.equal(count(db, "requirement_revisions"), 1);
    assert.equal(count(db, "case_review_flags"), 1);
    assert.equal((db.prepare("SELECT version FROM documents WHERE id = ?").get(document.id) as { version: number }).version, 2);
    // From the right base, the next version stacks a second revision.
    const third = confirmVersion(db, project.id, document.id, { baseVersion: 2, name: "frd.md", format: "md", sha256: sha("v3"), size: 12, prefix: "FR", candidates: other });
    assert.equal(third.version.number, 3);
    assert.deepEqual(getRequirement(db, listRequirements(db, project.id).find((item) => item.key === "FR-2")!.id).revisions.map((item) => item.version), [2, 1], "newest first");
  } finally {
    await close();
  }
});

test("AC88: only an explicit delete removes anything: a requirement takes its revisions and flags with it, a case its flags, and neither cascades into cases", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    const one = caseOn(db, project.id, "TC-1", ["FR-2"]);
    const two = caseOn(db, project.id, "TC-2", ["FR-2"]);
    versionOf(db, document.id);
    assert.deepEqual([count(db, "requirement_revisions"), count(db, "case_review_flags")], [1, 2]);
    deleteCase(db, one.id);
    assert.deepEqual([count(db, "case_review_flags"), count(db, "requirement_revisions"), getCase(db, two.id).key], [1, 1, "TC-2"], "a case delete takes its own flags only");
    const lock = listRequirements(db, project.id).find((item) => item.key === "FR-2")!;
    deleteRequirement(db, lock.id);
    assert.deepEqual([count(db, "requirement_revisions"), count(db, "case_review_flags")], [0, 0]);
    assert.deepEqual([getCase(db, two.id).key, getCase(db, two.id).requirementKeys], ["TC-2", []], "the case stays, unlinked");
  } finally {
    await close();
  }
});

test("AC89: still valid clears every flag of the case and nothing else; the case is not touched; the audit entry is written only when a flag was cleared", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    const made = caseOn(db, project.id, "TC-1", ["FR-2", "FR-3"]);
    const other = caseOn(db, project.id, "TC-2", ["FR-2"]);
    versionOf(db, document.id, [V2[0]!, V2[1]!, candidate(2, "Unlock", "An administrator can unlock it at any time.", "1.2", "FR-3")]);
    const caseBefore = getCase(db, made.id);
    assert.equal(flagsOf(db, project.id, { caseId: made.id }).length, 2);
    assert.deepEqual(clearReviewFlags(db, made.id), { cleared: 2 });
    assert.deepEqual(flagsOf(db, project.id).map((item) => item.caseKey), ["TC-2"]);
    assert.deepEqual(getCase(db, made.id), caseBefore, "version and updatedAt unchanged");
    assert.equal(audits(db, "case.still-valid"), 1);
    const entry = db.prepare("SELECT target, detail FROM audit_log WHERE action = 'case.still-valid'").get() as { target: string; detail: string };
    assert.equal(entry.target, made.id);
    assert.deepEqual(JSON.parse(entry.detail), { projectId: project.id, key: "TC-1", version: 1, requirements: "FR-2,FR-3" });
    assert.deepEqual(clearReviewFlags(db, made.id), { cleared: 0 });
    assert.equal(audits(db, "case.still-valid"), 1, "nothing cleared, nothing audited");
    assert.equal(flagsOf(db, project.id, { caseId: other.id }).length, 1);
  } finally {
    await close();
  }
});

test("AC90: a case save with a content change makes a version and clears its flag; no change, or only an automation link, keeps the flag", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    const edited = caseOn(db, project.id, "TC-1", ["FR-2"]);
    const same = caseOn(db, project.id, "TC-2", ["FR-2"]);
    const linkOnly = caseOn(db, project.id, "TC-3", ["FR-2"]);
    versionOf(db, document.id);
    assert.equal(flagsOf(db, project.id).length, 3);
    assert.equal(updateCase(db, edited.id, { title: "Edited after the requirement changed" }).version, 2);
    assert.deepEqual(flagsOf(db, project.id).map((item) => item.caseKey), ["TC-2", "TC-3"]);
    assert.equal(updateCase(db, same.id, { title: same.title }).version, 1, "the same content is no version");
    const link = { specFile: "e2e/login.spec.ts", testTitle: "LOGIN-01 signs in", commit: "abc1234", forVersion: 1 };
    assert.equal(updateCase(db, linkOnly.id, { automation: link }).version, 1);
    assert.deepEqual(flagsOf(db, project.id).map((item) => item.caseKey), ["TC-2", "TC-3"]);
    // Linking the case to another requirement is content: it versions and clears.
    assert.equal(updateCase(db, same.id, { requirementKeys: ["FR-1"] }).version, 2);
    assert.deepEqual(flagsOf(db, project.id).map((item) => item.caseKey), ["TC-3"]);
  } finally {
    await close();
  }
});

test("AC90: a case import that changes a flagged case clears its flag; one that changes nothing keeps it", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    const base = { module: "", category: "functional", priority: "medium", preconditions: [] as string[], steps: [{ action: "Open the page", expected: "The page loads" }], tags: [] as string[] };
    for (const key of ["TC-1", "TC-2"]) createCase(db, project.id, { key, title: "Case " + key, steps: base.steps, requirementKeys: ["FR-2"] });
    versionOf(db, document.id);
    assert.equal(flagsOf(db, project.id).length, 2);
    const result = importCanonicalCases(db, project.id, [
      { id: "TC-1", title: "Case TC-1 reworded for the new requirement", ...base },
      { id: "TC-2", title: "Case TC-2", ...base },
    ] as never);
    assert.deepEqual([result.created, result.updated], [0, 1]);
    assert.deepEqual(flagsOf(db, project.id).map((item) => item.caseKey), ["TC-2"]);
  } finally {
    await close();
  }
});

test("AC84 AC85 (restore): a removed row that comes back is cleared and compared; flags and revisions follow the text", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    const made = caseOn(db, project.id, "TC-1", ["FR-3"]);
    versionOf(db, document.id); // Unlock removed
    const row = listRequirements(db, project.id).find((item) => item.key === "FR-3")!;
    assert.ok(row.removedAt);
    // v3 brings it back with other text: changed, a revision, flagged, no longer removed.
    const back = confirmVersion(db, project.id, document.id, {
      baseVersion: 2, name: "frd.md", format: "md", sha256: sha("v3"), size: 13, prefix: "FR",
      candidates: [...V2, candidate(3, "Unlock", "An administrator can unlock it after an hour.", "1.2", "FR-3")],
    });
    assert.deepEqual(back.version.counts, { new: 0, changed: 1, removed: 0, unchanged: 3 });
    assert.deepEqual(back.version.toReview.map((item) => item.key), [made.key]);
    const after = listRequirements(db, project.id).find((item) => item.key === "FR-3")!;
    assert.deepEqual([after.id, after.removedAt, after.documentVersion], [row.id, null, 3]);
    assert.deepEqual(getRequirement(db, row.id).revisions.map((item) => [item.version, item.text]), [[1, "An administrator can unlock it."]]);
    assert.equal(back.document.requirementCount, 4);
  } finally {
    await close();
  }
});

// Decision 9: flags are local; a share sync writes case versions with its own SQL and never clears them.
test("AC94 (decision 9): a share sync that brings in a teammate's newer version of a flagged case leaves its flag", async () => {
  const { base, db: a, project, close } = await setup();
  const folder = join(base, "shared");
  await mkdir(folder);
  let b: Db | undefined;
  try {
    setTesterName(a, "Alice");
    createRequirement(a, project.id, { key: "REQ-1", title: "Sign in" });
    createRequirement(a, project.id, { key: "FR-2", title: "Lockout" });
    const mine = createCase(a, project.id, { key: "TC01", title: "One", requirementKeys: ["REQ-1", "FR-2"] });
    await connectShareFolder(a, join(base, "data"), project.id, folder);
    const dataB = await prepareDataDir(join(base, "bob"));
    b = openDb(dataB);
    setTesterName(b, "Bob");
    const joined = await joinShareFolder(b, dataB, folder);
    const theirs = b.prepare("SELECT id FROM cases WHERE project_id = ? AND key = 'TC01'").get(joined.project.id) as { id: string };
    // The shared folder carries key and title only, so Bob's FR-2 is a plain requirement; his own document adopts it (SQL, as no route does).
    b.prepare("INSERT INTO documents (id, project_id, name, format, sha256, size, prefix, created_at, updated_at) VALUES ('d1', ?, 'frd.md', 'md', ?, 10, 'FR', '2026-01-01', '2026-01-01')").run(joined.project.id, sha("v1"));
    b.prepare("UPDATE requirements SET document_id = 'd1', section = '1', anchor = 'Lockout', body = 'Five attempts.' WHERE project_id = ? AND key = 'FR-2'").run(joined.project.id);
    confirmVersion(b, joined.project.id, "d1", {
      baseVersion: 1, name: "frd.md", format: "md", sha256: sha("v2"), size: 11, prefix: "FR", candidates: [candidate(0, "Lockout", "Three attempts.", "1", "FR-2")],
    });
    assert.deepEqual(flagsOf(b, joined.project.id, { caseId: theirs.id }).map((item) => item.requirementKey), ["FR-2"]);
    // Alice saves a newer version and Bob's sync applies it.
    updateCase(a, mine.id, { title: "One, reworded by Alice" });
    await syncCase(a, mine.id);
    const result = await syncProject(b, joined.project.id);
    assert.deepEqual([result.applied, result.conflicts], [1, 0]);
    assert.equal(getCase(b, theirs.id).title, "One, reworded by Alice", "the teammate's version arrived");
    assert.deepEqual(flagsOf(b, joined.project.id, { caseId: theirs.id }).map((item) => item.requirementKey), ["FR-2"], "the flag stays: flags are local and a sync clears nothing");
    // The sync left the revision of the changed requirement alone too.
    assert.equal(count(b, "requirement_revisions"), 1);
  } finally {
    b?.close();
    await close();
  }
});

test("AC88 (exclusions): a removed requirement is no longer counted in the project tile or the traceability matrix, which lists it only when asked", async () => {
  const { db, project, close } = await setup();
  try {
    const document = loaded(db, project.id);
    caseOn(db, project.id, "TC-1", ["FR-2"]);
    caseOn(db, project.id, "TC-2", ["FR-3"]); // FR-3 (Unlock) is removed by v2
    const before = projectDashboard(db, project.id).requirements;
    assert.deepEqual(before, { total: 3, covered: 2 });
    assert.deepEqual(traceability(db, project.id).requirements.map((item) => item.key), ["FR-1", "FR-2", "FR-3"]);
    versionOf(db, document.id); // FR-4 added, FR-3 removed
    assert.deepEqual(projectDashboard(db, project.id).requirements, { total: 3, covered: 1 }, "FR-1, FR-2, FR-4 live; only FR-2 has a case");
    assert.deepEqual(traceability(db, project.id).requirements.map((item) => item.key), ["FR-1", "FR-2", "FR-4"]);
    assert.deepEqual(traceability(db, project.id, { removed: true }).requirements.map((item) => item.key), ["FR-1", "FR-2", "FR-3", "FR-4"]);
    assert.equal(count(db, "case_requirements"), 2, "the link of the removed requirement is untouched");
  } finally {
    await close();
  }
});
