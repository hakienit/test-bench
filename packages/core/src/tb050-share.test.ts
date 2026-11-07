// TB-050 slice b, acceptance tests for the shared folder (criteria 53-59, ADR 0030 and ADR 0029): two databases stand in for two
// installs sharing one folder, as in share.test.ts. share.test.ts and share-sync.test.ts hold the v1 guard; here the v2 file,
// v1/v2 interop, the unknown newer format, the link in the sync hash only, and the whitelist. Each test names its criterion.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  caseVersions,
  connectShareFolder,
  createCase,
  createCycle,
  createProject,
  createRequirement,
  createRun,
  type Db,
  getCase,
  joinShareFolder,
  linkDefect,
  listAudit,
  listCases,
  openDb,
  prepareDataDir,
  recordResults,
  resolveShare,
  setQuarantine,
  setTesterName,
  shareStatus,
  syncCase,
  syncProject,
  updateCase,
} from "./index.ts";

type Install = { db: Db; dataDir: string; project: string };
type Env = { base: string; folder: string; install: (name: string, tester?: string) => Promise<Install> };

async function withFolder(work: (env: Env) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-share-v2-"));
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
        setTesterName(db, tester);
        return { db, dataDir, project: createProject(db, { name: "Team" }).id };
      },
    });
  } finally {
    for (const db of open) db.close();
    await rm(base, { recursive: true, force: true });
  }
}

/** A teammate's install that joined the folder; its project id is the joined one. */
async function teammate(env: Env, name: string): Promise<Install> {
  const other = await env.install(name);
  other.db.prepare("DELETE FROM projects WHERE id = ?").run(other.project);
  return { ...other, project: (await joinShareFolder(other.db, other.dataDir, env.folder)).project.id };
}

const caseFile = (folder: string, shareId: string) => join(folder, "cases", shareId + ".json");
const readCase = async (folder: string, shareId: string) => JSON.parse(await readFile(caseFile(folder, shareId), "utf8"));
const byKey = (install: Install, key: string) => listCases(install.db, install.project).find((item) => item.key === key)!;
const count = (db: Db, action: string) => (db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = ?").get(action) as { n: number }).n;
const versionRows = (db: Db, caseId: string) => db.prepare("SELECT version, data, created_at, author FROM case_versions WHERE case_id = ? ORDER BY version").all(caseId).map((row) => ({ ...row }));
const step = { action: "Open", expected: "Form shows" };
const link = { specFile: "e2e/login.spec.ts", testTitle: "TC01 signs in", commit: "abc1234" };
const V1_KEYS = ["format", "id", "key", "title", "folder", "category", "priority", "owner", "preconditions", "steps", "tags", "status", "requirementKeys", "updatedBy", "updatedAt", "history"];
const V2_ALLOWED = new Set([...V1_KEYS, "objective", "testData", "postconditions", "riskKeys", "executionType", "estimateMinutes", "automation"]);

test("AC53: A changes the objective and saves; after sync B shows it and its history has an entry with A's name", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One", steps: [step] });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await teammate(env, "b");
    assert.equal(byKey(b, "TC01").objective, "");

    updateCase(a.db, item.id, { objective: "Reach the workspace", testData: ["user: a"] });
    await syncCase(a.db, item.id);
    const result = await syncProject(b.db, b.project);
    assert.deepEqual([result.applied, result.conflicts], [1, 0]);
    const theirs = byKey(b, "TC01");
    assert.deepEqual([theirs.objective, theirs.testData, theirs.version, theirs.updatedBy], ["Reach the workspace", ["user: a"], 2, "Alice"]);
    const [newest] = caseVersions(b.db, theirs.id);
    assert.deepEqual([newest!.version, newest!.author, newest!.objective, newest!.testData], [2, "Alice", "Reach the workspace", ["user: a"]]);
    assert.deepEqual((await syncProject(b.db, b.project)).written, 0, "in step: nothing to write back");
  });
});

