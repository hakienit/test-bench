import { lstat, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  appendEvent,
  audit,
  createRun,
  type Db,
  getEnvironment,
  getRepository,
  getRepositoryClone,
  getRepositoryGit,
  gitReady,
  getRun,
  getSuite,
  InputError,
  listResults,
  markGitInterrupted,
  repositoryShared,
  type Run,
  runCode,
  type RunOptions,
  runOptions,
  saveResults,
  setRunCode,
  transaction,
  updateRunStatus,
} from "@test-bench/core";
import { executeRun, type ProgressEvent, readContained, runnerReady } from "@test-bench/runners";
import type { Vault } from "@test-bench/vault";
import { HttpError } from "./http.ts";
import { abortedBeforeInstall, installJob, JOB_TIMEOUT_MS, type Job, updateJob } from "./repositories.ts";

export const MAX_QUEUE = 20;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

interface Active {
  runId: string;
  controller: AbortController;
  progress: { completed: number; total: number | null; currentCaseId: string | null; passed: number; failed: number; flaky: number };
}

/** The run plan's workers and retries in each tool's own flags; Lighthouse has neither. */
export function optionArgs(kind: string, options: RunOptions): string[] {
  const args: string[] = [];
  if (kind === "playwright") {
    if (options.workers) args.push("--workers=" + options.workers);
    if (options.retries !== undefined) args.push("--retries=" + options.retries);
  } else if (kind === "vitest") {
    if (options.workers) args.push("--maxWorkers=" + options.workers);
    if (options.retries !== undefined) args.push("--retry=" + options.retries);
  }
  return args;
}

/** Thrown before a run starts; the run ends with this code. */
class Refusal extends Error {}

/** A hosted repository's clone, adopt or install sequence (TB-003); `dropped` records why it never ran. */
interface RepositoryJob {
  repositoryId: string;
  work: (signal: AbortSignal) => Promise<void>;
  dropped: () => void;
}

/**
 * False when a connected repository's code is not on the VM yet, or a local clone (TB-042) has not ended `cloned`:
 * while it clones, its cleanup may remove the folder under a run. True for every other repository.
 */
function repositoryReady(db: Db, repositoryId: string | null): boolean {
  const git = repositoryId ? getRepositoryGit(db, repositoryId) : null;
  const clone = repositoryId ? getRepositoryClone(db, repositoryId) : null;
  return (!git || gitReady(git)) && (!clone || clone.state === "cloned");
}

/**
 * One run at a time, the rest wait in order. The queue lives in the database: a restart marks
 * running runs `server-restarted` and drops queued ones.
 *
 * Hosted repository jobs (TB-003) share the one launcher slot in their own lane, at most one per repository. Lane
 * jobs and runs take turns (TB-019): after a run, the oldest lane job; after a lane job, the oldest run whose
 * repository has no lane job waiting, otherwise the oldest lane job. Either kind goes at once when the other does
 * not wait. A run never goes before its own repository's waiting job, so runs queued behind a clone still run on
 * the new code. The turn memory lives in memory only: a restart starts it fresh, with both queues empty.
 */
export class RunManager {
  private readonly db: Db;
  private readonly vault: Vault;
  private readonly dataDir: string;
  private active: Active | null = null;
  /** `repositoryId`: the suite's repository at enqueue. */
  private queue: Array<{ runId: string; repositoryId: string | null }> = [];
  private idle: Promise<void> = Promise.resolve();
  private jobs: RepositoryJob[] = [];
  private lastTurn: "job" | "run" | null = null;
  private activeJob: { repositoryId: string; controller: AbortController } | null = null;
  /** The repository whose code the active run is updating or installing (TB-004): busy like a lane job. */
  private updating: string | null = null;
  /** Local clones (TB-042): beside runs, not in the slot; at most one per repository; progress in memory only. */
  private clones = new Map<string, { controller: AbortController; progress: string | null; done: Promise<void> }>();
  private readonly confinement: { socket?: string; required?: boolean; gitHosts?: readonly string[] };

  /**
   * `socket`: the hosted launcher's (`--run-socket`, ADR 0005); every run executes in its own container.
   * `required` (hosted): without a usable launcher, runs end `runner-unavailable` and nothing runs here.
   * `gitHosts` (hosted, `--git-hosts`): the hosts a run's own update may send a GitLab token to.
   */
  constructor(db: Db, vault: Vault, dataDir: string, confinement: { socket?: string; required?: boolean; gitHosts?: readonly string[] } = {}) {
    this.db = db;
    this.vault = vault;
    this.dataDir = dataDir;
    this.confinement = confinement;
    db.prepare("UPDATE runs SET status = 'error', error_code = 'server-restarted', finished_at = ? WHERE status = 'running'").run(
      new Date().toISOString(),
    );
    db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'server-restarted' WHERE status = 'queued'").run();
    markGitInterrupted(db);
  }

