// TB-050 slice a+b security fix round: forVersion is install-local (clamped on sync and import, kept on save), a v1 case file
// ignores v2 keys, a v1 import keeps step data, and the link-only sync path still merges the history.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canonicalCases,
  caseVersions,
  connectShareFolder,
  createCase,
  createProject,
  type Db,
  getCase,
  importCanonicalCases,
  joinShareFolder,
  listCases,
  openDb,
  prepareDataDir,
  setTesterName,
  syncProject,
  updateCase,
} from "./index.ts";

type Install = { db: Db; project: string };

async function withTeam(work: (a: Install, b: Install, file: (id: string) => string, base: string) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-fix-round-"));
  const folder = join(base, "shared");
  await mkdir(folder);
  const dbs: Db[] = [];
  try {
    const dirA = await prepareDataDir(join(base, "a"));
    const a = openDb(dirA);
    dbs.push(a);
    setTesterName(a, "Alice");
    const projectA = createProject(a, { name: "Team" }).id;
    createCase(a, projectA, { key: "TC01", title: "X", steps: [{ action: "Open", expected: "Shows" }] });
    await connectShareFolder(a, dirA, projectA, folder);
    const dirB = await prepareDataDir(join(base, "b"));
    const b = openDb(dirB);
    dbs.push(b);
    setTesterName(b, "Bob");
    const projectB = (await joinShareFolder(b, dirB, folder)).project.id;
    await work({ db: a, project: projectA }, { db: b, project: projectB }, (id) => join(folder, "cases", id + ".json"), base);
  } finally {
    for (const db of dbs) db.close();
    await rm(base, { recursive: true, force: true });
  }
}

const snap = (title: string) => ({ key: "TC01", title, category: "functional", priority: "medium", status: "ready", steps: [{ action: "Open", expected: "Shows" }] });
const link = { specFile: "e2e/a.spec.ts", testTitle: "TC01 works", commit: null };

test("a synced link ahead of the local version is clamped, so a local edit still saves", async () => {
  await withTeam(async (a, b, file) => {
    const id = listCases(a.db, a.project)[0]!.id;
    const body = JSON.parse(await readFile(file(id), "utf8"));
    const history = [
      ["X", "2026-01-01T10:00:00.000Z"],
      ["Y", "2026-01-02T10:00:00.000Z"],
      ["X", "2026-01-03T10:00:00.000Z"],
      ["Y", "2026-01-04T10:00:00.000Z"],
    ].map(([title, at], index) => ({ version: index + 1, at, author: "Alice", data: snap(title!) }));
    await writeFile(file(id), JSON.stringify({ ...body, format: "test-bench.case.v2", title: "Y", automation: { ...link, forVersion: 4 }, history }));
    assert.equal((await syncProject(b.db, b.project)).applied, 1);
    const mine = listCases(b.db, b.project)[0]!;
    assert.ok(mine.version < 4, "the histories merged to fewer than 4 versions here");
    assert.equal(mine.automation!.forVersion, mine.version, "lowered to the local version");
    const saved = updateCase(b.db, mine.id, { title: "Z" });
    assert.equal(saved.title, "Z");
    assert.equal(saved.version, mine.version + 1);
  });
});

test("a save keeps a stored link that is ahead of the version, and still refuses a new one that is", async () => {
  await withTeam(async (a) => {
    const item = listCases(a.db, a.project)[0]!;
    a.db.prepare("UPDATE cases SET automation = ? WHERE id = ?").run(JSON.stringify({ ...link, forVersion: 9 }), item.id);
    assert.equal(updateCase(a.db, item.id, { title: "Renamed" }).automation!.forVersion, 9);
    assert.throws(() => updateCase(a.db, item.id, { automation: { ...link, forVersion: 10 } }), { code: "invalid" });
  });
});

