import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import fsp, { copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  caseVersions,
  ConflictError,
  connectShareFolder,
  createCase,
  createCycle,
  cycleItems,
  createIngestToken,
  createProject,
  createRequirement,
  createRun,
  type Db,
  deleteCase,
  deleteRequirement,
  disconnectShareFolder,
  getCase,
  getTesterName,
  importCanonicalCases,
  joinShareFolder,
  linkDefect,
  listCases,
  listRequirements,
  openDb,
  prepareDataDir,
  recordResults,
  resolveShare,
  setQuarantine,
  setTesterName,
  setTracker,
  SHARE_LIMITS,
  shareStatus,
  suggestTesterName,
  syncCase,
  syncDeletedCase,
  syncProject,
  updateCase,
} from "./index.ts";

// TB-032 (ADR 0018): two databases stand in for two installs sharing one folder.

type Install = { db: Db; dataDir: string; project: string };

async function withFolder(work: (env: { base: string; folder: string; install: (name: string, tester?: string | null) => Promise<Install> }) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-share-"));
  const folder = join(base, "shared");
  await mkdir(folder);
  const open: Db[] = [];
  try {
    await work({
      base,
      folder,
      install: async (name, tester = name) => {
        const dataDir = await prepareDataDir(join(base, name));
        const db = openDb(dataDir);
        open.push(db);
        if (tester) setTesterName(db, tester);
        return { db, dataDir, project: createProject(db, { name: "Team" }).id };
      },
    });
  } finally {
    for (const db of open) db.close();
    await rm(base, { recursive: true, force: true });
  }
}

/** A teammate's install that joined the folder; its project id is the joined one. */
async function join2(env: { install: (name: string, tester?: string) => Promise<Install>; folder: string }, name: string, tester = "Bob"): Promise<Install> {
  const other = await env.install(name, tester);
  other.db.prepare("DELETE FROM projects WHERE id = ?").run(other.project);
  const joined = await joinShareFolder(other.db, other.dataDir, env.folder);
  return { ...other, project: joined.project.id };
}

async function files(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }))
    if (entry.isDirectory()) out.push(...(await files(join(dir, entry.name), prefix + entry.name + "/")));
    else out.push(prefix + entry.name);
  return out.sort();
}

const caseFile = (folder: string, shareId: string) => join(folder, "cases", shareId + ".json");
const readCase = async (folder: string, shareId: string) => JSON.parse(await readFile(caseFile(folder, shareId), "utf8"));
const byKey = (db: Db, project: string, key: string) => listCases(db, project).find((item) => item.key === key);

test("TB-032: tester name is stored per install, validated, and authors each new version (AC31, AC32)", async () => {
  await withFolder(async ({ install }) => {
    const a = await install("a", null);
    assert.equal(getTesterName(a.db), null);
    const before = createCase(a.db, a.project, { key: "TC01", title: "No name yet" });
    assert.equal(before.updatedBy, "", "no tester name: empty author, as on hosted instances");
    assert.throws(() => setTesterName(a.db, ""), { field: "name", code: "required" });
    assert.throws(() => setTesterName(a.db, "x".repeat(81)), { field: "name", code: "too-long" });
    assert.throws(() => setTesterName(a.db, "a\u0001b"), { field: "name", code: "invalid" });
    assert.equal(setTesterName(a.db, " Alice "), "Alice");
    updateCase(a.db, before.id, { title: "By Alice" });
    setTesterName(a.db, "Alice B");
    const after = updateCase(a.db, before.id, { title: "By Alice B" });
    assert.equal(after.updatedBy, "Alice B");
    assert.deepEqual(caseVersions(a.db, before.id).map((version) => [version.version, version.author, version.title]), [
      [3, "Alice B", "By Alice B"],
      [2, "Alice", "By Alice"],
      [1, "", "No name yet"],
    ]);
    assert.equal(typeof suggestTesterName(), "string");
    assert.ok(suggestTesterName().length <= 80);
  });
});

test("TB-032 AC2-AC4: connect checks the tester name, then the path; a refusal writes nothing and keeps the settings", async () => {
  await withFolder(async ({ base, folder, install }) => {
    const c = await install("c", null);
    const early = createCase(c.db, c.project, { key: "TC01", title: "Before a name" });
    const refuse = (path: unknown, field: string, code: string) => assert.rejects(connectShareFolder(c.db, c.dataDir, c.project, path), { field, code });
    await refuse(folder, "tester", "tester-name-required");
    assert.deepEqual(await readdir(folder), [], "AC4: no file written");
    setTesterName(c.db, "Carol");
    await refuse("", "path", "required");
    await refuse("x".repeat(1025), "path", "too-long");
    await refuse("shared", "path", "share-folder-invalid");
    await refuse(c.dataDir, "path", "share-folder-invalid");
    await mkdir(join(c.dataDir, "inside"));
    await refuse(join(c.dataDir, "inside"), "path", "share-folder-invalid");
    await refuse(base, "path", "share-folder-invalid");
    await refuse(join(base, "missing"), "path", "share-folder-unavailable");
    await writeFile(join(base, "file.txt"), "x");
    await refuse(join(base, "file.txt"), "path", "share-folder-unavailable");
    const broken = join(base, "broken");
    await mkdir(broken);
    await writeFile(join(broken, "test-bench.json"), "{");
    await refuse(broken, "path", "share-folder-invalid");
    assert.deepEqual(shareStatus(c.db, c.project), { folder: null, lastSync: null, items: [] });
    assert.deepEqual(await readdir(folder), []);

    await connectShareFolder(c.db, c.dataDir, c.project, folder);
    assert.equal((await readCase(folder, early.id)).updatedBy, "Carol", "a case saved before any name is shared under the sharing tester");
    const other = createProject(c.db, { name: "Other" });
    await assert.rejects(connectShareFolder(c.db, c.dataDir, other.id, folder), { field: "path", code: "share-folder-invalid" }, "one local project per folder");
    await assert.rejects(syncProject(c.db, other.id), { field: "path", code: "share-folder-not-set" });
  });
});

