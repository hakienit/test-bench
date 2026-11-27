// Reads what a report shows from the database: runs in a date range, latest run per suite, failures with
// their classification and whether a defect or quarantine covers them, manual QC, cases and requirements.
import {
  allResults,
  catalog,
  compareRun,
  cycleItems,
  type Db,
  failureSignature,
  gateView,
  getCycle,
  getEnvironment,
  getPlan,
  getProject,
  getRun,
  getSuite,
  InputError,
  isFlaky,
  listCases,
  listCycles,
  listDefects,
  listItemArtifacts,
  listJobs,
  listQuarantine,
  listRuns,
  planBaseline,
  planInProject,
  previousRun,
  projectDashboard,
  type Result,
  type Run,
  type RunRecord,
  traceability,
} from "@test-bench/core";
import type { FailureCategory, HistoryMark, ReportData, ReportKind, ReportPlan, ReportRun, RunDetail } from "@test-bench/reports";

/** A run record as an account may read it: an external account has the environment name only and no version or commit. */
type ShownRecord = Omit<Partial<RunRecord>, "environment"> & { environment?: Partial<NonNullable<RunRecord["environment"]>> | null };

export interface ReportRequest {
  projectId: string;
  kind: ReportKind;
  runId?: string;
  cycleId?: string;
  /** Release readiness only (TB-075): a plan of this project, printed with its baseline and decision. */
  planId?: string;
  /** UTC timestamps; the summary and gate cover runs created from `from` until before `to`. */
  from?: string;
  to?: string;
  release?: string | null;
  author?: string | null;
  now?: Date;
  /** The run record as the exporting account may read it (shownRun); without it the record is shown as stored. */
  shownRecord?: (run: Run) => ShownRecord | null;
  /** The run's results as the exporting account may read them (step error text is withheld from external accounts). */
  shownResults?: (results: Result[]) => Result[];
  /** An external account: cycle executor names and evidence file names are withheld (null, empty). */
  external?: boolean;
}

const baseKey = (caseId: string) => caseId.replace(/-[A-F0-9]{6}$/, "");
const pad = (n: number) => String(n).padStart(2, "0");
/** Local calendar day and time: reports are read by the people who ran the tests, on this computer. */
const local = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const day = (iso: string) => local(iso).slice(0, 10);
const moduleOf = (entry: { folder: string; suite: string | null; file: string | null }) => entry.folder || entry.suite || entry.file?.split(/[\\/]/).slice(-2, -1)[0] || "Other";

function environmentName(db: Db, id: string | null) {
  if (!id) return null;
  try {
    return getEnvironment(db, id).name;
  } catch {
    return null;
  }
}

function toRun(db: Db, run: Run): ReportRun {
  let kind = "imported";
  if (run.suiteId)
    try {
      kind = getSuite(db, run.suiteId).kind;
    } catch {
      kind = "deleted suite";
    }
  return {
    id: run.id,
    label: run.label,
    suite: run.label.replace(/ · rerun$/, ""),
    kind,
    status: run.status,
    createdAt: run.createdAt,
    durationMs: run.durationMs,
    total: run.total,
    passed: run.passed,
    failed: run.failed,
    flaky: run.flaky,
    skipped: run.skipped,
    environment: environmentName(db, run.environmentId),
    target: run.target || null,
  };
}

/** AI triage calls per case (defect, flaky, environment, intended change) mapped to report categories. */
function triageCategories(db: Db, projectId: string): Map<string, FailureCategory> {
  const map = new Map<string, FailureCategory>();
  const to: Record<string, FailureCategory> = { defect: "product", flaky: "test", environment: "environment", "intended-change": "test" };
  for (const job of listJobs(db, projectId, 200).reverse()) {
    if (job.scenario !== "triage-failures" || !job.output) continue;
    for (const item of (job.output.items as Array<{ caseId: string; category: string }> | undefined) ?? [])
      if (to[item.category]) map.set(`${job.input.runId}|${item.caseId}`, to[item.category]!);
  }
  return map;
}

