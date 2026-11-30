import { catalog, flakyRates, flakyTrend, getProject, InputError, getRun, isFlaky, neverRun, projectDashboard, projectSummary, type Run, scheduleSignals, search } from "@test-bench/core";
import { visibleProjects } from "./access.ts";
import { environmentParam, query, type Route, shownRun } from "./api.ts";

const ID = "([0-9a-f-]{36})";

/** The flaky reads' window: exactly 7 or 30 days (default 30). */
function flakyDays(q: URLSearchParams): 7 | 30 {
  const days = q.get("days") ?? "30";
  if (days !== "7" && days !== "30") throw new InputError("days", "invalid");
  return days === "7" ? 7 : 30;
}

export const dashboardRoutes: Route[] = [
  ["GET", new RegExp(`^/api/v1/projects/${ID}/summary$`), (c, [id]) => projectSummary(c.db, id!)],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/dashboard$`),
    (c, [id]) => {
      const board = projectDashboard(c.db, id!);
      // Local mode only: hosted instances have no scheduler and never read the schedule tables.
      const schedule = c.user ? null : scheduleSignals(c.db, id!);
      return schedule ? { ...board, schedule } : board;
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/catalog$`),
    (c, [id], r) => {
      const q = query(r);
      const view = q.get("view");
      if (view && !["failing", "passing", "never-run", "flaky"].includes(view)) throw new InputError("view", "invalid");
      const text = q.get("search")?.toLowerCase().slice(0, 100);
      const folder = q.get("folder");
      return catalog(c.db, id!).filter(
        (entry) =>
          (!view ||
            (view === "failing" && entry.latest === "failed") ||
            (view === "passing" && entry.latest === "passed") ||
            (view === "never-run" && neverRun(entry)) ||
            (view === "flaky" && isFlaky(entry))) &&
          (!folder || entry.folder === folder || entry.suite === folder) &&
          (!text || entry.key.toLowerCase().includes(text) || entry.title.toLowerCase().includes(text)),
      );
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/flaky-rates$`),
    (c, [id], r) => {
      const q = query(r);
      const days = flakyDays(q);
      return { items: flakyRates(c.db, id!, { days, environmentId: environmentParam(q) }) };
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/flaky-trend$`),
    (c, [id], r) => {
      const q = query(r);
      const caseKey = q.get("caseKey") ?? "";
      if (!caseKey || caseKey.length > 500) throw new InputError("caseKey", "invalid");
      const days = flakyDays(q);
      return flakyTrend(c.db, id!, caseKey, { days, environmentId: environmentParam(q) });
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/search$`),
    // Requirement hits are internal data: an external account gets none.
    (c, [id], r) => (getProject(c.db, id!), search(c.db, id!, query(r).get("q") ?? "", c.user?.kind !== "external")),
  ],
  [
    "GET",
    /^\/api\/v1\/live$/,
    // The run bar and Live runs: the active run with its progress, then the queue in order.
    (c) => {
      const visible = visibleProjects(c);
      const shown = (run: Run) => !visible || visible.has(run.projectId);
      const row = c.db.prepare("SELECT id FROM runs WHERE status = 'running' ORDER BY started_at DESC LIMIT 1").get() as { id: string } | undefined;
      const active = row ? getRun(c.db, row.id) : null;
      return {
        active: active && shown(active) ? { ...shownRun(c, active), progress: c.runs.progress(active.id) } : null,
        queued: c.runs.queued().map((id) => getRun(c.db, id)).filter(shown).map((run) => shownRun(c, run)),
      };
    },
  ],
];