test("TB-032 AC1, AC5, AC7, AC8: the folder holds whitelisted fields only, deterministic bytes, and unchanged files are not rewritten", async () => {
  await withFolder(async ({ folder, install }) => {
    const a = await install("a", "Alice");
    createRequirement(a.db, a.project, { key: "REQ-1", title: "Sign in", url: "https://example.com/req/1" });
    const item = createCase(a.db, a.project, {
      key: "TC01",
      title: "Sign in works",
      folder: "Auth",
      category: "security",
      priority: "high",
      owner: "Alice",
      preconditions: ["An account"],
      steps: [{ action: "Open", expected: "Form shows" }],
      tags: ["smoke"],
      status: "draft",
      requirementKeys: ["REQ-1"],
    });
    updateCase(a.db, item.id, { status: "ready" });
    // Per-install data that must never reach the folder (AC5).
    a.db.prepare("INSERT INTO secrets (id, project_id, environment_id, name, kind, version, sealed, updated_at) VALUES (?, ?, NULL, 'CANARY_SECRET', 'env', 1, ?, ?)")
      .run(randomUUID(), a.project, Buffer.from("CANARY-sealed-value"), new Date().toISOString());
    setTracker(a.db, a.project, { kind: "gitlab", baseUrl: "https://gitlab.example.com", projectKey: "CANARY-key", tokenSecret: "CANARY_TOKEN" });
    createIngestToken(a.db, a.project, "CANARY-ingest");
    createRun(a.db, { projectId: a.project, suiteId: null, label: "CANARY-run" });
    const cycle = createCycle(a.db, a.project, { name: "CANARY-cycle", caseIds: [item.id] });
    recordResults(a.db, cycle.id, [{ caseId: item.id, status: "failed", note: "CANARY-note" }]);
    linkDefect(a.db, a.project, { key: "CANARY-1", title: "CANARY defect", caseKey: "TC01" });
    setQuarantine(a.db, a.project, { caseKey: "TC01", reason: "CANARY reason", owner: "CANARY owner" });

    const result = await connectShareFolder(a.db, a.dataDir, a.project, folder);
    assert.equal(result.ok, true);
    assert.equal(result.written, 3, "project, case and requirement files");
    const names = await files(folder);
    assert.equal(names.length, 3);
    assert.deepEqual(names.filter((name) => !name.startsWith("requirements/")), [`cases/${item.id}.json`, "test-bench.json"]);
    assert.match(names[1]!, /^requirements\/[0-9a-f]{32}\.json$/);
    for (const name of names) {
      const raw = await readFile(join(folder, name), "utf8");
      assert.doesNotMatch(raw, /CANARY|\r/, name);
      assert.ok(raw.endsWith("}\n"));
    }
    assert.deepEqual(JSON.parse(await readFile(join(folder, "test-bench.json"), "utf8")), { format: "test-bench.share.v1", projectId: a.project, name: "Team" });
    const file = await readCase(folder, item.id);
    assert.deepEqual(Object.keys(file), [
      "format", "id", "key", "title", "folder", "category", "priority", "owner", "preconditions", "steps", "tags", "status", "requirementKeys", "updatedBy", "updatedAt", "history",
    ]);
    assert.equal(file.updatedBy, "Alice");
    assert.deepEqual(file.requirementKeys, ["REQ-1"]);
    assert.deepEqual(file.history.map((entry: { version: number; author: string; data: { status: string } }) => [entry.version, entry.author, entry.data.status]), [
      [1, "Alice", "draft"],
      [2, "Alice", "ready"],
    ]);

    const before = await Promise.all(names.map(async (name) => (await stat(join(folder, name))).mtimeMs));
    const again = await syncProject(a.db, a.project);
    assert.deepEqual([again.ok, again.written, again.applied, again.conflicts], [true, 0, 0, 0]);
    assert.deepEqual(await Promise.all(names.map(async (name) => (await stat(join(folder, name))).mtimeMs)), before, "AC8: not rewritten");
    assert.deepEqual(shareStatus(a.db, a.project).lastSync, again);
  });
});

