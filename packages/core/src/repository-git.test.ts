import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  auditGit,
  createProject,
  createRepository,
  createRun,
  getRun,
  listAudit,
  runCode,
  runCodes,
  setRunCode,
  deleteProject,
  deleteRepository,
  folderInUse,
  folderName,
  folderOwner,
  gitHostList,
  getRepository,
  getRepositoryGit,
  gitBranch,
  gitHostAllowed,
  gitReady,
  gitToken,
  gitUrl,
  gitUsername,
  gitView,
  InputError,
  insertRepositoryGit,
  listRepositoryGit,
  markGitInterrupted,
  MIGRATIONS,
  openDb,
  prepareDataDir,
  recordFolderOwner,
  repositoryStates,
  sameGitAddress,
  setDefaultBranch,
  updateRepositoryGit,
  type Db,
} from "./index.ts";

// Undoes migration 15 (TB-050) so the upgrade tests below can replay it.
const DROP_TEMPLATE = ["objective", "test_data", "postconditions", "risk_keys", "execution_type", "estimate_minutes", "automation"]
  .map((column) => `ALTER TABLE cases DROP COLUMN ${column}; `)
  .join("");

// Undoes migration 16 (TB-052): the index on results.case_key goes before its column.
const DROP_RECORD =
  "DROP INDEX results_case_key; ALTER TABLE results DROP COLUMN steps; ALTER TABLE results DROP COLUMN case_version; ALTER TABLE results DROP COLUMN case_key; ALTER TABLE runs DROP COLUMN record; ALTER TABLE environments DROP COLUMN version_url; ALTER TABLE environments DROP COLUMN production; ";

// TB-054a (ADR 0074): the test account table, the ceiling table and the void trigger (it sits on `environments`, so it goes before any
// column of that table is dropped); nothing refers to them, so they go first of all.
// TB-095 (ADR 0085): the repository setup table of the last step (it refers to repositories, nothing refers to it) goes first of every replay, in this
// constant because every replay starts with it; IF EXISTS keeps a replay valid whichever steps exist.
const DROP_TEST_ACCOUNTS = "DROP TABLE IF EXISTS repository_setups; DROP TRIGGER IF EXISTS environment_test_accounts_void; DROP TABLE IF EXISTS environment_test_accounts; DROP TABLE IF EXISTS project_ai_budgets; ";

// Undoes migrations 28 (TB-077: the run metrics table and its index), 27, 26, 25, 24, 23 (TB-072: the audit guards and columns, the history columns), 22, 21 and 20 (TB-058): the version tables and columns (022), the case proposals, then the documents table and the requirement columns that point at it (the index goes first).
// TB-046: the notifications table goes first, the way the newest step is undone first.
// TB-082: the load scenario table and the partial audit index go before all of them (nothing refers to them).
// TB-080a: the accessibility scan table of step 38 (it refers to runs, nothing refers to it) goes before everything else.
// TB-055b: the workbook link table (it refers to cases and to the source) goes first of all.
// TB-055a: the workbook source table (it refers to projects, nothing refers to it) goes before all of them.
// TB-080b: the matrix tables and the target column of step 39 go before that (nothing refers to them).
const DROP_DOCUMENTS = "DROP TABLE IF EXISTS workbook_links; DROP TABLE IF EXISTS workbook_sources; DROP TABLE a11y_evidence; DROP TABLE a11y_results; ALTER TABLE projects DROP COLUMN a11y_target; DROP TABLE accessibility_scans; DROP INDEX audit_log_load_import; DROP TABLE load_scenarios;DROP TABLE case_flow_links;DROP TABLE flow_requirements; DROP TABLE flows; DROP TABLE notifications; DROP TABLE run_metrics; DROP TABLE plan_decisions; DROP TABLE plan_baseline_items; DROP TABLE plan_baselines; ALTER TABLE plans DROP COLUMN revision_of; ALTER TABLE plans DROP COLUMN scope; ALTER TABLE plans DROP COLUMN environment_id; ALTER TABLE plans DROP COLUMN environment_name; ALTER TABLE plans DROP COLUMN start_date; ALTER TABLE plans DROP COLUMN end_date; ALTER TABLE plans DROP COLUMN exit_rule_version; ALTER TABLE plans DROP COLUMN edit_count; DROP TABLE gate_overrides; DROP TABLE gate_rules; DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete; DROP TRIGGER cycle_item_history_no_update; DROP INDEX audit_log_project; ALTER TABLE audit_log DROP COLUMN actor_kind; ALTER TABLE audit_log DROP COLUMN actor_id; ALTER TABLE audit_log DROP COLUMN actor_name; ALTER TABLE audit_log DROP COLUMN project_id; ALTER TABLE cycle_item_history DROP COLUMN note; ALTER TABLE cycle_item_history DROP COLUMN defect_key; ALTER TABLE cycle_item_history DROP COLUMN step_results; ALTER TABLE cycle_item_history DROP COLUMN revision; DROP TABLE case_review_flags; DROP TABLE requirement_revisions; ALTER TABLE requirements DROP COLUMN removed_at; ALTER TABLE requirements DROP COLUMN document_version; ALTER TABLE requirements DROP COLUMN section; DROP TABLE case_proposals; DROP INDEX requirements_document; ALTER TABLE requirements DROP COLUMN body; ALTER TABLE requirements DROP COLUMN anchor; ALTER TABLE requirements DROP COLUMN document_id; DROP TABLE documents; ";