test("AC54: a case whose new fields are all default is written as test-bench.case.v1, byte for byte as before, and its hash is unchanged", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "Sign in works", folder: "Auth", steps: [step] });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const at = item.updatedAt;
    // The file as the code before TB-050 wrote it: v1 keys in this order, steps without data, a history of the one version.
    const golden = `{
  "format": "test-bench.case.v1",
  "id": "${item.id}",
  "key": "TC01",
  "title": "Sign in works",
  "folder": "Auth",
  "category": "functional",
  "priority": "medium",
  "owner": "",
  "preconditions": [],
  "steps": [
    {
      "action": "Open",
      "expected": "Form shows"
    }
  ],
  "tags": [],
  "status": "ready",
  "requirementKeys": [],
  "updatedBy": "Alice",
  "updatedAt": "${at}",
  "history": [
    {
      "version": 1,
      "at": "${at}",
      "author": "Alice",
      "data": {
        "key": "TC01",
        "title": "Sign in works",
        "folder": "Auth",
        "category": "functional",
        "priority": "medium",
        "owner": "",
        "preconditions": [],
        "steps": [
          {
            "action": "Open",
            "expected": "Form shows"
          }
        ],
        "tags": [],
        "status": "ready",
        "requirementKeys": []
      }
    }
  ]
}
`;
    assert.equal(await readFile(caseFile(env.folder, item.id), "utf8"), golden);
    // The base hash is the sha256 of the 11 v1 fields in file order: the value an install of the previous release stored.
    const v1 = { key: "TC01", title: "Sign in works", folder: "Auth", category: "functional", priority: "medium", owner: "", preconditions: [], steps: [step], tags: [], status: "ready", requirementKeys: [] };
    const expected = createHash("sha256").update(JSON.stringify(v1)).digest("hex");
    const state = () => a.db.prepare("SELECT base_hash, state FROM share_state WHERE project_id = ? AND kind = 'case' AND share_id = ?").get(a.project, item.id) as { base_hash: string; state: string };
    assert.deepEqual({ ...state() }, { base_hash: expected, state: "synced" });
  });
});

test("AC54: an upgraded install with a synced folder keeps its stored hashes: nothing is pending, conflicted or rewritten", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    createRequirement(a.db, a.project, { key: "REQ-1", title: "Sign in" });
    const items = ["TC01", "TC02", "TC03"].map((key, at) => createCase(a.db, a.project, { key, title: "Case " + key, folder: "Auth", steps: [step], tags: at ? ["x"] : [], requirementKeys: at === 1 ? ["REQ-1"] : [] }));
    updateCase(a.db, items[2]!.id, { title: "Case TC03, edited", status: "draft" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    // What the previous release stored: the hash of the 11 v1 fields, computed here without the code under test.
    for (const item of items) {
      const now = getCase(a.db, item.id);
      const v1 = { key: now.key, title: now.title, folder: now.folder, category: now.category, priority: now.priority, owner: now.owner, preconditions: now.preconditions, steps: now.steps.map(({ action, expected }) => ({ action, expected })), tags: now.tags, status: now.status, requirementKeys: [...now.requirementKeys].sort() };
      a.db.prepare("UPDATE share_state SET base_hash = ?, state = 'synced', detail = '{}' WHERE project_id = ? AND kind = 'case' AND share_id = ?").run(createHash("sha256").update(JSON.stringify(v1)).digest("hex"), a.project, item.id);
    }
    const before = await Promise.all(items.map(async (item) => (await stat(caseFile(env.folder, item.id))).mtimeMs));
    const result = await syncProject(a.db, a.project);
    assert.deepEqual([result.ok, result.written, result.applied, result.conflicts], [true, 0, 0, 0]);
    assert.deepEqual(shareStatus(a.db, a.project).items, [], "no case is pending or in conflict");
    assert.deepEqual(await Promise.all(items.map(async (item) => (await stat(caseFile(env.folder, item.id))).mtimeMs)), before, "no file was rewritten");
    // A teammate on the new release joins, then edits: the file stays v1 while the case is default.
    const b = await teammate(env, "b");
    updateCase(b.db, byKey(b, "TC01").id, { title: "Bob's title" });
    await syncCase(b.db, byKey(b, "TC01").id);
    assert.equal((await readCase(env.folder, items[0]!.id)).format, "test-bench.case.v1");
    assert.deepEqual([(await syncProject(a.db, a.project)).applied, byKey(a, "TC01").title], [1, "Bob's title"]);
  });
});

