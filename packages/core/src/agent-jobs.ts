import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import type { Db } from "./db.ts";
import { getMeta, setMeta } from "./db.ts";
import { notifyJob } from "./notifications.ts";
import { getProject, getRepository, NotFoundError } from "./projects.ts";
import { httpUrl, InputError, secretName, text } from "./validate.ts";

export const SCENARIOS = ["cases-from-requirements", "automate-cases", "triage-failures", "fix-tests", "coverage-gaps", "cases-from-documents", "author-cases"] as const;
export type Scenario = (typeof SCENARIOS)[number];

/**
 * draft → running → review (output waits for a person) → accepted | rejected; write jobs then
 * committed → pushed → merge-request. failed and cancelled end a job at any point. An author-cases job may wait as
 * queued for its project's turn before running (ADR 0076).
 */
export type JobStatus =
  | "queued"
  | "running"
  | "review"
  | "accepted"
  | "rejected"
  | "committed"
  | "pushed"
  | "merge-request"
  | "failed"
  | "cancelled";

export interface AgentJob {
  id: string;
  projectId: string;
  scenario: Scenario;
  title: string;
  status: JobStatus;
  provider: string;
  agent: string;
  model: string;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  errorCode: string | null;
  repositoryId: string | null;
  suiteId: string | null;
  baseBranch: string | null;
  branch: string | null;
  worktree: string | null;
  verifyRunId: string | null;
  commitSha: string | null;
  mergeRequestUrl: string | null;
  costUsd: number;
  createdAt: string;
  updatedAt: string;
}

type Row = Record<string, string | number | null>;

