import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  addJobEvent,
  type AgentJob,
  aiBudgetCeiling,
  aiEnabled,
  audit,
  codeJobsAllowed,
  compareRun,
  createCase,
  createJob,
  type Db,
  environmentKey,
  getCase,
  getJob,
  getRemote,
  getEnvironment,
  getRepository,
  DEFAULT_BRANCH_PREFIX,
  getRun,
  getSuite,
  InputError,
  listCases,
  listJobEvents,
  listRequirements,
  listResults,
  type Run,
  type Scenario,
  multilineText,
  notifyJob,
  text,
  toolIsolationAllowed,
  updateJob,
} from "@test-bench/core";
import {
  agentBranch,
  AgentError,
  assertSafeBranch,
  type AutomateCase,
  automatePrompt,
  checkCommitMessage,
  checkMergeRequestDescription,
  casesPrompt,
  checkoutTree,
  chooseProvider,
  commitWorktree,
  createWorktree,
  detectProviders,
  fixPrompt,
  forbiddenChange,
  gapsPrompt,
  GitError,
  openMergeRequest,
  type Provider,
  pushBranch,
  recordVerification,
  removeCheckout,
  removeCheckoutSync,
  removeWorktree,
  keepStagedOnly,
  revertHunks,
  runAgent,
  runEscapeProbe,
  SCENARIO_DEFINITIONS,
  type ScenarioId,
  treeDiff,
  triagePrompt,
  withTestBenchContributor,
  worktreeDiff,
} from "@test-bench/agent";
import { redactor } from "@test-bench/runners";
import type { Vault } from "@test-bench/vault";
import { AuthorFailure, authorPasses, authorStart, linkChange, REWORK_NOTE, treeLinkChange, vaultValues, verifyTarget } from "./authoring.ts";
import { probeBrowserTool } from "./browser-tool.ts";
import { Generations } from "./generation.ts";
import { HttpError } from "./http.ts";
import type { RunManager } from "./runs.ts";

const MAX_ACTIVE = 2;
/** Authoring jobs waiting for their project and a slot, instance-wide (ADR 0076 decision 1). */
const MAX_QUEUED = 10;
/** `<id8>-verify-<random>` under `<data>/worktrees`: a job's verification checkout (agent worktrees are `<id8>`). */
const VERIFY_FOLDER = /^[0-9a-f]{8}-verify-[0-9a-f]{8}$/;

/**
 * Cases for the automate prompt (and the keys of a verify run); step data goes along, under the prompt's credential rule.
 * Only the job's project's cases: a missing and another project's case answer the same code, so no ID is confirmed.
 */
function caseKeys(db: Db, projectId: string, ids: unknown): Array<AutomateCase & { id: string }> {
  if (!Array.isArray(ids) || !ids.length || ids.length > 50) throw new InputError("caseIds", "invalid");
  return ids.map((id) => {
    const found = db.prepare("SELECT project_id AS projectId FROM cases WHERE id = ?").get(String(id)) as { projectId: string } | undefined;
    if (found?.projectId !== projectId) throw new InputError("caseIds", "invalid");
    const { key, title, objective, preconditions, testData, steps, postconditions, requirementKeys, priority, id: caseId } = getCase(db, String(id));
    return { id: caseId, key, title, objective, preconditions, testData, steps, postconditions, requirementKeys, priority };
  });
}

/** The run's failed results whose case ID is one of `caseIds` (exact match), in run order: the fix-tests check and prompt. */
function failedResults(db: Db, runId: string, caseIds: string[]) {
  return db
    .prepare("SELECT case_id AS caseId, title, message FROM results WHERE run_id = ? AND status = 'failed' AND case_id IN (SELECT value FROM json_each(?)) ORDER BY seq")
    .all(runId, JSON.stringify(caseIds)) as Array<{ caseId: string; title: string; message: string | null }>;
}

/**
 * The run and chosen failures of a fix-tests start. Only a run of the job's project, and only case IDs of its failed
 * results: a missing and another project's run (or case) answer the same code, so no ID is confirmed.
 */
function fixTarget(db: Db, projectId: string, input: Record<string, unknown>): { runId: string; caseIds?: string[] } {
  const runId = input.runId;
  if (typeof runId !== "string" || !runId) throw new InputError("runId", "invalid");
  const run = db.prepare("SELECT project_id AS projectId FROM runs WHERE id = ?").get(runId) as { projectId: string } | undefined;
  if (run?.projectId !== projectId) throw new InputError("runId", "invalid");
  if (input.caseIds === undefined) return { runId };
  if (!Array.isArray(input.caseIds) || !input.caseIds.every((id) => typeof id === "string")) throw new InputError("caseIds", "invalid");
  const caseIds = [...new Set(input.caseIds as string[])];
  if (!caseIds.length || caseIds.length > 100) throw new InputError("caseIds", "invalid");
  const failed = new Set(failedResults(db, runId, caseIds).map((item) => item.caseId));
  if (!caseIds.every((id) => failed.has(id))) throw new InputError("caseIds", "invalid");
  return { runId, caseIds };
}

/**
 * Agent jobs: text jobs return proposals for a person to accept; write jobs work in their own
 * worktree, and only a person moves them on (verify, commit, push, merge request).
 */
export class AgentManager {
  private readonly db: Db;
  private readonly vault: Vault;
  private readonly runs: RunManager;
  private readonly dataDir: string;
  private readonly active = new Map<string, AbortController>();
  /** Jobs whose worktree is being changed by a person's action (revert, verify, commit, push, reject), one at a time. */
  private readonly busy = new Set<string>();
  private cached: { at: number; providers: Provider[] } | null = null;
  private verifying = false;
  /** Running provider probes; stop() aborts them and waits for them to leave (the probe ends its CLI, tool and browser). */
  private readonly probes = new Set<AbortController>();
  /** Queued authoring jobs, oldest first; a queued job holds no browser, worktree or listener. */
  private readonly queued: string[] = [];
  /** One promise per authoring job whose browser is open or opening; it settles once that browser is gone (criterion 66). */
  private readonly cleanups = new Set<Promise<void>>();
  /** Set by stop(): no queued job starts after it. */
  private stopping = false;
  /** A hosted instance (main.ts, from --public-origin): the authoring job answers code-jobs-off there (criterion 30). */
  hosted = false;
  /** Tests replace provider detection. */
  providerSource: () => Promise<Provider[]>;
  /** Document generations (TB-058b): their own start path, run as jobs of this manager. */
  readonly generations: Generations;