test("TB-032 AC29, AC10, AC11, AC19, AC24: join imports everything; a teammate's change arrives as a new version with their name", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    createRequirement(a.db, a.project, { key: "REQ-1", title: "Sign in" });
    const item = createCase(a.db, a.project, { key: "TC01", title: "One", requirementKeys: ["REQ-1"] });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);

    const b = await env.install("b", "Bob");
    b.db.prepare("DELETE FROM projects WHERE id = ?").run(b.project);
    const joined = await joinShareFolder(b.db, b.dataDir, env.folder);
    assert.equal(joined.project.name, "Team");
    assert.deepEqual(joined.imported, { cases: 1, requirements: 1 });
    const theirs = byKey(b.db, joined.project.id, "TC01")!;
    assert.equal(theirs.updatedBy, "Alice", "AC10");
    assert.deepEqual(theirs.requirementKeys, ["REQ-1"]);
    assert.deepEqual(caseVersions(b.db, theirs.id).map((version) => [version.version, version.author]), [[1, "Alice"]]);

    // AC24: the save hook writes the file before the save returns.
    updateCase(a.db, item.id, { title: "Two" });
    await syncCase(a.db, item.id);
    assert.equal((await readCase(env.folder, item.id)).title, "Two");
    const pulled = await syncProject(b.db, joined.project.id);
    assert.deepEqual([pulled.applied, pulled.written, pulled.conflicts], [1, 0, 0]);
    const updated = getCase(b.db, theirs.id);
    assert.deepEqual([updated.id, updated.title, updated.version, updated.updatedBy], [theirs.id, "Two", 2, "Alice"], "AC11: same case, new version");
    assert.deepEqual(caseVersions(b.db, theirs.id).map((version) => [version.version, version.author, version.title]), [
      [2, "Alice", "Two"],
      [1, "Alice", "One"],
    ]);

    // AC19: both save the same text: no conflict and no version from the sync.
    updateCase(a.db, item.id, { title: "Same" });
    await syncCase(a.db, item.id);
    updateCase(b.db, theirs.id, { title: "Same" });
    const same = await syncProject(b.db, joined.project.id);
    assert.deepEqual([same.applied, same.written, same.conflicts], [0, 0, 0]);
    assert.equal(getCase(b.db, theirs.id).version, 3, "only Bob's own save made a version");

    // A local project already named as the folder: connect it from there instead (AC30).
    const c = await env.install("c", "Carol");
    await assert.rejects(joinShareFolder(c.db, c.dataDir, env.folder), { field: "name", code: "taken" });
  });
});

test("TB-032 AC14-AC16: a case changed on both sides is a conflict; keep mine and take theirs keep both sides in the history", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "Base" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await join2(env, "b");
    const local = byKey(b.db, b.project, "TC01")!;

    updateCase(a.db, item.id, { title: "Alice 1" });
    await syncCase(a.db, item.id);
    updateCase(b.db, local.id, { title: "Bob 1" });
    await syncCase(b.db, local.id);
    assert.deepEqual(shareStatus(b.db, b.project).items.map((entry) => entry.state), ["pending"], "the folder moved on: not shared yet");
    const result = await syncProject(b.db, b.project);
    assert.equal(result.conflicts, 1, "AC14");
    assert.equal(getCase(b.db, local.id).title, "Bob 1");
    assert.equal((await readCase(env.folder, item.id)).title, "Alice 1");
    const [conflict] = shareStatus(b.db, b.project).items;
    assert.deepEqual({ ...conflict, at: undefined }, { shareId: item.id, caseId: local.id, key: "TC01", state: "conflict", reason: "changed-both", by: "Alice", at: undefined });

    await assert.rejects(resolveShare(b.db, b.project, { shareId: item.id, choice: "rename" }), { field: "choice", code: "invalid" });
    await assert.rejects(resolveShare(b.db, b.project, { shareId: randomUUID(), choice: "mine" }), /share item/);
    await resolveShare(b.db, b.project, { shareId: item.id, choice: "mine" });
    assert.equal((await readCase(env.folder, item.id)).title, "Bob 1", "AC15: the folder takes mine");
    const versions = caseVersions(b.db, local.id);
    assert.deepEqual(versions.map((version) => [version.version, version.author, version.title]).sort((x, y) => (x[0] as number) - (y[0] as number)), [
      [1, "Alice", "Base"],
      [2, "Bob", "Bob 1"],
      [3, "Alice", "Alice 1"],
      [4, "Bob", "Bob 1"],
    ], "the teammate's version is numbered after the local ones, mine is the newest");
    assert.equal(versions[0]!.version, 4);
    assert.deepEqual(shareStatus(b.db, b.project).items, []);
    await syncProject(a.db, a.project);
    assert.equal(getCase(a.db, item.id).title, "Bob 1");

    updateCase(a.db, item.id, { title: "Alice 2" });
    await syncCase(a.db, item.id);
    updateCase(b.db, local.id, { title: "Bob 2" });
    assert.equal((await syncProject(b.db, b.project)).conflicts, 1);
    await resolveShare(b.db, b.project, { shareId: item.id, choice: "theirs" });
    assert.equal(getCase(b.db, local.id).title, "Alice 2", "AC16");
    const history = caseVersions(b.db, local.id);
    assert.deepEqual([history[0]!.title, history[0]!.version], ["Alice 2", getCase(b.db, local.id).version], "the newest version is the current one");
    assert.ok(history.some((version) => version.title === "Bob 2" && version.author === "Bob"), "the tester's version stays readable");
    assert.equal((await syncProject(b.db, b.project)).conflicts, 0);
  });
});

test("TB-032 AC18: a key rename keeps the teammate's case, its id and history", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "Case" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await join2(env, "b");
    const local = byKey(b.db, b.project, "TC01")!;
    updateCase(a.db, item.id, { key: "TC02" });
    await syncCase(a.db, item.id);
    await syncProject(b.db, b.project);
    const renamed = getCase(b.db, local.id);
    assert.deepEqual([renamed.key, renamed.version], ["TC02", 2]);
    assert.equal(listCases(b.db, b.project).length, 1);
  });
});