  progress(runId: string) {
    return this.active?.runId === runId ? this.active.progress : null;
  }

  queued(): string[] {
    return this.queue.map((entry) => entry.runId);
  }

  /** The active run, then the queued ones in order: everything a shutdown would cancel. */
  pending(): string[] {
    return [...(this.active ? [this.active.runId] : []), ...this.queued()];
  }

  /** Resolves when no run, repository job or clone is active and both queues are empty (tests and shutdown). */
  async whenIdle(): Promise<void> {
    while (this.active || this.queue.length || this.activeJob || this.jobs.length || this.clones.size)
      await Promise.all([this.idle, ...[...this.clones.values()].map((clone) => clone.done)]);
  }

  /** True while a job of this repository waits or runs, a run updates its code, or it is being cloned. */
  repositoryBusy(repositoryId: string): boolean {
    return (
      this.updating === repositoryId ||
      this.activeJob?.repositoryId === repositoryId ||
      this.jobs.some((job) => job.repositoryId === repositoryId) ||
      this.clones.has(repositoryId)
    );
  }

  /**
   * Starts a local clone (TB-042) at once, beside runs. `work` records its own outcome; it gets the abort reason
   * "cancelled" (cancelClone) or "interrupted" (stop).
   */
  startClone(repositoryId: string, work: (signal: AbortSignal, progress: (text: string) => void) => Promise<void>): void {
    if (this.repositoryBusy(repositoryId)) throw new HttpError(409, "repository-busy");
    const clone = { controller: new AbortController(), progress: null as string | null, done: Promise.resolve() };
    this.clones.set(repositoryId, clone);
    clone.done = work(clone.controller.signal, (text) => (clone.progress = text))
      .catch(() => {})
      .finally(() => this.clones.delete(repositoryId));
  }

  /** False when no clone of the repository runs. */
  cancelClone(repositoryId: string): boolean {
    const clone = this.clones.get(repositoryId);
    clone?.controller.abort("cancelled");
    return Boolean(clone);
  }

  cloneProgress(repositoryId: string): string | null {
    return this.clones.get(repositoryId)?.progress ?? null;
  }

  /**
   * Queues a repository job; at most one per repository. When the slot is free the job starts before this returns,
   * so `work` can mark its state synchronously.
   */
  enqueueRepositoryJob(repositoryId: string, work: RepositoryJob["work"], dropped: RepositoryJob["dropped"]) {
    if (this.repositoryBusy(repositoryId)) throw new HttpError(409, "repository-busy");
    this.jobs.push({ repositoryId, work, dropped });
    this.pump();
  }

  enqueue(input: {
    suiteId: string;
    target?: string;
    environmentId?: string | null;
    caseFilter?: string[];
    rerunOf?: string;
    /** An AI job's worktree, inside the data directory, to run instead of the repository folder. */
    worktree?: string;
    label?: string;
    /** Workers and retries from the run plan, validated by runOptions. */
    options?: { workers?: unknown; retries?: unknown };
  }): Run {
    const suite = getSuite(this.db, input.suiteId);
    const target = suite.targets.find((item) => item.id === (input.target ?? suite.targets[0]!.id));
    if (!target) throw new InputError("target", "invalid");
    const environmentId = input.environmentId === undefined ? suite.environmentId : input.environmentId;
    if (environmentId && getEnvironment(this.db, environmentId).projectId !== suite.projectId)
      throw new InputError("environmentId", "invalid");
    if (this.queue.length >= MAX_QUEUE) throw new InputError("queue", "queue-full");
    if (!input.worktree && !repositoryReady(this.db, suite.repositoryId)) throw new HttpError(409, "repository-not-ready");
    if (input.worktree && !resolve(input.worktree).startsWith(join(this.dataDir, "worktrees") + sep))
      throw new InputError("worktree", "invalid");
    const run = transaction(this.db, () => {
      const created = createRun(this.db, {
        projectId: suite.projectId,
        suiteId: suite.id,
        label: input.label ?? suite.name + (suite.targets.length > 1 ? " · " + target.label : "") + (input.caseFilter ? " · rerun" : ""),
        worktree: input.worktree ?? null,
        target: target.id,
        environmentId,
        caseFilter: input.caseFilter ?? null,
        rerunOf: input.rerunOf ?? null,
        options: runOptions(input.options ?? {}),
      });
      // Hosted, on a GitLab-connected repository: the run updates its code in its turn (TB-004, ADR 0008).
      if (this.confinement.socket && !input.worktree && suite.repositoryId && getRepositoryGit(this.db, suite.repositoryId))
        setRunCode(this.db, created.id, { phase: "waiting", commit: null, updateReason: null, dependenciesReason: null });
      return created;
    });
    this.queue.push({ runId: run.id, repositoryId: suite.repositoryId });
    this.pump();
    return run;
  }

