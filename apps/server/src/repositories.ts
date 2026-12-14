import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  auditGit,
  autoSetupEnabled,
  branch as repositoryBranchName,
  cloneView,
  createRepository,
  type Db,
  deleteRepositoryGit,
  folderInUse,
  folderName,
  folderOwner,
  getProject,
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
  listRepositories,
  listRepositoryClones,
  listRepositoryGit,
  listRepositorySetups,
  memberRole,
  presenceOf,
  recordFolderOwner,
  type Repository,
  repositoryStates,
  sameGitAddress,
  setDefaultBranch,
  setupView,
  text,
  transaction,
  updateRepositoryGit,
  VIEWER,
  VM_REPOSITORY,
} from "@test-bench/core";
import { redactor, repositoryOrigin, repositoryPresence, runJob, writeRunEnv } from "@test-bench/runners";
import type { GitCredential, Vault } from "@test-bench/vault";
import type { ApiContext, Handler } from "./api.ts";
import { HttpError, readJson } from "./http.ts";

// Hosted repositories connected to GitLab (TB-003, ADR 0007): connect, change, disconnect, jobs and state; a plain add
// claims its folder as a connect does (TB-021). The credential (token and user name) is decrypted only by the clone
// and update jobs, written to their 0600 run.env and to nothing else. Updates (TB-004, ADR 0008) run as lane jobs
// ("Update now", branch change) or in a run's turn.

const PRESENCE_TIMEOUT_MS = 3000;
export const JOB_TIMEOUT_MS = 10 * 60_000;
const MAX_JOB_OUTPUT_BYTES = 4 * 1024 * 1024;
const OUTPUT_LINES = 50;
const RESULT = "TEST_BENCH_RESULT ";
const PRUNED = "TEST_BENCH_PRUNE ";
const CLEANUP = /^(Cleaned up git data|Cleanup failed): /;

const CLONE_EXITS: Record<number, string> = {
  10: "authentication-failed",
  11: "repository-not-found",
  12: "branch-not-found",
  13: "network-failed",
  14: "too-large",
};
const CLONE_REASONS = new Set(["timeout", "interrupted", "runner-unavailable", "confinement-failed", "out-of-memory", "folder-in-use"]);
const STEP_REASONS = new Set(["timeout", "interrupted", "runner-unavailable", "confinement-failed", "out-of-memory"]);

/** Connections exist only on a hosted instance; a local one answers these routes as unknown. */
const hosted =
  (handler: Handler): Handler =>
  (c, params, request) => {
    if (!c.user) throw new HttpError(404, "not-found");
    return handler(c, params, request);
  };

/** Admins and internal members whose role is not Viewer see the address, branch, commit and output. */
export function isMember(c: ApiContext, projectId: string): boolean {
  if (!c.user || c.user.admin) return true;
  const role = memberRole(c.db, projectId, c.user.id);
  return c.user.kind === "internal" && role !== null && role !== VIEWER;
}

const presentFolders = (c: ApiContext) => (c.runs.socket ? repositoryPresence(c.runs.socket, PRESENCE_TIMEOUT_MS) : Promise.resolve(null));

/**
 * The hosted repository shape. Connections are read before the first await, so an answer shows the state its own
 * call left (`cloning` when the job started at once).
 */
async function hostedShape(c: ApiContext, projectId: string, repositories: Repository[], present?: Set<string> | null) {
  const connections = listRepositoryGit(c.db, projectId);
  const member = isMember(c, projectId);
  const folders = present === undefined ? await presentFolders(c) : present;
  return repositories.map((repository) => {
    const git = connections.get(repository.id);
    return { ...repository, presence: presenceOf(repository.location, folders), git: git ? gitView(git, member) : null };
  });
}

async function one(c: ApiContext, repository: Repository, present?: Set<string> | null) {
  return (await hostedShape(c, repository.projectId, [repository], present))[0]!;
}

