import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

// node:sqlite is a release candidate in Node 24 and renames DatabaseSync later (DEP0210):
// keep every direct use of the module in this file.
export type Db = DatabaseSync;

/** Schema steps in order; `PRAGMA user_version` counts the ones applied. Exported for upgrade tests. */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL DEFAULT 'local',
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, name)
  );
  CREATE TABLE environments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    allowed_origins TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, name)
  );
  CREATE TABLE repositories (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    location TEXT NOT NULL,
    default_branch TEXT NOT NULL,
    protected_branches TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, name)
  );
  CREATE TABLE secrets (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    environment_id TEXT REFERENCES environments(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('env', 'file')),
    version INTEGER NOT NULL,
    sealed BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX secrets_scope ON secrets (project_id, IFNULL(environment_id, ''), name);
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}'
  );
  `,
  `
  CREATE TABLE suites (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    repository_id TEXT REFERENCES repositories(id) ON DELETE SET NULL,
    working_dir TEXT NOT NULL DEFAULT '',
    environment_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
    targets TEXT NOT NULL,
    env TEXT NOT NULL DEFAULT '{}',
    secret_names TEXT NOT NULL DEFAULT '[]',
    origin_keys TEXT NOT NULL DEFAULT '[]',
    script_pin TEXT,
    timeout_minutes INTEGER NOT NULL DEFAULT 60,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, name)
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    suite_id TEXT REFERENCES suites(id) ON DELETE SET NULL,
    label TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    environment_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    error_code TEXT,
    rerun_of TEXT,
    case_filter TEXT,
    source TEXT NOT NULL DEFAULT 'native',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    total INTEGER NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    flaky INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX runs_project ON runs (project_id, created_at DESC);
  CREATE INDEX runs_suite ON runs (suite_id, created_at DESC);
  CREATE TABLE results (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    case_id TEXT NOT NULL,
    title TEXT NOT NULL,
    file TEXT,
    status TEXT NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    retries INTEGER NOT NULL DEFAULT 0,
    flaky INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    message TEXT,
    PRIMARY KEY (run_id, seq)
  );
  CREATE INDEX results_case ON results (case_id);
  CREATE TABLE run_events (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
  );
  `,
  `
  CREATE TABLE cases (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    folder TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'functional',
    priority TEXT NOT NULL DEFAULT 'medium',
    preconditions TEXT NOT NULL DEFAULT '[]',
    steps TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'ready',
    source TEXT NOT NULL DEFAULT 'manual',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, key)
  );
  CREATE TABLE case_versions (
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (case_id, version)
  );
  CREATE TABLE requirements (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, key)
  );
  CREATE TABLE case_requirements (
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    PRIMARY KEY (case_id, requirement_id)
  );
  CREATE TABLE plans (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE (project_id, name)
  );
  CREATE TABLE cycles (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    plan_id TEXT REFERENCES plans(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    environment_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
    tester TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE TABLE cycle_items (
    cycle_id TEXT NOT NULL REFERENCES cycles(id) ON DELETE CASCADE,
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    case_version INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'untested',
    note TEXT NOT NULL DEFAULT '',
    defect_key TEXT,
    executed_at TEXT,
    PRIMARY KEY (cycle_id, case_id)
  );
  CREATE TABLE quarantine (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    case_key TEXT NOT NULL,
    reason TEXT NOT NULL,
    owner TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, case_key)
  );
  CREATE TABLE defects (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    url TEXT,
    title TEXT NOT NULL,
    case_key TEXT,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX defects_case ON defects (project_id, case_key);
  CREATE TABLE ingest_tokens (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE TABLE trackers (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    base_url TEXT NOT NULL,
    project_key TEXT NOT NULL,
    token_secret TEXT NOT NULL,
    user_secret TEXT
  );
  `,
  `
  CREATE TABLE repo_remotes (
    repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    base_url TEXT NOT NULL,
    project_path TEXT NOT NULL,
    remote_name TEXT NOT NULL DEFAULT 'origin',
    token_secret TEXT NOT NULL,
    commit_author TEXT NOT NULL,
    commit_trailer TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE agent_jobs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scenario TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    provider TEXT NOT NULL,
    agent TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    input TEXT NOT NULL,
    output TEXT,
    error_code TEXT,
    repository_id TEXT REFERENCES repositories(id) ON DELETE SET NULL,
    suite_id TEXT REFERENCES suites(id) ON DELETE SET NULL,
    base_branch TEXT,
    branch TEXT,
    worktree TEXT,
    verify_run_id TEXT,
    commit_sha TEXT,
    merge_request_url TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX agent_jobs_project ON agent_jobs (project_id, created_at DESC);
  ALTER TABLE runs ADD COLUMN worktree TEXT;
  CREATE TABLE agent_events (
    job_id TEXT NOT NULL REFERENCES agent_jobs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    code TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (job_id, seq)
  );
  `,
  `
  ALTER TABLE repo_remotes DROP COLUMN commit_trailer;
  ALTER TABLE repo_remotes ADD COLUMN branch_prefix TEXT NOT NULL DEFAULT 'test/ai-';
  `,
  // Manual QC records each step's status and the actual result the tester saw.
  `
  ALTER TABLE cycle_items ADD COLUMN step_results TEXT NOT NULL DEFAULT '[]';
  `,
  // Case owners (catalog column and filter) and per-run workers and retries from the run plan.
  `
  ALTER TABLE cases ADD COLUMN owner TEXT NOT NULL DEFAULT '';
  ALTER TABLE runs ADD COLUMN options TEXT NOT NULL DEFAULT '{}';
  `,
  // Hosted accounts: users (internal or external), sessions, roles with permissions, project members.
  // Lead and Viewer are built in and locked; Member is a starting point admins may change.
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL DEFAULT 'local',
    username TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'internal' CHECK (kind IN ('internal', 'external')),
    password_hash TEXT NOT NULL,
    admin INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT,
    must_change_password INTEGER NOT NULL DEFAULT 1,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    created_at TEXT NOT NULL,
    last_login_at TEXT,
    UNIQUE (workspace_id, username)
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE roles (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL DEFAULT 'local',
    name TEXT NOT NULL,
    permissions TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  INSERT INTO roles (id, name, permissions, created_at) VALUES
    ('lead', 'Lead', '[]', '2026-10-21T00:00:00.000Z'),
    ('member', 'Member', '["cases.write","manual.execute","runs.start","defects.write","ai.use"]', '2026-10-21T00:00:00.000Z'),
    ('viewer', 'Viewer', '[]', '2026-10-21T00:00:00.000Z');
  CREATE TABLE project_members (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id TEXT NOT NULL REFERENCES roles(id),
    added_at TEXT NOT NULL,
    PRIMARY KEY (project_id, user_id)
  );
  CREATE INDEX project_members_user ON project_members (user_id);
  `,
  // Hosted repositories connected to GitLab (TB-003, ADR 0007). The token and its user name are sealed together by the
  // vault (AAD repository-token|<repository id>|<token_version>) and stored nowhere else. No CHECK on state or
  // dependencies, so a later state needs no migration.
  `
  CREATE TABLE repository_git (
    repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    branch TEXT,
    token_version INTEGER NOT NULL,
    token_sealed BLOB NOT NULL,
    adopted INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    reason TEXT,
    checked_out_branch TEXT,
    commit_id TEXT,
    updated_at TEXT,
    dependencies TEXT NOT NULL DEFAULT 'none',
    dependencies_reason TEXT,
    output TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  -- The project that last created or connected a hosted folder. Kept when its repository or project is deleted, so a
  -- checkout left on the VM is never adopted or reused by another project. Existing rows: the first creator owns it.
  CREATE TABLE repository_folders (
    location TEXT PRIMARY KEY,
    project_id TEXT NOT NULL
  );
  INSERT OR IGNORE INTO repository_folders (location, project_id)
    SELECT location, project_id FROM repositories WHERE location LIKE '/data/repos/%' ORDER BY created_at, rowid;
  `,
  // The code a hosted run used (TB-004, ADR 0008): JSON {phase, commit, updateReason, dependenciesReason}. Null for every
  // run on a repository not connected to GitLab and for every run before this migration.
  `
  ALTER TABLE runs ADD COLUMN code TEXT;
  `,
  // Shared folders between local installs (TB-032, ADR 0018): stable case share ids, authorship and the three-way merge base.
  `
  ALTER TABLE cases ADD COLUMN share_id TEXT;
  ALTER TABLE cases ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';
  UPDATE cases SET share_id = id;
  CREATE UNIQUE INDEX cases_share ON cases (project_id, share_id);
  ALTER TABLE case_versions ADD COLUMN author TEXT NOT NULL DEFAULT '';
  CREATE TABLE share_folders (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, path TEXT NOT NULL, shared_project_id TEXT NOT NULL, last_sync TEXT);
  CREATE TABLE share_state (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind TEXT NOT NULL, share_id TEXT NOT NULL, base_hash TEXT, state TEXT NOT NULL DEFAULT 'synced', detail TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (project_id, kind, share_id));
  `,
  // Local clones over SSH (TB-042, ADR 0022): the address as typed and the clone's state; no credential column. No CHECK
  // on state, so the update states of TB-043 need no migration. `cleanup` is what a failed clone must undo, and only in
  // the folder `folder_id` ("<dev>:<inode>") names, so a folder replaced meanwhile is never touched.
  `
  CREATE TABLE repository_clones (
    repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    branch TEXT,
    state TEXT NOT NULL,
    reason TEXT,
    cleanup TEXT,
    folder_id TEXT,
    checked_out_branch TEXT,
    commit_id TEXT,
    updated_at TEXT,
    created_at TEXT NOT NULL
  );
  `,
  // Which cycles hold a case (TB-049): the delete check and the case_id foreign key look cycle_items up by case alone
  // (its primary key leads with cycle_id). IF NOT EXISTS: older upgrade tests replay earlier steps over a current schema.
  `
  CREATE INDEX IF NOT EXISTS cycle_items_case ON cycle_items (case_id);
  `,
  // Evidence (TB-059, ADR 0026): one row per file a run, a capture or a tester left; `path` is relative to the data
  // directory. Kind and source are checked in code, so a later kind needs no migration. `runs.evidence` is null until
  // the run's files are registered, then {"notStored": [...]} (and "kept": true when its container was not confirmed gone).
  `
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
    result_seq INTEGER,
    cycle_id TEXT REFERENCES cycles(id) ON DELETE CASCADE,
    case_id TEXT,
    case_key TEXT,
    case_version INTEGER,
    step INTEGER,
    test_title TEXT,
    attempt INTEGER,
    environment TEXT,
    app_version TEXT,
    test_commit TEXT,
    group_key TEXT,
    variant TEXT,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT
  );
  CREATE INDEX artifacts_run ON artifacts (run_id, result_seq, attempt);
  CREATE INDEX artifacts_cycle ON artifacts (cycle_id, case_id);
  CREATE INDEX artifacts_project ON artifacts (project_id, created_at DESC);
  ALTER TABLE runs ADD COLUMN evidence TEXT;
  `,
  // Case template v2 (TB-050, ADR 0028/0029): lists are JSON like `preconditions`; values are checked in code. Constant
  // defaults, so SQLite rewrites no row and `version`/`updated_at` stay. `automation` is the link JSON or null.
  `
  ALTER TABLE cases ADD COLUMN objective TEXT NOT NULL DEFAULT '';
  ALTER TABLE cases ADD COLUMN test_data TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE cases ADD COLUMN postconditions TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE cases ADD COLUMN risk_keys TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE cases ADD COLUMN execution_type TEXT NOT NULL DEFAULT 'manual';
  ALTER TABLE cases ADD COLUMN estimate_minutes INTEGER;
  ALTER TABLE cases ADD COLUMN automation TEXT;
  `,
  // Environments for runs (TB-052, ADR 0034/0036): the production mark (constant default, no row rewritten) and the
  // version URL; `runs.record` is the run's traceability JSON (null: run made before this step); results keep the case
  // key, its version at run start and the numbered steps (JSON, null when not recorded). The case page looks results up by key.
  `
  ALTER TABLE environments ADD COLUMN production INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE environments ADD COLUMN version_url TEXT;
  ALTER TABLE runs ADD COLUMN record TEXT;
  ALTER TABLE results ADD COLUMN case_key TEXT;
  ALTER TABLE results ADD COLUMN case_version INTEGER;
  ALTER TABLE results ADD COLUMN steps TEXT;
  CREATE INDEX IF NOT EXISTS results_case_key ON results (case_key);
  `,
  // Manual results (TB-051, ADR 0031/0032): who saved an item (a snapshot, no foreign key), a revision for the conflict
  // check and an append-only history per save. Defect keys typed before become defect rows once per project, key and
  // pinned case key; ids are UUID-shaped so the id routes accept them. No unique index: older duplicates may exist.
  `
  ALTER TABLE cycle_items ADD COLUMN executed_by TEXT;
  ALTER TABLE cycle_items ADD COLUMN executed_by_name TEXT;
  ALTER TABLE cycle_items ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE cycle_item_history (
    id INTEGER PRIMARY KEY,
    cycle_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    status TEXT NOT NULL,
    executed_by TEXT,
    executed_by_name TEXT,
    at TEXT NOT NULL,
    FOREIGN KEY (cycle_id, case_id) REFERENCES cycle_items (cycle_id, case_id) ON DELETE CASCADE
  );
  CREATE INDEX cycle_item_history_item ON cycle_item_history (cycle_id, case_id, id);
  INSERT INTO defects (id, project_id, key, url, title, case_key, run_id, created_at)
  SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
         || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
         project_id, key, NULL, key, case_key, NULL, created_at
    FROM (SELECT c.project_id, trim(i.defect_key) AS key, json_extract(v.data, '$.key') AS case_key,
                 COALESCE(MIN(i.executed_at), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AS created_at
            FROM cycle_items i JOIN cycles c ON c.id = i.cycle_id
            JOIN case_versions v ON v.case_id = i.case_id AND v.version = i.case_version
           WHERE i.defect_key IS NOT NULL AND trim(i.defect_key) <> ''
           GROUP BY c.project_id, trim(i.defect_key), json_extract(v.data, '$.key')) AS found
   WHERE NOT EXISTS (SELECT 1 FROM defects d WHERE d.project_id = found.project_id AND d.key = found.key AND d.case_key = found.case_key);
  `,
  // Manual browser switch (TB-053, ADR 0038): off for every environment; constant default, so no row is rewritten.
  `
  ALTER TABLE environments ADD COLUMN manual_browser INTEGER NOT NULL DEFAULT 0;
  `,
  // Who an item is for (TB-051, ADR 0033): a hosted hint, never a lock; null for every item before this step and always
  // locally. The account's deletion clears it. Looked up by item (primary key), so no index.
  `
  ALTER TABLE cycle_items ADD COLUMN assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL;
  `,
  // Requirement documents (TB-058, ADR 0039): the document's name, hash and size, never the file; requirements gain
  // their document, anchor and text. Constant defaults, so no row is rewritten; deleting a document keeps its rows.
  `
  CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    format TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    prefix TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, name)
  );
  ALTER TABLE requirements ADD COLUMN document_id TEXT REFERENCES documents(id) ON DELETE SET NULL;
  ALTER TABLE requirements ADD COLUMN anchor TEXT NOT NULL DEFAULT '';
  ALTER TABLE requirements ADD COLUMN body TEXT NOT NULL DEFAULT '';
  CREATE INDEX requirements_document ON requirements (document_id);
  `,
  // Case proposals (TB-058, ADR 0040): one row per proposal a document generation kept, never a case until a person
  // accepts it; the content (`data`) is nulled once decided, the title hash stays so a rejection is remembered. Status and
  // flags are checked in code. A deleted job or case leaves the row (SET NULL); a deleted requirement or project removes it.
  // The job and case indexes serve the foreign keys' SET NULL lookups and the per-job list.
  `
  CREATE TABLE case_proposals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    job_id TEXT REFERENCES agent_jobs(id) ON DELETE SET NULL,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    technique TEXT NOT NULL,
    title_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    data TEXT,
    flags TEXT NOT NULL DEFAULT '[]',
    case_id TEXT REFERENCES cases(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE INDEX case_proposals_queue ON case_proposals (project_id, status, requirement_id);
  CREATE INDEX case_proposals_seen ON case_proposals (requirement_id, title_hash);
  CREATE INDEX case_proposals_job ON case_proposals (job_id);
  CREATE INDEX case_proposals_case ON case_proposals (case_id);
  `,
  // Document versions (TB-058, ADR 0051): a version updates requirement rows in place; the replaced text stays in
  // requirement_revisions; a case linked to a changed requirement gets a review flag. Constant defaults, so no row is
  // rewritten.
  `
  ALTER TABLE documents ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE requirements ADD COLUMN section TEXT NOT NULL DEFAULT '';
  ALTER TABLE requirements ADD COLUMN document_version INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE requirements ADD COLUMN removed_at TEXT;
  CREATE TABLE requirement_revisions (
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    anchor TEXT NOT NULL,
    body TEXT NOT NULL,
    replaced_at TEXT NOT NULL,
    PRIMARY KEY (requirement_id, version)
  );
  CREATE TABLE case_review_flags (
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    document_version INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (case_id, requirement_id)
  );
  CREATE INDEX case_review_flags_requirement ON case_review_flags (requirement_id);
  `,
  // Audit actor and append-only rows (TB-072, ADR 0056); manual result saves kept whole. Older rows: actor NULL.
  `
  ALTER TABLE audit_log ADD COLUMN actor_kind TEXT;
  ALTER TABLE audit_log ADD COLUMN actor_id TEXT;
  ALTER TABLE audit_log ADD COLUMN actor_name TEXT;
  ALTER TABLE audit_log ADD COLUMN project_id TEXT;
  UPDATE audit_log SET project_id = COALESCE(
    CASE WHEN json_valid(detail) AND json_type(detail, '$.projectId') = 'text' THEN json_extract(detail, '$.projectId') END,
    CASE WHEN action IN ('project.create', 'project.update', 'project.delete', 'project.member-set',
      'project.member-remove', 'quarantine.set', 'quarantine.remove', 'tracker.set', 'tracker.remove', 'share.connect',
      'share.disconnect', 'secret.resolve') THEN target END);
  CREATE INDEX audit_log_project ON audit_log (project_id, id);
  CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit-append-only'); END;
  CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit-append-only'); END;
  ALTER TABLE cycle_item_history ADD COLUMN note TEXT;
  ALTER TABLE cycle_item_history ADD COLUMN defect_key TEXT;
  ALTER TABLE cycle_item_history ADD COLUMN step_results TEXT;
  ALTER TABLE cycle_item_history ADD COLUMN revision INTEGER;
  CREATE TRIGGER cycle_item_history_no_update BEFORE UPDATE ON cycle_item_history BEGIN SELECT RAISE(ABORT, 'history-append-only'); END;
  `,
  // Release gate (TB-073, ADR 0057): rule versions per project and one override per run, which keeps the evaluation it
  // overrode. Rows are never updated. No existing row changes.
  `
  CREATE TABLE gate_rules (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    rules TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    created_by_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, version)
  );
  CREATE TABLE gate_overrides (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    rule_version INTEGER NOT NULL,
    evaluation TEXT NOT NULL,
    reason TEXT NOT NULL,
    by_id TEXT,
    by_name TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL
  );
  CREATE TRIGGER gate_rules_no_update BEFORE UPDATE ON gate_rules BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER gate_overrides_no_update BEFORE UPDATE ON gate_overrides BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `,
  // Releases (TB-075, ADR 0060): plan scope, environment (id and name kept, no foreign key), days, pinned gate rule
  // version and an edit counter. Constant defaults, so no row is rewritten.
  `
  ALTER TABLE plans ADD COLUMN scope TEXT NOT NULL DEFAULT '{"caseKeys":[],"folders":[]}';
  ALTER TABLE plans ADD COLUMN environment_id TEXT;
  ALTER TABLE plans ADD COLUMN environment_name TEXT;
  ALTER TABLE plans ADD COLUMN start_date TEXT;
  ALTER TABLE plans ADD COLUMN end_date TEXT;
  ALTER TABLE plans ADD COLUMN exit_rule_version INTEGER;
  ALTER TABLE plans ADD COLUMN edit_count INTEGER NOT NULL DEFAULT 0;
  `,
  // Release baseline (TB-075, ADR 0060): one header per plan and one row per case with its key and version then; never
  // updated. A case in a baseline cannot be deleted (no action key; the plan's deletion removes its rows). Revisions
  // name the plan they revise (plain id, no foreign key).
  `
  ALTER TABLE plans ADD COLUMN revision_of TEXT;
  CREATE TABLE plan_baselines (
    plan_id TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
    case_count INTEGER NOT NULL,
    skipped INTEGER NOT NULL,
    by_id TEXT,
    by_name TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL
  );
  CREATE TABLE plan_baseline_items (
    plan_id TEXT NOT NULL REFERENCES plan_baselines(plan_id) ON DELETE CASCADE,
    case_id TEXT NOT NULL REFERENCES cases(id),
    case_key TEXT NOT NULL,
    case_version INTEGER NOT NULL,
    PRIMARY KEY (plan_id, case_id)
  );
  CREATE INDEX plan_baseline_items_case ON plan_baseline_items (case_id);
  CREATE TRIGGER plan_baselines_no_update BEFORE UPDATE ON plan_baselines BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER plan_baseline_items_no_update BEFORE UPDATE ON plan_baseline_items BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `,
  // Release decision (TB-075, ADR 0060): one go/no-go per plan with the gate evaluations and cycle totals of that moment
  // (JSON); never updated. The plan's deletion is refused in code; the project's deletion removes it. The project's rule
  // version then is kept next to the one used, so a plan pinned to a laxer version shows it.
  `
  CREATE TABLE plan_decisions (
    plan_id TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL,
    rule_version INTEGER NOT NULL,
    current_rule_version INTEGER NOT NULL,
    environment_id TEXT NOT NULL,
    environment_name TEXT NOT NULL,
    evaluations TEXT NOT NULL,
    cycles TEXT NOT NULL,
    by_id TEXT,
    by_name TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL
  );
  CREATE TRIGGER plan_decisions_no_update BEFORE UPDATE ON plan_decisions BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `,
  // Performance metrics (TB-077, ADR 0061): one row per Lighthouse run and URL (manifest place) with the median of its
  // reports. The run's, the suite's or the project's deletion removes them (a suite's deletion keeps its runs). No existing
  // row changes.
  `
  CREATE TABLE run_metrics (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    suite_id TEXT NOT NULL REFERENCES suites(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    url TEXT NOT NULL,
    report_count INTEGER NOT NULL,
    lcp_ms INTEGER,
    fcp_ms INTEGER,
    tbt_ms INTEGER,
    speed_index_ms INTEGER,
    cls REAL,
    performance INTEGER,
    accessibility INTEGER,
    best_practices INTEGER,
    seo INTEGER,
    truncated INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, seq)
  );
  CREATE INDEX run_metrics_suite ON run_metrics (suite_id, url);
  `,
  // Evidence slice b (TB-059, ADR 0026, ADR 0063): the SHA-256 of each artifact's stored bytes (null: not recorded,
  // rows before this step are never backfilled), links from defects to artifacts (at most 20 per defect, checked in
  // code), and the case evidence index. No existing row changes.
  `
  ALTER TABLE artifacts ADD COLUMN sha256 TEXT;
  CREATE TABLE artifact_defects (
    defect_id TEXT NOT NULL REFERENCES defects(id) ON DELETE CASCADE,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (defect_id, artifact_id)
  );
  CREATE INDEX artifact_defects_artifact ON artifact_defects (artifact_id);
  CREATE INDEX artifacts_case ON artifacts (project_id, case_key, created_at DESC);
  `,
  // Business flows (TB-061, ADR 0047): a flow is one row with its states and transitions as JSON (`model`) and a revision
  // for the conflict check; it names requirements through flow_requirements; a case maps its steps to one flow's
  // transitions in case_flow_links, outside the versioned case. Deleting a flow, a case, a requirement or a project
  // removes the rows that hang off it. No existing row changes.
  `
  CREATE TABLE flows (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    model TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX flows_project ON flows (project_id);
  CREATE TABLE flow_requirements (
    flow_id TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    PRIMARY KEY (flow_id, requirement_id)
  );
  CREATE INDEX flow_requirements_requirement ON flow_requirements (requirement_id);
  CREATE TABLE case_flow_links (
    case_id TEXT PRIMARY KEY REFERENCES cases(id) ON DELETE CASCADE,
    flow_id TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
    for_version INTEGER NOT NULL,
    steps TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX case_flow_links_flow ON case_flow_links (flow_id);
  `,
  // Notifications (TB-046, ADR 0023): local mode only, one row per end of a run, clone or update, AI job or shared-folder
  // sync; no recipient (this computer). event_key makes a repeated end a no-op. No existing row changes.
  `
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    object_type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    event_key TEXT NOT NULL UNIQUE,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    read_at TEXT
  );
  CREATE INDEX notifications_project ON notifications (project_id);
  `,
  // Evidence slice c (TB-059, ADR 0064): the repository path of a visual-diff group's baseline (repository-relative, "/"
  // separators; null: not recorded) and who accepted a run's actual image as the new baseline, and when (null: not
  // accepted; set once). The partial index finds a path's accepted images (review queue, stale check). No existing row
  // changes.
  `
  ALTER TABLE artifacts ADD COLUMN baseline_path TEXT;
  ALTER TABLE artifacts ADD COLUMN accepted_at TEXT;
  ALTER TABLE artifacts ADD COLUMN accepted_by TEXT;
  CREATE INDEX artifacts_baseline ON artifacts (project_id, baseline_path) WHERE accepted_at IS NOT NULL;
  `,
  // Load-test summaries (TB-082, ADR 0066): one row per imported scenario of a finished run, numbers only plus the
  // redacted threshold names and results; written once per run. The run's, the suite's or the project's deletion removes
  // them (a suite's deletion keeps its runs). The partial audit index finds a run's import row, which keeps a run whose rows
  // went with its suite from taking a second summary. No existing row changes.
  `
  CREATE TABLE load_scenarios (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    suite_id TEXT REFERENCES suites(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    requests INTEGER,
    error_rate REAL,
    avg_ms INTEGER,
    p95_ms INTEGER,
    p99_ms INTEGER,
    requests_per_second REAL,
    thresholds TEXT NOT NULL,
    threshold_count INTEGER NOT NULL,
    breached INTEGER NOT NULL,
    imported_at TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
  );
  CREATE INDEX load_scenarios_name ON load_scenarios (project_id, name);
  CREATE INDEX load_scenarios_suite ON load_scenarios (suite_id);
  CREATE INDEX audit_log_load_import ON audit_log (target) WHERE action = 'load.import';
  `,
  // Scheduled runs (TB-078, ADR 0065): at most one schedule per suite (local time HH:MM, one target, the stored production
  // confirmation), one occurrence per suite and local date (a queued run or a missed reason) so a date never starts twice,
  // and two triggers that void a confirmation when the suite is re-pointed or its environment loses the production mark
  // or changes its base URL or allowed origins. Local mode only; no existing row changes.
  `
  CREATE TABLE schedules (
    suite_id TEXT PRIMARY KEY REFERENCES suites(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL,
    time TEXT NOT NULL,
    target TEXT NOT NULL,
    confirmed_environment_id TEXT REFERENCES environments(id) ON DELETE SET NULL,
    saved_at TEXT NOT NULL
  );
  CREATE INDEX schedules_confirmed ON schedules (confirmed_environment_id) WHERE confirmed_environment_id IS NOT NULL;
  CREATE TABLE schedule_occurrences (
    suite_id TEXT NOT NULL REFERENCES suites(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    due_at TEXT NOT NULL,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    missed TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (suite_id, date)
  );
  CREATE INDEX schedule_occurrences_due ON schedule_occurrences (due_at);
  CREATE TRIGGER schedules_void_on_suite_environment AFTER UPDATE OF environment_id ON suites
    WHEN OLD.environment_id IS NOT NEW.environment_id
  BEGIN
    UPDATE schedules SET confirmed_environment_id = NULL WHERE suite_id = NEW.id;
  END;
  CREATE TRIGGER schedules_void_on_environment AFTER UPDATE OF production, base_url, allowed_origins ON environments
    WHEN (OLD.production = 1 AND NEW.production = 0) OR OLD.base_url IS NOT NEW.base_url OR OLD.allowed_origins IS NOT NEW.allowed_origins
  BEGIN
    UPDATE schedules SET confirmed_environment_id = NULL WHERE confirmed_environment_id = NEW.id;
  END;
  `,
  // CI shard merge (TB-083, ADR 0067): one row per run key of a project, written by an upload that names `runKey`; the run
  // it maps to, the first upload's time (the 24-hour window) and the upload count. The run's or the project's deletion
  // removes the row; runs made before this step have none, so they never take a merge. No existing row changes. The index
  // lets a merge read only the stored results that share a title with the upload.
  `
  CREATE TABLE run_keys (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    run_key TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    uploads INTEGER NOT NULL,
    PRIMARY KEY (project_id, run_key)
  );
  CREATE INDEX results_run_title ON results (run_id, title);
  `,
  // Security findings (TB-081, ADR 0068): one row per project and identity (SHA-256 of tool, rule id and fingerprint, or of
  // path and message; the raw fingerprint is never kept), with cleaned and redacted display text, severity, the stored
  // status and its accepted-risk end, owner, due date and a version for optimistic writes; one history row per status
  // change. Status and severity are checked in code. The project's deletion removes both. No existing row changes.
  `
  CREATE TABLE findings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    identity TEXT NOT NULL,
    tool TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    path TEXT,
    line INTEGER,
    severity TEXT NOT NULL,
    status TEXT NOT NULL,
    accepted_until TEXT,
    owner TEXT,
    due TEXT,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    version INTEGER NOT NULL,
    UNIQUE (project_id, identity)
  );
  CREATE TABLE finding_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    event TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    reason TEXT,
    accepted_until TEXT,
    actor_kind TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT NOT NULL
  );
  CREATE INDEX finding_history_finding ON finding_history (finding_id, id);
  `,
  // Finding links (TB-081, ADR 0069): requirement links in finding_requirements, which deleting the finding or the
  // requirement removes (the finding stays), and free-text risk keys as a JSON list on the finding, as on cases. No
  // existing row changes; every finding starts with no link.
  `
  ALTER TABLE findings ADD COLUMN risk_keys TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE finding_requirements (
    finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    PRIMARY KEY (finding_id, requirement_id)
  );
  CREATE INDEX finding_requirements_requirement ON finding_requirements (requirement_id);
  `,
  // Accessibility scans (TB-080, ADR 0070): one row per run and stored URL (redacted by the run-output rule), with the
  // violated-rule counts by impact, the element count and the violations as a JSON list of {id, impact, nodes}; nothing
  // else of the file. A re-import of a URL replaces its row. The run's or the project's deletion removes them; a suite's
  // deletion keeps its runs and their scans. No existing row changes.
  `
  CREATE TABLE accessibility_scans (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    critical INTEGER NOT NULL,
    serious INTEGER NOT NULL,
    moderate INTEGER NOT NULL,
    minor INTEGER NOT NULL,
    not_rated INTEGER NOT NULL,
    elements INTEGER NOT NULL,
    violations TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    PRIMARY KEY (run_id, url)
  );
  `,
  // Accessibility matrix (TB-080b, ADR 0071): the project's pinned catalogue target (null or an unknown id reads as no
  // target), one append-only result row per save (the newest per criterion and target is the current one) and one row
  // per criterion evidence file under evidence/a11y/<project id>/. The project's deletion removes them. No existing row
  // changes; every project starts with no target.
  `
  ALTER TABLE projects ADD COLUMN a11y_target TEXT;
  CREATE TABLE a11y_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    target TEXT NOT NULL,
    criterion TEXT NOT NULL,
    value TEXT NOT NULL,
    note TEXT NOT NULL,
    at TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT NOT NULL
  );
  CREATE INDEX a11y_results_criterion ON a11y_results (project_id, target, criterion, id);
  CREATE TRIGGER a11y_results_no_update BEFORE UPDATE ON a11y_results BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TABLE a11y_evidence (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    target TEXT NOT NULL,
    criterion TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT
  );
  CREATE INDEX a11y_evidence_criterion ON a11y_evidence (project_id, target, criterion);
  `,
  // Workbook source (TB-055a, ADR 0072), local mode only: at most one row per project, holding the real path of the team's
  // .xlsx, the chosen sheet (null until a mapping is saved), the header row, the steps layout, and the mapping (case field
  // to header text) and the value map as JSON. The project's deletion removes it. No existing row changes; every project
  // starts with no source. The primary key is the only lookup, so there is no further index.
  `
  CREATE TABLE workbook_sources (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    sheet TEXT,
    header_row INTEGER NOT NULL DEFAULT 1,
    layout TEXT NOT NULL DEFAULT 'one-cell',
    mapping TEXT NOT NULL DEFAULT '{}',
    value_map TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
  );
  `,
  // Workbook links (TB-055b, ADR 0073), local mode only: one row per case that a workbook apply created, updated or
  // matched, holding the preview hash of the row's mapped content and the case version after that apply. A later case
  // version means "edited here". Deleting the case, removing the project's source or deleting the project removes the row
  // by cascade; a path change upserts the source and keeps it. No existing row changes; every case starts unlinked.
  `
  CREATE TABLE workbook_links (
    case_id TEXT PRIMARY KEY REFERENCES cases(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES workbook_sources(project_id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    version INTEGER NOT NULL,
    applied_at TEXT NOT NULL
  );
  CREATE INDEX workbook_links_project ON workbook_links (project_id);
  `,
  // Environment test account (TB-054a, ADR 0074), local mode only: at most one sign-in recipe per environment, naming two
  // of its `env` secrets (never a value) and the time of the "no real personal data" confirmation. The trigger clears
  // that confirmation when the environment turns production or its base URL or allowed origins change, so it must be
  // given again; a rename keeps it. The project AI budget ceiling caps every AI workbench job; no row reads as 50. The
  // environment's or the project's deletion removes the rows. No existing row changes; both tables are read by primary key.
  `
  CREATE TABLE environment_test_accounts (
    environment_id TEXT PRIMARY KEY REFERENCES environments(id) ON DELETE CASCADE,
    sign_in_path TEXT NOT NULL,
    username_field TEXT NOT NULL,
    password_field TEXT NOT NULL,
    submit_button TEXT NOT NULL,
    signed_in_marker TEXT NOT NULL,
    username_secret TEXT NOT NULL,
    password_secret TEXT NOT NULL,
    confirmed_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TRIGGER environment_test_accounts_void AFTER UPDATE OF production, base_url, allowed_origins ON environments
    WHEN (OLD.production = 0 AND NEW.production = 1) OR OLD.base_url IS NOT NEW.base_url OR OLD.allowed_origins IS NOT NEW.allowed_origins
  BEGIN
    UPDATE environment_test_accounts SET confirmed_at = NULL WHERE environment_id = NEW.id;
  END;
  CREATE TABLE project_ai_budgets (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    ceiling_usd REAL NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // Local repository setup (TB-095, ADR 0085): one row per repository once a setup started; no row is "none". Local mode
  // only, no existing row changes. `output` (JSON array) holds the last 50 redacted lines of a failure or warning only.
  `
  CREATE TABLE repository_setups (
    repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
    state TEXT NOT NULL,
    reason TEXT,
    detail TEXT,
    scripts INTEGER,
    warning TEXT,
    output TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );
  `,
];

/** Read-only handles (the MCP server) skip migrations and cannot change anything. */
export function openDb(dataDir: string, file = "bench.db", options: { readOnly?: boolean } = {}): Db {
  if (options.readOnly) return new DatabaseSync(join(dataDir, file), { readOnly: true });
  // The CLI and the server share the file: wait for the other's write lock instead of failing with "database is locked".
  const db = new DatabaseSync(join(dataDir, file), { timeout: 5000 });
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON;");
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (version > MIGRATIONS.length) {
    // Written by a newer Test Bench: changing it with older code could lose data.
    db.close();
    throw new Error("database-newer-than-app");
  }
  if (version > 0 && version < MIGRATIONS.length) {
    // A copy of the database as it was, before the first pending migration changes it.
    mkdirSync(join(dataDir, "backups"), { recursive: true });
    const backup = join(dataDir, "backups", `${file}.v${version}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}.bak`);
    db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
  }
  for (let index = version; index < MIGRATIONS.length; index++) {
    // IMMEDIATE takes the write lock up front; another process may have applied this step while we waited for it.
    db.exec("BEGIN IMMEDIATE");
    try {
      if ((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version <= index) {
        db.exec(MIGRATIONS[index]!);
        db.exec("PRAGMA user_version = " + (index + 1));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return db;
}

/** Opens `path` and holds an exclusive lock on it until the handle closes; throws the SQLite error (`errcode` 5) when another process holds it. */
export function holdLock(path: string): Db {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** `immediate` takes the write lock before `work` reads anything (BEGIN IMMEDIATE): a read-then-write that another writer must not interleave. */
export function transaction<T>(db: Db, work: () => T, immediate = false): T {
  // Nested work joins the outer transaction, which commits or rolls back all of it.
  if (db.isTransaction) return work();
  db.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getMeta(db: Db, key: string): string | undefined {
  return (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

export function setMeta(db: Db, key: string, value: string) {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}