// Undoes the run key step (TB-083c): nothing refers to it, so it goes first; found by its text, never by number.
// TB-081: the findings tables (nothing refers to them) go before everything else.
// TB-081b: the finding link table of step 37 goes before the findings it refers to; risk_keys leaves with the findings table.
const DROP_FINDINGS = "DROP INDEX IF EXISTS finding_requirements_requirement; DROP TABLE IF EXISTS finding_requirements; DROP INDEX IF EXISTS finding_history_finding; DROP TABLE IF EXISTS finding_history; DROP TABLE IF EXISTS findings; ";
const DROP_RUN_KEYS = "DROP INDEX results_run_title; DROP TABLE run_keys; ";

// Undoes the schedules step (TB-078): its triggers sit on suites and environments, so it goes first in every replay.
const DROP_SCHEDULES = "DROP TRIGGER schedules_void_on_environment; DROP TRIGGER schedules_void_on_suite_environment; DROP TABLE schedule_occurrences; DROP TABLE schedules; ";

// Undoes migration 19 (TB-051d): the assignee column of cycle items.
const DROP_ASSIGNEE = "ALTER TABLE cycle_items DROP COLUMN assignee_id; ";

// Undoes migration 18 (TB-053): the manual browser switch.
const DROP_BROWSER = "ALTER TABLE environments DROP COLUMN manual_browser; ";

// Undoes migration 17 (TB-051): the history table and the executor and revision columns of cycle items.
const DROP_MANUAL =
  "DROP TABLE cycle_item_history; ALTER TABLE cycle_items DROP COLUMN revision; ALTER TABLE cycle_items DROP COLUMN executed_by_name; ALTER TABLE cycle_items DROP COLUMN executed_by; ";

