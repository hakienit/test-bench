import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { addArtifact, getArtifact, createPlan, listPlans, caseVersions, gateView, overrideGate, saveGateRules, updateRunStatus, confirmVersion, reviewFlags, createCase, createDocument, createJob, insertProposals, listProposals, titleHash, createRequirement, getRequirement, listDocuments, listRequirements, createCycle, createEnvironment, createProject, createRepository, createRun, createSuite, cycleItems, getCase, getCycleItem, getEnvironment, getRun, linkDefect, listAudit, listDefects, listResults, listRoles, MIGRATIONS, openDb, prepareDataDir, recordResults, saveResults, updateCase } from "./index.ts";
import { caseChecks, projectChecks } from "./case-review.ts";
import { checkCase } from "./case-checks.ts";
import { listNotifications } from "./notifications.ts";
import { ingestResults } from "./quality.ts";

// TB-050: the seven case columns a replay drops to step the schema back to an older version.
const DROP_V15 =
  "ALTER TABLE cases DROP COLUMN objective; ALTER TABLE cases DROP COLUMN test_data; ALTER TABLE cases DROP COLUMN postconditions; ALTER TABLE cases DROP COLUMN risk_keys; ALTER TABLE cases DROP COLUMN execution_type; ALTER TABLE cases DROP COLUMN estimate_minutes; ALTER TABLE cases DROP COLUMN automation; ";

// TB-052: the environment, run and result columns of step 16 (the index on results.case_key goes first).
const DROP_V16 =
  "DROP INDEX results_case_key; ALTER TABLE results DROP COLUMN steps; ALTER TABLE results DROP COLUMN case_version; ALTER TABLE results DROP COLUMN case_key; ALTER TABLE runs DROP COLUMN record; ALTER TABLE environments DROP COLUMN version_url; ALTER TABLE environments DROP COLUMN production; ";

// TB-051: the history table and the executor and revision columns of step 17 (its defect backfill only adds rows).
const DROP_V17 =
  "DROP TABLE cycle_item_history; ALTER TABLE cycle_items DROP COLUMN revision; ALTER TABLE cycle_items DROP COLUMN executed_by_name; ALTER TABLE cycle_items DROP COLUMN executed_by; ";

// TB-053: the manual browser switch of step 18.
const DROP_V18 = "ALTER TABLE environments DROP COLUMN manual_browser; ";

// TB-051: the assignee column of step 19.
const DROP_V19 = "ALTER TABLE cycle_items DROP COLUMN assignee_id; ";

// TB-059c: the baseline path and acceptance columns of the step that adds baseline_path (found by its text, never by number).
const DROP_BASELINE = "DROP INDEX IF EXISTS artifacts_baseline; ALTER TABLE artifacts DROP COLUMN accepted_by; ALTER TABLE artifacts DROP COLUMN accepted_at; ALTER TABLE artifacts DROP COLUMN baseline_path; ";

// TB-080a: the accessibility scan table of step 38 (it refers to runs, nothing refers to it), so it goes before everything
// else in every replay; IF EXISTS keeps a replay valid whichever steps exist.
const DROP_ACCESSIBILITY = "DROP TABLE IF EXISTS accessibility_scans; ";

// TB-054a (ADR 0074): the test account table and the ceiling table; nothing refers to them. The trigger sits on `environments`, so it goes
// before any replay drops an `environments` column; IF EXISTS keeps a replay valid whichever steps exist.
// TB-095 (ADR 0085): the repository setup table of the last step (it refers to repositories, nothing refers to it) goes first of every replay, in this
// constant because every replay starts with it; IF EXISTS keeps a replay valid whichever steps exist.
const DROP_TEST_ACCOUNTS = "DROP TABLE IF EXISTS repository_setups; DROP TRIGGER IF EXISTS environment_test_accounts_void; DROP TABLE IF EXISTS environment_test_accounts; DROP TABLE IF EXISTS project_ai_budgets; ";

// TB-055a: the workbook source table (it refers to projects, nothing refers to it), so it goes before everything else in every
// replay; found by its text, never by number; IF EXISTS keeps a replay valid whichever steps exist.
// TB-055b: the link table refers to cases and to workbook_sources, so it goes first of the two.
const DROP_WORKBOOK = "DROP TABLE IF EXISTS workbook_links; DROP TABLE IF EXISTS workbook_sources; ";

// TB-080b: step 39 adds a11y_target (null) to projects, so an older row is compared without it; the step's own test reads it.
const withoutTarget = (list: Array<Record<string, unknown>>) => list.map(({ a11y_target: _target, ...rest }) => rest);

// TB-080b: the accessibility matrix of step 39 (the evidence and result tables refer to projects, nothing refers to them; the column
// is on projects), so it goes before everything else in every replay; IF EXISTS keeps the table drops valid whichever steps exist,
// the column drop needs step 39 itself (SQLite has no IF EXISTS for it).
const DROP_A11Y_MATRIX = "DROP TABLE IF EXISTS a11y_evidence; DROP TABLE IF EXISTS a11y_results; ALTER TABLE projects DROP COLUMN a11y_target; ";

// TB-081: the security findings tables of step 36 (the history refers to the findings; nothing refers to either), so they
// go before everything else in every replay; IF EXISTS keeps a replay valid whichever steps exist.
const DROP_FINDINGS = "DROP INDEX IF EXISTS finding_history_finding; DROP TABLE IF EXISTS finding_history; DROP TABLE IF EXISTS findings; ";

// TB-081b: the finding link table of step 37 (it refers to the findings and the requirements, so it goes before the findings
// table in every replay); the risk_keys column leaves with the findings table.
const DROP_FINDING_LINKS = "DROP INDEX IF EXISTS finding_requirements_requirement; DROP TABLE IF EXISTS finding_requirements; ";

// TB-083c: the run key table (it refers to runs and projects, nothing refers to it), so it goes first; found by its text.
const DROP_RUN_KEYS = "DROP INDEX results_run_title; DROP TABLE run_keys; ";

// TB-082: the load scenario table (its indexes go with it) and the partial audit index; nothing refers to them, so they go
// first; found by its text.
const DROP_LOAD = "DROP INDEX audit_log_load_import; DROP TABLE load_scenarios; ";

// TB-078: the schedule tables and their two void triggers (they sit on suites and environments, so they go FIRST in every
// replay, before any column of those tables is dropped); found by their text, so their number never matters.
const DROP_SCHEDULES = "DROP TRIGGER schedules_void_on_environment; DROP TRIGGER schedules_void_on_suite_environment; DROP TABLE schedule_occurrences; DROP TABLE schedules; ";

// TB-046: the notifications table (its index goes with it); found by its text, so its number never matters.
const DROP_NOTIFICATIONS = "DROP TABLE notifications; ";

// TB-061b: the flow tables of the newest step (the mapping and requirement rows go before the flow they point at).
const DROP_FLOWS = "DROP TABLE case_flow_links; DROP TABLE flow_requirements; DROP TABLE flows; ";

// TB-059b: the artifact hash column, the defect links and the case evidence index of step 29 (the index and the links
// go before the column and before any DROP TABLE artifacts).
const DROP_V29 = "DROP INDEX artifacts_case; DROP TABLE artifact_defects; ALTER TABLE artifacts DROP COLUMN sha256; ";

// TB-077: the run metrics table of step 28 (its index goes with it).
const DROP_V28 = "DROP TABLE run_metrics; ";

// TB-075c: the decision table of step 27 (its trigger goes with it).
const DROP_V27 = "DROP TABLE plan_decisions; ";

// TB-075: the baseline tables (the items refer to the header, so they go first; their triggers and index go with them) and
// the revision column of step 26.
const DROP_V26 ="DROP TABLE plan_baseline_items; DROP TABLE plan_baselines; ALTER TABLE plans DROP COLUMN revision_of; ";

// TB-075: the plan scope, environment, day, pinned rule and edit counter columns of step 25.
const DROP_V25 =
  "ALTER TABLE plans DROP COLUMN scope; ALTER TABLE plans DROP COLUMN environment_id; ALTER TABLE plans DROP COLUMN environment_name; ALTER TABLE plans DROP COLUMN start_date; ALTER TABLE plans DROP COLUMN end_date; ALTER TABLE plans DROP COLUMN exit_rule_version; ALTER TABLE plans DROP COLUMN edit_count; ";

// TB-073: the gate rule and override tables of step 24 (their append-only triggers go with them).
const DROP_V24 = "DROP TABLE gate_overrides; DROP TABLE gate_rules; ";

// TB-072: the audit actor, project and append-only guards, and the history columns of step 23 (the triggers and the index go before the columns they use).
const DROP_V23 =
  "DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete; DROP TRIGGER cycle_item_history_no_update; DROP INDEX audit_log_project; ALTER TABLE audit_log DROP COLUMN actor_kind; ALTER TABLE audit_log DROP COLUMN actor_id; ALTER TABLE audit_log DROP COLUMN actor_name; ALTER TABLE audit_log DROP COLUMN project_id; ALTER TABLE cycle_item_history DROP COLUMN note; ALTER TABLE cycle_item_history DROP COLUMN defect_key; ALTER TABLE cycle_item_history DROP COLUMN step_results; ALTER TABLE cycle_item_history DROP COLUMN revision; ";

// TB-058d: the review flags, revisions and version columns of step 22 (the tables refer to requirements, so they go first).
const DROP_V22 =
  "DROP TABLE case_review_flags; DROP TABLE requirement_revisions; ALTER TABLE requirements DROP COLUMN removed_at; ALTER TABLE requirements DROP COLUMN document_version; ALTER TABLE requirements DROP COLUMN section; ALTER TABLE documents DROP COLUMN version; ";

// TB-058b: the case proposals table of step 21 (it refers to requirements, so it goes before step 20's columns).
const DROP_V21 = "DROP TABLE case_proposals; ";

// TB-058: the documents table and the requirement columns of step 20 (the index on document_id goes first).
const DROP_V20 =
  "DROP INDEX requirements_document; ALTER TABLE requirements DROP COLUMN body; ALTER TABLE requirements DROP COLUMN anchor; ALTER TABLE requirements DROP COLUMN document_id; DROP TABLE documents; ";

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
      DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +"DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; DROP TABLE repository_folders; DROP TABLE repository_git; DROP TABLE project_members; DROP TABLE roles; DROP TABLE sessions; DROP TABLE users;" +
        "ALTER TABLE cycle_items DROP COLUMN step_results; ALTER TABLE cases DROP COLUMN owner; ALTER TABLE runs DROP COLUMN options; ALTER TABLE runs DROP COLUMN code; " + DROP_BASELINE + DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +"DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + DROP_V15 + "PRAGMA user_version = 5;",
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
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +"DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; DROP TABLE repository_folders; DROP TABLE repository_git; ALTER TABLE runs DROP COLUMN code; " + DROP_BASELINE + DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +"DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + DROP_V15 + "PRAGMA user_version = 8;");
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
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +"DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; ALTER TABLE runs DROP COLUMN code; " + DROP_BASELINE + DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +"DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + DROP_V15 + "PRAGMA user_version = 9;");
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
      DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +"DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; " + DROP_BASELINE + DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +"DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + DROP_V15 + "PRAGMA user_version = 10;",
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
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +"DROP INDEX cycle_items_case; " + DROP_BASELINE + DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +"DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + DROP_V15 + "PRAGMA user_version = 12;");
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
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +"DROP TABLE repository_clones; " + DROP_BASELINE + DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +"DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + DROP_V15 + "PRAGMA user_version = 11;");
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
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE + DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +"DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + DROP_V15 + "PRAGMA user_version = 13;");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    const before = [rows("SELECT * FROM projects"), rows("SELECT * FROM cases"), rows("SELECT * FROM case_versions"), rows("SELECT * FROM cycle_items"), rows("SELECT * FROM runs")];
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 14);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const after = [rows("SELECT * FROM projects"), rows("SELECT * FROM cases"), rows("SELECT * FROM case_versions"), rows("SELECT * FROM cycle_items"), rows("SELECT * FROM runs")];
    // Every old column keeps its value; the runs gain the evidence column, null.
    // (Migration 15 gave the cases their seven template columns after this step; the old columns are compared.)
    const oldCaseColumns = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([name]) => !["objective", "test_data", "postconditions", "risk_keys", "execution_type", "estimate_minutes", "automation"].includes(name)));
    assert.deepEqual(withoutTarget(after[0]!), before[0]);
    assert.deepEqual(after[1]!.map(oldCaseColumns), before[1]!.map(oldCaseColumns));
    // (Migration 17 gave the items executor and revision columns; the old columns are compared.)
    assert.deepEqual(after[2], before[2]);
    assert.deepEqual(after[3]!.map(({ executed_by: _, executed_by_name: __, revision: ___, assignee_id: ____, ...row }) => row), before[3]);
    assert.deepEqual(after[4], before[4]!.map((row) => ({ ...row, evidence: null, record: null })));
    assert.equal(getRun(db, run.id).label, "Before TB-059");
    assert.equal(cycleItems(db, cycle.id).length, 1);
    assert.deepEqual(rows("SELECT * FROM artifacts"), [], "no artifact is made up for an old run");
    const columns = rows("PRAGMA table_info(artifacts)").map((column) => column.name);
    for (const name of ["id", "project_id", "source", "kind", "run_id", "result_seq", "cycle_id", "case_id", "case_key", "case_version", "step", "test_title", "attempt", "environment", "app_version", "test_commit", "group_key", "variant", "name", "type", "size", "path", "created_at", "created_by"])
      assert.ok(columns.includes(name), name);
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'artifacts' AND name LIKE 'artifacts_%' ORDER BY name").map((row) => row.name), ["artifacts_baseline", "artifacts_case", "artifacts_cycle", "artifacts_project", "artifacts_run"]);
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

