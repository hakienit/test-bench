import { Badge, type BadgeTone, HelpTip, SectionLabel } from "@test-bench/ui";
import { type CaseChecks, type Check, type CheckGroup, type CheckOutcome, type CheckSeverity, reviewApi } from "../api-review";
import { LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";

/** Catalogue order. */
const GROUPS: { id: CheckGroup; name: string }[] = [
  { id: "structure", name: "Structure" },
  { id: "business", name: "Business" },
  { id: "flow", name: "Flow" },
  { id: "coverage", name: "Coverage" },
  { id: "automation", name: "Automation" },
];
const OUTCOMES: Record<CheckOutcome, [BadgeTone, string]> = {
  met: ["success", "Met"],
  "not-met": ["danger", "Not met"],
  flag: ["warning", "Flag (heuristic)"],
  "not-applicable": ["neutral", "Not applicable"],
};
const SEVERITIES: Record<CheckSeverity, string> = { blocker: "Blocker", major: "Major", minor: "Minor" };

const percent = (value: number | null) => (value === null ? "No score" : value + "%");

/** "Clear · 83%", "Blocked · 40%" or "Skipped: deprecated". */
export function verdictText(result: CaseChecks): string {
  if (result.skipped) return "Skipped: " + result.skipped;
  return [result.verdict ?? "No verdict", percent(result.score)].join(" · ");
}

/** What the verdict word means, naming the unmet blockers (the rule of `caseVerdict`). */
function verdictMeaning(result: CaseChecks): string {
  const unmet = result.checks.filter((check) => check.severity === "blocker" && check.outcome === "not-met").map((check) => check.id);
  return result.verdict === "Blocked"
    ? `Blocked means a blocker check is not met: ${unmet.join(", ")}. It is advice only; nothing is stopped.`
    : "Clear means no blocker check is unmet. Flags and other unmet checks only lower the score.";
}

/** Review tab of the case drawer: the automatic checks of one case version, loaded when the tab opens. Mount it with a key that holds the version. */
export function CaseReview({ caseId, version }: { caseId: string; version: number }) {
  const checks = useResource(() => reviewApi.caseChecks(caseId), `checks-${caseId}-${version}`);
  const result = checks.data;
  return (
    <div className="flex flex-col gap-3 text-xs text-fg">
      <LoadState loading={checks.loading} error={checks.error} onRetry={checks.reload} empty={!result} emptyText="No checks for this case.">
        {result && <Result result={result} />}
      </LoadState>
    </div>
  );
}

function Result({ result }: { result: CaseChecks }) {
  const tone: BadgeTone = result.skipped ? "neutral" : result.verdict === "Blocked" ? "danger" : "success";
  const { counts } = result;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={tone}>{verdictText(result)}</Badge>
        <HelpTip subject="Review checks">{helpText("case.review")}</HelpTip>
      </div>
      {!result.skipped && result.verdict && <p className="text-fg-muted">{verdictMeaning(result)}</p>}
      {result.skipped ? (
        <p className="text-fg-muted">A deprecated case is not checked.</p>
      ) : (
        <>
          <p className="text-fg-muted">{`${counts.met} met · ${counts.notMet} not met · ${counts.flag} flagged · ${counts.notApplicable} not applicable`}</p>
          {GROUPS.map((group) => {
            const rows = result.checks.filter((check) => check.group === group.id);
            if (!rows.length) return null;
            return (
              <section key={group.id} className="flex flex-col gap-1.5">
                <div className="flex items-baseline gap-2">
                  <SectionLabel>{group.name}</SectionLabel>
                  <span className="text-[11px] text-fg-muted tabular-nums">{percent(result.groupScores[group.id])}</span>
                </div>
                <ul className="flex flex-col divide-y divide-border">
                  {rows.map((check) => (
                    <Row key={check.id} check={check} />
                  ))}
                </ul>
              </section>
            );
          })}
        </>
      )}
    </>
  );
}

function Row({ check }: { check: Check }) {
  const [tone, outcome] = OUTCOMES[check.outcome];
  return (
    <li className="flex flex-col gap-1 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[11px] text-fg-muted">{check.id}</span>{" "}
        <b className="min-w-0 [overflow-wrap:anywhere]">{check.title}</b>{" "}
        <Badge tone={tone}>{outcome}</Badge>{" "}
        {check.label && <Badge tone="warning">{check.label}</Badge>}{" "}
        <span className="text-[11px] text-fg-muted">Severity: {SEVERITIES[check.severity]}</span>
      </div>
      {/* A met check's hint repeats its title. */}
      {check.hint !== check.title && <p className="text-fg-muted [overflow-wrap:anywhere]">{check.hint}</p>}
    </li>
  );
}