async function withDb(work: (db: Db, dataDir: string) => void | Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-repository-git-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    const db = openDb(dataDir);
    try {
      await work(db, dataDir);
    } finally {
      if (db.isOpen) db.close();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const refused = (work: () => unknown, field: string, code: string) =>
  assert.throws(work, (error) => error instanceof InputError && error.field === field && error.code === code, `${field} ${code}`);

const SEALED = new Uint8Array([1, 2, 3]);

function connect(db: Db, projectId: string, folder: string, state: "waiting" | "adopted" = "waiting") {
  const repository = createRepository(db, projectId, { name: folder, location: "/data/repos/" + folder }, { hosted: true });
  insertRepositoryGit(db, repository.id, {
    url: "https://gitlab.example.com/g/" + folder + ".git",
    branch: null,
    tokenVersion: 1,
    tokenSealed: SEALED,
    adopted: state === "adopted",
    state,
  });
  return repository;
}

test("migration 9: a new database has repository_git; a v8 database with repositories upgrades and keeps them", async () => {
  await withDb(async (db, dataDir) => {
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.ok(MIGRATIONS.length >= 9);
    const project = createProject(db, { name: "Old" });
    const repository = createRepository(db, project.id, { name: "web", location: "/data/repos/web" });
    const later = createProject(db, { name: "Later" });
    createRepository(db, later.id, { name: "web", location: "/data/repos/web" });
    createRepository(db, later.id, { name: "api", location: "/data/repos/api" });
    createRepository(db, later.id, { name: "local", location: "/srv/local" });
    db.exec(DROP_TEST_ACCOUNTS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_SCHEDULES +"DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; DROP TABLE repository_folders; DROP TABLE repository_git; ALTER TABLE runs DROP COLUMN code; DROP TABLE artifact_defects; DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_DOCUMENTS + DROP_ASSIGNEE + DROP_BROWSER + DROP_MANUAL + DROP_RECORD + DROP_TEMPLATE + "PRAGMA user_version = 8;");
    db.close();

    const upgraded = openDb(dataDir);
    try {
      assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
      assert.deepEqual(getRepository(upgraded, repository.id), repository);
      assert.equal(getRepositoryGit(upgraded, repository.id), null, "an existing repository is not connected");
      const columns = (upgraded.prepare("PRAGMA table_info(repository_git)").all() as Array<{ name: string }>).map((column) => column.name);
      assert.ok(columns.includes("token_sealed"));
      assert.ok(!columns.some((name) => /username/.test(name)), "the token user name is sealed with the token, never a column");
      assert.deepEqual(
        upgraded.prepare("SELECT location, project_id FROM repository_folders ORDER BY location").all().map((row) => ({ ...row })),
        [
          { location: "/data/repos/api", project_id: later.id },
          { location: "/data/repos/web", project_id: project.id },
        ],
        "hosted folders only, each owned by its first creator",
      );
    } finally {
      upgraded.close();
    }
    assert.match((await readdir(join(dataDir, "backups")))[0]!, /^bench\.db\.v8-\d{14}\.bak$/);
  });
});

test("gitUrl: only an https address without user info, query, fragment or empty path", () => {
  assert.equal(gitUrl("https://GitLab.Example.com/group/project.git"), "https://gitlab.example.com/group/project.git");
  for (const value of [
    "http://gitlab.example.com/g/p.git",
    "ssh://git@gitlab.example.com/g/p.git",
    "git@gitlab.example.com:g/p.git",
    "file:///srv/p.git",
    "ext::sh -c touch% /tmp/x",
    "https://user:password@gitlab.example.com/g/p.git",
    "https://oauth2@gitlab.example.com/g/p.git",
    "https://gitlab.example.com/g/p .git",
    "-https://gitlab.example.com/g/p.git",
    "https://gitlab.example.com/" + "a".repeat(1024),
    "https://gitlab.example.com/g/p.git?x=1",
    "https://gitlab.example.com/g/p.git#x",
    "https://gitlab.example.com/",
    "https://gitlab.example.com/g/p\u0001.git",
    "",
    42,
    undefined,
  ])
    refused(() => gitUrl(value), "url", "invalid-address");
});

test("gitHostAllowed: the address's host with its port unless 443, against the deployment list", () => {
  assert.ok(gitHostAllowed(gitUrl("https://GITLAB.example.com/g/p"), ["gitlab.example.com"]));
  assert.ok(gitHostAllowed(gitUrl("https://gitlab.example.com:443/g/p"), ["gitlab.example.com"]));
  assert.ok(gitHostAllowed(gitUrl("https://gitlab.example.com:8443/g/p"), ["gitlab.example.com:8443"]));
  assert.ok(!gitHostAllowed(gitUrl("https://gitlab.example.com:8443/g/p"), ["gitlab.example.com"]));
  assert.ok(!gitHostAllowed(gitUrl("https://evil.example.com/g/p"), ["gitlab.example.com"]));
  assert.ok(!gitHostAllowed(gitUrl("https://gitlab.example.com/g/p"), []), "an empty list refuses everything");
});

test("gitToken: printable ASCII without spaces, 8 to 512 characters", () => {
  assert.equal(gitToken("glpat-abc_DEF.123~!"), "glpat-abc_DEF.123~!");
  assert.equal(gitToken("x".repeat(8)).length, 8);
  assert.equal(gitToken("x".repeat(512)).length, 512);
  for (const value of ["", " ", "x", "short", "x".repeat(7), "has space", "tab\there", "line\nbreak", "\u0000x", "x".repeat(513), "é-token", null, undefined, 5])
    refused(() => gitToken(value), "token", "invalid-token");
});

test("gitUsername: empty means oauth2; a deploy token's name is kept; anything that could break the Basic header is refused", () => {
  for (const value of [undefined, null, ""]) assert.equal(gitUsername(value), "oauth2");
  assert.equal(gitUsername("gitlab+deploy-token-12"), "gitlab+deploy-token-12");
  assert.equal(gitUsername("a"), "a");
  assert.equal(gitUsername("A".repeat(255)).length, 255);
  for (const value of ["user:name", "user name", "user\u0007", "user@host", "user/x", ".user", "+user", "-user", "A".repeat(256), " oauth2", 7])
    refused(() => gitUsername(value), "tokenUsername", "invalid-username");
});

test("folderName: letters, digits, ., _ and - starting with a letter or digit", () => {
  for (const value of ["web", "Web_2", "a.b-c", "a".repeat(100)]) assert.equal(folderName(value), value);
  for (const value of [".", "..", ".hidden", "-x", "a/b", "a b", "a".repeat(101), "", null])
    refused(() => folderName(value), "folder", "invalid-name");
});

test("gitBranch: empty means the GitLab default branch; git's unsafe names are refused", () => {
  for (const value of [undefined, null, ""]) assert.equal(gitBranch(value), null);
  for (const value of ["main", "release/1.2", "feature+x", "a".repeat(255)]) assert.equal(gitBranch(value), value);
  for (const value of [
    "-main",
    "/main",
    "main/",
    "main.",
    "main.lock",
    "a..b",
    "a//b",
    "a@{b",
    "a~1",
    "a^",
    "a:b",
    "a?",
    "a*",
    "a[b",
    "a\\b",
    "a b",
    "a\u0000",
    "a".repeat(256),
    3,
  ])
    refused(() => gitBranch(value), "branch", "invalid-branch");
});

test("createRepository: hosted accepts only /data/repos/<folder>; local keeps every location", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    for (const location of ["/srv/web", "/data/repos/a/b", "/data/repos/../x", "/data/repos/", "https://gitlab.example.com/g/p.git"])
      refused(() => createRepository(db, project.id, { name: "x", location }, { hosted: true }), "location", "invalid-location");
    assert.equal(createRepository(db, project.id, { name: "vm", location: "/data/repos/web" }, { hosted: true }).location, "/data/repos/web");
    assert.equal(createRepository(db, project.id, { name: "local", location: "/srv/web" }).location, "/srv/web");
  });
});

