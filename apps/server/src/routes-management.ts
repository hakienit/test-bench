import {
  canonicalCases,
  caseVersions,
  addCycleItems,
  assignCycleItems,
  closeCycle,
  compareRun,
  createCase,
  createCycle,
  createIngestToken,
  createPlan,
  createRequirement,
  cycleItems,
  deleteCase,
  deleteCycle,
  deleteDefect,
  deleteIngestToken,
  deletePlan,
  deleteRequirement,
  freezePlan,
  getCase,
  getCycle,
  getCycleItem,
  getPlan,
  getProject,
  getRequirement,
  getRun,
  getTesterName,
  getTracker,
  type HistorySummary,
  latestAutomatedResult,
  importCanonicalCases,
  InputError,
  linkDefect,
  listCases,
  listCycles,
  listDefects,
  listIngestTokens,
  listPlans,
  listQuarantine,
  listRequirements,
  recordResults,
  removeCycleItem,
  removeQuarantine,
  gateRuleHistory,
  gateRules,
  gateView,
  overrideGate,
  planBaseline,
  planReadiness,
  recordDecision,
  revisePlan,
  runAccessibility,
  runLoad,
  runPerformance,
  saveGateRules,
  setQuarantine,
  setTracker,
  multilineText,
  projectAccess,
  text,
  traceability,
  updateCase,
  updatePlan,
} from "@test-bench/core";
import { instructionLike } from "@test-bench/agent";
import { caseTemplate, EXPORT_FORMATS, type ExportFormat, importCases } from "@test-bench/cases";
import { type ApiContext, Download, query, type Route, shownSteps } from "./api.ts";
import { HttpError, readBuffer, readJson } from "./http.ts";
import {
  afterCaseDelete,
  afterCaseSave,
  deleteShare,
  getShare,
  getTester,
  joinShare,
  putShare,
  putTester,
  resolveShareItem,
  syncShare,
} from "./share.ts";
import { createIssue } from "./trackers.ts";
import { ownerIds, removeOwnerFolders } from "./artifacts.ts";
import { importLoad } from "./load.ts";
import { importAccessibilityFile } from "./accessibility.ts";

const ID = "([0-9a-f-]{36})";
const RUN = "(RUN-[0-9TZ]+-[A-F0-9]{8})";
const KEY = "([A-Za-z0-9-]{1,60})";

/** External accounts never receive a case's automation link (ADR 0029): every route returning a case to one goes through this. */
export function withoutLink<T extends { automation?: unknown }>(c: ApiContext, item: T): T | Omit<T, "automation"> {
  if (c.user?.kind !== "external") return item;
  const { automation: _, ...rest } = item;
  return rest;
}

/** External accounts never learn who works on a project (ADR 0031/0033): executor, history and assignee names become null. */
export function withoutPeople<T extends { executedBy: string | null; executedByName: string | null; history?: HistorySummary[] }>(c: ApiContext, item: T): T {
  if (c.user?.kind !== "external") return item;
  const history = item.history?.map((entry) => ({ ...entry, executedBy: null, executedByName: null }));
  return { ...item, executedBy: null, executedByName: null, ...(history && { history }), ...("assignee" in item && { assignee: null }) };
}

/** The cycle's free-text tester names a person too: null for external accounts, like withoutPeople. */
export function withoutTester<T extends { tester: string }>(c: ApiContext, cycle: T): Omit<T, "tester"> & { tester: string | null } {
  return c.user?.kind === "external" ? { ...cycle, tester: null } : cycle;
}

/** Read options of a plan: an external account gets no person's name. */
const people = (c: ApiContext) => ({ external: c.user?.kind === "external" });

function format(value: string | null): ExportFormat {
  if (!value || !(EXPORT_FORMATS as readonly string[]).includes(value)) throw new InputError("format", "invalid");
  return value as ExportFormat;
}

