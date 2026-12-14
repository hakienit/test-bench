import type { FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createEnvironment,
  createSuite,
  deleteSuite,
  flakyCases,
  getRun,
  getSuite,
  suiteKind,
  InputError,
  listEvents,
  listResults,
  listRuns,
  listSuites,
  type ResultStep,
  type Run,
  runCodes,
  type RunRecord,
  runUploads,
  updateSuite,
  createProject,
  type Db,
  deleteEnvironment,
  deleteProject,
  deleteRepository,
  getProject,
  getTesterName,
  searchAudit,
  withActor,
  type Actor,
  listEnvironments,
  listProjects,
  listRepositories,
  updateEnvironment,
  updateProject,
  LEAD,
  setMember,
  transaction,
  type User,
  createSampleProject,
  sampleProjectId,
  aiBudgetCeiling,
  deleteTestAccount,
  getTestAccount,
  setAiBudgetCeiling,
  setTestAccount,
} from "@test-bench/core";
import { csvTable } from "@test-bench/cases";
import type { Vault } from "@test-bench/vault";
import { authorize, visibleProjects } from "./access.ts";
import { HttpError, json, readJson } from "./http.ts";
import { accountRoutes } from "./routes-accounts.ts";
import type { AgentManager } from "./agent.ts";
import { agentRoutes } from "./routes-agent.ts";
import { dashboardRoutes } from "./routes-dashboard.ts";
import { documentRoutes } from "./routes-documents.ts";
import { reportRoutes } from "./routes-reports.ts";
import { reviewRoutes } from "./routes-review.ts";
import { artifactRoutes } from "./routes-artifacts.ts";
import type { BrowserRelay } from "./browser.ts";
import { browserRoutes } from "./routes-browser.ts";
import { ownerIds, removeOwnerFolders } from "./artifacts.ts";
import { managementRoutes } from "./routes-management.ts";
import { notificationRoutes } from "./routes-notifications.ts";
import { scheduleRoutes } from "./routes-schedules.ts";
import { findingRoutes } from "./routes-findings.ts";
import { accessibilityRoutes } from "./routes-accessibility.ts";
import { workbookRoutes } from "./routes-workbook.ts";
import {
  addRepository,
  connectRepository,
  disconnectRepository,
  isMember,
  listProjectRepositories,
  listRepositoryStates,
  repositoryJob,
  setRepositoryGit,
} from "./repositories.ts";
import type { RunManager } from "./runs.ts";
import { cancelClone, cloneRepository, gitSetup, pickFolder } from "./local-clone.ts";
import { cancelSetup, getSetupSettings, putSetupSettings, runRepositorySetup, startSetup } from "./local-setup.ts";
import { localOnly } from "./share.ts";
import { checkSignIn } from "./sign-in.ts";
import { createStarterTests } from "./starter-tests.ts";

export interface ApiContext {
  db: Db;
  vault: Vault;
  runs: RunManager;
  agent: AgentManager;
  dataDir: string;
  version: string;
  /** Hosted instances: the signed-in account and its session token; unset on a local instance. */
  user?: User;
  session?: string;
  /** Hosted: the `pdf` container's socket (`--pdf-socket`); unset prints with a local browser. */
  pdfSocket?: string;
  /** Hosted: hosts a GitLab token may be sent to (`--git-hosts`); empty or unset refuses every connect. */
  gitHosts?: string[];
  /** Local: the user's SSH agent socket (`--ssh-auth-sock`), only for clone git children (ADR 0022). */
  sshAuthSock?: string;
  /** Local, started by the desktop shell: opens the native folder dialog; null when cancelled. */
  pickFolder?: () => Promise<string | null>;
  /** Local, started by the desktop shell: opens the native open-file dialog for a workbook (TB-055a), in `folder` when given; null when cancelled. */
  pickWorkbook?: (folder: string | null) => Promise<string | null>;
  /** Local, started by the desktop shell: asks it to open a trace in its viewer window (ADR 0027); false when the channel closed. */
  openTrace?: (viewer: string, trace: string) => boolean;
  /** Local, started by the desktop shell: the manual browser view (TB-053, ADR 0037). */
  browser?: BrowserRelay;
}

