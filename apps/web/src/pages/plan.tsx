import { type FormEvent, useEffect, useRef, useState } from "react";
import { Badge, Button, Checkbox, ErrorBlock, Loading, PageHeader, Panel, ScrollArea, Select, TextField } from "@test-bench/ui";
import { api, ApiError, errorMessage } from "../api";
import { type Baseline, type CycleSnapshot, type Decision, type Evaluation, type GateCheck, type GateRules, type ItemStatus, type Plan, type Readiness, testApi } from "../api-testing";
import { ConfirmDialog, FormDialog, formatTime, LoadState, list } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, navigate, setLeaveGuard } from "../router";
import { actualText, budgetLines, isBudget } from "./run-gate";

const LEAVE = "You have unsaved changes to this plan. Leave anyway? They will be lost.";
const END_BEFORE_START = "End date must not be before the start date";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day, so 2026-02-30 is refused before the request. */
const isDay = (value: string) => DAY.test(value) && new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
const sorted = (values: string[]) => [...new Set(values)].sort();

const rulesText = (rules: GateRules) =>
  [
    `blocking failures allowed: ${rules.maxFailed}`,
    `lowest pass rate: ${rules.minPassRate === null ? "not checked" : rules.minPassRate + "%"}`,
    `flaky passes allowed: ${rules.maxFlaky === null ? "not checked" : rules.maxFlaky}`,
    `environment must be recorded: ${rules.requireEnvironment ? "yes" : "no"}`,
    ...budgetLines(rules),
  ].join("; ");

/** The server's `invalid` says only "Not valid."; the plan's fields can say what to fix. */
const FIELD_TEXT: Record<string, string> = {
  startDate: "Enter a day as YYYY-MM-DD, like 2026-12-01.",
  endDate: "Enter a day as YYYY-MM-DD, like 2026-12-01, not before the start date.",
  environmentId: "Choose an environment of this project, or None.",
  exitRuleVersion: "Choose one of the listed versions.",
  scope: "Check the case keys and folders.",
};

const SHOWN = new Set(["name", "description", "scope", "environmentId", "startDate", "endDate", "exitRuleVersion"]);

/** Where a refused save shows: the field it names (scope shows on Case keys), else the form. */
function failure(error: unknown): { field: string; message: string } {
  const message = error instanceof ApiError && error.message === "too-many" && error.field === "scope" ? errorMessage(new ApiError(error.status, "too-many-scope")) : errorMessage(error);
  if (!(error instanceof ApiError) || !error.field || !SHOWN.has(error.field)) return { field: "form", message };
  const field = error.field === "scope" ? "caseKeys" : error.field;
  return { field, message: error.message === "invalid" ? (FIELD_TEXT[error.field] ?? message) : message };
}