test("TB-032 AC20-AC22: deletes travel as tombstones; an edited or executed case is not removed", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const [one, two, three, four] = ["TC01", "TC02", "TC03", "TC04"].map((key) => createCase(a.db, a.project, { key, title: key }));
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await join2(env, "b");
    const executed = byKey(b.db, b.project, "TC03")!;
    const planned = byKey(b.db, b.project, "TC04")!;
    const cycle = createCycle(b.db, b.project, { name: "Run 1", caseIds: [executed.id, planned.id] });
    recordResults(b.db, cycle.id, [{ caseId: executed.id, status: "passed" }]);
    const edited = byKey(b.db, b.project, "TC02")!;
    updateCase(b.db, edited.id, { title: "Bob kept this" });

    for (const item of [one!, two!, three!, four!]) {
      deleteCase(a.db, item.id);
      await syncDeletedCase(a.db, a.project, item.id);
      assert.equal((await readCase(env.folder, item.id)).deleted, true);
    }
    assert.equal(a.db.prepare("SELECT count(*) AS n FROM share_state WHERE kind = 'case'").get()!.n, 0, "tombstones written, nothing left to do");

    const result = await syncProject(b.db, b.project);
    assert.equal(result.applied, 1);
    assert.equal(byKey(b.db, b.project, "TC01"), undefined, "AC20");
    assert.deepEqual(
      shareStatus(b.db, b.project).items.map((item) => [item.key, item.state, item.reason, item.by]),
      [
        ["TC02", "conflict", "deleted-remote", "Alice"],
        ["TC03", "kept", "has-results", "Alice"],
        ["TC04", "kept", "has-results", "Alice"],
      ],
    );
    assert.ok(getCase(b.db, executed.id), "AC22: results stay");
    assert.ok(getCase(b.db, planned.id), "TB-049: a case in a cycle that has not run it stays too");

    await resolveShare(b.db, b.project, { shareId: two!.id, choice: "mine" });
    assert.equal((await readCase(env.folder, two!.id)).title, "Bob kept this", "AC21: keeping it writes it back");
    await syncProject(a.db, a.project);
    assert.equal(byKey(a.db, a.project, "TC02")?.title, "Bob kept this");
    // TB-049: taking the teammate's delete would cascade the cycle results away, so it is refused.
    for (const item of [three!, four!])
      await assert.rejects(resolveShare(b.db, b.project, { shareId: item.id, choice: "theirs" }), (e: unknown) => e instanceof ConflictError && e.message === "case-in-cycle");
    assert.ok(byKey(b.db, b.project, "TC03") && byKey(b.db, b.project, "TC04"));
    assert.equal(cycleItems(b.db, cycle.id).find((i) => i.caseId === executed.id)?.status, "passed");
    assert.deepEqual(shareStatus(b.db, b.project).items.map((item) => item.key), ["TC03", "TC04"]);
  });
});

test("TB-032 AC17: two cases with one key both stay; the incoming one waits as key-clash until renamed", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await join2(env, "b");
    const mine = createCase(a.db, a.project, { key: "TC09", title: "From Alice" });
    await syncCase(a.db, mine.id);
    const theirs = createCase(b.db, b.project, { key: "TC09", title: "From Bob" });
    await syncCase(b.db, theirs.id);

    const result = await syncProject(b.db, b.project);
    assert.equal(result.applied, 0);
    assert.deepEqual(shareStatus(b.db, b.project).items.map((item) => [item.shareId, item.caseId, item.key, item.state, item.by]), [[mine.id, null, "TC09", "key-clash", "Alice"]]);
    assert.equal(listCases(b.db, b.project).length, 1, "not stored before the rename");

    await assert.rejects(resolveShare(b.db, b.project, { shareId: mine.id, choice: "mine" }), { field: "choice", code: "invalid" });
    await assert.rejects(resolveShare(b.db, b.project, { shareId: mine.id, choice: "rename", key: "bad key" }), { field: "key", code: "invalid-case-key" });
    await assert.rejects(resolveShare(b.db, b.project, { shareId: mine.id, choice: "rename", key: "TC09" }), { field: "key", code: "taken" });
    await assert.rejects(resolveShare(b.db, b.project, { shareId: mine.id, choice: "rename" }), { field: "key", code: "required" });
    await resolveShare(b.db, b.project, { shareId: mine.id, choice: "rename", key: "TC10" });
    const renamed = byKey(b.db, b.project, "TC10")!;
    assert.deepEqual(caseVersions(b.db, renamed.id).map((version) => [version.author, version.key]), [["Bob", "TC10"], ["Alice", "TC09"]]);
    assert.equal((await readCase(env.folder, mine.id)).key, "TC10");
    assert.deepEqual(shareStatus(b.db, b.project).items, []);

    await syncProject(a.db, a.project);
    assert.deepEqual(listCases(a.db, a.project).map((item) => [item.key, item.title]), [["TC09", "From Bob"], ["TC10", "From Alice"]]);
  });
});

