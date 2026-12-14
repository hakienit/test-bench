import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type Actor,
  appendEvent,
  audit,
  auditSetup,
  autoSetupEnabled,
  caseAtRunStart,
  clearRepositorySetup,
  cloneView,
  createRun,
  currentActor,
  type Db,
  type Environment,
  getEnvironment,
  getRepository,
  getRepositoryClone,
  getRepositoryGit,
  getRepositorySetup,
  gitReady,
  getRun,
  getSuite,
  InputError,
  listResults,
  markGitInterrupted,
  markSetupsInterrupted,
  notifyRun,
  repositoryShared,
  type Run,
  runCode,
  type RunOptions,
  runOptions,
  type RunMetrics,
  type RunRecord,
  saveResults,
  saveRunMetrics,
  scheduleConfirmation,
  setRunCode,
  setRunRecord,
  type SetupProgress,
  type SetupState,
  type SetupTrigger,
  transaction,
  updateRunStatus,
  withActor,
  writeRepositorySetup,
} from "@test-bench/core";
import { executeRun, type ProgressEvent, readContained, redactor, runnerReady, urlSecretForms } from "@test-bench/runners";
import type { Vault } from "@test-bench/vault";
import { listPng, registerRun } from "./artifacts.ts";
import { HttpError } from "./http.ts";
import { movedLockfile, type SetupInput, setupJob } from "./local-setup.ts";
import { localUpdateJob } from "./local-update.ts";
import { abortedBeforeInstall, installJob, JOB_TIMEOUT_MS, type Job, updateJob } from "./repositories.ts";
import { notFoundKeys, testCommitOf } from "./run-record.ts";

export const MAX_QUEUE = 20;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

interface Active {
  runId: string;
  /** The suite's repository at enqueue: a setup of it waits until this run's turn ended (TB-095). */
  repositoryId: string | null;
  controller: AbortController;
  progress: { completed: number; total: number | null; currentCaseId: string | null; passed: number; failed: number; flaky: number };
  /** Playwright runs (ADR 0045), in memory only: never in run_events, the database or on disk; it goes with the active run. */
  live: Live | null;
}

export interface LiveStep {
  id: number;
  caseId: string;
  attempt: number;
  kind: "pw:api" | "expect" | "step";
  title: string;
  state: "running" | "passed" | "failed";
  durationMs: number | null;
}

/** waiting: no frame yet; live: a frame exists; unavailable: Playwright older than 1.59; headed: the browser window is the view. */
interface Live {
  picture: "waiting" | "live" | "unavailable" | "headed";
  frame: { jpeg: Buffer; at: string; caseId: string | null } | null;
  /** The latest 200 steps of one test attempt, oldest first. */
  steps: LiveStep[];
}

const MAX_LIVE_STEPS = 200;

