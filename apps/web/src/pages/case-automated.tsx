import { SectionLabel, StatusIcon } from "@test-bench/ui";
import { api, errorMessage, type AutomatedResult, type ResultStep } from "../api";
import { useResource } from "../hooks";
import { href } from "../router";
import { ago, runTag } from "../run-ui";

/** The newest finished run's numbered steps for a case (TB-052); resolves to `null` when none recorded any. */
export function useCaseAutomated(caseId: string | undefined) {
  return useResource(() => (caseId ? api.caseAutomated(caseId).then((answer) => answer.result) : Promise.resolve(null)), "automated-" + (caseId ?? "none"));
}

/** What the stored step of the same number did in that run, shown beside the case's own step. */
export function StepStatus({ step }: { step: ResultStep | undefined }) {
  if (!step) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-fg-muted">
      <StatusIcon outcome={step.status} label={"Automated step " + step.number + " " + step.status} />
      {step.status}
    </span>
  );
}

/** Stored steps by number; the first of a repeated number wins. */
export const storedSteps = (result: AutomatedResult | null | undefined) => new Map([...(result?.steps ?? [])].reverse().map((step) => [step.number, step] as const));

/**
 * Under the case's steps: which run the statuses come from, a note when they were recorded for another version of
 * the case, and the stored steps the case does not have. Nothing while loading or when no run recorded steps.
 */
export function AutomatedSummary({
  result,
  error,
  version,
  stepNumbers,
}: {
  result: AutomatedResult | null | undefined;
  error?: unknown;
  version: number | undefined;
  stepNumbers: number[];
}) {
  if (error && !result)
    return (
      <p role="alert" className="text-danger-fg">
        {errorMessage(error)}
      </p>
    );
  if (!result) return null;
  const extra = result.steps.filter((step) => !stepNumbers.includes(step.number));
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border px-3 py-2">
      <SectionLabel>Latest automated result</SectionLabel>
      <p>
        <a href={href("runs/" + result.runId)} className="font-bold text-accent-fg hover:underline">
          {result.runLabel} {runTag(result.runId)}
        </a>
        {" · "}
        {result.status}
        {result.environment ? " · " + result.environment : ""}
        {result.finishedAt ? " · " + ago(result.finishedAt) : ""}
      </p>
      {version !== undefined && result.caseVersion !== null && result.caseVersion !== version && (
        <p className="text-warning-fg">
          Steps recorded for v{result.caseVersion}; the case is v{version}.
        </p>
      )}
      {extra.length > 0 && (
        <>
          <p className="text-fg-muted">Extra steps in the test, not in the case:</p>
          <ul>
            {extra.map((step) => (
              <li key={step.number} className="flex items-start gap-2.5 py-0.5">
                <span className="font-mono">{step.number}.</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">{step.title}</span>
                <StepStatus step={step} />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