function allowedUrl(c: ApiContext, value: unknown): string {
  const url = gitUrl(value);
  if (!gitHostAllowed(url, c.gitHosts ?? [])) throw new InputError("url", "host-not-allowed");
  return url;
}

/** A git branch name that also holds the repository rule (`validate.branch`, stricter than git's); else null. */
export function repositoryBranch(name: string | null): string | null {
  try {
    return name === null ? null : repositoryBranchName(name, "defaultBranch");
  } catch {
    return null;
  }
}

const credentialOf = (body: Record<string, unknown>): GitCredential => ({ token: gitToken(body.token), username: gitUsername(body.tokenUsername) });

/** What is in the folder decides the job: a clone (fresh when the folder is absent, decided by the job) or adoption. */
async function folderMode(c: ApiContext, projectId: string, folder: string, url: string): Promise<{ mode: "clone" | "adopt"; present: boolean }> {
  const found = c.runs.socket ? await repositoryOrigin(c.runs.socket, folder, PRESENCE_TIMEOUT_MS) : null;
  if (!found) throw new HttpError(503, "runner-unavailable");
  if (!found.present) return { mode: "clone", present: false };
  // Another checkout, one whose origin cannot be read, or one another project left behind: never touched.
  if (!sameGitAddress(found.origin, url)) throw new HttpError(409, "folder-in-use");
  const owner = folderOwner(c.db, "/data/repos/" + folder, projectId);
  if (owner !== null && owner !== projectId) throw new HttpError(409, "folder-in-use");
  return { mode: found.managed ? "clone" : "adopt", present: true };
}

function storeConnection(c: ApiContext, repository: Repository, url: string, branch: string | null, credential: GitCredential, mode: "clone" | "adopt") {
  const repositoryId = repository.id;
  recordFolderOwner(c.db, repository.location, repository.projectId);
  insertRepositoryGit(c.db, repositoryId, {
    url,
    branch,
    tokenVersion: 1,
    tokenSealed: c.vault.sealRepositoryToken(repositoryId, 1, credential),
    adopted: mode === "adopt",
    state: mode === "adopt" ? "adopted" : "waiting",
  });
  auditGit(c.db, "connect", repositoryId, c.user!.username, "ok");
}

// Jobs

export interface Job {
  db: Db;
  vault: Vault;
  dataDir: string;
  socket: string | undefined;
  timeoutMs: number;
  user: string;
  repositoryId: string;
  signal: AbortSignal;
  /** `--git-hosts`: an update sends the token only to these (the list may have shrunk since the connect). */
  gitHosts: readonly string[];
  /** Updates only: what asked for it, and the run whose turn it belongs to (audited instead of `user`). */
  trigger?: "manual" | "run" | "branch-change";
  runId?: string;
}

const newJobId = () => "JOB-" + new Date().toISOString().replace(/[-:]|\.\d{3}/g, "") + "-" + randomBytes(4).toString("hex").toUpperCase();

/**
 * One launcher step. Lines are redacted for the credential before they are kept (the last 50). From stdout only (git's
 * stderr cannot spoof them) the fetch's cleanup lines are also kept as `notes`, and its size marker is read as `prune`
 * (kept out of the lines; ignored unless two non-negative integers).
 */
