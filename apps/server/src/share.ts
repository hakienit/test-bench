import {
  connectShareFolder,
  type Db,
  disconnectShareFolder,
  getCase,
  getTesterName,
  joinShareFolder,
  markSharePending,
  resolveShare,
  setTesterName,
  sharedProjectIds,
  shareStatus,
  suggestTesterName,
  syncCase,
  syncDeletedCase,
  syncProject,
} from "@test-bench/core";
import type { ApiContext, Handler } from "./api.ts";
import { HttpError, readJson } from "./http.ts";

// Shared folders between local installs (TB-032, ADR 0018). Local mode only: a hosted instance answers 404 before any
// file is read or written (AC6). One sync per project at a time (AC27); saves during a sync are only marked pending.

const running = new Set<string>();

export const localOnly =
  (handler: Handler): Handler =>
  (c, params, request) => {
    if (c.user) throw new HttpError(404, "not-found");
    return handler(c, params, request);
  };

async function locked<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  if (running.has(projectId)) throw new HttpError(409, "sync-running");
  running.add(projectId);
  try {
    return await work();
  } finally {
    running.delete(projectId);
  }
}

const status = (c: ApiContext, projectId: string) => ({ ...shareStatus(c.db, projectId), running: running.has(projectId) });

export const getTester = localOnly((c) => ({ name: getTesterName(c.db), suggested: suggestTesterName() }));
export const putTester = localOnly(async (c, _, r) => ({ name: setTesterName(c.db, (await readJson(r)).name) }));
export const getShare = localOnly((c, [id]) => status(c, id!));

export const putShare = localOnly(async (c, [id], r) => {
  const body = await readJson(r);
  await locked(id!, () => connectShareFolder(c.db, c.dataDir, id!, body.path));
  return status(c, id!);
});

// A running sync would write state rows for the folder being forgotten.
export const deleteShare = localOnly((c, [id]) => locked(id!, async () => disconnectShareFolder(c.db, id!)));

export const syncShare = localOnly((c, [id]) => locked(id!, () => syncProject(c.db, id!)));

export const resolveShareItem = localOnly(async (c, [id], r) => {
  const body = await readJson(r);
  await locked(id!, () => resolveShare(c.db, id!, { shareId: body.shareId, choice: body.choice, key: body.key }));
  return status(c, id!);
});

export const joinShare = localOnly(async (c, _, r) => {
  const body = await readJson(r);
  let projectId: string | undefined;
  let joined: Awaited<ReturnType<typeof joinShareFolder>>;
  try {
    joined = await joinShareFolder(c.db, c.dataDir, body.path, (id) => running.add((projectId = id)));
  } finally {
    if (projectId) running.delete(projectId);
  }
  return { project: joined.project, imported: joined.imported, status: status(c, joined.project.id) };
});

/** After a case save (AC24, AC25): writes its file before the save answers; never fails the save. */
export async function afterCaseSave(c: ApiContext, caseId: string) {
  if (c.user) return;
  const { projectId } = getCase(c.db, caseId);
  if (running.has(projectId)) return markSharePending(c.db, caseId);
  running.add(projectId);
  try {
    await syncCase(c.db, caseId);
  } catch {
    // The save is stored; the next sync shares it.
  } finally {
    running.delete(projectId);
  }
}

/** After a case delete: writes the tombstone, or leaves it to the next sync (deleteCase marked it). */
export async function afterCaseDelete(c: ApiContext, projectId: string, shareId: string) {
  if (c.user || running.has(projectId)) return;
  running.add(projectId);
  try {
    await syncDeletedCase(c.db, projectId, shareId);
  } catch {
    // The delete is stored; the next sync shares it.
  } finally {
    running.delete(projectId);
  }
}

/** The sync at start (AC23, AC26), local mode only: one project after another; results land in each lastSync. */
export async function syncAllShared(db: Db) {
  for (const projectId of sharedProjectIds(db)) {
    if (running.has(projectId)) continue;
    // A folder refused for its size is not read again at every start; "Sync now" tries it again.
    if (shareStatus(db, projectId).lastSync?.attention.some((entry) => entry.reason === "folder-too-large")) continue;
    running.add(projectId);
    try {
      await syncProject(db, projectId);
    } catch {
      // A missing tester name is stored as the project's lastSync; the page shows it.
    } finally {
      running.delete(projectId);
    }
  }
}
