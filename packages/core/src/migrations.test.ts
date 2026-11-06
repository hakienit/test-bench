import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { caseVersions, createCase, createCycle, createProject, createRepository, createRun, cycleItems, getCase, getRun, listRoles, MIGRATIONS, openDb, prepareDataDir, updateCase } from "./index.ts";

test("v6 to v8 upgrade a v5 database: existing rows get the defaults and a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    // A v5 database with data: today's schema without the v6 and v7 columns, the v8 account tables, the v9 repository_git and the v10 runs.code.
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const item = createCase(db, project.id, { key: "M01", title: "Old case", steps: [{ action: "a", expected: "b" }] });
    const cycle = createCycle(db, project.id, { name: "Old cycle", caseIds: [item.id] });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Old run" });
    db.exec(
      "DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; DROP TABLE repository_folders; DROP TABLE repository_git; DROP TABLE project_members; DROP TABLE roles; DROP TABLE sessions; DROP TABLE users;" +
        "ALTER TABLE cycle_items DROP COLUMN step_results; ALTER TABLE cases DROP COLUMN owner; ALTER TABLE runs DROP COLUMN options; ALTER TABLE runs DROP COLUMN code; DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; PRAGMA user_version = 5;",
    );
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.deepEqual(cycleItems(db, cycle.id)[0]!.stepResults, []);
    assert.equal(getCase(db, item.id).owner, "");
    assert.deepEqual(getRun(db, run.id).options, {});
    assert.deepEqual(listRoles(db).map((role) => role.id), ["lead", "member", "viewer"]);
    db.close();
    const backups = await readdir(join(dataDir, "backups"));
    assert.equal(backups.length, 1);
    assert.match(backups[0]!, /^bench\.db\.v5-\d{14}\.bak$/);

    // A database written by a newer Test Bench is refused, not changed.
    db = openDb(dataDir);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    db.close();
    assert.throws(() => openDb(dataDir), /database-newer-than-app/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-003 (ADR 0007): migration 9 adds repository_git and rewrites nothing.
const GIT_COLUMNS = [
  "adopted", "branch", "checked_out_branch", "commit_id", "created_at", "dependencies", "dependencies_reason", "output",
  "reason", "repository_id", "state", "token_sealed", "token_version", "updated_at", "url",
];

test("TB-003: a v8 database with repositories upgrades to the current version: repository_git exists, old rows are untouched, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-git-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const first = createRepository(db, project.id, { name: "web", location: "/data/repos/web" });
    const second = createRepository(db, project.id, { name: "api", location: "/srv/legacy/api" });
    db.exec("DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; DROP TABLE repository_folders; DROP TABLE repository_git; ALTER TABLE runs DROP COLUMN code; DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; PRAGMA user_version = 8;");
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 9);
    const columns = (db.prepare("PRAGMA table_info(repository_git)").all() as Array<{ name: string }>).map((column) => column.name).sort();
    assert.deepEqual(columns, GIT_COLUMNS, "the contract's columns, and no plain token or token user name column");
    assert.equal((db.prepare("SELECT count(*) AS n FROM repository_git").get() as { n: number }).n, 0);
    assert.deepEqual(
      db.prepare("SELECT id, name, location FROM repositories ORDER BY name").all().map((row) => ({ ...row })),
      [{ id: second.id, name: "api", location: "/srv/legacy/api" }, { id: first.id, name: "web", location: "/data/repos/web" }],
    );
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v8-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-003: a new database has repository_git, tied to its repository by cascade", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-git-new-"));
  try {
    const db = openDb(await prepareDataDir(join(base, "data")));
    const columns = (db.prepare("PRAGMA table_info(repository_git)").all() as Array<{ name: string }>).map((column) => column.name).sort();
    assert.deepEqual(columns, GIT_COLUMNS);
    const project = createProject(db, { name: "New" });
    const repository = createRepository(db, project.id, { name: "web", location: "/data/repos/web" });
    db.prepare("INSERT INTO repository_git (repository_id, url, token_version, token_sealed, state, created_at) VALUES (?, ?, 1, ?, 'waiting', ?)")
      .run(repository.id, "https://gitlab.example.com/g/web.git", Buffer.from("sealed"), new Date().toISOString());
    const stored = db.prepare("SELECT dependencies, output, adopted FROM repository_git").get() as { dependencies: string; output: string; adopted: number };
    assert.deepEqual({ ...stored }, { dependencies: "none", output: "[]", adopted: 0 }, "the contract's defaults");
    db.prepare("DELETE FROM repositories WHERE id = ?").run(repository.id);
    assert.equal((db.prepare("SELECT count(*) AS n FROM repository_git").get() as { n: number }).n, 0, "deleting the repository deletes its sealed token");
    db.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-004 (ADR 0008): migration 10 adds runs.code and rewrites nothing.
test("TB-004 AC70: a v9 database with runs upgrades to the current version: runs.code exists, every old run has code null, the other columns are untouched, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-code-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Before TB-004" });
    const other = createRun(db, { projectId: project.id, suiteId: null, label: "Also before" });
    db.exec("DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; ALTER TABLE runs DROP COLUMN code; DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; PRAGMA user_version = 9;");
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 10);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const columns = (db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>).filter((column) => column.name === "code");
    assert.deepEqual(columns.map((column) => [column.name, column.type, column.notnull, column.dflt_value]), [["code", "TEXT", 0, null]], "a nullable TEXT column without a default");
    assert.deepEqual(
      db.prepare("SELECT id, label, code FROM runs ORDER BY label").all().map((row) => ({ ...row })),
      [{ id: other.id, label: "Also before", code: null }, { id: run.id, label: "Before TB-004", code: null }],
    );
    assert.equal(getRun(db, run.id).label, "Before TB-004");
    assert.ok(!("code" in getRun(db, run.id)), "the core Run type does not carry code");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v9-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-004: a new database has runs.code, and a new run starts with code null", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-code-new-"));
  try {
    const db = openDb(await prepareDataDir(join(base, "data")));
    const project = createProject(db, { name: "New" });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "New run" });
    assert.equal((db.prepare("SELECT code FROM runs WHERE id = ?").get(run.id) as { code: string | null }).code, null);
    db.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-032 (ADR 0018): migration 11 adds share ids, authorship and the share tables; it creates no version.