test("TB-032 AC17, AC30: after connect a case never written to the folder is not linked by key; the teammate's same-key case waits as key-clash", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await join2(env, "b");

    // Created while the folder is unreachable (AC25), and imported without a save hook.
    await rename(env.folder, env.folder + "-away");
    const offline = createCase(a.db, a.project, { key: "TC51", title: "Login" });
    await syncCase(a.db, offline.id);
    await rename(env.folder + "-away", env.folder);
    const imported = importCanonicalCases(a.db, a.project, [{ id: "TC52", module: "Auth", title: "Import", category: "functional", priority: "medium", preconditions: [], steps: [], tags: [] }]);
    assert.equal(imported.created, 1);
    const importedCase = byKey(a.db, a.project, "TC52")!;
    const [first, second] = [createCase(b.db, b.project, { key: "TC51", title: "Logout" }), createCase(b.db, b.project, { key: "TC52", title: "Other" })];
    await syncCase(b.db, first.id);
    await syncCase(b.db, second.id);

    const result = await syncProject(a.db, a.project);
    assert.equal(result.conflicts, 0);
    assert.deepEqual(
      shareStatus(a.db, a.project).items.map((item) => [item.shareId, item.caseId, item.key, item.state, item.by]),
      [[first.id, null, "TC51", "key-clash", "Bob"], [second.id, null, "TC52", "key-clash", "Bob"]],
    );
    assert.deepEqual(listCases(a.db, a.project).map((item) => [item.key, item.title]), [["TC51", "Login"], ["TC52", "Import"]]);
    assert.equal(a.db.prepare("SELECT share_id FROM cases WHERE id = ?").get(offline.id)!.share_id, offline.id, "keeps its own share id");
    assert.equal(a.db.prepare("SELECT share_id FROM cases WHERE id = ?").get(importedCase.id)!.share_id, importedCase.id);
    assert.equal((await readCase(env.folder, offline.id)).title, "Login", "shared under its own id");
    assert.equal((await readCase(env.folder, first.id)).title, "Logout", "the teammate's file is untouched");
  });
});

test("TB-032 AC30: connecting a project with the same keys links them: same content without a version, different content as a conflict", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const same = createCase(a.db, a.project, { key: "TC01", title: "Same" });
    createCase(a.db, a.project, { key: "TC02", title: "Alice's" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const c = await env.install("c", "Carol");
    const local = createCase(c.db, c.project, { key: "TC01", title: "Same" });
    createCase(c.db, c.project, { key: "TC02", title: "Carol's" });
    const result = await connectShareFolder(c.db, c.dataDir, c.project, env.folder);
    assert.deepEqual([result.conflicts, result.applied, result.written], [1, 0, 0]);
    assert.equal(c.db.prepare("SELECT share_id FROM cases WHERE id = ?").get(local.id)!.share_id, same.id);
    assert.equal(getCase(c.db, local.id).version, 1, "linked without a version");
    assert.deepEqual(shareStatus(c.db, c.project).items.map((item) => [item.key, item.state, item.reason]), [["TC02", "conflict", "changed-both"]]);
    assert.equal((await files(env.folder)).length, 3, "no second file per key");
  });
});

test("TB-032 AC12, AC13: invalid files are skipped with the API's field code or need attention; every other file applies", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const at = new Date().toISOString();
    const good = (id: string, change: Record<string, unknown> = {}) =>
      JSON.stringify({ format: "test-bench.case.v1", id, key: "TC50", title: "Fine", updatedBy: "Zoe", updatedAt: at, history: [], ...change });
    const put = async (name: string, body: string) => writeFile(join(env.folder, "cases", name), body);
    await mkdir(join(env.folder, "cases"), { recursive: true });
    const ids = Array.from({ length: 9 }, () => randomUUID()).sort();
    const expected: Record<string, [string, string]> = {};
    const skip = async (index: number, change: Record<string, unknown>, field: string, error: string) => {
      await put(ids[index] + ".json", good(ids[index]!, { key: `TC6${index}`, ...change }));
      expected[`cases/${ids[index]}.json`] = [field, error];
    };
    await skip(0, { title: "" }, "title", "required");
    await skip(1, { category: "unknown" }, "category", "invalid");
    await skip(2, { steps: Array.from({ length: 101 }, () => ({ action: "a", expected: "b" })) }, "steps", "invalid");
    await skip(3, { key: "bad key" }, "key", "invalid-case-key");
    await skip(4, { requirementKeys: ["NOPE-1"] }, "requirementKeys", "unknown-requirement");
    await put(ids[5] + ".json", "{ not json");
    await put(ids[6] + ".json", good(ids[6]!).replace("{", "{\n<<<<<<< HEAD\n"));
    await put(ids[7] + "-LAPTOP.json", good(ids[7]!));
    await put("notes.json", "{}");
    await put(ids[8] + ".json", good(randomUUID()));
    await put(".hidden.json", "{");
    await put("readme.txt", "x");
    await put(randomUUID() + ".json", "x".repeat(8 * 1024 * 1024 + 1).replace(/^x/, "{"));
    const fine = randomUUID();
    await put(fine + ".json", good(fine));

    const result = await syncProject(a.db, a.project);
    assert.equal(result.ok, true);
    assert.equal(result.applied, 1);
    assert.deepEqual(listCases(a.db, a.project).map((item) => [item.key, item.updatedBy]), [["TC50", "Zoe"]]);
    assert.deepEqual(Object.fromEntries(result.skipped.map((item) => [item.file, [item.field, item.error]])), expected);
    assert.deepEqual(
      result.attention.map((item) => [item.file.replace(/[0-9a-f-]{36}/, "<id>"), item.reason]).sort(),
      [
        ["cases/<id>-LAPTOP.json", "conflicted-copy"],
        ["cases/<id>.json", "conflict-markers"],
        ["cases/<id>.json", "invalid-json"],
        ["cases/<id>.json", "too-large"],
        ["cases/<id>.json", "unknown-file"],
        ["cases/notes.json", "unknown-file"],
      ],
    );
    assert.deepEqual(await readFile(join(env.folder, "cases", ids[5] + ".json"), "utf8"), "{ not json", "a file needing attention is never overwritten");
  });
});