async function step(job: Job, body: Record<string, unknown>, redact: (text: string) => string = (text) => text) {
  const lines: string[] = [];
  const notes: string[] = [];
  let result: string | null = null;
  let prune = null as { before: number; after: number } | null; // set in the callback below
  if (!job.socket) return { reason: "runner-unavailable", exitCode: null, lines, notes, prune, result, idle: true };
  const outcome = await runJob({
    socket: job.socket,
    body,
    timeoutMs: job.timeoutMs,
    maxOutputBytes: MAX_JOB_OUTPUT_BYTES,
    signal: job.signal,
    onLine: (line, stream) => {
      if (stream === "stdout" && line.startsWith(RESULT)) result = line.slice(RESULT.length);
      if (stream === "stdout" && line.startsWith(PRUNED)) {
        try {
          const { before, after } = JSON.parse(line.slice(PRUNED.length)) as { before?: unknown; after?: unknown };
          if (!prune && Number.isSafeInteger(before) && Number.isSafeInteger(after) && (before as number) >= 0 && (after as number) >= 0)
            prune = { before: before as number, after: after as number };
        } catch {}
        return;
      }
      // Cut long, never short: secrets are redacted again before the lines are stored.
      lines.push(redact(line).slice(0, 8192));
      if (stream === "stdout" && CLEANUP.test(line) && notes.length < OUTPUT_LINES) notes.push(lines.at(-1)!.slice(0, 500));
      if (lines.length > OUTPUT_LINES) lines.shift();
    },
  });
  // The launcher answered 200 and then went away mid-job: interrupted, not unreachable.
  const reason =
    outcome.refused === "runner-unavailable" && outcome.started
      ? "interrupted"
      : outcome.refused === "busy"
        ? "runner-unavailable"
        : (outcome.refused ??
          (outcome.timedOut ? "timeout" : outcome.cancelled ? "interrupted" : outcome.outputLimited || outcome.exitCode === null ? "failed" : null));
  return { reason, exitCode: outcome.exitCode, lines, notes, prune, result, idle: outcome.idle };
}

/** Failed output for the members: the project's secrets redacted too, each line cut to 500 characters. */
function storedOutput(job: Job, lines: string[]): string[] {
  if (!lines.length) return [];
  const { projectId } = getRepository(job.db, job.repositoryId);
  const secrets = job.vault.list(projectId);
  const names = [...new Set(secrets.map((secret) => secret.name))];
  const scopes = [...new Set(secrets.map((secret) => secret.environmentId))];
  const values = names.length ? scopes.flatMap((scope) => [...job.vault.resolve(projectId, scope, names).values()].map((secret) => secret.value)) : [];
  const redact = redactor(values);
  return lines.map((line) => redact(line).slice(0, 500));
}

/** The fetch's result line; an absent `lockfileChanged` counts as changed, so an install is never skipped by mistake. */
function parseResult(result: string | null): { branch: string; commit: string; lockfileChanged: boolean } | null {
  try {
    const parsed = JSON.parse(result ?? "") as { branch?: unknown; commit?: unknown; lockfileChanged?: unknown };
    const branch = gitBranch(parsed.branch);
    return branch && typeof parsed.commit === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(parsed.commit)
      ? { branch, commit: parsed.commit, lockfileChanged: parsed.lockfileChanged !== false }
      : null;
  } catch {
    return null;
  }
}

/**
 * A clone (TB-003) or an update (TB-004, ADR 0008): the token-sending fetch, then the checkout. A failure never clears
 * the last good commit. Returns the outcome (`lockfileChanged` true only on success), or null when the connection is gone.
 * `notes` are the fetch's cleanup lines (TB-018), only on success: the install keeps them in front of its own output.
 */
