import { constants, type Stats } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  auditClone,
  type CloneCleanup,
  CONTROL,
  createRepository,
  type Db,
  folderInUse,
  getProject,
  getRepository,
  getRepositoryClone,
  gitBranch,
  InputError,
  insertRepositoryClone,
  markClonesInterrupted,
  parentFolder,
  type Repository,
  setDefaultBranch,
  sshAddress,
  text,
  transaction,
  updateRepositoryClone,
} from "@test-bench/core";
import type { ApiContext } from "./api.ts";
import { HttpError, readJson } from "./http.ts";
import { classify, CLONE_TIMEOUT_MS, gitArgs, gitEnvironment, LS_REMOTE_TIMEOUT_MS, probeSetup, progressOf, run, userSshCommand } from "./local-git.ts";
import { localShape, repositoryBranch } from "./repositories.ts";
import { localOnly } from "./share.ts";

// Local mode clones a GitLab repository over SSH into <parent>/<repository name> (TB-042, ADR 0022). A hosted instance
// answers 404 before any file or process is touched. The remote is read first; the folder is created only after that.

const BODY_KEYS = new Set(["name", "url", "parent", "branch"]);

const withClone = (c: ApiContext, repository: Repository) => localShape(c, repository.projectId, [repository])[0]!;

/** GET git-setup[?url=]: whether git and ssh are found, the address's host (never 400) and whether a picker exists. */
export const gitSetup = localOnly(async (c, _, request) => {
  const setup = await probeSetup();
  let host: string | null = null;
  try {
    host = sshAddress(new URL(request.url ?? "", "http://local").searchParams.get("url")).host;
  } catch {
    // No address yet, or not an SSH one: the form shows its own error on submit.
  }
  return { git: setup.git, ssh: setup.ssh, host, folderPicker: Boolean(c.pickFolder) };
});

/** POST folder-picker: the desktop shell's native folder dialog; null when cancelled. Absent without the shell. */
export const pickFolder = localOnly(async (c) => {
  if (!c.pickFolder) throw new HttpError(404, "not-found");
  return { path: await c.pickFolder() };
});

// Case-insensitive file systems (macOS, Windows by default): compare folders without case.
export const folded = (path: string) => (process.platform === "linux" ? path : path.toLowerCase());
export const within = (path: string, folder: string) => folded(path) === folded(folder) || folded(path).startsWith(folded(folder) + sep);

/**
 * Outside Windows, a folder Test Bench may clone into must be the user's own and writable by nobody else: another
 * account could otherwise swap or fill it while the clone runs.
 */
const private_ = (found: Stats) => process.platform === "win32" || (found.uid === process.getuid!() && (found.mode & 0o022) === 0);

/** True when `target` is absent, or a real folder (not a link) of the user's own with no entry at all. */
export async function absentOrEmpty(target: string): Promise<boolean> {
  const found = await lstat(target).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  return !found || (found.isDirectory() && private_(found) && (await readdir(target)).length === 0);
}

/**
 * `<dev>:<inode>:<birthtime in ns>` of a real folder, or null: the identity cleanup checks before it touches anything.
 * An inode alone can be re-used by a new folder; the birthtime tells them apart. A file system that keeps none says 0.
 */
export async function folderIdentity(target: string): Promise<string | null> {
  const found = await lstat(target, { bigint: true }).catch(() => null);
  return found?.isDirectory() ? `${found.dev}:${found.ino}:${found.birthtimeNs}` : null;
}

/** Waits until the process groups are gone, up to the SIGKILL deadline of runProcess (5 s) and a margin. */
export async function groupsGone(pids: number[], deadlineMs = 6000) {
  if (process.platform === "win32") return;
  const alive = (pid: number) => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const end = Date.now() + deadlineMs;
  while (pids.some(alive) && Date.now() < end) await sleep(50);
}