test("TB-032 AC25, AC26: an unreachable folder changes nothing locally; saves stay pending until the next sync writes them", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const moved = env.folder + "-away";
    await rename(env.folder, moved);

    updateCase(a.db, item.id, { title: "Offline" });
    await syncCase(a.db, item.id);
    assert.deepEqual(shareStatus(a.db, a.project).items.map((entry) => [entry.key, entry.state, entry.reason, entry.by]), [["TC01", "pending", null, null]]);
    const offline = await syncProject(a.db, a.project);
    assert.deepEqual([offline.ok, offline.error, offline.written, offline.applied], [false, "share-folder-unavailable", 0, 0]);
    assert.equal(getCase(a.db, item.id).title, "Offline");
    assert.deepEqual(shareStatus(a.db, a.project).lastSync, offline);

    await rename(moved, env.folder);
    const back = await syncProject(a.db, a.project);
    assert.deepEqual([back.ok, back.written], [true, 1]);
    assert.equal((await readCase(env.folder, item.id)).title, "Offline");
    assert.deepEqual(shareStatus(a.db, a.project).items, []);

    // A missing file is never a delete: it is written again.
    await rm(caseFile(env.folder, item.id));
    assert.equal((await syncProject(a.db, a.project)).written, 1);
    assert.equal(getCase(a.db, item.id).title, "Offline");

    // Another project's test-bench.json: refused, nothing changed.
    await writeFile(join(env.folder, "test-bench.json"), JSON.stringify({ format: "test-bench.share.v1", projectId: randomUUID(), name: "Other" }));
    const foreign = await syncProject(a.db, a.project);
    assert.deepEqual([foreign.ok, foreign.error], [false, "share-folder-invalid"]);
    await assert.rejects(resolveShare(a.db, a.project, { shareId: item.id, choice: "mine" }), /share item/);
  });
});

test("TB-032: sync needs a tester name; disconnect forgets the folder and leaves its files", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    createCase(a.db, a.project, { key: "TC01", title: "One" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    a.db.prepare("DELETE FROM meta WHERE key = 'tester_name'").run();
    await assert.rejects(syncProject(a.db, a.project), { field: "tester", code: "tester-name-required" });
    assert.equal(shareStatus(a.db, a.project).lastSync?.error, "tester-name-required");
    const before = await files(env.folder);
    disconnectShareFolder(a.db, a.project);
    assert.deepEqual(shareStatus(a.db, a.project), { folder: null, lastSync: null, items: [] });
    assert.equal(a.db.prepare("SELECT count(*) AS n FROM share_state").get()!.n, 0);
    assert.deepEqual(await files(env.folder), before);
    await assert.rejects(syncProject(a.db, a.project), { field: "path", code: "share-folder-not-set" });
  });
});

test("TB-032: deletes made offline reach the folder at the next sync; a case the teammate changed since comes back", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const [gone, changed] = ["TC01", "TC02"].map((key) => createCase(a.db, a.project, { key, title: key }));
    const requirement = createRequirement(a.db, a.project, { key: "REQ-1", title: "Old" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await join2(env, "b");

    await rename(env.folder, env.folder + "-away");
    deleteCase(a.db, gone!.id);
    deleteCase(a.db, changed!.id);
    await syncDeletedCase(a.db, a.project, gone!.id);
    deleteRequirement(a.db, requirement.id);
    await rename(env.folder + "-away", env.folder);
    const theirs = byKey(b.db, b.project, "TC02")!;
    updateCase(b.db, theirs.id, { title: "Bob still needs it" });
    await syncCase(b.db, theirs.id);

    const result = await syncProject(a.db, a.project);
    assert.deepEqual([result.written, result.applied], [2, 1], "two tombstones; the changed case is taken back");
    assert.equal((await readCase(env.folder, gone!.id)).deleted, true);
    assert.equal(byKey(a.db, a.project, "TC02")?.title, "Bob still needs it");
    assert.deepEqual(listRequirements(a.db, a.project), []);

    const pulled = await syncProject(b.db, b.project);
    assert.equal(pulled.applied, 2);
    assert.deepEqual(listCases(b.db, b.project).map((item) => item.key), ["TC02"]);
    assert.deepEqual(listRequirements(b.db, b.project), []);
  });
});

/** Runs `work` with one fs/promises function wrapped, as share.ts sees it; restored after. */
async function patched<K extends "lstat" | "rename">(name: K, wrap: (original: (typeof fsp)[K]) => (typeof fsp)[K], work: () => Promise<void>) {
  const original = fsp[name];
  fsp[name] = wrap(original);
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    fsp[name] = original;
    syncBuiltinESMExports();
  }
}