test("folderInUse: any repository of any project resolving to the folder, except the one named", async () => {
  await withDb((db) => {
    const one = createProject(db, { name: "One" });
    const two = createProject(db, { name: "Two" });
    const web = createRepository(db, one.id, { name: "web", location: "/data/repos/web/" });
    assert.ok(folderInUse(db, "/data/repos/web"));
    assert.ok(folderInUse(db, "/data/repos/x/../web"));
    assert.ok(!folderInUse(db, "/data/repos/web", web.id));
    assert.ok(!folderInUse(db, "/data/repos/api"));
    createRepository(db, two.id, { name: "web", location: "/data/repos/web" });
    assert.ok(folderInUse(db, "/data/repos/web", web.id), "another project's repository still counts");
  });
});

test("sameGitAddress: scheme and host case, user info, a trailing slash and .git do not matter; anything unreadable never matches", () => {
  const url = "https://gitlab.example.com/g/p.git";
  for (const origin of ["https://GitLab.example.com/g/p", "https://gitlab.example.com/g/p/", "https://oauth2:x@gitlab.example.com/g/p.git"])
    assert.ok(sameGitAddress(origin, url), origin);
  for (const origin of [null, "", "git@gitlab.example.com:g/p.git", "https://gitlab.example.com/g/other.git", "https://evil.example.com/g/p.git", "https://gitlab.example.com/G/p.git"])
    assert.ok(!sameGitAddress(origin, url), String(origin));
});