/** A binary answer (run screenshots) instead of JSON. */
export class FileReply {
  readonly buffer: Buffer;
  readonly type: string;
  constructor(buffer: Buffer, type: string) {
    this.buffer = buffer;
    this.type = type;
  }
}

/** A JSON answer whose status the handler picks (201 created now, 200 already there). */
export class Reply {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    this.status = status;
    this.body = body;
  }
}

const headerName = (filename: string) => filename.replace(/[^\w.-]+/g, "-");

/** A generated download (exports and reports). */
export class Download {
  readonly buffer: Buffer;
  readonly type: string;
  readonly filename: string;
  constructor(buffer: Buffer, type: string, filename: string) {
    this.buffer = buffer;
    this.type = type;
    this.filename = headerName(filename);
  }
}

/** A stored file streamed from an open handle (evidence): never buffered whole; `inline` only for images and videos. */
export class FileStream {
  readonly handle: FileHandle;
  readonly size: number;
  readonly type: string;
  readonly filename: string;
  readonly inline: boolean;
  constructor(handle: FileHandle, size: number, type: string, filename: string, inline: boolean) {
    this.handle = handle;
    this.size = size;
    this.type = type;
    this.filename = headerName(filename);
    this.inline = inline;
  }
}

/** A streamed archive (evidence bundles, ADR 0041): chunked, no length; an error of the stream cuts the response. */
export class ZipReply {
  readonly stream: Readable;
  readonly filename: string;
  constructor(stream: Readable, filename: string) {
    this.stream = stream;
    this.filename = headerName(filename);
  }
}

export function query(request: IncomingMessage) {
  return new URL(request.url ?? "", "http://local").searchParams;
}

export function number(value: string | null): number | undefined {
  return value === null || !/^\d{1,6}$/.test(value) ? undefined : Number(value);
}

/** `environmentId`: absent is undefined (any), "none" is null (runs without one), a uuid-shaped value (a deleted environment's included) is itself. */
export function environmentParam(q: URLSearchParams): string | null | undefined {
  const environment = q.get("environmentId");
  if (environment !== null && environment !== "none" && !/^[0-9a-f-]{36}$/.test(environment)) throw new InputError("environmentId", "invalid");
  return environment === null ? undefined : environment === "none" ? null : environment;
}

/** A `YYYY-MM-DD` date or a UTC timestamp, as an ISO string; empty means none, anything else is refused. */
export function isoDate(value: string | null, field: string): string | undefined {
  if (value === null || value === "") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{3})?)?Z)?$/.test(value) || Number.isNaN(Date.parse(value))) throw new InputError(field, "invalid");
  return new Date(value).toISOString();
}

function overview(c: ApiContext, visible: Set<string> | null) {
  const db = c.db;
  const latest = db
    .prepare(
      `SELECT r.* FROM runs r
        WHERE r.suite_id IS NOT NULL
          AND r.rowid = (SELECT rowid FROM runs WHERE suite_id = r.suite_id ORDER BY created_at DESC, rowid DESC LIMIT 1)`,
    )
    .all() as Array<Record<string, unknown>>;
  return listProjects(db)
    .filter((project) => !visible || visible.has(project.id))
    .map((project) => ({
    project,
    suites: listSuites(db, project.id).map((suite) => {
      const run = latest.find((row) => row.suite_id === suite.id);
      return { suite: { id: suite.id, name: suite.name, kind: suite.kind }, latestRun: run ? shownRun(c, getRun(db, run.id as string)) : null };
    }),
  }));
}

/**
 * Hosted runs on a GitLab-connected repository carry the code they used (TB-004); the commit id only for those who see
 * the repository's commit. Local runs of a clone made by Test Bench carry theirs as stored (TB-043). Every other run is
 * returned as it was.
 */