/** POST projects/:id/repositories/clone: a new repository at <parent>/<name from the address>, state cloning. */
export const cloneRepository = localOnly(async (c, [projectId], request) => {
  const input = await readJson(request);
  // A credential has no field here: any key outside the four is refused (token, password, privateKey...).
  const unknown = Object.keys(input).find((key) => !BODY_KEYS.has(key));
  if (unknown !== undefined) throw new InputError(unknown.slice(0, 100), "unknown-field");
  const name = text(input.name, "name", 80);
  const address = sshAddress(input.url);
  const branch = gitBranch(input.branch);
  // The repository's own rule is stricter than git's: a branch it refuses would leave the default branch "main", never updated.
  if (branch !== null && repositoryBranch(branch) === null) throw new InputError("branch", "invalid-branch");
  const parent = resolve(parentFolder(input.parent));
  getProject(c.db, projectId!);
  const setup = await probeSetup();
  if (!setup.git.found || !setup.gitCommand) throw new HttpError(409, "git-not-found");
  if (!setup.ssh.found) throw new HttpError(409, "ssh-not-found");

  // The folder is named after the repository in the address, not after the display name (EM, TB-042).
  const target = join(parent, address.name);
  const info = await stat(parent).catch(() => null);
  if (!info) throw new InputError("parent", "parent-not-found");
  if (!info.isDirectory()) throw new InputError("parent", "parent-not-folder");
  if (!(await access(parent, constants.W_OK).then(() => true, () => false))) throw new InputError("parent", "parent-not-writable");
  if (within(join(await realpath(parent), address.name), await realpath(c.dataDir))) throw new InputError("parent", "inside-data-dir");
  if (folderInUse(c.db, target)) throw new HttpError(409, "folder-in-use");
  if (!(await absentOrEmpty(target).catch(() => false))) throw new HttpError(409, "folder-not-empty");

  // Checked again in the same synchronous step as the insert: of two clones into one folder, exactly one wins.
  const repository = transaction(c.db, () => {
    if (folderInUse(c.db, target)) throw new HttpError(409, "folder-in-use");
    const created = createRepository(c.db, projectId!, { name, location: target, defaultBranch: repositoryBranch(branch) ?? "main" });
    insertRepositoryClone(c.db, created.id, { url: address.url, branch });
    return created;
  });
  const job = { db: c.db, git: setup.gitCommand, sshAuthSock: c.sshAuthSock, repositoryId: repository.id, target, url: address.url, branch };
  c.runs.startClone(repository.id, (signal, progress) => cloneJob(job, signal, progress));
  return withClone(c, repository);
});

/** POST repositories/:id/clone/cancel: stops git; the job cleans and ends `cancelled`. */
export const cancelClone = localOnly((c, [id]) => {
  const repository = getRepository(c.db, id!);
  if (!getRepositoryClone(c.db, id!)) throw new HttpError(404, "not-found");
  if (!c.runs.cancelClone(id!)) throw new HttpError(409, "not-cloning");
  return withClone(c, repository);
});

interface CloneJob {
  db: Db;
  git: string[];
  sshAuthSock?: string;
  repositoryId: string;
  target: string;
  url: string;
  branch: string | null;
}

/**
 * ls-remote (nothing on disk) -> create or re-check the folder and record what a failure must undo -> clone ->
 * rev-parse. A failure, cancel (abort reason "cancelled") or shutdown (reason "interrupted") undoes only that record.
 */