test("state: ready rule, interrupted at start, field-by-field views and the five-code state list", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    const waiting = connect(db, project.id, "web");
    const adopted = connect(db, project.id, "old", "adopted");
    const plain = createRepository(db, project.id, { name: "plain", location: "/srv/elsewhere" });

    assert.ok(!gitReady(getRepositoryGit(db, waiting.id)!), "no checkout yet");
    assert.ok(gitReady(getRepositoryGit(db, adopted.id)!), "an adopted folder is ready");
    updateRepositoryGit(db, waiting.id, { state: "up-to-date", commit: "0123456789ab", checkedOutBranch: "main", updatedAt: "2026-10-28T00:00:00.000Z" });
    assert.ok(gitReady(getRepositoryGit(db, waiting.id)!));
    updateRepositoryGit(db, waiting.id, { state: "cloning" });
    assert.ok(!gitReady(getRepositoryGit(db, waiting.id)!), "not while it copies");
    updateRepositoryGit(db, waiting.id, { state: "failed", reason: "network-failed" });
    assert.ok(gitReady(getRepositoryGit(db, waiting.id)!), "a failure keeps the last good commit");

    updateRepositoryGit(db, waiting.id, { state: "cloning", dependencies: "waiting" });
    updateRepositoryGit(db, adopted.id, { dependencies: "installing" });
    markGitInterrupted(db);
    const after = getRepositoryGit(db, waiting.id)!;
    assert.deepEqual([after.state, after.reason, after.dependencies, after.dependenciesReason, after.commit], ["failed", "interrupted", "failed", "interrupted", "0123456789ab"]);
    assert.deepEqual([getRepositoryGit(db, adopted.id)!.state, getRepositoryGit(db, adopted.id)!.dependencies], ["adopted", "failed"]);

    updateRepositoryGit(db, waiting.id, { output: ["fatal: x"] });
    const git = getRepositoryGit(db, waiting.id)!;
    assert.deepEqual(Object.keys(gitView(git, false)).sort(), ["dependencies", "dependenciesReason", "ready", "reason", "state", "updatedAt"]);
    const member = gitView(git, true);
    assert.deepEqual(member.output, ["fatal: x"]);
    assert.equal(member.url, "https://gitlab.example.com/g/web.git");
    assert.ok(!("tokenSealed" in member) && !("tokenUsername" in member) && !("tokenVersion" in member));
    assert.deepEqual([...listRepositoryGit(db, project.id).keys()].sort(), [waiting.id, adopted.id].sort());

    const states = repositoryStates(db, project.id, new Set(["web"]));
    assert.deepEqual(states, [
      { presence: "on-vm", state: "failed", reason: "interrupted", dependencies: "failed", dependenciesReason: "interrupted" },
      { presence: "missing", state: "adopted", reason: null, dependencies: "failed", dependenciesReason: "interrupted" },
      { presence: "not-runnable", state: null, reason: null, dependencies: null, dependenciesReason: null },
    ]);
    assert.equal(repositoryStates(db, project.id, null)[0]!.presence, "unknown", "no answer from the launcher is never missing");

    deleteRepository(db, plain.id);
    deleteRepository(db, adopted.id);
    assert.equal(getRepositoryGit(db, adopted.id), null, "the sealed credential goes with the repository");
  });
});

test("TB-017 AC10, AC12, AC13: gitView shows the first 12 characters of a stored 40-hex or 64-hex id to members, passes a legacy 12 through, and gives non-members no commit", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    const repository = connect(db, project.id, "web");
    const sha1 = "0123456789abcdef0123456789abcdef01234567";
    const sha256 = "fedcba9876543210".repeat(4);
    for (const [stored, shown] of [[sha1, sha1.slice(0, 12)], [sha256, sha256.slice(0, 12)], ["0123456789ab", "0123456789ab"]] as const) {
      updateRepositoryGit(db, repository.id, { state: "up-to-date", commit: stored });
      const git = getRepositoryGit(db, repository.id)!;
      assert.equal(git.commit, stored, "the stored value is read whole");
      assert.equal(gitView(git, true).commit, shown, "members see 12 characters of " + stored.length);
      const other = gitView(git, false);
      assert.ok(!("commit" in other) && !JSON.stringify(other).includes(shown), "non-members see no part of " + stored.length);
    }
    updateRepositoryGit(db, repository.id, { commit: null });
    assert.equal(gitView(getRepositoryGit(db, repository.id)!, true).commit, null);
  });
});

