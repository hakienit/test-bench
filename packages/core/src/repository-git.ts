import { resolve } from "node:path";
import { audit } from "./audit.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getRepository, VM_REPOSITORY } from "./projects.ts";

// Hosted repositories connected to GitLab (TB-003, ADR 0007). The sealed credential (token and user name) is read
// only by the clone job; nothing here returns it.

export type GitState = "waiting" | "cloning" | "updating" | "up-to-date" | "adopted" | "failed";
export type Dependencies = "none" | "waiting" | "installing" | "installed" | "failed" | "manual";
export type Presence = "on-vm" | "missing" | "unknown" | "not-runnable";

export interface RepositoryGit {
  repositoryId: string;
  url: string;
  branch: string | null;
  tokenVersion: number;
  tokenSealed: Uint8Array;
  adopted: boolean;
  state: GitState;
  reason: string | null;
  checkedOutBranch: string | null;
  commit: string | null;
  updatedAt: string | null;
  dependencies: Dependencies;
  dependenciesReason: string | null;
  output: string[];
}

/** What the API shows: everyone in the project sees the state; `member` adds address, branch, commit and output. */
export interface GitView {
  state: GitState;
  reason: string | null;
  ready: boolean;
  updatedAt: string | null;
  dependencies: Dependencies;
  dependenciesReason: string | null;
  url?: string;
  branch?: string | null;
  checkedOutBranch?: string | null;
  commit?: string | null;
  adopted?: boolean;
  output?: string[];
}

type Row = Record<string, unknown>;

const fromRow = (row: Row): RepositoryGit => ({
  repositoryId: row.repository_id as string,
  url: row.url as string,
  branch: row.branch as string | null,
  tokenVersion: row.token_version as number,
  tokenSealed: row.token_sealed as Uint8Array,
  adopted: row.adopted === 1,
  state: row.state as GitState,
  reason: row.reason as string | null,
  checkedOutBranch: row.checked_out_branch as string | null,
  commit: row.commit_id as string | null,
  updatedAt: row.updated_at as string | null,
  dependencies: row.dependencies as Dependencies,
  dependenciesReason: row.dependencies_reason as string | null,
  output: JSON.parse(row.output as string),
});

const COLUMNS = {
  url: "url",
  branch: "branch",
  tokenVersion: "token_version",
  tokenSealed: "token_sealed",
  adopted: "adopted",
  state: "state",
  reason: "reason",
  checkedOutBranch: "checked_out_branch",
  commit: "commit_id",
  updatedAt: "updated_at",
  dependencies: "dependencies",
  dependenciesReason: "dependencies_reason",
  output: "output",
} as const;

type Patch = Partial<Omit<RepositoryGit, "repositoryId">>;

const value = (key: keyof Patch, patch: Patch) =>
  key === "adopted" ? Number(patch.adopted) : key === "output" ? JSON.stringify(patch.output) : (patch[key] as string | number | Uint8Array | null);

