import { useEffect, useRef, useState } from "react";
import { Bug, CheckCheck, Download, Lock, Plus } from "lucide-react";
import {
  Badge,
  type BadgeTone,
  Button,
  cx,
  EmptyState,
  ErrorBlock,
  Kbd,
  LinkButton,
  Loading,
  Menu,
  MenuItem,
  MenuTrigger,
  PageHeader,
  Panel,
  ResultBar,
  ScrollArea,
  SectionLabel,
  SegmentedControl,
  Select,
  TextField,
} from "@test-bench/ui";
import { api, errorMessage } from "../api";
import { type Cycle, type CycleItem, type ItemStatus, type StepResult, testApi } from "../api-testing";
import { ConfirmDialog, FormDialog, formatTime, LoadState, NoProject } from "../components";
import { ExportDialog } from "../export-dialog";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, navigate } from "../router";
import { ago } from "../run-ui";
import { goPending, shortcutsOn } from "../shell/shortcuts";
import { LineBlock } from "./step-table";

const ITEM: Record<ItemStatus, [BadgeTone, string, string]> = {
  untested: ["neutral", "untested", "○"],
  passed: ["success", "pass", "P"],
  failed: ["danger", "fail", "F"],
  blocked: ["ai", "blocked", "B"],
  skipped: ["neutral", "skip", "S"],
};
const GLYPH: Record<ItemStatus, string> = {
  untested: "border border-dashed border-border-strong text-fg-muted",
  passed: "bg-success-subtle text-success-fg",
  failed: "bg-danger-subtle text-danger-fg",
  blocked: "bg-ai-subtle text-ai",
  skipped: "bg-canvas text-fg-muted",
};
const KEYS: Record<string, ItemStatus> = { p: "passed", f: "failed", b: "blocked", s: "skipped", u: "untested" };

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/** The case result that follows from its steps: a failure wins, then blocked; all steps done means passed. */
export function caseStatus(steps: StepResult[], count: number): ItemStatus {
  if (steps.some((step) => step.status === "failed")) return "failed";
  if (steps.some((step) => step.status === "blocked")) return "blocked";
  const done = steps.slice(0, count).filter((step) => step.status !== "untested");
  if (done.length < count) return "untested";
  return done.every((step) => step.status === "skipped") ? "skipped" : "passed";
}

function Glyph({ status, current }: { status: ItemStatus; current?: boolean }) {
  return (
    <span aria-hidden="true" className={cx("inline-grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-extrabold", current ? "bg-info-subtle text-heading" : GLYPH[status])}>
      {current ? "▸" : ITEM[status][2]}
    </span>
  );
}

export function ManualPage({ cycleId }: { cycleId?: string }) {
  const { projectId } = useProject();
  if (cycleId) return <CyclePage cycleId={cycleId} />;
  if (!projectId)
    return (
      <>
        <PageHeader title="Manual QC" />
        <NoProject />
      </>
    );
  return <ProjectCycles projectId={projectId} />;
}

const total = (cycle: Cycle) => Object.values(cycle.counts).reduce((a, b) => a + b, 0);