export function PlanPage({ planId }: { planId: string }) {
  const { projectId: current } = useProject();
  const { can, user } = useMe();
  const plan = useResource(() => testApi.plan(planId), planId);
  // The plan names its project; until it loads the chosen project's lists start early, and the same key keeps them when it is the same.
  const projectId = plan.data?.projectId ?? current;
  const edit = Boolean(projectId) && can(projectId, "manual.execute") && user?.kind !== "external";
  const mayDecide = Boolean(projectId) && can(projectId, "quarantine.manage") && user?.kind !== "external";
  const environments = useResource(() => (edit && projectId ? api.environments(projectId) : Promise.resolve(undefined)), `${projectId}-environments-${edit}`);
  const cases = useResource(() => (edit && projectId ? testApi.cases(projectId) : Promise.resolve(undefined)), `${projectId}-cases-${edit}`);
  // The stored rows when frozen, else the preview a freeze would store; its count feeds the freeze dialog.
  const baseline = useResource(() => testApi.baseline(planId), planId);
  const cycles = useResource(() => (projectId ? testApi.cycles(projectId) : Promise.resolve(undefined)), `${projectId}-cycles`);
  /** The plan a save returned, shown until the next load. */
  const [saved, setSaved] = useState<Plan>();
  const [notice, setNotice] = useState("");
  const [dialog, setDialog] = useState<"freeze" | "revise" | "cycle" | "decide" | null>(null);
  /** The Details form holds unsaved changes: a revision or cycle would navigate away and meet the leave guard after the record exists. */
  const [dirty, setDirty] = useState(false);
  /** A freeze was refused with already-frozen; its button stays off until the reload shows the baseline. */
  const [raced, setRaced] = useState(false);
  useEffect(() => setSaved(undefined), [plan.data]);
  const shown = saved ?? plan.data;
  const frozen = shown?.baseline != null;

  // The Freeze button is gone once frozen, so the dialog cannot hand the focus back to it: the baseline's own button takes it.
  const region = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  // By name: the panel's help button comes first in the region.
  const focusRegion = () => [...(region.current?.querySelectorAll<HTMLElement>("button") ?? [])].find((button) => button.textContent?.trim() === "Create revision")?.focus();
  // One delayed refocus at a time: a new one replaces the pending one, it runs only while nothing else holds the focus, and unmounting cancels it.
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const refocusLater = (focus: () => void) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => document.activeElement === document.body && focus(), 50);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!refocus.current || !frozen) return;
    refocus.current = false;
    refocusLater(focusRegion);
  }, [frozen]);
  // The same once decided: "Record decision" is gone, so the decision's own box takes the focus.
  const decisionBox = useRef<HTMLDivElement>(null);
  const focusDecision = () => {
    const button = [...(decisionBox.current?.querySelectorAll<HTMLElement>("button") ?? [])].find((item) => item.textContent?.trim() === "Record decision");
    (button ?? decisionBox.current)?.focus();
  };
  const refocusDecision = useRef(false);
  const decided = shown?.decision != null;
  useEffect(() => {
    if (!refocusDecision.current || !decided) return;
    refocusDecision.current = false;
    refocusLater(focusDecision);
  }, [decided]);
  const closed = (open: boolean) => {
    if (!open) {
      const was = dialog;
      setDialog(null);
      refocusLater(was === "decide" ? focusDecision : focusRegion);
    }
  };
  // A second press while the request runs shares its answer instead of sending another.
  const inflight = useRef<Promise<void> | null>(null);
  const once = (run: () => Promise<void>) => () => (inflight.current ??= run().finally(() => (inflight.current = null)));
  const reloadAll = () => (plan.reload(), baseline.reload());

  const freeze = once(async () => {
    try {
      const done = await testApi.freeze(planId);
      refocus.current = true;
      setNotice(`Baseline frozen: ${caseCount(done.count)}`);
      reloadAll();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.message === "already-frozen") (setRaced(true), reloadAll());
      throw refusal(error);
    }
  });
  const revise = once(async () => {
    try {
      navigate("plans/" + (await testApi.revise(planId)).id);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.message === "not-frozen") plan.reload();
      throw refusal(error);
    }
  });

  return (
    <>
      <PageHeader title={shown?.name ?? "Plan"} description={shown && `Created ${formatTime(shown.createdAt)}`} help={false} />
      {/* Always mounted so that a screen reader hears each result. */}
      <p role="status" aria-live="polite" aria-atomic="true" className="min-h-5 text-xs text-fg-muted">
        {notice}
      </p>
      {plan.error && !plan.data ? (
        <ErrorBlock onRetry={plan.reload}>{errorMessage(plan.error)}</ErrorBlock>
      ) : !shown ? (
        <Loading label="Loading plan" />
      ) : (
        <PlanForm
          // A save keeps the form (and the focus in it); a load that finds another edit count starts it afresh.
          key={shown.id + ":" + plan.data?.editCount}
          plan={shown}
          edit={edit}
          environments={(environments.data ?? []).map((env) => ({ id: env.id, label: env.name }))}
          folders={sorted((cases.data ?? []).map((item) => item.folder).filter(Boolean))}
          onStart={() => setNotice("")}
          onDirty={setDirty}
          onSaved={(next) => (setSaved(next), setNotice("Plan saved"), frozen || baseline.reload())}
          onChanged={(message) => (setNotice(message), reloadAll())}
        />
      )}
      {shown && (
        <>
          <div ref={region}>
            <BaselinePanel plan={shown} baseline={baseline} edit={edit} onFreeze={() => setDialog("freeze")} onRevise={() => setDialog("revise")} />
          </div>
          <Panel
            padding="none"
            title="Cycles"
            help={false}
            aside={
              edit && (
                <Button variant="secondary" size="sm" onPress={() => setDialog("cycle")}>
                  New cycle
                </Button>
              )
            }
          >
            <LoadState
              loading={cycles.loading}
              error={cycles.error}
              onRetry={cycles.reload}
              inset
              empty={!(cycles.data ?? []).some((cycle) => cycle.planId === shown.id)}
              emptyText="No cycles for this plan yet."
            >
              <ScrollArea label="Cycles of this plan">
                <table aria-label="Cycles of this plan" className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-fg-muted">
                      {["Cycle", "Progress", "Status"].map((label) => (
                        <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(cycles.data ?? [])
                      .filter((cycle) => cycle.planId === shown.id)
                      .map((cycle) => {
                        const all = Object.values(cycle.counts).reduce((a, b) => a + b, 0);
                        return (
                          <tr key={cycle.id} className="hover:bg-surface-muted">
                            <td className="border-b border-border px-2.5 py-2 font-semibold [overflow-wrap:anywhere]">
                              <a href={href("manual/" + cycle.id)} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
                                {cycle.name}
                              </a>
                            </td>
                            <td className="border-b border-border px-2.5 py-2 whitespace-nowrap tabular-nums">
                              {all - cycle.counts.untested}/{all} done
                            </td>
                            <td className="border-b border-border px-2.5 py-2">{cycle.status === "closed" ? "Closed" : "Open"}</td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </ScrollArea>
            </LoadState>
          </Panel>
          <div ref={decisionBox} tabIndex={-1} role="group" aria-label="Release decision" className="rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-focus">
            <DecisionPanel plan={shown} may={mayDecide} onRecord={() => setDialog("decide")} />
          </div>
          {dialog === "decide" && (
            <DecisionDialog
              planId={shown.id}
              onOpenChange={closed}
              onDecided={(next) => ((refocusDecision.current = true), setSaved(next), setNotice(`Decision recorded: ${next.decision?.decision === "go" ? (next.decision.gatePassed === false ? "Go despite a failed gate" : "Go") : "No-go"}`), reloadAll())}
              onStale={plan.reload}
            />
          )}
          <ConfirmDialog
            title="Freeze baseline?"
            confirmLabel="Freeze baseline"
            isOpen={dialog === "freeze"}
            onOpenChange={closed}
            onConfirm={freeze}
            isDisabled={frozen || raced || !baseline.data || baseline.data.frozen || baseline.data.count === 0 || baseline.data.count > 2000}
            body={<FreezeBody baseline={baseline} />}
          />
          <ConfirmDialog
            title="Create revision?"
            confirmLabel="Create revision"
            confirmVariant="primary"
            isOpen={dialog === "revise"}
            onOpenChange={closed}
            onConfirm={revise}
            isDisabled={dirty}
            body={
              <div className="grid gap-2">
                <p>{shown.name} stays as it is. The revision is a new plan with the same cases, environment and exit criteria and no frozen baseline.</p>
                {dirty && <p className="font-semibold text-fg">{SAVE_FIRST}</p>}
              </div>
            }
          />
          <FormDialog
            title="New cycle"
            submitLabel="Create cycle"
            isOpen={dialog === "cycle"}
            onOpenChange={closed}
            submitDisabled={dirty || decided}
            onSubmit={async (values) => navigate("manual/" + (await testApi.createCycle(shown.projectId, { name: values.name, tester: values.tester, planId: shown.id })).id)}
          >
            {(errors) => (
              <>
                <p>{frozen ? "The cycle holds the baseline's cases at their frozen versions." : "This plan has no frozen baseline, so the cycle takes every ready case of the project."}</p>
                {decided && <p className="font-semibold text-fg">{errorMessage(new ApiError(409, "plan-decided"))}</p>}
                {dirty && <p className="font-semibold text-fg">{SAVE_FIRST}</p>}
                <TextField name="name" label="Name" help={false} placeholder="Sprint 12 regression" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
                <TextField name="tester" label="Tester" help={false} />
              </>
            )}
          </FormDialog>
        </>
      )}
    </>
  );
}

const SAVE_FIRST = "Save or discard your changes first.";

const caseCount = (count: number) => (count === 1 ? "1 case" : `${count} cases`);

/** Messages for the server's `no-cases` and `too-many` that name the scope or the plans, which the cycle's plain codes would misread. */
function refusal(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  const code = ({ "no-cases:scope": "freeze-no-cases", "too-many:scope": "freeze-too-many", "too-many:plans": "too-many-plans" } as Record<string, string>)[`${error.message}:${error.field}`];
  return code ? new ApiError(error.status, code) : error;
}

function FreezeBody({ baseline }: { baseline: { data?: Baseline; error?: unknown; loading: boolean } }) {
  const found = baseline.data;
  if (!found) return <p>{baseline.error ? errorMessage(baseline.error) : "Counting the cases…"}</p>;
  return (
    <div className="grid gap-2">
      <p className="font-semibold text-fg">Freeze {caseCount(found.count)}? This cannot be undone.</p>
      <p>The baseline stores the saved scope: each ready case with its key and its version now. Changes in the form that you have not saved are not included.</p>
      {found.skipped > 0 && <p>{found.skipped} skipped: draft or deprecated cases, and keys that match no case.</p>}
      {found.count === 0 && <p>{errorMessage(new ApiError(400, "freeze-no-cases"))}</p>}
      {found.count > 2000 && <p>{errorMessage(new ApiError(400, "freeze-too-many"))}</p>}
    </div>
  );
}

const CAP = 100;

/** The frozen cases with their versions, or what a freeze would store now. */
function BaselinePanel({
  plan,
  baseline,
  edit,
  onFreeze,
  onRevise,
}: {
  plan: Plan;
  baseline: { data?: Baseline; error?: unknown; loading: boolean; reload: () => void };
  edit: boolean;
  onFreeze: () => void;
  onRevise: () => void;
}) {
  const [all, setAll] = useState(false);
  const frozen = plan.baseline;
  const data = baseline.data;
  const items = data?.frozen ? data.items : [];
  const shown = all ? items : items.slice(0, CAP);
  const by = frozen?.frozenByName ? ` by ${frozen.frozenByName}` : "";
  return (
    <Panel
      padding="none"
      title="Baseline"
      help={helpText("plan.baseline")}
      aside={
        edit &&
        (frozen ? (
          <Button variant="secondary" size="sm" onPress={onRevise}>
            Create revision
          </Button>
        ) : (
          <Button variant="secondary" size="sm" onPress={onFreeze}>
            Freeze baseline
          </Button>
        ))
      }
    >
      <div className="flex flex-col gap-1 px-4 pb-3 text-xs text-fg-muted">
        <p className="text-[13px] font-semibold text-heading">{frozen ? "Frozen" : "Not frozen"}</p>
        {frozen && (
          <p>
            {caseCount(frozen.caseCount)} frozen {formatTime(frozen.frozenAt)}
            {by}.{frozen.skipped > 0 && ` ${frozen.skipped} skipped: draft or deprecated cases, and keys that matched no case.`}
          </p>
        )}
        {!frozen && data && !data.frozen && <p>{caseCount(data.count)} would be frozen from the saved scope.</p>}
        {plan.revisionOf && (
          <p>
            Revision of{" "}
            <a href={href("plans/" + plan.revisionOf.id)} className="rounded font-semibold text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus [overflow-wrap:anywhere]">
              {plan.revisionOf.name}
            </a>
            .
          </p>
        )}
      </div>
      {baseline.error && !data ? (
        <ErrorBlock inset onRetry={baseline.reload} retryLabel="Try again">
          {errorMessage(baseline.error)}
        </ErrorBlock>
      ) : !data || (frozen && !data.frozen) ? (
        <Loading label="Loading baseline" inset />
      ) : frozen ? (
        <>
          <ScrollArea label="Baseline">
            <table aria-label="Baseline" className="w-full text-xs">
              <thead>
                <tr className="text-left text-fg-muted">
                  {["Case", "Frozen version", "Current version", "State"].map((label, at) => (
                    <th key={label} scope="col" className={`border-b border-border px-2.5 py-[7px] font-bold ${at === 1 || at === 2 ? "text-right" : ""}`}>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((item) => (
                  <tr key={item.caseId} className="hover:bg-surface-muted">
                    <td className="border-b border-border px-2.5 py-2 [overflow-wrap:anywhere]">
                      <span className="font-mono font-semibold">{item.key}</span>
                      <span className="block text-fg-muted">{item.title}</span>
                    </td>
                    <td className="border-b border-border px-2.5 py-2 text-right tabular-nums">{item.frozenVersion}</td>
                    <td className="border-b border-border px-2.5 py-2 text-right tabular-nums">{item.currentVersion}</td>
                    <td className="border-b border-border px-2.5 py-2">{item.state === "changed" ? <Badge tone="warning">Changed after freeze</Badge> : "Unchanged"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
          {items.length > CAP && !all && (
            <div className="flex items-center gap-3 px-4 py-3 text-xs text-fg-muted">
              <p>
                Showing the first {CAP} of {items.length} cases.
              </p>
              <Button variant="secondary" size="sm" onPress={() => setAll(true)}>
                Show all {items.length} cases
              </Button>
            </div>
          )}
        </>
      ) : null}
    </Panel>
  );
}

const GATE_TEXT: Record<Evaluation["decision"], string> = { passed: "Passed", failed: "Failed", overridden: "Overridden", "no-run": "No run" };
const RULE_TEXT: Record<GateCheck["rule"], string> = {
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
const COUNT_COLUMNS: Array<[ItemStatus, string]> = [
  ["passed", "Passed"],
  ["failed", "Failed"],
  ["blocked", "Blocked"],
  ["skipped", "Skipped"],
  ["untested", "Untested"],
];

/** The rules a decision was judged by; the second part shows only when the project has moved on, so a relaxed limit is visible. */
const rulesNote = (ruleVersion: number, current: number | undefined) => `Exit criteria: rules v${ruleVersion}${current !== undefined && current !== ruleVersion ? ` (project is at v${current})` : ""}`;

const unmet = (checks: GateCheck[]) => checks.filter((check) => !check.met).map((check) => `${RULE_TEXT[check.rule]}: ${isBudget(check.rule) || check.rule === "loadThresholds" ? actualText(check) : (check.actual ?? "none")}`);

/** Where the evaluated run came from and how much it held, e.g. "native · all · 120 results" or "CI upload · 85 results". */
function runText(item: Evaluation) {
  if (item.decision === "no-run" || !item.runId) return "—";
  const parts = [item.source === "ingest" ? "CI upload" : item.source === "legacy" ? "imported" : item.source === "native" ? "native" : "", item.source === "native" ? (item.target ?? "") : "",item.total === undefined ? "" : `${item.total} ${item.total === 1 ? "result" : "results"}`];
  return parts.filter(Boolean).join(" · ") || "—";
}

/** Each suite's gate as words; a failed or overridden one names its unmet checks, an override its author and reason. */
function GateTable({ label, evaluations }: { label: string; evaluations: Evaluation[] }) {
  if (!evaluations.length) return <p className="text-xs text-fg-muted">This project has no suites, so there is no gate to read.</p>;
  return (
    <ScrollArea label={label}>
      <table aria-label={label} className="w-full text-xs">
        <thead>
          <tr className="text-left text-fg-muted">
            {["Suite", "Gate", "Run"].map((name) => (
              <th key={name} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {evaluations.map((item) => (
            <tr key={item.suiteId}>
              <td className="border-b border-border px-2.5 py-2 font-semibold [overflow-wrap:anywhere]">{item.suite}</td>
              <td className="border-b border-border px-2.5 py-2 [overflow-wrap:anywhere]">
                <span className="font-semibold">{GATE_TEXT[item.decision]}</span>
                {item.decision !== "passed" && item.decision !== "no-run" && unmet(item.checks).length > 0 && <span className="block text-fg-muted">Not met: {unmet(item.checks).join("; ")}</span>}
                {item.override && (
                  <span className="block text-fg-muted">
                    Overridden{item.override.byName ? ` by ${item.override.byName}` : ""}, {formatTime(item.override.at)}: <span className="whitespace-pre-wrap">{item.override.reason}</span>
                  </span>
                )}
              </td>
              <td className="border-b border-border px-2.5 py-2 text-fg-muted [overflow-wrap:anywhere]">{runText(item)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollArea>
  );
}

function CycleTotals({ label, cycles }: { label: string; cycles: CycleSnapshot[] }) {
  if (!cycles.length) return <p className="text-xs text-fg-muted">No cycles belong to this plan.</p>;
  return (
    <ScrollArea label={label}>
      <table aria-label={label} className="w-full text-xs">
        <thead>
          <tr className="text-left text-fg-muted">
            {[["Cycle", ""], ["Status", ""], ...COUNT_COLUMNS.map(([, name]) => [name, "text-right"])].map(([name, align]) => (
              <th key={name} scope="col" className={`border-b border-border px-2.5 py-[7px] font-bold ${align}`}>
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {cycles.map((cycle) => (
            <tr key={cycle.cycleId}>
              <td className="border-b border-border px-2.5 py-2 font-semibold [overflow-wrap:anywhere]">{cycle.name}</td>
              <td className="border-b border-border px-2.5 py-2">{cycle.status === "closed" ? "Closed" : "Open"}</td>
              {COUNT_COLUMNS.map(([status]) => (
                <td key={status} className="border-b border-border px-2.5 py-2 text-right tabular-nums">
                  {cycle.counts[status]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollArea>
  );
}

/** The recorded decision, or the button that records one (only on a frozen plan, for whoever may). */
function DecisionPanel({ plan, may, onRecord }: { plan: Plan; may: boolean; onRecord: () => void }) {
  const found: Decision | null = plan.decision;
  return (
    <Panel
      title="Decision"
      help={helpText("plan.decision")}
      aside={
        may &&
        plan.baseline &&
        !found && (
          <Button variant="secondary" size="sm" onPress={onRecord}>
            Record decision
          </Button>
        )
      }
    >
      {!found ? (
        <p className="text-xs text-fg-muted">No decision recorded.{!plan.baseline && " Freeze the baseline first; a decision is recorded on a frozen plan."}</p>
      ) : (
        <>
          <dl className="grid grid-cols-[max-content_1fr] items-baseline gap-x-4 gap-y-1.5 text-xs">
            <dt className="text-fg-muted">Outcome</dt>
            <dd className="flex flex-wrap items-center gap-2">
              <Badge tone={found.decision === "go" ? "success" : "danger"}>{found.decision === "go" ? "Go" : "No-go"}</Badge>
              {found.decision === "go" && !found.gatePassed && <Badge tone="warning">Go despite a failed gate</Badge>}
            </dd>
            <dt className="text-fg-muted">Recorded</dt>
            <dd>{formatTime(found.at)}</dd>
            <dt className="text-fg-muted">By</dt>
            <dd>{found.byName ?? "—"}</dd>
            <dt className="text-fg-muted">Environment</dt>
            <dd className="[overflow-wrap:anywhere]">{found.environmentName}</dd>
            <dt className="text-fg-muted">Reason</dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{found.reason}</dd>
          </dl>
          <p className="text-xs text-fg-muted">{rulesNote(found.ruleVersion, found.currentRuleVersion)}</p>
          <h3 className="text-xs font-bold text-heading">Gate when decided</h3>
          <GateTable label="Gate when decided" evaluations={found.evaluations} />
          <h3 className="text-xs font-bold text-heading">Cycle totals when decided</h3>
          <CycleTotals label="Cycle totals when decided" cycles={found.cycles} />
        </>
      )}
    </Panel>
  );
}

/** The decision's own 409s, whose plain codes are other screens' (the proposal queue's, the run's). */
function decisionRefusal(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.status !== 409) return error;
  const code = ({ "already-decided": "decision-already-decided", "environment-missing": "decision-no-environment" } as Record<string, string>)[error.message];
  return code ? new ApiError(error.status, code) : error;
}

/** Loads the live gate when it opens (it is mounted only while open), so each opening reads afresh and sends what it showed. */
function DecisionDialog({ planId, onOpenChange, onDecided, onStale }: { planId: string; onOpenChange: (open: boolean) => void; onDecided: (plan: Plan) => void; onStale: () => void }) {
  const readiness = useResource(() => testApi.readiness(planId), planId + ":readiness");
  const [choice, setChoice] = useState<"go" | "no-go">("no-go");
  const [reason, setReason] = useState("");
  const found: Readiness | undefined = readiness.data;
  const length = reason.trim().length;
  return (
    <FormDialog
      wide
      title="Record decision"
      submitLabel="Record"
      isOpen
      onOpenChange={onOpenChange}
      submitDisabled={!found || length < 10 || length > 500}
      onSubmit={async () => {
        if (!found) return;
        try {
          onDecided(await testApi.recordDecision(planId, { decision: choice, reason: reason.trim(), fingerprint: found.fingerprint }));
        } catch (error) {
          // A changed gate shows its new state behind the message; a decision made first shows on the page.
          if (error instanceof ApiError && error.message === "evaluation-changed") readiness.reload();
          if (error instanceof ApiError && error.message === "already-decided") onStale();
          throw decisionRefusal(error);
        }
      }}
    >
      {(errors) => (
        <>
          <p className="text-xs text-fg-muted">Your name, the time, your reason, the gate of each suite as it is now and the cycle counts below are kept with the plan. A decision cannot be changed or removed.</p>
          {readiness.error && !found ? (
            <ErrorBlock onRetry={readiness.reload} retryLabel="Try again">
              {errorMessage(readiness.error)}
            </ErrorBlock>
          ) : !found ? (
            <Loading label="Loading gate state" />
          ) : (
            <>
              <p className="text-xs text-fg-muted">{rulesNote(found.ruleVersion, found.currentRuleVersion)}</p>
              <p className="text-xs text-fg-muted">Environment: {found.environmentName ?? "none"}</p>
              {found.environmentName === null && <p className="text-xs font-semibold text-fg">{errorMessage(new ApiError(409, "decision-no-environment"))}</p>}
              <h3 className="text-xs font-bold text-heading">Gate per suite</h3>
              <GateTable label="Gate per suite" evaluations={found.evaluations} />
              <h3 className="text-xs font-bold text-heading">Cycle counts to be frozen</h3>
              <CycleTotals label="Cycle counts to be frozen" cycles={found.cycles} />
            </>
          )}
          <fieldset className="grid gap-1.5">
            <legend className="text-xs font-semibold text-fg">Go or No-go</legend>
            <div className="flex gap-3">
              {(["go", "no-go"] as const).map((value) => (
                <label key={value} className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus">
                  <input type="radio" name="decision" value={value} checked={choice === value} onChange={() => setChoice(value)} className="accent-[var(--tb-accent)]" />
                  {value === "go" ? "Go" : "No-go"}
                </label>
              ))}
            </div>
            {/* Room for the note is always there, so the reason field does not jump. */}
            <p className="min-h-4 text-xs font-semibold text-fg">{choice === "go" && found && !found.gatePassed ? "Go despite a failed gate: the record says so." : ""}</p>
          </fieldset>
          <TextField
            name="reason"
            label="Reason"
            help={helpText("plan.decision.reason")}
            description="10 to 500 characters, plain text."
            multiline
            rows={4}
            value={reason}
            onChange={setReason}
            isInvalid={!!errors.reason || length > 500}
            errorMessage={errors.reason ?? "Write 10 to 500 characters."}
          />
        </>
      )}
    </FormDialog>
  );
}

const formValues = (plan: Plan) => ({
  name: plan.name,
  description: plan.description,
  caseKeys: plan.scope.caseKeys.join("\n"),
  folders: plan.scope.folders,
  environmentId: plan.environmentId ?? "none",
  startDate: plan.startDate ?? "",
  endDate: plan.endDate ?? "",
  exit: plan.exitRuleVersion === null ? "current" : String(plan.exitRuleVersion),
});

function PlanForm({
  plan,
  edit: mayEdit,
  environments,
  folders,
  onStart,
  onDirty,
  onSaved,
  onChanged,
}: {
  plan: Plan;
  edit: boolean;
  environments: Array<{ id: string; label: string }>;
  folders: string[];
  onStart: () => void;
  onDirty: (dirty: boolean) => void;
  onSaved: (plan: Plan) => void;
  onChanged: (message: string) => void;
}) {
  // A recorded decision ends every edit (the server answers 409 plan-decided).
  const decided = plan.decision != null;
  const edit = mayEdit && !decided;
  const initial = formValues(plan);
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const set = (field: keyof typeof initial) => (value: string) => setValues((all) => ({ ...all, [field]: value }));
  // A frozen baseline locks the cases, environment and exit criteria: the stored values show, and are sent back unchanged (the server accepts the same value).
  const frozen = plan.baseline !== null;
  const lock = !edit || frozen;
  const shown = frozen ? { ...values, caseKeys: initial.caseKeys, folders: initial.folders, environmentId: initial.environmentId, exit: initial.exit } : values;
  const dirty =
    JSON.stringify({ ...shown, caseKeys: sorted(list(shown.caseKeys)), folders: sorted(shown.folders) }) !==
    JSON.stringify({ ...initial, caseKeys: sorted(list(initial.caseKeys)), folders: sorted(initial.folders) });

  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty]);

  // Closing the tab or following a link away asks first, but only while the form holds unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    setLeaveGuard(() => confirm(LEAVE));
    return () => {
      removeEventListener("beforeunload", warn);
      setLeaveGuard(null);
    };
  }, [dirty]);

  const refuse = (found: Record<string, string>) => {
    setErrors(found);
    const first = Object.keys(found)[0];
    form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const start = values.startDate.trim();
    const end = values.endDate.trim();
    const found: Record<string, string> = {};
    if (!values.name.trim()) found.name = "Required.";
    if (start && !isDay(start)) found.startDate = FIELD_TEXT.startDate!;
    if (end && !isDay(end)) found.endDate = FIELD_TEXT.endDate!;
    if (!found.startDate && !found.endDate && start && end && end < start) found.endDate = END_BEFORE_START;
    if (Object.keys(found).length) return refuse(found);
    setBusy(true);
    setErrors({});
    onStart();
    try {
      const next = await testApi.updatePlan(plan.id, {
        editCount: plan.editCount,
        name: values.name.trim(),
        description: values.description,
        scope: { caseKeys: sorted(list(shown.caseKeys)), folders: sorted(shown.folders) },
        environmentId: shown.environmentId === "none" ? null : shown.environmentId,
        startDate: start || null,
        endDate: end || null,
        exitRuleVersion: shown.exit === "current" ? null : Number(shown.exit),
      });
      // What the server stored is the new baseline, so the form is not dirty and its guard goes with the effect's cleanup.
      setValues(formValues(next));
      onSaved(next);
    } catch (error) {
      // Someone saved, or froze the baseline, first: say so and load their version.
      if (error instanceof ApiError && error.status === 409 && (error.message === "plan-changed" || error.message === "baseline-frozen" || error.message === "plan-decided")) return onChanged(errorMessage(error));
      const { field, message } = failure(error);
      refuse({ [field]: message });
    } finally {
      setBusy(false);
    }
  };

  const envItems = [
    { id: "none", label: "None" },
    ...(plan.environmentId && !environments.some((env) => env.id === plan.environmentId)
      ? [{ id: plan.environmentId, label: `${plan.environmentName ?? "Environment"}${plan.environmentDeleted ? " (deleted)" : ""}` }]
      : []),
    ...environments,
  ];
  const exitItems = [
    { id: "current", label: `Project's current (v${plan.currentRuleVersion})` },
    ...Array.from({ length: plan.currentRuleVersion + 1 }, (_, at) => plan.currentRuleVersion - at).map((version) => ({ id: String(version), label: `v${version}` })),
  ];
  const known = sorted([...folders, ...plan.scope.folders]);
  const toggle = (folder: string, on: boolean) => setValues((all) => ({ ...all, folders: on ? [...all.folders, folder] : all.folders.filter((item) => item !== folder) }));

  return (
    <Panel title="Details" help={false}>
      <form ref={form} onSubmit={submit} noValidate autoComplete="off" className="grid max-w-2xl gap-4">
        {decided && <p className="text-xs text-fg-muted">This plan has a recorded decision, so it can no longer be edited. Create a revision for further work.</p>}
        {frozen && !decided && <p className="text-xs text-fg-muted">The baseline is frozen, so the cases, folders, environment and exit criteria are locked. Name, description and dates can still change.</p>}
        <TextField name="name" label="Name" help={false} value={values.name} onChange={set("name")} isReadOnly={!edit} isInvalid={!!errors.name} errorMessage={errors.name} />
        <TextField name="description" label="Description" help={false} multiline rows={3} value={values.description} onChange={set("description")} isReadOnly={!edit} isInvalid={!!errors.description} errorMessage={errors.description} />
        <TextField
          name="caseKeys"
          label="Case keys"
          help={helpText("plan.scope")}
          multiline
          rows={4}
          spellCheck="false"
          placeholder="TC-001"
          description="One key per line, or separated by commas."
          value={shown.caseKeys}
          onChange={set("caseKeys")}
          isReadOnly={lock}
          isInvalid={!!errors.caseKeys}
          errorMessage={errors.caseKeys}
        />
        <fieldset className="grid gap-1.5">
          <legend className="text-xs font-semibold text-fg">Folders</legend>
          {known.length ? (
            <div className="grid max-h-40 gap-1 overflow-auto">
              {known.map((folder) => (
                <Checkbox key={folder} help={false} isDisabled={lock} isSelected={shown.folders.includes(folder)} onChange={(on) => toggle(folder, on)}>
                  {folder}
                </Checkbox>
              ))}
            </div>
          ) : (
            <p className="text-xs text-fg-muted">This project has no folders yet.</p>
          )}
        </fieldset>
        <Select
          name="environmentId"
          label="Environment"
          help={false}
          items={envItems}
          selectedKey={shown.environmentId}
          onSelectionChange={(key) => set("environmentId")(String(key))}
          isDisabled={lock}
          isInvalid={!!errors.environmentId}
          errorMessage={errors.environmentId}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            name="startDate"
            label="Start date"
            help={false}
            placeholder="2026-12-01"
            description="YYYY-MM-DD"
            spellCheck="false"
            inputMode="numeric"
            value={values.startDate}
            onChange={set("startDate")}
            isReadOnly={!edit}
            isInvalid={!!errors.startDate}
            errorMessage={errors.startDate}
          />
          <TextField
            name="endDate"
            label="End date"
            help={false}
            placeholder="2026-12-15"
            description="YYYY-MM-DD"
            spellCheck="false"
            inputMode="numeric"
            value={values.endDate}
            onChange={set("endDate")}
            isReadOnly={!edit}
            isInvalid={!!errors.endDate}
            errorMessage={errors.endDate}
          />
        </div>
        <Select
          name="exitRuleVersion"
          label="Exit criteria"
          help={helpText("plan.exitCriteria")}
          items={exitItems}
          selectedKey={shown.exit}
          onSelectionChange={(key) => set("exit")(String(key))}
          isDisabled={lock}
          isInvalid={!!errors.exitRuleVersion}
          errorMessage={errors.exitRuleVersion}
          description={`${plan.exitRuleVersion === null ? "Follows the project's current rules" : "Pinned to v" + plan.exitCriteria.version}. Project is at v${plan.currentRuleVersion}. ${rulesText(plan.exitCriteria.rules)}.`}
        />
        {/* Room for the message is always there, so the buttons do not jump. */}
        <div className="min-h-5">
          {errors.form && (
            <p role="alert" className="text-sm text-danger-fg">
              {errors.form}
            </p>
          )}
        </div>
        {edit && (
          <div className="flex items-center gap-3">
            {/* Not disabled while it runs: a disabled button would drop the keyboard focus; `busy` ignores a second press. */}
            <Button type="submit">{busy ? "Saving…" : "Save plan"}</Button>
            {dirty && <span className="text-xs text-fg-muted">Unsaved changes</span>}
          </div>
        )}
        {!mayEdit && <p className="text-xs text-fg-muted">You can read this plan but not change it.</p>}
      </form>
    </Panel>
  );
}