test("AC54: any one non-default new field, or step data, makes the file test-bench.case.v2; a default case beside it stays v1", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const variants: Array<[string, Record<string, unknown>]> = [
      ["objective", { objective: "Why" }],
      ["testData", { testData: ["a"] }],
      ["postconditions", { postconditions: ["clean"] }],
      ["riskKeys", { riskKeys: ["RISK-1"] }],
      ["executionType", { executionType: "automation_candidate" }],
      ["estimateMinutes", { estimateMinutes: 5 }],
      ["automation", { automation: link }],
      ["step data", { steps: [{ ...step, data: "d" }] }],
    ];
    const made = variants.map(([name, extra], at) => [name, createCase(a.db, a.project, { key: "V" + String(at).padStart(2, "0"), title: name, steps: [step], ...extra })] as const);
    const plain = createCase(a.db, a.project, { key: "PLAIN-01", title: "Plain", steps: [step] });
    // Current content default, but a past version was not: the history needs v2 keys, so the file is v2.
    const cleared = createCase(a.db, a.project, { key: "CLEAR-01", title: "Cleared", steps: [step], objective: "Temporary" });
    updateCase(a.db, cleared.id, { objective: "" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    for (const [name, item] of made) assert.equal((await readCase(env.folder, item.id)).format, "test-bench.case.v2", name);
    assert.equal((await readCase(env.folder, plain.id)).format, "test-bench.case.v1");
    const history = await readCase(env.folder, cleared.id);
    assert.equal(history.format, "test-bench.case.v2", "history holds a v2 entry");
    assert.ok(!("objective" in history), "the current content is default, so the case itself has no new key");
    // The v2 file reads back the same on a teammate's install, and a second sync writes nothing.
    const b = await teammate(env, "b");
    const read = Object.fromEntries(listCases(b.db, b.project).map((item) => [item.key, item]));
    assert.deepEqual([read.V00!.objective, read.V01!.testData, read.V02!.postconditions, read.V03!.riskKeys, read.V04!.executionType, read.V05!.estimateMinutes], ["Why", ["a"], ["clean"], ["RISK-1"], "automation_candidate", 5]);
    assert.deepEqual([read.V06!.automation!.specFile, read.V07!.steps[0]!.data], [link.specFile, "d"]);
    assert.deepEqual([(await syncProject(b.db, b.project)).written, (await syncProject(a.db, a.project)).written], [0, 0]);
  });
});

test("AC55: a v1 file read by this version gives the new fields their defaults, with no conflict and no new version", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One", steps: [step] });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    assert.equal((await readCase(env.folder, item.id)).format, "test-bench.case.v1");
    const b = await teammate(env, "b");
    const read = byKey(b, "TC01");
    assert.deepEqual([read.objective, read.testData, read.postconditions, read.riskKeys, read.executionType, read.estimateMinutes, read.automation], ["", [], [], [], "manual", null, null]);
    assert.deepEqual([read.version, caseVersions(b.db, read.id).length], [1, 1]);
    // A v1 file changed by a teammate on an old install (title only) lands as one new version; the new fields keep their values here.
    updateCase(b.db, read.id, { objective: "Local objective" });
    const file = await readCase(env.folder, item.id);
    await writeFile(caseFile(env.folder, item.id), JSON.stringify({ ...file, title: "Old install title", updatedAt: new Date(Date.now() + 60_000).toISOString(), updatedBy: "Old" }, null, 2) + "\n");
    const result = await syncProject(a.db, a.project);
    assert.deepEqual([result.applied, result.conflicts], [1, 0]);
    assert.deepEqual([byKey(a, "TC01").title, byKey(a, "TC01").objective, byKey(a, "TC01").version], ["Old install title", "", 2]);
    assert.equal(count(a.db, "case.automation"), 0);
  });
});

test("AC56: a case file with a format newer than v2 is listed as unknown-file and left untouched; a v2 file is read", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One", steps: [step], objective: "Why" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const template = await readCase(env.folder, item.id);
    assert.equal(template.format, "test-bench.case.v2");
    const writeFile2 = async (format: string, key: string) => {
      const id = randomUUID();
      const path = caseFile(env.folder, id);
      await writeFile(path, JSON.stringify({ ...template, format, id, key }, null, 2) + "\n");
      return { id, path, raw: await readFile(path, "utf8") };
    };
    const v3 = await writeFile2("test-bench.case.v3", "FUT-01");
    const v2 = await writeFile2("test-bench.case.v2", "TWO-01");
    const mtime = (await stat(v3.path)).mtimeMs;
    const b = await teammate(env, "b");
    const result = await syncProject(b.db, b.project);
    assert.ok(result.attention.some((entry) => entry.reason === "unknown-file" && entry.file.endsWith(v3.id + ".json")), JSON.stringify(result.attention));
    assert.equal(await readFile(v3.path, "utf8"), v3.raw, "the file is not touched");
    assert.equal((await stat(v3.path)).mtimeMs, mtime);
    assert.equal(listCases(b.db, b.project).some((c) => c.key === "FUT-01"), false, "nothing was imported from it");
    assert.equal(byKey(b, "TWO-01").objective, "Why", "the v2 file next to it is read");
    // A later sync lists it again and still leaves it alone, and a local save does not overwrite it.
    updateCase(b.db, byKey(b, "TC01").id, { title: "Bob" });
    await syncCase(b.db, byKey(b, "TC01").id);
    assert.ok((await syncProject(b.db, b.project)).attention.some((entry) => entry.reason === "unknown-file"));
    assert.equal(await readFile(v3.path, "utf8"), v3.raw);
  });
});