function ProjectCycles({ projectId }: { projectId: string }) {
  const { can } = useMe();
  const cycles = useResource(() => testApi.cycles(projectId), projectId);
  const plans = useResource(() => testApi.plans(projectId), projectId);
  const environments = useResource(() => api.environments(projectId), projectId);
  const cases = useResource(() => testApi.cases(projectId), projectId);
  const [dialog, setDialog] = useState<"plan" | "cycle" | null>(null);
  const folders = [...new Set((cases.data ?? []).map((item) => item.folder).filter(Boolean))].sort();
  const tags = [...new Set((cases.data ?? []).flatMap((item) => item.tags))].sort();
  const open = (cycles.data ?? []).filter((cycle) => cycle.status === "open");

  return (
    <>
      <PageHeader
        title="Manual QC"
        description="A cycle runs a fixed set of case versions; results stay with the version that was tested."
        actions={
          can(projectId, "manual.execute") && (
            <>
              <Button variant="secondary" onPress={() => setDialog("plan")}>
                New plan
              </Button>
              <Button onPress={() => setDialog("cycle")}>
                <Plus aria-hidden="true" />
                New cycle
              </Button>
            </>
          )
        }
      />
      <Panel padding="none" title="Cycles" aside={cycles.data ? `${open.length} open · ${cycles.data.length} total` : undefined}>
        <LoadState
          loading={cycles.loading}
          error={cycles.error}
          onRetry={cycles.reload}
          inset
          empty={!cycles.data?.length}
          emptyText="No cycles yet. Create one from the cases you want to test by hand."
          emptyAction={
            can(projectId, "manual.execute") && (
              <Button variant="secondary" size="sm" onPress={() => setDialog("cycle")}>
                <Plus aria-hidden="true" />
                New cycle
              </Button>
            )
          }
        >
          <ScrollArea label="Cycles">
          <table aria-label="Cycles" className="w-full text-xs">
            <thead>
              <tr className="text-left text-fg-muted">
                {["Cycle", "Plan", "Progress", "Status", "Created"].map((label) => (
                  <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(cycles.data ?? []).map((cycle) => {
                const all = total(cycle);
                const done = all - cycle.counts.untested;
                return (
                  <tr key={cycle.id} className="hover:bg-surface-muted">
                    <td className="border-b border-border px-2.5 py-2 font-semibold">
                      <a href={href("manual/" + cycle.id)} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
                        {cycle.name}
                      </a>
                      {cycle.tester && <span className="block font-normal text-fg-muted">{cycle.tester}</span>}
                    </td>
                    <td className="border-b border-border px-2.5 py-2 text-fg-muted">{plans.data?.find((plan) => plan.id === cycle.planId)?.name ?? "—"}</td>
                    <td className="border-b border-border px-2.5 py-2">
                      <div className="flex items-center gap-2.5">
                        <ResultBar
                          className="w-32"
                          total={Math.max(all, 1)}
                          passed={cycle.counts.passed}
                          failed={cycle.counts.failed}
                          flaky={cycle.counts.blocked}
                          skipped={cycle.counts.skipped}
                          label={`${done} of ${all} done`}
                        />
                        <span className="whitespace-nowrap tabular-nums">
                          {done}/{all}
                        </span>
                        {cycle.counts.failed > 0 && <Badge tone="danger">{cycle.counts.failed} failed</Badge>}
                      </div>
                    </td>
                    <td className="border-b border-border px-2.5 py-2">{cycle.status === "closed" ? <Badge>Closed</Badge> : <Badge tone="accent">Open</Badge>}</td>
                    <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{ago(cycle.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </ScrollArea>
        </LoadState>
      </Panel>

      <FormDialog
        title="New plan"
        submitLabel="Create plan"
        isOpen={dialog === "plan"}
        onOpenChange={(open) => setDialog(open ? "plan" : null)}
        onSubmit={async (values) => {
          await testApi.createPlan(projectId, { name: values.name, description: values.description });
          plans.reload();
        }}
      >
        {(errors) => (
          <>
            <TextField name="name" label="Name" placeholder="Release 2.4" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
            <TextField name="description" label="Scope" multiline rows={3} />
          </>
        )}
      </FormDialog>

      <FormDialog
        title="New cycle"
        submitLabel="Create cycle"
        isOpen={dialog === "cycle"}
        onOpenChange={(open) => setDialog(open ? "cycle" : null)}
        onSubmit={async (values) => {
          const cycle = await testApi.createCycle(projectId, {
            name: values.name,
            tester: values.tester,
            planId: values.planId === "none" ? null : values.planId,
            environmentId: values.environmentId === "none" ? null : values.environmentId,
            filter: {
              folder: values.folder === "all" ? undefined : values.folder,
              tag: values.tag === "all" ? undefined : values.tag,
              priority: values.priority === "all" ? undefined : values.priority,
            },
          });
          navigate("manual/" + cycle.id);
        }}
      >
        {(errors) => (
          <>
            <TextField name="name" label="Name" placeholder="Sprint 12 regression" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
            <TextField name="tester" label="Tester" />
            <div className="grid grid-cols-2 gap-3">
              <Select name="planId" label="Plan" items={[{ id: "none", label: "None" }, ...(plans.data ?? []).map((plan) => ({ id: plan.id, label: plan.name }))]} defaultSelectedKey="none" />
              <Select
                name="environmentId"
                label="Environment"
                items={[{ id: "none", label: "None" }, ...(environments.data ?? []).map((env) => ({ id: env.id, label: env.name }))]}
                defaultSelectedKey="none"
              />
              <Select name="folder" label="Folder" items={[{ id: "all", label: "All" }, ...folders.map((id) => ({ id, label: id }))]} defaultSelectedKey="all" />
              <Select name="tag" label="Tag" items={[{ id: "all", label: "All" }, ...tags.map((id) => ({ id, label: id }))]} defaultSelectedKey="all" />
              <Select
                name="priority"
                label="Priority"
                items={[{ id: "all", label: "All" }, ...["blocker", "critical", "high", "medium", "low"].map((id) => ({ id, label: id }))]}
                defaultSelectedKey="all"
              />
            </div>
            {errors.caseIds && (
              <p role="alert" className="text-xs text-danger-fg">
                {errors.caseIds}
              </p>
            )}
          </>
        )}
      </FormDialog>
    </>
  );
}

interface Draft {
  steps: StepResult[];
  note: string;
  defect: string;
  /** Status set by key or button on a case without steps. */
  status: ItemStatus | null;
}

const blankSteps = (item: CycleItem) =>
  item.case.steps.map((_, index) => item.stepResults[index] ?? { status: "untested" as ItemStatus, actual: "" });

/** Draft 1 frame (g): one case at a time, step by step, keyboard first. */
function CyclePage({ cycleId }: { cycleId: string }) {
  const cycle = useResource(() => testApi.cycle(cycleId), cycleId);
  const [index, setIndex] = useState(0);
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<Draft>({ steps: [], note: "", defect: "", status: null });
  const [autoAdvance, setAutoAdvance] = useState(true);
  const [onlyLeft, setOnlyLeft] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [issue, setIssue] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [closing, setClosing] = useState(false);
  const { can } = useMe();
  const placed = useRef(false);
  const listRef = useRef<HTMLOListElement>(null);
  const items = cycle.data?.items ?? [];
  const current: CycleItem | undefined = items[index];
  const closed = cycle.data?.status === "closed";

  // Open on the first untested case once the cycle loads.
  useEffect(() => {
    if (placed.current || !items.length) return;
    placed.current = true;
    const first = items.findIndex((item) => item.status === "untested");
    if (first > 0) setIndex(first);
  }, [items.length]);

  useEffect(() => {
    if (!current) return;
    const steps = blankSteps(current);
    setDraft({ steps, note: current.note, defect: current.defectKey ?? "", status: null });
    const firstOpen = steps.findIndex((item) => item.status === "untested");
    setStep(firstOpen === -1 ? 0 : firstOpen);
    setFailure(undefined);
  }, [current?.caseId, current?.executedAt]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const nextUntested = (from: number, direction = 1) => {
    for (let offset = 1; offset <= items.length; offset++) {
      const position = (from + direction * offset + items.length) % items.length;
      if (items[position]!.status === "untested" && position !== from) return position;
    }
    return -1;
  };
  const next = current ? nextUntested(index) : -1;
  const statusOf = (value: Draft) => (current && current.case.steps.length ? caseStatus(value.steps, current.case.steps.length) : (value.status ?? current?.status ?? "untested"));

  const save = async (value: Draft, advance: boolean) => {
    if (!current) return;
    try {
      await testApi.record(cycleId, [
        { caseId: current.caseId, status: statusOf(value), note: value.note, defectKey: value.defect || null, steps: current.case.steps.length ? value.steps : undefined },
      ]);
      setFailure(undefined);
      cycle.reload();
      if (advance && autoAdvance && next !== -1) setIndex(next);
      else if (advance && index < items.length - 1) setIndex(index + 1);
    } catch (error) {
      setFailure(errorMessage(error));
    }
  };
  const setStepStatus = (position: number, status: ItemStatus) => {
    const steps = draft.steps.map((item, at) => (at === position ? { ...item, status } : item));
    const value = { ...draft, steps };
    setDraft(value);
    if (position < steps.length - 1) setStep(position + 1);
    return value;
  };
  const mark = (status: ItemStatus) => {
    if (!current || closed) return;
    if (!current.case.steps.length) return void save({ ...draft, status }, true);
    const value = setStepStatus(step, status);
    // The last step, or a failure with auto-advance on, finishes the case.
    if (step === draft.steps.length - 1 && autoAdvance) void save(value, true);
  };

  // P F B S U set the current step (or case); Enter saves and advances; N / Shift+N next or previous untested.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // defaultPrevented: the global handler already used this key (g then s navigates, it is not Skip).
      if (closed || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || typing(event.target) || document.querySelector("[role=dialog]") || goPending() || !shortcutsOn()) return;
      const key = event.key.toLowerCase();
      if (KEYS[key] && !event.shiftKey) {
        event.preventDefault();
        mark(KEYS[key]!);
      } else if (key === "enter") {
        if ((event.target as HTMLElement).closest("button, a")) return;
        event.preventDefault();
        void save(draft, true);
      } else if (key === "n") {
        event.preventDefault();
        const target = nextUntested(index, event.shiftKey ? -1 : 1);
        if (target !== -1) setIndex(target);
      } else if (key === "j") {
        event.preventDefault();
        setIndex((value) => Math.min(value + 1, items.length - 1));
      } else if (key === "k") {
        event.preventDefault();
        setIndex((value) => Math.max(value - 1, 0));
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  if (cycle.error)
    return (
      <>
        <PageHeader title="Cycle" />
        <ErrorBlock onRetry={cycle.reload}>{errorMessage(cycle.error)}</ErrorBlock>
      </>
    );
  const data = cycle.data;
  const counts = data?.counts ?? { passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 0 };
  const all = items.length;
  const done = all - counts.untested;
  const failedStep = draft.steps.findIndex((item) => item.status === "failed");
  const shown = items.map((item, position) => ({ item, position })).filter(({ item, position }) => !onlyLeft || item.status === "untested" || position === index);
  const issueText =
    current && failedStep !== -1
      ? `[${current.case.key} · step ${failedStep + 1}] ${current.case.steps[failedStep]!.action}. Actual: ${draft.steps[failedStep]!.actual || "(not typed)"}. Expected: ${current.case.steps[failedStep]!.expected}.`
      : null;

  return (
    <>
      <PageHeader
        title={data?.name ?? "Cycle"}
        description={data && [data.tester, closed ? "closed" : "open", "created " + ago(data.createdAt)].filter(Boolean).join(" · ")}
        actions={
          data && (
            <>
              <Button variant="secondary" onPress={() => setExporting(true)}>
                <Download aria-hidden="true" />
                Report…
              </Button>
              {!closed && can(data.projectId, "manual.execute") && (
                <Button variant="secondary" onPress={() => setClosing(true)}>
                  <Lock aria-hidden="true" />
                  Close cycle
                </Button>
              )}
            </>
          )
        }
      />
      {!closed && (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <p aria-label="Keyboard keys for this session" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
            {[
              ["P", "pass"],
              ["F", "fail"],
              ["B", "blocked"],
              ["S", "skip"],
              ["U", "untested"],
              ["Enter", "save"],
              ["N", "next untested"],
              ["?", "all keys"],
            ].map(([key, label]) => (
              <span key={key} className="inline-flex items-center gap-1.5">
                <Kbd>{key}</Kbd> {label}
              </span>
            ))}
          </p>
          <SegmentedControl
            label="Auto-advance"
            value={autoAdvance ? "on" : "off"}
            onChange={(id) => setAutoAdvance(id === "on")}
            items={[
              { id: "on", label: "Auto-advance on" },
              { id: "off", label: "Off" },
            ]}
          />
        </div>
      )}
      {data && (
        <div className="flex flex-wrap items-center gap-3.5">
          <ResultBar
            className="min-w-48 flex-1"
            size="lg"
            total={Math.max(all, 1)}
            passed={counts.passed}
            failed={counts.failed}
            flaky={counts.blocked}
            skipped={counts.skipped}
            label={`${done} of ${all} done`}
          />
          <span className="text-[13px] font-extrabold text-heading tabular-nums">
            {done} / {all} done
          </span>
          <span className="text-xs text-fg-muted">
            {counts.passed} pass · {counts.failed} fail · {counts.blocked} blocked · {counts.skipped} skipped · {counts.untested} untested
          </span>
        </div>
      )}

      {cycle.loading && !data ? (
        <Loading />
      ) : !items.length ? (
        <Panel>
          <EmptyState
            action={
              <LinkButton variant="secondary" size="sm" href={href("import")}>
                Import cases
              </LinkButton>
            }
          >
            No cases in this cycle. Import cases or create another cycle.
          </EmptyState>
        </Panel>
      ) : (
        <div className="grid min-h-0 grid-cols-1 items-start gap-3.5 lg:grid-cols-[300px_minmax(0,1fr)]">
          <Panel
            padding="none"
            title={(data?.name ?? "") + " cases"}
            aside={
              <SegmentedControl
                label="Show cases"
                value={onlyLeft ? "left" : "all"}
                onChange={(id) => setOnlyLeft(id === "left")}
                items={[
                  { id: "all", label: "All" },
                  { id: "left", label: "Left" },
                ]}
              />
            }
          >
            <ol ref={listRef} aria-label="Cases in this cycle" className="max-h-[60vh] overflow-auto">
              {shown.map(({ item, position }) => (
                <li key={item.caseId} data-index={position}>
                  <button
                    type="button"
                    aria-current={position === index ? "true" : undefined}
                    onClick={() => setIndex(position)}
                    className={cx(
                      "flex w-full items-center gap-2.5 border-t border-border px-3 py-[9px] text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset",
                      position === index ? "bg-accent-subtle shadow-[inset_3px_0_0_var(--tb-accent)]" : position === next ? "shadow-[inset_3px_0_0_var(--tb-warning)] hover:bg-surface-muted" : "hover:bg-surface-muted",
                    )}
                  >
                    <Glyph status={item.status} current={position === index} />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{item.case.key}</span>
                    <span className="text-[11px] text-fg-muted">{position === index ? (item.status === "untested" ? "current" : "current · " + ITEM[item.status][1]) : position === next ? "→ next untested" : ITEM[item.status][1]}</span>
                  </button>
                </li>
              ))}
            </ol>
          </Panel>

          {current && (
            <section aria-label={"Case " + current.case.key} className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <span className="font-mono text-[11px] text-fg-muted">
                    {[current.case.key, current.case.priority, current.case.folder, "v" + current.caseVersion].filter(Boolean).join(" · ")}
                  </span>
                  <h2 className="text-base font-extrabold text-heading">{current.case.title}</h2>
                </div>
                {failedStep !== -1 ? (
                  <Badge tone="danger">step {failedStep + 1} failed</Badge>
                ) : (
                  <Badge tone={ITEM[statusOf(draft)][0]}>{ITEM[statusOf(draft)][1]}</Badge>
                )}
              </div>
              {current.case.objective && (
                <div className="text-xs">
                  <SectionLabel>Objective</SectionLabel>
                  <p className="mt-1 whitespace-pre-line [overflow-wrap:anywhere]">{current.case.objective}</p>
                </div>
              )}
              <LineBlock title="Precondition" lines={current.case.preconditions} />
              <LineBlock title="Test data" lines={current.case.testData} />
              {current.case.steps.length > 0 ? (
                <ScrollArea label="Steps, expected and actual">
                  {/* Below md each step stacks (Step, Expected, Actual, Status) so the result buttons need no sideways scroll; the roles keep the table semantics when display changes. */}
                  <table role="table" aria-label="Steps, expected and actual" className="w-full text-xs max-md:block">
                    <thead role="rowgroup" className="max-md:sr-only">
                      <tr role="row" className="text-left text-fg-muted">
                        <th role="columnheader" scope="col" className="w-7 border-b border-border px-2.5 py-[7px] font-bold">
                          #
                        </th>
                        <th role="columnheader" scope="col" className="w-[28%] border-b border-border px-2.5 py-[7px] font-bold">
                          Step
                        </th>
                        <th role="columnheader" scope="col" className="w-[26%] border-b border-border px-2.5 py-[7px] font-bold">
                          Expected
                        </th>
                        <th role="columnheader" scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                          Actual
                        </th>
                        <th role="columnheader" scope="col" className="w-[150px] border-b border-border px-2.5 py-[7px] font-bold">
                          Status
                        </th>
                      </tr>
                    </thead>
                    <tbody role="rowgroup" className="max-md:block">
                      {current.case.steps.map((item, position) => {
                        const result = draft.steps[position] ?? { status: "untested" as ItemStatus, actual: "" };
                        // Padding-free base: cx does not resolve conflicting utilities, so each cell adds its own.
                        const cell = "border-b border-border px-2.5 max-md:col-start-2 max-md:border-b-0 max-md:py-1 max-md:before:block max-md:before:text-[11px] max-md:before:font-bold max-md:before:text-fg-muted";
                        return (
                          <tr
                            key={position}
                            role="row"
                            onClick={() => setStep(position)}
                            className={cx("align-top max-md:grid max-md:grid-cols-[2rem_minmax(0,1fr)] max-md:border-b max-md:border-border max-md:py-1", position === step && !closed && "bg-info-subtle")}
                          >
                            <td role="cell" className="border-b border-border px-2.5 py-2 max-md:col-start-1 max-md:row-span-4 max-md:border-b-0 max-md:py-1">{item.number}</td>
                            <td role="cell" className={cx(cell, "py-2 max-md:before:content-['Step']")}>
                              {item.action}
                              {item.data && <span className="block text-fg-muted">Test data: {item.data}</span>}
                            </td>
                            <td role="cell" className={cx(cell, "py-2 text-fg-muted max-md:before:content-['Expected']")}>{item.expected}</td>
                            <td role="cell" className={cx(cell, "py-1.5 max-md:before:content-['Actual']", result.status === "failed" && "text-danger-fg")}>
                              {closed ? (
                                result.actual || "—"
                              ) : (
                                <TextField
                                  label={`Actual result, step ${position + 1}`}
                                  hideLabel
                                  placeholder="Actual…"
                                  value={result.actual}
                                  onFocus={() => setStep(position)}
                                  onChange={(actual) => setDraft({ ...draft, steps: draft.steps.map((entry, at) => (at === position ? { ...entry, actual } : entry)) })}
                                />
                              )}
                            </td>
                            <td role="cell" className={cx(cell, "py-1.5 max-md:before:content-['Status']")}>
                              <SegmentedControl
                                label={`Status, step ${position + 1}`}
                                value={result.status === "untested" ? "" : result.status}
                                onChange={(status) => (setStep(position), setStepStatus(position, status as ItemStatus))}
                                items={(["passed", "failed", "blocked", "skipped"] as const).map((status) => ({ id: status, label: ITEM[status][2] }))}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollArea>
              ) : (
                <p className="text-xs text-fg-muted">This case has no steps; P, F, B or S records the whole case.</p>
              )}
              <LineBlock title="Postconditions" lines={current.case.postconditions} />
              <div className="grid gap-2.5 md:grid-cols-[1fr_12rem]">
                <TextField label="Note" multiline rows={2} value={draft.note} onChange={(note) => setDraft({ ...draft, note })} isDisabled={closed} />
                <TextField label="Defect" placeholder="PROJ-123" value={draft.defect} onChange={(defect) => setDraft({ ...draft, defect })} isDisabled={closed} />
              </div>
              {failure && (
                <ErrorBlock onRetry={() => void save(draft, false)}>Not saved: {failure}</ErrorBlock>
              )}
              {!closed && (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <Button
                    variant="danger-outline"
                    onPress={() => {
                      const value = current.case.steps.length && failedStep === -1 ? setStepStatus(step, "failed") : { ...draft, status: "failed" as ItemStatus };
                      void save(value, false);
                      setIssue(current.caseId);
                    }}
                  >
                    <Bug aria-hidden="true" />
                    Fail &amp; create issue ↗
                  </Button>
                  {current.case.steps.length > 0 && (
                    <Button
                      variant="secondary"
                      onPress={() => setDraft({ ...draft, steps: draft.steps.map((item) => (item.status === "untested" ? { ...item, status: "passed" } : item)) })}
                    >
                      Pass remaining steps
                    </Button>
                  )}
                  <MenuTrigger>
                    <Button variant="ghost">
                      <CheckCheck aria-hidden="true" />
                      Mark remaining cases…
                    </Button>
                    <Menu
                      aria-label="Mark this and the cases below"
                      onAction={(key) =>
                        void testApi
                          .record(
                            cycleId,
                            items.slice(index).filter((item) => item.status === "untested").map((item) => ({ caseId: item.caseId, status: key as ItemStatus, note: item.note, defectKey: item.defectKey })),
                          )
                          .then(cycle.reload, (error) => setFailure(errorMessage(error)))
                      }
                    >
                      {(["blocked", "skipped", "passed"] as const).map((status) => (
                        <MenuItem key={status} id={status}>
                          Untested from here as {ITEM[status][1]}
                        </MenuItem>
                      ))}
                    </Menu>
                  </MenuTrigger>
                  <span className="flex-1" />
                  <Button onPress={() => void save(draft, true)}>
                    Save &amp; next (Enter){next !== -1 && autoAdvance ? " → " + items[next]!.case.key : ""}
                  </Button>
                </div>
              )}
              {issueText && (
                <div className="rounded-xl border border-border bg-canvas px-3 py-2.5">
                  <SectionLabel>Issue draft, prefilled from step {failedStep + 1}</SectionLabel>
                  <p className="mt-1 font-mono text-[11px] leading-relaxed">{issueText}</p>
                </div>
              )}
              {current.executedAt && <p className="text-[11px] text-fg-muted">Last saved {formatTime(current.executedAt)}</p>}
            </section>
          )}
        </div>
      )}
      <ConfirmDialog
        title={`Close ${data?.name ?? "this cycle"}?`}
        body="A closed cycle keeps its results but can no longer be changed."
        confirmLabel="Close cycle"
        isOpen={closing}
        onOpenChange={setClosing}
        onConfirm={() => testApi.closeCycle(cycleId).then(cycle.reload)}
      />
      {exporting && <ExportDialog kind="cycle" path={`/cycles/${cycleId}/report`} subject={data?.name} isOpen onOpenChange={setExporting} />}
      <IssueDialog
        projectId={data?.projectId ?? ""}
        item={issue && current?.caseId === issue ? current : null}
        text={issueText}
        onClose={() => setIssue(null)}
        onSaved={(key) => current && void save({ ...draft, defect: key, status: "failed" }, false)}
      />
    </>
  );
}

function IssueDialog({
  projectId,
  item,
  text,
  onClose,
  onSaved,
}: {
  projectId: string;
  item: CycleItem | null;
  text: string | null;
  onClose: () => void;
  onSaved: (key: string) => void;
}) {
  return (
    <FormDialog
      key={item?.caseId ?? "none"}
      title={"Issue for " + (item?.case.key ?? "")}
      submitLabel="Save issue"
      isOpen={item !== null}
      onOpenChange={(open) => !open && onClose()}
      onSubmit={async (values) => {
        if (!item) return;
        const defect = values.key
          ? await testApi.linkDefect(projectId, { key: values.key, url: values.url || undefined, title: values.title, caseKey: item.case.key })
          : await testApi.createDefect(projectId, { title: values.title, description: values.description, caseKey: item.case.key });
        onSaved(defect.key);
      }}
    >
      {(errors) =>
        item && (
          <>
            <TextField name="title" label="Title" defaultValue={item.case.key + " fails: " + item.case.title} isInvalid={!!errors.title} errorMessage={errors.title} />
            <TextField name="description" label="Description" multiline rows={5} defaultValue={text ?? item.case.key + ": " + item.case.title} />
            <p className="text-xs text-fg-muted">Leave the key empty to open the issue in the project's tracker, or enter an existing issue to link it.</p>
            <div className="grid grid-cols-2 gap-3">
              <TextField name="key" label="Existing issue key" placeholder="PROJ-123" isInvalid={!!errors.key} errorMessage={errors.key} />
              <TextField name="url" label="Issue link" isInvalid={!!errors.url} errorMessage={errors.url} />
            </div>
          </>
        )
      }
    </FormDialog>
  );
}