function withCode(c: ApiContext, runs: Run[]) {
  const codes = runCodes(c.db, runs.map((run) => run.id));
  if (!c.user) return runs.map((run) => (codes.has(run.id) ? { ...run, code: codes.get(run.id) } : run));
  const members = new Map<string, boolean>();
  return runs.map((run) => {
    if (!members.has(run.projectId)) members.set(run.projectId, isMember(c, run.projectId));
    const member = members.get(run.projectId)!;
    const shown = { ...run, record: shownRecord(c, run.record, member) };
    const code = codes.get(run.id);
    if (!code) return shown;
    const { commit, ...rest } = code;
    return { ...shown, code: member ? code : rest };
  });
}

/**
 * The run record as the account may read it (TB-052): an external account sees the environment's name only (no base
 * URL, production flag or app version); the test commit shows only to those who see the run code's commit (isMember).
 */
function shownRecord(c: ApiContext, record: RunRecord | null, member: boolean) {
  if (!record || !c.user) return record;
  const { environment, appVersion, testCommit, ...rest } = record;
  const external = c.user.kind === "external";
  return {
    ...rest,
    environment: environment && (external ? { name: environment.name } : environment),
    ...(external ? {} : { appVersion }),
    ...(member ? { testCommit } : {}),
  };
}

/** A run outside the run routes (overview, live, exports) with its record as the account may read it. */
export function shownRun(c: ApiContext, run: Run) {
  return { ...run, record: shownRecord(c, run.record, isMember(c, run.projectId)) };
}

/**
 * Results as the account may read them (TB-052): an external account gets step titles and statuses but not a step's
 * error text, which is raw tool output. Internal staff and local mode keep it.
 */
export function shownSteps<T extends { steps: ResultStep[] | null }>(c: ApiContext, items: T[]): T[] {
  if (c.user?.kind !== "external") return items;
  return items.map((item) => (item.steps ? { ...item, steps: item.steps.map(({ error: _error, ...step }) => step) } : item));
}

export type Handler = (
  context: ApiContext,
  params: string[],
  request: IncomingMessage,
) => unknown | Promise<unknown>;

const ID = "([0-9a-f-]{36})";
const RUN = "(RUN-[0-9TZ]+-[A-F0-9]{8})";
export type Route = [method: string, pattern: RegExp, handler: Handler, status?: number];