  constructor(db: Db, vault: Vault, runs: RunManager, dataDir: string) {
    this.db = db;
    this.vault = vault;
    this.runs = runs;
    this.dataDir = dataDir;
    this.providerSource = () => detectProviders(this.db);
    this.generations = new Generations(db, this);
    // Text jobs work in `<data>/tmp/tb-agent-*` (ADR 0040); folders left by a process that died go before any job starts.
    try {
      for (const name of readdirSync(this.scratchRoot)) if (name.startsWith("tb-agent-")) rmSync(join(this.scratchRoot, name), { recursive: true, force: true });
    } catch {
      // No tmp folder yet.
    }
    // Verification folders hold output written with a suite's secrets, and their runs ended with the old process.
    let found: string[] = [];
    try {
      found = readdirSync(join(dataDir, "worktrees"));
    } catch {
      // No worktrees yet.
    }
    // Scratch indexes of checkoutTree and worktreeDiff that a crash left behind go too.
    for (const name of found.filter((item) => VERIFY_FOLDER.test(item) || /^\.tb-(checkout|diff)-[A-Za-z0-9]{6}$/.test(item))) {
      try {
        removeCheckoutSync(join(dataDir, "worktrees", name));
      } catch {
        // Left for the next start or the job's reject; never removed through a link.
      }
    }
    // Jobs cut off by a restart cannot resume; a cut-off rework keeps the reviewed change, as a failed rework does.
    // updated_at moves too: it is part of the job's notification key and the time the job shows.
    const now = new Date().toISOString();
    const kept = db.prepare("UPDATE agent_jobs SET status = 'review', error_code = 'server-restarted', updated_at = ? WHERE status = 'running' AND worktree IS NOT NULL AND output IS NOT NULL RETURNING id").all(now);
    // A queued job never started: it ends failed too (criterion 64).
    const lost = db.prepare("UPDATE agent_jobs SET status = 'failed', error_code = 'server-restarted', updated_at = ? WHERE status IN ('running', 'queued') RETURNING id").all(now);
    for (const { id } of [...kept, ...lost] as Array<{ id: string }>) notifyJob(db, id);
  }

  /** True while an AI job of the repository runs: a setup would change node_modules under it (TB-095). */
  repositoryWriting(repositoryId: string): boolean {
    return [...this.active.keys()].some((id) => {
      try {
        return getJob(this.db, id).repositoryId === repositoryId;
      } catch {
        return false;
      }
    });
  }

  async providers(refresh = false): Promise<Provider[]> {
    if (refresh || !this.cached || Date.now() - this.cached.at > 60_000) this.cached = { at: Date.now(), providers: await this.providerSource() };
    return this.cached.providers;
  }

  async verifyProvider(id: string, model?: string) {
    // One probe at a time: each may spend up to 0.5 USD, and two would overwrite each other's verification.
    if (this.verifying) throw new InputError("ai", "agent-busy");
    this.verifying = true;
    // Aborted by stop(): no probe CLI or probe browser outlives the server.
    const controller = new AbortController();
    this.probes.add(controller);
    try {
      const provider = (await this.providers(true)).find((item) => item.id === id);
      if (!provider?.available) throw new InputError("provider", "provider-unavailable");
      // A probe that throws leaves no pass behind: an older record of this provider must not stay verified.
      // A browser-tool provider is probed through Test Bench's own tool (TB-054b); the others never call the factory.
      const browserTool = (origins: string[]) => probeBrowserTool(this.dataDir, origins);
      const result = await runEscapeProbe(provider, { model, dataDir: this.dataDir, browserTool, signal: controller.signal }).catch((error: unknown) => {
        recordVerification(this.db, provider, false);
        throw error;
      });
      recordVerification(this.db, provider, result.passed);
      audit(this.db, "isolation.verify", id, { passed: result.passed ? "yes" : result.inconclusive ? "inconclusive" : "no", version: provider.version });
      await this.providers(true);
      return result;
    } finally {
      this.probes.delete(controller);
      this.verifying = false;
    }
  }

  private worktreePath(job: AgentJob) {
    return join(this.dataDir, "worktrees", job.id.slice(0, 8));
  }

  private repository(job: AgentJob) {
    return getRepository(this.db, job.repositoryId!).location;
  }

