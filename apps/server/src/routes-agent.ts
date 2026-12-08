import {
  acceptClean,
  acceptProposal,
  type AgentJob,
  aiEnabled,
  codeJobsAllowed,
  type Db,
  documentsAllowed,
  generationReport,
  getJob,
  getProject,
  getRemote,
  getRepository,
  InputError,
  listJobEvents,
  listJobs,
  listProposals,
  rejectProposal,
  reportCsvRows,
  setAiEnabled,
  setCodeJobsAllowed,
  setDocumentsAllowed,
  setRemote,
  setToolIsolationAllowed,
  toolIsolationAllowed,
} from "@test-bench/core";
import { csvTable, extractText } from "@test-bench/cases";
import { type ApiContext, Download, number, query, type Route } from "./api.ts";
import { eligibleEnvironments, jobViews } from "./authoring.ts";
import { HttpError, readBuffer, readJson } from "./http.ts";
import { localOnly } from "./share.ts";

const ID = "([0-9a-f-]{36})";

/** Jobs with their queue position and tokens (TB-054b). */
const views = (c: ApiContext, jobs: AgentJob[]) => jobViews(c.db, jobs, (id) => c.agent.queuePosition(id));

const settings = (db: Db) => ({ enabled: aiEnabled(db), allowToolIsolation: toolIsolationAllowed(db), codeJobs: codeJobsAllowed(db), documents: documentsAllowed(db) });

export const agentRoutes: Route[] = [
  [
    "GET",
    /^\/api\/v1\/agent\/providers$/,
    async (c) => (await c.agent.providers(true)).map(({ command: _command, ...provider }) => provider),
  ],
  [
    "POST",
    /^\/api\/v1\/agent\/providers\/([a-z-]{1,40})\/verify$/,
    async (c, [id], r) => {
      const body = await readJson(r);
      return c.agent.verifyProvider(id!, typeof body.model === "string" && body.model ? body.model : undefined);
    },
  ],
  [
    "POST",
    /^\/api\/v1\/extract-text$/,
    async (_, __, r) => {
      const result = await extractText(query(r).get("format") ?? "", await readBuffer(r, 10 * 1024 * 1024));
      if (!result.ok) throw new HttpError(400, "import-" + result.code.toLowerCase().replaceAll("_", "-"));
      return { text: result.text };
    },
  ],
  ["GET", /^\/api\/v1\/agent\/settings$/, (c) => settings(c.db)],
  [
    "PUT",
    /^\/api\/v1\/agent\/settings$/,
    async (c, _, r) => {
      const body = await readJson(r);
      if (typeof body.enabled === "boolean") setAiEnabled(c.db, body.enabled);
      if (typeof body.allowToolIsolation === "boolean") setToolIsolationAllowed(c.db, body.allowToolIsolation);
      if (typeof body.codeJobs === "boolean") setCodeJobsAllowed(c.db, body.codeJobs);
      if (typeof body.documents === "boolean") setDocumentsAllowed(c.db, body.documents);
      return settings(c.db);
    },
  ],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/jobs$`), (c, [id]) => (getProject(c.db, id!), views(c, listJobs(c.db, id!)))],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/jobs$`), async (c, [id], r) => views(c, [await c.agent.start(id!, await readJson(r))])[0], 201],
  // TB-054b: the authoring job's environments, local only (a hosted instance answers code-jobs-off on the start).
  ["GET", new RegExp(`^/api/v1/projects/${ID}/authoring-environments$`), localOnly((c, [id]) => eligibleEnvironments(c.db, id!))],
  // TB-058b (ADR 0040): cases from a loaded document; the job runs in the background (202) and leaves proposals.
  ["POST", new RegExp(`^/api/v1/projects/${ID}/generations/estimate$`), async (c, [id], r) => c.agent.generations.estimate(id!, await readJson(r))],
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/generations$`),
    async (c, [id], r) => c.agent.generations.start(id!, await readJson(r), { hosted: c.user !== undefined, accountId: c.user?.id }),
    202,
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/proposals$`),
    (c, [id], r) => {
      const params = query(r);
      return listProposals(c.db, id!, { jobId: params.get("jobId"), status: params.get("status"), limit: number(params.get("limit")), offset: number(params.get("offset")) });
    },
  ],
  // TB-058c (ADR 0050): a person decides each proposal; accepting writes a draft case in the same transaction.
  ["POST", new RegExp(`^/api/v1/proposals/${ID}/accept$`), async (c, [id], r) => acceptProposal(c.db, id!, (await readJson(r)).edits), 201],
  ["POST", new RegExp(`^/api/v1/proposals/${ID}/reject$`), (c, [id]) => rejectProposal(c.db, id!), 204],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/proposals/accept-clean$`), async (c, [id], r) => acceptClean(c.db, id!, (await readJson(r)).jobId)],
  [
    "GET",
    new RegExp(`^/api/v1/jobs/${ID}/report$`),
    async (c, [id], r) => {
      const format = query(r).get("format");
      if (format !== null && format !== "json" && format !== "csv") throw new InputError("format", "invalid");
      const report = generationReport(c.db, id!);
      // File names from the id only: a document name is user text.
      if (format === "json") return new Download(Buffer.from(JSON.stringify(report, null, 2), "utf8"), "application/json; charset=utf-8", `rules-report-${id!.slice(0, 8)}.json`);
      if (format === "csv") return new Download(await csvTable(reportCsvRows(report)), "text/csv; charset=utf-8", `rules-report-${id!.slice(0, 8)}.csv`);
      return report;
    },
  ],
  ["GET", new RegExp(`^/api/v1/jobs/${ID}$`), (c, [id]) => ({ ...views(c, [getJob(c.db, id!)])[0], events: listJobEvents(c.db, id!) })],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/cancel$`), (c, [id]) => c.agent.cancel(id!), 204],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/accept$`), async (c, [id], r) => c.agent.accept(id!, (await readJson(r)).indexes)],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/acknowledge$`), (c, [id]) => c.agent.acknowledge(id!)],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/reject$`), async (c, [id]) => c.agent.reject(id!), 204],
  ["GET", new RegExp(`^/api/v1/jobs/${ID}/diff$`), (c, [id]) => c.agent.diff(id!)],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/verify$`), async (c, [id]) => c.agent.verify(id!), 201],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/revert-hunks$`), async (c, [id], r) => c.agent.revertHunks(id!, (await readJson(r)).hunks)],
  [
    "POST",
    new RegExp(`^/api/v1/jobs/${ID}/request-changes$`),
    async (c, [id], r) => {
      const body = await readJson(r);
      return c.agent.requestChanges(id!, body.note, body.hunks);
    },
    // Accepted: the agent works in the background; the job page follows it.
    202,
  ],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/commit$`), async (c, [id], r) => c.agent.commit(id!, (await readJson(r)).message)],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/push$`), (c, [id]) => c.agent.push(id!)],
  ["POST", new RegExp(`^/api/v1/jobs/${ID}/merge-request$`), async (c, [id], r) => c.agent.mergeRequest(id!, await readJson(r))],
  ["GET", new RegExp(`^/api/v1/repositories/${ID}/remote$`), (c, [id]) => (getRepository(c.db, id!), getRemote(c.db, id!))],
  ["PUT", new RegExp(`^/api/v1/repositories/${ID}/remote$`), async (c, [id], r) => setRemote(c.db, id!, await readJson(r))],
];