test("TB-032: a teammate's link at a case file is replaced, never followed", async (t) => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    // The link's target holds the very bytes the save writes: only a followed link would look up to date.
    const outside = join(env.base, "outside.json");
    await copyFile(caseFile(env.folder, item.id), outside);
    await rm(caseFile(env.folder, item.id));
    try {
      await symlink(outside, caseFile(env.folder, item.id), "file");
    } catch (error) {
      if ((error as { code?: string }).code !== "EPERM") throw error;
      return t.skip("the OS refuses to create a symbolic link");
    }
    const before = await readFile(outside, "utf8");
    await syncCase(a.db, item.id);
    assert.ok((await lstat(caseFile(env.folder, item.id))).isFile(), "the link is replaced by a regular file");
    assert.equal(await readFile(caseFile(env.folder, item.id), "utf8"), before);
    assert.equal(await readFile(outside, "utf8"), before, "the link's target is untouched");
    assert.deepEqual(shareStatus(a.db, a.project).items, []);
  });
});

test("TB-032: a subfolder turned into a link after the folder check gets no write; the save stays pending", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const outside = join(env.base, "elsewhere");
    updateCase(a.db, item.id, { title: "Two" });
    let swapped = false;
    // The swap happens when the hook reads the case file, after unreachable() passed.
    await patched(
      "lstat",
      (original) =>
        ((path: string, ...rest: []) => {
          if (!swapped && String(path).endsWith(`${item.id}.json`)) {
            swapped = true;
            renameSync(join(env.folder, "cases"), join(env.folder, "cases-moved"));
            mkdirSync(outside);
            symlinkSync(outside, join(env.folder, "cases"), "junction");
          }
          return original(path, ...rest);
        }) as typeof original,
      () => syncCase(a.db, item.id),
    );
    assert.equal(swapped, true);
    assert.deepEqual(await readdir(outside), [], "nothing written through the link");
    assert.deepEqual(shareStatus(a.db, a.project).items.map((entry) => [entry.key, entry.state]), [["TC01", "pending"]]);
    assert.deepEqual((await syncProject(a.db, a.project)).error, "share-folder-invalid");
  });
});

test("TB-032 AC25: a case saved again while its file is written stays pending; the next sync writes the newer content", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    updateCase(a.db, item.id, { title: "Two" });
    let saved = false;
    await patched(
      "rename",
      (original) =>
        (async (from: string, to: string) => {
          if (!saved && String(to).endsWith(`${item.id}.json`)) {
            saved = true;
            updateCase(a.db, item.id, { title: "Three" });
          }
          return original(from, to);
        }) as typeof original,
      () => syncCase(a.db, item.id),
    );
    assert.equal(saved, true);
    assert.equal((await readCase(env.folder, item.id)).title, "Two");
    assert.deepEqual(shareStatus(a.db, a.project).items.map((entry) => [entry.key, entry.state]), [["TC01", "pending"]]);
    assert.equal((await syncProject(a.db, a.project)).written, 1);
    assert.equal((await readCase(env.folder, item.id)).title, "Three");
    assert.deepEqual(shareStatus(a.db, a.project).items, []);
  });
});

// TB-034: limits on what a teammate's folder can make a sync read, keep or add.

const teammateCase = (id: string, change: Record<string, unknown> = {}) =>
  JSON.stringify({ format: "test-bench.case.v1", id, key: "TC50", title: "Fine", updatedBy: "Zoe", updatedAt: new Date().toISOString(), history: [], ...change });

test("TB-034: a folder above the file or byte limit is refused whole with a note and changes nothing locally", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    createCase(a.db, a.project, { key: "TC01", title: "One" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    for (const key of ["TC51", "TC52", "TC53"]) {
      const id = randomUUID();
      await writeFile(caseFile(env.folder, id), teammateCase(id, { key }));
    }
    await writeFile(join(env.folder, "cases", "bad.json"), "{");
    const limits = { ...SHARE_LIMITS };
    const attention = [{ file: "cases", reason: "folder-too-large" }];
    try {
      SHARE_LIMITS.files = 4; // five entries in cases/
      const files = await syncProject(a.db, a.project);
      assert.deepEqual([files.ok, files.error, files.written, files.applied, files.skipped, files.attention], [false, "share-folder-invalid", 0, 0, [], attention]);
      Object.assign(SHARE_LIMITS, limits, { bytes: 100 }); // smaller than any case file
      const bytes = await syncProject(a.db, a.project);
      assert.deepEqual([bytes.ok, bytes.error, bytes.applied, bytes.attention], [false, "share-folder-invalid", 0, attention]);
      assert.deepEqual(shareStatus(a.db, a.project).lastSync, bytes);
      assert.deepEqual(listCases(a.db, a.project).map((item) => item.key), ["TC01"]);
    } finally {
      Object.assign(SHARE_LIMITS, limits);
    }
    const fine = await syncProject(a.db, a.project);
    assert.deepEqual([fine.ok, fine.applied, fine.attention], [true, 3, [{ file: "cases/bad.json", reason: "unknown-file" }]]);
  });
});