const job = (row: Row): AgentJob => ({
  id: row.id as string,
  projectId: row.project_id as string,
  scenario: row.scenario as Scenario,
  title: row.title as string,
  status: row.status as JobStatus,
  provider: row.provider as string,
  agent: row.agent as string,
  model: row.model as string,
  input: JSON.parse(row.input as string),
  output: row.output ? JSON.parse(row.output as string) : null,
  errorCode: row.error_code as string | null,
  repositoryId: row.repository_id as string | null,
  suiteId: row.suite_id as string | null,
  baseBranch: row.base_branch as string | null,
  branch: row.branch as string | null,
  worktree: row.worktree as string | null,
  verifyRunId: row.verify_run_id as string | null,
  commitSha: row.commit_sha as string | null,
  mergeRequestUrl: row.merge_request_url as string | null,
  costUsd: row.cost_usd as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

/** Workspace-wide AI switch; when off no agent job starts. */
export function aiEnabled(db: Db): boolean {
  return getMeta(db, "ai.enabled") !== "false";
}

export function setAiEnabled(db: Db, enabled: boolean) {
  setMeta(db, "ai.enabled", enabled ? "true" : "false");
  audit(db, enabled ? "ai.enable" : "ai.disable", "workspace");
}

/**
 * Whether code jobs may run on a provider whose isolation is the agent CLI's own permission layer
 * rather than an OS sandbox or container. Off until a person turns it on.
 */
export function toolIsolationAllowed(db: Db): boolean {
  return getMeta(db, "ai.allowToolIsolation") === "true";
}

export function setToolIsolationAllowed(db: Db, allowed: boolean) {
  setMeta(db, "ai.allowToolIsolation", allowed ? "true" : "false");
  audit(db, allowed ? "ai.tool-isolation.allow" : "ai.tool-isolation.forbid", "workspace");
}

/** Whether new code (write) jobs may start. Off until an admin turns it on; text jobs are unaffected. */
export function codeJobsAllowed(db: Db): boolean {
  return getMeta(db, "ai.codeJobs") === "true";
}

export function setCodeJobsAllowed(db: Db, allowed: boolean) {
  setMeta(db, "ai.codeJobs", allowed ? "true" : "false");
  audit(db, allowed ? "ai.code-jobs.allow" : "ai.code-jobs.forbid", "workspace");
}

/**
 * Hosted instances: whether requirement text from documents may be sent to the server's Claude login (TB-058, ADR 0040).
 * Off until an admin turns it on; local instances have no switch, only the notice ticked per start.
 */
export function documentsAllowed(db: Db): boolean {
  return getMeta(db, "ai.documents") === "true";
}

export function setDocumentsAllowed(db: Db, allowed: boolean) {
  setMeta(db, "ai.documents", allowed ? "true" : "false");
  audit(db, allowed ? "ai.documents.allow" : "ai.documents.forbid", "workspace");
}

export function createJob(
  db: Db,
  input: {
    projectId: string;
    scenario: Scenario;
    title: string;
    provider: string;
    agent: string;
    model?: string;
    input: Record<string, unknown>;
    repositoryId?: string | null;
    suiteId?: string | null;
    baseBranch?: string | null;
    status?: "running" | "queued";
    /** Merged into the agent.start audit row; its own keys win, so a detail never changes the row's project. */
    detail?: Record<string, string | number | boolean | null>;
  },
): AgentJob {
  getProject(db, input.projectId);
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO agent_jobs (id, project_id, scenario, title, status, provider, agent, model, input, repository_id, suite_id, base_branch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    input.projectId,
    input.scenario,
    text(input.title, "title", 200),
    input.status === "queued" ? "queued" : "running",
    input.provider,
    input.agent,
    input.model ?? "",
    JSON.stringify(input.input),
    input.repositoryId ?? null,
    input.suiteId ?? null,
    input.baseBranch ?? null,
    now,
    now,
  );
  audit(db, "agent.start", id, { ...input.detail, projectId: input.projectId, scenario: input.scenario, provider: input.provider, agent: input.agent });
  return getJob(db, id);
}

export function getJob(db: Db, id: string): AgentJob {
  const row = db.prepare("SELECT * FROM agent_jobs WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("job");
  return job(row);
}

export function listJobs(db: Db, projectId?: string, limit = 50): AgentJob[] {
  const rows = projectId
    ? db.prepare("SELECT * FROM agent_jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?").all(projectId, limit)
    : db.prepare("SELECT * FROM agent_jobs ORDER BY created_at DESC LIMIT ?").all(limit);
  return (rows as Row[]).map(job);
}

const COLUMNS: Record<string, string> = {
  status: "status",
  output: "output",
  errorCode: "error_code",
  branch: "branch",
  worktree: "worktree",
  verifyRunId: "verify_run_id",
  commitSha: "commit_sha",
  mergeRequestUrl: "merge_request_url",
  costUsd: "cost_usd",
  baseBranch: "base_branch",
};

export function updateJob(
  db: Db,
  id: string,
  changes: Partial<Pick<AgentJob, "status" | "output" | "errorCode" | "branch" | "worktree" | "verifyRunId" | "commitSha" | "mergeRequestUrl" | "costUsd" | "baseBranch">>,
): AgentJob {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, value] of Object.entries(changes)) {
    sets.push(COLUMNS[key]! + " = ?");
    values.push(key === "output" ? JSON.stringify(value) : (value as string | number | null));
  }
  db.prepare("UPDATE agent_jobs SET " + [...sets, "updated_at = ?"].join(", ") + " WHERE id = ?").run(...values, new Date().toISOString(), id);
  if (changes.status === "review" || changes.status === "failed") notifyJob(db, id);
  return getJob(db, id);
}

export function addJobEvent(db: Db, id: string, code: string, detail: Record<string, string | number | boolean | null> = {}) {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE job_id = ?").get(id) as { n: number };
  db.prepare("INSERT INTO agent_events (job_id, seq, at, code, detail) VALUES (?, ?, ?, ?, ?)").run(
    id,
    n,
    new Date().toISOString(),
    code,
    JSON.stringify(detail),
  );
}

export function listJobEvents(db: Db, id: string) {
  getJob(db, id);
  return (db.prepare("SELECT seq, at, code, detail FROM agent_events WHERE job_id = ? ORDER BY seq").all(id) as Row[]).map((row) => ({
    seq: row.seq as number,
    at: row.at as string,
    code: row.code as string,
    detail: JSON.parse(row.detail as string),
  }));
}

export interface RepoRemote {
  provider: "gitlab" | "github";
  baseUrl: string;
  projectPath: string;
  remoteName: string;
  tokenSecret: string;
  /** "Name <email>" used for agent commits. */
  commitAuthor: string;
  /** Agent branches start with this, e.g. "test/ai-", so they pass branch-name hooks. */
  branchPrefix: string;
}

export const DEFAULT_BRANCH_PREFIX = "test/ai-";

export function getRemote(db: Db, repositoryId: string): RepoRemote | null {
  const row = db.prepare("SELECT * FROM repo_remotes WHERE repository_id = ?").get(repositoryId) as Row | undefined;
  return row
    ? {
        provider: row.provider as RepoRemote["provider"],
        baseUrl: row.base_url as string,
        projectPath: row.project_path as string,
        remoteName: row.remote_name as string,
        tokenSecret: row.token_secret as string,
        commitAuthor: row.commit_author as string,
        branchPrefix: row.branch_prefix as string,
      }
    : null;
}

export function setRemote(db: Db, repositoryId: string, input: Record<string, unknown>): RepoRemote {
  const repository = getRepository(db, repositoryId);
  if (input.provider !== "gitlab" && input.provider !== "github") throw new InputError("provider", "invalid");
  const baseUrl = new URL(httpUrl(input.baseUrl, "baseUrl")).origin;
  if (!baseUrl.startsWith("https://")) throw new InputError("baseUrl", "https-required");
  const author = text(input.commitAuthor, "commitAuthor", 200);
  if (!/^[^<>\n]+ <[^<>\s@]+@[^<>\s@]+>$/.test(author)) throw new InputError("commitAuthor", "invalid-author");
  const remoteName = text(input.remoteName ?? "origin", "remoteName", 60);
  const branchPrefix = text(input.branchPrefix || DEFAULT_BRANCH_PREFIX, "branchPrefix", 40);
  if (!/^[a-z0-9]+\/([a-z0-9]+-)*$/.test(branchPrefix)) throw new InputError("branchPrefix", "invalid-branch-prefix");
  // No leading dash: git would read the name as an option.
  if (!/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(remoteName)) throw new InputError("remoteName", "invalid");
  db.prepare(
    "INSERT INTO repo_remotes (repository_id, provider, base_url, project_path, remote_name, token_secret, commit_author, branch_prefix) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repository_id) DO UPDATE SET provider = excluded.provider, base_url = excluded.base_url, project_path = excluded.project_path, remote_name = excluded.remote_name, token_secret = excluded.token_secret, commit_author = excluded.commit_author, branch_prefix = excluded.branch_prefix",
  ).run(
    repositoryId,
    input.provider,
    baseUrl,
    text(input.projectPath, "projectPath", 200),
    remoteName,
    secretName(input.tokenSecret, "tokenSecret"),
    author,
    branchPrefix,
  );
  audit(db, "remote.set", repositoryId, { projectId: repository.projectId, provider: input.provider as string });
  return getRemote(db, repositoryId)!;
}