/** A step line (sanitized and redacted by executeRun) into the ring: another test or attempt starts it afresh; an end updates its begin. */
export function liveStep(steps: LiveStep[], event: ProgressEvent): LiveStep[] {
  const { caseId, attempt, stepId, kind, title } = event;
  if (!caseId || !attempt || !stepId || !kind || !title) return steps;
  const ring = steps[0] && (steps[0].caseId !== caseId || steps[0].attempt !== attempt) ? [] : steps;
  if (event.state === "end") {
    const begun = ring.find((step) => step.id === stepId);
    // An end whose begin left the ring (or never came) is not shown.
    if (begun) Object.assign(begun, { state: event.failed ? "failed" : "passed", durationMs: event.durationMs ?? null });
    return ring;
  }
  ring.push({ id: stepId, caseId, attempt, kind, title, state: "running", durationMs: null });
  if (ring.length > MAX_LIVE_STEPS) ring.shift();
  return ring;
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

/** The environment as a run records it (ADR 0036): kept when the environment is renamed or deleted later. */
const snapshot = (environment: Environment | null): RunRecord["environment"] =>
  environment && { id: environment.id, name: environment.name, baseUrl: environment.baseUrl, production: environment.production };

/** A hosted repository's clone, adopt or install sequence (TB-003); `dropped` records why it never ran. */
interface RepositoryJob {
  repositoryId: string;
  work: (signal: AbortSignal) => Promise<void>;
  dropped: () => void;
  /** Who queued it; the job runs as them, never as whatever ended before it (ADR 0056). */
  actor: Actor;
}

/** Local work of one repository (TB-042, TB-043, TB-095): a clone, an update or a setup, one at a time in arrival order. */
interface LocalWork {
  kind: "clone" | "update" | "setup";
  controller: AbortController;
  progress: string | null;
  /** Set while a setup runs in this entry: its own, or the one after a clone or an update (TB-095). In memory only. */
  setup: { progress: SetupProgress } | null;
  work: (signal: AbortSignal, progress: (text: string) => void) => Promise<void>;
  started: boolean;
  done: Promise<void>;
  finish: () => void;
  actor: Actor;
}

/**
 * False when a connected repository's code is not on the VM yet, or a local clone (TB-042) never ended with a commit
 * or clones right now: while it clones, its cleanup may remove the folder under a run. An update's outcome, whatever
 * it is, leaves the clone ready (TB-043). True for every other repository.
 */
function repositoryReady(db: Db, repositoryId: string | null): boolean {
  const git = repositoryId ? getRepositoryGit(db, repositoryId) : null;
  const clone = repositoryId ? getRepositoryClone(db, repositoryId) : null;
  return (!git || gitReady(git)) && (!clone || (clone.commit !== null && clone.state !== "cloning"));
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
  /**
   * `repositoryId`: the suite's repository at enqueue; `actor`: who queued it (ADR 0056); `scheduled`: queued by the Scheduler
   * (TB-078); `secretNames`: an authoring job's verify, its environment's test-account secrets beside the suite's (TB-054b).
   */
  private queue: Array<{ runId: string; repositoryId: string | null; actor: Actor; scheduled?: true; secretNames?: string[] }> = [];
  private idle: Promise<void> = Promise.resolve();
  private jobs: RepositoryJob[] = [];
  private lastTurn: "job" | "run" | null = null;
  private activeJob: { repositoryId: string; controller: AbortController } | null = null;
  /** The repository whose code the active run is updating or installing (TB-004): busy like a lane job. */
  private updating: string | null = null;
  /**
   * Local git work (TB-042, TB-043): beside runs, not in the slot; per repository a queue whose first entry runs; a
   * clone's progress in memory only.
   */
  private local = new Map<string, LocalWork[]>();
  /** Fast-forward merges running now (one per repository at most): a stop never cuts one off, so the shell waits for it (TB-044). */
  private merges = 0;
  private readonly confinement: { socket?: string; required?: boolean; gitHosts?: readonly string[]; sshAuthSock?: string };
  /** The update of a local clone (TB-043); tests put a stand-in here. */
  localUpdate = (repositoryId: string, signal: AbortSignal): Promise<{ from: string; to: string; lockfileChanged?: boolean } | void> =>
    localUpdateJob({ db: this.db, repositoryId, sshAuthSock: this.confinement.sshAuthSock, merging: (on) => (this.merges += on ? 1 : -1) }, signal);
  /** The setup of a local repository (TB-095); tests put a stand-in here. */
  localSetup = (input: SetupInput, signal: AbortSignal, progress: (value: SetupProgress) => void) => setupJob(input, signal, progress);

  /**
   * `socket`: the hosted launcher's (`--run-socket`, ADR 0005); every run executes in its own container.
   * `required` (hosted): without a usable launcher, runs end `runner-unavailable` and nothing runs here.
   * `gitHosts` (hosted, `--git-hosts`): the hosts a run's own update may send a GitLab token to.
   * `sshAuthSock` (local, `--ssh-auth-sock`): the agent socket for the git children of a clone's update only, never a suite.
   */
  constructor(
    db: Db,
    vault: Vault,
    dataDir: string,
    confinement: { socket?: string; required?: boolean; gitHosts?: readonly string[]; sshAuthSock?: string } = {},
  ) {
    this.db = db;
    this.vault = vault;
    this.dataDir = dataDir;
    this.confinement = confinement;
    const cut = db.prepare("UPDATE runs SET status = 'error', error_code = 'server-restarted', finished_at = ? WHERE status = 'running' RETURNING id").all(
      new Date().toISOString(),
    ) as Array<{ id: string }>;
    for (const { id } of cut) notifyRun(db, id);
    db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'server-restarted' WHERE status = 'queued'").run();
    markGitInterrupted(db);
    // Setups cut off by a stop (TB-095): never retried, nothing deleted.
    for (const id of markSetupsInterrupted(db)) auditSetup(db, id, "interrupted");
  }

  progress(runId: string) {
    return this.active?.runId === runId ? this.active.progress : null;
  }

  /** The active Playwright run's live view (ADR 0045); null for any other run. */
  live(runId: string) {
    const live = this.active?.runId === runId ? this.active.live : null;
    return live && { picture: live.picture, frameAt: live.frame?.at ?? null, frameCaseId: live.frame?.caseId ?? null, steps: live.steps.map((step) => ({ ...step })) };
  }

  /** The active run's latest frame, a checked JPEG; null when there is none (not running, headed, not Playwright, none yet). */
  frame(runId: string): Buffer | null {
    return (this.active?.runId === runId && this.active.live?.frame?.jpeg) || null;
  }

  queued(): string[] {
    return this.queue.map((entry) => entry.runId);
  }

  /** The active run, then the queued ones in order: everything a shutdown would cancel. */
  pending(): string[] {
    return [...(this.active ? [this.active.runId] : []), ...this.queued()];
  }

  /** Local clones, updates and setups, running or queued (TB-044, TB-095): what the desktop shell names before a quit. */
  localGit(): number {
    let count = 0;
    for (const queue of this.local.values()) count += queue.length;
    return count;
  }

  /** True while a fast-forward merge runs; a stop waits for it (ADR 0022). */
  merging(): boolean {
    return this.merges > 0;
  }

  /** Resolves when no run, repository job or local git work is active and every queue is empty (tests and shutdown). */
  async whenIdle(): Promise<void> {
    while (this.active || this.queue.length || this.activeJob || this.jobs.length || this.local.size)
      await Promise.all([this.idle, ...[...this.local.values()].flat().map((entry) => entry.done)]);
  }

  /** True while a job of this repository waits or runs, a run updates its code, or local git work of it waits or runs. */
  repositoryBusy(repositoryId: string): boolean {
    return (
      this.updating === repositoryId ||
      this.activeJob?.repositoryId === repositoryId ||
      this.jobs.some((job) => job.repositoryId === repositoryId) ||
      this.local.has(repositoryId)
    );
  }

  /**
   * Starts a local clone (TB-042) at once, beside runs. `work` records its own outcome; it gets the abort reason
   * "cancelled" (cancelClone) or "interrupted" (stop).
   */
  startClone(repositoryId: string, work: LocalWork["work"]): void {
    if (this.repositoryBusy(repositoryId)) throw new HttpError(409, "repository-busy");
    this.queueLocal(repositoryId, "clone", async (signal, progress) => {
      await work(signal, progress);
      // TB-095: in the same entry, once the clone wrote `cloned`; nothing else slips in between.
      if (!signal.aborted && getRepositoryClone(this.db, repositoryId)?.state === "cloned" && autoSetupEnabled(this.db))
        await this.setupIn(repositoryId, false, "clone", signal);
    });
  }

  /** False when no clone of the repository runs (the setup after it is cancelled by cancelSetup). */
  cancelClone(repositoryId: string): boolean {
    const head = this.local.get(repositoryId)?.[0];
    if (head?.kind !== "clone" || head.setup) return false;
    head.controller.abort("cancelled");
    return true;
  }

  cloneProgress(repositoryId: string): string | null {
    const head = this.local.get(repositoryId)?.[0];
    return head?.kind === "clone" ? head.progress : null;
  }

  /**
   * Queues a setup (TB-095, "Set up") behind nothing: refused while any local work of the repository waits or runs, a
   * run of it is in its turn, or a job of the lane holds it. An AI write job is checked by the route.
   */
  startSetup(repositoryId: string, scripts: boolean, trigger: SetupTrigger = "manual"): void {
    if (this.repositoryBusy(repositoryId) || this.active?.repositoryId === repositoryId) throw new HttpError(409, "repository-busy");
    this.queueLocal(repositoryId, "setup", async (signal) => void (await this.setupIn(repositoryId, scripts, trigger, signal)));
  }

  /** False when no setup of the repository runs; the job ends `cancelled` once its process group is gone. */
  cancelSetup(repositoryId: string): boolean {
    const head = this.local.get(repositoryId)?.[0];
    if (!head?.setup) return false;
    head.controller.abort("cancelled");
    return true;
  }

  setupProgress(repositoryId: string): SetupProgress {
    return this.local.get(repositoryId)?.[0]?.setup?.progress ?? null;
  }

  /** Runs a setup inside the repository's running entry (always the head of its queue). */
  private async setupIn(repositoryId: string, scripts: boolean, trigger: SetupTrigger, signal: AbortSignal): Promise<SetupState> {
    const entry = this.local.get(repositoryId)?.[0];
    const holder = { progress: null as SetupProgress };
    if (entry) entry.setup = holder;
    try {
      return await this.localSetup({ db: this.db, vault: this.vault, repositoryId, scripts, trigger }, signal, (value) => (holder.progress = value));
    } finally {
      if (entry) entry.setup = null;
    }
  }

  /**
   * Queues the update of a local clone (TB-043) behind any local work of the repository; resolves when it ended, never
   * rejects. An abort of `signal` aborts it (reason "cancelled"); one still queued is dropped, nothing written. A
   * fast-forward across a root lockfile change sets the repository up in the same entry while the switch is on
   * (TB-095): `onSetup` is called as it starts (a run's own update), and the setup's end state is the result.
   */
  updateClone(repositoryId: string, signal?: AbortSignal, onSetup?: () => void): Promise<SetupState | null> {
    if (signal?.aborted) return Promise.resolve(null);
    let setup: SetupState | null = null;
    const entry = this.queueLocal(repositoryId, "update", async (inner) => {
      const moved = await this.localUpdate(repositoryId, inner);
      if (!moved) return;
      const trigger = onSetup ? "run" : "update";
      // The real update compared the commits before it wrote its outcome: no await between it and the setup's start.
      const changed = !inner.aborted && (moved.lockfileChanged ?? (await movedLockfile(this.db, repositoryId, moved, inner)));
      if (inner.aborted) {
        if (moved.lockfileChanged !== false) setup = this.setupCutOff(repositoryId, inner.reason, trigger);
        return;
      }
      if (!changed) return;
      if (!autoSetupEnabled(this.db)) return void this.setupCutOff(repositoryId, "switch-off", trigger);
      onSetup?.();
      setup = await this.setupIn(repositoryId, false, trigger, inner);
    });
    const forward = () => entry.controller.abort("cancelled");
    signal?.addEventListener("abort", forward, { once: true });
    return entry.done.finally(() => signal?.removeEventListener("abort", forward)).then(() => setup);
  }

  /**
   * HEAD moved across a lockfile change (or one not known) and no setup followed: a recorded setup no longer matches
   * node_modules. A cancel ends it `cancelled`, a stop `failed: interrupted`; with automatic setup off the row goes
   * (`none`, "Not set up; automatic setup is off"). A repository never set up stays `none`. Never `installed`.
   */
  private setupCutOff(repositoryId: string, reason: unknown, trigger: SetupTrigger): SetupState | null {
    if (!getRepositorySetup(this.db, repositoryId)) return null;
    if (reason === "switch-off") {
      transaction(this.db, () => {
        clearRepositorySetup(this.db, repositoryId);
        auditSetup(this.db, repositoryId, "none", { trigger, scripts: false });
      });
      return null;
    }
    const end = reason === "interrupted" ? { state: "failed" as const, reason: "interrupted" } : { state: "cancelled" as const, reason: null };
    transaction(this.db, () => {
      writeRepositorySetup(this.db, repositoryId, end);
      auditSetup(this.db, repositoryId, end.reason ?? end.state, { trigger, scripts: false });
    });
    return end.state;
  }

  /** Resolves once the repository's local queue is empty, or at once when `signal` aborts (it cancels nothing). */
  private async whenLocalIdle(repositoryId: string, signal: AbortSignal): Promise<void> {
    const aborted = new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    while (this.local.has(repositoryId) && !signal.aborted) await Promise.race([Promise.all(this.local.get(repositoryId)!.map((entry) => entry.done)), aborted]);
  }

  private queueLocal(repositoryId: string, kind: LocalWork["kind"], work: LocalWork["work"]): LocalWork {
    const entry: LocalWork = { kind, controller: new AbortController(), progress: null, setup: null, work, started: false, done: Promise.resolve(), finish: () => {}, actor: currentActor() };
    entry.done = new Promise((done) => (entry.finish = done));
    // Aborted while it waits: it never runs.
    entry.controller.signal.addEventListener("abort", () => entry.started || this.endLocal(repositoryId, entry), { once: true });
    this.local.set(repositoryId, [...(this.local.get(repositoryId) ?? []), entry]);
    this.nextLocal(repositoryId);
    return entry;
  }

  private nextLocal(repositoryId: string) {
    const head = this.local.get(repositoryId)?.[0];
    if (!head || head.started) return;
    head.started = true;
    // The work records its own outcome; a throw must not stall the repository's queue.
    // Started from whatever ended before it: run as the one who queued it.
    void withActor(head.actor, () => head.work(head.controller.signal, (text) => (head.progress = text)))
      .catch(() => {})
      .finally(() => this.endLocal(repositoryId, head));
  }

  private endLocal(repositoryId: string, entry: LocalWork) {
    const rest = (this.local.get(repositoryId) ?? []).filter((item) => item !== entry);
    if (rest.length) this.local.set(repositoryId, rest);
    else this.local.delete(repositoryId);
    entry.finish();
    this.nextLocal(repositoryId);
  }

  /**
   * Queues a repository job; at most one per repository. When the slot is free the job starts before this returns,
   * so `work` can mark its state synchronously.
   */
  enqueueRepositoryJob(repositoryId: string, work: RepositoryJob["work"], dropped: RepositoryJob["dropped"]) {
    if (this.repositoryBusy(repositoryId)) throw new HttpError(409, "repository-busy");
    this.jobs.push({ repositoryId, work, dropped, actor: currentActor() });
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
    options?: { workers?: unknown; retries?: unknown; headed?: unknown };
    /** A person's explicit yes to a run on a production environment: that environment's id (ADR 0034); never enough for an AI run. */
    confirmProduction?: string;
    /** Queued by the Scheduler (TB-078, ADR 0065): `run.start` says so, and a production run re-checks the stored confirmation at its turn. */
    scheduled?: true;
    /** An authoring job's verify (TB-054b criterion 69): more secrets, `env` secrets of the run's own environment only. */
    secretNames?: string[];
  }): Run {
    const suite = getSuite(this.db, input.suiteId);
    const target = suite.targets.find((item) => item.id === (input.target ?? suite.targets[0]!.id));
    if (!target) throw new InputError("target", "invalid");
    const environmentId = input.environmentId === undefined ? suite.environmentId : input.environmentId;
    const environment = environmentId ? getEnvironment(this.db, environmentId) : null;
    if (environment && environment.projectId !== suite.projectId) throw new InputError("environmentId", "invalid");
    // ADR 0034, every run kind: an AI run (only AgentManager sets a worktree) never reaches production, confirmed or not.
    if (environment?.production && input.worktree) throw new HttpError(409, "production-blocked-for-ai");
    if (environment?.production && input.confirmProduction !== environment.id) throw new HttpError(409, "production-confirmation-required");
    const options = runOptions(input.options ?? {});
    // A visible browser opens on the computer that runs the tests: never a hosted instance's launcher or VM.
    if (options.headed && (this.confinement.socket || this.confinement.required)) throw new InputError("headed", "headed-not-available");
    // Other kinds ignore it, so one start can cover mixed suites.
    if (suite.kind !== "playwright") delete options.headed;
    if (this.queue.length >= MAX_QUEUE) throw new InputError("queue", "queue-full");
    if (!input.worktree && !repositoryReady(this.db, suite.repositoryId)) throw new HttpError(409, "repository-not-ready");
    if (input.worktree && !resolve(input.worktree).startsWith(join(this.dataDir, "worktrees") + sep))
      throw new InputError("worktree", "invalid");
    const run = transaction(this.db, () => {
      const created = createRun(this.db, {
        projectId: suite.projectId,
        suiteId: suite.id,
        label: input.label ?? suite.name + (suite.targets.length > 1 ? " · " + target.label : "") + (input.caseFilter ? " · rerun" : "") + (input.scheduled ? " · scheduled" : ""),
        worktree: input.worktree ?? null,
        target: target.id,
        environmentId,
        caseFilter: input.caseFilter ?? null,
        rerunOf: input.rerunOf ?? null,
        options,
        // The environment at queue time tells the turn's guard whether production was confirmed.
        record: { environment: snapshot(environment), appVersion: null, testCommit: null, notFound: [] },
      });
      // Hosted, on a GitLab-connected repository: the run updates its code in its turn (TB-004, ADR 0008).
      if (this.confinement.socket && !input.worktree && suite.repositoryId && getRepositoryGit(this.db, suite.repositoryId))
        setRunCode(this.db, created.id, { phase: "waiting", commit: null, updateReason: null, dependenciesReason: null });
      return created;
    });
    this.queue.push({
      runId: run.id,
      repositoryId: suite.repositoryId,
      actor: currentActor(),
      ...(input.scheduled ? { scheduled: true as const } : {}),
      ...(input.secretNames?.length ? { secretNames: input.secretNames } : {}),
    });
    this.pump();
    return run;
  }

  /** A run of chosen cases only (Draft 1 "Run this case"); their title IDs become one Playwright --grep. */
  runCases(input: {
    suiteId: string;
    caseIds: unknown;
    target?: string;
    environmentId?: string | null;
    options?: { workers?: unknown; retries?: unknown; headed?: unknown };
    confirmProduction?: string;
  }): Run {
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
      confirmProduction: input.confirmProduction,
      label: suite.name + " · " + (unique.length === 1 ? unique[0] : unique.length + " cases"),
    });
  }

  /** A new run of only the failed cases; their title IDs become one Playwright --grep. */
  rerunFailed(runId: string, input: { confirmProduction?: string } = {}): Run {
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
      confirmProduction: input.confirmProduction,
    });
  }

  /** Drops both queues and cancels the active run or job; resolves once its process tree has ended. */
  stop(): Promise<void> {
    for (const { runId } of this.queue) updateRunStatus(this.db, runId, "cancelled", "server-stopped");
    this.queue = [];
    for (const job of this.jobs) job.dropped();
    this.jobs = [];
    for (const entry of [...this.local.values()].flat()) entry.controller.abort("interrupted");
    this.active?.controller.abort();
    this.activeJob?.controller.abort();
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
      // The job records its own failures; a throw here must not stall the slot. pump() runs in the context of whatever
      // ended before, so each job and run starts as the one who queued it (ADR 0056).
      this.idle = withActor(job.actor, () => job.work(controller.signal)).catch(() => {}).finally(() => {
        this.activeJob = null;
        this.pump();
      });
      return;
    }
    if (next < 0) return;
    const { runId, repositoryId, actor, scheduled, secretNames } = this.queue.splice(next, 1)[0]!;
    this.lastTurn = "run";
    const controller = new AbortController();
    this.active = { runId, repositoryId, controller, progress: { completed: 0, total: null, currentCaseId: null, passed: 0, failed: 0, flaky: 0 }, live: null };
    this.idle = withActor(actor, () => this.execute(runId, controller, scheduled === true, secretNames ?? [])).finally(() => {
      this.active = null;
      this.pump();
    });
  }

  private async execute(runId: string, controller: AbortController, scheduled = false, extraSecrets: string[] = []) {
    let seq = 0;
    try {
      updateRunStatus(this.db, runId, "running");
      const run = getRun(this.db, runId);
      // ADR 0034, again at the run's turn and before anything else: the environment may be gone or production now.
      const record: RunRecord = run.record ?? { environment: null, appVersion: null, testCommit: null, notFound: [] };
      // Read again after the run's own update and install (they take minutes), right before the run starts.
      const turnEnvironment = () => {
        const environmentId = getRun(this.db, runId).environmentId;
        const current = environmentId ? getEnvironment(this.db, environmentId) : null;
        if (record.environment && !current) throw new Refusal("environment-missing");
        if (current?.production && run.worktree) throw new Refusal("production-blocked-for-ai");
        if (current?.production && !record.environment?.production) throw new Refusal("production-confirmation-required");
        // TB-078 (ADR 0065): nobody confirmed this run; the stored confirmation must still hold now.
        if (current?.production && scheduled && scheduleConfirmation(this.db, run.suiteId!) !== current.id) throw new Refusal("production-confirmation-required");
        return current;
      };
      let environment = turnEnvironment();
      record.environment = snapshot(environment);
      const keep = () => setRunRecord(this.db, runId, record);
      keep();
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
      // Local, a clone made by Test Bench (TB-043): its update first; the run then goes on with what is on disk, whatever
      // the outcome, and its code records it. The agent socket goes to the update's git children only, never further.
      // A lockfile change it fast-forwarded across sets the repository up in the same turn (TB-095): phase `installing`,
      // and the run goes on whatever the setup's outcome, with its reason in `dependenciesReason`.
      if (!socket && !run.worktree && getRepositoryClone(this.db, repository.id)) {
        const cloneCode = (phase: "installing" | "ready", dependenciesReason: string | null) => {
          const clone = getRepositoryClone(this.db, repository.id);
          setRunCode(
            this.db,
            runId,
            clone && {
              phase,
              commit: clone.commit?.slice(0, 12) ?? null,
              updateReason: clone.state === "up-to-date" ? null : (clone.reason ?? "update-failed"),
              dependenciesReason,
              local: { host: cloneView(clone, null).host, branch: clone.checkedOutBranch, defaultBranch: repository.defaultBranch },
            },
          );
        };
        setRunCode(this.db, runId, { phase: "updating", commit: null, updateReason: null, dependenciesReason: null });
        const setup = await this.updateClone(repository.id, controller.signal, () => cloneCode("installing", null));
        if (controller.signal.aborted) return updateRunStatus(this.db, runId, "cancelled", "cancelled");
        cloneCode("ready", setup && setup !== "installed" ? (getRepositorySetup(this.db, repository.id)?.reason ?? setup) : null);
      } else if (!socket && !run.worktree && this.local.has(repository.id)) {
        // A folder the user typed (TB-095): a setup of it runs or waits; the run starts on what it leaves.
        setRunCode(this.db, runId, { phase: "installing", commit: null, updateReason: null, dependenciesReason: null });
        await this.whenLocalIdle(repository.id, controller.signal);
        if (controller.signal.aborted) return updateRunStatus(this.db, runId, "cancelled", "cancelled");
        setRunCode(this.db, runId, null);
      }
      const root = run.worktree ?? repository.location;
      const cwd = resolve(root, suite.workingDir);
      const rel = relative(root, cwd);
      if (rel.startsWith("..") || isAbsolute(rel)) throw new Refusal("working-dir-outside-repository");
      // An AI verification folder is a plain checkout: git there would walk up to whatever repository holds the data directory.
      record.testCommit = run.worktree ? "unknown" : await testCommitOf({ db: this.db, confined: Boolean(socket), repositoryId: repository.id, root, runCode: runCode(this.db, runId), signal: controller.signal });
      keep();

      // The checked-in script must still be what the suite was set up for.
      if (suite.scriptPin) {
        const file = join(cwd, "package.json");
        const raw = socket ? (await readContained(file, root, MAX_MANIFEST_BYTES))?.toString("utf8") : await readFile(file, "utf8").catch(() => null);
        const manifest = JSON.parse(raw ?? "{}");
        if (manifest.scripts?.[suite.scriptPin.script] !== suite.scriptPin.expected) throw new Refusal("project-script-changed");
      }

      // Checked before any secret is decrypted: an unreachable launcher never gets a run.
      if (socket && !(await runnerReady(socket))) throw new Refusal("runner-unavailable");
      // The last await before the run starts: the environment may have turned production during the update or install.
      environment = turnEnvironment();
      record.environment = snapshot(environment);
      // The extra names must be the environment's own: resolve would fall back to a project-wide secret of that name.
      if (extraSecrets.length) {
        const own = new Set(this.vault.list(suite.projectId).flatMap((secret) => (environment && secret.environmentId === environment.id && secret.kind === "env" ? [secret.name] : [])));
        if (!extraSecrets.every((name) => own.has(name))) throw new Refusal("secret-missing");
      }
      const names = [...new Set([...suite.secretNames, ...extraSecrets])];
      const secrets = this.vault.resolve(suite.projectId, environment?.id ?? null, names);
      const missing = names.filter((name) => !secrets.has(name));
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
        ...(environment?.production ? { production: true } : {}),
        ...(scheduled ? { scheduled: true } : {}),
      });
      // Read by the run's own Playwright process before its tests (ADR 0035), only from an allowed origin.
      const versionUrl = environment?.versionUrl && environment.allowedOrigins.includes(new URL(environment.versionUrl).origin) ? environment.versionUrl : null;
      const headed = suite.kind === "playwright" && run.options.headed === true;
      const live: Live | null = suite.kind === "playwright" ? { picture: headed ? "headed" : "waiting", frame: null, steps: [] } : null;
      this.active!.live = live;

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
        environment: suite.kind === "playwright" && environment ? { name: environment.name, baseUrl: environment.baseUrl, versionUrl } : undefined,
        headed,
        onFrame: (frame) => {
          if (!live || headed) return;
          live.frame = { jpeg: frame.jpeg, at: new Date().toISOString(), caseId: frame.caseId };
          live.picture = "live";
        },
        onEvent: (event: ProgressEvent) => {
          // Live lines stay in memory: run_events keeps its 1000 entries for test-level events.
          if (event.code === "step") {
            if (live) live.steps = liveStep(live.steps, event);
            return;
          }
          if (event.code === "live-picture") {
            if (live && !headed) live.picture = "unavailable";
            return;
          }
          // The record's lines, not progress: neither goes to run_events.
          if (event.code === "app-version") {
            record.appVersion = event.unknown ? "unknown" : { version: event.version ?? null, commit: event.commit ?? null };
            return keep();
          }
          if (event.code === "config-invalid") return;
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
      // The values the run's files are redacted with (TB-069), kept only until they are registered.
      const values = [...secrets.values()].map((secret) => secret.value);
      secrets.clear();
      if (suite.kind === "playwright" && outcome.errorCode !== "config-invalid" && record.appVersion === null) record.appVersion = versionUrl ? "unknown" : "not-exposed";
      record.notFound = notFoundKeys(run.caseFilter, outcome.results);
      keep();
      // Every requested key matched nothing: the run says so instead of "runner-failed" (Playwright found no test).
      const none = run.caseFilter !== null && !outcome.results.length && (outcome.status === "passed" || outcome.errorCode === "runner-failed");
      // Case key and its version at run start (ADR 0036), looked up once per case ID.
      const known = new Map<string, ReturnType<typeof caseAtRunStart>>();
      const results = outcome.results.map((result) => {
        if (!known.has(result.caseId)) known.set(result.caseId, caseAtRunStart(this.db, run.projectId, result.caseId, run.startedAt));
        return { ...result, ...known.get(result.caseId)!, steps: result.steps ?? null };
      });
      // Metrics only for a Lighthouse run that ran (TB-077); checked before any secret is read, so other runs read none.
      let metrics: RunMetrics | null = null;
      if (suite.kind === "lighthouse" && !none && (outcome.status === "passed" || outcome.status === "failed") && outcome.metrics?.rows.length) {
        try {
          metrics = this.redactUrls(suite.projectId, environment?.id ?? null, outcome.metrics);
        } catch {
          // Metrics never fail a run: the run is saved without them.
          process.stderr.write(`runner: metrics-failed ${runId}\n`);
        }
      }
      // One commit for both, so a gate read never sees results without metrics; a metrics failure rolls back only its savepoint.
      transaction(this.db, () => {
        saveResults(this.db, runId, results);
        if (metrics) saveRunMetrics(this.db, runId, suite.id, metrics);
      });
      // Before the final status, so a hosted list stays empty until the files are registered; never changes the outcome.
      await registerRun({ db: this.db, dataDir: this.dataDir }, runId, outcome, values).catch(() => process.stderr.write(`runner: evidence-failed ${runId}\n`));
      updateRunStatus(this.db, runId, none ? "error" : outcome.status, none ? "no-matching-tests" : outcome.errorCode);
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

  /**
   * The metric URLs with every project- and environment-scope secret value `[redacted]` (ADR 0061, the manual browser's
   * rule). Each scope is resolved on its own, so a project value the environment overrides is found too; at most two
   * `secret.resolve` audit rows. The values live only in this call.
   */
  private redactUrls(projectId: string, environmentId: string | null, metrics: RunMetrics): RunMetrics {
    const secrets = this.vault.list(projectId);
    const values: string[] = [];
    for (const scope of environmentId ? [null, environmentId] : [null]) {
      const names = [...new Set(secrets.filter((secret) => secret.environmentId === scope).map((secret) => secret.name))];
      if (names.length) for (const secret of this.vault.resolve(projectId, scope, names).values()) values.push(secret.value);
    }
    const redact = redactor(values.flatMap(urlSecretForms), "[redacted]");
    values.length = 0;
    return { truncated: metrics.truncated, rows: metrics.rows.map((row) => ({ ...row, url: redact(row.url) })) };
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

  /** PNG files a run left behind, for the legacy scan of evidence (artifacts.ts); no route serves them. */
  async images(runId: string): Promise<Array<{ index: number; name: string; size: number; path: string }>> {
    const run = getRun(this.db, runId);
    // Hosted: only once the run is over, as while it runs its code could still swap a listed file for a link.
    if (this.confined && (run.status === "queued" || run.status === "running" || this.active?.runId === runId)) return [];
    const root = this.artifactsDir(runId);
    const images = [];
    for (const name of await listPng(root)) {
      const path = join(root, name);
      // lstat: a symlinked x.png is not a regular file, so a test cannot point the images endpoint at any readable file.
      const info = await lstat(path).catch(() => null);
      if (info?.isFile() && path.startsWith(root + sep)) images.push({ name: name.replaceAll("\\", "/"), size: info.size, path });
    }
    return images.map((image, index) => ({ index, ...image }));
  }
}
