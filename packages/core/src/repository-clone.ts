import { audit } from "./audit.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getRepository } from "./projects.ts";
import { sshAddress } from "./validate.ts";

// Local clones over SSH (TB-042, ADR 0022). The user's own git, key and agent do the work; nothing here holds or
// returns a credential, as none ever reaches Test Bench.

export type CloneState = "cloning" | "cloned" | "failed" | "cancelled";
export type CloneCleanup = "remove-folder" | "empty-folder";

export interface RepositoryClone {
  repositoryId: string;
  url: string;
  branch: string | null;
  state: CloneState;
  reason: string | null;
  cleanup: CloneCleanup | null;
  /** `<dev>:<inode>` of the target folder at the write step; cleanup touches only that folder. */
  folderId: string | null;
  checkedOutBranch: string | null;
  commit: string | null;
  updatedAt: string | null;
}

/** What the API shows; `progress` lives in memory only and is set while the state is `cloning`. */
export interface CloneView {
  url: string;
  host: string;
  branch: string | null;
  state: CloneState;
  reason: string | null;
  progress: string | null;
  checkedOutBranch: string | null;
  commit: string | null;
  updatedAt: string | null;
}

type Row = Record<string, unknown>;

const fromRow = (row: Row): RepositoryClone => ({
  repositoryId: row.repository_id as string,
  url: row.url as string,
  branch: row.branch as string | null,
  state: row.state as CloneState,
  reason: row.reason as string | null,
  cleanup: row.cleanup as CloneCleanup | null,
  folderId: row.folder_id as string | null,
  checkedOutBranch: row.checked_out_branch as string | null,
  commit: row.commit_id as string | null,
  updatedAt: row.updated_at as string | null,
});

const COLUMNS = {
  url: "url",
  branch: "branch",
  state: "state",
  reason: "reason",
  cleanup: "cleanup",
  folderId: "folder_id",
  checkedOutBranch: "checked_out_branch",
  commit: "commit_id",
  updatedAt: "updated_at",
} as const;

type Patch = Partial<Omit<RepositoryClone, "repositoryId">>;

/** A new clone: state `cloning`, nothing to clean until the job starts writing. */
export function insertRepositoryClone(db: Db, repositoryId: string, fields: { url: string; branch: string | null }) {
  db.prepare("INSERT INTO repository_clones (repository_id, url, branch, state, created_at) VALUES (?, ?, ?, 'cloning', ?)").run(
    repositoryId,
    fields.url,
    fields.branch,
    new Date().toISOString(),
  );
}

export function getRepositoryClone(db: Db, repositoryId: string): RepositoryClone | null {
  const row = db.prepare("SELECT * FROM repository_clones WHERE repository_id = ?").get(repositoryId) as Row | undefined;
  return row ? fromRow(row) : null;
}

/** Every clone of a project's repositories in one query, by repository ID. */
export function listRepositoryClones(db: Db, projectId: string): Map<string, RepositoryClone> {
  const rows = db
    .prepare("SELECT c.* FROM repository_clones c JOIN repositories r ON r.id = c.repository_id WHERE r.project_id = ?")
    .all(projectId) as Row[];
  return new Map(rows.map((row) => [row.repository_id as string, fromRow(row)]));
}

/** Writes the given fields only; writes after a delete change nothing. */
export function updateRepositoryClone(db: Db, repositoryId: string, patch: Patch) {
  const keys = (Object.keys(patch) as Array<keyof Patch>).filter((key) => key in COLUMNS);
  if (!keys.length) return;
  db.prepare(`UPDATE repository_clones SET ${keys.map((key) => COLUMNS[key] + " = ?").join(", ")} WHERE repository_id = ?`).run(
    ...keys.map((key) => patch[key] ?? null),
    repositoryId,
  );
}

/**
 * Server start: clones that were running end `failed: interrupted`; returns them with the folders to clean and how. The
 * rows keep their location, so no new clone can target those folders while they are cleaned.
 */
export function markClonesInterrupted(db: Db): Array<{ repositoryId: string; location: string; cleanup: CloneCleanup | null; folderId: string | null }> {
  return transaction(db, () => {
    const rows = db
      .prepare("SELECT c.repository_id, r.location, c.cleanup, c.folder_id FROM repository_clones c JOIN repositories r ON r.id = c.repository_id WHERE c.state = 'cloning'")
      .all() as Array<{ repository_id: string; location: string; cleanup: CloneCleanup | null; folder_id: string | null }>;
    // ponytail: cleanup is cleared here, so a second crash while the start cleans leaves that folder as it is; keep it until cleaned if that matters.
    db.exec("UPDATE repository_clones SET state = 'failed', reason = 'interrupted', cleanup = NULL, folder_id = NULL WHERE state = 'cloning'");
    return rows.map((row) => ({ repositoryId: row.repository_id, location: row.location, cleanup: row.cleanup, folderId: row.folder_id }));
  });
}

/** One entry per clone outcome: names and outcome only (the address may name a user, never a key). */
export function auditClone(db: Db, repositoryId: string, outcome: string) {
  const repository = getRepository(db, repositoryId);
  audit(db, "repository.clone", repositoryId, { projectId: repository.projectId, repository: repository.name, outcome });
}

/** Built field by field; the full commit id is stored, 12 characters are shown. */
export function cloneView(clone: RepositoryClone, progress: string | null): CloneView {
  let host = "";
  try {
    host = sshAddress(clone.url).host;
  } catch {
    // Stored addresses passed sshAddress; an older rule could refuse one, which then shows no host.
  }
  return {
    url: clone.url,
    host,
    branch: clone.branch,
    state: clone.state,
    reason: clone.reason,
    progress: clone.state === "cloning" ? progress : null,
    checkedOutBranch: clone.checkedOutBranch,
    commit: clone.commit?.slice(0, 12) ?? null,
    updatedAt: clone.updatedAt,
  };
}
