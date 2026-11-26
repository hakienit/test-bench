import { localDay, pct, pctText, sum } from "./html.ts";
import type { ReportData, RunDetail } from "./model.ts";

export type Verdict = "go" | "conditional" | "no-go";

export interface Criterion {
  name: string;
  target: string;
  actual: string;
  /** null: no data to judge. */
  met: boolean | null;
}

/** Numbers every layout shows, computed once from the report data. */
export function facts(d: ReportData) {
  const done = d.runs.filter((run) => run.status === "passed" || run.status === "failed");
  const passed = sum(done, (run) => run.passed);
  const total = sum(done, (run) => run.total);
  const days = new Map<string, { passed: number; total: number; runs: number; failedRuns: number }>();
  for (const run of done) {
    const key = localDay(run.createdAt);
    const entry = days.get(key) ?? { passed: 0, total: 0, runs: 0, failedRuns: 0 };
    entry.passed += run.passed;
    entry.total += run.total;
    entry.runs += 1;
    entry.failedRuns += run.failed ? 1 : 0;
    days.set(key, entry);
  }
  const daily = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([label, e]) => ({ label, value: pct(e.passed, e.total), ...e }));
  const latest = d.suites.flatMap((suite) => (suite.last ? [suite.last] : []));
  const latestPassed = sum(latest, (run) => run.passed);
  const latestTotal = sum(latest, (run) => run.total);
  // With the release gate (TB-073) a suite blocks when its latest run's gate decision is failed (an override does not
  // block); without it, when that run has a failed case.
  const failedGates = d.gates && new Set(d.gates.filter((gate) => gate.decision === "failed").map((gate) => gate.runId));
  const blocking = d.suites.filter((suite) => suite.last && (failedGates ? failedGates.has(suite.last.id) : suite.last.failed > 0));
  const unrun = d.suites.filter((suite) => !suite.last);
  const untracked = d.failures.filter((failure) => !failure.tracked);
  const manualTotal = d.manual ? Object.values(d.manual.counts).reduce((a, b) => a + b, 0) : 0;
  const manualDone = d.manual ? manualTotal - d.manual.counts.untested : 0;
  const reqCovered = d.requirements.filter((r) => r.cases > 0).length;
  const reqLine = `Requirements covered: ${d.requirements.length ? `${reqCovered} of ${d.requirements.length}` : "none loaded"}`;
  const criteria: Criterion[] = [
    { name: "Every suite ran in the period", target: "100%", actual: d.suites.length ? `${d.suites.length - unrun.length}/${d.suites.length}` : "no suites", met: d.suites.length ? !unrun.length : null },
    { name: "Pass rate of the latest run of each suite", target: "≥ 98%", actual: pctText(latestPassed, latestTotal), met: latestTotal ? latestPassed / latestTotal >= 0.98 : null },
    { name: failedGates ? "No suite blocked by its release gate" : "No suite blocked by a failing case", target: "0", actual: String(blocking.length), met: latest.length ? !blocking.length : null },
    { name: "Every failing case has a defect or a quarantine", target: "all", actual: d.failures.length ? `${d.failures.length - untracked.length}/${d.failures.length}` : "no failures", met: !untracked.length },
    { name: "Manual QC executed", target: "≥ 95%", actual: d.manual ? pctText(manualDone, manualTotal) : "no cycle", met: d.manual ? manualDone / manualTotal >= 0.95 : null },
    { name: "Requirements with at least one case", target: "100%", actual: d.requirements.length ? `${reqCovered}/${d.requirements.length}` : "no requirements", met: d.requirements.length ? reqCovered === d.requirements.length : null },
    { name: "No flaky case left unhandled", target: "0", actual: String(d.flaky.length), met: !d.flaky.length },
  ];
  const failedCriteria = criteria.filter((c) => c.met === false);
  const verdict: Verdict = failedCriteria.length ? "no-go" : criteria.some((c) => c.met === null) ? "conditional" : "go";
  return { done, passed, total, daily, latest, latestPassed, latestTotal, blocking, unrun, untracked, manualTotal, manualDone, criteria, failedCriteria, verdict, reqCovered, reqLine };
}

export type Facts = ReturnType<typeof facts>;

export const VERDICT: Record<Verdict, [tone: string, word: string, text: string]> = {
  go: ["ok", "GO", "Every exit criterion is met."],
  conditional: ["warn", "CONDITIONAL", "No criterion failed, but some have no data."],
  "no-go": ["bad", "NO-GO", "One or more exit criteria are not met."],
};

/** One run's outcome split so the parts add up to the total: passed excludes flaky. */
export function runParts(r: RunDetail, failures: ReportData["failures"]) {
  const failedResults = r.results.filter((x) => x.status === "failed");
  const flakyResults = r.results.filter((x) => x.flaky);
  const groups = Object.values(
    failedResults.reduce<Record<string, { signature: string; category: ReportData["failures"][number]["category"]; cases: string[]; message: string | null }>>((map, x) => {
      const failure = failures.find((f) => f.caseId === x.caseId);
      const key = failure?.signature ?? (x.message ?? "No message").slice(0, 90);
      (map[key] ??= { signature: key, category: failure?.category ?? "investigate", cases: [], message: x.message }).cases.push(x.caseId);
      return map;
    }, {}),
  ).sort((a, b) => b.cases.length - a.cases.length);
  const slow = [...r.results].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
  return { failedResults, flakyResults, groups, slow };
}