  /** A run of chosen cases only (Draft 1 "Run this case"); their title IDs become one Playwright --grep. */
  runCases(input: { suiteId: string; caseIds: unknown; target?: string; environmentId?: string | null; options?: { workers?: unknown; retries?: unknown } }): Run {
    const suite = getSuite(this.db, input.suiteId);
    if (suite.kind !== "playwright") throw new InputError("run", "rerun-not-supported");
    const ids = Array.isArray(input.caseIds) ? input.caseIds : [];
    // The IDs end up inside a regular expression, so only plain title IDs pass.
    if (!ids.length || ids.length > 200 || !ids.every((id) => typeof id === "string" && /^[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){0,2}[a-z]?$/.test(id)))
      throw new InputError("caseIds", "invalid");
    const unique = [...new Set(ids as string[])];
    return this.enqueue({
      suiteId: suite.id,
      target: input.target,
      environmentId: input.environmentId,
      caseFilter: unique,
      options: input.options,
      label: suite.name + " · " + (unique.length === 1 ? unique[0] : unique.length + " cases"),
    });
  }

  /** A new run of only the failed cases; their title IDs become one Playwright --grep. */
  rerunFailed(runId: string): Run {
    const previous = getRun(this.db, runId);
    if (!previous.suiteId || getSuite(this.db, previous.suiteId).kind !== "playwright")
      throw new InputError("run", "rerun-not-supported");
    const ids = [
      ...new Set(
        // shortcut: at most 500 failed cases, since every ID goes into one --grep on the command line (32 KB on Windows); split into several reruns if suites fail more.
        listResults(this.db, runId, { status: "failed", limit: 500 })
          .items.map((item) => item.caseId.replace(/-[A-F0-9]{6}$/, ""))
          .filter((id) => !id.startsWith("CASE-")),
      ),
    ];
    if (!ids.length) throw new InputError("run", "nothing-to-rerun");
    return this.enqueue({
      suiteId: previous.suiteId,
      target: previous.target,
      environmentId: previous.environmentId,
      caseFilter: ids.slice(0, 200),
      rerunOf: runId,
    });
  }

  /** Drops both queues and cancels the active run or job; resolves once its process tree has ended. */
  stop(): Promise<void> {
    for (const { runId } of this.queue) updateRunStatus(this.db, runId, "cancelled", "server-stopped");
    this.queue = [];
    for (const job of this.jobs) job.dropped();
    this.jobs = [];
    this.active?.controller.abort();
    this.activeJob?.controller.abort();
    for (const clone of this.clones.values()) clone.controller.abort("interrupted");
    return this.whenIdle();
  }

  cancel(runId: string) {
    const run = getRun(this.db, runId);
    if (run.status === "queued") {
      this.queue = this.queue.filter((entry) => entry.runId !== runId);
      updateRunStatus(this.db, runId, "cancelled", "cancelled");
    } else if (this.active?.runId === runId) this.active.controller.abort();
    else throw new InputError("run", "not-active");
  }

  private pump() {
    if (this.active || this.activeJob) return;
    // A run never goes before a waiting job of its own repository: it runs on the code that job brings.
    // ponytail: the repository is the one recorded at enqueue; a suite moved while queued, a plain row sharing the folder, or repeated Update now on the same repository can let a run go early or wait longer; read the suite's repository at pick time if that matters.
    const next = this.queue.findIndex((entry) => !this.jobs.some((job) => job.repositoryId === entry.repositoryId));
    if (this.jobs.length && (this.lastTurn !== "job" || next < 0)) {
      const job = this.jobs.shift()!;
      this.lastTurn = "job";
      const controller = new AbortController();
      this.activeJob = { repositoryId: job.repositoryId, controller };
      // The job records its own failures; a throw here must not stall the slot.
      this.idle = job.work(controller.signal).catch(() => {}).finally(() => {
        this.activeJob = null;
        this.pump();
      });
      return;
    }
    if (next < 0) return;
    const { runId } = this.queue.splice(next, 1)[0]!;
    this.lastTurn = "run";
    const controller = new AbortController();
    this.active = { runId, controller, progress: { completed: 0, total: null, currentCaseId: null, passed: 0, failed: 0, flaky: 0 } };
    this.idle = this.execute(runId, controller).finally(() => {
      this.active = null;
      this.pump();
    });
  }

