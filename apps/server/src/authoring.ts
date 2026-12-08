import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  addJobEvent,
  type AgentJob,
  ConflictError,
  type Db,
  type Environment,
  getCase,
  getEnvironment,
  getProject,
  getSuite,
  getTestAccount,
  InputError,
  requireTestAccountSecrets,
  updateJob,
} from "@test-bench/core";
import { AgentError, authorPrompt, git, type AutomateCase, browserStartCheck, type Provider, runAgent, writeMcpConfig } from "@test-bench/agent";
import { findBrowser } from "@test-bench/reports";
import { redactor } from "@test-bench/runners";
import type { Vault } from "@test-bench/vault";
import { startBrowserTool, type ToolLogLine } from "./browser-tool.ts";
import { type AgentBrowser, type BlockLine, endpoint, openAgentBrowser, SignInFailure } from "./sign-in.ts";

// The authoring job (TB-054b, ADR 0076): Playwright tests written against a chosen environment E, one agent pass per case,
// through Test Bench's own browser tool on a browser signed in as E's test account. Start checks, the run and the job log.

export const MAX_CASES = 10;
const PASS_MS = 15 * 60_000;
const GUARD_MS = 2_000;
/** Tool and block lines per job; then one `log-capped`. */
const LOG_CAP = 200;
/** Sign-in codes that mean the recipe or the account failed, not the environment or the browser. */
const SIGN_IN_STEPS = new Set(["field-not-found", "marker-not-found", "state-not-accepted", "origin-blocked", "timeout"]);

export const REWORK_NOTE =
  "\n\nReviewer feedback: the changes you made earlier are already in this folder. A person reviewed them and asks for these changes. Update the files to address the feedback and keep the rest:\n";

/** An end code with details for the job's `failed` event (codes, keys and paths only). */
export class AuthorFailure extends AgentError {
  readonly detail: Record<string, string>;
  constructor(code: string, detail: Record<string, string>, costUsd = 0) {
    super(code, costUsd);
    this.detail = detail;
  }
}

/**
 * Every secret value of the project in the given scopes (null is the project scope), for a redactor. Each scope is
 * resolved on its own, so a project value an environment overrides is found too; one `secret.resolve` audit row per
 * scope that holds secrets, none without.
 */
export function vaultValues(vault: Vault, projectId: string, scopes: Array<string | null>): string[] {
  const secrets = vault.list(projectId);
  const values: string[] = [];
  for (const scope of scopes) {
    const names = [...new Set(secrets.filter((secret) => secret.environmentId === scope).map((secret) => secret.name))];
    if (names.length) for (const secret of vault.resolve(projectId, scope, names).values()) values.push(secret.value);
  }
  return values;
}

const findEnvironment = (db: Db, id: string): Environment | null => {
  try {
    return getEnvironment(db, id);
  } catch {
    return null;
  }
};

/** The job's cases, in the given order, with their current version; a missing and another project's case answer the same code. */
function authorCases(db: Db, projectId: string, ids: string[]): Array<AutomateCase & { id: string; version: number; status: string }> {
  return ids.map((id) => {
    let found: ReturnType<typeof getCase>;
    try {
      found = getCase(db, id);
    } catch {
      throw new InputError("caseIds", "invalid");
    }
    if (found.projectId !== projectId) throw new InputError("caseIds", "invalid");
    const { key, title, objective, preconditions, testData, steps, postconditions, requirementKeys, priority, version, status } = found;
    return { id, key, title, objective, preconditions, testData, steps, postconditions, requirementKeys, priority, version, status };
  });
}