test("a file marked case.v1 ignores v2 keys and step data", async () => {
  await withTeam(async (a, b, file) => {
    const id = listCases(a.db, a.project)[0]!.id;
    const body = JSON.parse(await readFile(file(id), "utf8"));
    const steps = [{ action: "Open", expected: "Shows", data: "leak-me" }, { action: "Two", expected: "Done" }];
    await writeFile(
      file(id),
      JSON.stringify({ ...body, format: "test-bench.case.v1", title: "Changed", steps, objective: "leak", executionType: "automated", automation: { ...link, forVersion: 1 } }),
    );
    assert.equal((await syncProject(b.db, b.project)).applied, 1);
    const mine = listCases(b.db, b.project)[0]!;
    assert.equal(mine.title, "Changed");
    assert.deepEqual([mine.objective, mine.executionType, mine.automation, mine.steps[0]!.data], ["", "manual", null, ""]);
  });
});

test("the link-only sync path still merges the remote history", async () => {
  await withTeam(async (a, b, file) => {
    const id = listCases(a.db, a.project)[0]!.id;
    const body = JSON.parse(await readFile(file(id), "utf8"));
    const old = { version: 1, at: "2026-01-01T10:00:00.000Z", author: "Alice", data: snap("Old") };
    await writeFile(file(id), JSON.stringify({ ...body, format: "test-bench.case.v2", automation: { ...link, forVersion: 1 }, history: [old, ...body.history] }));
    assert.equal((await syncProject(b.db, b.project)).applied, 1);
    const mine = listCases(b.db, b.project)[0]!;
    assert.equal(mine.title, "X");
    assert.deepEqual([mine.automation!.forVersion, mine.version], [1, 3]);
    assert.ok(caseVersions(b.db, mine.id).some((row) => row.title === "Old"), "the older entry was imported");
  });
});

test("importing an export whose link is ahead creates the case at version 1 and updates one without failing", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-fix-import-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const from = createProject(db, { name: "From" }).id;
    const source = createCase(db, from, { key: "TC01", title: "One", steps: [{ action: "Open", expected: "Shows" }] });
    updateCase(db, source.id, { title: "Two" });
    updateCase(db, source.id, { title: "Three" });
    updateCase(db, source.id, { automation: link });
    const exported = canonicalCases([getCase(db, source.id)]);
    assert.equal(getCase(db, source.id).automation!.forVersion, 3);

    const fresh = createProject(db, { name: "Fresh" }).id;
    assert.deepEqual(importCanonicalCases(db, fresh, exported as never), { created: 1, updated: 0, unchanged: 0 });
    const made = listCases(db, fresh)[0]!;
    assert.deepEqual([made.version, made.automation!.forVersion], [1, 1]);

    // Existing case at version 1: new content makes version 2, and the link comes down to it.
    const other = createProject(db, { name: "Other" }).id;
    createCase(db, other, { key: "TC01", title: "Old", steps: [{ action: "Open", expected: "Shows" }] });
    assert.equal(importCanonicalCases(db, other, exported as never).updated, 1);
    const existing = listCases(db, other)[0]!;
    assert.deepEqual([existing.version, existing.automation!.forVersion], [2, 2]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a v1 import onto an existing case keeps its step data and makes no version", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-fix-v1-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "P" }).id;
    const made = createCase(db, project, { key: "TC01", title: "One", folder: "Auth", steps: [{ action: "Open", expected: "Shows", data: "user: bob" }] });
    const v1 = { id: "TC01", module: "Auth", title: "One", category: "functional", priority: "medium", preconditions: [], steps: [{ action: "Open", expected: "Shows" }], tags: [] };
    assert.deepEqual(importCanonicalCases(db, project, [v1]), { created: 0, updated: 0, unchanged: 1 });
    const after = getCase(db, made.id);
    assert.deepEqual([after.version, after.steps[0]!.data], [1, "user: bob"]);
    // A changed step does not borrow the old data.
    importCanonicalCases(db, project, [{ ...v1, steps: [{ action: "Open", expected: "Different" }] }]);
    assert.equal(getCase(db, made.id).steps[0]!.data, "");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