  private async execute(runId: string, controller: AbortController) {
    let seq = 0;
    try {
      updateRunStatus(this.db, runId, "running");
      const run = getRun(this.db, runId);
      const suite = getSuite(this.db, run.suiteId!);
      const target = suite.targets.find((item) => item.id === run.target) ?? suite.targets[0]!;
      const socket = this.confinement.socket;
      if (this.confinement.required && !socket) throw new Refusal("runner-unavailable");
      if (!suite.repositoryId) throw new Refusal("repository-required");
      const repository = getRepository(this.db, suite.repositoryId);
      if (!isAbsolute(repository.location)) throw new Refusal("repository-not-local");
      // Checked again at the run's turn: a clone may have started or failed since it was queued.
      if (!run.worktree && !repositoryReady(this.db, repository.id)) throw new Refusal("repository-not-ready");
      // One checkout per project: a folder another project also points at could carry that project's code into this run.
      if (socket && repositoryShared(this.db, repository.id)) throw new Refusal("repository-not-allowed");
      // Before anything reads the checkout (the script pin below): the run's own update, then its install.
      if (socket && runCode(this.db, runId)) {
        const refusal = await this.updateCode(runId, repository.id, socket, controller.signal);
        if (controller.signal.aborted) return updateRunStatus(this.db, runId, "cancelled", "cancelled");
        if (refusal) throw new Refusal(refusal);
      }
      const root = run.worktree ?? repository.location;
      const cwd = resolve(root, suite.workingDir);
      const rel = relative(root, cwd);
      if (rel.startsWith("..") || isAbsolute(rel)) throw new Refusal("working-dir-outside-repository");

      // The checked-in script must still be what the suite was set up for.
      if (suite.scriptPin) {
        const file = join(cwd, "package.json");
        const raw = socket ? (await readContained(file, root, MAX_MANIFEST_BYTES))?.toString("utf8") : await readFile(file, "utf8").catch(() => null);
        const manifest = JSON.parse(raw ?? "{}");
        if (manifest.scripts?.[suite.scriptPin.script] !== suite.scriptPin.expected) throw new Refusal("project-script-changed");
      }

      // Checked before any secret is decrypted: an unreachable launcher never gets a run.
      if (socket && !(await runnerReady(socket))) throw new Refusal("runner-unavailable");
      const environment = run.environmentId ? getEnvironment(this.db, run.environmentId) : null;
      const secrets = this.vault.resolve(suite.projectId, environment?.id ?? null, suite.secretNames);
      const missing = suite.secretNames.filter((name) => !secrets.has(name));
      if (missing.length) throw new Refusal("secret-missing");

      // Credentials go only to allowed origins: every URL-valued key the suite names must point to one.
      for (const key of suite.originKeys) {
        if (!environment) throw new Refusal("environment-required");
        const value = secrets.get(key)?.value ?? suite.env[key];
        let origin: string | null = null;
        try {
          origin = new URL(value ?? "").origin;
        } catch {
          origin = null;
        }
        if (!origin || !environment.allowedOrigins.includes(origin)) throw new Refusal("origin-not-allowed");
      }

      audit(this.db, "run.start", runId, {
        projectId: suite.projectId,
        suite: suite.name,
        target: target.id,
        secrets: [...secrets.keys()].join(","),
      });

      const outcome = await executeRun({
        kind: suite.kind,
        cwd,
        args: [...target.args, ...optionArgs(suite.kind, run.options)],
        grep: run.caseFilter ? "\\b(?:" + run.caseFilter.join("|") + ")\\b" : undefined,
        env: { ...suite.env, ...(environment ? { TEST_BENCH_BASE_URL: environment.baseUrl } : {}) },
        secrets: [...secrets].map(([name, secret]) => ({ name, ...secret })),
        artifactsDir: this.artifactsDir(runId),
        scratchDir: join(this.dataDir, "tmp", runId),
        timeoutMs: suite.timeoutMinutes * 60_000,
        signal: controller.signal,
        confinement: socket ? { socket, runId, repository: root } : undefined,
        onEvent: (event: ProgressEvent) => {
          const progress = this.active!.progress;
          if (event.total !== undefined && event.total !== null) progress.total = event.total;
          if (event.code === "test-started") progress.currentCaseId = event.caseId ?? null;
          if (event.code === "test-finished" && !event.retrying) {
            progress.completed = event.completed ?? progress.completed + 1;
            // Counts for the run bar's "passing so far"; a pass after a retry is flaky.
            if (event.status === "passed") progress[event.attempt ? "flaky" : "passed"]++;
            else if (event.status === "failed") progress.failed++;
          }
          appendEvent(this.db, runId, seq++, event);
        },
      });
      secrets.clear();
      saveResults(this.db, runId, outcome.results);
      updateRunStatus(this.db, runId, outcome.status, outcome.errorCode);
    } catch (error) {
      updateRunStatus(this.db, runId, "error", error instanceof Refusal ? error.message : "runner-failed");
    }
  }