test("TB-034: a case file changed between listing and applying is left to the next sync", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    await mkdir(join(env.folder, "cases"));
    const id = randomUUID();
    await writeFile(caseFile(env.folder, id), teammateCase(id, { title: "First" }));
    let reads = 0;
    let result: Awaited<ReturnType<typeof syncProject>> | undefined;
    // The second look at the file is the read for its history: the teammate's tool rewrites it just before.
    await patched(
      "lstat",
      (original) =>
        ((path: string, ...rest: []) => {
          if (String(path).endsWith(`${id}.json`) && ++reads === 2) writeFileSync(caseFile(env.folder, id), teammateCase(id, { title: "Second" }));
          return original(path, ...rest);
        }) as typeof original,
      async () => {
        result = await syncProject(a.db, a.project);
      },
    );
    assert.ok(reads >= 2);
    assert.deepEqual([result!.ok, result!.applied], [true, 0]);
    assert.deepEqual(listCases(a.db, a.project), []);
    assert.equal((await syncProject(a.db, a.project)).applied, 1);
    assert.equal(byKey(a.db, a.project, "TC50")?.title, "Second");
  });
});

test("TB-034: rewriting the times of a teammate's history adds no versions; only new content does", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    await mkdir(join(env.folder, "cases"));
    const id = randomUUID();
    const stamp = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const file = (titles: string[], shift: number) =>
      teammateCase(id, {
        title: titles.at(-1),
        updatedAt: stamp(titles.length - 1 + shift),
        history: titles.map((title, index) => ({ at: stamp(index + shift), author: "Zoe", data: { key: "TC50", title } })),
      });
    await writeFile(caseFile(env.folder, id), file(["v1", "v2", "v3"], 0));
    assert.equal((await syncProject(a.db, a.project)).applied, 1);
    const local = byKey(a.db, a.project, "TC50")!;
    assert.equal(caseVersions(a.db, local.id).length, 3);
    await writeFile(caseFile(env.folder, id), file(["v1", "v2", "v3", "v4"], 100));
    assert.equal((await syncProject(a.db, a.project)).applied, 1);
    assert.deepEqual(
      caseVersions(a.db, local.id).map((version) => [version.version, version.title]),
      [
        [4, "v4"],
        [3, "v3"],
        [2, "v2"],
        [1, "v1"],
      ],
    );
  });
});

test("TB-034: a case dated more than a day ahead is skipped with a note; a clock a little ahead is fine", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    await mkdir(join(env.folder, "cases"));
    const ahead = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
    const [late, lateHistory, fine] = [randomUUID(), randomUUID(), randomUUID()].sort() as [string, string, string];
    await writeFile(caseFile(env.folder, late), teammateCase(late, { key: "TC81", updatedAt: ahead(48) }));
    await writeFile(caseFile(env.folder, lateHistory), teammateCase(lateHistory, { key: "TC82", history: [{ at: ahead(48), author: "Zoe", data: { key: "TC82", title: "Fine" } }] }));
    await writeFile(caseFile(env.folder, fine), teammateCase(fine, { key: "TC83", updatedAt: ahead(1) }));
    const result = await syncProject(a.db, a.project);
    assert.deepEqual(result.skipped, [
      { file: `cases/${late}.json`, field: "updatedAt", error: "date-in-future" },
      { file: `cases/${lateHistory}.json`, field: "history", error: "date-in-future" },
    ]);
    assert.deepEqual(listCases(a.db, a.project).map((item) => item.key), ["TC83"]);
  });
});

test("TB-034: a case file swapped for a large one after its check is not read past the limit", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    await mkdir(join(env.folder, "cases"));
    const id = randomUUID();
    await writeFile(caseFile(env.folder, id), teammateCase(id));
    // A hard link needs no privilege on any platform; its bytes are a valid case, so only a bounded read refuses them.
    const outside = join(env.base, "outside.json");
    await writeFile(outside, teammateCase(id, { title: "Outside" }).padEnd(9 * 1024 * 1024, " "));
    let swapped = false;
    let result: Awaited<ReturnType<typeof syncProject>> | undefined;
    await patched(
      "lstat",
      (original) =>
        (async (path: string, ...rest: []) => {
          const info = await original(path, ...rest);
          if (!swapped && String(path).endsWith(`${id}.json`)) {
            swapped = true;
            await rm(caseFile(env.folder, id));
            await link(outside, caseFile(env.folder, id));
          }
          return info;
        }) as typeof original,
      async () => {
        result = await syncProject(a.db, a.project);
      },
    );
    assert.equal(swapped, true);
    assert.deepEqual(result!.attention, [{ file: `cases/${id}.json`, reason: "too-large" }]);
    assert.deepEqual(listCases(a.db, a.project), []);
  });
});

test("TB-034: a share folder replaced by a link after its check gets no write; the save stays pending", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const outside = join(env.base, "elsewhere");
    updateCase(a.db, item.id, { title: "Two" });
    let swapped = false;
    // The swap happens when the hook reads the case file, after unreachable() passed.
    await patched(
      "lstat",
      (original) =>
        ((path: string, ...rest: []) => {
          if (!swapped && String(path).endsWith(`${item.id}.json`)) {
            swapped = true;
            renameSync(env.folder, env.folder + "-moved");
            mkdirSync(outside);
            symlinkSync(outside, env.folder, "junction");
          }
          return original(path, ...rest);
        }) as typeof original,
      () => syncCase(a.db, item.id),
    );
    assert.equal(swapped, true);
    assert.deepEqual(await readdir(outside), [], "nothing written through the link");
    assert.deepEqual(shareStatus(a.db, a.project).items.map((entry) => [entry.key, entry.state]), [["TC01", "pending"]]);
  });
});
