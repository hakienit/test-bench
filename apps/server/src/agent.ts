import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  addJobEvent,
  type AgentJob,
  aiEnabled,
  audit,
  codeJobsAllowed,
  compareRun,
  createCase,
  createJob,
  type Db,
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
  type Scenario,
  multilineText,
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
  chooseProvider,
  commitWorktree,
  createWorktree,
  detectProviders,
  fixPrompt,
  gapsPrompt,
  GitError,
  linkModules,
  openMergeRequest,
  type Provider,
  pushBranch,
  recordVerification,
  removeWorktree,
  keepStagedOnly,
  revertHunks,
  runAgent,
  runEscapeProbe,
  SCENARIO_DEFINITIONS,
  type ScenarioId,
  triagePrompt,
  withTestBenchContributor,
  worktreeDiff,
} from "@test-bench/agent";
import type { Vault } from "@test-bench/vault";
import { Generations } from "./generation.ts";
import { HttpError } from "./http.ts";
import type { RunManager } from "./runs.ts";

const MAX_ACTIVE = 2;

/** Cases for the automate prompt (and the keys of a verify run); step data goes along, under the prompt's credential rule. */
function caseKeys(db: Db, ids: unknown): Array<AutomateCase & { id: string }> {
  if (!Array.isArray(ids) || !ids.length || ids.length > 50) throw new InputError("caseIds", "invalid");
  return ids.map((id) => {
    const { key, title, objective, preconditions, testData, steps, postconditions, requirementKeys, priority, id: caseId } = getCase(db, String(id));
    return { id: caseId, key, title, objective, preconditions, testData, steps, postconditions, requirementKeys, priority };
  });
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
    // Jobs cut off by a restart cannot resume; a cut-off rework keeps the reviewed change, as a failed rework does.
    db.prepare("UPDATE agent_jobs SET status = 'review', error_code = 'server-restarted' WHERE status = 'running' AND worktree IS NOT NULL AND output IS NOT NULL").run();
    db.prepare("UPDATE agent_jobs SET status = 'failed', error_code = 'server-restarted' WHERE status = 'running'").run();
  }

  async providers(refresh = false): Promise<Provider[]> {
    if (refresh || !this.cached || Date.now() - this.cached.at > 60_000) this.cached = { at: Date.now(), providers: await this.providerSource() };
    return this.cached.providers;
  }

  async verifyProvider(id: string, model?: string) {
    // One probe at a time: each may spend up to 0.5 USD, and two would overwrite each other's verification.
    if (this.verifying) throw new InputError("ai", "agent-busy");
    this.verifying = true;
    try {
      const provider = (await this.providers(true)).find((item) => item.id === id);
      if (!provider?.available) throw new InputError("provider", "provider-unavailable");
      const result = await runEscapeProbe(provider, { model, dataDir: this.dataDir });
      recordVerification(this.db, provider, result.passed);
      audit(this.db, "isolation.verify", id, { passed: result.passed ? "yes" : result.inconclusive ? "inconclusive" : "no", version: provider.version });
      await this.providers(true);
      return result;
    } finally {
      this.verifying = false;
    }
  }

  private worktreePath(job: AgentJob) {
    return join(this.dataDir, "worktrees", job.id.slice(0, 8));
  }

  private repository(job: AgentJob) {
    return getRepository(this.db, job.repositoryId!).location;
  }

  /** A worktree whose .git file the agent changed is never used again: the job fails, and only reject is left. */
  private async untampered<T>(job: AgentJob, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof GitError) || error.message !== "worktree-tampered") throw error;
      updateJob(this.db, job.id, { status: "failed", errorCode: "worktree-tampered", verifyRunId: null });
      addJobEvent(this.db, job.id, "failed", { code: "worktree-tampered" });
      throw new InputError("job", "worktree-tampered");
    }
  }

  async start(projectId: string, input: Record<string, unknown>): Promise<AgentJob> {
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
    const budgetUsd = input.budgetUsd === undefined ? 2 : Number(input.budgetUsd);
    if (!(budgetUsd > 0 && budgetUsd <= 50)) throw new InputError("budgetUsd", "invalid");

    let suiteId: string | null = null;
    let repositoryId: string | null = null;
    let baseBranch: string | null = null;
    if (definition.capability === "write") {
      const suite = getSuite(this.db, String(input.suiteId));
      if (suite.projectId !== projectId || !suite.repositoryId) throw new InputError("suiteId", "suite-needs-repository");
      // The worktree is added at once, below: not while a clone, update or job of the repository writes in its folder (TB-044).
      if (this.runs.repositoryBusy(suite.repositoryId)) throw new HttpError(409, "repository-busy");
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
      input: { ...input, budgetUsd },
      repositoryId,
      suiteId,
      baseBranch,
    });
    const controller = new AbortController();
    this.active.set(job.id, controller);
    void this.execute(job, provider, controller.signal).finally(() => this.active.delete(job.id));
    return job;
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
      .finally(() => this.active.delete(id));
  }

  /** IDs of the jobs whose agent is running in this process. */
  running(): string[] {
    return [...this.active.keys()];
  }

  cancel(id: string) {
    const job = getJob(this.db, id);
    const controller = this.active.get(id);
    if (!controller) throw new InputError("job", "not-running");
    controller.abort();
    addJobEvent(this.db, job.id, "cancel-requested");
  }

  /** Server shutdown: cancels every agent so no CLI outlives Test Bench, and waits a little for them to record it. */
  async stop(timeoutMs = 10_000) {
    for (const controller of this.active.values()) controller.abort();
    const deadline = Date.now() + timeoutMs;
    while (this.active.size && Date.now() < deadline) await new Promise((done) => setTimeout(done, 100));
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
               FROM results r JOIN (SELECT id FROM runs WHERE suite_id IS ? AND status IN ('passed','failed') ORDER BY created_at DESC, rowid DESC LIMIT 20) u ON u.id = r.run_id
              GROUP BY r.case_id`,
          )
          .all(run.suiteId) as Array<{ caseId: string; passed: number; failed: number; retried: number }>;
        const keys = new Set(failures.map((item) => item.caseId));
        return triagePrompt({
          suite: run.label,
          failures: failures.map(({ caseId, title, message, errorCode }) => ({ caseId, title, message, errorCode })),
          history: history.filter((row) => keys.has(row.caseId)),
          groups: compareRun(db, run.id).groups.map((group) => ({ signature: group.signature, count: group.cases.length })),
        });
      }
      case "automate-cases": {
        const suite = getSuite(db, job.suiteId!);
        return automatePrompt({
          tool: suite.kind === "playwright" ? "Playwright" : "Vitest",
          workingDir: suite.workingDir,
          cases: caseKeys(db, input.caseIds),
          instructions: typeof input.instructions === "string" ? input.instructions.slice(0, 4000) : "",
        });
      }
      case "fix-tests": {
        const suite = getSuite(db, job.suiteId!);
        const run = getRun(db, String(input.runId));
        if (run.projectId !== job.projectId) throw new InputError("runId", "invalid");
        const wanted = Array.isArray(input.caseIds) ? new Set(input.caseIds.map(String)) : null;
        return fixPrompt({
          tool: suite.kind === "playwright" ? "Playwright" : "Vitest",
          workingDir: suite.workingDir,
          failures: listResults(db, run.id, { status: "failed", limit: 100 })
            .items.filter((item) => !wanted || wanted.has(item.caseId))
            .map(({ caseId, title, message }) => ({ caseId, title, message })),
          instructions: typeof input.instructions === "string" ? input.instructions.slice(0, 4000) : "",
        });
      }
      case "cases-from-documents":
        // Built per call by generation.ts; `start` refuses this scenario, so no job of it reaches here.
        throw new InputError("scenario", "invalid");
    }
  }

  /** `feedback` is a reviewer's request for changes: the agent works again in the same worktree. */
  private async execute(job: AgentJob, provider: Provider, signal: AbortSignal, feedback?: string) {
    const definition = SCENARIO_DEFINITIONS[job.scenario];
    try {
      const prompt =
        this.prompt(job) +
        (feedback
          ? "\n\nReviewer feedback: the changes you made earlier are already in this folder. A person reviewed them and asks for these changes. Update the files to address the feedback and keep the rest:\n" +
            feedback
          : "");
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
        await createWorktree({ repository: repository.location, path, branch, base: job.baseBranch! });
        updateJob(this.db, job.id, { branch, worktree: path });
        addJobEvent(this.db, job.id, "worktree-created", { branch });
      } else {
        // A verification run left output written with the suite's secrets and a node_modules link to the
        // main checkout; the agent sees neither on a rerun.
        await keepStagedOnly(this.repository(job), path);
      }
      // The job's budget covers every pass, not each one.
      const budgetUsd = Number(job.input.budgetUsd) - (feedback ? job.costUsd : 0);
      const result = await runAgent({ provider, prompt, cwd: path, model: job.model || undefined, budgetUsd, signal, timeoutMs: 30 * 60_000 });
      // Staged: a rework's keepStagedOnly keeps exactly this change.
      const diff = await worktreeDiff(this.repository(job), path, job.baseBranch!, true);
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
        await keepStagedOnly(this.repository(job), job.worktree!).catch(() => undefined);
        updateJob(this.db, job.id, { status: "review", errorCode: signal.aborted ? "cancelled" : code });
        addJobEvent(this.db, job.id, "changes-failed", { code: signal.aborted ? "cancelled" : code });
        return;
      }
      updateJob(this.db, job.id, { status: signal.aborted ? "cancelled" : "failed", errorCode: signal.aborted ? "cancelled" : code });
      addJobEvent(this.db, job.id, "failed", { code });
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
    return this.untampered(job, () => worktreeDiff(this.repository(job), job.worktree!, job.baseBranch!));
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
        // A verification run's output (written with the suite's secrets) would be staged with the change and reach the rework agent.
        if (job.verifyRunId) await keepStagedOnly(this.repository(job), job.worktree!);
        return revertHunks(this.repository(job), job.worktree!, job.baseBranch!, chosen, join(this.dataDir, "tmp", "revert-" + job.id + ".patch"));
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
    // Everything below runs without awaiting until the job is marked running, so two calls cannot both pass.
    const job = this.writeJob(id, ["review"]);
    this.assertWorktreeIdle(job);
    if (this.active.size >= MAX_ACTIVE) throw new InputError("ai", "agent-busy");
    const provider = providers.find((item) => item.id === job.provider);
    if (!provider?.available || !provider.verified || (provider.isolation !== "os" && !toolIsolationAllowed(this.db)))
      throw new InputError("provider", "no-write-provider");
    if (job.costUsd >= Number(job.input.budgetUsd)) throw new InputError("budgetUsd", "agent-budget-exceeded");
    const controller = new AbortController();
    this.active.set(id, controller);
    this.busy.add(id);
    try {
      if (chosen.length) {
        const diff = await this.revert(job, chosen);
        updateJob(this.db, id, { output: { ...job.output, files: diff.files, truncated: diff.truncated } });
        addJobEvent(this.db, id, "hunks-rejected", { hunks: chosen.length, files: diff.files.length, tree: diff.tree ?? null });
      }
    } catch (error) {
      this.active.delete(id);
      throw error;
    } finally {
      this.busy.delete(id);
    }
    const running = updateJob(this.db, id, { status: "running", verifyRunId: null, errorCode: null });
    addJobEvent(this.db, id, "changes-requested", { note: feedback.slice(0, 200) });
    void this.execute(running, provider, controller.signal, feedback).finally(() => this.active.delete(id));
    return running;
  }

  /** Runs the suite on the job's worktree. It receives the suite's secrets, so a person starts it after reading the diff. */
  async verify(id: string) {
    const job = this.writeJob(id, ["review"]);
    const suite = getSuite(this.db, job.suiteId!);
    // ADR 0034: refused before keepStagedOnly or linkModules touch the worktree; enqueue checks again.
    if (suite.environmentId && getEnvironment(this.db, suite.environmentId).production) throw new HttpError(409, "production-blocked-for-ai");
    const keys =
      job.scenario === "automate-cases"
        ? caseKeys(this.db, job.input.caseIds).map((item) => item.key)
        : listResults(this.db, String(job.input.runId), { status: "failed", limit: 200 }).items.map((item) => item.caseId.replace(/-[A-F0-9]{6}$/, ""));
    const filter = suite.kind === "playwright" ? keys.filter((key) => !key.startsWith("CASE-")).slice(0, 200) : undefined;
    // Also refuses while an earlier verification run is queued or running: linkModules' clean would wipe its output.
    this.assertWorktreeIdle(job);
    this.busy.add(id);
    try {
      // A run verified this change before: its output goes, back to the change as staged then.
      if (job.verifyRunId) await this.untampered(job, () => keepStagedOnly(this.repository(job), job.worktree!));
      // Jobs reviewed before trees were recorded have none, and are checked as before.
      const reviewed = listJobEvents(this.db, id).findLast((event) => ["diff-ready", "hunks-rejected"].includes(event.code) && typeof event.detail.tree === "string")?.detail.tree;
      // The agent has finished, so the main checkout's packages can be linked in for the run.
      const tree = await this.untampered(job, () =>
        linkModules(this.repository(job), job.worktree!, reviewed).catch((error) => {
          throw error instanceof GitError && error.message === "changed-since-review" ? new InputError("job", "changed-since-review") : error;
        }),
      );
      const run = this.runs.enqueue({ suiteId: suite.id, worktree: job.worktree!, caseFilter: filter?.length ? filter : undefined, label: "AI check · " + job.title.slice(0, 60) });
      updateJob(this.db, id, { verifyRunId: run.id });
      // The tree this run checks; commit takes exactly it, not what the run leaves in the worktree.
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
      sha = await this.untampered(job, () => commitWorktree(this.repository(job), job.worktree!, tree, body, remote.commitAuthor));
      updateJob(this.db, id, { status: "committed", commitSha: sha });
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