test("TB-032 AC9: a v10 database with cases and versions upgrades with share_id = id, its versions and numbers unchanged, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-share-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const item = createCase(db, project.id, { key: "M01", title: "Old case" });
    updateCase(db, item.id, { title: "Old case, edited" });
    const other = createCase(db, project.id, { key: "M02", title: "Other" });
    db.exec(
      "DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; PRAGMA user_version = 10;",
    );
    const versions = db.prepare("SELECT case_id, version, data, created_at FROM case_versions ORDER BY case_id, version").all().map((row) => ({ ...row }));
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.deepEqual(
      db.prepare("SELECT id, share_id, updated_by, version FROM cases ORDER BY key").all().map((row) => ({ ...row })),
      [{ id: item.id, share_id: item.id, updated_by: "", version: 2 }, { id: other.id, share_id: other.id, updated_by: "", version: 1 }],
    );
    assert.deepEqual(db.prepare("SELECT case_id, version, data, created_at FROM case_versions ORDER BY case_id, version").all().map((row) => ({ ...row })), versions, "no version added or renumbered");
    assert.deepEqual(caseVersions(db, item.id).map((version) => [version.version, version.author]), [[2, ""], [1, ""]]);
    assert.equal((db.prepare("SELECT count(*) AS n FROM share_folders").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT count(*) AS n FROM share_state").get() as { n: number }).n, 0);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v10-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-049: migration 13 indexes cycle_items by case, for the case-in-cycle check and the foreign key.
test("TB-049: a v12 database gains cycle_items_case and the case lookup uses it, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-cycle-case-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    db.exec("DROP INDEX cycle_items_case; DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; PRAGMA user_version = 12;");
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 13);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM cycle_items WHERE case_id = ? LIMIT 1").all("x") as Array<{ detail: string }>).map((row) => row.detail).join(" ");
    assert.match(plan, /USING (COVERING )?INDEX cycle_items_case/);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v12-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-042 (ADR 0022): migration 12 adds repository_clones and rewrites nothing.
test("TB-042: a v11 database with repositories upgrades with an empty repository_clones without a credential column, old rows untouched, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-clone-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const repository = createRepository(db, project.id, { name: "web", location: "/home/tester/web" });
    db.exec("DROP TABLE repository_clones; DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; PRAGMA user_version = 11;");
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 12);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const columns = (db.prepare("PRAGMA table_info(repository_clones)").all() as Array<{ name: string }>).map((column) => column.name).sort();
    assert.deepEqual(columns, ["branch", "checked_out_branch", "cleanup", "commit_id", "created_at", "folder_id", "reason", "repository_id", "state", "updated_at", "url"]);
    assert.equal((db.prepare("SELECT count(*) AS n FROM repository_clones").get() as { n: number }).n, 0);
    assert.deepEqual({ ...(db.prepare("SELECT id, name, location FROM repositories").get() as object) }, { id: repository.id, name: "web", location: "/home/tester/web" });
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v11-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-059: migration 14 adds the artifacts table and runs.evidence and rewrites nothing.
test("TB-059: a v13 database keeps every row and gains an empty artifacts table and a null runs.evidence, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-artifacts-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const kept = createCase(db, project.id, { key: "M01", title: "Kept" });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Before TB-059" });
    const cycle = createCycle(db, project.id, { name: "Before", caseIds: [kept.id] });
    db.exec("DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; PRAGMA user_version = 13;");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    const before = [rows("SELECT * FROM projects"), rows("SELECT * FROM cases"), rows("SELECT * FROM case_versions"), rows("SELECT * FROM cycle_items"), rows("SELECT * FROM runs")];
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 14);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const after = [rows("SELECT * FROM projects"), rows("SELECT * FROM cases"), rows("SELECT * FROM case_versions"), rows("SELECT * FROM cycle_items"), rows("SELECT * FROM runs")];
    // Every old column keeps its value; the runs gain the evidence column, null.
    assert.deepEqual(after.slice(0, 4), before.slice(0, 4));
    assert.deepEqual(after[4], before[4]!.map((row) => ({ ...row, evidence: null })));
    assert.equal(getRun(db, run.id).label, "Before TB-059");
    assert.equal(cycleItems(db, cycle.id).length, 1);
    assert.deepEqual(rows("SELECT * FROM artifacts"), [], "no artifact is made up for an old run");
    const columns = rows("PRAGMA table_info(artifacts)").map((column) => column.name);
    for (const name of ["id", "project_id", "source", "kind", "run_id", "result_seq", "cycle_id", "case_id", "case_key", "case_version", "step", "test_title", "attempt", "environment", "app_version", "test_commit", "group_key", "variant", "name", "type", "size", "path", "created_at", "created_by"])
      assert.ok(columns.includes(name), name);
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'artifacts' AND name LIKE 'artifacts_%' ORDER BY name").map((row) => row.name), ["artifacts_cycle", "artifacts_project", "artifacts_run"]);
    // Owners cascade: a run or a project that goes takes its artifacts rows along.
    db.prepare(
      "INSERT INTO artifacts (id, project_id, source, kind, run_id, name, type, size, path, created_at) VALUES ('a1', ?, 'run', 'screenshot', ?, 'x.png', 'image/png', 1, 'artifacts/x.png', '2026-11-07T00:00:00.000Z')",
    ).run(project.id, run.id);
    db.prepare("DELETE FROM runs WHERE id = ?").run(run.id);
    assert.deepEqual(rows("SELECT * FROM artifacts"), []);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v13-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