export function getRepositoryGit(db: Db, repositoryId: string): RepositoryGit | null {
  const row = db.prepare("SELECT * FROM repository_git WHERE repository_id = ?").get(repositoryId) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function insertRepositoryGit(db: Db, repositoryId: string, fields: Pick<RepositoryGit, "url" | "branch" | "tokenVersion" | "tokenSealed" | "adopted" | "state">) {
  db.prepare(
    "INSERT INTO repository_git (repository_id, url, branch, token_version, token_sealed, adopted, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(repositoryId, fields.url, fields.branch, fields.tokenVersion, fields.tokenSealed, Number(fields.adopted), fields.state, new Date().toISOString());
}

/** Every connection of a project's repositories in one query, by repository ID. */
export function listRepositoryGit(db: Db, projectId: string): Map<string, RepositoryGit> {
  const rows = db
    .prepare("SELECT g.* FROM repository_git g JOIN repositories r ON r.id = g.repository_id WHERE r.project_id = ?")
    .all(projectId) as Row[];
  return new Map(rows.map((row) => [row.repository_id as string, fromRow(row)]));
}

/** Writes the given fields only; a job's writes after a disconnect or delete change nothing. */
export function updateRepositoryGit(db: Db, repositoryId: string, patch: Patch) {
  const keys = (Object.keys(patch) as Array<keyof Patch>).filter((key) => key in COLUMNS);
  if (!keys.length) return;
  db.prepare(`UPDATE repository_git SET ${keys.map((key) => COLUMNS[key] + " = ?").join(", ")} WHERE repository_id = ?`).run(
    ...keys.map((key) => value(key, patch)),
    repositoryId,
  );
}

/** Deletes the connection with its sealed credential; the checkout stays on the VM. */
export function deleteRepositoryGit(db: Db, repositoryId: string): boolean {
  return db.prepare("DELETE FROM repository_git WHERE repository_id = ?").run(repositoryId).changes > 0;
}

/**
 * The one rule for "the code is on the VM": a clone finished or a folder was adopted, and no clone copies now. An
 * update waiting or running keeps the last good code runnable (ADR 0008).
 */
export function gitReady(git: Pick<RepositoryGit, "commit" | "adopted" | "state">): boolean {
  return (git.commit !== null || git.adopted) && git.state !== "cloning";
}

/** Server start: jobs that were waiting or running are gone. */
export function markGitInterrupted(db: Db) {
  db.exec(`
    UPDATE repository_git SET state = 'failed', reason = 'interrupted' WHERE state IN ('waiting', 'cloning', 'updating');
    UPDATE repository_git SET dependencies = 'failed', dependencies_reason = 'interrupted' WHERE dependencies IN ('waiting', 'installing');
  `);
}

/** True when any repository of any project (except `exceptId`) resolves to `location`. */
export function folderInUse(db: Db, location: string, exceptId?: string): boolean {
  const rows = db.prepare("SELECT id, location FROM repositories").all() as Array<{ id: string; location: string }>;
  return rows.some((row) => row.id !== exceptId && resolve(row.location) === resolve(location));
}

/** Rows that resolve to `location`: those copied by migration 9 may spell it `/data/repos/web/` or `/data/repos/x/../web`. */
function folderRows(db: Db, location: string) {
  const rows = db.prepare("SELECT location, project_id FROM repository_folders").all() as Array<{ location: string; project_id: string }>;
  return rows.filter((row) => resolve(row.location) === resolve(location));
}

/**
 * The project that last created or connected a hosted folder, also after that repository was deleted; null if none.
 * Fails closed when spellings disagree: a project other than `projectId` wins, so the caller never sees the folder as its own.
 */
export function folderOwner(db: Db, location: string, projectId?: string): string | null {
  const owners = folderRows(db, location).map((row) => row.project_id);
  return owners.find((owner) => owner !== projectId) ?? owners[0] ?? null;
}

/** A connect takes the folder over: from now on only this project may adopt or reuse what it leaves. */
export function recordFolderOwner(db: Db, location: string, projectId: string) {
  transaction(db, () => {
    // Other spellings of the folder go, or their old owner would still win in folderOwner.
    for (const row of folderRows(db, location))
      if (row.location !== location) db.prepare("DELETE FROM repository_folders WHERE location = ?").run(row.location);
    db.prepare("INSERT INTO repository_folders (location, project_id) VALUES (?, ?) ON CONFLICT (location) DO UPDATE SET project_id = excluded.project_id").run(
      location,
      projectId,
    );
  });
}

/** `--git-hosts`: lower-case host names, each with an optional port; `:443` is dropped as `URL.host` drops it. Null when invalid. */
export function gitHostList(value: string): string[] | null {
  const hosts = value
    .split(",")
    .map((host) => host.trim().toLowerCase().replace(/:443$/, ""))
    .filter(Boolean);
  return hosts.every((host) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/.test(host)) ? hosts : null;
}

/**
 * One entry per connection change or job; names and outcome only, never the token or its user name. A job of a run's
 * turn (TB-004) names the run instead of an account.
 */
export function auditGit(db: Db, action: string, repositoryId: string, user: string, outcome: string, extra: { trigger?: string; runId?: string; pruned?: boolean; sizeBefore?: number; sizeAfter?: number } = {}) {
  const repository = getRepository(db, repositoryId);
  audit(db, "repository." + action, repositoryId, {
    projectId: repository.projectId,
    repository: repository.name,
    ...(extra.trigger ? { trigger: extra.trigger } : {}),
    ...(extra.runId ? { runId: extra.runId } : { user }),
    ...(extra.pruned !== undefined ? { pruned: extra.pruned } : {}),
    ...(extra.sizeBefore !== undefined ? { sizeBefore: extra.sizeBefore } : {}),
    ...(extra.sizeAfter !== undefined ? { sizeAfter: extra.sizeAfter } : {}),
    outcome,
  });
}

/** Built field by field, so nothing else of the row (the sealed credential) can reach a response. */
export function gitView(git: RepositoryGit, member: boolean): GitView {
  const view: GitView = {
    state: git.state,
    reason: git.reason,
    ready: gitReady(git),
    updatedAt: git.updatedAt,
    dependencies: git.dependencies,
    dependenciesReason: git.dependenciesReason,
  };
  if (!member) return view;
  return {
    ...view,
    url: git.url,
    branch: git.branch,
    checkedOutBranch: git.checkedOutBranch,
    // The full id is stored, 12 characters are shown (docs/adr/0009).
    commit: git.commit?.slice(0, 12) ?? null,
    adopted: git.adopted,
    output: git.output,
  };
}

/** Hosted presence of a repository: `present` is the launcher's folder list, null when it did not answer. */
export function presenceOf(location: string, present: Set<string> | null): Presence {
  const folder = VM_REPOSITORY.exec(location)?.[1];
  if (!folder) return "not-runnable";
  if (!present) return "unknown";
  return present.has(folder) ? "on-vm" : "missing";
}

/** Five codes per repository for every member, external accounts included (TB-003 criterion 65); creation order. */
export function repositoryStates(db: Db, projectId: string, present: Set<string> | null) {
  const rows = db
    .prepare(
      `SELECT r.location, g.state, g.reason, g.dependencies, g.dependencies_reason FROM repositories r
         LEFT JOIN repository_git g ON g.repository_id = r.id WHERE r.project_id = ? ORDER BY r.created_at, r.rowid`,
    )
    .all(projectId) as Array<Record<string, string | null>>;
  return rows.map((row) => ({
    presence: presenceOf(row.location!, present),
    state: (row.state ?? null) as GitState | null,
    reason: row.reason ?? null,
    dependencies: (row.dependencies ?? null) as Dependencies | null,
    dependenciesReason: row.dependencies_reason ?? null,
  }));
}

/** Two addresses of the same repository: scheme and host case-insensitive, no user info, no trailing "/" or ".git". */
export function sameGitAddress(a: string | null, b: string): boolean {
  const key = (value: string) => {
    if (!URL.canParse(value)) return null;
    const url = new URL(value);
    return url.protocol + "//" + url.host + url.pathname.replace(/\/$/, "").replace(/\.git$/, "");
  };
  return a !== null && key(a) !== null && key(a) === key(b);
}

/** True when the address's host (with its port unless 443) is on the deployment's list (`--git-hosts`). */
export function gitHostAllowed(url: string, hosts: readonly string[]): boolean {
  return hosts.includes(new URL(url).host.toLowerCase());
}