// TB-050 (ADR 0028): migration 15 adds seven columns to cases and rewrites nothing.
test("TB-050 AC17: a v14 database keeps cases, versions, updatedAt and cycle results and reads them with the defaults, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-template-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const steps = [{ action: "Open", expected: "It opens" }, { action: "Sign in", expected: "Welcome" }, { action: "Sign out", expected: "Goodbye" }];
    const kept = createCase(db, project.id, { key: "M01", title: "Kept", steps, tags: ["smoke"], preconditions: ["An account"] });
    updateCase(db, kept.id, { title: "Kept, edited" });
    const other = createCase(db, project.id, { key: "M02", title: "No steps" });
    const cycle = createCycle(db, project.id, { name: "Before", caseIds: [kept.id, other.id] });
    recordResults(db, cycle.id, [
      { caseId: kept.id, status: "failed", note: "Welcome page missing", steps: [{ status: "passed", actual: "" }, { status: "failed", actual: "Blank page" }, { status: "untested", actual: "" }] },
    ]);
    const itemsBefore = cycleItems(db, cycle.id); // read before step 19 is undone: the read joins its column
    // Back to what the previous release wrote: no new column, and snapshots without a new key.
    for (const row of db.prepare("SELECT case_id, version, data FROM case_versions").all() as Array<{ case_id: string; version: number; data: string }>) {
      const data = JSON.parse(row.data) as Record<string, unknown>;
      for (const key of ["objective", "testData", "postconditions", "riskKeys", "executionType", "estimateMinutes", "automation"]) delete data[key];
      db.prepare("UPDATE case_versions SET data = ? WHERE case_id = ? AND version = ?").run(JSON.stringify(data), row.case_id, row.version);
    }
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + DROP_V15 + "PRAGMA user_version = 14;");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    const before = [rows("SELECT * FROM cases ORDER BY key"), rows("SELECT * FROM case_versions ORDER BY case_id, version"), rows("SELECT * FROM cycle_items ORDER BY seq"), rows("SELECT * FROM case_requirements")];
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 15);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    // Every old column keeps its value; a case gains the seven columns at their defaults.
    const after = rows("SELECT * FROM cases ORDER BY key");
    const NEW = ["objective", "test_data", "postconditions", "risk_keys", "execution_type", "estimate_minutes", "automation"];
    assert.deepEqual(after.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !NEW.includes(name)))), before[0]);
    for (const row of after) assert.deepEqual([row.objective, row.test_data, row.postconditions, row.risk_keys, row.execution_type, row.estimate_minutes, row.automation], ["", "[]", "[]", "[]", "manual", null, null]);
    const columns = (db.prepare("PRAGMA table_info(cases)").all() as Array<{ name: string; type: string; notnull: number }>).filter((column) => NEW.includes(column.name));
    assert.deepEqual(
      columns.map((column) => [column.name, column.type, column.notnull]).sort(),
      [["automation", "TEXT", 0], ["estimate_minutes", "INTEGER", 0], ["execution_type", "TEXT", 1], ["objective", "TEXT", 1], ["postconditions", "TEXT", 1], ["risk_keys", "TEXT", 1], ["test_data", "TEXT", 1]],
    );
    // Nothing else moved: versions (and so updatedAt), cycle rows and their step results, requirement links.
    assert.deepEqual(rows("SELECT * FROM case_versions ORDER BY case_id, version"), before[1], "no version added, renumbered or rewritten");
    assert.deepEqual(rows("SELECT * FROM cycle_items ORDER BY seq").map(({ executed_by: _, executed_by_name: __, revision: ___, assignee_id: ____, ...row }) => row), before[2]);
    assert.deepEqual(rows("SELECT * FROM case_requirements"), before[3]);
    // Read through the API: defaults on the case, on old snapshots and on the cycle's pinned item.
    const read = getCase(db, kept.id);
    assert.deepEqual([read.version, read.title], [2, "Kept, edited"]);
    assert.equal(read.updatedAt, (before[0]![0] as { updated_at: string }).updated_at, "updatedAt unchanged");
    assert.deepEqual([read.objective, read.testData, read.postconditions, read.riskKeys, read.executionType, read.estimateMinutes, read.automation], ["", [], [], [], "manual", null, null]);
    assert.deepEqual(read.steps.map((step) => [step.number, step.action]), [[1, "Open"], [2, "Sign in"], [3, "Sign out"]]);
    const versions = caseVersions(db, kept.id);
    assert.deepEqual(versions.map((version) => version.version), [2, 1]);
    for (const version of versions) {
      assert.deepEqual([version.objective, version.testData, version.postconditions, version.riskKeys, version.executionType, version.estimateMinutes], ["", [], [], [], "manual", null]);
      assert.deepEqual(version.steps.map((step) => step.number), [1, 2, 3]);
      assert.ok(!("automation" in version));
    }
    const itemsAfter = cycleItems(db, cycle.id);
    const core = (items: typeof itemsAfter) => items.map((item) => [item.caseId, item.caseVersion, item.status, item.note, item.stepResults]);
    assert.deepEqual(core(itemsAfter), core(itemsBefore));
    assert.deepEqual(itemsAfter[0]!.stepResults.map((result) => result.status), ["passed", "failed", "untested"], "the result of step 2 is still on step 2");
    assert.deepEqual(itemsAfter[0]!.case.steps.map((step) => [step.number, step.action]), [[1, "Open"], [2, "Sign in"], [3, "Sign out"]]);
    assert.equal(itemsAfter[0]!.case.objective, "");
    // Saving an old case without touching anything new makes no version.
    assert.equal(updateCase(db, kept.id, { title: "Kept, edited" }).version, 2);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v14-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-050: a new database has the seven case columns, and a new case starts at their defaults", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-template-new-"));
  try {
    const db = openDb(await prepareDataDir(join(base, "data")));
    const project = createProject(db, { name: "New" });
    const item = createCase(db, project.id, { key: "N01", title: "New case" });
    const row = db.prepare("SELECT objective, test_data, postconditions, risk_keys, execution_type, estimate_minutes, automation FROM cases WHERE id = ?").get(item.id);
    assert.deepEqual({ ...row }, { objective: "", test_data: "[]", postconditions: "[]", risk_keys: "[]", execution_type: "manual", estimate_minutes: null, automation: null });
    db.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-052 (ADR 0034, 0036): migration 16 adds the production mark, the version URL, runs.record and three result columns.
test("TB-052 AC5, AC44: a v15 database keeps environments, runs and results; they read production false, no version URL and not recorded", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-record-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const environment = createEnvironment(db, project.id, { name: "staging", baseUrl: "https://staging.example.test" });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Before TB-052", environmentId: environment.id });
    saveResults(db, run.id, [{ caseId: "M01", title: "M01 opens", file: null, status: "passed", durationMs: 5, retries: 0, flaky: false, errorCode: null, message: null }]);
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + DROP_V16 + "PRAGMA user_version = 15;");
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 16);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const read = getEnvironment(db, environment.id);
    assert.deepEqual([read.name, read.baseUrl, read.allowedOrigins, read.production, read.versionUrl], ["staging", "https://staging.example.test/", ["https://staging.example.test"], false, null]);
    const kept = getRun(db, run.id);
    assert.deepEqual([kept.label, kept.environmentId, kept.record], ["Before TB-052", environment.id, null]);
    const [result] = listResults(db, run.id).items;
    assert.deepEqual([result!.caseId, result!.status, result!.caseKey, result!.caseVersion, result!.steps], ["M01", "passed", null, null, null]);
    assert.ok((db.prepare("PRAGMA index_list(results)").all() as Array<{ name: string }>).some((index) => index.name === "results_case_key"));
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v15-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-051 (ADR 0031/0032): migration 17 adds the executor, the revision and the history, and turns typed defect keys into defects.
test("TB-051 AC31, AC42: a v16 database keeps its items (no executor, revision 0, no history) and gains one defect per key and case", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-manual-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const other = createProject(db, { name: "Other" });
    const first = createCase(db, project.id, { key: "M01", title: "First" });
    const second = createCase(db, project.id, { key: "M02", title: "Second" });
    const third = createCase(db, project.id, { key: "M03", title: "Third" });
    const foreign = createCase(db, other.id, { key: "M01", title: "Same key, other project" });
    const cycles = [
      createCycle(db, project.id, { name: "One", caseIds: [first.id, second.id, third.id] }),
      createCycle(db, project.id, { name: "Two", caseIds: [first.id, second.id] }),
      createCycle(db, other.id, { name: "Three", caseIds: [foreign.id] }),
    ];
    // Linked by hand before: kept as is, and a group that has it gets no second row; an older duplicate does not stop the step.
    linkDefect(db, project.id, { key: "BUG-2", caseKey: "M02" });
    linkDefect(db, project.id, { key: "BUG-9", caseKey: "M03" });
    linkDefect(db, project.id, { key: "BUG-9", caseKey: "M03" });
    // The pinned version names the case: renamed after the cycle started, BUG-1 still links to M01.
    updateCase(db, first.id, { key: "M01-NEW" });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + DROP_V17 + "PRAGMA user_version = 16;");
    // What the previous release stored: keys on items (one with spaces as an old client might send), no executor.
    const typed = db.prepare("UPDATE cycle_items SET status = 'failed', defect_key = ?, executed_at = ? WHERE cycle_id = ? AND case_id = ?");
    typed.run("BUG-1", "2026-10-02T10:00:00.000Z", cycles[0]!.id, first.id);
    typed.run(" BUG-1 ", "2026-10-01T10:00:00.000Z", cycles[1]!.id, first.id);
    typed.run("BUG-2", "2026-10-03T10:00:00.000Z", cycles[0]!.id, second.id);
    typed.run("BUG-2", null, cycles[1]!.id, second.id);
    typed.run("", null, cycles[0]!.id, third.id);
    typed.run("BUG-1", null, cycles[2]!.id, foreign.id);
    const itemsBefore = db.prepare("SELECT * FROM cycle_items ORDER BY cycle_id, seq").all().map((row) => ({ ...row }));
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    // AC31: old items read with no executor, revision 0 and an empty history; nothing else on them changed.
    const after = db.prepare("SELECT * FROM cycle_items ORDER BY cycle_id, seq").all().map((row) => ({ ...row }));
    assert.deepEqual(after.map(({ executed_by: _, executed_by_name: __, revision: ___, assignee_id: ____, ...row }) => row), itemsBefore);
    for (const row of after) assert.deepEqual([row.executed_by, row.executed_by_name, row.revision], [null, null, 0]);
    const item = getCycleItem(db, cycles[0]!.id, first.id);
    assert.deepEqual([item.status, item.executedAt, item.executedBy, item.executedByName, item.revision, item.history], ["failed", "2026-10-02T10:00:00.000Z", null, null, 0, []]);
    // AC42: one row per project, trimmed key and pinned case key, dated by the earliest save; existing groups skipped.
    const shape = (defects: ReturnType<typeof listDefects>) => defects.map((defect) => [defect.key, defect.caseKey, defect.title, defect.url, defect.runId]).sort();
    const mine = listDefects(db, project.id);
    assert.deepEqual(shape(mine), [["BUG-1", "M01", "BUG-1", null, null], ["BUG-2", "M02", "BUG-2", null, null], ["BUG-9", "M03", "BUG-9", null, null], ["BUG-9", "M03", "BUG-9", null, null]]);
    assert.equal(mine.find((defect) => defect.key === "BUG-1")!.createdAt, "2026-10-01T10:00:00.000Z");
    const theirs = listDefects(db, other.id);
    assert.deepEqual(shape(theirs), [["BUG-1", "M01", "BUG-1", null, null]]);
    assert.match(theirs[0]!.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "no save time: the migration time");
    for (const defect of [...mine, ...theirs]) assert.match(defect.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(new Set([...mine, ...theirs].map((defect) => defect.id)).size, 5);
    // The history lookup of the runner and the save answer uses the new index.
    const plan = db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM cycle_item_history WHERE cycle_id = ? AND case_id = ? ORDER BY id DESC LIMIT 50")
      .all(cycles[0]!.id, first.id)
      .map((row) => (row as { detail: string }).detail)
      .join("\n");
    assert.match(plan, /SEARCH .*cycle_item_history USING (COVERING )?INDEX cycle_item_history_item/);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v16-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-053 (ADR 0038): migration 18 adds the manual browser switch, off for every environment.
test("TB-053 AC2: a v17 database keeps its environments unchanged; each reads manualBrowser false", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-browser-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const staging = createEnvironment(db, project.id, { name: "staging", baseUrl: "https://staging.example.test", allowedOrigins: ["https://sso.example.test"], versionUrl: "https://staging.example.test/version" });
    const production = createEnvironment(db, project.id, { name: "production", baseUrl: "https://app.example.test", production: true });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + DROP_V18 + "PRAGMA user_version = 17;");
    const before = db.prepare("SELECT * FROM environments ORDER BY name").all().map((row) => ({ ...row }));
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 18);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const after = db.prepare("SELECT * FROM environments ORDER BY name").all().map((row) => ({ ...row }));
    assert.deepEqual(after.map(({ manual_browser: _, ...row }) => row), before, "nothing else changed");
    assert.deepEqual(after.map((row) => row.manual_browser), [0, 0]);
    const read = getEnvironment(db, staging.id);
    assert.deepEqual([read.name, read.baseUrl, read.allowedOrigins, read.production, read.versionUrl, read.manualBrowser], ["staging", "https://staging.example.test/", ["https://staging.example.test", "https://sso.example.test"], false, "https://staging.example.test/version", false]);
    assert.deepEqual([getEnvironment(db, production.id).production, getEnvironment(db, production.id).manualBrowser], [true, false]);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v17-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-051d (ADR 0033): migration 19 adds the nullable assignee; old items read null and the account's removal clears it.
test("TB-051d: a v18 database keeps its items and reads assignee null; deleting the account clears a later assignment, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-assignee-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const first = createCase(db, project.id, { key: "A01", title: "First" });
    const second = createCase(db, project.id, { key: "A02", title: "Second" });
    const cycle = createCycle(db, project.id, { name: "One", caseIds: [first.id, second.id] });
    recordResults(db, cycle.id, [{ caseId: first.id, status: "passed" }]);
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + DROP_V19 + "PRAGMA user_version = 18;");
    const before = db.prepare("SELECT * FROM cycle_items ORDER BY seq").all().map((row) => ({ ...row }));
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 19);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const after = db.prepare("SELECT * FROM cycle_items ORDER BY seq").all().map((row) => ({ ...row }));
    assert.deepEqual(after.map(({ assignee_id: _, ...row }) => row), before, "nothing else changed");
    assert.deepEqual(cycleItems(db, cycle.id).map((item) => [item.status, item.assignee]), [["passed", null], ["untested", null]]);
    db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES ('u1', 'tester', 'x', '2026-11-01T00:00:00.000Z')").run();
    db.prepare("UPDATE cycle_items SET assignee_id = 'u1' WHERE case_id = ?").run(second.id);
    assert.deepEqual(cycleItems(db, cycle.id)[1]!.assignee, { username: "tester", name: "tester" });
    db.prepare("DELETE FROM users WHERE id = 'u1'").run();
    assert.equal(cycleItems(db, cycle.id)[1]!.assignee, null);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v18-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-058 (ADR 0039): migration 20 adds documents and three requirement columns with constant defaults.