export async function cloneJob(job: CloneJob, signal: AbortSignal, progress: (text: string) => void) {
  const { db, git, repositoryId, target, url, branch } = job;
  let cleanup: CloneCleanup | null = null;
  let folderId: string | null = null;
  let head: { branch: string; commit: string } | null = null;
  let work: string | null = null;
  const pids: number[] = [];
  const onSpawn = (pid: number) => void pids.push(pid);
  progress("Connecting");

  const steps = async (): Promise<string | null> => {
    // A private, empty working folder: git finds no repository and no config of anyone else's around it.
    work = await mkdtemp(join(tmpdir(), "tb-git-"));
    const ceiling = dirname(work);
    const sshCommand = await userSshCommand(git, signal, { cwd: work, ceiling, sshAuthSock: job.sshAuthSock });
    const env = gitEnvironment({ sshCommand, withSshCommand: true, sshAuthSock: job.sshAuthSock, ceiling });
    const listed = await run([...git, ...gitArgs.lsRemote(url, branch)], { cwd: work, env, timeoutMs: LS_REMOTE_TIMEOUT_MS, signal });
    if (signal.aborted) return null;
    if (listed.timedOut) return "network-failed";
    if (listed.exitCode !== 0) return classify(listed.stderr);
    if (branch && !listed.stdout.some((line) => line.split("\t")[1] === "refs/heads/" + branch)) return "branch-not-found";
    // No branch asked: the remote's default becomes the repository's, so a name the repository rule refuses ends the job
    // before anything is written. The same check after the clone covers a remote that named none.
    const symref = branch === null ? listed.stdout.map((line) => /^ref: refs\/heads\/(.+)\tHEAD$/.exec(line)?.[1]).find(Boolean) : undefined;
    if (symref && !repositoryBranch(symref)) return "unsupported-branch";

    // Write step: a folder filled by someone else since the request is refused, never cleaned.
    const present = await lstat(target).then(() => true, (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? false : Promise.reject(error)));
    if (present) {
      if (!(await absentOrEmpty(target))) return "folder-not-empty";
      cleanup = "empty-folder";
    } else {
      // Not recursive: a folder that appeared since the check is someone else's.
      const made = await mkdir(target).then(() => true, (error: NodeJS.ErrnoException) => (error.code === "EEXIST" ? false : Promise.reject(error)));
      if (!made) return "folder-not-empty";
      cleanup = "remove-folder";
    }
    // Recorded before git writes anything: cleanup touches this folder only, never one put there later.
    folderId = await folderIdentity(target);
    if (!folderId) return "folder-not-empty";
    updateRepositoryClone(db, repositoryId, { cleanup, folderId });

    const cloned = await run([...git, ...gitArgs.clone(url, branch, target)], {
      cwd: work,
      env,
      onSpawn,
      timeoutMs: CLONE_TIMEOUT_MS,
      signal,
      onStderr: (segment) => {
        const phase = progressOf(segment);
        if (phase) progress(phase);
      },
    });
    if (signal.aborted) return null;
    if (cloned.timedOut) return "timeout";
    if (cloned.exitCode !== 0) return classify(cloned.stderr);
    const named = await run([...git, ...gitArgs.branch()], { cwd: target, env, timeoutMs: LS_REMOTE_TIMEOUT_MS, signal, onSpawn });
    const id = await run([...git, ...gitArgs.commit()], { cwd: target, env, timeoutMs: LS_REMOTE_TIMEOUT_MS, signal, onSpawn });
    if (signal.aborted) return null;
    const checkedOut = named.exitCode === 0 ? named.stdout[0]?.trim() : undefined;
    const commit = id.exitCode === 0 ? id.stdout[0]?.trim() : undefined;
    if (!checkedOut || !commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return "clone-failed";
    if (branch === null && !repositoryBranch(checkedOut)) return "unsupported-branch";
    head = { branch: checkedOut, commit };
    return null;
  };

  let reason: string | null;
  try {
    reason = await steps();
  } catch {
    reason = "clone-failed";
  }
  const done = head as { branch: string; commit: string } | null;
  const interrupted = !done && signal.aborted && signal.reason === "interrupted";
  const cancelled = !done && signal.aborted && !interrupted;
  if (!done && cleanup) {
    // git's helpers (index-pack, ssh) may still write until their process group is gone.
    await groupsGone(pids);
    await cleanClone(target, cleanup, folderId as string | null).catch(() => {});
  }
  const workDir = work as string | null;
  if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
  transaction(db, () => {
    if (done) {
      updateRepositoryClone(db, repositoryId, { state: "cloned", reason: null, cleanup: null, folderId: null, checkedOutBranch: done.branch, commit: done.commit, updatedAt: new Date().toISOString() });
      // Cloned without a branch: GitLab's default branch becomes the repository's (agent jobs start from it).
      const checkedOut = branch === null ? repositoryBranch(done.branch) : null;
      if (checkedOut && checkedOut !== getRepository(db, repositoryId).defaultBranch) setDefaultBranch(db, repositoryId, checkedOut);
    } else if (cancelled) updateRepositoryClone(db, repositoryId, { state: "cancelled", reason: null, cleanup: null, folderId: null });
    else updateRepositoryClone(db, repositoryId, { state: "failed", reason: interrupted ? "interrupted" : (reason ?? "clone-failed"), cleanup: null, folderId: null });
    auditClone(db, repositoryId, done ? "cloned" : cancelled ? "cancelled" : interrupted ? "interrupted" : (reason ?? "clone-failed"));
  });
}

/**
 * Undoes what a clone wrote at `target`, the row's location and nothing else: `remove-folder` removes the folder it
 * created, `empty-folder` the entries of a folder that was empty before. Only while `target` is still the folder
 * recorded at the write step (`folderId`: device, inode and birthtime): a missing target, a link, a file or a folder
 * put there since (a clone by hand while Test Bench was down) is left alone. Links inside are removed, never followed.
 * `atStart` (recovery after a stop, TB-044): hours or days have passed, so only a folder the job created is removed,
 * and only with a recorded birthtime that is not 0; a folder that was the user's keeps its contents.
 * An id of two parts (an older row) compares device and inode only, so at start it never removes.
 */
export async function cleanClone(target: string, cleanup: CloneCleanup | null, folderId: string | null, atStart = false) {
  if (!cleanup || !folderId || !isAbsolute(target)) return;
  const recorded = folderId.split(":");
  if (atStart && (cleanup !== "remove-folder" || !/^[1-9]\d*$/.test(recorded[2] ?? ""))) return;
  if ((await folderIdentity(target))?.split(":").slice(0, recorded.length).join(":") !== folderId) return;
  if (cleanup === "remove-folder") return rm(target, { recursive: true, force: true });
  for (const entry of await readdir(target)) await rm(join(target, entry), { recursive: true, force: true });
}

/**
 * Server start, local mode: clones that were running end `failed: interrupted`; updates that were running end
 * `update-failed: interrupted` (TB-043), with nothing to clean. Only a folder the job created and that still has the
 * recorded device, inode and birthtime is removed; everything else stays (see `cleanClone`, `atStart`).
 */
export function recoverClones(db: Db): Promise<void> {
  const rows = markClonesInterrupted(db);
  for (const row of rows) auditClone(db, row.repositoryId, "interrupted", row.action);
  return Promise.all(rows.map((row) => cleanClone(row.location, row.cleanup, row.folderId, true).catch(() => {}))).then(() => {});
}

/**
 * The desktop shell's folder dialog over the IPC channel (`pick-folder` / `picked-folder`, ADR 0022): one at a time,
 * and only the answer to the pending id counts. A path that is not an absolute, existing folder becomes null.
 */
export function shellFolderPicker(send: (message: { type: "pick-folder"; id: number }) => boolean) {
  let next = 0;
  let pending: { id: number; done: (path: string | null) => void } | null = null;
  const settle = (which: typeof pending, path: string | null) => {
    if (!which || pending !== which) return;
    pending = null;
    which.done(path);
  };
  return {
    pick(): Promise<string | null> {
      if (pending) throw new HttpError(409, "picker-busy");
      return new Promise((done) => {
        const current = { id: ++next, done };
        pending = current;
        let sent = false;
        try {
          sent = send({ type: "pick-folder", id: current.id });
        } catch {
          // The channel closed meanwhile.
        }
        if (!sent) settle(current, null);
      });
    },
    async answer(message: { id?: unknown; path?: unknown }) {
      const current = pending;
      if (!current || message.id !== current.id) return;
      const path = message.path;
      const usable =
        typeof path === "string" &&
        path.length <= 1024 &&
        !CONTROL.test(path) &&
        isAbsolute(path) &&
        (await stat(path).then((found) => found.isDirectory(), () => false));
      settle(current, usable ? path : null);
    },
    /** The channel is gone: a pending pick answers null. */
    lost() {
      settle(pending, null);
    },
  };
}

/**
 * The desktop shell's open-file dialog for a workbook (`pick-workbook` / `picked-workbook`, TB-055a, ADR 0072): a sibling
 * of `shellFolderPicker` with its own pending pick. The server sends only the folder to start in. A path that is not an
 * absolute, existing file of at most 1,024 characters without control characters becomes null; the path then goes
 * through every check of `PUT workbook` anyway.
 */
export function shellWorkbookPicker(send: (message: { type: "pick-workbook"; id: number; folder: string | null }) => boolean) {
  let next = 0;
  let pending: { id: number; done: (path: string | null) => void } | null = null;
  const settle = (which: typeof pending, path: string | null) => {
    if (!which || pending !== which) return;
    pending = null;
    which.done(path);
  };
  return {
    pick(folder: string | null): Promise<string | null> {
      if (pending) throw new HttpError(409, "picker-busy");
      return new Promise((done) => {
        const current = { id: ++next, done };
        pending = current;
        let sent = false;
        try {
          sent = send({ type: "pick-workbook", id: current.id, folder });
        } catch {
          // The channel closed meanwhile.
        }
        if (!sent) settle(current, null);
      });
    },
    async answer(message: { id?: unknown; path?: unknown }) {
      const current = pending;
      if (!current || message.id !== current.id) return;
      const path = message.path;
      const usable =
        typeof path === "string" &&
        path.length <= 1024 &&
        !CONTROL.test(path) &&
        isAbsolute(path) &&
        (await stat(path).then((found) => found.isFile(), () => false));
      settle(current, usable ? path : null);
    },
    /** The channel is gone: a pending pick answers null. */
    lost() {
      settle(pending, null);
    },
  };
}