/** Display text of the recorded app version and test commit; undefined: the account may not read it. */
function versionText(value: ShownRecord["appVersion"]) {
  if (value === undefined) return null;
  if (value === null) return "not recorded";
  if (value === "not-exposed") return "not exposed";
  if (value === "unknown") return value;
  return [value.version, value.commit && `(${value.commit})`].filter(Boolean).join(" ") || "unknown";
}

function commitText(value: ShownRecord["testCommit"]) {
  if (value === undefined) return null;
  if (value === null) return "not recorded";
  return value === "unknown" ? value : value.sha + (value.dirty ? " (uncommitted changes)" : "");
}

function runDetail(db: Db, runId: string, shownRecord: ReportRequest["shownRecord"], shownResults: ReportRequest["shownResults"], external?: boolean): RunDetail {
  const run = getRun(db, runId);
  const record = shownRecord ? shownRecord(run) : run.record;
  const results = shownResults ? shownResults(allResults(db, runId)) : allResults(db, runId);
  const previous = previousRun(db, run);
  const comparison = compareRun(db, runId);
  const gate = run.status === "failed" || run.status === "passed" ? gateView(db, runId, { external }) : null;
  return {
    ...toRun(db, run),
    // The environment as the run used it, kept when it is renamed or deleted; runs before TB-052 have none.
    environment: record?.environment?.name ?? environmentName(db, run.environmentId),
    baseUrl: record?.environment?.baseUrl ?? null,
    production: record?.environment?.production ?? null,
    appVersion: record ? versionText(record.appVersion) : "not recorded",
    testCommit: record ? commitText(record.testCommit) : "not recorded",
    notFound: record?.notFound ?? [],
    results: results.map((x) => ({ caseId: x.caseId, title: x.title, status: x.status, flaky: x.flaky, retries: x.retries, durationMs: x.durationMs, message: x.message ?? x.errorCode, caseKey: x.caseKey, caseVersion: x.caseVersion, steps: x.steps })),
    previous: previous ? { passed: previous.passed, total: previous.total } : null,
    newFailures: comparison.newFailures.map((x) => x.caseId),
    recovered: comparison.recovered.map((x) => x.caseId),
    gate: gate
      ? {
          passed: gate.passed,
          blocking: gate.blockingFailures,
          quarantined: gate.quarantinedFailures,
          decision: gate.decision,
          checks: gate.checks,
          override: gate.override && { reason: gate.override.reason, byName: gate.override.byName, at: gate.override.at },
        }
      : null,
  };
}

/** The plan's fields, baseline and frozen decision; the live sections stay as they are. Names are null for an external account. */
function planSection(db: Db, projectId: string, planId: string, external?: boolean): ReportPlan {
  // Another project's plan (or no plan) is refused, never read.
  if (!planInProject(db, projectId, planId)) throw new InputError("planId", "invalid");
  const plan = getPlan(db, planId, { external });
  const decision = plan.decision;
  return {
    name: plan.name,
    // Once decided, the environment as the record names it, not today's name.
    environment: decision?.environmentName ?? plan.environmentName,
    startDate: plan.startDate,
    endDate: plan.endDate,
    ruleVersion: decision?.ruleVersion ?? plan.exitCriteria.version,
    currentRuleVersion: decision?.currentRuleVersion ?? plan.currentRuleVersion,
    baseline: plan.baseline && { count: plan.baseline.caseCount, items: planBaseline(db, planId).items.map((item) => ({ key: item.key, version: item.frozenVersion })) },
    decision: decision && {
      decision: decision.decision,
      at: decision.at,
      byName: decision.byName,
      reason: decision.reason,
      gatePassed: decision.gatePassed,
      evaluations: decision.evaluations.flatMap((item) =>
        item.decision === "no-run"
          ? []
          : [
              {
                suite: item.suite,
                // Every evaluation but "no-run" has a run.
                runId: item.runId!,
                ruleVersion: item.ruleVersion,
                decision: item.decision,
                checks: item.checks,
                override: item.override && { reason: item.override.reason, byName: item.override.byName, at: item.override.at, ruleVersion: item.override.evaluation.ruleVersion, checks: item.override.evaluation.checks },
              },
            ],
      ),
      noRun: decision.evaluations.filter((item) => item.decision === "no-run").map((item) => item.suite),
      runs: decision.evaluations.map((item) => ({ suite: item.suite, runId: item.runId, source: item.source, target: item.target, total: item.total })),
      cycles: decision.cycles.map((cycle) => ({ name: cycle.name, status: cycle.status, counts: cycle.counts })),
    },
  };
}