test("TB-058a: a v19 database keeps its requirements; each reads documentId null, source, anchor and text empty", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-documents-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const old = createRequirement(db, project.id, { key: "REQ-1", title: "Old requirement", url: "https://tracker.example.test/1" });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + DROP_V20 + "PRAGMA user_version = 19;");
    const before = db.prepare("SELECT * FROM requirements").all().map((row) => ({ ...row }));
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 20);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const after = db.prepare("SELECT * FROM requirements").all().map((row) => ({ ...row }));
    assert.deepEqual(after.map(({ document_id: _d, anchor: _a, body: _b, section: _s, document_version: _v, removed_at: _r, ...row }) => row), before, "nothing else changed");
    assert.deepEqual(listRequirements(db, project.id), [
      { id: old.id, projectId: project.id, key: "REQ-1", title: "Old requirement", url: "https://tracker.example.test/1", documentId: null, source: "", anchor: "", textLength: 0, documentVersion: null, removedAt: null },
    ]);
    assert.equal(getRequirement(db, old.id).text, "");
    assert.deepEqual(listDocuments(db, project.id), []);

    // A document's requirements carry its name; deleting the document keeps them (SET NULL), deleting the project removes both.
    const doc = createDocument(db, project.id, { name: "frd.docx", format: "docx", sha256: "a".repeat(64), size: 10, prefix: "FRD", rows: [{ key: "FR-1", title: "Login", anchor: "§1", text: "The user logs in." }] });
    assert.equal(doc.requirementCount, 1);
    assert.deepEqual(listRequirements(db, project.id).map((item) => [item.key, item.source, item.anchor, item.textLength]), [["FR-1", "frd.docx", "§1", 17], ["REQ-1", "", "", 0]]);
    db.prepare("DELETE FROM documents WHERE id = ?").run(doc.id);
    assert.deepEqual(listRequirements(db, project.id).map((item) => [item.key, item.documentId, item.source]), [["FR-1", null, ""], ["REQ-1", null, ""]]);
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM requirements r WHERE r.document_id = ?").all("x").map((row) => String(row.detail));
    assert.ok(plan.some((line) => /USING (COVERING )?INDEX requirements_document/.test(line)), plan.join("; "));
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v19-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-058b (ADR 0040): migration 21 adds case_proposals; nothing existing is rewritten.
test("TB-058b: a v20 database gains case proposals; deleting a job or case keeps a proposal, deleting its requirement removes it", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-proposals-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const doc = createDocument(db, project.id, { name: "frd.md", format: "md", sha256: "b".repeat(64), size: 5, prefix: "FRD", rows: [{ key: "FR-1", title: "Login", anchor: "Login", text: "The user logs in." }] });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +DROP_V21 + "PRAGMA user_version = 20;");
    const before = db.prepare("SELECT * FROM requirements").all().map((row) => ({ ...row }));
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 21);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.deepEqual(db.prepare("SELECT * FROM requirements").all().map(({ section: _s, document_version: _v, removed_at: _r, ...row }) => ({ ...row })), before, "requirements unchanged");
    assert.deepEqual(listProposals(db, project.id), []);
    assert.equal(listDocuments(db, project.id)[0]!.id, doc.id);

    const requirement = listRequirements(db, project.id)[0]!;
    const job = createJob(db, { projectId: project.id, scenario: "cases-from-documents", title: "Cases from frd.md", provider: "claude-text", agent: "claude", input: {} });
    const content = { title: "Log in", objective: "", priority: "medium", category: "functional", preconditions: [], testData: [], steps: [{ action: "a", data: "", expected: "b" }], postconditions: [], basis: "logs in", assumptions: [] };
    insertProposals(db, project.id, job.id, [
      { requirementId: requirement.id, technique: "negative", flags: [], content },
      { requirementId: requirement.id, technique: "security", flags: ["assumption"], content: { ...content, title: "Second" } },
    ]);
    const listed = listProposals(db, project.id, { jobId: job.id, status: "pending" });
    assert.deepEqual(listed.map((item) => [item.requirementKey, item.anchor, item.technique, item.title, item.flags]), [["FR-1", "Login", "negative", "Log in", []], ["FR-1", "Login", "security", "Second", ["assumption"]]]);
    assert.equal(db.prepare("SELECT title_hash FROM case_proposals WHERE technique = 'negative'").get()!.title_hash, titleHash("  LOG   in "));
    assert.throws(() => listProposals(db, project.id, { status: "done" }), /invalid/);
    assert.throws(() => listProposals(db, project.id, { jobId: "x" }), /invalid/);

    // A decided row (058c) keeps no content; a case it became may go, and so may the job.
    const item = createCase(db, project.id, { key: "P01", title: "Accepted" });
    db.prepare("UPDATE case_proposals SET status = 'accepted', data = NULL, case_id = ? WHERE technique = 'negative'").run(item.id);
    const decided = listProposals(db, project.id, { status: "accepted" })[0]!;
    assert.equal(decided.title, undefined);
    assert.equal(decided.steps, undefined);
    db.prepare("DELETE FROM cases WHERE id = ?").run(item.id);
    db.prepare("DELETE FROM agent_jobs WHERE id = ?").run(job.id);
    assert.deepEqual(db.prepare("SELECT job_id, case_id FROM case_proposals").all().map((row) => ({ ...row })), [{ job_id: null, case_id: null }, { job_id: null, case_id: null }]);
    db.prepare("DELETE FROM requirements WHERE id = ?").run(requirement.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM case_proposals").get() as { n: number }).n, 0);

    const plan = (sql: string) => db.prepare("EXPLAIN QUERY PLAN " + sql).all().map((row) => String(row.detail)).join("; ");
    assert.match(plan("SELECT * FROM case_proposals WHERE project_id = 'p' AND status = 'pending'"), /USING INDEX case_proposals_queue/);
    assert.match(plan("SELECT * FROM case_proposals WHERE job_id = 'j'"), /USING INDEX case_proposals_job/);
    assert.match(plan("SELECT * FROM case_proposals WHERE requirement_id = 'r' AND title_hash = 'h'"), /USING INDEX case_proposals_seen/);
    assert.match(plan("SELECT * FROM case_proposals WHERE case_id = 'c'"), /USING INDEX case_proposals_case/);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v20-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-058d (ADR 0051): migration 22 adds the version columns, revisions and review flags with constant defaults.
test("TB-058d: a v21 database keeps its documents, requirements and cases; version 1, no section, no revision, no flag; 058a rows match a version", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-versions-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const typed = createRequirement(db, project.id, { key: "REQ-1", title: "Typed in" });
    const rows = [
      { key: "FR-1", title: "Login", anchor: "§1", text: "The user logs in." },
      { key: "FRD-2", title: "Logout", anchor: "§2, p.3", text: "The user logs out." },
      { key: "FRD-3", title: "Audit", anchor: "Spec > Audit", text: "Every change is logged." },
    ];
    const doc = createDocument(db, project.id, { name: "frd.docx", format: "docx", sha256: "c".repeat(64), size: 10, prefix: "FRD", rows });
    const item = createCase(db, project.id, { key: "C01", title: "Logs in", requirementKeys: ["FR-1", "FRD-2"] });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +DROP_V22 +"PRAGMA user_version = 21;");
    const before = db.prepare("SELECT * FROM requirements ORDER BY key").all().map((row) => ({ ...row }));
    const documentsBefore = db.prepare("SELECT * FROM documents").all().map((row) => ({ ...row }));
    const casesBefore = db.prepare("SELECT * FROM cases").all().map((row) => ({ ...row }));
    db.close();

    db = openDb(dataDir);
    assert.ok(MIGRATIONS.length >= 22);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const after = db.prepare("SELECT * FROM requirements ORDER BY key").all().map((row) => ({ ...row }));
    assert.deepEqual(after.map(({ section: _s, document_version: _v, removed_at: _r, ...row }) => row), before, "nothing else changed");
    assert.deepEqual(after.map((row) => [row.section, row.document_version, row.removed_at]), [["", 1, null], ["", 1, null], ["", 1, null], ["", 1, null]]);
    assert.deepEqual(db.prepare("SELECT * FROM documents").all().map(({ version: _v, ...row }) => ({ ...row })), documentsBefore);
    assert.deepEqual(db.prepare("SELECT * FROM cases").all().map((row) => ({ ...row })), casesBefore);
    assert.deepEqual(listDocuments(db, project.id).map((one) => [one.id, one.version, one.requirementCount, one.toReview]), [[doc.id, 1, 3, 0]]);
    assert.deepEqual(listRequirements(db, project.id).map((one) => [one.key, one.documentVersion, one.removedAt]), [["FR-1", 1, null], ["FRD-2", 1, null], ["FRD-3", 1, null], ["REQ-1", null, null]]);
    assert.deepEqual(getRequirement(db, typed.id).revisions, []);
    assert.deepEqual(reviewFlags(db, project.id), { items: [], total: 0 });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM requirement_revisions").get() as { n: number }).n, 0);

    // The first version after the upgrade matches the 058a rows by own ID, by the § number of the anchor plus title, and by title.
    const candidate = (index: number, key: string, ownKey: boolean, title: string, section: string | null, text: string) => ({ index, key, ownKey, title, anchor: section ? "§" + section : "Spec > " + title, section, text });
    const result = confirmVersion(db, project.id, doc.id, {
      baseVersion: 1, name: "frd.docx", format: "docx", sha256: "d".repeat(64), size: 11, prefix: "FRD",
      candidates: [candidate(0, "FR-1", true, "Login", "1", "The user logs in with a passkey."), candidate(1, "FRD-2", false, "Logout", "2", "The user logs out."), candidate(2, "FRD-9", false, "Audit", "9", "Every change is logged.")],
    });
    assert.deepEqual(result.version.counts, { new: 0, changed: 1, removed: 0, unchanged: 2 });
    assert.deepEqual(result.version.toReview.map((one) => [one.key, one.requirementKeys]), [["C01", ["FR-1"]]]);
    const fr1 = listRequirements(db, project.id).find((one) => one.key === "FR-1")!;
    assert.deepEqual(getRequirement(db, fr1.id).revisions.map((one) => [one.version, one.text]), [[1, "The user logs in."]]);

    // Deleting a case or a requirement takes its flags and revisions with it; nothing cascades into cases.
    db.prepare("DELETE FROM requirements WHERE id = ?").run(fr1.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM requirement_revisions").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM case_review_flags").get() as { n: number }).n, 0);
    assert.equal(getCase(db, item.id).version, 1);

    const plan = (sql: string) => db.prepare("EXPLAIN QUERY PLAN " + sql).all().map((row) => String(row.detail)).join("; ");
    assert.match(plan("SELECT * FROM case_review_flags WHERE requirement_id = 'r'"), /USING INDEX case_review_flags_requirement/);
    assert.match(plan("SELECT DISTINCT case_id FROM case_review_flags WHERE case_id IN (SELECT value FROM json_each('[]'))"), /USING (COVERING )?INDEX sqlite_autoindex_case_review_flags_1/);
    assert.match(plan("SELECT COUNT(DISTINCT f.case_id) FROM requirements r JOIN case_review_flags f ON f.requirement_id = r.id WHERE r.document_id = 'd'"), /INDEX requirements_document.*INDEX case_review_flags_requirement/);
    assert.match(plan("SELECT * FROM requirement_revisions WHERE requirement_id = 'r' ORDER BY version DESC"), /USING INDEX sqlite_autoindex_requirement_revisions_1/);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v21-\d{14}\.bak$/.test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// TB-072 (ADR 0056): migration 23 adds the audit actor and project columns, guards both tables, backfills project_id.
