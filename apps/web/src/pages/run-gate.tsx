import { useRef, useState } from "react";
import { Check, X } from "lucide-react";
import { Badge, type BadgeTone, Button, Cell, Column, ErrorBlock, Loading, Panel, Row, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { ApiError, errorMessage } from "../api";
import { type Gate, type GateCheck, type GateRules, testApi } from "../api-testing";
import { FormDialog, formatTime } from "../components";
import { helpText } from "../help-texts";
import { useMe } from "../me-context";

/** The badge next to the run title; the words carry the state, the tone only backs them. The texts before TB-073 stay as they were. */
export function gateBadge(gate: Gate): [BadgeTone, string] {
  if (gate.decision === "overridden") return ["warning", "Gate overridden"];
  if (gate.decision === "passed") return ["success", gate.quarantinedFailures > 0 ? "Gate passes with quarantine" : "Gate passed"];
  return ["danger", gate.blockingFailures > 0 ? `Gate: ${gate.blockingFailures} blocking` : "Gate failed"];
}

const RULE: Record<GateCheck["rule"], string> = {
  completed: "Run finished",
  maxFailed: "Blocking failures",
  minPassRate: "Pass rate",
  maxFlaky: "Flaky passes",
  requireEnvironment: "Environment recorded",
  maxLcpMs: "LCP",
  maxTbtMs: "TBT",
  maxCls: "CLS",
  minPerformanceScore: "Performance score",
  loadThresholds: "Load thresholds",
  noOpenHighFindings: "No open high findings",
  maxNewSerious: "New serious accessibility violations",
};

/** Lighthouse budgets (TB-077b): LCP and TBT are in ms, CLS and the score have no unit. */
export const isBudget = (rule: GateCheck["rule"]) => rule === "maxLcpMs" || rule === "maxTbtMs" || rule === "maxCls" || rule === "minPerformanceScore";
const budgetValue = (rule: GateCheck["rule"], value: number | string) => (rule === "maxLcpMs" || rule === "maxTbtMs" ? `${value} ms` : String(value));

/** The budgets that are on, as "LCP at most 2500 ms", then "Load thresholds met" (TB-082); a key is absent when off. */
export const budgetLines = (rules: GateRules) => [
  ...(["maxLcpMs", "maxTbtMs", "maxCls", "minPerformanceScore"] as const).flatMap((rule) => {
    const limit = rules[rule];
    return limit === undefined || limit === null ? [] : [`${RULE[rule]} ${limitText({ rule, limit, actual: null, met: true })}`];
  }),
  ...(rules.loadThresholds ? ["Load thresholds met"] : []),
  ...(rules.noOpenHighFindings ? [RULE.noOpenHighFindings] : []),
  // 0 is on: test presence, never truthiness.
  ...(rules.maxNewSerious !== undefined ? [`${RULE.maxNewSerious} at most ${rules.maxNewSerious}`] : []),
];

function limitText({ rule, limit }: GateCheck) {
  if (rule === "completed") return "Finished";
  if (rule === "requireEnvironment") return limit ? "Required" : "Not required";
  if (limit === null) return "Not checked";
  if (rule === "loadThresholds") return "0 breached";
  if (rule === "noOpenHighFindings") return "0";
  if (isBudget(rule)) return `${rule === "minPerformanceScore" ? "at least" : "at most"} ${budgetValue(rule, limit as number)}`;
  return rule === "minPassRate" ? `at least ${limit}%` : `at most ${limit}`;
}

export function actualText({ rule, actual }: GateCheck) {
  if (actual === null) return rule === "loadThresholds" ? "No thresholds" : isBudget(rule) ? "Not measured" : rule === "requireEnvironment" ? "None" : rule === "minPassRate" ? "No cases counted" : "—";
  if (isBudget(rule)) return budgetValue(rule, actual);
  return rule === "minPassRate" ? `${actual}%` : String(actual);
}

function ChecksTable({ label, checks }: { label: string; checks: GateCheck[] }) {
  return (
    <Table aria-label={label}>
      <TableHeader>
        <Column isRowHeader>Rule</Column>
        <Column>Limit</Column>
        <Column className="text-right">Actual</Column>
        <Column>Result</Column>
      </TableHeader>
      <TableBody items={checks.map((check) => ({ ...check, id: check.rule }))}>
        {(check) => (
          <Row id={check.rule}>
            <Cell className="font-semibold">{RULE[check.rule]}</Cell>
            <Cell className="text-fg-muted">{limitText(check)}</Cell>
            <Cell className="text-right tabular-nums [overflow-wrap:anywhere]">{actualText(check)}</Cell>
            <Cell>
              <span className={"inline-flex items-center gap-1 font-semibold " + (check.met ? "text-success-fg" : "text-danger-fg")}>
                {check.met ? <Check aria-hidden="true" className="size-3.5" /> : <X aria-hidden="true" className="size-3.5" />}
                {check.met ? "Met" : "Not met"}
              </span>
            </Cell>
          </Row>
        )}
      </TableBody>
    </Table>
  );
}

/** Why an overridden run reads failed again: the load check only when it failed now and was not failing then; otherwise more open high findings. */
export function afterOverrideText(gate: Pick<Gate, "checks">, overridden: GateCheck[]) {
  const failing = (checks: GateCheck[]) => checks.some((check) => check.rule === "loadThresholds" && !check.met);
  return failing(gate.checks) && !failing(overridden) ? "A failing load check came after this override; start a new run." : "More open high findings than when it was overridden; start a new run.";
}

/** Draft 1 run page: the gate of a finished run with each check, the override and the checks it overrode. */
export function GatePanel({
  runId,
  projectId,
  gate,
  loading,
  error,
  reload,
}: {
  runId: string;
  projectId: string;
  gate: Gate | null;
  loading: boolean;
  error: unknown;
  reload: () => void;
}) {
  const mayOverride = useMe().can(projectId, "quarantine.manage");
  const [overriding, setOverriding] = useState(false);
  // The gate the dialog was opened on: the override is sent for it, and after a 409 the dialog must be closed and opened again.
  const [shown, setShown] = useState<string | null>(null);
  const stale = useRef(false);
  const override = gate?.override;

  return (
    <Panel title="Release gate" help={helpText("run.gate")} aside={gate && <Badge tone={gate.decision === "failed" ? "danger" : gate.decision === "overridden" ? "warning" : "success"}>Decision: {gate.decision}</Badge>}>
      {error && !gate ? (
        <ErrorBlock onRetry={reload}>{errorMessage(error)}</ErrorBlock>
      ) : !gate ? (
        loading && <Loading />
      ) : (
        <>
          <p className="text-xs text-fg-muted">
            {gate.ruleVersion === 0 ? "Default rules (none saved yet)" : `Rules version ${gate.ruleVersion}`} · checked {formatTime(gate.evaluatedAt)}
          </p>
          <ChecksTable label="Gate checks" checks={gate.checks} />
          {gate.quarantined.length > 0 && (
            <p className="text-xs text-fg-muted [overflow-wrap:anywhere]">
              Quarantined, not counted: <span className="font-mono">{gate.quarantined.join(", ")}</span>
            </p>
          )}
          {override && (
            <>
              <div className="rounded-lg border border-warning bg-warning-subtle px-3 py-2.5 text-xs text-warning-fg">
                <p className="font-bold">
                  Overridden{override.byName ? ` by ${override.byName}` : ""} · {formatTime(override.at)}
                </p>
                {gate.decision === "passed" && <p className="mt-1">The gate passes now; the override stays on record.</p>}
                {gate.decision === "failed" && <p className="mt-1">{afterOverrideText(gate, override.evaluation.checks)}</p>}
                <p className="mt-1.5 font-semibold">Reason</p>
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{override.reason}</p>
              </div>
              <h3 className="text-xs font-bold text-heading">Checks when it was overridden · rules version {override.evaluation.ruleVersion}</h3>
              <ChecksTable label="Checks when overridden" checks={override.evaluation.checks} />
              {override.evaluation.quarantined.length > 0 && (
                <p className="text-xs text-fg-muted [overflow-wrap:anywhere]">
                  Quarantined then: <span className="font-mono">{override.evaluation.quarantined.join(", ")}</span>
                </p>
              )}
            </>
          )}
          {mayOverride && gate.decision === "failed" && !override && (
            <div>
              <Button size="sm" variant="secondary" onPress={() => (setShown(gate.fingerprint), (stale.current = false), setOverriding(true))}>
                Override…
              </Button>
            </div>
          )}
        </>
      )}
      {mayOverride && (
        <FormDialog
          title="Override the gate"
          submitLabel="Record override"
          isOpen={overriding}
          onOpenChange={setOverriding}
          onSubmit={async (values) => {
            const reason = (values.reason ?? "").trim();
            if (reason.length < 10 || reason.length > 500) throw new ApiError(400, "gate-reason-length", "reason");
            if (!shown) return;
            if (stale.current) throw new ApiError(409, "gate-changed");
            try {
              await testApi.overrideGate(runId, reason, shown);
            } catch (failure) {
              // Another person got there first or the answer changed: show the live gate behind the dialog.
              if (failure instanceof ApiError && failure.status === 409) ((stale.current = true), reload());
              throw failure;
            }
            reload();
          }}
        >
          {(errors) => (
            <>
              <p className="text-xs text-fg-muted">The run's result does not change. Your name, the time, your reason and the checks as they are now are kept with the run and printed in the release readiness report. This cannot be undone.</p>
              <TextField
                name="reason"
                label="Reason"
                help={helpText("run.gate.reason")}
                description="10 to 500 characters, plain text."
                multiline
                rows={4}
                autoFocus
                isInvalid={!!errors.reason}
                errorMessage={errors.reason}
              />
            </>
          )}
        </FormDialog>
      )}
    </Panel>
  );
}