export const routes: Route[] = [
  [
    "GET",
    /^\/api\/v1\/health$/,
    // Where the data lives and how it is keyed is for the local user and hosted admins only.
    (c) => (c.user && !c.user.admin ? { ok: true, version: c.version } : { ok: true, version: c.version, dataDir: c.dataDir, vault: c.vault.provider }),
  ],
  [
    "GET",
    /^\/api\/v1\/projects$/,
    (c) => {
      const visible = visibleProjects(c);
      const projects = listProjects(c.db).filter((project) => !visible || visible.has(project.id));
      // TB-057: the sample project is local mode only; hosted lists stay as they were.
      const sample = c.user ? null : sampleProjectId(c.db);
      return sample ? projects.map((project) => (project.id === sample ? { ...project, sample: true } : project)) : projects;
    },
  ],
  // TB-057, ADR 0054: local mode only (404 on hosted before any write); the body is never read.
  [
    "POST",
    /^\/api\/v1\/sample-project$/,
    localOnly((c) => {
      const { id, created } = createSampleProject(c.db);
      return new Reply(created ? 201 : 200, { id });
    }),
  ],
  [
    "POST",
    /^\/api\/v1\/projects$/,
    async (c, _, r) => {
      const body = await readJson(r);
      if (!c.user) return createProject(c.db, body);
      // Every hosted project starts with a lead: the account named, or the admin who creates it.
      const lead = typeof body.lead === "string" && body.lead ? body.lead : c.user.username;
      return transaction(c.db, () => {
        const project = createProject(c.db, body);
        setMember(c.db, project.id, { username: lead, roleId: LEAD });
        return project;
      });
    },
    201,
  ],
  ["GET", new RegExp(`^/api/v1/projects/${ID}$`), (c, [id]) => getProject(c.db, id!)],
  ["PATCH", new RegExp(`^/api/v1/projects/${ID}$`), async (c, [id], r) => updateProject(c.db, id!, await readJson(r))],
  [
    "DELETE",
    new RegExp(`^/api/v1/projects/${ID}$`),
    async (c, [id]) => {
      // The queue knows jobs the rows do not show (an adopt keeps its state): any of them keeps the project.
      if (listRepositories(c.db, id!).some((repository) => c.runs.repositoryBusy(repository.id))) throw new InputError("project", "project-busy");
      const owners = ownerIds(c.db, { projectId: id! });
      deleteProject(c.db, id!);
      await removeOwnerFolders(c, owners);
    },
    204,
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/export$`),
    // Secret-free by construction: names and scopes only.
    (c, [id]) => ({
      format: "test-bench.project.v1",
      project: getProject(c.db, id!),
      environments: listEnvironments(c.db, id!),
      repositories: listRepositories(c.db, id!),
      secrets: c.vault.list(id!).map(({ name, kind, environmentId }) => ({ name, kind, environmentId })),
    }),
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/environments$`),
    // An external account picks an environment by name: addresses, origins and the production flag are for staff.
    (c, [id]) => {
      const items = listEnvironments(c.db, id!);
      return c.user?.kind === "external" ? items.map(({ id, name }) => ({ id, name })) : items;
    },
  ],
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/environments$`),
    async (c, [id], r) => createEnvironment(c.db, id!, await readJson(r)),
    201,
  ],
  [
    "PATCH",
    new RegExp(`^/api/v1/environments/${ID}$`),
    async (c, [id], r) => {
      const environment = updateEnvironment(c.db, id!, await readJson(r));
      // An open manual browser on it follows the change now, not at its next action (TB-053).
      if (!environment.manualBrowser || environment.production) c.browser?.endEnvironment(id!);
      else if (c.browser?.session?.environmentId === id) c.browser?.refresh(environment);
      return environment;
    },
  ],
  [
    "DELETE",
    new RegExp(`^/api/v1/environments/${ID}$`),
    (c, [id]) => {
      deleteEnvironment(c.db, id!);
      c.browser?.endEnvironment(id!);
    },
    204,
  ],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/repositories$`), listProjectRepositories],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/repositories$`), addRepository, 201],
  [
    "DELETE",
    new RegExp(`^/api/v1/repositories/${ID}$`),
    (c, [id]) => {
      // A clone or install still writes into the row and the folder.
      if (c.runs.repositoryBusy(id!)) throw new HttpError(409, "repository-busy");
      deleteRepository(c.db, id!);
    },
    204,
  ],
  // Hosted GitLab connections (TB-003); a local instance answers 404.
  ["POST", new RegExp(`^/api/v1/projects/${ID}/repositories/connect$`), connectRepository, 201],
  ["PUT", new RegExp(`^/api/v1/repositories/${ID}/git$`), setRepositoryGit],
  ["DELETE", new RegExp(`^/api/v1/repositories/${ID}/git$`), disconnectRepository, 204],
  ["POST", new RegExp(`^/api/v1/repositories/${ID}/git/jobs$`), repositoryJob, 202],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/repository-states$`), listRepositoryStates],
  // Local clones over SSH (TB-042); a hosted instance answers 404.
  ["GET", /^\/api\/v1\/git-setup$/, gitSetup],
  ["POST", /^\/api\/v1\/folder-picker$/, pickFolder],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/repositories/clone$`), cloneRepository, 201],
  ["POST", new RegExp(`^/api/v1/repositories/${ID}/clone/cancel$`), cancelClone],
  // Local repository setup (TB-095, ADR 0085); a hosted instance answers 404.
  ["POST", new RegExp(`^/api/v1/repositories/${ID}/setup$`), startSetup],
  ["POST", new RegExp(`^/api/v1/repositories/${ID}/setup/cancel$`), cancelSetup],
  ["GET", /^\/api\/v1\/settings\/repository-setup$/, getSetupSettings],
  ["PUT", /^\/api\/v1\/settings\/repository-setup$/, putSetupSettings],
  // Starter tests (TB-074, ADR 0059); a hosted instance answers 404.
  ["POST", new RegExp(`^/api/v1/environments/${ID}/starter-tests$`), createStarterTests, 201],
  // Environment test account (TB-054a, ADR 0074): the access rule runs first, then a hosted instance answers 404.
  ["GET", new RegExp(`^/api/v1/environments/${ID}/test-account$`), localOnly((c, [id]) => ({ testAccount: getTestAccount(c.db, id!) }))],
  ["PUT", new RegExp(`^/api/v1/environments/${ID}/test-account$`), localOnly(async (c, [id], r) => setTestAccount(c.db, id!, await readJson(r)))],
  ["DELETE", new RegExp(`^/api/v1/environments/${ID}/test-account$`), localOnly((c, [id]) => void deleteTestAccount(c.db, id!)), 204],
  ["POST", new RegExp(`^/api/v1/environments/${ID}/test-account/check$`), checkSignIn],
  // The project's AI budget ceiling (TB-054a): caps every AI workbench job, local and hosted.
  ["GET", new RegExp(`^/api/v1/projects/${ID}/ai-budget$`), (c, [id]) => (getProject(c.db, id!), { ceiling: aiBudgetCeiling(c.db, id!) })],
  [
    "PUT",
    new RegExp(`^/api/v1/projects/${ID}/ai-budget$`),
    async (c, [id], r) => {
      const body = await readJson(r);
      return { ceiling: setAiBudgetCeiling(c.db, id!, body.ceiling) };
    },
  ],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/secrets$`), (c, [id]) => c.vault.list(id!)],
  [
    "PUT",
    new RegExp(`^/api/v1/projects/${ID}/secrets$`),
    async (c, [id], r) => {
      const body = await readJson(r);
      return c.vault.set({
        projectId: id!,
        environmentId: typeof body.environmentId === "string" ? body.environmentId : null,
        name: body.name,
        kind: body.kind,
        value: body.value,
      });
    },
  ],
  ["DELETE", new RegExp(`^/api/v1/secrets/${ID}$`), (c, [id]) => c.vault.delete(id!), 204],
  ["GET", /^\/api\/v1\/overview$/, (c) => overview(c, visibleProjects(c))],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/suites$`), (c, [id]) => listSuites(c.db, id!)],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/suites$`), async (c, [id], r) => createSuite(c.db, id!, await readJson(r)), 201],
  ["GET", new RegExp(`^/api/v1/suites/${ID}$`), (c, [id]) => getSuite(c.db, id!)],
  ["PATCH", new RegExp(`^/api/v1/suites/${ID}$`), async (c, [id], r) => updateSuite(c.db, id!, await readJson(r))],
  ["DELETE", new RegExp(`^/api/v1/suites/${ID}$`), (c, [id]) => deleteSuite(c.db, id!), 204],
  ["GET", new RegExp(`^/api/v1/suites/${ID}/flaky$`), (c, [id]) => (getSuite(c.db, id!), flakyCases(c.db, id!))],
  [
    "POST",
    new RegExp(`^/api/v1/suites/${ID}/runs$`),
    async (c, [id], r) => {
      const body = await readJson(r);
      // Hosted runs execute in the launcher's containers: no window can open where the person is (ADR 0045).
      if (body.headed === true && c.user) throw new InputError("headed", "headed-not-available");
      const input = {
        suiteId: id!,
        target: typeof body.target === "string" ? body.target : undefined,
        environmentId: typeof body.environmentId === "string" ? body.environmentId : body.environmentId === null ? null : undefined,
        options: { workers: body.workers, retries: body.retries, headed: body.headed },
        confirmProduction: typeof body.confirmProduction === "string" ? body.confirmProduction : undefined,
      };
      return body.caseIds === undefined ? c.runs.enqueue(input) : c.runs.runCases({ ...input, caseIds: body.caseIds });
    },
    201,
  ],
  [
    "GET",
    /^\/api\/v1\/runs$/,
    (c, _, r) => {
      const q = query(r);
      const visible = visibleProjects(c);
      // A uuid (a deleted environment's included) or "none"; the project filter above still bounds what it can reach.
      const page = listRuns(c.db, {
        projectIds: visible ? [...visible] : undefined,
        environmentId: environmentParam(q),
        projectId: q.get("projectId") ?? undefined,
        suiteId: q.get("suiteId") ?? undefined,
        status: q.get("status") ?? undefined,
        from: isoDate(q.get("from"), "from"),
        to: isoDate(q.get("to"), "to"),
        limit: number(q.get("limit")),
        offset: number(q.get("offset")),
      });
      return { ...page, items: withCode(c, page.items) };
    },
  ],
  [
    "GET",
    /^\/api\/v1\/queue$/,
    (c) => {
      const visible = visibleProjects(c);
      return { queued: c.runs.queued().filter((id) => !visible || visible.has(getRun(c.db, id).projectId)) };
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/runs/${RUN}$`),
    (c, [id]) => {
      const run = getRun(c.db, id!);
      return {
        ...withCode(c, [run])[0]!,
        // TB-077: the run page shows the Performance panel for "lighthouse" only.
        suiteKind: suiteKind(c.db, run),
        // TB-083c: how many uploads a keyed CI run merged; null for a run without a run key. The key is never returned.
        uploads: runUploads(c.db, id!),
        progress: c.runs.progress(id!),
        queuePosition: c.runs.queued().indexOf(id!),
        // Step titles are the tests' raw tool calls: internal only, as the frame (ADR 0045).
        ...(c.user?.kind === "external" ? {} : { live: c.runs.live(id!) }),
        // TB-095, local only: the run page names the setup's state when the test tool is missing.
        ...(c.user ? {} : { repositorySetup: runRepositorySetup(c, run) }),
      };
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/runs/${RUN}/frame$`),
    (c, [id]) => {
      getRun(c.db, id!);
      const frame = c.runs.frame(id!);
      if (!frame) throw new HttpError(404, "no-live-frame");
      return new FileReply(frame, "image/jpeg");
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/runs/${RUN}/results$`),
    (c, [id], r) => {
      const q = query(r);
      const status = q.get("status");
      const page = listResults(c.db, id!, {
        status: status && ["passed", "flaky", "failed", "skipped"].includes(status) ? status : undefined,
        search: q.get("search")?.slice(0, 100) || undefined,
        limit: number(q.get("limit")),
        offset: number(q.get("offset")),
      });
      return { ...page, items: shownSteps(c, page.items) };
    },
  ],
  ["GET", new RegExp(`^/api/v1/runs/${RUN}/events$`), (c, [id], r) => (getRun(c.db, id!), listEvents(c.db, id!, number(query(r).get("since")) ?? -1))],
  ["POST", new RegExp(`^/api/v1/runs/${RUN}/cancel$`), (c, [id]) => c.runs.cancel(id!), 204],
  [
    "POST",
    new RegExp(`^/api/v1/runs/${RUN}/rerun-failed$`),
    // A body is optional: callers that send none keep working; production needs { confirmProduction: <the environment id> }.
    async (c, [id], r) => {
      const { confirmProduction } = r.headers["content-type"] ? await readJson(r) : ({} as Record<string, unknown>);
      return c.runs.rerunFailed(id!, { confirmProduction: typeof confirmProduction === "string" ? confirmProduction : undefined });
    },
    201,
  ],
  [
    "GET",
    /^\/api\/v1\/audit$/,
    // TB-072: filters, paging by id, and a CSV or JSON Lines download of at most 10,000 rows (ADR 0056).
    async (c, _, r) => {
      const q = query(r);
      // Ids grow forever (the log is never pruned): longer than number()'s six digits.
      const whole = (field: string) => {
        const value = q.get(field);
        if (value === null) return undefined;
        if (!/^\d{1,15}$/.test(value)) throw new InputError(field, "invalid");
        return Number(value);
      };
      const format = q.get("format");
      if (format !== null && format !== "csv" && format !== "jsonl") throw new InputError("format", "invalid");
      const filters = {
        projectId: q.get("projectId") ?? undefined,
        action: q.get("action") ?? undefined,
        actor: q.get("actor") ?? undefined,
        actorKind: q.get("actorKind") ?? undefined,
        from: isoDate(q.get("from"), "from"),
        to: isoDate(q.get("to"), "to"),
        before: whole("before"),
        limit: whole("limit"),
      };
      if (!format) return searchAudit(c.db, filters);
      const entries = searchAudit(c.db, filters, 10_000);
      const filename = `audit-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}.${format}`;
      if (format === "jsonl") return new Download(Buffer.from(entries.map((entry) => JSON.stringify(entry) + "\n").join(""), "utf8"), "application/x-ndjson; charset=utf-8", filename);
      const rows = entries.map((entry) => [entry.id, entry.at, entry.action, entry.target, entry.projectId, entry.actor?.kind, entry.actor?.name, JSON.stringify(entry.detail)]);
      return new Download(await csvTable([["id", "at", "action", "target", "project_id", "actor_kind", "actor_name", "detail"], ...rows]), "text/csv; charset=utf-8", filename);
    },
  ],
];

/** Who a request acts as (ADR 0056): the signed-in account; locally the tester name, empty when unset. Never request input. */
const actorOf = (c: ApiContext): Actor =>
  c.user ? { kind: "account", id: c.user.id, name: c.user.username } : { kind: "local", id: null, name: getTesterName(c.db) ?? "" };

export function handleApi(context: ApiContext, request: IncomingMessage, response: ServerResponse, path: string) {
  return withActor(actorOf(context), () => dispatch(context, request, response, path));
}

async function dispatch(context: ApiContext, request: IncomingMessage, response: ServerResponse, path: string) {
  let pathMatched = false;
  for (const [method, pattern, handler, status = 200] of [...routes, ...accountRoutes, ...managementRoutes, ...documentRoutes, ...agentRoutes, ...dashboardRoutes, ...reportRoutes, ...reviewRoutes, ...artifactRoutes, ...browserRoutes, ...notificationRoutes, ...scheduleRoutes, ...findingRoutes, ...accessibilityRoutes, ...workbookRoutes]) {
    const match = pattern.exec(path);
    if (!match) continue;
    pathMatched = true;
    if (method !== request.method) continue;
    authorize(context, method, path);
    const result = await handler(context, match.slice(1), request);
    if (result instanceof FileStream) {
      response.writeHead(200, {
        "Content-Type": result.type,
        "Content-Length": result.size,
        "Content-Disposition": `${result.inline ? "inline" : "attachment"}; filename="${result.filename}"`,
      });
      // Never more than the size just sent, even when the file grows meanwhile; the stream closes the handle.
      if (result.size) await pipeline(result.handle.createReadStream({ start: 0, end: result.size - 1 }), response);
      else {
        await result.handle.close();
        response.end();
      }
    } else if (result instanceof ZipReply) {
      response.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${result.filename}"` });
      await pipeline(result.stream, response);
    } else if (result instanceof FileReply) {
      response.writeHead(200, { "Content-Type": result.type });
      response.end(result.buffer);
    } else if (result instanceof Download) {
      response.writeHead(200, {
        "Content-Type": result.type,
        "Content-Disposition": `attachment; filename="${result.filename}"`,
      });
      response.end(result.buffer);
    } else if (result instanceof Reply) json(response, result.status, result.body);
    else if (status === 204) {
      response.writeHead(204);
      response.end();
    } else json(response, status, result);
    return;
  }
  throw new HttpError(pathMatched ? 405 : 404, pathMatched ? "method-not-allowed" : "not-found");
}