async function fetchJob(job: Job, op: "clone" | "update"): Promise<{ reason: string | null; lockfileChanged: boolean; notes: string[] } | null> {
  updateRepositoryGit(job.db, job.repositoryId, { state: op === "clone" ? "cloning" : "updating", reason: null });
  let scratch: string | null = null;
  let keepScratch = false;
  let reason: string | null = op + "-failed";
  let lockfileChanged = false;
  let notes: string[] = [];
  let prune: { before: number; after: number } | null = null;
  let end: Parameters<typeof updateRepositoryGit>[2] = { state: "failed", reason };
  try {
    const git = getRepositoryGit(job.db, job.repositoryId);
    if (!git) return null;
    const repository = getRepository(job.db, job.repositoryId);
    // An update checks the host before anything is decrypted: the deployment's list may have shrunk since the connect.
    if (op === "update" && !gitHostAllowed(git.url, job.gitHosts)) throw new Error((reason = "host-not-allowed"));
    const folder = VM_REPOSITORY.exec(repository.location)?.[1];
    const found = folder && job.socket ? await repositoryOrigin(job.socket, folder, PRESENCE_TIMEOUT_MS) : null;
    if (op === "update") {
      // An update never creates or cleans a folder: a vanished one is for "Try again" (a fresh clone).
      if (!found) throw new Error((reason = "runner-unavailable"));
      if (!found.present) throw new Error((reason = "folder-missing"));
      // Another project's folder, or a hand clone that is not this adopted address, is never written.
      const owner = folderOwner(job.db, repository.location, repository.projectId);
      if ((owner !== null && owner !== repository.projectId) || (!found.managed && !(git.adopted && sameGitAddress(found.origin, git.url))))
        throw new Error((reason = "folder-in-use"));
    }
    // A hand clone that was not adopted is never checked out over (the catch below marks the row failed).
    else if (found?.present && !found.managed && !git.adopted) throw new Error((reason = "folder-in-use"));
    const jobId = newJobId();
    scratch = join(job.dataDir, "tmp", jobId);
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    // Decrypted right before the fetch; only the job's run.env holds it, and run-exec.mjs deletes that.
    let credential: GitCredential | null = job.vault.openRepositoryToken(job.repositoryId, git.tokenVersion, git.tokenSealed);
    // Never the bare user name: git does not print it, and a short one would show where it was replaced.
    const redact = redactor([credential.token, credential.username + ":" + credential.token]);
    await writeRunEnv(join(scratch, "run.env"), { TB_GIT_TOKEN: credential.token, TB_GIT_USERNAME: credential.username });
    credential = null;
    const target = { jobId, repository: repository.location, url: git.url, branch: git.branch };
    // Clone: fresh (the launcher removes the folder first) only when the launcher says now that there is no folder, so a
    // checkout left by an earlier connection is never removed. Update: from the last good commit the database holds.
    const ran = await step(job, op === "clone" ? { op, ...target, fresh: found?.present === false } : { op, ...target, base: git.commit }, redact);
    if (!ran.idle) {
      // The container may still run with this folder mounted: leave it for an operator rather than follow its links.
      keepScratch = true;
      process.stderr.write(`runner: scratch-kept ${jobId}\n`);
    }
    prune = ran.prune;
    const result = ran.reason === null && ran.exitCode === 0 ? parseResult(ran.result) : null;
    reason = result ? null : ran.reason !== null ? (CLONE_REASONS.has(ran.reason) ? ran.reason : op + "-failed") : (CLONE_EXITS[ran.exitCode!] ?? op + "-failed");
    // A clone always installs; an update only when a lockfile changed.
    lockfileChanged = op === "clone" || result?.lockfileChanged === true;
    if (result) {
      notes = ran.notes;
      end = {
        state: "up-to-date",
        reason: null,
        checkedOutBranch: result.branch,
        commit: result.commit,
        updatedAt: new Date().toISOString(),
        output: notes,
        // The install follows in the same slot: the row shows it as waiting from now, never idle in between.
        ...(lockfileChanged ? { dependencies: "waiting" as const, dependenciesReason: null } : {}),
      };
    } else end = { state: "failed", reason, output: storedOutput(job, ran.lines) };
    // Connected without a branch: GitLab's default branch becomes the repository's (agent jobs start from it).
    const checkedOut = result && git.branch === null ? repositoryBranch(result.branch) : null;
    if (checkedOut && checkedOut !== repository.defaultBranch) setDefaultBranch(job.db, job.repositoryId, checkedOut);
  } catch {
    end = { state: "failed", reason };
  } finally {
    if (scratch && !keepScratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
  // The end state and its audit entry are written last, with no await after them: once a reader sees the job ended, the
  // job slot frees in the same turn of the event loop, so "Update now" is never refused repository-busy in between.
  updateRepositoryGit(job.db, job.repositoryId, end);
  const pruned = prune ? { pruned: true, sizeBefore: prune.before, sizeAfter: prune.after } : { pruned: false };
  auditGit(job.db, op, job.repositoryId, job.user, reason ?? "up-to-date", { ...(op === "update" ? { trigger: job.trigger, runId: job.runId } : {}), ...pruned });
  return { reason, lockfileChanged: !reason && lockfileChanged, notes: reason ? [] : notes };
}

/**
 * True when the job was aborted after its fetch. The fetch left dependencies "waiting" for an install that will
 * not run, so they end `failed: interrupted` (Install again stays possible) instead of waiting for ever.
 */
export function abortedBeforeInstall(job: Job, done: { lockfileChanged: boolean } | null) {
  if (!job.signal.aborted) return false;
  if (done?.lockfileChanged) updateRepositoryGit(job.db, job.repositoryId, { dependencies: "failed", dependenciesReason: "interrupted" });
  return true;
}

async function cloneJob(job: Job) {
  const done = await fetchJob(job, "clone");
  if (done?.lockfileChanged && !abortedBeforeInstall(job, done)) await installJob(job, done.notes);
}

/** "Update now" and a branch change, in the repository lane; the install follows in the same slot when a lockfile changed. */
async function laneUpdateJob(job: Job) {
  const done = await updateJob(job);
  if (done?.lockfileChanged && !abortedBeforeInstall(job, done)) await installJob(job, done.notes);
}

/** An update alone: a run's turn (apps/server/src/runs.ts) shows the install as its own phase. */
export const updateJob = (job: Job) => fetchJob(job, "update");

/**
 * Dependencies, then the repository's own Playwright browsers; one audit entry for the sequence. `notes` are the
 * update's cleanup lines: kept as the output on success, in front of the install's lines on failure.
 */
export async function installJob(job: Job, notes: string[] = []) {
  updateRepositoryGit(job.db, job.repositoryId, { dependencies: "installing", dependenciesReason: null });
  let reason: string | null = "install-failed";
  let output: string[] = [];
  try {
    const { location } = getRepository(job.db, job.repositoryId);
    const install = await step(job, { op: "install", jobId: newJobId(), repository: location });
    reason = install.reason ?? (install.exitCode === 0 ? null : "install-failed");
    output = install.lines;
    if (reason === "no-lockfile") {
      updateRepositoryGit(job.db, job.repositoryId, { dependencies: "manual", dependenciesReason: "no-lockfile", output: notes });
      auditGit(job.db, "install", job.repositoryId, job.user, "manual", { runId: job.runId });
      return;
    }
    if (!reason) {
      const browsers = await step(job, { op: "browsers", jobId: newJobId(), repository: location });
      reason = browsers.reason === "tool-not-installed" ? null : (browsers.reason ?? (browsers.exitCode === 0 ? null : "install-failed"));
      output = browsers.lines;
    }
    if (reason && !STEP_REASONS.has(reason)) reason = "install-failed";
    updateRepositoryGit(
      job.db,
      job.repositoryId,
      reason ? { dependencies: "failed", dependenciesReason: reason, output: storedOutput(job, [...notes, ...output]).slice(-OUTPUT_LINES) } : { dependencies: "installed", dependenciesReason: null, output: notes },
    );
  } catch {
    updateRepositoryGit(job.db, job.repositoryId, { dependencies: "failed", dependenciesReason: reason ?? "install-failed" });
  }
  auditGit(job.db, "install", job.repositoryId, job.user, reason ?? "installed", { runId: job.runId });
}

/** Rewrites a hand clone's origin to the token-free address; the state stays `adopted`. */
async function adoptJob(job: Job) {
  let reason: string | null = "adopt-failed";
  try {
    const git = getRepositoryGit(job.db, job.repositoryId);
    if (!git) return;
    const { location } = getRepository(job.db, job.repositoryId);
    const ran = await step(job, { op: "adopt", jobId: newJobId(), repository: location, url: git.url });
    reason = ran.reason ?? (ran.exitCode === 0 ? null : "adopt-failed");
    if (reason && !STEP_REASONS.has(reason)) reason = "adopt-failed";
    updateRepositoryGit(job.db, job.repositoryId, reason ? { state: "failed", reason, output: storedOutput(job, ran.lines) } : { reason: null, output: [] });
  } catch {
    updateRepositoryGit(job.db, job.repositoryId, { state: "failed", reason });
  }
}

/** Queues a job in the launcher's repository lane; a job dropped at shutdown ends `interrupted`. */
function startJob(c: ApiContext, repositoryId: string, kind: "clone" | "adopt" | "install" | "update", trigger?: Job["trigger"]) {
  const db = c.db;
  const runs = c.runs;
  const make = (signal: AbortSignal): Job => ({
    db,
    vault: c.vault,
    dataDir: c.dataDir,
    socket: runs.socket,
    timeoutMs: JOB_TIMEOUT_MS,
    user: c.user!.username,
    repositoryId,
    signal,
    gitHosts: c.gitHosts ?? [],
    trigger,
  });
  if (kind === "install")
    return runs.enqueueRepositoryJob(repositoryId, (signal) => installJob(make(signal)), () =>
      updateRepositoryGit(db, repositoryId, { dependencies: "failed", dependenciesReason: "interrupted" }),
    );
  runs.enqueueRepositoryJob(
    repositoryId,
    (signal) => (kind === "adopt" ? adoptJob(make(signal)) : kind === "update" ? laneUpdateJob(make(signal)) : cloneJob(make(signal))),
    () => updateRepositoryGit(db, repositoryId, { state: "failed", reason: "interrupted" }),
  );
}

// Routes

const hasToken = (input: Record<string, unknown>) => input.token !== undefined && input.token !== null && input.token !== "";

/** POST projects/:id/repositories/connect: a new repository, cloned (or adopted) into /data/repos/<folder>. */
export const connectRepository: Handler = hosted(async (c, [projectId], request) => {
  const input = await readJson(request);
  getProject(c.db, projectId!);
  const name = text(input.name, "name", 80);
  const folder = folderName(input.folder);
  const url = allowedUrl(c, input.url);
  const credential = credentialOf(input);
  const branch = gitBranch(input.branch);
  const location = "/data/repos/" + folder;
  if (folderInUse(c.db, location)) throw new HttpError(409, "folder-in-use");
  const { mode, present } = await folderMode(c, projectId!, folder, url);
  // Checked again in the same synchronous step as the insert: of two connects for one folder, exactly one wins.
  const repository = transaction(c.db, () => {
    if (folderInUse(c.db, location)) throw new HttpError(409, "folder-in-use");
    const created = createRepository(
      c.db,
      projectId!,
      { name, location, defaultBranch: repositoryBranch(branch) ?? "main" },
      { hosted: true },
    );
    storeConnection(c, created, url, branch, credential, mode);
    return created;
  });
  startJob(c, repository.id, mode);
  return one(c, repository, new Set(present ? [folder] : []));
});

/**
 * POST projects/:id/repositories. Local: as before. Hosted (TB-021): one row per folder, and a folder another project
 * owns only once it is gone from the VM; the add takes the folder over.
 */
export const addRepository: Handler = async (c, [projectId], request) => {
  const input = await readJson(request);
  if (!c.user) return createRepository(c.db, projectId!, input);
  getProject(c.db, projectId!);
  text(input.name, "name", 80);
  const folder = VM_REPOSITORY.exec(typeof input.location === "string" ? input.location.trim() : "")?.[1];
  if (!folder) throw new InputError("location", "invalid-location");
  const location = "/data/repos/" + folder;
  if (folderInUse(c.db, location)) throw new HttpError(409, "folder-in-use");
  const owner = folderOwner(c.db, location, projectId);
  if (owner !== null && owner !== projectId) {
    // Another project's left-over code is never handed over: only a folder gone from the VM changes owner.
    const found = c.runs.socket ? await repositoryOrigin(c.runs.socket, folder, PRESENCE_TIMEOUT_MS) : null;
    if (!found) throw new HttpError(503, "runner-unavailable");
    if (found.present) throw new HttpError(409, "folder-in-use");
  }
  // Checked again in the same synchronous step as the insert: of two adds for one folder, exactly one wins.
  return transaction(c.db, () => {
    if (folderInUse(c.db, location) || folderOwner(c.db, location, projectId) !== owner) throw new HttpError(409, "folder-in-use");
    const created = createRepository(c.db, projectId!, { ...input, location }, { hosted: true });
    recordFolderOwner(c.db, location, projectId!);
    return created;
  });
};

/** PUT repositories/:id/git: connect an existing row, or change the address (new token) or the token. */
export const setRepositoryGit: Handler = hosted(async (c, [id], request) => {
  const input = await readJson(request);
  const repository = getRepository(c.db, id!);
  const git = getRepositoryGit(c.db, id!);
  // A credential is the pair: a user name alone would be sent with the old token.
  if (input.tokenUsername !== undefined && !hasToken(input)) throw new InputError("token", "token-required");

  if (!git) {
    if (input.url === undefined) throw new InputError("url", "required");
    if (!hasToken(input)) throw new InputError("token", "required");
    const url = allowedUrl(c, input.url);
    const credential = credentialOf(input);
    const branch = gitBranch(input.branch);
    const folder = VM_REPOSITORY.exec(repository.location)?.[1];
    if (!folder) throw new InputError("location", "invalid-location");
    if (folderInUse(c.db, repository.location, repository.id)) throw new HttpError(409, "folder-in-use");
    const { mode, present } = await folderMode(c, repository.projectId, folder, url);
    transaction(c.db, () => {
      getRepository(c.db, repository.id);
      if (getRepositoryGit(c.db, repository.id)) throw new HttpError(409, "repository-busy");
      if (folderInUse(c.db, repository.location, repository.id)) throw new HttpError(409, "folder-in-use");
      storeConnection(c, repository, url, branch, credential, mode);
    });
    startJob(c, repository.id, mode);
    return one(c, repository, new Set(present ? [folder] : []));
  }

  const url = input.url === undefined ? git.url : gitUrl(input.url);
  const credential = hasToken(input) ? credentialOf(input) : null;
  const branch = input.branch === undefined ? git.branch : gitBranch(input.branch);
  const moved = url !== git.url;
  // The old credential is never sent to a new address.
  if (moved && !credential) throw new InputError("token", "token-required");
  // A branch alone (TB-004): the code follows it, by an update when there is code, else by a clone ("Try again").
  const branchChanged = !moved && branch !== git.branch;
  // Whatever will be fetched next goes to an allowed host only.
  if ((moved || credential || branchChanged) && !gitHostAllowed(url, c.gitHosts ?? [])) throw new InputError("url", "host-not-allowed");
  if (c.runs.repositoryBusy(repository.id)) throw new HttpError(409, "repository-busy");
  const follow = branchChanged && gitReady(git) ? "update" : "clone";
  transaction(c.db, () => {
    if (credential) {
      const version = git.tokenVersion + 1;
      updateRepositoryGit(c.db, repository.id, { tokenVersion: version, tokenSealed: c.vault.sealRepositoryToken(repository.id, version, credential) });
    }
    if (moved || branchChanged) updateRepositoryGit(c.db, repository.id, { url, branch, state: "waiting", reason: null });
    if (moved || credential) auditGit(c.db, moved ? "address-change" : "token-change", repository.id, c.user!.username, "ok");
    if (branchChanged) auditGit(c.db, "branch-change", repository.id, c.user!.username, "ok");
  });
  if (moved) startJob(c, repository.id, "clone");
  if (branchChanged) startJob(c, repository.id, follow, "branch-change");
  return one(c, repository);
});

/** DELETE repositories/:id/git: the credential goes; the checkout stays on the VM. */
export const disconnectRepository: Handler = hosted((c, [id]) => {
  getRepository(c.db, id!);
  if (!getRepositoryGit(c.db, id!)) throw new HttpError(404, "not-found");
  if (c.runs.repositoryBusy(id!)) throw new HttpError(409, "repository-busy");
  transaction(c.db, () => {
    deleteRepositoryGit(c.db, id!);
    auditGit(c.db, "disconnect", id!, c.user!.username, "ok");
  });
});

/** POST repositories/:id/git/jobs: "Try again" (clone), "Install again" (install) or "Update now" (update). */
export const repositoryJob: Handler = hosted(async (c, [id], request) => {
  const input = await readJson(request);
  if (input.kind !== "clone" && input.kind !== "install" && input.kind !== "update") throw new InputError("kind", "invalid");
  const repository = getRepository(c.db, id!);
  const git = getRepositoryGit(c.db, id!);
  if (!git) throw new HttpError(404, "not-found");
  if (input.kind !== "install" && !gitHostAllowed(git.url, c.gitHosts ?? [])) throw new InputError("url", "host-not-allowed");
  if (c.runs.repositoryBusy(repository.id)) throw new HttpError(409, "repository-busy");
  if (input.kind !== "clone" && !gitReady(git)) throw new HttpError(409, "repository-not-ready");
  if (input.kind === "install") {
    updateRepositoryGit(c.db, repository.id, { dependencies: "waiting", dependenciesReason: null });
    startJob(c, repository.id, "install");
  } else if (input.kind === "update") {
    updateRepositoryGit(c.db, repository.id, { state: "waiting", reason: null });
    startJob(c, repository.id, "update", "manual");
  } else {
    updateRepositoryGit(c.db, repository.id, { state: "waiting", reason: null });
    startJob(c, repository.id, "clone");
  }
  return one(c, repository);
});

/** GET projects/:id/repositories: locally a cloned repository adds its clone (TB-042); hosted adds presence and the connection. */
export const listProjectRepositories: Handler = (c, [projectId]) => {
  const repositories = listRepositories(c.db, projectId!);
  return c.user ? hostedShape(c, projectId!, repositories) : localShape(c, projectId!, repositories);
};

/**
 * The local repository shape: a repository Test Bench cloned (TB-042) adds its clone; every repository with an absolute
 * folder adds its setup (TB-095), `automatic` when the switch is on and Test Bench cloned it.
 */
export function localShape(c: ApiContext, projectId: string, repositories: Repository[]) {
  const clones = listRepositoryClones(c.db, projectId);
  const setups = listRepositorySetups(c.db, projectId);
  const automatic = autoSetupEnabled(c.db);
  return repositories.map((repository) => {
    const clone = clones.get(repository.id);
    const shown = clone ? { ...repository, clone: cloneView(clone, c.runs.cloneProgress(repository.id)) } : repository;
    if (!isAbsolute(repository.location)) return shown;
    return { ...shown, setup: setupView(setups.get(repository.id) ?? null, c.runs.setupProgress(repository.id), automatic && Boolean(clone)) };
  });
}

/** GET projects/:id/repository-states: five codes per repository, for every member (external accounts too). */
export const listRepositoryStates: Handler = hosted(async (c, [projectId]) => {
  getProject(c.db, projectId!);
  return repositoryStates(c.db, projectId!, await presentFolders(c));
});
