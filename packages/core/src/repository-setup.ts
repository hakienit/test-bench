import { audit } from "./audit.ts";
import { type Db, getMeta, setMeta } from "./db.ts";
import { getRepository } from "./projects.ts";

// Local repository setup (TB-095, ADR 0085): the dependency install, then Playwright chromium, with the user's own
// package manager. One row per repository; no row is `none`. Progress lives in memory only (RunManager).

export type SetupState = "none" | "setting-up" | "installed" | "failed" | "manual" | "cancelled";
export type SetupTrigger = "clone" | "update" | "run" | "manual";
/**
 * browsers-failed: chromium's install exited non-zero; browsers-skipped: not run, as it is the repository's own program
 * (only "Run install scripts" runs it).
 */
export type SetupWarning = "browsers-failed" | "browsers-skipped";
export type SetupProgress = { step: "dependencies" | "browsers"; tool: "pnpm" | "npm" | null; line: string | null } | null;

export interface RepositorySetup {
  repositoryId: string;
  state: Exclude<SetupState, "none">;
  reason: string | null;
  detail: string | null;
  scripts: boolean | null;
  warning: SetupWarning | null;
  output: string[];
  updatedAt: string;
}

export interface SetupView {
  state: SetupState;
  reason: string | null;
  detail: string | null;
  scripts: boolean | null;
  warning: SetupWarning | null;
  progress: SetupProgress;
  output: string[];
  /** The switch is on and Test Bench cloned the repository: it would set itself up. */
  automatic: boolean;
  updatedAt: string | null;
}

type Row = Record<string, unknown>;

const fromRow = (row: Row): RepositorySetup => ({
  repositoryId: row.repository_id as string,
  state: row.state as RepositorySetup["state"],
  reason: row.reason as string | null,
  detail: row.detail as string | null,
  scripts: row.scripts === null ? null : row.scripts === 1,
  warning: row.warning as RepositorySetup["warning"],
  output: JSON.parse(row.output as string) as string[],
  updatedAt: row.updated_at as string,
});

export function getRepositorySetup(db: Db, repositoryId: string): RepositorySetup | null {
  const row = db.prepare("SELECT * FROM repository_setups WHERE repository_id = ?").get(repositoryId) as Row | undefined;
  return row ? fromRow(row) : null;
}

/** Every setup of a project's repositories in one query, by repository ID. */
export function listRepositorySetups(db: Db, projectId: string): Map<string, RepositorySetup> {
  const rows = db
    .prepare("SELECT s.* FROM repository_setups s JOIN repositories r ON r.id = s.repository_id WHERE r.project_id = ?")
    .all(projectId) as Row[];
  return new Map(rows.map((row) => [row.repository_id as string, fromRow(row)]));
}

/** Writes the whole row: a field left out is null (output empty), so nothing of an earlier setup survives. */
export function writeRepositorySetup(
  db: Db,
  repositoryId: string,
  fields: { state: RepositorySetup["state"]; reason?: string | null; detail?: string | null; scripts?: boolean | null; warning?: RepositorySetup["warning"]; output?: string[] },
) {
  const scripts = fields.scripts === undefined || fields.scripts === null ? null : fields.scripts ? 1 : 0;
  db.prepare(
    `INSERT INTO repository_setups (repository_id, state, reason, detail, scripts, warning, output, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (repository_id) DO UPDATE SET state = excluded.state, reason = excluded.reason, detail = excluded.detail, scripts = excluded.scripts,
       warning = excluded.warning, output = excluded.output, updated_at = excluded.updated_at`,
  ).run(repositoryId, fields.state, fields.reason ?? null, fields.detail ?? null, scripts, fields.warning ?? null, JSON.stringify(fields.output ?? []), new Date().toISOString());
}

/** The row goes: the repository reads `none` again (TB-095, a lockfile change while automatic setup is off). */
export function clearRepositorySetup(db: Db, repositoryId: string) {
  db.prepare("DELETE FROM repository_setups WHERE repository_id = ?").run(repositoryId);
}

/** Server start: setups cut off by a stop end `failed: interrupted`; returns their repository IDs. Nothing is retried. */
export function markSetupsInterrupted(db: Db): string[] {
  const rows = db
    .prepare("UPDATE repository_setups SET state = 'failed', reason = 'interrupted', updated_at = ? WHERE state = 'setting-up' RETURNING repository_id")
    .all(new Date().toISOString()) as Array<{ repository_id: string }>;
  return rows.map((row) => row.repository_id);
}

/** The switch "Set up repositories after cloning and updating": on unless stored as "false". */
export function autoSetupEnabled(db: Db): boolean {
  return getMeta(db, "repositories.autoSetup") !== "false";
}

export function setAutoSetup(db: Db, on: boolean) {
  setMeta(db, "repositories.autoSetup", on ? "true" : "false");
}

/** One entry per setup outcome: the state or reason, never output, paths or values. */
export function auditSetup(db: Db, repositoryId: string, outcome: string, options: { trigger?: SetupTrigger; scripts?: boolean } = {}) {
  const repository = getRepository(db, repositoryId);
  audit(db, "repository.setup", repositoryId, {
    projectId: repository.projectId,
    repository: repository.name,
    outcome,
    ...(options.trigger ? { trigger: options.trigger } : {}),
    ...(options.scripts !== undefined ? { scripts: options.scripts } : {}),
  });
}

/** What the API shows; `progress` only while setting up, `output` only for a failure or a warning. */
export function setupView(setup: RepositorySetup | null, progress: SetupProgress, automatic: boolean): SetupView {
  const state = setup?.state ?? "none";
  return {
    state,
    reason: setup?.reason ?? null,
    detail: setup?.detail ?? null,
    scripts: state === "installed" ? (setup?.scripts ?? null) : null,
    warning: setup?.warning ?? null,
    progress: state === "setting-up" ? progress : null,
    output: state === "failed" || setup?.warning ? (setup?.output ?? []) : [],
    automatic,
    updatedAt: setup?.updatedAt ?? null,
  };
}
