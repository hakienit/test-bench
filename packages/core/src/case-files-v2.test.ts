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
  createRequirement,
  type Db,
  getCase,
  importCanonicalCases,
  InputError,
  joinShareFolder,
  listCases,
  openDb,
  prepareDataDir,
  setTesterName,
  syncCase,
  syncProject,
  updateCase,
} from "./index.ts";

// TB-050b (ADR 0030): import semantics per schema, and the shared case file v2.

async function withDb(work: (db: Db, projectId: string) => void | Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-files-v2-"));
  const db = openDb(await prepareDataDir(base));
  try {
    await work(db, createProject(db, { name: "Files" }).id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

const v1 = { id: "K01", module: "Auth", title: "Sign in", category: "functional", priority: "high", preconditions: [], steps: [{ action: "a", expected: "e" }], tags: [] };
const audits = (db: Db, action: string) => (db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = ?").get(action) as { n: number }).n;

test("TB-050b: a v1 case keeps the new fields; a v2 case is the whole truth; export imports back unchanged", async () => {
  await withDb((db, projectId) => {
    const item = createCase(db, projectId, { key: "K01", title: "Sign in", folder: "Auth", category: "functional", priority: "high", steps: [{ action: "a", expected: "e" }], objective: "Reach the workspace", testData: ["user"] });
    assert.deepEqual(importCanonicalCases(db, projectId, [v1]), { created: 0, updated: 0, unchanged: 1 });
    assert.deepEqual([getCase(db, item.id).objective, getCase(db, item.id).version], ["Reach the workspace", 1]);

    const [exported] = canonicalCases(listCases(db, projectId));
    assert.deepEqual(importCanonicalCases(db, projectId, [exported!]), { created: 0, updated: 0, unchanged: 1 });
    assert.deepEqual(importCanonicalCases(db, projectId, [{ ...exported!, objective: "", testData: [] }]), { created: 0, updated: 1, unchanged: 0 });
    assert.deepEqual([getCase(db, item.id).objective, getCase(db, item.id).testData, getCase(db, item.id).version], ["", [], 2]);

    // A link change alone is an update without a version.
    const link = { specFile: "e2e/a.spec.ts", testTitle: "K01 signs in", commit: null, forVersion: 2 };
    assert.deepEqual(importCanonicalCases(db, projectId, [{ ...exported!, objective: "", testData: [], automation: link }]), { created: 0, updated: 1, unchanged: 0 });
    assert.deepEqual([getCase(db, item.id).automation, getCase(db, item.id).version], [link, 2]);
    // Empty status keeps the current one.
    updateCase(db, item.id, { status: "deprecated" });
    importCanonicalCases(db, projectId, [{ ...canonicalCases(listCases(db, projectId))[0]!, status: "" }]);
    assert.equal(getCase(db, item.id).status, "deprecated");
  });
});

test("TB-050b: an import error names the case key and the field, and nothing of the file is saved", async () => {
  await withDb((db, projectId) => {
    const refused = (cases: Parameters<typeof importCanonicalCases>[2], field: string, code: string) =>
      assert.throws(() => importCanonicalCases(db, projectId, cases), (e: unknown) => e instanceof InputError && e.field === field && e.code === code && !e.message.includes("secret"));
    refused([{ ...v1, id: "K02" }, { ...v1, executionType: "automated", automation: null }], "K01.automation", "automation-link-required");
    refused([{ ...v1, requirementKeys: ["NOPE"] }], "K01.requirementKeys", "unknown-requirement");
    refused([{ ...v1, estimateMinutes: "secret" }], "K01.estimateMinutes", "invalid");
    assert.equal(listCases(db, projectId).length, 0);
  });
});

test("TB-050b: the shared file stays v1 for a default case, becomes v2 with a new field, and a link-only change syncs without a version", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-share-v2-"));
  const folder = join(base, "shared");
  const open: Db[] = [];
  const install = async (name: string) => {
    const dataDir = await prepareDataDir(join(base, name));
    const db = openDb(dataDir);
    open.push(db);
    setTesterName(db, name);
    return { db, dataDir };
  };
  try {
    await mkdir(folder);
    const a = await install("Alice");
    const projectA = createProject(a.db, { name: "Team" }).id;
    createRequirement(a.db, projectA, { key: "REQ-1", title: "Sign in" });
    const item = createCase(a.db, projectA, { key: "TC01", title: "One", steps: [{ action: "a", expected: "e" }] });
    await connectShareFolder(a.db, a.dataDir, projectA, folder);
    const read = async () => JSON.parse(await readFile(join(folder, "cases", item.id + ".json"), "utf8"));
    const first = await read();
    assert.equal(first.format, "test-bench.case.v1");
    assert.deepEqual(Object.keys(first), ["format", "id", "key", "title", "folder", "category", "priority", "owner", "preconditions", "steps", "tags", "status", "requirementKeys", "updatedBy", "updatedAt", "history"]);

    const b = await install("Bob");
    const joined = await joinShareFolder(b.db, b.dataDir, folder);
    const projectB = joined.project.id;
    const caseB = () => listCases(b.db, projectB).find((c) => c.key === "TC01")!;

    updateCase(a.db, item.id, { objective: "Reach it", steps: [{ action: "a", expected: "e", data: "user" }] });
    await syncCase(a.db, item.id);
    const second = await read();
    assert.equal(second.format, "test-bench.case.v2");
    assert.equal(second.objective, "Reach it");
    await syncProject(b.db, projectB);
    assert.deepEqual([caseB().objective, caseB().steps[0]!.data, caseB().version], ["Reach it", "user", 2]);
    assert.deepEqual(caseVersions(b.db, caseB().id).map((v) => [v.version, v.author]), [[2, "Alice"], [1, "Alice"]]);

    // Link only: B gets the link, its version, updatedAt and history stay; the audit has case.automation.
    const before = caseB();
    updateCase(a.db, item.id, { automation: { specFile: "e2e/a.spec.ts", testTitle: "TC01 one" } });
    await syncCase(a.db, item.id);
    const pulled = await syncProject(b.db, projectB);
    assert.deepEqual([pulled.applied, pulled.conflicts], [1, 0]);
    const after = caseB();
    assert.deepEqual(after.automation, { specFile: "e2e/a.spec.ts", testTitle: "TC01 one", commit: null, forVersion: 2 });
    assert.deepEqual([after.version, after.updatedAt], [before.version, before.updatedAt]);
    assert.equal(caseVersions(b.db, after.id).length, 2);
    assert.equal(audits(b.db, "case.automation"), 1);
    const snapshots = b.db.prepare("SELECT data FROM case_versions WHERE case_id = ?").all(after.id) as Array<{ data: string }>;
    assert.ok(snapshots.every((row) => !("automation" in JSON.parse(row.data))));
    assert.deepEqual([(await syncProject(b.db, projectB)).written, (await syncProject(a.db, projectA)).applied], [0, 0], "in step");

    // A newer format is left alone and listed.
    const v3 = join(folder, "cases", "00000000-0000-4000-8000-000000000000.json");
    await writeFile(v3, JSON.stringify({ ...(await read()), format: "test-bench.case.v3", id: "00000000-0000-4000-8000-000000000000" }));
    const raw = await readFile(v3, "utf8");
    const result = await syncProject(b.db, projectB);
    assert.ok(result.attention.some((entry) => entry.reason === "unknown-file" && entry.file.endsWith("00000000-0000-4000-8000-000000000000.json")));
    assert.equal(await readFile(v3, "utf8"), raw);
  } finally {
    for (const db of open) db.close();
    await rm(base, { recursive: true, force: true });
  }
});
