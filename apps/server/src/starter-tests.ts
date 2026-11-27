import { constants } from "node:fs";
import { access, lstat, mkdir, realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  audit,
  createRepository,
  createSuite,
  type Db,
  folderInUse,
  getEnvironment,
  InputError,
  listRepositories,
  listSuites,
  parentFolder,
  sampleProjectId,
  transaction,
} from "@test-bench/core";
import { STARTER_INSTALL_COMMAND, starterFiles } from "@test-bench/runners";
import { HttpError, readJson } from "./http.ts";
import { absentOrEmpty, folded, folderIdentity, within } from "./local-clone.ts";
import { localOnly } from "./share.ts";

// Starter tests (TB-074, ADR 0059): local mode writes four generated files into a new or empty folder, then adds one
// repository and two suites. Nothing is installed, started or fetched; a failure removes only what this request made.

/** Real target folders (folded) being written now: of two requests for one folder, one wins. */
const inProgress = new Set<string>();

/** What a request created, in order, and the identity (`folderIdentity`) of each folder it writes in. */
export interface Written {
  items: Array<{ path: string; folder: boolean }>;
  ids: Map<string, string>;
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const defaultWrite = (path: string, content: string) => writeFile(path, content, { flag: "wx" });
// UNC, \\?\ and \\.\ paths: stat or realpath would reach another host or a device.
const unc = (path: string) => process.platform === "win32" && path.startsWith("\\\\");

/** True while `folder` is still the folder recorded when this request made or checked it (not a link put there since). */
const unchanged = async (written: Written, folder: string) => {
  const recorded = written.ids.get(folder);
  return recorded !== undefined && (await folderIdentity(folder)) === recorded;
};

/**
 * Undoes `written`, newest first: files unlinked, folders removed only while empty, never recursive, errors ignored.
 * Before each step the folder it touches must be the one recorded; once one changed, nothing more is deleted.
 */
async function removeCreated(written: Written) {
  for (const item of written.items.toReversed()) {
    if (!(await unchanged(written, item.folder ? item.path : dirname(item.path)))) return;
    await (item.folder ? rmdir(item.path) : unlink(item.path)).catch(() => {});
  }
}

/**
 * Creates `target` (not recursive) or re-checks that it is still an empty real folder of the user's, then the
 * sub-folders and each file with an exclusive write, each into a folder whose identity is unchanged. Returns what it
 * created. On any failure it removes exactly that and rejects with 409 `folder-not-empty` (something was there first,
 * or a folder was swapped) or 500 `write-failed`.
 */
export async function writeStarterFiles(
  target: string,
  files: Array<{ path: string; content: string }>,
  write: (path: string, content: string) => Promise<unknown> = defaultWrite,
): Promise<Written> {
  const written: Written = { items: [], ids: new Map() };
  const record = async (folder: string) => {
    const id = await folderIdentity(folder);
    if (!id) throw new HttpError(409, "folder-not-empty");
    written.ids.set(folder, id);
  };
  const ensure = async (folder: string) => {
    if (!(await unchanged(written, folder))) throw new HttpError(409, "folder-not-empty");
  };
  try {
    const present = await lstat(target).then(() => true, (error) => (errorCode(error) === "ENOENT" ? false : Promise.reject(error)));
    if (present) {
      // Recorded first: a folder swapped after the emptiness check fails the identity check before any write.
      await record(target);
      if (!(await absentOrEmpty(target))) throw new HttpError(409, "folder-not-empty");
    } else {
      await mkdir(target);
      written.items.push({ path: target, folder: true });
      await record(target);
    }
    for (const folder of new Set(files.map((file) => dirname(file.path)).filter((folder) => folder !== "."))) {
      const path = join(target, folder);
      await ensure(target);
      await mkdir(path);
      written.items.push({ path, folder: true });
      await record(path);
    }
    for (const file of files) {
      const path = join(target, file.path);
      await ensure(dirname(path));
      try {
        await write(path, file.content);
      } catch (error) {
        // Exclusive create: any failure but EEXIST may have left a part of a file that is ours.
        if (errorCode(error) !== "EEXIST") written.items.push({ path, folder: false });
        throw error;
      }
      written.items.push({ path, folder: false });
    }
    return written;
  } catch (error) {
    await removeCreated(written);
    if (error instanceof HttpError) throw error;
    throw errorCode(error) === "EEXIST" ? new HttpError(409, "folder-not-empty") : new HttpError(500, "write-failed");
  }
}

/** Exact names, the same (binary) collation as the UNIQUE (project_id, name) constraints. */
const namesTaken = (db: Db, projectId: string, names: { repository: string; smoke: string; lighthouse: string }) =>
  listSuites(db, projectId).some((suite) => suite.name === names.smoke || suite.name === names.lighthouse) ||
  listRepositories(db, projectId).some((repository) => repository.name === names.repository);

/**
 * Against every repository of any project (resolved and real paths): `folder-in-use` when the folder is a repository's
 * (also in another case where case is ignored), `inside-repository` when it holds or sits in one, or when a folder from
 * the real parent up to the root has a `.git` entry; null otherwise.
 */
async function repositoryConflict(db: Db, target: string, real: string, realParent: string): Promise<string | null> {
  // One query across projects; no core helper lists every location.
  const locations = (db.prepare("SELECT location FROM repositories").all() as Array<{ location: string }>)
    .map((row) => row.location)
    .filter((location) => isAbsolute(location));
  // A network location is compared as text only.
  const reals = await Promise.all(locations.map((location) => (location.startsWith("\\\\") ? null : realpath(location).catch(() => null))));
  const same = (a: string, b: string | null) => b !== null && folded(a) === folded(b);
  const around = (a: string, b: string | null) => b !== null && (within(a, b) || within(b, a));
  if (locations.some((location, index) => same(target, resolve(location)) || same(real, reals[index] ?? null))) return "folder-in-use";
  if (locations.some((location, index) => around(target, resolve(location)) || around(real, reals[index] ?? null))) return "inside-repository";
  for (let folder = realParent; ; folder = dirname(folder)) {
    if (await lstat(join(folder, ".git")).then(() => true, () => false)) return "inside-repository";
    if (dirname(folder) === folder) return null;
  }
}

/** POST environments/:id/starter-tests: checks in the order of the spec (first refusal wins), writes, then records. */
export const createStarterTests = localOnly(async (c, [id], request) => {
  const target = resolve(parentFolder((await readJson(request)).folder, "folder"));
  // The repository row takes 1024 characters: refused here, before anything is written.
  if (target.length > 1024 || unc(target)) throw new InputError("folder", "invalid");
  const environment = getEnvironment(c.db, id!);
  const { projectId } = environment;
  if (sampleProjectId(c.db) === projectId) throw new HttpError(409, "sample-project");
  const files = starterFiles(environment.baseUrl);

  const parent = dirname(target);
  const info = await stat(parent).catch(() => null);
  if (!info) throw new InputError("folder", "parent-not-found");
  if (!info.isDirectory()) throw new InputError("folder", "parent-not-folder");
  if (!(await access(parent, constants.W_OK).then(() => true, () => false))) throw new InputError("folder", "parent-not-writable");
  const realParent = await realpath(parent);
  // A local path that is a link to a network share.
  if (unc(realParent)) throw new InputError("folder", "invalid");
  const real = join(realParent, basename(target));
  if (within(real, await realpath(c.dataDir))) throw new InputError("folder", "inside-data-dir");
  if (folderInUse(c.db, target)) throw new HttpError(409, "folder-in-use");
  const conflict = await repositoryConflict(c.db, target, real, realParent);
  if (conflict) throw new HttpError(409, conflict);
  const names = {
    repository: `Starter tests · ${environment.name}`,
    smoke: `Smoke · ${environment.name}`,
    lighthouse: `Lighthouse · ${environment.name}`,
  };
  if (namesTaken(c.db, projectId, names)) throw new HttpError(409, "name-taken");
  if (!(await absentOrEmpty(target).catch(() => false))) throw new HttpError(409, "folder-not-empty");

  // Claimed with no await between the check and the add; only the claimer releases it.
  const claim = folded(real);
  if (inProgress.has(claim)) throw new HttpError(409, "folder-in-use");
  inProgress.add(claim);
  try {
    const written = await writeStarterFiles(target, files);
    try {
      return transaction(c.db, () => {
        // Checked again in the same synchronous step as the inserts.
        if (folderInUse(c.db, target)) throw new HttpError(409, "folder-in-use");
        if (namesTaken(c.db, projectId, names)) throw new HttpError(409, "name-taken");
        const repository = createRepository(c.db, projectId, { name: names.repository, location: target });
        const suites = (
          [
            [names.smoke, "playwright"],
            [names.lighthouse, "lighthouse"],
          ] as const
        ).map(([name, kind]) => createSuite(c.db, projectId, { name, kind, repositoryId: repository.id, workingDir: "", environmentId: environment.id }));
        // The folder path but never the URL.
        audit(c.db, "starter-tests.create", environment.id, {
          projectId,
          environment: environment.name,
          folder: target,
          files: files.length,
          production: environment.production,
        });
        return {
          folder: target,
          files: files.map((file) => file.path),
          repository: { id: repository.id, name: repository.name, location: repository.location },
          suites: suites.map((suite) => ({ id: suite.id, name: suite.name, kind: suite.kind })),
          installCommand: STARTER_INSTALL_COMMAND,
          production: environment.production,
        };
      });
    } catch (error) {
      await removeCreated(written);
      if (error instanceof InputError && error.field === "name" && error.code === "taken") throw new HttpError(409, "name-taken");
      throw error;
    }
  } finally {
    inProgress.delete(claim);
  }
});