test("AC57: A and B changed different new fields since the last sync: a conflict, neither side is overwritten, keep mine and take theirs both work", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "Base", steps: [step] });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await teammate(env, "b");
    const local = byKey(b, "TC01");

    updateCase(a.db, item.id, { objective: "Alice's objective" });
    await syncCase(a.db, item.id);
    updateCase(b.db, local.id, { estimateMinutes: 20 });
    await syncCase(b.db, local.id);
    const result = await syncProject(b.db, b.project);
    assert.equal(result.conflicts, 1, "not last-writer-wins");
    assert.deepEqual([getCase(b.db, local.id).estimateMinutes, getCase(b.db, local.id).objective], [20, ""], "B's side is untouched");
    assert.equal((await readCase(env.folder, item.id)).objective, "Alice's objective", "the folder keeps A's side");
    assert.deepEqual(shareStatus(b.db, b.project).items.map((entry) => [entry.key, entry.state, entry.reason]), [["TC01", "conflict", "changed-both"]]);

    await resolveShare(b.db, b.project, { shareId: item.id, choice: "mine" });
    const mine = await readCase(env.folder, item.id);
    assert.deepEqual([mine.estimateMinutes, mine.objective], [20, undefined], "the folder takes mine");
    assert.ok(caseVersions(b.db, local.id).some((v) => v.author === "Alice" && v.objective === "Alice's objective"), "the teammate's version stays in the history");
    await syncProject(a.db, a.project);
    assert.deepEqual([getCase(a.db, item.id).estimateMinutes, getCase(a.db, item.id).objective], [20, ""]);

    // Second round, other fields, and take theirs.
    updateCase(a.db, item.id, { testData: ["a's data"] });
    await syncCase(a.db, item.id);
    updateCase(b.db, local.id, { riskKeys: ["R-2"] });
    assert.equal((await syncProject(b.db, b.project)).conflicts, 1);
    await resolveShare(b.db, b.project, { shareId: item.id, choice: "theirs" });
    const theirs = getCase(b.db, local.id);
    assert.deepEqual([theirs.testData, theirs.riskKeys], [["a's data"], []]);
    assert.ok(caseVersions(b.db, local.id).some((v) => v.author === "b" && v.riskKeys.join() === "R-2"), "the tester's version stays readable");
    assert.equal((await syncProject(b.db, b.project)).conflicts, 0);
  });
});

test("AC58: only the automation link changed on A: B shows the new link, its version does not change, and case.automation is audited there", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One", steps: [step] });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await teammate(env, "b");
    const before = byKey(b, "TC01");
    const rowsBefore = versionRows(b.db, before.id);

    updateCase(a.db, item.id, { automation: link });
    assert.equal(getCase(a.db, item.id).version, 1, "A's version did not change either");
    await syncCase(a.db, item.id);
    const file = await readCase(env.folder, item.id);
    assert.equal(file.format, "test-bench.case.v2");
    assert.equal(file.automation.specFile, link.specFile);
    assert.ok(file.history.every((entry: { data: object }) => !("automation" in entry.data)), "history never holds the link");
    const result = await syncProject(b.db, b.project);
    assert.deepEqual([result.applied, result.conflicts], [1, 0]);
    const after = byKey(b, "TC01");
    assert.deepEqual(after.automation, { ...link, forVersion: 1 });
    assert.deepEqual([after.version, after.updatedAt, after.updatedBy], [before.version, before.updatedAt, before.updatedBy]);
    assert.deepEqual(versionRows(b.db, after.id), rowsBefore, "no version row written or changed on B");
    assert.equal(count(b.db, "case.automation"), 1);
    const entry = listAudit(b.db, 20).find((row) => row.action === "case.automation")!;
    assert.deepEqual([entry.detail.key, entry.detail.version, entry.detail.linked], ["TC01", 1, true]);
    assert.deepEqual([(await syncProject(b.db, b.project)).written, (await syncProject(a.db, a.project)).applied], [0, 0], "in step");

    // Removing the link syncs the same way.
    updateCase(a.db, item.id, { automation: null });
    await syncCase(a.db, item.id);
    assert.equal((await syncProject(b.db, b.project)).applied, 1);
    assert.deepEqual([byKey(b, "TC01").automation, byKey(b, "TC01").version], [null, 1]);
    assert.equal(count(b.db, "case.automation"), 2);
    assert.equal(versionRows(b.db, after.id).length, rowsBefore.length);
  });
});