  /**
   * A worktree whose .git file the agent changed is never used again: the job fails, and only reject is left.
   * Its verification folder goes too, unless its run is still queued or running: the run keeps the job's
   * verifyRunId, so reject waits for it, and reject or the next start removes the folder.
   */
  private async untampered<T>(job: AgentJob, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof GitError) || error.message !== "worktree-tampered") throw error;
      const runId = getJob(this.db, job.id).verifyRunId;
      // A live run keeps verifyRunId, so assertWorktreeIdle holds reject (and its folder removal) off until it ends.
      const live = runId !== null && ["queued", "running"].includes(getRun(this.db, runId).status);
      updateJob(this.db, job.id, { status: "failed", errorCode: "worktree-tampered", verifyRunId: live ? runId : null });
      addJobEvent(this.db, job.id, "failed", { code: "worktree-tampered" });
      if (!live) await this.dropVerify(job).catch(() => undefined);
      throw new InputError("job", "worktree-tampered");
    }
  }

  private verifyRoot() {
    return join(this.dataDir, "worktrees");
  }

  /**
   * Removes the job's verification folders: their run's output was written with the suite's secrets, and a rework
   * agent may read the whole disk. Callers make sure the job's verify run is not queued or running.
   */
  private async dropVerify(job: AgentJob) {
    const prefix = job.id.slice(0, 8) + "-verify-";
    for (const name of await readdir(this.verifyRoot()).catch(() => [] as string[]))
      if (name.startsWith(prefix) && VERIFY_FOLDER.test(name)) await removeCheckout(join(this.verifyRoot(), name));
  }

  /**
   * The commit the job's branch started from (recorded at creation): every diff, check and the commit's parent use
   * it, so a base branch that moved on does not show its new commits as the agent's. Older jobs use the branch name.
   */
  private base(job: AgentJob): string {
    return this.recordedBase(job) ?? job.baseBranch!;
  }

  private recordedBase(job: AgentJob): string | undefined {
    const base = listJobEvents(this.db, job.id).find((event) => event.code === "worktree-created")?.detail.base;
    return typeof base === "string" ? base : undefined;
  }

  /** The tree a person reviewed: the newest one recorded with a diff (TB-037: no migration, the events hold it). */
  private reviewedTree(id: string): string | undefined {
    const tree = listJobEvents(this.db, id).findLast((event) => ["diff-ready", "hunks-rejected"].includes(event.code) && typeof event.detail.tree === "string")?.detail.tree;
    return typeof tree === "string" ? tree : undefined;
  }

  async start(projectId: string, input: Record<string, unknown>): Promise<AgentJob> {
    if (SCENARIO_DEFINITIONS[input.scenario as ScenarioId]?.browser) return this.startAuthoring(projectId, input);
    if (!aiEnabled(this.db)) throw new InputError("ai", "ai-disabled");
    if (this.active.size >= MAX_ACTIVE) throw new InputError("ai", "agent-busy");
    const scenario = input.scenario as ScenarioId;
    const definition = SCENARIO_DEFINITIONS[scenario];
    // Document generations start through their own routes (redaction, calls, the documents switch).
    if (!definition || scenario === "cases-from-documents") throw new InputError("scenario", "invalid");
    if (definition.capability === "write" && !codeJobsAllowed(this.db)) throw new InputError("scenario", "code-jobs-off");
    const agent = input.agent === "codex" || input.agent === "claude" ? input.agent : undefined;
    const provider = chooseProvider(await this.providers(), definition.capability, agent, toolIsolationAllowed(this.db));
    if (!provider) throw new InputError("provider", definition.capability === "write" ? "no-write-provider" : "no-text-provider");
    const model = typeof input.model === "string" ? text(input.model, "model", 80, false) : "";
    const budgetUsd = this.budget(projectId, input.budgetUsd);

    let suiteId: string | null = null;
    let repositoryId: string | null = null;
    let baseBranch: string | null = null;
    let fix: { runId: string; caseIds?: string[] } | null = null;
    if (definition.capability === "write") {
      const suite = getSuite(this.db, String(input.suiteId));
      if (suite.projectId !== projectId || !suite.repositoryId) throw new InputError("suiteId", "suite-needs-repository");
      if (scenario === "automate-cases") caseKeys(this.db, projectId, input.caseIds);
      // The worktree is added at once, below: not while a clone, update or job of the repository writes in its folder (TB-044).
      if (this.runs.repositoryBusy(suite.repositoryId)) throw new HttpError(409, "repository-busy");
      if (scenario === "fix-tests") fix = fixTarget(this.db, projectId, input);
      suiteId = suite.id;
      repositoryId = suite.repositoryId;
      baseBranch = typeof input.baseBranch === "string" && input.baseBranch ? text(input.baseBranch, "baseBranch", 200) : getRepository(this.db, repositoryId).defaultBranch;
      // git would read a leading dash as an option.
      if (baseBranch.startsWith("-")) throw new InputError("baseBranch", "invalid");
    }
    // Checked again after the await above: no await from here to active.set, so parallel starts cannot all pass.
    if (this.active.size >= MAX_ACTIVE) throw new InputError("ai", "agent-busy");
    const job = createJob(this.db, {
      projectId,
      scenario: scenario as Scenario,
      title: text(input.title ?? definition.label, "title", 200),
      provider: provider.id,
      agent: provider.agent,
      model,
      input: { ...input, ...fix, budgetUsd },
      repositoryId,
      suiteId,
      baseBranch,
    });
    this.run(job, provider);
    return job;
  }

  /** The project's ceiling caps every workbench job (TB-054a); 50 when none is set. Document generations keep their own limit. */
  private budget(projectId: string, value: unknown): number {
    const ceiling = aiBudgetCeiling(this.db, projectId);
    const budgetUsd = value === undefined ? Math.min(2, ceiling) : Number(value);
    if (!(budgetUsd > 0 && budgetUsd <= ceiling)) throw new InputError("budgetUsd", "invalid");
    return budgetUsd;
  }

  private run(job: AgentJob, provider: Provider) {
    const controller = new AbortController();
    this.active.set(job.id, controller);
    void this.execute(job, provider, controller.signal).finally(() => this.leave(job.id));
  }

  /** A job left the active set: a queued authoring job may take its slot. */
  private leave(id: string) {
    this.active.delete(id);
    this.pump();
  }

  /**
   * Whether the project has an authoring job in one of `statuses` (a rework runs as `running` too) or active here: a
   * rework holds its slot while still in review, before its row turns running.
   */
  private authoring(projectId: string, statuses: string[]): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM agent_jobs WHERE project_id = ? AND scenario = 'author-cases'
              AND (status IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?))) LIMIT 1`,
        )
        .get(projectId, JSON.stringify(statuses), JSON.stringify([...this.active.keys()])) !== undefined
    );
  }

  /**
   * The authoring job's start (TB-054b 3.7): the checks in the contract's order, the first failure answers and nothing
   * is stored. No agent-busy: a job that cannot run now, because its project runs an authoring job or the instance is
   * full, is created queued. No await from the provider read to createJob, so parallel starts cannot all pass.
   */
  private async startAuthoring(projectId: string, input: Record<string, unknown>): Promise<AgentJob> {
    if (this.hosted) throw new InputError("scenario", "code-jobs-off");
    if (!aiEnabled(this.db)) throw new InputError("ai", "ai-disabled");
    if (!codeJobsAllowed(this.db)) throw new InputError("scenario", "code-jobs-off");
    // Only Claude Code reports cost, so only its budget can be enforced (criterion 29).
    if (input.agent !== undefined && input.agent !== "claude") throw new InputError("agent", "budget-unenforceable");
    const provider = chooseProvider(await this.providers(), "write", "claude", toolIsolationAllowed(this.db), true);
    // No browser or agent opens once a stop began; nothing below awaits until the job runs.
    if (this.stopping) throw new HttpError(503, "server-stopping");
    if (!provider) throw new InputError("provider", "no-write-provider");
    const budgetUsd = this.budget(projectId, input.budgetUsd);
    // An unknown suite answers as another project's does, so no id is confirmed.
    let suite: ReturnType<typeof getSuite> | null = null;
    try {
      suite = getSuite(this.db, String(input.suiteId));
    } catch {
      // Answered below.
    }
    if (suite?.projectId !== projectId || !suite.repositoryId) throw new InputError("suiteId", "suite-needs-repository");
    const { environment, cases } = authorStart(this.db, projectId, input);
    if (this.runs.repositoryBusy(suite.repositoryId)) throw new HttpError(409, "repository-busy");
    const now = this.active.size < MAX_ACTIVE && !this.authoring(projectId, ["running", "queued"]);
    if (!now && this.queued.length >= MAX_QUEUED) throw new InputError("ai", "queue-full");
    const model = typeof input.model === "string" ? text(input.model, "model", 80, false) : "";
    const instructions = input.instructions === undefined ? "" : multilineText(input.instructions, "instructions", 4000, false);
    const baseBranch = typeof input.baseBranch === "string" && input.baseBranch ? text(input.baseBranch, "baseBranch", 200) : getRepository(this.db, suite.repositoryId).defaultBranch;
    // git would read a leading dash as an option.
    if (baseBranch.startsWith("-")) throw new InputError("baseBranch", "invalid");
    const job = createJob(this.db, {
      projectId,
      scenario: "author-cases",
      title: text(input.title ?? SCENARIO_DEFINITIONS["author-cases"].label, "title", 200),
      provider: provider.id,
      agent: provider.agent,
      model,
      input: { environmentId: environment.id, caseIds: cases.map((item) => item.id), budgetUsd, instructions },
      repositoryId: suite.repositoryId,
      suiteId: suite.id,
      baseBranch,
      status: now ? "running" : "queued",
      // The account is the audit row's actor (criterion 11).
      detail: { environmentId: environment.id, environment: environment.name, caseKeys: cases.map((item) => item.key).join(",") },
    });
    if (now) this.run(job, provider);
    else this.queued.push(job.id);
    return job;
  }

  /** 1 for the next queued job to start; null for a job that is not queued here. */
  queuePosition(id: string): number | null {
    const index = this.queued.indexOf(id);
    return index < 0 ? null : index + 1;
  }

  /**
   * Starts the oldest queued authoring jobs whose project runs no authoring job, while the instance has room. Each is
   * marked running and takes its slot before the next is looked at.
   */
  private pump() {
    if (this.stopping) return;
    for (let index = 0; index < this.queued.length && this.active.size < MAX_ACTIVE; ) {
      const id = this.queued[index]!;
      let job: AgentJob;
      try {
        job = getJob(this.db, id);
      } catch {
        // Deleted with its project.
        this.queued.splice(index, 1);
        continue;
      }
      if (job.status !== "queued") {
        this.queued.splice(index, 1);
        continue;
      }
      if (this.authoring(job.projectId, ["running"])) {
        index++;
        continue;
      }
      this.queued.splice(index, 1);
      const controller = new AbortController();
      this.active.set(id, controller);
      const running = updateJob(this.db, id, { status: "running" });
      void this.turn(running, controller.signal).finally(() => this.leave(id));
    }
  }

  /**
   * A queued job's turn (ADR 0076 decision 1): its start gates again before anything starts. A failure ends it with that
   * gate's code; no browser, worktree or agent was made for it. The environment and its account are checked by the run.
   */
  private async turn(job: AgentJob, signal: AbortSignal) {
    let provider: Provider | null;
    try {
      const providers = await this.providers();
      if (!aiEnabled(this.db)) throw new InputError("ai", "ai-disabled");
      if (!codeJobsAllowed(this.db)) throw new InputError("scenario", "code-jobs-off");
      provider = chooseProvider(providers, "write", "claude", toolIsolationAllowed(this.db), true);
      if (!provider) throw new InputError("provider", "no-write-provider");
      // The stored budget above a ceiling lowered meanwhile fails as at the start (row 6), rather than being cut.
      if (!(Number(job.input.budgetUsd) <= aiBudgetCeiling(this.db, job.projectId))) throw new InputError("budgetUsd", "invalid");
      if (this.runs.repositoryBusy(job.repositoryId!)) throw new HttpError(409, "repository-busy");
      if (signal.aborted) throw new AgentError("agent-cancelled");
      // The provider stored on the job is the one chosen at its turn (TB-054b 3.7).
      this.db.prepare("UPDATE agent_jobs SET provider = ?, agent = ? WHERE id = ?").run(provider.id, provider.agent, job.id);
      job = { ...job, provider: provider.id, agent: provider.agent };
    } catch (error) {
      const code = signal.aborted ? "cancelled" : error instanceof InputError ? error.code : error instanceof HttpError ? error.message : "agent-failed";
      updateJob(this.db, job.id, { status: signal.aborted ? "cancelled" : "failed", errorCode: code });
      addJobEvent(this.db, job.id, "failed", { code });
      return;
    }
    await this.execute(job, provider, signal);
  }

  /** Where text jobs make their scratch and empty working folders: inside the data directory, not the OS temp folder. */
  get scratchRoot() {
    return join(this.dataDir, "tmp");
  }

  /** Whether another agent may start now (at most MAX_ACTIVE at once). */
  hasRoom() {
    return this.active.size < MAX_ACTIVE;
  }

  /** Runs a job started elsewhere (document generation) as one of this manager's: it counts toward MAX_ACTIVE; cancel and stop abort it. */
  track(id: string, work: (signal: AbortSignal) => Promise<void>) {
    const controller = new AbortController();
    this.active.set(id, controller);
    void work(controller.signal)
      .catch(() => undefined)
      .finally(() => this.leave(id));
  }

  /** IDs of the jobs whose agent is running in this process. */
  running(): string[] {
    return [...this.active.keys()];
  }

  cancel(id: string) {
    const job = getJob(this.db, id);
    // A queued job never started: no browser, worktree or agent to stop (criterion 63).
    if (job.status === "queued" && !this.active.has(id)) {
      const index = this.queued.indexOf(id);
      if (index >= 0) this.queued.splice(index, 1);
      updateJob(this.db, id, { status: "cancelled", errorCode: "cancelled" });
      addJobEvent(this.db, id, "cancel-requested");
      addJobEvent(this.db, id, "failed", { code: "cancelled" });
      this.pump();
      return;
    }
    const controller = this.active.get(id);
    if (!controller) throw new InputError("job", "not-running");
    controller.abort();
    addJobEvent(this.db, job.id, "cancel-requested");
  }

  /**
   * Server shutdown: cancels every agent so no CLI outlives Test Bench, and waits a little for them to record it. Every
   * authoring browser is waited for whatever that takes (criterion 66): its close and token kill are bounded by themselves,
   * and main.ts puts no deadline on this call.
   */
  async stop(timeoutMs = 10_000) {
    this.stopping = true;
    for (const controller of [...this.active.values(), ...this.probes]) controller.abort();
    await Promise.all(this.cleanups);
    const deadline = Date.now() + timeoutMs;
    // A probe leaves the set once its finally has closed its tool and browser.
    while ((this.active.size || this.probes.size) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 100));
  }

  /**
   * A redactor of every project-scope and run-environment-scope secret value: CI uploads and imported runs store failure
   * messages as sent, so the prompt masks them before they reach the provider. Each scope is resolved on its own (at most
   * two `secret.resolve` audit rows, none without secrets); the values live only in this call.
   */
  private runRedactor(run: Run): (text: string) => string {
    const environmentId = environmentKey(run);
    const values = vaultValues(this.vault, run.projectId, environmentId ? [null, environmentId] : [null]);
    const redact = redactor(values, "[redacted]");
    values.length = 0;
    return redact;
  }

  /** Builds the prompt from the database; returns the prompt and, for write jobs, nothing else. */
  private prompt(job: AgentJob): string {
    const input = job.input;
    const db = this.db;
    switch (job.scenario) {
      case "cases-from-requirements":
        return casesPrompt({
          requirement: multilineText(input.requirement, "requirement", 100_000),
          requirementKeys: Array.isArray(input.requirementKeys) ? input.requirementKeys.map(String) : [],
          folder: typeof input.folder === "string" ? input.folder : "",
          existing: listCases(db, job.projectId).map(({ key, title }) => ({ key, title })),
          max: Math.min(Math.max(Number(input.max ?? 12) || 12, 1), 30),
        });
      case "coverage-gaps":
        return gapsPrompt({
          // TB-058d: a requirement removed from its document is no gap to fill.
          requirements: listRequirements(db, job.projectId)
            .filter((item) => !item.removedAt)
            .map(({ key, title }) => ({ key, title })),
          cases: listCases(db, job.projectId).map(({ key, title, requirementKeys, steps }) => ({
            key,
            title,
            requirementKeys,
            steps: steps.map(({ action, expected }) => ({ action, expected })),
          })),
        });
      case "triage-failures": {
        const run = getRun(db, String(input.runId));
        if (run.projectId !== job.projectId) throw new InputError("runId", "invalid");
        const failures = listResults(db, run.id, { status: "failed", limit: 100 }).items;
        const history = db
          .prepare(
            `SELECT r.case_id AS caseId, SUM(r.status = 'passed') AS passed, SUM(r.status = 'failed') AS failed, SUM(r.flaky) AS retried
               FROM results r JOIN (SELECT id FROM runs WHERE project_id = ? AND suite_id IS ? AND status IN ('passed','failed') ORDER BY created_at DESC, rowid DESC LIMIT 20) u ON u.id = r.run_id
              GROUP BY r.case_id`,
          )
          .all(run.projectId, run.suiteId) as Array<{ caseId: string; passed: number; failed: number; retried: number }>;
        const keys = new Set(failures.map((item) => item.caseId));
        const redact = this.runRedactor(run);
        return triagePrompt({
          suite: run.label,
          failures: failures.map(({ caseId, title, message, errorCode }) => ({ caseId, title: redact(title), message: message === null ? null : redact(message), errorCode })),
          history: history.filter((row) => keys.has(row.caseId)),
          groups: compareRun(db, run.id).groups.map((group) => ({ signature: group.signature, count: group.cases.length })),
        });
      }
      case "automate-cases": {
        const suite = getSuite(db, job.suiteId!);
        return automatePrompt({
          tool: suite.kind === "playwright" ? "Playwright" : "Vitest",
          workingDir: suite.workingDir,
          cases: caseKeys(db, job.projectId, input.caseIds),
          instructions: typeof input.instructions === "string" ? input.instructions.slice(0, 4000) : "",
        });
      }
      case "fix-tests": {
        const suite = getSuite(db, job.suiteId!);
        const run = getRun(db, String(input.runId));
        if (run.projectId !== job.projectId) throw new InputError("runId", "invalid");
        // Chosen failures come through the start check's lookup, so a case past the first 100 failures still reaches the prompt.
        const failures = Array.isArray(input.caseIds) ? failedResults(db, run.id, input.caseIds.slice(0, 100).map(String)) : listResults(db, run.id, { status: "failed", limit: 100 }).items;
        const redact = this.runRedactor(run);
        return fixPrompt({
          tool: suite.kind === "playwright" ? "Playwright" : "Vitest",
          workingDir: suite.workingDir,
          failures: failures.map(({ caseId, title, message }) => ({ caseId, title: redact(title), message: message === null ? null : redact(message) })),
          instructions: typeof input.instructions === "string" ? input.instructions.slice(0, 4000) : "",
        });
      }
      case "cases-from-documents":
        // Built per call by generation.ts; `start` refuses this scenario, so no job of it reaches here.
        throw new InputError("scenario", "invalid");
      case "author-cases":
        // One prompt per pass, built by authorPasses.
        return "";
    }
  }

  /** `feedback` is a reviewer's request for changes: the agent works again in the same worktree. */
  private async execute(job: AgentJob, provider: Provider, signal: AbortSignal, feedback?: string, budgetCap?: number) {
    const definition = SCENARIO_DEFINITIONS[job.scenario];
    try {
      const prompt = this.prompt(job) + (feedback ? REWORK_NOTE + feedback : "");
      addJobEvent(this.db, job.id, "agent-started", { provider: provider.id });
      if (definition.capability === "text") {
        const result = await runAgent({ provider, prompt, schema: definition.schema, model: job.model || undefined, budgetUsd: Number(job.input.budgetUsd), signal, scratchRoot: this.scratchRoot });
        updateJob(this.db, job.id, { status: "review", output: result.output as Record<string, unknown>, costUsd: result.costUsd });
        addJobEvent(this.db, job.id, "proposal-ready", { costUsd: result.costUsd });
        return;
      }
      let path = job.worktree;
      if (!path) {
        const repository = getRepository(this.db, job.repositoryId!);
        const prefix = getRemote(this.db, repository.id)?.branchPrefix ?? DEFAULT_BRANCH_PREFIX;
        const branch = agentBranch(prefix, job.title, job.id);
        assertSafeBranch(branch, prefix, [repository.defaultBranch, ...repository.protectedBranches]);
        path = this.worktreePath(job);
        const base = await createWorktree({ repository: repository.location, path, branch, base: job.baseBranch! });
        updateJob(this.db, job.id, { branch, worktree: path });
        // The base commit is the parent of the job's commit (no migration: the event holds it).
        addJobEvent(this.db, job.id, "worktree-created", { branch, base });
      } else {
        // Back to the staged change. Jobs verified before verification folders existed also lose the run's output
        // (written with the suite's secrets) and the node_modules link to the main checkout; the agent sees neither.
        await keepStagedOnly(this.repository(job), path, this.reviewedTree(job.id));
      }
      // The job's budget covers every pass, not each one.
      const budgetUsd = (budgetCap ?? Number(job.input.budgetUsd)) - (feedback ? job.costUsd : 0);
      const result =
        definition.browser
          ? await authorPasses({ db: this.db, vault: this.vault, dataDir: this.dataDir, job, provider, cwd: path, budgetUsd, signal, feedback, cleanups: this.cleanups })
          : await runAgent({ provider, prompt, cwd: path, model: job.model || undefined, budgetUsd, signal, timeoutMs: 30 * 60_000 });
      // Staged: a rework's keepStagedOnly keeps exactly this change.
      const diff = await worktreeDiff(this.repository(job), path, this.base(job), true);
      // Only test files and helpers in the suite's folder (criterion 34): otherwise no diff is offered.
      // A symbolic link could point anywhere once checked out, whatever its name says: refused in the staged tree the
      // commit takes, and on disk.
      const changed = diff.files.map((file) => file.path);
      const forbidden = definition.browser
        ? (forbiddenChange(changed, getSuite(this.db, job.suiteId!).workingDir) ??
          (diff.tree ? await treeLinkChange(this.repository(job), diff.tree, changed) : null) ??
          (await linkChange(path, changed)))
        : null;
      if (forbidden) throw new AuthorFailure("forbidden-change", { file: forbidden });
      updateJob(this.db, job.id, {
        status: diff.files.length ? "review" : "failed",
        errorCode: diff.files.length ? null : "no-changes",
        output: { summary: result.summary, files: diff.files, truncated: diff.truncated },
        costUsd: job.costUsd + result.costUsd,
      });
      // The tree a person is about to review: verification refuses any other.
      addJobEvent(this.db, job.id, diff.files.length ? "diff-ready" : "no-changes", { files: diff.files.length, costUsd: result.costUsd, tree: diff.tree ?? null });
    } catch (error) {
      const code = error instanceof AgentError || error instanceof GitError ? error.message : error instanceof InputError ? error.code : "agent-failed";
      if (feedback && code !== "worktree-tampered") {
        // A rework that fails or is cancelled keeps the reviewed change: the job goes back to review, and
        // its half-done edits go (the index still holds the reviewed change).
        await keepStagedOnly(this.repository(job), job.worktree!, this.reviewedTree(job.id)).catch(() => undefined);
        updateJob(this.db, job.id, { status: "review", errorCode: signal.aborted ? "cancelled" : code });
        addJobEvent(this.db, job.id, "changes-failed", { code: signal.aborted ? "cancelled" : code, ...(error instanceof AuthorFailure ? error.detail : {}) });
        return;
      }
      updateJob(this.db, job.id, { status: signal.aborted ? "cancelled" : "failed", errorCode: signal.aborted ? "cancelled" : code });
      addJobEvent(this.db, job.id, "failed", { code, ...(error instanceof AuthorFailure ? error.detail : {}) });
    }
  }

  private writeJob(id: string, statuses: AgentJob["status"][]): AgentJob {
    const job = getJob(this.db, id);
    if (SCENARIO_DEFINITIONS[job.scenario].capability !== "write" || !job.worktree) throw new InputError("job", "not-a-write-job");
    if (!statuses.includes(job.status)) throw new InputError("job", "wrong-state");
    return job;
  }

  async diff(id: string) {
    const job = getJob(this.db, id);
    if (!job.worktree || !job.baseBranch) throw new InputError("job", "not-a-write-job");
    if (!["review", "accepted", "committed"].includes(job.status)) throw new InputError("job", "wrong-state");
    const tree = this.reviewedTree(id);
    // The reviewed tree, from git objects: what verify checks out and commit writes, whatever has changed in the worktree
    // since. Jobs reviewed before trees were recorded have none and show the worktree.
    if (tree) return treeDiff(this.repository(job), this.base(job), tree);
    return this.untampered(job, () => worktreeDiff(this.repository(job), job.worktree!, this.base(job)));
  }

  /** Text jobs: creates the chosen proposed cases (marked AI) and closes the job. */
  accept(id: string, indexes: unknown): { created: string[]; failed: Array<{ key: string; code: string }> } {
    const job = getJob(this.db, id);
    // Document proposals are decided one by one (058c), never as a whole job.
    if (job.status !== "review" || SCENARIO_DEFINITIONS[job.scenario].capability !== "text" || job.scenario === "cases-from-documents") throw new InputError("job", "wrong-state");
    // Each proposal travels with the requirement keys of its job (or gap): the model's own keys are not used.
    const jobKeys = Array.isArray(job.input.requirementKeys) ? job.input.requirementKeys.map(String) : [];
    const proposals: Array<{ proposal: Record<string, unknown>; requirementKeys: string[] }> =
      job.scenario === "cases-from-requirements"
        ? ((job.output?.cases as Array<Record<string, unknown>>) ?? []).map((proposal) => ({ proposal, requirementKeys: jobKeys }))
        : job.scenario === "coverage-gaps"
          ? ((job.output?.gaps as Array<{ requirementKey?: unknown; cases: Array<Record<string, unknown>> }>) ?? []).flatMap((gap) =>
              gap.cases.map((proposal) => ({ proposal, requirementKeys: typeof gap.requirementKey === "string" && gap.requirementKey ? [gap.requirementKey] : [] })),
            )
          : [];
    const chosen = Array.isArray(indexes) ? indexes.map(Number).filter((index) => Number.isInteger(index) && proposals[index]) : [];
    const created: string[] = [];
    const failed: Array<{ key: string; code: string }> = [];
    for (const index of chosen) {
      const { proposal, requirementKeys } = proposals[index]!;
      try {
        // An explicit field list: model output never sets how a case runs, its automation link, its status or a version (TB-050).
        const { key, title, folder, priority, category, preconditions, tags, objective, testData, postconditions, steps } = proposal;
        const fields = { key, title, folder, priority, category, preconditions, tags, objective, testData, postconditions, steps, requirementKeys };
        created.push(createCase(this.db, job.projectId, { ...fields, status: "ready", executionType: "manual", automation: null }, "ai").key);
      } catch (error) {
        failed.push({ key: String(proposal.key), code: error instanceof InputError ? error.code : "invalid" });
      }
    }
    updateJob(this.db, id, { status: "accepted" });
    addJobEvent(this.db, id, "accepted", { created: created.length, failed: failed.length });
    return { created, failed };
  }

  /** Also discards a failed or cancelled write job, so its worktree and agent branch do not stay behind. */
  async reject(id: string) {
    const job = getJob(this.db, id);
    if (job.scenario === "cases-from-documents" || (!["review", "accepted"].includes(job.status) && !(["failed", "cancelled"].includes(job.status) && job.worktree)))
      throw new InputError("job", "wrong-state");
    this.assertWorktreeIdle(job);
    this.busy.add(id);
    try {
      await this.dropVerify(job);
      if (job.worktree && job.repositoryId) await removeWorktree(getRepository(this.db, job.repositoryId).location, job.worktree, job.branch ?? undefined);
      updateJob(this.db, id, { status: "rejected", worktree: null });
      addJobEvent(this.db, id, "rejected");
    } finally {
      this.busy.delete(id);
    }
  }

  /** A verification run still queued or running uses the worktree; nothing may change it meanwhile. */
  private assertWorktreeIdle(job: AgentJob) {
    if (this.busy.has(job.id) || this.active.has(job.id)) throw new InputError("job", "wrong-state");
    if (job.verifyRunId) {
      const status = getRun(this.db, job.verifyRunId).status;
      if (status === "queued" || status === "running") throw new InputError("job", "verify-running");
    }
  }

  private hunkList(hunks: unknown) {
    if (!Array.isArray(hunks) || !hunks.length || hunks.length > 500) throw new InputError("hunks", "invalid");
    return hunks.map((item: { file?: unknown; hunk?: unknown }) => {
      if (typeof item?.file !== "string" || !Number.isInteger(item.hunk) || (item.hunk as number) < 0) throw new InputError("hunks", "invalid");
      return { file: item.file, hunk: item.hunk as number };
    });
  }

  private async revert(job: AgentJob, chosen: Array<{ file: string; hunk: number }>) {
    try {
      return await this.untampered(job, async () => {
        // Back to the staged change, the reviewed tree, so hunk numbers match its diff. Jobs verified before
        // verification folders existed also lose the run's output (written with the suite's secrets) and the node_modules link.
        await keepStagedOnly(this.repository(job), job.worktree!, this.reviewedTree(job.id));
        return revertHunks(this.repository(job), job.worktree!, this.base(job), chosen, join(this.dataDir, "tmp", "revert-" + job.id + ".patch"));
      });
    } catch (error) {
      // A stale hunk number or a patch that no longer applies: the person reloads the diff and decides again.
      if (error instanceof GitError) throw new InputError("hunks", error.message === "no-such-hunk" ? "no-such-hunk" : "revert-failed");
      throw error;
    }
  }

  /** Takes the chosen hunks back out of the change; a verification run of the old change no longer counts. */
  async revertHunks(id: string, hunks: unknown) {
    const job = this.writeJob(id, ["review"]);
    const chosen = this.hunkList(hunks);
    this.assertWorktreeIdle(job);
    this.busy.add(id);
    try {
      await this.dropVerify(job);
      const diff = await this.revert(job, chosen);
      updateJob(this.db, id, { verifyRunId: null, output: { ...job.output, files: diff.files, truncated: diff.truncated } });
      addJobEvent(this.db, id, "hunks-rejected", { hunks: chosen.length, files: diff.files.length, tree: diff.tree ?? null });
      return diff;
    } finally {
      this.busy.delete(id);
    }
  }

  /**
   * Sends the job back to its agent with the reviewer's note, after taking the rejected hunks out; the
   * agent works on in the same worktree. The same gates as a new job apply: AI on, a verified provider
   * with the isolation the settings allow, a job budget not spent.
   */
  async requestChanges(id: string, note: unknown, hunks?: unknown) {
    const feedback = multilineText(note, "note", 4000);
    const chosen = hunks === undefined || (Array.isArray(hunks) && !hunks.length) ? [] : this.hunkList(hunks);
    if (!aiEnabled(this.db)) throw new InputError("ai", "ai-disabled");
    const providers = await this.providers();
    // No browser or agent opens once a stop began.
    if (this.stopping) throw new HttpError(503, "server-stopping");
    // Everything below runs without awaiting until the job is marked running, so two calls cannot both pass.
    const job = this.writeJob(id, ["review"]);
    this.assertWorktreeIdle(job);
    if (this.active.size >= MAX_ACTIVE) throw new InputError("ai", "agent-busy");
    const provider = providers.find((item) => item.id === job.provider);
    // An authoring job runs only on a browser-tool provider without commands, and no other job ever does.
    const browser = SCENARIO_DEFINITIONS[job.scenario].browser === true;
    if (
      !provider?.available ||
      !provider.verified ||
      (provider.isolation !== "os" && !toolIsolationAllowed(this.db)) ||
      (provider.browserTool === true) !== browser ||
      (browser && provider.commands === true)
    )
      throw new InputError("provider", "no-write-provider");
    // One authoring browser per project: a rework waits for no queue, it is refused while another one runs.
    if (browser && this.authoring(job.projectId, ["running"])) throw new InputError("ai", "agent-busy");
    // The current project ceiling caps existing jobs too: lowering it stops a job that already spent that much.
    const budgetUsd = Math.min(Number(job.input.budgetUsd), aiBudgetCeiling(this.db, job.projectId));
    if (job.costUsd >= budgetUsd) throw new InputError("budgetUsd", "agent-budget-exceeded");
    const controller = new AbortController();
    this.active.set(id, controller);
    this.busy.add(id);
    try {
      await this.dropVerify(job);
      if (chosen.length) {
        const diff = await this.revert(job, chosen);
        updateJob(this.db, id, { output: { ...job.output, files: diff.files, truncated: diff.truncated } });
        addJobEvent(this.db, id, "hunks-rejected", { hunks: chosen.length, files: diff.files.length, tree: diff.tree ?? null });
      }
    } catch (error) {
      this.leave(id);
      throw error;
    } finally {
      this.busy.delete(id);
    }
    const running = updateJob(this.db, id, { status: "running", verifyRunId: null, errorCode: null });
    addJobEvent(this.db, id, "changes-requested", { note: feedback.slice(0, 200) });
    void this.execute(running, provider, controller.signal, feedback, budgetUsd).finally(() => this.leave(id));
    return running;
  }

  /**
   * Runs the suite on a fresh checkout of the reviewed tree, `<data>/worktrees/<id8>-verify-<random>`, never in the
   * agent's worktree. It receives the suite's secrets, so a person starts it after reading the diff.
   */
  async verify(id: string) {
    const job = this.writeJob(id, ["review"]);
    const suite = getSuite(this.db, job.suiteId!);
    // ADR 0034: refused before any folder is made; enqueue checks again.
    if (suite.environmentId && getEnvironment(this.db, suite.environmentId).production) throw new HttpError(409, "production-blocked-for-ai");
    // An authoring job's tests run on its environment E with E's test account (criterion 69), not the suite's environment.
    const author = SCENARIO_DEFINITIONS[job.scenario].browser ? verifyTarget(this.db, job) : undefined;
    const keys =
      job.scenario === "automate-cases" || author
        ? caseKeys(this.db, job.projectId, job.input.caseIds).map((item) => item.key)
        : listResults(this.db, String(job.input.runId), { status: "failed", limit: 200 }).items.map((item) => item.caseId.replace(/-[A-F0-9]{6}$/, ""));
    const filter = suite.kind === "playwright" ? keys.filter((key) => !key.startsWith("CASE-")).slice(0, 200) : undefined;
    // Also refuses while an earlier verification run is queued or running: its folder is replaced below. No await from
    // the start to busy.add, so two calls at once cannot both pass.
    this.assertWorktreeIdle(job);
    this.busy.add(id);
    try {
      // Jobs reviewed before trees were recorded have none: they cannot be verified (TB-037).
      const tree = this.reviewedTree(id);
      if (!tree) throw new InputError("job", "no-reviewed-tree");
      await this.dropVerify(job);
      const folder = join(this.verifyRoot(), id.slice(0, 8) + "-verify-" + randomBytes(4).toString("hex"));
      await this.untampered(job, () => checkoutTree(this.repository(job), tree, folder, this.base(job)));
      let run: ReturnType<RunManager["enqueue"]>;
      try {
        run = this.runs.enqueue({ suiteId: suite.id, worktree: folder, caseFilter: filter?.length ? filter : undefined, label: "AI check · " + job.title.slice(0, 60), ...author });
      } catch (error) {
        await removeCheckout(folder);
        throw error;
      }
      updateJob(this.db, id, { verifyRunId: run.id });
      // The tree this run checks; commit takes exactly it.
      addJobEvent(this.db, id, "verify-started", { runId: run.id, tree });
      return run;
    } finally {
      this.busy.delete(id);
    }
  }

  /** Commits only after the verification run passed: the gate is a real run, not the agent's word. */
  async commit(id: string, message: unknown) {
    const job = this.writeJob(id, ["review"]);
    if (!job.verifyRunId || getRun(this.db, job.verifyRunId).status !== "passed") throw new InputError("job", "verify-first");
    // Runs verified before trees were recorded have none: they are verified again.
    const tree = listJobEvents(this.db, id).findLast((event) => event.code === "verify-started" && event.detail.runId === job.verifyRunId)?.detail.tree;
    if (typeof tree !== "string") throw new InputError("job", "verify-first");
    const remote = getRemote(this.db, job.repositoryId!);
    if (!remote) throw new InputError("remote", "remote-not-configured");
    const body = multilineText(message, "message", 5000);
    // Agent commits follow the same clean-history rule as people's: no AI credit, conventional subject.
    if (checkCommitMessage(body).length) throw new InputError("message", "commit-message-policy");
    // Without this a revert could run during the commit and commit a half-reverted, unverified tree.
    this.assertWorktreeIdle(job);
    this.busy.add(id);
    let sha: string;
    try {
      // Older jobs, with no recorded base, keep the branch tip as the parent.
      sha = await this.untampered(job, () => commitWorktree(this.repository(job), job.worktree!, tree, body, remote.commitAuthor, this.recordedBase(job), job.branch!));
      updateJob(this.db, id, { status: "committed", commitSha: sha });
      // The run's output no longer counts; a folder that cannot go now (a file in use) goes at the next start.
      await this.dropVerify(job).catch(() => undefined);
    } finally {
      this.busy.delete(id);
    }
    addJobEvent(this.db, id, "committed", { sha });
    audit(this.db, "agent.commit", id, { projectId: job.projectId, branch: job.branch });
    return getJob(this.db, id);
  }

  async push(id: string) {
    const job = this.writeJob(id, ["committed"]);
    const repository = getRepository(this.db, job.repositoryId!);
    const prefix = job.branch!.slice(0, job.branch!.indexOf("/") + 1);
    assertSafeBranch(job.branch!, prefix, [repository.defaultBranch, ...repository.protectedBranches]);
    const remote = getRemote(this.db, job.repositoryId!);
    if (!remote) throw new InputError("remote", "remote-not-configured");
    this.assertWorktreeIdle(job);
    this.busy.add(id);
    try {
      await pushBranch(repository.location, remote.remoteName, job.branch!);
      updateJob(this.db, id, { status: "pushed" });
    } finally {
      this.busy.delete(id);
    }
    addJobEvent(this.db, id, "pushed", { branch: job.branch });
    audit(this.db, "agent.push", id, { projectId: job.projectId, branch: job.branch });
    return getJob(this.db, id);
  }

  async mergeRequest(id: string, input: Record<string, unknown>) {
    const job = this.writeJob(id, ["pushed"]);
    const remote = getRemote(this.db, job.repositoryId!);
    if (!remote) throw new InputError("remote", "remote-not-configured");
    const secrets = this.vault.resolve(job.projectId, null, [remote.tokenSecret]);
    const token = secrets.get(remote.tokenSecret)?.value;
    secrets.clear();
    if (!token) throw new InputError("remote", "secret-missing");
    const title = text(input.title ?? job.title, "title", 250);
    const written = multilineText(input.description ?? "", "description", 20_000, false);
    if (checkCommitMessage("chore: x\n\n" + title).length > 0 || checkMergeRequestDescription(written).length > 0)
      throw new InputError("description", "mr-description-policy");
    // The only credit is one Contributors section naming Test Bench.
    const description = withTestBenchContributor(written, { jobId: job.id, runId: job.verifyRunId });
    let url: string | null;
    try {
      url = await openMergeRequest(remote, token, { source: job.branch!, target: job.baseBranch!, title, description });
    } catch (error) {
      throw new HttpError(502, error instanceof GitError ? error.message : "merge-request-failed");
    }
    updateJob(this.db, id, { status: "merge-request", mergeRequestUrl: url });
    addJobEvent(this.db, id, "merge-request", { url });
    audit(this.db, "agent.merge-request", id, { projectId: job.projectId, url });
    return getJob(this.db, id);
  }

  /** Marks a text job without proposals to create (triage) as reviewed. */
  acknowledge(id: string) {
    const job = getJob(this.db, id);
    if (job.status !== "review" || job.scenario === "cases-from-documents") throw new InputError("job", "wrong-state");
    updateJob(this.db, id, { status: "accepted" });
    addJobEvent(this.db, id, "acknowledged");
    return getJob(this.db, id);
  }
}