test("TB-072 AC6, AC12: a v22 database keeps every audit and history row; actor reads null, project_id is backfilled, the guards and the index exist, a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-audit-"));
  let db!: ReturnType<typeof openDb>;
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const item = createCase(db, project.id, { key: "A01", title: "One", steps: [{ action: "a", expected: "b" }] });
    const cycle = createCycle(db, project.id, { name: "Old cycle", caseIds: [item.id] });
    recordResults(db, cycle.id, [{ caseId: item.id, status: "failed", note: "broken", defectKey: "BUG-1" }], { executedBy: "ann", executedByName: "Ann", mayLinkDefects: true });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + DROP_V23 +"PRAGMA user_version = 22;");
    // Rows as v22 wrote them: one per backfill class, written raw because the new code adds a projectId to some details.
    const insert = db.prepare("INSERT INTO audit_log (at, action, target, detail) VALUES (?, ?, ?, ?)");
    const at = "2026-10-01T10:00:00.000Z";
    insert.run(at, "case.update", "case-1", JSON.stringify({ projectId: "P-DETAIL", key: "A01" }));
    insert.run(at, "project.update", "P-TARGET", JSON.stringify({ name: "Renamed" }));
    insert.run(at, "quarantine.set", "P-QUAR", JSON.stringify({ caseKey: "A01" }));
    insert.run(at, "secret.resolve", "P-SECRET", JSON.stringify({ environmentId: "e1", names: "TOKEN" }));
    insert.run(at, "environment.create", "env-gone", JSON.stringify({ name: "staging" }));
    insert.run(at, "suite.update", "suite-gone", JSON.stringify({ timeoutMinutes: 30 }));
    insert.run(at, "repository.delete", "repo-gone", JSON.stringify({ name: "web" }));
    insert.run(at, "case.update", "case-2", JSON.stringify({ projectId: 5 }));
    insert.run(at, "user.sign-in", "someone", "{}");
    const auditBefore = db.prepare("SELECT id, at, action, target, detail FROM audit_log ORDER BY id").all().map((row) => ({ ...row }));
    const historyBefore = db.prepare("SELECT cycle_id, case_id, status, executed_by, executed_by_name, at FROM cycle_item_history ORDER BY id").all().map((row) => ({ ...row }));
    assert.ok(auditBefore.length >= 10 && historyBefore.length === 1);
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 23);
    // Every old row keeps every old value.
    assert.deepEqual(db.prepare("SELECT id, at, action, target, detail FROM audit_log ORDER BY id").all().map((row) => ({ ...row })), auditBefore);
    assert.deepEqual(db.prepare("SELECT cycle_id, case_id, status, executed_by, executed_by_name, at FROM cycle_item_history ORDER BY id").all().map((row) => ({ ...row })), historyBefore);
    // AC6: no actor on an old row; the project is read from the detail, else from the target of a project action, else unknown.
    const rows = db.prepare("SELECT target, action, actor_kind, actor_id, actor_name, project_id FROM audit_log ORDER BY id").all() as Array<Record<string, string | null>>;
    assert.ok(rows.every((row) => row.actor_kind === null && row.actor_id === null && row.actor_name === null), "older rows have no actor");
    const projectOf = (target: string) => rows.find((row) => row.target === target)?.project_id;
    assert.equal(projectOf("case-1"), "P-DETAIL");
    assert.equal(projectOf("P-TARGET"), "P-TARGET");
    assert.equal(projectOf("P-QUAR"), "P-QUAR");
    assert.equal(projectOf("P-SECRET"), "P-SECRET", "an old secret.resolve row: its target is the project");
    assert.equal(projectOf("env-gone"), null);
    assert.equal(projectOf("suite-gone"), null);
    assert.equal(projectOf("repo-gone"), null);
    assert.equal(projectOf("case-2"), null, "a projectId that is not text is not read");
    assert.equal(projectOf("someone"), null);
    assert.ok(rows.filter((row) => row.action === "case.create").every((row) => row.project_id === project.id), "rows the v22 code wrote with a projectId keep it");
    assert.equal(projectOf(project.id), project.id, "project.create: the target is the project");
    assert.ok(listAudit(db, 500).every((entry) => (entry as unknown as { actor: unknown }).actor === null), "the reading says not recorded");

    // AC12: the guards, the index and the columns exist, and the guards hold on the old rows.
    const schema = (type: string) => (db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all(type) as Array<{ name: string }>).map((row) => row.name);
    for (const name of ["audit_log_no_update", "audit_log_no_delete", "cycle_item_history_no_update"]) assert.ok(schema("trigger").includes(name), name);
    assert.ok(schema("index").includes("audit_log_project"));
    const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
    for (const name of ["actor_kind", "actor_id", "actor_name", "project_id"]) assert.ok(columns("audit_log").includes(name), name);
    for (const name of ["note", "defect_key", "step_results", "revision"]) assert.ok(columns("cycle_item_history").includes(name), name);
    const first = (auditBefore[0] as { id: number }).id;
    assert.throws(() => db.prepare("UPDATE audit_log SET action = 'x' WHERE id = ?").run(first), /audit-append-only/);
    assert.throws(() => db.prepare("DELETE FROM audit_log WHERE id = ?").run(first), /audit-append-only/);
    assert.throws(() => db.prepare("UPDATE cycle_item_history SET status = 'passed'").run(), /history-append-only/);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n, auditBefore.length);

    // An old history row reads with the new fields null (a row before migration 23 has no note, defect key, revision or step results).
    assert.deepEqual(
      getCycleItem(db, cycle.id, item.id).history.map((entry) => {
        const read = entry as unknown as Record<string, unknown>;
        return [read.status, read.note, read.defectKey, read.revision, read.stepResults];
      }),
      [["failed", null, null, null, null]],
    );
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v22-\d{14}\.bak$/.test(name)));
  } finally {
    if (db?.isOpen) db.close();
    // The -shm file can be held a moment longer on Windows under the parallel run.
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// TB-073 (ADR 0057): migration 24 adds the gate rule and override tables and their append-only guards; no row changes.
test("TB-073 AC13, AC14: a v23 database keeps every row and its gate answer; the gate tables start empty, are append-only, and a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-gate-"));
  let db!: ReturnType<typeof openDb>;
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const item = createCase(db, project.id, { key: "A01", title: "One", steps: [{ action: "a", expected: "b" }] });
    const cycle = createCycle(db, project.id, { name: "Old cycle", caseIds: [item.id] });
    recordResults(db, cycle.id, [{ caseId: item.id, status: "passed" }]);
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Before TB-073" });
    saveResults(db, run.id, [{ caseId: "A01", title: "A01", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: "boom" }]);
    updateRunStatus(db, run.id, "failed");
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +DROP_V24 + "PRAGMA user_version = 23;");
    const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    assert.ok(!tables().includes("gate_rules") && !tables().includes("gate_overrides"), "the rewind took the tables away");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    const names = ["projects", "cases", "case_versions", "cycle_items", "cycle_item_history", "runs", "results", "audit_log"];
    const before = names.map((name) => rows(`SELECT * FROM ${name}`));
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 24);
    // AC14: every row of every older table is unchanged (the upgrade itself writes no audit row of its own).
    assert.deepEqual(names.map((name) => withoutTarget(rows(`SELECT * FROM ${name}`))), before);
    // The gate answers for an old run as it did: no saved rules, version 0, the failure blocks.
    const gate = gateView(db, run.id);
    assert.equal(gate.ruleVersion, 0);
    assert.deepEqual([gate.passed, gate.blockingFailures, gate.decision, gate.override], [false, 1, "failed", null]);

    // The tables and guards exist and start empty.
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM gate_rules").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM gate_overrides").get() as { n: number }).n, 0);
    const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((row) => row.name);
    for (const name of ["gate_rules_no_update", "gate_overrides_no_update"]) assert.ok(triggers.includes(name), name);

    // AC13: any UPDATE of a saved row fails, for every column, and leaves the row as it was.
    overrideGate(db, run.id, { reason: "released on purpose" });
    saveGateRules(db, project.id, { baseVersion: 0, rules: { maxFailed: 1, minPassRate: null, maxFlaky: null, requireEnvironment: false }, note: "first" });
    const saved = [rows("SELECT * FROM gate_rules"), rows("SELECT * FROM gate_overrides")];
    for (const sql of [
      "UPDATE gate_rules SET rules = '{}'",
      "UPDATE gate_rules SET note = 'edited'",
      "UPDATE gate_rules SET version = 9",
      "UPDATE gate_rules SET created_by_name = 'someone else'",
      "UPDATE gate_overrides SET reason = 'edited reason'",
      "UPDATE gate_overrides SET evaluation = '{}'",
      "UPDATE gate_overrides SET by_name = 'someone else'",
      "UPDATE gate_overrides SET run_id = 'RUN-OTHER'",
    ])
      assert.throws(() => db.exec(sql), /append-only/, sql);
    assert.deepEqual([rows("SELECT * FROM gate_rules"), rows("SELECT * FROM gate_overrides")], saved);
    // A second override row for the run cannot be inserted either (one per run).
    assert.throws(() => db.prepare("INSERT INTO gate_overrides (run_id, rule_version, evaluation, reason, at) VALUES (?, 0, '{}', 'second reason here', ?)").run(run.id, new Date().toISOString()), /UNIQUE|constraint/i);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v23-\d{14}\.bak$/.test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// TB-075 (ADR 0060): migration 25 adds the plan columns with constant defaults; no row is rewritten.
test("TB-075 AC2: a v24 database keeps every plan and cycle; its plans read the defaults and the new columns accept values; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-plans-"));
  let db!: ReturnType<typeof openDb>;
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const item = createCase(db, project.id, { key: "A01", title: "One", steps: [{ action: "a", expected: "b" }] });
    const plan = createPlan(db, project.id, { name: "Old plan", description: "Before TB-075" });
    const cycle = createCycle(db, project.id, { name: "Old cycle", caseIds: [item.id], planId: plan.id });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + DROP_V25 +"PRAGMA user_version = 24;");
    const columns = () => (db.prepare("PRAGMA table_info(plans)").all() as Array<{ name: string }>).map((column) => column.name);
    assert.deepEqual(columns(), ["id", "project_id", "name", "description", "created_at"], "the rewind left the five old columns");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    const before = [rows("SELECT * FROM plans"), rows("SELECT * FROM cycles"), rows("SELECT * FROM cycle_items")];
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 25);
    assert.deepEqual(columns(), ["id", "project_id", "name", "description", "created_at", "scope", "environment_id", "environment_name", "start_date", "end_date", "exit_rule_version", "edit_count", "revision_of"]);
    // The old columns of every row are as they were; the cycles and their items are untouched.
    assert.deepEqual(rows("SELECT id, project_id, name, description, created_at FROM plans"), before[0]);
    assert.deepEqual([rows("SELECT * FROM cycles"), rows("SELECT * FROM cycle_items")], [before[1], before[2]]);
    // The old plan reads the defaults: empty scope, no environment, days or pinned rule, counter 0.
    const old = listPlans(db, project.id).find((entry) => entry.id === plan.id)!;
    assert.deepEqual(old.scope, { caseKeys: [], folders: [] });
    assert.deepEqual([old.environmentId, old.environmentName, old.environmentDeleted, old.startDate, old.endDate, old.exitRuleVersion, old.editCount], [null, null, false, null, null, null, 0]);
    assert.equal((db.prepare("SELECT plan_id FROM cycles WHERE id = ?").get(cycle.id) as { plan_id: string }).plan_id, plan.id);
    // A new plan takes values in the new columns.
    const env = createEnvironment(db, project.id, { name: "Staging", baseUrl: "http://localhost:3000" });
    const fresh = createPlan(db, project.id, { name: "New plan", scope: { caseKeys: ["A01"], folders: ["Checkout"] }, environmentId: env.id, startDate: "2026-12-01", endDate: "2026-12-02" });
    assert.deepEqual([fresh.scope, fresh.environmentId, fresh.environmentName, fresh.startDate, fresh.endDate, fresh.editCount], [{ caseKeys: ["A01"], folders: ["Checkout"] }, env.id, "Staging", "2026-12-01", "2026-12-02", 0]);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v24-\d{14}\.bak$/.test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// TB-075b (ADR 0060): migration 26 adds the revision column and the two baseline tables; nothing is rewritten.