test("TB-004 ready rule: an update waiting or running keeps the last good code runnable; a clone or no code never is", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    const repository = connect(db, project.id, "web");
    const adopted = connect(db, project.id, "old", "adopted");
    const ready = (id: string) => gitReady(getRepositoryGit(db, id)!);
    const table: Array<[string, string | null, string, boolean]> = [
      ["waiting", "0123456789ab", "web", true],
      ["updating", "0123456789ab", "web", true],
      ["failed", "0123456789ab", "web", true],
      ["cloning", "0123456789ab", "web", false],
      ["waiting", null, "web", false],
      ["updating", null, "web", false],
      ["failed", null, "web", false],
      ["updating", null, "old", true],
      ["cloning", null, "old", false],
    ];
    for (const [state, commit, name, expected] of table) {
      const id = name === "web" ? repository.id : adopted.id;
      updateRepositoryGit(db, id, { state: state as "waiting", commit });
      assert.equal(ready(id), expected, `${name} ${state} ${commit}`);
    }
  });
});

test("TB-004 interrupted at start: an update waiting or running ends failed / interrupted and keeps its commit", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    const updating = connect(db, project.id, "a");
    const waiting = connect(db, project.id, "b");
    const done = connect(db, project.id, "c");
    updateRepositoryGit(db, updating.id, { state: "updating", commit: "0123456789ab", checkedOutBranch: "main", updatedAt: "2026-10-28T00:00:00.000Z" });
    updateRepositoryGit(db, waiting.id, { state: "waiting", commit: "ba9876543210" });
    updateRepositoryGit(db, done.id, { state: "up-to-date", commit: "aaaaaaaaaaaa" });
    markGitInterrupted(db);
    const a = getRepositoryGit(db, updating.id)!;
    assert.deepEqual([a.state, a.reason, a.commit, a.checkedOutBranch, a.updatedAt], ["failed", "interrupted", "0123456789ab", "main", "2026-10-28T00:00:00.000Z"]);
    assert.deepEqual([getRepositoryGit(db, waiting.id)!.state, getRepositoryGit(db, waiting.id)!.commit], ["failed", "ba9876543210"]);
    assert.equal(getRepositoryGit(db, done.id)!.state, "up-to-date");
  });
});

test("TB-004 auditGit: trigger and outcome; a run's job names the run instead of an account; no extra keys otherwise", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    const repository = connect(db, project.id, "web");
    auditGit(db, "clone", repository.id, "lead.one", "up-to-date");
    auditGit(db, "update", repository.id, "lead.one", "branch-not-found", { trigger: "manual" });
    auditGit(db, "update", repository.id, "", "up-to-date", { trigger: "run", runId: "RUN-1" });
    const [run, manual, clone] = listAudit(db, 3);
    const base = { projectId: project.id, repository: "web" };
    assert.deepEqual(clone!.detail, { ...base, user: "lead.one", outcome: "up-to-date" });
    assert.deepEqual(manual!.detail, { ...base, trigger: "manual", user: "lead.one", outcome: "branch-not-found" });
    assert.deepEqual(run!.detail, { ...base, trigger: "run", runId: "RUN-1", outcome: "up-to-date" });
    assert.equal(run!.action, "repository.update");
  });
});

test("TB-018 AC20 auditGit: pruned, sizeBefore and sizeAfter join the details only when given; false keeps no sizes; nothing else changes", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    const repository = connect(db, project.id, "web");
    auditGit(db, "update", repository.id, "lead.one", "up-to-date", { trigger: "manual", pruned: true, sizeBefore: 1_503_238_554, sizeAfter: 639_631_360 });
    auditGit(db, "update", repository.id, "", "too-large", { trigger: "run", runId: "RUN-1", pruned: false });
    auditGit(db, "clone", repository.id, "lead.one", "up-to-date", { pruned: true, sizeBefore: 0, sizeAfter: 0 });
    auditGit(db, "update", repository.id, "lead.one", "up-to-date", { trigger: "manual" });
    const [bare, clone, run, manual] = listAudit(db, 4);
    const base = { projectId: project.id, repository: "web" };
    assert.deepEqual(manual!.detail, { ...base, trigger: "manual", user: "lead.one", pruned: true, sizeBefore: 1_503_238_554, sizeAfter: 639_631_360, outcome: "up-to-date" });
    assert.deepEqual(run!.detail, { ...base, trigger: "run", runId: "RUN-1", pruned: false, outcome: "too-large" });
    assert.deepEqual(clone!.detail, { ...base, user: "lead.one", pruned: true, sizeBefore: 0, sizeAfter: 0, outcome: "up-to-date" }, "a size of 0 is kept");
    assert.deepEqual(bare!.detail, { ...base, trigger: "manual", user: "lead.one", outcome: "up-to-date" }, "no pruned key unless given");
  });
});