  /**
   * The update in a run's turn (ADR 0008), then the install when a lockfile changed; nothing else takes the slot in
   * between. A failed update lets the run go on with the last good commit and the warning, except when the launcher
   * is down (the run's refusal code is returned). The 10-minute limit is the update's own, outside the suite's.
   */
  private async updateCode(runId: string, repositoryId: string, socket: string, signal: AbortSignal): Promise<string | null> {
    const code = (phase: "updating" | "installing" | "ready", commit: string | null = null, updateReason: string | null = null, dependenciesReason: string | null = null) =>
      setRunCode(this.db, runId, { phase, commit, updateReason, dependenciesReason });
    const job: Job = {
      db: this.db,
      vault: this.vault,
      dataDir: this.dataDir,
      socket,
      timeoutMs: JOB_TIMEOUT_MS,
      user: "",
      repositoryId,
      signal,
      gitHosts: this.confinement.gitHosts ?? [],
      trigger: "run",
      runId,
    };
    this.updating = repositoryId;
    try {
      code("updating");
      const updated = await updateJob(job);
      // Disconnected since the run was queued: no update, nothing to show.
      if (!updated) {
        setRunCode(this.db, runId, null);
        return null;
      }
      if (abortedBeforeInstall(job, updated)) return null;
      // As without a connection: the run ends runner-unavailable, with no warning.
      if (updated.reason === "runner-unavailable") {
        code("ready");
        return "runner-unavailable";
      }
      if (updated.lockfileChanged) {
        code("installing");
        await installJob(job, updated.notes);
        if (signal.aborted) return null;
      }
      const git = getRepositoryGit(this.db, repositoryId);
      code("ready", git?.commit?.slice(0, 12) ?? null, updated.reason, git?.dependencies === "failed" ? (git.dependenciesReason ?? "install-failed") : null);
      return null;
    } finally {
      this.updating = null;
    }
  }

  /** The hosted launcher's socket (`--run-socket`); repository jobs and the presence check go through it. */
  get socket(): string | undefined {
    return this.confinement.socket;
  }

  /** Runs execute in containers through the launcher (ADR 0005); files they wrote are then read only through readContained. */
  get confined(): boolean {
    return Boolean(this.confinement.socket);
  }

  artifactsDir(runId: string) {
    return join(this.dataDir, "artifacts", runId);
  }

  /** PNG files the run left behind, by position; the browser asks for an index, never a path. */
  async images(runId: string): Promise<Array<{ index: number; name: string; size: number; path: string }>> {
    const run = getRun(this.db, runId);
    // Hosted: only once the run is over, as while it runs its code could still swap a listed file for a link.
    if (this.confined && (run.status === "queued" || run.status === "running" || this.active?.runId === runId)) return [];
    const root = this.artifactsDir(runId);
    const files = await readdir(root, { recursive: true }).catch(() => [] as string[]);
    const images = [];
    for (const name of files.filter((file) => file.toLowerCase().endsWith(".png")).sort().slice(0, 500)) {
      const path = join(root, name);
      // lstat: a symlinked x.png is not a regular file, so a test cannot point the images endpoint at any readable file.
      const info = await lstat(path).catch(() => null);
      if (info?.isFile() && path.startsWith(root + sep)) images.push({ name: name.replaceAll("\\", "/"), size: info.size, path });
    }
    return images.map((image, index) => ({ index, ...image }));
  }
}
