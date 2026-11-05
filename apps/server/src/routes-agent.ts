import { aiEnabled, codeJobsAllowed, type Db, getJob, setCodeJobsAllowed, setToolIsolationAllowed, toolIsolationAllowed, getProject, getRemote, getRepository, listJobEvents, listJobs, setAiEnabled, setRemote } from "@test-bench/core";
import { extractText } from "@test-bench/cases";
import { query, type Route } from "./api.ts";
import { HttpError, readBuffer, readJson } from "./http.ts";

const ID = "([0-9a-f-]{36})";

const settings = (db: Db) => ({ enabled: aiEnabled(db), allowToolIsolation: toolIsolationAllowed(db), codeJobs: codeJobsAllowed(db) });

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
      return settings(c.db);
    },
  ],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/jobs$`), (c, [id]) => (getProject(c.db, id!), listJobs(c.db, id!))],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/jobs$`), async (c, [id], r) => c.agent.start(id!, await readJson(r)), 201],
  ["GET", new RegExp(`^/api/v1/jobs/${ID}$`), (c, [id]) => ({ ...getJob(c.db, id!), events: listJobEvents(c.db, id!) })],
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