test("TB-004 migration 10 and run code: a v9 database with runs upgrades with code null; set, read in one query, cleared", async () => {
  await withDb(async (db, dataDir) => {
    const project = createProject(db, { name: "P" });
    const old = createRun(db, { projectId: project.id, suiteId: null, label: "Before" });
    db.exec(DROP_TEST_ACCOUNTS + DROP_FINDINGS + DROP_RUN_KEYS + DROP_SCHEDULES +"DROP TABLE repository_clones; DROP INDEX cases_share; DROP TABLE share_state; DROP TABLE share_folders; ALTER TABLE case_versions DROP COLUMN author; ALTER TABLE cases DROP COLUMN updated_by; ALTER TABLE cases DROP COLUMN share_id; ALTER TABLE runs DROP COLUMN code; DROP TABLE artifact_defects; DROP TABLE artifacts; ALTER TABLE runs DROP COLUMN evidence; " + DROP_DOCUMENTS + DROP_ASSIGNEE + DROP_BROWSER + DROP_MANUAL + DROP_RECORD + DROP_TEMPLATE + "PRAGMA user_version = 9;");
    db.close();
    const upgraded = openDb(dataDir);
    try {
      assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
      assert.deepEqual(getRun(upgraded, old.id), old, "the Run shape does not change");
      assert.equal(runCode(upgraded, old.id), null, "a run before the migration has no code");
      const run = createRun(upgraded, { projectId: project.id, suiteId: null, label: "After" });
      const code = { phase: "ready" as const, commit: "0123456789ab", updateReason: "network-failed", dependenciesReason: null };
      setRunCode(upgraded, run.id, code);
      assert.deepEqual(runCode(upgraded, run.id), code);
      assert.deepEqual([...runCodes(upgraded, [old.id, run.id]).keys()], [run.id]);
      assert.deepEqual(runCodes(upgraded, []).size, 0);
      setRunCode(upgraded, run.id, null);
      assert.equal(runCode(upgraded, run.id), null);
    } finally {
      upgraded.close();
    }
  });
});

test("deleteProject: refused while a repository job waits or runs", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    const repository = connect(db, project.id, "web");
    refused(() => deleteProject(db, project.id), "project", "project-busy");
    updateRepositoryGit(db, repository.id, { state: "failed", dependencies: "installing" });
    refused(() => deleteProject(db, project.id), "project", "project-busy");
    updateRepositoryGit(db, repository.id, { dependencies: "failed" });
    deleteProject(db, project.id);
  });
});

test("folder owner: the first hosted creator, taken over by a connect, kept after the repository and the project are deleted", async () => {
  await withDb((db) => {
    const one = createProject(db, { name: "One" });
    const two = createProject(db, { name: "Two" });
    assert.equal(folderOwner(db, "/data/repos/web"), null);
    createRepository(db, one.id, { name: "local", location: "/data/repos/web" });
    assert.equal(folderOwner(db, "/data/repos/web"), null, "a local instance records nothing");
    const web = createRepository(db, one.id, { name: "web", location: "/data/repos/web" }, { hosted: true });
    assert.equal(folderOwner(db, "/data/repos/web"), one.id);
    const hand = createRepository(db, two.id, { name: "web", location: "/data/repos/web" }, { hosted: true });
    assert.equal(folderOwner(db, "/data/repos/web"), one.id, "a later hand row does not take the folder over");
    deleteRepository(db, web.id);
    deleteRepository(db, hand.id);
    assert.equal(folderOwner(db, "/data/repos/web"), one.id, "kept after the repository is deleted");
    deleteProject(db, one.id);
    assert.equal(folderOwner(db, "/data/repos/web"), one.id, "kept after the project is deleted");
    recordFolderOwner(db, "/data/repos/web", two.id);
    assert.equal(folderOwner(db, "/data/repos/web"), two.id, "a connect takes it over");
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT project_id FROM repository_folders WHERE location = ?").all("x") as Array<{ detail: string }>;
    assert.match(plan[0]!.detail, /USING INDEX/);
  });
});

