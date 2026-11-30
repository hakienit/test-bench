import { type ReactNode, useState } from "react";
import { Badge, type BadgeTone, Button, HelpTip, SectionLabel } from "@test-bench/ui";
import { type CaseChecks, type Check, type CheckGroup, type CheckOutcome, type CheckSeverity, reviewApi } from "../api-review";
import type { Step } from "../api-testing";
import { LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { CaseFlowLink } from "./case-flow-link";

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

/**
 * Review tab of the case drawer: the automatic checks of one case version, loaded when the tab opens. Mount it with a key that holds the version.
 * With `projectId` and `steps`, a person who may write cases can map the steps to a flow; a mapping does not change the version, so the checks are reloaded.
 */
export function CaseReview({ caseId, version, projectId, steps }: { caseId: string; version: number; projectId?: string; steps?: Step[] }) {
  const checks = useResource(() => reviewApi.caseChecks(caseId), `checks-${caseId}-${version}`);
  const result = checks.data;
  return (
    <div className="flex flex-col gap-3 text-xs text-fg">
      <LoadState loading={checks.loading} error={checks.error} onRetry={checks.reload} empty={!result} emptyText="No checks for this case.">
        {result && <Result result={result} flow={<FlowLink result={result} version={version} projectId={projectId} steps={steps} onChanged={checks.reload} />} />}
      </LoadState>
    </div>
  );
}

/** Which flow the case is mapped to, and (with `cases.write`) the button that edits the mapping. */
function FlowLink({ result, version, projectId, steps, onChanged }: { result: CaseChecks; version: number; projectId?: string; steps?: Step[]; onChanged: () => void }) {
  const { can } = useMe();
  const [open, setOpen] = useState(false);
  const flow = result.flow ?? null;
  const mayMap = Boolean(projectId && steps && can(projectId, "cases.write"));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 [overflow-wrap:anywhere]">{flow ? `Flow: ${flow.name} · mapping written for v${flow.forVersion}` : "No flow linked"}</p>
        {mayMap && (
          <Button size="sm" variant="secondary" onPress={() => setOpen(true)}>
            {flow ? "Edit mapping" : "Map steps to a flow"}
          </Button>
        )}
        <HelpTip subject="Flow mapping">{helpText("flows.mapping")}</HelpTip>
      </div>
      {flow && flow.forVersion !== result.version && <p className="text-fg-muted">The case changed since; save the mapping again</p>}
      {mayMap && <CaseFlowLink caseId={result.caseId} version={version} projectId={projectId!} steps={steps!} isOpen={open} onOpenChange={setOpen} onChanged={onChanged} />}
    </div>
  );
}

function Result({ result, flow }: { result: CaseChecks; flow: ReactNode }) {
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
          {flow}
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