/** IDs among `ids` held by a running or queued authoring or automate job of the project. */
function busyCases(db: Db, projectId: string, ids: string[]): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT c.value AS id FROM agent_jobs j, json_each(j.input, '$.caseIds') c
        WHERE j.project_id = ? AND j.status IN ('running', 'queued') AND j.scenario IN ('author-cases', 'automate-cases')
          AND c.value IN (SELECT value FROM json_each(?))`,
    )
    .all(projectId, JSON.stringify(ids)) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** Checks 8 to 19 of the start (TB-054b 3.7), in that order; reads names only, never a secret value. */
export function authorStart(db: Db, projectId: string, input: Record<string, unknown>): { environment: Environment; cases: Array<AutomateCase & { id: string; version: number }> } {
  const ids = input.caseIds;
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string")) throw new InputError("caseIds", "invalid");
  if (ids.length > MAX_CASES) throw new InputError("caseIds", "too-many-cases");
  if (new Set(ids).size !== ids.length) throw new InputError("caseIds", "invalid");
  const cases = authorCases(db, projectId, ids as string[]);
  const environmentId = input.environmentId;
  if (environmentId === undefined || environmentId === null || environmentId === "") throw new InputError("environmentId", "environment-required");
  const environment = typeof environmentId === "string" ? findEnvironment(db, environmentId) : null;
  if (environment?.projectId !== projectId) throw new InputError("environmentId", "invalid");
  if (environment.production) throw new ConflictError("production-blocked-for-ai");
  const account = getTestAccount(db, environment.id);
  if (!account) throw new ConflictError("test-account-missing");
  if (!account.confirmedAt) throw new ConflictError("confirmation-required");
  requireTestAccountSecrets(db, projectId, environment.id, account.usernameSecret, account.passwordSecret);
  for (const item of cases) if (item.status !== "ready" || item.steps.some((step) => !step.expected.trim())) throw new ConflictError("case-not-ready", item.key);
  const busy = busyCases(db, projectId, ids as string[]);
  const taken = cases.find((item) => busy.has(item.id));
  if (taken) throw new ConflictError("case-busy", taken.key);
  return { environment, cases };
}

/** The start dialog's list (criteria 5, 60, 73): every environment not marked production, in name order, with why it cannot be chosen. */
export function eligibleEnvironments(db: Db, projectId: string) {
  getProject(db, projectId);
  // IFNULL matches the secrets_scope index; both names are env secrets of the environment itself, as requireTestAccountSecrets checks.
  const rows = db
    .prepare(
      `SELECT e.id, e.name, e.base_url AS baseUrl, a.environment_id AS account, a.confirmed_at AS confirmedAt,
              (SELECT COUNT(*) FROM secrets s WHERE s.project_id = e.project_id AND IFNULL(s.environment_id, '') = e.id AND s.kind = 'env'
                  AND s.name IN (a.username_secret, a.password_secret)) AS secrets
         FROM environments e LEFT JOIN environment_test_accounts a ON a.environment_id = e.id
        WHERE e.project_id = ? AND e.production = 0
        ORDER BY e.name COLLATE NOCASE`,
    )
    .all(projectId) as Array<{ id: string; name: string; baseUrl: string; account: string | null; confirmedAt: string | null; secrets: number }>;
  return {
    environments: rows.map(({ id, name, baseUrl, account, confirmedAt, secrets }) => {
      const reason = !account ? "test-account-missing" : !confirmedAt ? "confirmation-required" : secrets < 2 ? "secret-missing" : null;
      return { id, name, baseUrl, ready: reason === null, reason };
    }),
  };
}

/** `queuePosition` and `tokens` of each job answer (TB-054b section 4); tokens are the sum of its pass-cost events, in one query. */
export function jobViews<T extends AgentJob>(db: Db, jobs: T[], position: (id: string) => number | null) {
  const sums = new Map(
    (
      db
        .prepare(
          `SELECT job_id AS id, SUM(json_extract(detail, '$.tokensIn')) AS tokensIn, SUM(json_extract(detail, '$.tokensOut')) AS tokensOut
             FROM agent_events WHERE code = 'pass-cost' AND job_id IN (SELECT value FROM json_each(?)) GROUP BY job_id`,
        )
        .all(JSON.stringify(jobs.map((job) => job.id))) as Array<{ id: string; tokensIn: number | null; tokensOut: number | null }>
    ).map((row) => [row.id, row]),
  );
  return jobs.map((job) => {
    const sum = sums.get(job.id);
    // SUM is null when no pass reported tokens: "not reported".
    const tokens = sum && sum.tokensIn !== null ? { in: sum.tokensIn, out: sum.tokensOut ?? 0 } : null;
    return { ...job, queuePosition: job.status === "queued" ? position(job.id) : null, tokens };
  });
}

/** Where a person-started verify of an authoring job runs (criterion 69): on E, with the account's two secret names. */
export function verifyTarget(db: Db, job: AgentJob): { environmentId: string; secretNames: string[] } {
  const environment = findEnvironment(db, String(job.input.environmentId ?? ""));
  if (environment?.projectId !== job.projectId) throw new ConflictError("environment-changed");
  if (environment.production) throw new ConflictError("production-blocked-for-ai");
  const account = getTestAccount(db, environment.id);
  if (!account) throw new ConflictError("test-account-missing");
  // Cleared by a change of base URL, origins or production mark (ADR 0074 trigger): the admin confirms again first.
  if (!account.confirmedAt) throw new ConflictError("confirmation-required");
  return { environmentId: environment.id, secretNames: [account.usernameSecret, account.passwordSecret] };
}

/**
 * The job's environment guard (ADR 0076 decision 4): `environment-changed` once E's test account is gone or unconfirmed.
 * The ADR 0074 trigger clears confirmed_at on a change of base URL, origins or production mark; the row goes with E. Never throws.
 */
export function accountChanged(db: Db, environmentId: string): string | null {
  try {
    return getTestAccount(db, environmentId)?.confirmedAt ? null : "environment-changed";
  } catch {
    return "environment-changed";
  }
}

/** The first changed path that is a symbolic link in the worktree (it could point anywhere once checked out), or null; a deleted path is skipped. */
export async function linkChange(worktree: string, paths: string[]): Promise<string | null> {
  for (const path of paths) if ((await lstat(join(worktree, path)).catch(() => null))?.isSymbolicLink()) return path;
  return null;
}

/**
 * The first changed path whose entry in the staged tree is not a regular file (a link, mode 120000, or a submodule), or
 * null. The commit takes exactly this tree, so a process the agent left cannot swap the file on disk after staging.
 */
export async function treeLinkChange(repository: string, tree: string, paths: string[]): Promise<string | null> {
  if (!paths.length) return null;
  const listed = await git(["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", "--end-of-options", tree, "--", ...paths], repository);
  for (const entry of listed.split("\0")) {
    const found = /^(\d{6}) \w+ [0-9a-f]+\t([\s\S]*)$/.exec(entry);
    if (found && found[1] !== "100644" && found[1] !== "100755") return found[2]!;
  }
  return null;
}

/** `host:port`, the one origin form of the job log (the proxy sees no scheme); `unknown` for anything that is not http(s). */
const hostPort = (line: BlockLine) => (line.layer === "proxy" ? line.origin : (endpoint(line.origin)?.key ?? "unknown"));

/**
 * The job log's tool and block lines, capped per job (a rework continues the count). The browser's own background
 * traffic repeats, so route and fetch lines are kept to one per layer, origin and hop kind, and `totals()` writes one
 * closing line with the count for each refused more than once; proxy lines arrive that way already. No write ever
 * throws: these run inside the proxy, the route gate and the browser's end, whose clean-up must go on. Origins pass
 * `redact` (a host can carry a secret); `redactWith` widens it once the session's values are known.
 */
export function jobLog(db: Db, jobId: string, redact: (text: string) => string = (text) => text) {
  let written = 0;
  let capped = false;
  try {
    const row = db
      .prepare("SELECT SUM(code IN ('request-blocked', 'tool-refused')) AS lines, SUM(code = 'log-capped') AS capped FROM agent_events WHERE job_id = ?")
      .get(jobId) as { lines: number | null; capped: number | null };
    written = row.lines ?? 0;
    capped = (row.capped ?? 0) > 0;
  } catch {
    // A job row gone: nothing is written below either.
  }
  const event = (code: string, detail: Record<string, string | number | boolean | null> = {}) => {
    try {
      addJobEvent(db, jobId, code, detail);
    } catch {
      // The database closed by a stop, or the job deleted with its project.
    }
  };
  const limited = (code: string, detail: Record<string, string | number | boolean | null>) => {
    if (written >= LOG_CAP) {
      if (!capped) event("log-capped");
      capped = true;
      return;
    }
    written++;
    event(code, detail);
  };
  const repeats = new Map<string, { layer: BlockLine["layer"]; origin: string; redirect: boolean; count: number }>();
  const block = (line: BlockLine) => {
    const origin = redact(hostPort(line));
    if (line.layer === "proxy") return limited("request-blocked", { layer: line.layer, origin, redirect: line.redirect, ...(line.count ? { count: line.count } : {}) });
    const key = `${line.layer} ${origin} ${line.redirect}`;
    const seen = repeats.get(key);
    if (seen) return void seen.count++;
    repeats.set(key, { layer: line.layer, origin, redirect: line.redirect, count: 1 });
    limited("request-blocked", { layer: line.layer, origin, redirect: line.redirect });
  };
  return {
    event,
    /** A capped line that is not a tool or block line (read-denied). */
    capped: limited,
    redactWith: (next: (text: string) => string) => void (redact = next),
    block,
    tool: (line: ToolLogLine) => (line.event === "tool-refused" ? limited("tool-refused", { action: line.action, code: line.code }) : block(line)),
    totals: () => {
      for (const { layer, origin, redirect, count } of repeats.values()) if (count > 1) limited("request-blocked", { layer, origin, redirect, count });
      repeats.clear();
    },
  };
}

/** A tool name from a `permission_denials` entry; never its input. */
const deniedTool = (denial: unknown) => {
  const name = (denial as { tool_name?: unknown } | null)?.tool_name;
  return typeof name === "string" && /^[A-Za-z][\w-]{0,79}$/.test(name) ? name : "unknown";
};

/**
 * The run of an authoring job (TB-054b 3.7 steps 1 to 6), after its worktree exists and before the diff: E read again,
 * the signed-in browser, the redactor, the tool, then one pass per case (a rework: one pass over all with the note).
 * Throws an AgentError with the end code; the cost so far is on the job after every pass. `cleanups` gets a promise that
 * settles once the browser is gone, whatever the ending, so a stop can wait for it.
 */
export async function authorPasses(o: {
  db: Db;
  vault: Vault;
  dataDir: string;
  job: AgentJob;
  provider: Provider;
  cwd: string;
  budgetUsd: number;
  signal: AbortSignal;
  feedback?: string;
  cleanups?: Set<Promise<void>>;
}): Promise<{ costUsd: number; summary: string }> {
  const { db, job } = o;
  // 1. E and its test account, again at the job's turn.
  const environment = findEnvironment(db, String(job.input.environmentId ?? ""));
  if (environment?.projectId !== job.projectId) throw new AgentError("environment-changed");
  if (environment.production) throw new AgentError("production-blocked-for-ai");
  const account = getTestAccount(db, environment.id);
  if (!account?.confirmedAt) throw new AgentError("environment-changed");
  const secretsPresent = () => {
    try {
      requireTestAccountSecrets(db, job.projectId, environment.id, account.usernameSecret, account.passwordSecret);
    } catch {
      throw new AgentError("secret-missing");
    }
  };
  secretsPresent();
  const ids = Array.isArray(job.input.caseIds) ? job.input.caseIds.map(String) : [];
  const cases = authorCases(db, job.projectId, ids);
  const suite = getSuite(db, job.suiteId!);
  const instructions = typeof job.input.instructions === "string" ? job.input.instructions.slice(0, 4000) : "";
  const scratchRoot = join(o.dataDir, "tmp");

  // 2. The browser, signed in; no agent process has started yet (criteria 26, 27).
  const executablePath = await findBrowser(process.env);
  if (!executablePath) throw new AgentError("browser-missing");
  if (o.signal.aborted) throw new AgentError("agent-cancelled");
  // Again with no await before the read: an environment secret removed meanwhile would resolve to a project-wide one.
  secretsPresent();
  const resolved = o.vault.resolve(job.projectId, environment.id, [account.usernameSecret, account.passwordSecret]);
  const username = resolved.get(account.usernameSecret)!.value;
  const password = resolved.get(account.passwordSecret)!.value;
  resolved.clear();
  // 3. The redactor, before the browser opens: every project and E secret value and the account's two values; the
  // session's cookie and storage values join it once the browser is open.
  const values = [...vaultValues(o.vault, job.projectId, [null, environment.id]), username, password];
  const log = jobLog(db, job.id, redactor(values, "[redacted]"));
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));
  o.cleanups?.add(settled);
  try {
    let browser: AgentBrowser;
    try {
      const target = { executablePath, baseUrl: environment.baseUrl, allowedOrigins: environment.allowedOrigins, account, username, password };
      browser = await openAgentBrowser(o.dataDir, target, o.signal, log.block);
    } catch (error) {
      // openAgentBrowser has closed everything and removed its folder before it throws.
      values.length = 0;
      log.totals();
      if (o.signal.aborted) throw new AgentError("agent-cancelled");
      const code = error instanceof SignInFailure ? error.code : "browser-failed";
      if (code === "environment-unreachable") throw new AgentError(code);
      if (SIGN_IN_STEPS.has(code)) throw new AuthorFailure("sign-in-failed", { step: code });
      throw new AgentError("browser-crashed");
    }

    // 4. The tool. The guard, a timer and a lost browser end the job with their own code, not `cancelled` (criteria 32, 33).
    // Everything from here runs inside the try whose finally ends the browser.
    const internal = new AbortController();
    const signal = AbortSignal.any([o.signal, internal.signal]);
    let tool: Awaited<ReturnType<typeof startBrowserTool>> | undefined;
    let mcp: Awaited<ReturnType<typeof writeMcpConfig>> | undefined;
    let timer: NodeJS.Timeout | undefined;
    const end = (code: string) => {
      tool?.ready(false);
      if (!internal.signal.aborted) internal.abort(code);
    };
    const guard = () => {
      const code = accountChanged(db, environment.id);
      if (code) end(code);
      return code;
    };
    /** Throws the code that ended the job: the internal one first, then a cancel. */
    const stopped = (cost = 0) => {
      if (internal.signal.aborted) return new AgentError(String(internal.signal.reason), cost);
      return o.signal.aborted ? new AgentError("agent-cancelled", cost) : null;
    };
    try {
      log.event("browser-launched");
      const redact = redactor([...values, ...browser.stateValues], "[redacted]");
      values.length = 0;
      log.redactWith(redact);
      browser.onLost(() => end("browser-crashed"));
      timer = setInterval(guard, GUARD_MS);
      tool = await startBrowserTool({ allowedOrigins: environment.allowedOrigins, browser: async () => browser, log: log.tool, redact, guard });
      mcp = await writeMcpConfig(scratchRoot, tool);
      guard();

      // 5. The passes.
      const passes = o.feedback ? [cases] : cases.map((item) => [item]);
      const summaries: string[] = [];
      let spent = 0;
      for (const [index, group] of passes.entries()) {
        const early = stopped();
        if (early) throw early;
        const remaining = o.budgetUsd - spent;
        if (remaining <= 0) throw new AgentError("agent-budget-exceeded");
        const key = group.map((item) => item.key).join(",");
        for (const item of group) log.event("case-started", { key: item.key });
        tool.ready(false);
        const prompt =
          authorPrompt({ workingDir: suite.workingDir, baseUrl: environment.baseUrl, usernameVar: account.usernameSecret, passwordVar: account.passwordSecret, cases: group, instructions }) +
          (o.feedback ? REWORK_NOTE + o.feedback : "");
        let ready = false;
        const denied: string[] = [];
        // Never throws: the start check unlocks the tool on system/init, and locks it before any code ends the pass.
        const onEvent = (event: Record<string, unknown>): string | undefined => {
          try {
            const verdict = browserStartCheck(event);
            if (verdict === "ready") {
              ready = true;
              if (!signal.aborted) tool!.ready(true);
              return undefined;
            }
            if (verdict) {
              tool!.ready(false);
              return verdict;
            }
            if (event.type === "result" && Array.isArray(event.permission_denials)) for (const denial of event.permission_denials) denied.push(deniedTool(denial));
            return undefined;
          } catch {
            tool?.ready(false);
            return "agent-failed";
          }
        };
        const record = (costUsd: number, tokens: { in: number; out: number } | null) => {
          spent += costUsd;
          updateJob(db, job.id, { costUsd: job.costUsd + spent });
          log.event("pass-cost", { pass: index + 1, key, costUsd, tokensIn: tokens?.in ?? null, tokensOut: tokens?.out ?? null });
        };
        let result: Awaited<ReturnType<typeof runAgent>>;
        try {
          result = await runAgent({
            provider: o.provider,
            prompt,
            cwd: o.cwd,
            model: job.model || undefined,
            budgetUsd: remaining,
            signal,
            timeoutMs: PASS_MS,
            scratchRoot,
            mcpConfig: mcp.file,
            onEvent,
          });
        } catch (error) {
          tool.ready(false);
          // A pass that failed after spending (a budget stop) keeps its cost; a cancelled pass reports none (ADR 0076).
          const cost = error instanceof AgentError ? error.costUsd : 0;
          if (cost > 0) record(cost, null);
          throw stopped(cost) ?? error;
        }
        tool.ready(false);
        for (const name of denied) log.capped("read-denied", { tool: name });
        record(result.costUsd, result.tokens);
        // Fail closed: a pass that never showed a passing system/init ran with a tool list nobody checked.
        if (!ready) throw new AgentError("start-check-tools");
        const late = stopped();
        if (late) throw late;
        for (const item of group) log.event("case-written", { key: item.key });
        summaries.push(redact(`${key}: ${result.summary}`));
      }
      return { costUsd: spent, summary: summaries.join("\n\n").slice(0, 4000) };
    } finally {
      // 6. Before the diff and on every ending (criterion 20); the log stays open until end() wrote its closing counts.
      clearInterval(timer);
      await mcp?.remove().catch(() => undefined);
      await tool?.close().catch(() => undefined);
      await browser.end().catch(() => undefined);
      log.totals();
    }
  } finally {
    o.cleanups?.delete(settled);
    settle();
  }
}