test("TB-075b AC22: a v25 database keeps every plan and cycle; the baseline tables start empty, refuse UPDATE, keep a case from deletion, and go with their plan and project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-baseline-"));
  let db!: ReturnType<typeof openDb>;
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const item = createCase(db, project.id, { key: "A01", title: "One", steps: [{ action: "a", expected: "b" }] });
    const plan = createPlan(db, project.id, { name: "Old plan", description: "Before 075b" });
    const cycle = createCycle(db, project.id, { name: "Old cycle", caseIds: [item.id], planId: plan.id });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + DROP_V26 + "PRAGMA user_version = 25;");
    const columns = () => (db.prepare("PRAGMA table_info(plans)").all() as Array<{ name: string }>).map((column) => column.name);
    const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    assert.ok(!columns().includes("revision_of"), "the rewind took the column away");
    assert.ok(!tables().includes("plan_baselines") && !tables().includes("plan_baseline_items"), "the rewind took the tables away");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    const names = ["projects", "cases", "case_versions", "plans", "cycles", "cycle_items", "audit_log"];
    const before = names.map((name) => rows(`SELECT * FROM ${name}`));
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 26);
    // Every row of every older table is unchanged (the plan gains the column, null).
    assert.deepEqual(names.filter((name) => name !== "plans").map((name) => withoutTarget(rows(`SELECT * FROM ${name}`))), names.map((_, index) => before[index]).filter((_, index) => names[index] !== "plans"));
    assert.deepEqual(rows("SELECT * FROM plans").map(({ revision_of, ...rest }) => ({ revision_of, rest })), (before[3] as Array<Record<string, unknown>>).map((row) => ({ revision_of: null, rest: row })));
    assert.ok(columns().includes("revision_of"));
    assert.equal(listPlans(db, project.id).find((entry) => entry.id === plan.id)!.revisionOf, null);
    assert.equal(listPlans(db, project.id).find((entry) => entry.id === plan.id)!.baseline, null);

    // The tables and guards exist and start empty.
    for (const name of ["plan_baselines", "plan_baseline_items"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n, 0, name);
    const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((row) => row.name);
    for (const name of ["plan_baselines_no_update", "plan_baseline_items_no_update"]) assert.ok(triggers.includes(name), name);
    assert.ok((db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).some((row) => row.name === "plan_baseline_items_case"));

    // A baseline row set: header, then items.
    const at = new Date().toISOString();
    const freeze = (planId: string, caseId: string) => {
      db.prepare("INSERT INTO plan_baselines (plan_id, case_count, skipped, by_id, by_name, at) VALUES (?, 1, 0, NULL, '', ?)").run(planId, at);
      db.prepare("INSERT INTO plan_baseline_items (plan_id, case_id, case_key, case_version) VALUES (?, ?, 'A01', 1)").run(planId, caseId);
    };
    freeze(plan.id, item.id);
    const saved = [rows("SELECT * FROM plan_baselines"), rows("SELECT * FROM plan_baseline_items")];
    for (const sql of [
      "UPDATE plan_baselines SET case_count = 9",
      "UPDATE plan_baselines SET by_name = 'someone else'",
      "UPDATE plan_baselines SET at = '2000-01-01T00:00:00.000Z'",
      "UPDATE plan_baseline_items SET case_version = 9",
      "UPDATE plan_baseline_items SET case_key = 'EDITED'",
    ])
      assert.throws(() => db.exec(sql), /append-only/, sql);
    assert.deepEqual([rows("SELECT * FROM plan_baselines"), rows("SELECT * FROM plan_baseline_items")], saved);
    // One header and one row per case: a second of either is refused; a header for no plan and an item for no case are refused.
    assert.throws(() => db.prepare("INSERT INTO plan_baselines (plan_id, case_count, skipped, by_id, by_name, at) VALUES (?, 1, 0, NULL, '', ?)").run(plan.id, at), /UNIQUE|constraint/i);
    assert.throws(() => db.prepare("INSERT INTO plan_baseline_items (plan_id, case_id, case_key, case_version) VALUES (?, ?, 'A01', 1)").run(plan.id, item.id), /UNIQUE|constraint/i);
    assert.throws(() => db.prepare("INSERT INTO plan_baselines (plan_id, case_count, skipped, by_id, by_name, at) VALUES ('no-such-plan', 1, 0, NULL, '', ?)").run(at), /FOREIGN KEY|constraint/i);
    assert.throws(() => db.prepare("INSERT INTO plan_baseline_items (plan_id, case_id, case_key, case_version) VALUES (?, 'no-such-case', 'X', 1)").run(plan.id), /FOREIGN KEY|constraint/i);
    // A case a baseline holds cannot be removed (the key has no ON DELETE clause); the plan's deletion frees it.
    assert.throws(() => db.prepare("DELETE FROM cases WHERE id = ?").run(item.id), /FOREIGN KEY|constraint/i);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM cases WHERE id = ?").get(item.id) as { n: number }).n, 1);
    db.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
    for (const name of ["plan_baselines", "plan_baseline_items"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n, 0, name + " go with the plan");

    // Deleting the project cascades its plans, baselines and cases in one statement and leaves no orphan.
    const second = createPlan(db, project.id, { name: "Second plan" });
    freeze(second.id, item.id);
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    for (const name of ["plans", "cases", "plan_baselines", "plan_baseline_items"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n, 0, name + " after the project is deleted");
    void cycle;
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v25-\d{14}\.bak$/.test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// TB-075c (ADR 0060): migration 27 adds the decision table; nothing is rewritten and nothing about the gate result is stored.
test("TB-075c AC48: a v26 database keeps every plan and baseline; plan_decisions starts empty, refuses UPDATE, holds one row per plan, stores no gate result, and goes with its plan and project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-decision-"));
  let db!: ReturnType<typeof openDb>;
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const item = createCase(db, project.id, { key: "A01", title: "One", steps: [{ action: "a", expected: "b" }] });
    const plan = createPlan(db, project.id, { name: "Old plan", description: "Before 075c" });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + DROP_V27 + "PRAGMA user_version = 26;");
    const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    assert.ok(!tables().includes("plan_decisions"), "the rewind took the table away");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    const names = ["projects", "cases", "case_versions", "plans", "plan_baselines", "plan_baseline_items", "cycles", "cycle_items", "audit_log"];
    const before = names.map((name) => rows(`SELECT * FROM ${name}`));
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 27);
    assert.deepEqual(names.map((name) => withoutTarget(rows(`SELECT * FROM ${name}`))), before, "every older row is unchanged");
    assert.equal(listPlans(db, project.id).find((entry) => entry.id === plan.id)!.decision, null, "a plan from before reads no decision");

    // The table and its guard exist and start empty; the columns are the contract's, with no stored gate result.
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM plan_decisions").get() as { n: number }).n, 0);
    const columns = (db.prepare("PRAGMA table_info(plan_decisions)").all() as Array<{ name: string }>).map((column) => column.name).sort();
    assert.deepEqual(columns, ["at", "by_id", "by_name", "current_rule_version", "cycles", "decision", "environment_id", "environment_name", "evaluations", "plan_id", "reason", "rule_version"]);
    assert.ok(!(db.prepare("PRAGMA table_info(plans)").all() as Array<{ name: string }>).some((column) => /decision|passed/.test(column.name)), "no decision flag on plans");
    assert.ok((db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).some((row) => row.name === "plan_decisions_no_update"));

    const at = new Date().toISOString();
    const decide = (planId: string) => db.prepare("INSERT INTO plan_decisions (plan_id, decision, reason, rule_version, current_rule_version, environment_id, environment_name, evaluations, cycles, by_id, by_name, at) VALUES (?, 'go', 'A long enough reason', 0, 0, 'env', 'Staging', '[]', '[]', NULL, '', ?)").run(planId, at);
    decide(plan.id);
    const saved = rows("SELECT * FROM plan_decisions");
    for (const sql of [
      "UPDATE plan_decisions SET decision = 'no-go'",
      "UPDATE plan_decisions SET reason = 'edited reason here'",
      "UPDATE plan_decisions SET evaluations = '[1]'",
      "UPDATE plan_decisions SET cycles = '[1]'",
      "UPDATE plan_decisions SET by_name = 'someone else'",
      "UPDATE plan_decisions SET at = '2000-01-01T00:00:00.000Z'",
      "UPDATE plan_decisions SET plan_id = 'other'",
    ])
      assert.throws(() => db.exec(sql), /append-only/, sql);
    assert.deepEqual(rows("SELECT * FROM plan_decisions"), saved, "nothing changed");
    assert.throws(() => decide(plan.id), /UNIQUE|constraint/i, "one row per plan");
    assert.throws(() => decide("no-such-plan"), /FOREIGN KEY|constraint/i, "a decision for no plan");
    // The plan's deletion removes the row (the code refuses it earlier), and so does the project's.
    db.prepare("DELETE FROM plans WHERE id = ?").run(plan.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM plan_decisions").get() as { n: number }).n, 0, "goes with the plan");
    const second = createPlan(db, project.id, { name: "Second plan" });
    db.prepare("INSERT INTO plan_baselines (plan_id, case_count, skipped, by_id, by_name, at) VALUES (?, 1, 0, NULL, '', ?)").run(second.id, at);
    db.prepare("INSERT INTO plan_baseline_items (plan_id, case_id, case_key, case_version) VALUES (?, ?, 'A01', 1)").run(second.id, item.id);
    decide(second.id);
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    for (const name of ["plans", "cases", "plan_baselines", "plan_baseline_items", "plan_decisions"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n, 0, name + " after the project is deleted");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v26-\d{14}\.bak$/.test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-077 AC9c, AC15: a v27 database keeps every run, result and suite; run_metrics starts empty, has its index, and goes with its run, suite and project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-metrics-"));
  let db!: ReturnType<typeof openDb>;
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const suites = ["lighthouse", "vitest"].map((kind) => createSuite(db, project.id, { name: kind, kind }));
    const runs = suites.map((suite) => createRun(db, { projectId: project.id, suiteId: suite.id, label: "Old " + suite.kind, status: "passed" }));
    for (const run of runs) saveResults(db, run.id, [{ caseId: "LH-PERFORMANCE", title: "Performance score 90", file: null, status: "passed", durationMs: 0, retries: 0, flaky: false, errorCode: null, message: null }]);
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +DROP_V28 + "PRAGMA user_version = 27;");
    const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    assert.ok(!tables().includes("run_metrics"), "the rewind took the table away");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    const names = ["projects", "suites", "runs", "results", "audit_log"];
    const before = names.map((name) => rows(`SELECT * FROM ${name}`));
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 28);
    assert.deepEqual(names.map((name) => withoutTarget(rows(`SELECT * FROM ${name}`))), before, "every older row is unchanged");

    // The table is empty, has the contract's columns and the (suite, url) index.
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM run_metrics").get() as { n: number }).n, 0);
    const columns = (db.prepare("PRAGMA table_info(run_metrics)").all() as Array<{ name: string }>).map((column) => column.name).sort();
    assert.deepEqual(columns, ["accessibility", "best_practices", "cls", "fcp_ms", "lcp_ms", "performance", "report_count", "run_id", "seo", "seq", "speed_index_ms", "suite_id", "tbt_ms", "truncated", "url"]);
    const index = (db.prepare("PRAGMA index_info(run_metrics_suite)").all() as Array<{ name: string }>).map((column) => column.name);
    assert.deepEqual(index, ["suite_id", "url"]);

    const put = (runId: string, suiteId: string, seq: number) => db.prepare("INSERT INTO run_metrics (run_id, suite_id, seq, url, report_count) VALUES (?, ?, ?, 'https://a.test/', 1)").run(runId, suiteId, seq);
    put(runs[0]!.id, suites[0]!.id, 0);
    assert.throws(() => put(runs[0]!.id, suites[0]!.id, 0), /UNIQUE|constraint/i, "one row per run and place");
    assert.throws(() => put("no-such-run", suites[0]!.id, 0), /FOREIGN KEY|constraint/i);
    assert.throws(() => put(runs[0]!.id, "no-such-suite", 1), /FOREIGN KEY|constraint/i);
    assert.equal((db.prepare("SELECT truncated FROM run_metrics").get() as { truncated: number }).truncated, 0, "truncated defaults to 0");
    // The suite's deletion removes its rows and keeps the run; the project's removes the rest.
    db.prepare("DELETE FROM suites WHERE id = ?").run(suites[0]!.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM run_metrics").get() as { n: number }).n, 0);
    assert.equal(getRun(db, runs[0]!.id).suiteId, null);
    put(runs[1]!.id, suites[1]!.id, 0);
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    for (const name of ["runs", "suites", "run_metrics"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n, 0, name + " after the project is deleted");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v27-\d{14}\.bak$/.test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-059b: a v28 database keeps every artifact with sha256 null; artifact_defects and artifacts_case exist, links go with their defect, artifact and project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-sha-"));
  let db!: ReturnType<typeof openDb>;
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const kept = createCase(db, project.id, { key: "M01", title: "Kept" });
    const cycle = createCycle(db, project.id, { name: "Before", caseIds: [kept.id] });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Before 059b" });
    const shot = addArtifact(db, { projectId: project.id, source: "run", kind: "screenshot", runId: run.id, caseKey: "M01", name: "a.png", type: "image/png", size: 8, path: `artifacts/${run.id}/a.png` });
    const manual = addArtifact(db, { projectId: project.id, source: "manual", kind: "file", cycleId: cycle.id, caseId: kept.id, name: "b.png", type: "image/png", size: 9, path: `evidence/cycles/${cycle.id}/b` });
    db.exec(DROP_TEST_ACCOUNTS + DROP_WORKBOOK + DROP_A11Y_MATRIX + DROP_ACCESSIBILITY + DROP_FINDING_LINKS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_LOAD + DROP_SCHEDULES +DROP_BASELINE +DROP_NOTIFICATIONS + DROP_FLOWS + DROP_V29 +"PRAGMA user_version = 28;");
    const names = () => (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as Array<{ name: string }>).map((row) => row.name);
    assert.ok(!names().includes("artifact_defects") && !names().includes("artifacts_case"), "the rewind took the table and the index away");
    const rows = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
    assert.ok(!rows("PRAGMA table_info(artifacts)").some((column) => column.name === "sha256"), "the rewind took the column away");
    const before = rows("SELECT * FROM artifacts ORDER BY id");
    const others = ["projects", "cases", "cycles", "cycle_items", "runs", "audit_log"].map((name) => rows(`SELECT * FROM ${name}`));
    assert.equal(before.length, 2);
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 29);
    assert.deepEqual(rows("SELECT * FROM artifacts ORDER BY id"), before.map((row) => ({ ...row, sha256: null, baseline_path: null, accepted_at: null, accepted_by: null })), "every older row is unchanged and reads sha256 null");
    assert.deepEqual(["projects", "cases", "cycles", "cycle_items", "runs", "audit_log"].map((name) => withoutTarget(rows(`SELECT * FROM ${name}`))), others, "no other table changed");
    assert.equal(getArtifact(db, shot.id).sha256, null);
    assert.equal(getArtifact(db, manual.id).sha256, null);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM artifact_defects").get() as { n: number }).n, 0, "no link is made up");
    assert.deepEqual(rows("PRAGMA table_info(artifact_defects)").map((column) => column.name), ["defect_id", "artifact_id", "created_at"]);
    const indexed = (name: string) => rows(`PRAGMA index_info(${name})`).map((column) => column.name);
    assert.deepEqual(indexed("artifacts_case"), ["project_id", "case_key", "created_at"]);
    assert.deepEqual(indexed("artifact_defects_artifact"), ["artifact_id"]);

    // A new row keeps a valid hash and refuses a malformed one.
    const hashed = addArtifact(db, { projectId: project.id, source: "run", kind: "screenshot", runId: run.id, name: "c.png", type: "image/png", size: 1, path: `artifacts/${run.id}/c.png`, sha256: "ab".repeat(32) });
    assert.equal(getArtifact(db, hashed.id).sha256, "ab".repeat(32));
    for (const sha256 of ["AB".repeat(32), "ab".repeat(31), "g".repeat(64), ""])
      assert.throws(() => addArtifact(db, { projectId: project.id, source: "run", kind: "screenshot", runId: run.id, name: "d.png", type: "image/png", size: 1, path: "x", sha256 }), /sha256|invalid/i, JSON.stringify(sha256));

    // Links: one per pair, both ends must exist, and they go with the defect, the artifact and the project.
    const defects = ["D-1", "D-2"].map((key) => linkDefect(db, project.id, { key }));
    const link = (defectId: string, artifactId: string) => db.prepare("INSERT INTO artifact_defects (defect_id, artifact_id, created_at) VALUES (?, ?, '2026-11-30T00:00:00.000Z')").run(defectId, artifactId);
    link(defects[0]!.id, shot.id);
    link(defects[0]!.id, manual.id);
    link(defects[1]!.id, shot.id);
    assert.throws(() => link(defects[0]!.id, shot.id), /UNIQUE|constraint/i, "one link per defect and artifact");
    assert.throws(() => link("no-such-defect", shot.id), /FOREIGN KEY|constraint/i);
    assert.throws(() => link(defects[0]!.id, "no-such-artifact"), /FOREIGN KEY|constraint/i);
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM artifact_defects").get() as { n: number }).n;
    assert.equal(count(), 3);
    db.prepare("DELETE FROM defects WHERE id = ?").run(defects[1]!.id);
    assert.equal(count(), 2, "a defect takes its links; the artifact stays");
    assert.equal(getArtifact(db, shot.id).id, shot.id);
    db.prepare("DELETE FROM artifacts WHERE id = ?").run(manual.id);
    assert.equal(count(), 1, "an artifact takes its links; the defect stays");
    assert.equal(listDefects(db, project.id).length, 1);
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    for (const name of ["artifacts", "defects", "artifact_defects"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n, 0, name + " after the project is deleted");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => /^bench\.db\.v28-\d{14}\.bak$/.test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-061b AC46: a database from the step before the flow tables keeps every row and every case review; no flows exist, F1-F4 stay 'no flow linked', and the new rows go with their case, flow, requirement and project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-flows-"));
  let db!: ReturnType<typeof openDb>;
  try {
    // The step is found by its own SQL, wherever it sits; the old database is built from the steps before it only, so later
    // steps (other tickets') are applied by the upgrade itself and no rewind of theirs is needed.
    const before = MIGRATIONS.findIndex((sql) => /CREATE TABLE flows\b/.test(sql));
    assert.ok(before > 0, "a migration step creates the flows table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const old = new DatabaseSync(join(dataDir, "bench.db"));
    old.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    for (const sql of MIGRATIONS.slice(0, before)) old.exec(sql);
    old.exec(`PRAGMA user_version = ${before}`);
    const at = "2026-11-30T00:00:00.000Z";
    const project = { id: "11111111-1111-4111-8111-111111111111" };
    const kept = { id: "22222222-2222-4222-8222-222222222222" };
    const bare = { id: "33333333-3333-4333-8333-333333333333" };
    old.prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, 'Old', ?, ?)").run(project.id, at, at);
    old.prepare("INSERT INTO requirements (id, project_id, key, title, created_at) VALUES ('44444444-4444-4444-8444-444444444444', ?, 'FR-1', 'Locked accounts', ?)").run(project.id, at);
    old.prepare("INSERT INTO cases (id, project_id, key, title, objective, preconditions, test_data, postconditions, steps, created_at, updated_at) VALUES (?, ?, 'M01', 'Locked user cannot sign in', 'Prove that a locked user is refused.', ?, ?, ?, ?, ?, ?)").run(
      kept.id, project.id, JSON.stringify(["A locked user"]), JSON.stringify(["user: locked.user"]), JSON.stringify(["The account stays locked"]),
      JSON.stringify([{ action: "Open the sign-in page", expected: "The form shows a user field" }, { action: "Submit the locked user", expected: 'The message "Account locked" shows' }]), at, at,
    );
    old.prepare("INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES (?, ?, 'M02', 'Bare case', '[]', ?, ?)").run(bare.id, project.id, at, at);
    old.prepare("INSERT INTO case_requirements (case_id, requirement_id) VALUES (?, '44444444-4444-4444-8444-444444444444')").run(kept.id);
    const sqlRows = (handle: DatabaseSync, sql: string) => handle.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "cases", "requirements", "case_requirements"];
    const others = tables.map((name) => sqlRows(old, `SELECT * FROM ${name}`));
    assert.equal(others[1]!.length, 2);
    assert.equal(sqlRows(old, "SELECT name FROM sqlite_master WHERE name IN ('flows', 'flow_requirements', 'case_flow_links')").length, 0, "the old database has no flow table");
    old.close();

    db = openDb(dataDir);
    const rows = (sql: string) => sqlRows(db as unknown as DatabaseSync, sql);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.deepEqual(tables.map((name) => withoutTarget(rows(`SELECT * FROM ${name}`))), others, "no existing row changed");
    const reviews = () => ({ one: caseChecks(db, kept.id), two: caseChecks(db, bare.id), all: projectChecks(db, project.id) });
    for (const result of [reviews().one, reviews().two])
      for (const id of ["F1", "F2", "F3", "F4"]) assert.deepEqual([result.checks.find((check) => check.id === id)?.outcome, result.checks.find((check) => check.id === id)?.hint], ["not-applicable", "no flow linked"], id);
    // The title's claim: the review of each old case is exactly what the checks give with no flow in the context.
    const keys = new Set(["M01", "M02"]);
    const noFlow = (item: ReturnType<typeof getCase>, linked: boolean) => checkCase(item, { requirementTexts: linked ? [] : null, otherCaseKeys: keys, similar: [], requirementChanged: null, flow: null });
    assert.deepEqual(reviews().one.checks, noFlow(getCase(db, kept.id), true), "M01: the review equals the checks with flow null");
    assert.deepEqual(reviews().two.checks, noFlow(getCase(db, bare.id), false), "M02: the review equals the checks with flow null");
    assert.deepEqual(reviews().all.cases.map((entry) => entry.flow), [null, null], "no case reads a flow");
    for (const name of ["flows", "flow_requirements", "case_flow_links"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n, 0, name + " starts empty");
    assert.deepEqual(rows("PRAGMA table_info(flows)").map((column) => column.name), ["id", "project_id", "name", "model", "revision", "created_at", "updated_at"]);
    assert.deepEqual(rows("PRAGMA table_info(flow_requirements)").map((column) => column.name), ["flow_id", "requirement_id"]);
    assert.deepEqual(rows("PRAGMA table_info(case_flow_links)").map((column) => column.name), ["case_id", "flow_id", "for_version", "steps", "updated_at"]);
    assert.equal(reviews().all.cases.length, 2);

    // The rows hang off their parents: a case, a flow, a requirement and a project each take what points at them.
    const requirementId = (db.prepare("SELECT id FROM requirements WHERE project_id = ? AND key = 'FR-1'").get(project.id) as { id: string }).id;
    const model = JSON.stringify({ states: [{ name: "Start", initial: true }], transitions: [] });
    const flow = (id: string) => db.prepare("INSERT INTO flows (id, project_id, name, model, created_at, updated_at) VALUES (?, ?, 'Flow', ?, ?, ?)").run(id, project.id, model, at, at);
    const attach = (flowId: string, caseId: string | null) => {
      db.prepare("INSERT INTO flow_requirements (flow_id, requirement_id) VALUES (?, ?)").run(flowId, requirementId);
      if (caseId) db.prepare("INSERT INTO case_flow_links (case_id, flow_id, for_version, steps, updated_at) VALUES (?, ?, 1, '[]', ?)").run(caseId, flowId, at);
    };
    const count = (name: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n;
    flow("f-1");
    assert.equal((db.prepare("SELECT revision FROM flows WHERE id = 'f-1'").get() as { revision: number }).revision, 1, "a new flow starts at revision 1");
    attach("f-1", kept.id);
    assert.throws(() => attach("f-1", null), /UNIQUE|constraint/i, "one requirement row per flow and requirement");
    assert.throws(() => db.prepare("INSERT INTO case_flow_links (case_id, flow_id, for_version, steps, updated_at) VALUES (?, 'f-1', 1, '[]', ?)").run(kept.id, at), /UNIQUE|constraint/i, "one flow per case");
    assert.throws(() => db.prepare("INSERT INTO case_flow_links (case_id, flow_id, for_version, steps, updated_at) VALUES (?, 'no-such-flow', 1, '[]', ?)").run(bare.id, at), /FOREIGN KEY|constraint/i);
    assert.deepEqual([count("flows"), count("flow_requirements"), count("case_flow_links")], [1, 1, 1]);
    db.prepare("DELETE FROM flows WHERE id = 'f-1'").run();
    assert.deepEqual([count("flows"), count("flow_requirements"), count("case_flow_links"), count("cases"), count("requirements")], [0, 0, 0, 2, 1], "a flow takes its rows; no case or requirement goes");
    flow("f-2");
    attach("f-2", kept.id);
    db.prepare("DELETE FROM cases WHERE id = ?").run(kept.id);
    assert.deepEqual([count("flows"), count("flow_requirements"), count("case_flow_links")], [1, 1, 0], "a case takes its mapping; the flow stays");
    db.prepare("DELETE FROM requirements WHERE id = ?").run(requirementId);
    assert.deepEqual([count("flows"), count("flow_requirements")], [1, 0], "a requirement takes its flow rows; the flow stays");
    db.prepare("INSERT INTO case_flow_links (case_id, flow_id, for_version, steps, updated_at) VALUES (?, 'f-2', 1, '[]', ?)").run(bare.id, at);
    assert.equal(count("case_flow_links"), 1);
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    assert.deepEqual([count("flows"), count("flow_requirements"), count("case_flow_links")], [0, 0, 0], "a project takes its flows and mappings");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${before}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-046 AC35: a database from the step before the notifications table keeps every row, gets an empty table with its unique key, and a project delete takes its rows; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-notifications-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, and the old database is built from the steps before it only, so no later step (other
    // tickets append in parallel) has to be taught to a rewind.
    const at = MIGRATIONS.findIndex((step) => /CREATE TABLE notifications\b/.test(step));
    assert.ok(at >= 0, "a migration step creates the notifications table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO runs (id, project_id, label, status, error_code, created_at, failed, total) VALUES ('RUN-20261101T000000Z-AAAAAAAA', 'p-old', 'Before 046', 'failed', NULL, '${then}', 2, 3);
      INSERT INTO runs (id, project_id, label, status, error_code, created_at) VALUES ('RUN-20261101T000100Z-BBBBBBBB', 'p-old', 'Refused before', 'error', 'secret-missing', '${then}');
      INSERT INTO repositories (id, project_id, name, location, default_branch, protected_branches, created_at) VALUES ('r-old', 'p-old', 'web', '/data/repos/web', 'main', '[]', '${then}');
      INSERT INTO repository_clones (repository_id, url, state, reason, created_at) VALUES ('r-old', 'git@example.test:g/web.git', 'failed', 'network-failed', '${then}');
      INSERT INTO agent_jobs (id, project_id, scenario, title, status, provider, agent, input, error_code, created_at, updated_at) VALUES ('j-old', 'p-old', 'cases-from-requirements', 'Old job', 'failed', 'claude', 'text', '{}', 'agent-failed', '${then}', '${then}');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "runs", "repositories", "repository_clones", "agent_jobs", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name = 'notifications'"), [], "the old database has no notifications table");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    // Only columns later steps added may differ; every column the old row had keeps its value.
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.deepEqual(now("PRAGMA table_info(notifications)").map((column) => column.name), ["id", "kind", "project_id", "object_type", "object_id", "event_key", "text", "created_at", "read_at"]);
    assert.equal((now("SELECT COUNT(*) AS n FROM notifications")[0]!.n as number), 0, "no end made before the step gives a notification");
    assert.deepEqual(listNotifications(db), { items: [], unread: 0 });

    // The key is unique, a project's rows go with it, and ids never come back after a delete.
    const insert = (key: string, project = "p-old") => db!.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at) VALUES ('run.failed', ?, 'run', 'x', ?, 't', ?)").run(project, key, then);
    insert("run:x");
    assert.throws(() => insert("run:x"), /UNIQUE|constraint/i, "one row per end");
    assert.throws(() => db!.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at) VALUES ('run.failed', 'no-such-project', 'run', 'y', 'k', 't', ?)").run(then), /FOREIGN KEY|constraint/i);
    const last = (db.prepare("SELECT MAX(id) AS id FROM notifications").get() as { id: number }).id;
    db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
    assert.equal((now("SELECT COUNT(*) AS n FROM notifications")[0]!.n as number), 0, "a project takes its notifications");
    assert.equal(db.prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-new', 'New', ?, ?)").run(then, then).changes, 1);
    assert.ok(Number(insert("run:z", "p-new").lastInsertRowid) > last, "AUTOINCREMENT never reuses an id");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-059c: a database from the step before the baseline columns keeps every artifact with baseline_path, accepted_at and accepted_by null; new rows take them; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-baseline-"));
  let db!: ReturnType<typeof openDb>;
  try {
    // The step is found by its text; the number is whatever it is when the test runs (other tickets append in parallel).
    const at = MIGRATIONS.findIndex((step) => /ADD COLUMN baseline_path/.test(step));
    assert.ok(at >= 0, "a migration step adds artifacts.baseline_path");
    // The old database is built from the steps before it only, so later steps (other tickets') need no rewind.
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    const project = { id: "11111111-1111-4111-8111-111111111111" };
    const run = { id: "RUN-20261101T000000Z-AAAAAAAA" };
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('${project.id}', 'Old', '${then}', '${then}');
      INSERT INTO runs (id, project_id, label, status, created_at) VALUES ('${run.id}', '${project.id}', 'Before 059c', 'failed', '${then}');
      INSERT INTO artifacts (id, project_id, source, kind, run_id, name, type, size, path, created_at) VALUES ('a-shot', '${project.id}', 'run', 'screenshot', '${run.id}', 'a.png', 'image/png', 8, 'artifacts/${run.id}/a.png', '${then}');
    `);
    for (const variant of ["expected", "actual", "diff"])
      raw.exec(`INSERT INTO artifacts (id, project_id, source, kind, run_id, result_seq, attempt, group_key, variant, name, type, size, path, created_at, sha256) VALUES ('a-${variant}', '${project.id}', 'run', 'visual-diff', '${run.id}', 0, 1, 'home', '${variant}', 'home-${variant}.png', 'image/png', 8, 'artifacts/${run.id}/home-${variant}.png', '${then}', '${"ab".repeat(32)}')`);
    const rows = (sql: string) => (db ?? raw).prepare(sql).all().map((row) => ({ ...row }));
    const columns = () => rows("PRAGMA table_info(artifacts)").map((column) => String(column.name));
    for (const name of ["baseline_path", "accepted_at", "accepted_by"]) assert.ok(!columns().includes(name), "the old database has no " + name);
    const before = rows("SELECT * FROM artifacts ORDER BY id");
    const others = ["projects", "runs", "audit_log"].map((name) => rows(`SELECT * FROM ${name}`));
    assert.equal(before.length, 4);
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    for (const name of ["baseline_path", "accepted_at", "accepted_by"]) assert.ok(columns().includes(name), name + " is back");
    assert.deepEqual(rows("SELECT * FROM artifacts ORDER BY id"), before.map((row) => ({ ...row, baseline_path: null, accepted_at: null, accepted_by: null })), "every older row is unchanged and the three columns read null");
    // Only columns later steps added may differ in the other tables; every column the old row had keeps its value.
    ["projects", "runs", "audit_log"].forEach((name, index) => rows(`SELECT * FROM ${name}`).forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(others[index]![n]!).map((key) => [key, row[key]])), others[index]![n], name + " row " + n)));
    for (const id of ["a-shot", "a-expected", "a-actual", "a-diff"]) {
      const read = getArtifact(db, id);
      assert.equal(read.baselinePath, null, id);
      assert.equal(read.baselineAccepted, null, id);
      assert.equal(read.sha256, id === "a-shot" ? null : "ab".repeat(32), id + ": the hash of slice b is untouched");
    }
    // A new row stores a path that passes the rule and refuses one that does not; nothing is accepted on insert.
    const kept = addArtifact(db, { projectId: project.id, source: "run", kind: "visual-diff", runId: run.id, resultSeq: 1, attempt: 1, group: "cart", variant: "actual", name: "cart-actual.png", type: "image/png", size: 8, path: `artifacts/${run.id}/cart-actual.png`, sha256: "cd".repeat(32), baselinePath: "tests/shop.check.mjs-snapshots/cart.png" });
    assert.equal(getArtifact(db, kept.id).baselinePath, "tests/shop.check.mjs-snapshots/cart.png");
    assert.equal(getArtifact(db, kept.id).baselineAccepted, null);
    for (const baselinePath of ["../x-snapshots/a.png", "/abs/a-snapshots/b.png", "tests/a.png", ".git/x-snapshots/a.png", "a\\b-snapshots\\c.png"])
      assert.throws(() => addArtifact(db, { projectId: project.id, source: "run", kind: "visual-diff", runId: run.id, name: "d.png", type: "image/png", size: 1, path: "x", baselinePath }), /baselinePath|invalid/i, JSON.stringify(baselinePath));
    assert.equal(rows("SELECT * FROM artifacts").length, 5, "a refused row is not stored");

    // The rows go with their project, as before.
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM artifacts").get() as { n: number }).n, 0, "artifacts after the project is deleted");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-078 AC9: a database from the step before the schedules step keeps its suites with no schedule and no occurrence, has both void triggers, and the keys cascade; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-schedules-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel); the old database is built
    // from the steps before it only.
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE schedules"));
    assert.ok(at >= 0, "a migration step creates the schedules table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO environments (id, project_id, name, base_url, allowed_origins, created_at, production) VALUES ('e-live', 'p-old', 'live', 'https://live.example.test/', '[]', '${then}', 1);
      INSERT INTO environments (id, project_id, name, base_url, allowed_origins, created_at, production) VALUES ('e-other', 'p-old', 'other', 'https://other.example.test/', '[]', '${then}', 1);
      INSERT INTO suites (id, project_id, name, kind, environment_id, targets, created_at) VALUES ('s-one', 'p-old', 'Smoke', 'vitest', 'e-live', '[{"id":"all","label":"All","args":[]}]', '${then}');
      INSERT INTO suites (id, project_id, name, kind, environment_id, targets, created_at) VALUES ('s-two', 'p-old', 'Checkout', 'vitest', NULL, '[{"id":"all","label":"All","args":[]}]', '${then}');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "environments", "suites", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name LIKE 'schedule%'"), [], "the old database has no schedule object");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.equal(now("SELECT COUNT(*) AS n FROM schedules")[0]!.n, 0, "an existing suite has no schedule");
    assert.equal(now("SELECT COUNT(*) AS n FROM schedule_occurrences")[0]!.n, 0, "and no missed entry");
    assert.deepEqual(
      now("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'schedules_void%' ORDER BY name").map((row) => row.name),
      ["schedules_void_on_environment", "schedules_void_on_suite_environment"],
      "both triggers exist (a future table rebuild must recreate them)",
    );

    // The keys: a confirmation is cleared when its environment goes; a suite takes its schedule and occurrences.
    const save = (suite: string, confirmed: string | null) => db!.prepare("INSERT INTO schedules (suite_id, enabled, time, target, confirmed_environment_id, saved_at) VALUES (?, 1, '02:00', 'all', ?, ?)").run(suite, confirmed, then);
    save("s-one", "e-live");
    save("s-two", null);
    assert.throws(() => save("s-gone", null), /FOREIGN KEY|constraint/i, "a schedule needs a suite");
    const occurrence = (suite: string, date: string) => db!.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, ?, ?, 'app-not-running', ?)").run(suite, date, then, then);
    occurrence("s-one", "2026-11-01");
    assert.throws(() => occurrence("s-one", "2026-11-01"), /UNIQUE|constraint/i, "one occurrence per suite and date");
    occurrence("s-two", "2026-11-01");
    db.prepare("DELETE FROM environments WHERE id = 'e-live'").run();
    assert.equal(now("SELECT confirmed_environment_id AS c FROM schedules WHERE suite_id = 's-one'")[0]!.c, null, "a deleted environment clears the confirmation");
    assert.equal(now("SELECT COUNT(*) AS n FROM schedules")[0]!.n, 2, "and keeps the schedule");
    db.prepare("DELETE FROM suites WHERE id = 's-one'").run();
    assert.deepEqual(now("SELECT suite_id FROM schedules").map((row) => row.suite_id), ["s-two"], "a suite takes its schedule");
    assert.deepEqual(now("SELECT suite_id FROM schedule_occurrences").map((row) => row.suite_id), ["s-two"], "and its occurrences");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-083c AC64: a database from the step before the run-keys step keeps its runs and results with no key row; the keys cascade and are unique per project; an old run is never merged into; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-runkeys-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel).
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE run_keys"));
    assert.ok(at >= 0, "a migration step creates the run_keys table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-other', 'Other', '${then}', '${then}');
      INSERT INTO runs (id, project_id, label, target, status, source, created_at, started_at, finished_at, total, passed, failed) VALUES ('RUN-OLD-1', 'p-old', 'Nightly', '', 'failed', 'ingest', '${then}', '${then}', '${then}', 2, 1, 1);
      INSERT INTO results (run_id, seq, case_id, title, file, status) VALUES ('RUN-OLD-1', 0, 'A01', 'A01 one', NULL, 'passed');
      INSERT INTO results (run_id, seq, case_id, title, file, status) VALUES ('RUN-OLD-1', 1, 'A02', 'A02 two', NULL, 'failed');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "runs", "results", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name = 'run_keys'"), [], "the old database has no run_keys table");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.equal(now("SELECT COUNT(*) AS n FROM run_keys")[0]!.n, 0, "an existing run has no key");
    assert.deepEqual(now("PRAGMA table_info(run_keys)").map((column) => column.name), ["project_id", "run_key", "run_id", "created_at", "uploads"]);

    // A run from before is never merged into: the same key text, label and cases open a new run.
    const fresh = ingestResults(db, "p-old", { label: "Nightly", runKey: "RUN-OLD-1", results: [{ caseId: "A01", title: "A01 one", file: null, status: "passed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }] });
    assert.notEqual(fresh.id, "RUN-OLD-1");
    assert.deepEqual(now("SELECT total, failed FROM runs WHERE id = 'RUN-OLD-1'"), [{ total: 2, failed: 1 }], "the old run is as it was");
    assert.equal(now("SELECT COUNT(*) AS n FROM results WHERE run_id = 'RUN-OLD-1'")[0]!.n, 2);

    // The key is unique per project, free in another project, and one run has one key.
    const put = (project: string, key: string, run: string) => db!.prepare("INSERT INTO run_keys (project_id, run_key, run_id, created_at, uploads) VALUES (?, ?, ?, ?, 1)").run(project, key, run, then);
    assert.throws(() => put("p-old", "RUN-OLD-1", fresh.id), /UNIQUE|constraint/i, "one run per key in a project");
    assert.throws(() => put("p-old", "second", fresh.id), /UNIQUE|constraint/i, "one key per run");
    assert.throws(() => put("p-old", "orphan", "RUN-GONE"), /FOREIGN KEY|constraint/i, "a key needs its run");
    const otherRun = ingestResults(db, "p-other", { label: "Other", results: [{ caseId: "B01", title: "B01 one", file: null, status: "passed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }] });
    put("p-other", "RUN-OLD-1", otherRun.id);

    // The keys go with their run and with their project.
    db.prepare("DELETE FROM runs WHERE id = ?").run(fresh.id);
    assert.deepEqual(now("SELECT project_id FROM run_keys").map((row) => row.project_id), ["p-other"], "a deleted run takes its key");
    db.prepare("DELETE FROM projects WHERE id = 'p-other'").run();
    assert.equal(now("SELECT COUNT(*) AS n FROM run_keys")[0]!.n, 0, "a deleted project takes its keys");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-081a AC56, AC57: a database from the step before the findings step keeps its projects, cases, runs, gate rules and overrides; every project has an empty register; findings and their history go with the project", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-findings-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel); the old database is built
    // from the steps before it only.
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE findings"));
    assert.ok(at >= 0, "a migration step creates the findings table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-two', 'Two', '${then}', '${then}');
      INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES ('c-old', 'p-old', 'M01', 'Old case', '[]', '${then}', '${then}');
      INSERT INTO runs (id, project_id, label, status, created_at, failed, total) VALUES ('RUN-20261101T000000Z-AAAAAAAA', 'p-old', 'Before 081', 'failed', '${then}', 1, 1);
      INSERT INTO gate_rules (project_id, version, rules, created_at) VALUES ('p-old', 1, '{"maxFailed":0}', '${then}');
      INSERT INTO gate_overrides (run_id, rule_version, evaluation, reason, at) VALUES ('RUN-20261101T000000Z-AAAAAAAA', 1, '{}', 'Accepted by the owner', '${then}');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "cases", "runs", "gate_rules", "gate_overrides", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name LIKE 'finding%'"), [], "the old database has no findings object");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.deepEqual(now("PRAGMA table_info(findings)").map((column) => column.name), ["id", "project_id", "identity", "tool", "rule_id", "title", "message", "path", "line", "severity", "status", "accepted_until", "owner", "due", "first_seen", "last_seen", "version", "risk_keys"]);
    assert.deepEqual(now("PRAGMA table_info(finding_history)").map((column) => column.name), ["id", "finding_id", "at", "event", "from_status", "to_status", "reason", "accepted_until", "actor_kind", "actor_id", "actor_name"]);
    for (const project of ["p-old", "p-two"]) assert.equal(now(`SELECT COUNT(*) AS n FROM findings WHERE project_id = '${project}'`)[0]!.n, 0, project + " has an empty register");
    assert.equal(now("SELECT COUNT(*) AS n FROM finding_history")[0]!.n, 0);

    // One row per project and identity; a finding needs its project; the history needs its finding.
    const finding = (id: string, project: string, identity: string) =>
      db!.prepare("INSERT INTO findings (id, project_id, identity, tool, rule_id, title, message, severity, status, first_seen, last_seen, version) VALUES (?, ?, ?, 't', 'r', 'T', 'M', 'high', 'open', ?, ?, 1)").run(id, project, identity, then, then);
    const history = (finding: string) =>
      db!.prepare("INSERT INTO finding_history (finding_id, at, event, from_status, to_status, actor_kind, actor_name) VALUES (?, ?, 'status', 'open', 'fixed', 'local', 'tester')").run(finding, then);
    finding("f-1", "p-old", "a".repeat(64));
    finding("f-2", "p-old", "b".repeat(64));
    finding("f-3", "p-two", "a".repeat(64));
    assert.throws(() => finding("f-4", "p-old", "a".repeat(64)), /UNIQUE|constraint/i, "one finding per project and identity");
    assert.throws(() => finding("f-5", "no-such-project", "c".repeat(64)), /FOREIGN KEY|constraint/i, "a finding needs its project");
    assert.throws(() => history("no-such-finding"), /FOREIGN KEY|constraint/i, "a history row needs its finding");
    history("f-1");
    history("f-1");
    history("f-3");
    const count = (name: string) => (now(`SELECT COUNT(*) AS n FROM ${name}`)[0]!.n as number);
    assert.deepEqual([count("findings"), count("finding_history")], [3, 3]);

    // AC57: the existing project deletion takes the findings and their history.
    db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
    assert.deepEqual([count("findings"), count("finding_history")], [1, 1], "only the other project's finding and its history remain");
    db.prepare("DELETE FROM projects WHERE id = 'p-two'").run();
    assert.deepEqual([count("findings"), count("finding_history")], [0, 0]);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-081b AC45: a database from the step before the finding links keeps every finding, history row and requirement; each finding gets risk_keys [] and no link; the links cascade from the finding and from the requirement; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-finding-links-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel).
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE finding_requirements"));
    assert.ok(at >= 0, "a migration step creates the finding_requirements table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    const finding = (id: string, project: string, identity: string) =>
      `INSERT INTO findings (id, project_id, identity, tool, rule_id, title, message, severity, status, first_seen, last_seen, version) VALUES ('${id}', '${project}', '${identity}', 't', 'r', 'T', 'M', 'high', 'open', '${then}', '${then}', 3);`;
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-two', 'Two', '${then}', '${then}');
      INSERT INTO requirements (id, project_id, key, title, url, created_at) VALUES ('rq-1', 'p-old', 'REQ-1', 'One', NULL, '${then}');
      INSERT INTO requirements (id, project_id, key, title, url, created_at) VALUES ('rq-2', 'p-old', 'REQ-2', 'Two', NULL, '${then}');
      ${finding("f-1", "p-old", "a".repeat(64))}
      ${finding("f-2", "p-old", "b".repeat(64))}
      ${finding("f-3", "p-two", "a".repeat(64))}
      INSERT INTO finding_history (finding_id, at, event, from_status, to_status, actor_kind, actor_name) VALUES ('f-1', '${then}', 'status', 'open', 'fixed', 'local', 'tester');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "requirements", "findings", "finding_history", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name LIKE 'finding_requirements%'"), [], "the old database has no link table");
    assert.ok(!rows("PRAGMA table_info(findings)").some((column) => column.name === "risk_keys"), "the old findings table has no risk_keys");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.deepEqual(now("SELECT id, risk_keys, version FROM findings ORDER BY id"), [{ id: "f-1", risk_keys: "[]", version: 3 }, { id: "f-2", risk_keys: "[]", version: 3 }, { id: "f-3", risk_keys: "[]", version: 3 }], "every finding starts with no risk key and keeps its version");
    assert.deepEqual(now("PRAGMA table_info(finding_requirements)").map((column) => column.name), ["finding_id", "requirement_id"]);
    assert.equal(now("SELECT COUNT(*) AS n FROM finding_requirements")[0]!.n, 0, "no finding has a link");

    // A link needs its finding and its requirement, and one link exists once.
    const link = (findingId: string, requirement: string) => db!.prepare("INSERT INTO finding_requirements (finding_id, requirement_id) VALUES (?, ?)").run(findingId, requirement);
    assert.throws(() => link("no-such-finding", "rq-1"), /FOREIGN KEY|constraint/i, "a link needs its finding");
    assert.throws(() => link("f-1", "no-such-requirement"), /FOREIGN KEY|constraint/i, "a link needs its requirement");
    link("f-1", "rq-1");
    link("f-1", "rq-2");
    link("f-2", "rq-1");
    assert.throws(() => link("f-1", "rq-1"), /UNIQUE|constraint/i, "one link per finding and requirement");
    const count = () => now("SELECT COUNT(*) AS n FROM finding_requirements")[0]!.n as number;
    assert.equal(count(), 3);

    // Deleting a requirement drops its links and keeps the findings; deleting a finding drops its links and keeps the requirements.
    db.prepare("DELETE FROM requirements WHERE id = 'rq-2'").run();
    assert.deepEqual(now("SELECT finding_id, requirement_id FROM finding_requirements ORDER BY finding_id"), [{ finding_id: "f-1", requirement_id: "rq-1" }, { finding_id: "f-2", requirement_id: "rq-1" }]);
    assert.equal(now("SELECT COUNT(*) AS n FROM findings")[0]!.n, 3, "the findings stay");
    db.prepare("DELETE FROM findings WHERE id = 'f-2'").run();
    assert.deepEqual(now("SELECT finding_id FROM finding_requirements"), [{ finding_id: "f-1" }]);
    assert.equal(now("SELECT COUNT(*) AS n FROM requirements")[0]!.n, 1, "the requirement stays");
    // The project's deletion takes findings, links and requirements.
    db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
    assert.equal(count(), 0);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-080a: a database from the step before the accessibility step keeps every table and row and gains an empty accessibility_scans; scans cascade from the run and from the project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-a11y-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel).
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE accessibility_scans"));
    assert.ok(at >= 0, "a migration step creates the accessibility_scans table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-two', 'Two', '${then}', '${then}');
      INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES ('c-old', 'p-old', 'M01', 'Old case', '[]', '${then}', '${then}');
      INSERT INTO runs (id, project_id, label, status, created_at, failed, total) VALUES ('RUN-20261101T000000Z-AAAAAAAA', 'p-old', 'Before 080', 'failed', '${then}', 1, 1);
      INSERT INTO runs (id, project_id, label, status, created_at, failed, total) VALUES ('RUN-20261101T000001Z-BBBBBBBB', 'p-old', 'Second', 'passed', '${then}', 0, 1);
      INSERT INTO runs (id, project_id, label, status, created_at, failed, total) VALUES ('RUN-20261101T000002Z-CCCCCCCC', 'p-two', 'Other project', 'passed', '${then}', 0, 1);
      INSERT INTO gate_rules (project_id, version, rules, created_at) VALUES ('p-old', 1, '{"maxFailed":0}', '${then}');
      INSERT INTO gate_overrides (run_id, rule_version, evaluation, reason, at) VALUES ('RUN-20261101T000000Z-AAAAAAAA', 1, '{}', 'Accepted by the owner', '${then}');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "cases", "runs", "gate_rules", "gate_overrides", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name LIKE 'accessibility%'"), [], "the old database has no accessibility object");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.deepEqual(now("PRAGMA table_info(accessibility_scans)").map((column) => column.name), ["run_id", "url", "critical", "serious", "moderate", "minor", "not_rated", "elements", "violations", "imported_at"]);
    assert.equal(now("SELECT COUNT(*) AS n FROM accessibility_scans")[0]!.n, 0, "no run has a scan");

    // One row per run and URL; a scan needs its run.
    const scan = (run: string, url: string) =>
      db!.prepare("INSERT INTO accessibility_scans (run_id, url, critical, serious, moderate, minor, not_rated, elements, violations, imported_at) VALUES (?, ?, 0, 1, 0, 0, 0, 2, '[]', ?)").run(run, url, then);
    const [a, b, c] = ["RUN-20261101T000000Z-AAAAAAAA", "RUN-20261101T000001Z-BBBBBBBB", "RUN-20261101T000002Z-CCCCCCCC"];
    scan(a!, "https://app.example.test/");
    scan(a!, "https://app.example.test/other");
    scan(b!, "https://app.example.test/");
    scan(c!, "https://app.example.test/");
    assert.throws(() => scan(a!, "https://app.example.test/"), /UNIQUE|constraint/i, "one scan per run and URL");
    assert.throws(() => scan("RUN-GONE", "https://app.example.test/"), /FOREIGN KEY|constraint/i, "a scan needs its run");
    const count = () => now("SELECT COUNT(*) AS n FROM accessibility_scans")[0]!.n as number;
    assert.equal(count(), 4);
    // The run's deletion takes its scans; the project's deletion takes its runs and so their scans.
    db.prepare("DELETE FROM runs WHERE id = ?").run(a);
    assert.deepEqual(now("SELECT run_id FROM accessibility_scans ORDER BY run_id").map((row) => row.run_id), [b, c]);
    db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
    assert.deepEqual(now("SELECT run_id FROM accessibility_scans").map((row) => row.run_id), [c]);
    db.prepare("DELETE FROM projects WHERE id = 'p-two'").run();
    assert.equal(count(), 0);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-080b B18: a database from the step before the accessibility matrix keeps every table and row, every project reads no target, and gains empty result and evidence tables; results are append-only and cascade from the project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-matrix-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel).
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE a11y_results"));
    assert.ok(at >= 0, "a migration step creates the a11y_results table");
    assert.ok(MIGRATIONS[at]!.includes("CREATE TABLE a11y_evidence") && MIGRATIONS[at]!.includes("a11y_target"), "the same step makes the evidence table and the target column");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-two', 'Two', '${then}', '${then}');
      INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES ('c-old', 'p-old', 'M01', 'Old case', '[]', '${then}', '${then}');
      INSERT INTO runs (id, project_id, label, status, created_at, failed, total) VALUES ('RUN-20261101T000000Z-AAAAAAAA', 'p-old', 'Before 080b', 'failed', '${then}', 1, 1);
      INSERT INTO audit_log (at, action, target, detail) VALUES ('${then}', 'project.create', 'p-old', '{}');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "cases", "runs", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name LIKE 'a11y%'"), [], "the old database has no matrix object");
    assert.ok(!(rows("PRAGMA table_info(projects)") as Array<{ name: string }>).some((column) => column.name === "a11y_target"), "the old projects table has no target column");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    // B18: every project loads with no target; nothing else about it changes.
    assert.deepEqual(now("SELECT id, a11y_target FROM projects ORDER BY id"), [{ id: "p-old", a11y_target: null }, { id: "p-two", a11y_target: null }]);
    assert.deepEqual(
      now("PRAGMA table_info(a11y_results)").map((column) => column.name),
      ["id", "project_id", "target", "criterion", "value", "note", "at", "actor_kind", "actor_id", "actor_name"],
    );
    assert.deepEqual(
      now("PRAGMA table_info(a11y_evidence)").map((column) => column.name),
      ["id", "project_id", "target", "criterion", "name", "type", "size", "sha256", "path", "created_at", "created_by"],
    );
    for (const table of ["a11y_results", "a11y_evidence"]) assert.equal(now(`SELECT COUNT(*) AS n FROM ${table}`)[0]!.n, 0, table + " starts empty");

    // A result needs its project; a result is never changed (append-only); a new save is a new row.
    const save = (project: string, criterion: string, value: string) =>
      db!.prepare("INSERT INTO a11y_results (project_id, target, criterion, value, note, at, actor_kind, actor_id, actor_name) VALUES (?, 'wcag-2.2-aa', ?, ?, '', ?, 'local', NULL, '')").run(project, criterion, value, then);
    save("p-old", "1.1.1", "supports");
    save("p-old", "1.1.1", "does not support");
    save("p-two", "1.1.1", "supports");
    assert.throws(() => save("p-gone", "1.1.1", "supports"), /FOREIGN KEY|constraint/i, "a result needs its project");
    assert.throws(() => db!.prepare("UPDATE a11y_results SET value = 'supports' WHERE project_id = 'p-old'").run(), /append-only/, "a result is never updated");
    assert.equal(now("SELECT COUNT(*) AS n FROM a11y_results WHERE project_id = 'p-old'")[0]!.n, 2, "the refused update changed nothing");
    const evidence = (id: string, project: string) =>
      db!.prepare("INSERT INTO a11y_evidence (id, project_id, target, criterion, name, type, size, sha256, path, created_at, created_by) VALUES (?, ?, 'wcag-2.2-aa', '1.1.1', 'a.png', 'image/png', 8, ?, ?, ?, NULL)").run(id, project, "a".repeat(64), `evidence/a11y/${project}/${id}.png`, then);
    evidence("e-1", "p-old");
    evidence("e-2", "p-two");
    assert.throws(() => evidence("e-3", "p-gone"), /FOREIGN KEY|constraint/i, "evidence needs its project");
    // The project's deletion takes its results and evidence rows.
    db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
    assert.deepEqual([now("SELECT project_id FROM a11y_results").map((row) => row.project_id), now("SELECT project_id FROM a11y_evidence").map((row) => row.project_id)], [["p-two"], ["p-two"]]);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-055a: a database from the step before the workbook source keeps every table and row and gains an empty workbook_sources; a source cascades from its project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-workbook-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel).
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE workbook_sources"));
    assert.ok(at >= 0, "a migration step creates the workbook_sources table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-12-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-two', 'Two', '${then}', '${then}');
      INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES ('c-old', 'p-old', 'M01', 'Old case', '[]', '${then}', '${then}');
      INSERT INTO audit_log (at, action, target, detail) VALUES ('${then}', 'project.create', 'p-old', '{}');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "cases", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name LIKE 'workbook%'"), [], "the old database has no workbook object");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.deepEqual(
      now("PRAGMA table_info(workbook_sources)").map((column) => column.name),
      ["project_id", "path", "sheet", "header_row", "layout", "mapping", "value_map", "updated_at"],
    );
    assert.equal(now("SELECT COUNT(*) AS n FROM workbook_sources")[0]!.n, 0, "no project has a source");

    // One source per project, with the contract's defaults; a source needs its project.
    const source = (project: string) =>
      db!.prepare("INSERT INTO workbook_sources (project_id, path, updated_at) VALUES (?, '/tmp/team.xlsx', ?)").run(project, then);
    source("p-old");
    source("p-two");
    assert.throws(() => source("p-old"), /UNIQUE|constraint/i, "one source per project");
    assert.throws(() => source("p-gone"), /FOREIGN KEY|constraint/i, "a source needs its project");
    assert.deepEqual(
      now("SELECT sheet, header_row, layout, mapping, value_map FROM workbook_sources WHERE project_id = 'p-old'"),
      [{ sheet: null, header_row: 1, layout: "one-cell", mapping: "{}", value_map: "{}" }],
    );
    // The project's deletion takes its source and nothing else.
    db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
    assert.deepEqual(now("SELECT project_id FROM workbook_sources").map((row) => row.project_id), ["p-two"]);
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-055b: a database from the step before the workbook links keeps every table and row and gains an empty workbook_links; a link cascades from its case, its source and its project; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-links-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel).
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE workbook_links"));
    assert.ok(at >= 0, "a migration step creates the workbook_links table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-12-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-two', 'Two', '${then}', '${then}');
      INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES ('c-old', 'p-old', 'M01', 'Old case', '[]', '${then}', '${then}');
      INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES ('c-two', 'p-two', 'M02', 'Two case', '[]', '${then}', '${then}');
      INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES ('c-three', 'p-two', 'M03', 'Three case', '[]', '${then}', '${then}');
      INSERT INTO workbook_sources (project_id, path, updated_at) VALUES ('p-old', '/tmp/team.xlsx', '${then}');
      INSERT INTO audit_log (at, action, target, detail) VALUES ('${then}', 'project.create', 'p-old', '{}');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "cases", "workbook_sources", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name LIKE 'workbook_links%'"), [], "the old database has no link object");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.deepEqual(
      now("PRAGMA table_info(workbook_links)").map((column) => column.name),
      ["case_id", "project_id", "hash", "version", "applied_at"],
    );
    assert.equal(now("SELECT COUNT(*) AS n FROM workbook_links")[0]!.n, 0, "no case is linked");
    assert.ok(now("PRAGMA index_list(workbook_links)").some((index) => index.name === "workbook_links_project"), "the project index exists");

    const link = (caseId: string, project: string) =>
      db!.prepare("INSERT INTO workbook_links (case_id, project_id, hash, version, applied_at) VALUES (?, ?, 'h', 1, ?)").run(caseId, project, then);
    // A link needs its case and its source; one per case.
    assert.throws(() => link("c-gone", "p-old"), /FOREIGN KEY|constraint/i, "a link needs its case");
    assert.throws(() => link("c-two", "p-two"), /FOREIGN KEY|constraint/i, "a link needs its source (p-two has none)");
    link("c-old", "p-old");
    assert.throws(() => link("c-old", "p-old"), /UNIQUE|constraint/i, "one link per case");
    db.prepare("INSERT INTO workbook_sources (project_id, path, updated_at) VALUES ('p-two', '/tmp/two.xlsx', ?)").run(then);
    link("c-two", "p-two");
    link("c-three", "p-two");
    const left = () => now("SELECT case_id FROM workbook_links ORDER BY case_id").map((row) => row.case_id);
    assert.deepEqual(left(), ["c-old", "c-three", "c-two"]);
    // The case's deletion takes its link, the source's deletion takes every link of its project, the project's deletion the rest.
    db.prepare("DELETE FROM cases WHERE id = 'c-three'").run();
    assert.deepEqual(left(), ["c-old", "c-two"], "a case takes its link");
    db.prepare("DELETE FROM workbook_sources WHERE project_id = 'p-two'").run();
    assert.deepEqual(left(), ["c-old"], "a source takes its links, and no other project's");
    assert.equal(now("SELECT COUNT(*) AS n FROM cases WHERE project_id = 'p-two'")[0]!.n, 1, "the remaining case of that project stays");
    db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
    assert.deepEqual(left(), [], "a project takes its links");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("TB-054a: a database from the step before the test accounts keeps every table and row and gains two empty tables and the void trigger; the trigger voids a confirmation only on a real change; rows cascade; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-test-account-"));
  let db: ReturnType<typeof openDb> | undefined;
  try {
    // The step is found by its text, never by number (other tickets append steps in parallel).
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE environment_test_accounts"));
    assert.ok(at >= 0, "a migration step creates the environment_test_accounts table");
    assert.ok(MIGRATIONS[at]!.includes("CREATE TABLE project_ai_budgets"), "the same step creates the ceiling table");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-12-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO environments (id, project_id, name, base_url, allowed_origins, production, created_at) VALUES ('e-old', 'p-old', 'staging', 'https://staging.example.test', '["https://staging.example.test"]', 0, '${then}');
      INSERT INTO audit_log (at, action, target, detail) VALUES ('${then}', 'project.create', 'p-old', '{}');
    `);
    const rows = (sql: string) => raw.prepare(sql).all().map((row) => ({ ...row }));
    const tables = ["projects", "environments", "audit_log"];
    const before = tables.map((name) => rows(`SELECT * FROM ${name}`));
    assert.deepEqual(rows("SELECT name FROM sqlite_master WHERE name LIKE 'environment_test_accounts%' OR name = 'project_ai_budgets'"), [], "the old database has neither object");
    raw.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length, "start-up succeeds");
    const now = (sql: string) => db!.prepare(sql).all().map((row) => ({ ...row }));
    tables.forEach((name, index) => {
      const after = now(`SELECT * FROM ${name}`);
      assert.equal(after.length, before[index]!.length, name + " keeps its rows");
      after.forEach((row, n) => assert.deepEqual(Object.fromEntries(Object.keys(before[index]![n]!).map((key) => [key, row[key]])), before[index]![n], name + " row " + n));
    });
    assert.deepEqual(
      now("PRAGMA table_info(environment_test_accounts)").map((column) => column.name),
      ["environment_id", "sign_in_path", "username_field", "password_field", "submit_button", "signed_in_marker", "username_secret", "password_secret", "confirmed_at", "updated_at"],
    );
    assert.deepEqual(now("PRAGMA table_info(project_ai_budgets)").map((column) => column.name), ["project_id", "ceiling_usd", "updated_at"]);
    assert.equal(now("SELECT COUNT(*) AS n FROM environment_test_accounts")[0]!.n, 0, "no environment has a test account");
    assert.equal(now("SELECT COUNT(*) AS n FROM project_ai_budgets")[0]!.n, 0, "no project has a ceiling: every project reads the 50 of today");
    assert.deepEqual(now("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'environment_test_accounts%'").map((row) => row.name), ["environment_test_accounts_void"], "the trigger exists");

    const account = () =>
      db!.prepare("INSERT OR REPLACE INTO environment_test_accounts (environment_id, sign_in_path, username_field, password_field, submit_button, signed_in_marker, username_secret, password_secret, confirmed_at, updated_at) VALUES ('e-old', '/login', '#u', '#p', 'button', '#in', 'TB_USER', 'TB_PASS', ?, ?)").run(then, then);
    const confirmed = () => now("SELECT confirmed_at FROM environment_test_accounts")[0]!.confirmed_at;
    // The trigger clears the confirmation on a new base URL, a new origin list and production on; not on a rename, a manual-browser switch or a repeated value.
    for (const [what, sql, voided] of [
      ["a rename", "UPDATE environments SET name = 'renamed' WHERE id = 'e-old'", false],
      ["a manual-browser switch", "UPDATE environments SET manual_browser = 1 WHERE id = 'e-old'", false],
      ["the same base URL", "UPDATE environments SET base_url = 'https://staging.example.test' WHERE id = 'e-old'", false],
      ["a new base URL", "UPDATE environments SET base_url = 'https://other.example.test' WHERE id = 'e-old'", true],
      ["a new origin list", "UPDATE environments SET allowed_origins = '[\"https://staging.example.test\",\"https://cdn.example.test\"]' WHERE id = 'e-old'", true],
      ["production on", "UPDATE environments SET production = 1 WHERE id = 'e-old'", true],
    ] as const) {
      account();
      db.prepare("UPDATE environments SET production = 0, manual_browser = 0 WHERE id = 'e-old'").run();
      account();
      db.exec(sql);
      assert.equal(confirmed(), voided ? null : then, what);
    }
    // Production switched off again does not confirm anything.
    db.prepare("UPDATE environments SET production = 1 WHERE id = 'e-old'").run();
    db.prepare("UPDATE environments SET production = 0 WHERE id = 'e-old'").run();
    assert.equal(confirmed(), null);
    // A ceiling and a test account need their project and environment, and go with them.
    assert.throws(() => db!.prepare("INSERT INTO project_ai_budgets (project_id, ceiling_usd, updated_at) VALUES ('p-gone', 5, ?)").run(then), /FOREIGN KEY|constraint/i, "a ceiling needs its project");
    assert.throws(() => db!.prepare("INSERT INTO environment_test_accounts (environment_id, sign_in_path, username_field, password_field, submit_button, signed_in_marker, username_secret, password_secret, updated_at) VALUES ('e-gone', '/l', 'a', 'b', 'c', 'd', 'U', 'P', ?)").run(then), /FOREIGN KEY|constraint/i, "an account needs its environment");
    db.prepare("INSERT INTO project_ai_budgets (project_id, ceiling_usd, updated_at) VALUES ('p-old', 5, ?)").run(then);
    account();
    db.prepare("DELETE FROM environments WHERE id = 'e-old'").run();
    assert.equal(now("SELECT COUNT(*) AS n FROM environment_test_accounts")[0]!.n, 0, "an environment takes its account");
    db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
    assert.equal(now("SELECT COUNT(*) AS n FROM project_ai_budgets")[0]!.n, 0, "a project takes its ceiling");
    db.close();
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    if (db?.isOpen) db.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