export function buildReportData(db: Db, request: ReportRequest): ReportData {
  const project = getProject(db, request.projectId);
  const now = request.now ?? new Date();
  const to = request.to ?? now.toISOString();
  const from = request.from ?? new Date(Date.parse(to) - 7 * 86_400_000).toISOString();

  const runs = listRuns(db, { projectId: project.id, from, to, limit: 200 }).items.map((run) => toRun(db, run)).reverse();
  // Per suite: finished full runs (passed or failed) inside the range, newest last. A queued, running,
  // cancelled or errored run never stands in for the latest result.
  const finishedRuns = db.prepare(
    "SELECT id FROM runs WHERE suite_id = ? AND status IN ('passed', 'failed') AND case_filter IS NULL AND created_at >= ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT 10",
  );
  const suites = projectDashboard(db, project.id).suites.map((suite) => {
    const own = (finishedRuns.all(suite.id, from, to) as Array<{ id: string }>).map((row) => toRun(db, getRun(db, row.id))).reverse();
    return {
      name: suite.name,
      kind: suite.kind,
      last: own.at(-1) ?? null,
      history: own.map((run): HistoryMark => (run.failed ? "F" : run.flaky ? "K" : "P")),
    };
  });

  // Failures: the latest finished run of each suite, so a case fixed later does not count.
  const quarantined = new Set(listQuarantine(db, project.id, true).map((item) => item.caseKey));
  const defects = listDefects(db, project.id);
  const defectCases = new Set(defects.map((defect) => defect.caseKey).filter(Boolean));
  const triage = triageCategories(db, project.id);
  const failures: ReportData["failures"] = suites.flatMap((suite) =>
    suite.last && suite.last.failed
      ? allResults(db, suite.last.id, "failed").map((x) => ({
          caseId: x.caseId,
          title: x.title,
          suite: suite.name,
          message: x.message ?? x.errorCode,
          // The signature keeps the first 140 characters of the message; mark the cut.
          signature: failureSignature(x) + ((x.message?.length ?? 0) > 140 ? "…" : ""),
          category: triage.get(`${suite.last!.id}|${x.caseId}`) ?? triage.get(`${suite.last!.id}|${baseKey(x.caseId)}`) ?? "investigate",
          retries: x.retries,
          tracked: quarantined.has(baseKey(x.caseId)) || defectCases.has(baseKey(x.caseId)) || defectCases.has(x.caseId),
        }))
      : [],
  );

  const entries = catalog(db, project.id);
  const flaky = entries.filter(isFlaky).map((entry) => ({
    caseId: entry.key,
    title: entry.title,
    suite: entry.suite ?? "",
    history: [...entry.history].reverse().map((h) => (h.status === "failed" ? "F" : h.status === "flaky" ? "K" : h.status === "passed" ? "P" : "N")).join(""),
    flips: entry.flips,
  }));
  const modules = Object.entries(
    entries.reduce<Record<string, { total: number; passed: number; failed: number; flaky: number; notRun: number }>>((map, entry) => {
      const m = (map[moduleOf(entry)] ??= { total: 0, passed: 0, failed: 0, flaky: 0, notRun: 0 });
      m.total++;
      if (entry.latest === "passed") m.passed++;
      else if (entry.latest === "flaky") m.flaky++;
      else if (entry.latest === "failed" || entry.manual?.status === "failed") m.failed++;
      else if (entry.manual?.status === "passed") m.passed++;
      else m.notRun++;
      return map;
    }, {}),
  )
    .map(([name, m]) => ({ name, ...m }))
    .sort((a, b) => b.total - a.total);

  const trace = traceability(db, project.id);
  const requirements = trace.requirements.map((r) => {
    const outcome = (c: (typeof r.cases)[number]) => c.manual?.status ?? c.automated?.status ?? null;
    return {
      key: r.key,
      title: r.title,
      cases: r.cases.length,
      passed: r.cases.filter((c) => outcome(c) === "passed").length,
      failed: r.cases.filter((c) => outcome(c) === "failed").length,
      notRun: r.cases.filter((c) => !outcome(c)).length,
    };
  });

  // Manual QC: the chosen cycle, or for a summary or gate the newest cycle created before the end of the range.
  const cycleId = request.cycleId ?? (request.kind === "summary" || request.kind === "gate" ? listCycles(db, project.id).find((c) => c.createdAt < to)?.id : undefined);
  let cycle: ReportData["cycle"] = null;
  let manual: ReportData["manual"] = null;
  if (cycleId) {
    const header = getCycle(db, cycleId);
    if (header.projectId !== project.id) throw new InputError("cycleId", "invalid");
    const items = cycleItems(db, cycleId);
    const counts = { passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 0 };
    for (const item of items) counts[item.status] += 1;
    // File names only (80); an external account sees no executor or evidence name (82 keeps the Viewer's export as before).
    const evidence = new Map<string, string[]>();
    if (!request.external) for (const artifact of listItemArtifacts(db, cycleId)) evidence.set(artifact.caseId!, [...(evidence.get(artifact.caseId!) ?? []), artifact.name]);
    const executor = (item: (typeof items)[number]) => (request.external ? null : item.executedByName ?? item.executedBy);
    cycle = {
      name: header.name,
      // The free-text tester names a person: withheld from an external account like the executors.
      tester: request.external ? "" : header.tester,
      environment: environmentName(db, header.environmentId),
      createdAt: header.createdAt,
      status: header.status,
      counts,
      items: items.map((item) => ({
        key: item.case.key,
        title: item.case.title,
        module: item.case.folder || "Other",
        priority: item.case.priority,
        status: item.status,
        executedAt: item.executedAt,
        executedBy: executor(item),
        evidence: evidence.get(item.caseId) ?? [],
        defectKey: item.defectKey,
        note: item.note,
        steps: item.case.steps.map((step, index) => ({ action: step.action, expected: step.expected, status: item.stepResults[index]?.status ?? "untested", actual: item.stepResults[index]?.actual ?? "" })),
      })),
    };
    const byModule = new Map<string, { name: string; passed: number; failed: number; blocked: number; skipped: number; untested: number }>();
    for (const item of cycle.items) {
      const row = byModule.get(item.module) ?? { name: item.module, passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 0 };
      row[item.status as keyof typeof counts] += 1;
      byModule.set(item.module, row);
    }
    // Testers are who saved results (77, 79): one entry per name, "not recorded" for results saved before executors were kept;
    // an external account gets one "withheld" entry, not names and not a false "not recorded".
    const testers = new Map<string, { name: string; executed: number; failed: number }>();
    for (const item of cycle.items) {
      if (item.status === "untested") continue;
      const name = request.external ? "withheld" : item.executedBy ?? "not recorded";
      const tester = testers.get(name) ?? { name, executed: 0, failed: 0 };
      tester.executed += 1;
      if (item.status === "failed") tester.failed += 1;
      testers.set(name, tester);
    }
    manual = { counts, byModule: [...byModule.values()], testers: [...testers.values()].sort((a, b) => b.executed - a.executed || a.name.localeCompare(b.name)) };
  }

  // Risks Test Bench can see for itself; people add their own in the exported document.
  const risks: ReportData["risks"] = [
    ...suites.filter((s) => s.last?.failed).map((s) => ({ risk: `${s.name}: ${s.last!.failed} failing case${s.last!.failed === 1 ? "" : "s"} in the latest run`, likelihood: "Observed", impact: "High", mitigation: "Fix, or quarantine with an owner and a date" })),
    ...suites.filter((s) => !s.last).map((s) => ({ risk: `${s.name} has no finished run in the period`, likelihood: "Unknown", impact: "Medium", mitigation: "Run it before the release decision" })),
    ...(flaky.length ? [{ risk: `${flaky.length} flaky case${flaky.length === 1 ? "" : "s"} can hide a real failure`, likelihood: "Medium", impact: "Medium", mitigation: "Quarantine with an owner, then fix" }] : []),
    ...(manual && manual.counts.untested ? [{ risk: `${manual.counts.untested} manual case${manual.counts.untested === 1 ? "" : "s"} not run`, likelihood: "Observed", impact: "Medium", mitigation: "Finish the cycle or record why not" }] : []),
  ];

  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const caseKeys = new Map(trace.requirements.flatMap((r) => r.cases.map((c) => [c.key, r.key] as const)).reduce<Map<string, string[]>>((map, [key, req]) => map.set(key, [...(map.get(key) ?? []), req]), new Map()));
  const cases = request.kind === "cases"
    ? listCases(db, project.id).map((c) => {
        const entry = byKey.get(c.key);
        return {
          key: c.key,
          title: c.title,
          module: c.folder,
          priority: c.priority,
          owner: c.owner,
          type: entry?.source === "both" ? "Automated + manual" : entry?.source === "auto" ? "Automated" : "Manual",
          last: entry?.latest ?? (entry?.manual?.status === "passed" || entry?.manual?.status === "failed" ? entry.manual.status : null),
          steps: c.steps,
          requirements: caseKeys.get(c.key) ?? c.requirementKeys,
        };
      })
    : [];

  // Release readiness (TB-073): the live gate of each suite's latest finished run, with any override and what it overrode.
  const gates: ReportData["gates"] =
    request.kind === "gate"
      ? suites.flatMap((suite) => {
          if (!suite.last) return [];
          const gate = gateView(db, suite.last.id, { external: request.external });
          const override = gate.override && { reason: gate.override.reason, byName: gate.override.byName, at: gate.override.at, ruleVersion: gate.override.evaluation.ruleVersion, checks: gate.override.evaluation.checks };
          return [{ suite: suite.name, runId: suite.last.id, ruleVersion: gate.ruleVersion, decision: gate.decision, checks: gate.checks, override }];
        })
      : undefined;

  const plan = request.kind === "gate" && request.planId !== undefined ? planSection(db, project.id, request.planId, request.external) : undefined;

  const run = request.runId ? runDetail(db, request.runId, request.shownRecord, request.shownResults, request.external) : null;
  if (run) {
    const previous = previousRun(db, getRun(db, run.id));
    const before = new Map(previous ? allResults(db, previous.id).map((x) => [x.caseId, x.durationMs]) : []);
    const slowest = [...run.results].sort((a, b) => b.durationMs - a.durationMs).slice(0, 8);
    return finish({ slowest: slowest.map((x) => ({ caseId: x.caseId, title: x.title, suite: run.suite, durationMs: x.durationMs, previousMs: before.get(x.caseId) ?? null })) });
  }
  return finish({ slowest: [] });

  function finish(extra: Pick<ReportData, "slowest">): ReportData {
    const runEnvironments = [...new Set(runs.map((r) => r.environment).filter(Boolean))];
    return {
      project: project.name,
      release: request.release?.trim() || null,
      scope: project.description || null,
      // A chosen plan names its environment (the recorded name once decided); otherwise what the runs and the cycle used.
      environment: plan?.environment ?? run?.environment ?? cycle?.environment ?? (runEnvironments.join(", ") || null),
      from: day(run?.createdAt ?? cycle?.createdAt ?? from),
      to: day(new Date(Date.parse(to) - 1).toISOString()),
      author: request.author?.trim() || "Test Bench",
      approvers: [],
      generatedAt: local(now.toISOString()),
      runs,
      suites,
      failures,
      flaky,
      modules,
      requirements,
      manual,
      defects: defects.map((x) => ({ key: x.key, title: x.title, severity: null, status: null, cases: x.caseKey ? [x.caseKey] : [] })),
      deviations: [],
      risks,
      run,
      cycle,
      cases,
      ...(gates && { gates }),
      ...(plan && { plan }),
      ...extra,
    };
  }
}