test("setDefaultBranch: GitLab's default branch becomes the repository's and is protected; an invalid name is refused", async () => {
  await withDb((db) => {
    const project = createProject(db, { name: "P" });
    const repository = createRepository(db, project.id, { name: "web", location: "/data/repos/web" }, { hosted: true });
    setDefaultBranch(db, repository.id, "master");
    const after = getRepository(db, repository.id);
    assert.deepEqual([after.defaultBranch, after.protectedBranches], ["master", ["master", "main"]]);
    setDefaultBranch(db, repository.id, "master");
    assert.deepEqual(getRepository(db, repository.id).protectedBranches, ["master", "main"], "listed once");
    refused(() => setDefaultBranch(db, repository.id, "feature+x"), "defaultBranch", "invalid-branch");
  });
});

test("gitHostList: lower case, :443 dropped as URL.host drops it, other ports kept; anything else refused", () => {
  assert.deepEqual(gitHostList(" GitLab.example.com:443 , gitlab.example.com:8443,,"), ["gitlab.example.com", "gitlab.example.com:8443"]);
  assert.ok(gitHostAllowed(gitUrl("https://gitlab.example.com:443/g/p"), gitHostList("gitlab.example.com:443")!));
  assert.deepEqual(gitHostList(""), []);
  for (const value of ["https://gitlab.example.com", "gitlab.example.com/x", "user@gitlab.example.com", "-gitlab.example.com", "gitlab.example.com:"])
    assert.equal(gitHostList(value), null, value);
});

// TB-021: migration 9 copied locations as written, so a folder owner row may be spelled `/data/repos/web/` or `/data/repos/x/../web`.
const seedOwner = (db: Db, location: string, projectId: string) => db.prepare("INSERT INTO repository_folders (location, project_id) VALUES (?, ?)").run(location, projectId);
const ownerRows = (db: Db) => db.prepare("SELECT location, project_id FROM repository_folders ORDER BY location").all().map((row) => ({ ...row }));

test("TB-021 folderOwner: alias spellings of a folder find its owner; where spellings disagree, a project other than the caller wins", async () => {
  await withDb((db) => {
    const a = createProject(db, { name: "A" });
    const b = createProject(db, { name: "B" });
    for (const alias of ["/data/repos/web/", "/data/repos//web", "/data/repos/x/../web"]) {
      db.exec("DELETE FROM repository_folders");
      seedOwner(db, alias, a.id);
      assert.equal(folderOwner(db, "/data/repos/web", b.id), a.id, alias + " as B");
      assert.equal(folderOwner(db, "/data/repos/web", a.id), a.id, alias + " as A");
      assert.equal(folderOwner(db, "/data/repos/web"), a.id, alias + " without a caller");
      assert.equal(folderOwner(db, "/data/repos/api", b.id), null, "another folder has no owner");
    }
    db.exec("DELETE FROM repository_folders");
    seedOwner(db, "/data/repos/web/", a.id);
    seedOwner(db, "/data/repos/web", b.id);
    assert.equal(folderOwner(db, "/data/repos/web", b.id), a.id, "rows web/=A and web=B, as B");
    assert.equal(folderOwner(db, "/data/repos/web", a.id), b.id, "rows web/=A and web=B, as A");
  });
});

test("TB-021 recordFolderOwner: the canonical row replaces alias rows of another owner; other folders stay", async () => {
  await withDb((db) => {
    const a = createProject(db, { name: "A" });
    const b = createProject(db, { name: "B" });
    seedOwner(db, "/data/repos/web/", a.id);
    seedOwner(db, "/data/repos/x/../web", a.id);
    seedOwner(db, "/data/repos/api", a.id);
    recordFolderOwner(db, "/data/repos/web", b.id);
    assert.deepEqual(ownerRows(db), [
      { location: "/data/repos/api", project_id: a.id },
      { location: "/data/repos/web", project_id: b.id },
    ]);
    assert.equal(folderOwner(db, "/data/repos/web", a.id), b.id);
    recordFolderOwner(db, "/data/repos/web", b.id);
    assert.equal(ownerRows(db).length, 2, "recording the owner again changes nothing");
  });
});