test("AC58: the same link on both sides, or the version comparison, never makes a version out of a link", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    const item = createCase(a.db, a.project, { key: "TC01", title: "One", steps: [step] });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);
    const b = await teammate(env, "b");
    updateCase(a.db, item.id, { automation: link });
    updateCase(b.db, byKey(b, "TC01").id, { automation: link });
    await syncCase(a.db, item.id);
    const result = await syncProject(b.db, b.project);
    assert.equal(result.conflicts, 0, "the same text on both sides is no conflict");
    assert.equal(caseVersions(b.db, byKey(b, "TC01").id).length, 1);
    assert.equal(caseVersions(a.db, item.id).length, 1);
  });
});

test("AC59: a case file written holds only the whitelisted fields: no run, result, secret, token, link in history or step number", async () => {
  await withFolder(async (env) => {
    const a = await env.install("a", "Alice");
    createRequirement(a.db, a.project, { key: "REQ-1", title: "Sign in" });
    const item = createCase(a.db, a.project, { key: "TC01", title: "One", requirementKeys: ["REQ-1"], steps: [{ ...step, data: "d" }, step], objective: "Why", testData: ["a"], postconditions: ["p"], riskKeys: ["R-1"], executionType: "automated", estimateMinutes: 7, automation: link });
    updateCase(a.db, item.id, { objective: "Why, again" });
    a.db.prepare("INSERT INTO secrets (id, project_id, environment_id, name, kind, version, sealed, updated_at) VALUES (?, ?, NULL, 'CANARY_SECRET', 'env', 1, ?, ?)").run(randomUUID(), a.project, Buffer.from("CANARY-sealed"), new Date().toISOString());
    createRun(a.db, { projectId: a.project, suiteId: null, label: "CANARY-run" });
    const cycle = createCycle(a.db, a.project, { name: "CANARY-cycle", caseIds: [item.id] });
    recordResults(a.db, cycle.id, [{ caseId: item.id, status: "failed", note: "CANARY-note", steps: [{ status: "failed", actual: "CANARY-actual" }] }]);
    linkDefect(a.db, a.project, { key: "CANARY-1", title: "CANARY defect", caseKey: "TC01" });
    setQuarantine(a.db, a.project, { caseKey: "TC01", reason: "CANARY reason", owner: "CANARY owner" });
    await connectShareFolder(a.db, a.dataDir, a.project, env.folder);

    const raw = await readFile(caseFile(env.folder, item.id), "utf8");
    assert.doesNotMatch(raw, /CANARY/);
    const file = JSON.parse(raw);
    assert.equal(file.format, "test-bench.case.v2");
    assert.deepEqual(Object.keys(file).filter((key) => !V2_ALLOWED.has(key)), []);
    assert.deepEqual(Object.keys(file.automation), ["specFile", "testTitle", "commit", "forVersion"]);
    for (const list of [file.steps, ...file.history.map((entry: { data: { steps: object[] } }) => entry.data.steps)])
      for (const one of list) assert.deepEqual(Object.keys(one).filter((key) => !["action", "expected", "data"].includes(key)), [], "no step number or other key");
    for (const entry of file.history) {
      assert.deepEqual(Object.keys(entry), ["version", "at", "author", "data"]);
      assert.ok(!("automation" in entry.data), "a snapshot never holds the link");
      assert.deepEqual(Object.keys(entry.data).filter((key) => !V2_ALLOWED.has(key) || ["format", "id", "updatedBy", "updatedAt", "history"].includes(key)), []);
    }
    assert.ok(!raw.includes('"number"'));
    // A file with planted extra keys (a teammate's tool, a hand edit) is read without them, and what B writes next is clean.
    const b = await teammate(env, "b");
    const planted = { ...file, token: "CANARY-token", results: [{ status: "passed" }], steps: file.steps.map((one: object) => ({ ...one, secret: "CANARY-step" })) };
    await writeFile(caseFile(env.folder, item.id), JSON.stringify(planted, null, 2) + "\n");
    await syncProject(b.db, b.project);
    updateCase(b.db, byKey(b, "TC01").id, { title: "B rewrites it" });
    await syncCase(b.db, byKey(b, "TC01").id);
    const rewritten = await readFile(caseFile(env.folder, item.id), "utf8");
    assert.doesNotMatch(rewritten, /CANARY/);
    assert.deepEqual(Object.keys(JSON.parse(rewritten)).filter((key) => !V2_ALLOWED.has(key)), []);
    assert.equal((await readdir(join(env.folder, "cases"))).length, 1);
  });
});