export const managementRoutes: Route[] = [
  // Case repository
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/cases$`),
    (c, [id], r) => {
      const q = query(r);
      return listCases(c.db, id!, {
        search: q.get("search")?.slice(0, 100) || undefined,
        folder: q.get("folder") ?? undefined,
        status: q.get("status") ?? undefined,
        priority: q.get("priority") ?? undefined,
        tag: q.get("tag") ?? undefined,
        executionType: q.get("executionType") ?? undefined,
      }).map((item) => withoutLink(c, item));
    },
  ],
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/cases$`),
    async (c, [id], r) => {
      const item = createCase(c.db, id!, await readJson(r));
      await afterCaseSave(c, item.id);
      return item;
    },
    201,
  ],
  ["GET", new RegExp(`^/api/v1/cases/${ID}$`), (c, [id]) => withoutLink(c, getCase(c.db, id!))],
  [
    "PATCH",
    new RegExp(`^/api/v1/cases/${ID}$`),
    async (c, [id], r) => {
      const item = updateCase(c.db, id!, await readJson(r));
      await afterCaseSave(c, item.id);
      return item;
    },
  ],
  [
    "DELETE",
    new RegExp(`^/api/v1/cases/${ID}$`),
    async (c, [id]) => {
      const { projectId, shareId } = deleteCase(c.db, id!);
      await afterCaseDelete(c, projectId, shareId);
    },
    204,
  ],
  ["GET", new RegExp(`^/api/v1/cases/${ID}/versions$`), (c, [id]) => caseVersions(c.db, id!)],
  // TB-052: the newest automated result of the case key with numbered steps, for the case page.
  [
    "GET",
    new RegExp(`^/api/v1/cases/${ID}/automated$`),
    (c, [id]) => {
      const result = latestAutomatedResult(c.db, id!);
      return { result: result && shownSteps(c, [result])[0] };
    },
  ],
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/cases/import$`),
    async (c, [id], r) => {
      getProject(c.db, id!);
      const result = await importCases(query(r).get("format") ?? "", await readBuffer(r, 10 * 1024 * 1024));
      if (!result.ok) throw new HttpError(400, "import-" + result.code.toLowerCase().replaceAll("_", "-"));
      return importCanonicalCases(c.db, id!, result.result.cases);
    },
  ],
  [
    "GET",
    /^\/api\/v1\/case-template$/,
    async (_, __, r) => {
      // Templates only in the formats the importer reads as tables; PDF and DOCX would only hold JSON text.
      const chosen = format(query(r).get("format"));
      if (chosen !== "xlsx" && chosen !== "csv" && chosen !== "json") throw new InputError("format", "invalid");
      const file = await caseTemplate(chosen);
      return new Download(file.buffer, file.type, `test-bench-case-template.${file.extension}`);
    },
  ],

  // Shared folders between local installs (TB-032): local mode only, 404 on hosted instances
  ["GET", /^\/api\/v1\/tester$/, getTester],
  ["PUT", /^\/api\/v1\/tester$/, putTester],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/share$`), getShare],
  ["PUT", new RegExp(`^/api/v1/projects/${ID}/share$`), putShare],
  ["DELETE", new RegExp(`^/api/v1/projects/${ID}/share$`), deleteShare, 204],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/share/sync$`), syncShare],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/share/resolve$`), resolveShareItem],
  ["POST", /^\/api\/v1\/share\/join$/, joinShare, 201],

  // Requirements and traceability
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/requirements$`),
    // External accounts never see which document a requirement came from, nor its text or versions (TB-058, ADR 0039, 0051).
    (c, [id]) =>
      listRequirements(c.db, id!).map((item) =>
        c.user?.kind === "external" ? { ...item, documentId: null, source: "", anchor: "", textLength: 0, documentVersion: null, removedAt: null } : item,
      ),
  ],
  [
    "GET",
    new RegExp(`^/api/v1/requirements/${ID}$`),
    (c, [id]) => {
      const item = getRequirement(c.db, id!);
      return { ...item, instructionLike: instructionLike(item.text) };
    },
  ],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/requirements$`), async (c, [id], r) => createRequirement(c.db, id!, await readJson(r)), 201],
  ["DELETE", new RegExp(`^/api/v1/requirements/${ID}$`), (c, [id]) => deleteRequirement(c.db, id!), 204],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/traceability$`), (c, [id]) => traceability(c.db, id!)],

  // Plans, cycles and manual execution
  // External accounts read no freezer's name (TB-075).
  ["GET", new RegExp(`^/api/v1/projects/${ID}/plans$`), (c, [id]) => listPlans(c.db, id!, people(c))],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/plans$`), async (c, [id], r) => createPlan(c.db, id!, await readJson(r)), 201],
  ["GET", new RegExp(`^/api/v1/plans/${ID}$`), (c, [id]) => getPlan(c.db, id!, people(c))],
  ["PATCH", new RegExp(`^/api/v1/plans/${ID}$`), async (c, [id], r) => updatePlan(c.db, id!, await readJson(r))],
  ["GET", new RegExp(`^/api/v1/plans/${ID}/baseline$`), (c, [id]) => planBaseline(c.db, id!, people(c))],
  // The body is ignored: a freeze takes the saved scope, a revision copies the plan.
  ["POST", new RegExp(`^/api/v1/plans/${ID}/baseline$`), (c, [id]) => freezePlan(c.db, id!, people(c)), 201],
  ["POST", new RegExp(`^/api/v1/plans/${ID}/revisions$`), (c, [id]) => revisePlan(c.db, id!, people(c)), 201],
  // Release decision (ADR 0060): external accounts read no decider's or override author's name.
  ["GET", new RegExp(`^/api/v1/plans/${ID}/readiness$`), (c, [id]) => planReadiness(c.db, id!, people(c))],
  ["POST", new RegExp(`^/api/v1/plans/${ID}/decision$`), async (c, [id], r) => recordDecision(c.db, id!, await readJson(r), people(c)), 201],
  [
    "DELETE",
    new RegExp(`^/api/v1/plans/${ID}$`),
    async (c, [id]) => {
      // The plan's cycles go with it (cascade), and so do their evidence folders.
      const owners = ownerIds(c.db, { planId: id! });
      deletePlan(c.db, id!);
      await removeOwnerFolders(c, owners);
    },
    204,
  ],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/cycles$`), (c, [id]) => listCycles(c.db, id!).map((cycle) => withoutTester(c, cycle))],
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/cycles$`),
    async (c, [id], r) => {
      const body = await readJson(r);
      const filter = (body.filter ?? {}) as Record<string, unknown>;
      return createCycle(c.db, id!, {
        ...body,
        filter: Object.fromEntries(Object.entries(filter).filter(([, value]) => typeof value === "string" && value)) as Record<string, string>,
      });
    },
    201,
  ],
  [
    "GET",
    new RegExp(`^/api/v1/cycles/${ID}$`),
    (c, [id]) => {
      const cycle = getCycle(c.db, id!);
      return { ...withoutTester(c, cycle), items: cycleItems(c.db, id!).map((item) => withoutPeople(c, item)), trackerConfigured: getTracker(c.db, cycle.projectId) !== null };
    },
  ],
  ["GET", new RegExp(`^/api/v1/cycles/${ID}/items/${ID}$`), (c, [id, caseId]) => withoutPeople(c, getCycleItem(c.db, id!, caseId!))],
  [
    "POST",
    new RegExp(`^/api/v1/cycles/${ID}/results$`),
    async (c, [id], r) => {
      const results = ((await readJson(r)).results ?? []) as never;
      // The executor comes from the session (hosted) or the install's tester name (local), never from the body.
      const user = c.user;
      const tester = user ? null : getTesterName(c.db);
      const actor = user
        ? {
            executedBy: user.username,
            executedByName: user.name || user.username,
            mayLinkDefects: projectAccess(c.db, user).get(getCycle(c.db, id!).projectId)?.has("defects.write") ?? false,
          }
        : { executedBy: tester, executedByName: tester, mayLinkDefects: true };
      try {
        const cycle = recordResults(c.db, id!, results, actor);
        return { ...withoutTester(c, cycle), saved: cycle.saved.map((item) => withoutPeople(c, item)) };
      } catch (error) {
        if (error instanceof InputError && error.code === "forbidden") throw new HttpError(403, "forbidden");
        throw error;
      }
    },
  ],
  [
    "POST",
    new RegExp(`^/api/v1/cycles/${ID}/items$`),
    async (c, [id], r) => {
      const added = addCycleItems(c.db, id!, (await readJson(r)).caseIds);
      return { ...added, cycle: withoutTester(c, added.cycle) };
    },
  ],
  ["DELETE", new RegExp(`^/api/v1/cycles/${ID}/items/${ID}$`), (c, [id, caseId]) => removeCycleItem(c.db, id!, caseId!), 204],
  [
    "PUT",
    new RegExp(`^/api/v1/cycles/${ID}/assignee$`),
    async (c, [id], r) => {
      // Assignees are accounts: a local instance has none, so it answers as for an unknown route.
      if (!c.user) throw new HttpError(404, "not-found");
      const body = await readJson(r);
      const assigned = assignCycleItems(c.db, id!, body.caseIds, body.assignee);
      return { ...assigned, cycle: withoutTester(c, assigned.cycle) };
    },
  ],
  [
    "POST",
    new RegExp(`^/api/v1/cycles/${ID}/close$`),
    (c, [id]) => {
      const cycle = closeCycle(c.db, id!);
      // Its manual browser session ends with it (TB-053).
      c.browser?.endCycle(id!);
      return cycle;
    },
  ],
  [
    "DELETE",
    new RegExp(`^/api/v1/cycles/${ID}$`),
    async (c, [id]) => {
      deleteCycle(c.db, id!);
      c.browser?.endCycle(id!);
      await removeOwnerFolders(c, ownerIds(c.db, { cycleId: id! }));
    },
    204,
  ],
  // Run analysis and reports
  ["GET", new RegExp(`^/api/v1/runs/${RUN}/compare$`), (c, [id]) => compareRun(c.db, id!)],
  // Release gate (TB-073, ADR 0057): external accounts never see who saved rules or overrode.
  ["GET", new RegExp(`^/api/v1/runs/${RUN}/gate$`), (c, [id]) => gateView(c.db, id!, { external: c.user?.kind === "external" })],
  ["POST", new RegExp(`^/api/v1/runs/${RUN}/gate/override$`), async (c, [id], r) => overrideGate(c.db, id!, await readJson(r)), 201],
  // Performance panel (TB-077, ADR 0061): numbers and URLs only, no person field, so external accounts get the same body.
  ["GET", new RegExp(`^/api/v1/runs/${RUN}/performance$`), (c, [id]) => runPerformance(c.db, id!)],
  // Load-test summary (TB-082, ADR 0066): numbers and redacted names only, no person field; written once per finished run.
  ["GET", new RegExp(`^/api/v1/runs/${RUN}/load$`), (c, [id]) => runLoad(c.db, id!)],
  ["POST", new RegExp(`^/api/v1/runs/${RUN}/load$`), (c, [id], r) => importLoad(c, id!, r), 201],
  // Accessibility scans (TB-080, ADR 0070); `url` names the page of a single result without one.
  ["GET", new RegExp(`^/api/v1/runs/${RUN}/accessibility$`), (c, [id]) => runAccessibility(c.db, id!)],
  ["POST", new RegExp(`^/api/v1/runs/${RUN}/accessibility$`), (c, [id], r) => importAccessibilityFile(c, id!, r, query(r).get("url")), 201],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/gate-rules$`), (c, [id]) => gateRules(c.db, id!, { external: c.user?.kind === "external" })],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/gate-rules/history$`), (c, [id]) => gateRuleHistory(c.db, id!, { external: c.user?.kind === "external" })],
  ["PUT", new RegExp(`^/api/v1/projects/${ID}/gate-rules$`), async (c, [id], r) => saveGateRules(c.db, id!, await readJson(r))],
  // Quarantine
  ["GET", new RegExp(`^/api/v1/projects/${ID}/quarantine$`), (c, [id]) => (getProject(c.db, id!), listQuarantine(c.db, id!))],
  ["PUT", new RegExp(`^/api/v1/projects/${ID}/quarantine$`), async (c, [id], r) => setQuarantine(c.db, id!, await readJson(r))],
  ["DELETE", new RegExp(`^/api/v1/projects/${ID}/quarantine/${KEY}$`), (c, [id, key]) => removeQuarantine(c.db, id!, key!), 204],

  // Defects and the issue tracker
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/defects$`),
    (c, [id], r) => listDefects(c.db, id!, { caseKey: query(r).get("caseKey") ?? undefined, runId: query(r).get("runId") ?? undefined }),
  ],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/defects$`), async (c, [id], r) => linkDefect(c.db, id!, await readJson(r)), 201],
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/defects/create$`),
    async (c, [id], r) => {
      const body = await readJson(r);
      const tracker = getTracker(c.db, id!);
      if (!tracker) throw new InputError("tracker", "tracker-not-configured");
      const title = text(body.title, "title", 250);
      // Same checks as linkDefect, before the issue exists: a late 400 would leave an orphan issue and each retry would add another.
      if (body.caseKey) text(body.caseKey, "caseKey", 60);
      if (typeof body.runId === "string" && body.runId && getRun(c.db, body.runId).projectId !== id) throw new InputError("runId", "invalid");
      const secrets = c.vault.resolve(id!, null, [tracker.tokenSecret, ...(tracker.userSecret ? [tracker.userSecret] : [])]);
      const token = secrets.get(tracker.tokenSecret)?.value;
      if (!token) throw new InputError("tracker", "secret-missing");
      const issue = await createIssue(
        tracker,
        { token, user: tracker.userSecret ? secrets.get(tracker.userSecret)?.value : undefined },
        { title, description: multilineText(body.description, "description", 20_000, false) },
      );
      secrets.clear();
      return linkDefect(c.db, id!, { key: issue.key, url: issue.url, title, caseKey: body.caseKey, runId: body.runId });
    },
    201,
  ],
  ["DELETE", new RegExp(`^/api/v1/defects/${ID}$`), (c, [id]) => deleteDefect(c.db, id!), 204],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/tracker$`), (c, [id]) => (getProject(c.db, id!), getTracker(c.db, id!))],
  ["PUT", new RegExp(`^/api/v1/projects/${ID}/tracker$`), async (c, [id], r) => setTracker(c.db, id!, await readJson(r))],
  ["DELETE", new RegExp(`^/api/v1/projects/${ID}/tracker$`), (c, [id]) => setTracker(c.db, id!, null), 204],

  // CI ingest tokens (the upload itself is POST /api/v1/ingest with the token, see server.ts)
  ["GET", new RegExp(`^/api/v1/projects/${ID}/ingest-tokens$`), (c, [id]) => listIngestTokens(c.db, id!)],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/ingest-tokens$`), async (c, [id], r) => createIngestToken(c.db, id!, (await readJson(r)).name), 201],
  ["DELETE", new RegExp(`^/api/v1/ingest-tokens/${ID}$`), (c, [id]) => deleteIngestToken(c.db, id!), 204],
];

