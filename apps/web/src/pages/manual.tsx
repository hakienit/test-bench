import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Bug, CheckCheck, Download, Globe, Lock, Paperclip, Plus, Trash2 } from "lucide-react";
import {
  Badge,
  type BadgeTone,
  Button,
  Checkbox,
  cx,
  EmptyState,
  ErrorBlock,
  HelpTip,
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
import { api, ApiError, errorMessage, MESSAGES } from "../api";
import { browserApi } from "../api-browser";
import { evidenceApi } from "../api-evidence";
import { type Cycle, type CycleItem, type HistoryEntry, type ItemResult, type ItemStatus, type StepResult, testApi } from "../api-testing";
import { ConfirmDialog, FormDialog, formatTime, LoadState, NoProject } from "../components";
import { ExportDialog } from "../export-dialog";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { helpText } from "../help-texts";
import { href, navigate, setLeaveGuard } from "../router";
import { ago } from "../run-ui";
import { goPending, shortcutsOn } from "../shell/shortcuts";
import { CaseEvidence } from "./cycle-evidence";
import { AddCasesDialog, AssignBar, type AssigneeFilter, matchesAssignee, removalBlock } from "./cycle-scope";
import { BrowserOnlyNotice, BrowserPanel, CAPTURE_NOTICES, capturesMark } from "./manual-browser";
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
  if (cycleId) return <CyclePage key={cycleId} cycleId={cycleId} />;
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
  /** The plan chosen in New cycle; a decided plan takes no cycle, so the dialog says so before the server does. */
  const [cyclePlan, setCyclePlan] = useState("none");
  const planDecided = plans.data?.find((plan) => plan.id === cyclePlan)?.decision != null;
  const folders = [...new Set((cases.data ?? []).map((item) => item.folder).filter(Boolean))].sort();
  const tags = [...new Set((cases.data ?? []).flatMap((item) => item.tags))].sort();
  const open = (cycles.data ?? []).filter((cycle) => cycle.status === "open");
  const noPlans = !plans.error && !plans.loading && plans.data?.length === 0;

  return (
    <>
      <PageHeader
        title="Manual QC"
        description="A cycle runs a fixed set of case versions; results stay with the version that was tested."
        actions={
          can(projectId, "manual.execute") && (
            <>
              {/* With no plans the panel offers the button; two of the same name would confuse a screen reader. */}
              {!noPlans && (
                <Button variant="secondary" onPress={() => setDialog("plan")}>
                  New plan
                </Button>
              )}
              <Button onPress={() => setDialog("cycle")}>
                <Plus aria-hidden="true" />
                New cycle
              </Button>
            </>
          )
        }
      />
      <Panel padding="none" title="Plans" aside={plans.data ? `${plans.data.length} total` : undefined}>
        {plans.error && !plans.data ? (
          <ErrorBlock inset onRetry={plans.reload} retryLabel="Try again">
            {errorMessage(plans.error)}
          </ErrorBlock>
        ) : plans.loading && !plans.data ? (
          <Loading label="Loading plans" inset />
        ) : !plans.data?.length ? (
          <EmptyState
            inset
            action={
              can(projectId, "manual.execute") && (
                <Button variant="secondary" size="sm" onPress={() => setDialog("plan")}>
                  New plan
                </Button>
              )
            }
          >
            No plans yet. A plan ties cases, an environment and dates to one release.
          </EmptyState>
        ) : (
          <ScrollArea label="Plans">
            <table aria-label="Plans" className="w-full text-xs">
              <thead>
                <tr className="text-left text-fg-muted">
                  {["Plan", "Environment", "Dates", "Baseline", "Decision"].map((label) => (
                    <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {plans.data.map((plan) => (
                  <tr key={plan.id} className="hover:bg-surface-muted">
                    <td className="border-b border-border px-2.5 py-2 font-semibold [overflow-wrap:anywhere]">
                      <a href={href("plans/" + plan.id)} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
                        {plan.name}
                      </a>
                    </td>
                    <td className="border-b border-border px-2.5 py-2 text-fg-muted [overflow-wrap:anywhere]">
                      {plan.environmentId ? `${plan.environmentName ?? "Environment"}${plan.environmentDeleted ? " (deleted)" : ""}` : "—"}
                    </td>
                    <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted tabular-nums">
                      {plan.startDate || plan.endDate ? `${plan.startDate ?? "…"} to ${plan.endDate ?? "…"}` : "—"}
                    </td>
                    <td className="border-b border-border px-2.5 py-2">{plan.baseline ? `${plan.baseline.caseCount} cases frozen` : "Not frozen"}</td>
                    <td className="border-b border-border px-2.5 py-2">{plan.decision ? (plan.decision.decision === "go" ? (plan.decision.gatePassed === false ? "Go despite a failed gate" : "Go") : "No-go") : "No decision"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        )}
      </Panel>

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
          try {
            const plan = await testApi.createPlan(projectId, { name: values.name ?? "", description: values.description ?? "" });
            navigate("plans/" + plan.id);
          } catch (error) {
            // The shared text of `too-many` is the cycle's.
            if (error instanceof ApiError && error.message === "too-many" && error.field === "plans") throw new ApiError(error.status, "too-many-plans");
            throw error;
          }
        }}
      >
        {(errors) => (
          <>
            <TextField name="name" label="Name" placeholder="Release 2.4" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
            <TextField name="description" label="Description" multiline rows={3} />
          </>
        )}
      </FormDialog>

      <FormDialog
        title="New cycle"
        submitLabel="Create cycle"
        isOpen={dialog === "cycle"}
        onOpenChange={(open) => (setDialog(open ? "cycle" : null), open || setCyclePlan("none"))}
        submitDisabled={planDecided}
        onSubmit={async (values) => {
          const cycle = await testApi.createCycle(projectId, {
            name: values.name,
            tester: values.tester,
            includeDrafts: values.includeDrafts === "true",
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
              <Select
                name="planId"
                label="Plan"
                items={[{ id: "none", label: "None" }, ...(plans.data ?? []).map((plan) => ({ id: plan.id, label: plan.decision ? `${plan.name} (decided)` : plan.name }))]}
                selectedKey={cyclePlan}
                onSelectionChange={(key) => setCyclePlan(String(key))}
              />
              <Select
                name="environmentId"
                label="Environment"
                items={[{ id: "none", label: "None" }, ...(environments.data ?? []).map((env) => ({ id: env.id, label: env.name }))]}
                defaultSelectedKey="none"
              />
              <Select name="folder" label="Module" items={[{ id: "all", label: "All" }, ...folders.map((id) => ({ id, label: id }))]} defaultSelectedKey="all" />
              <Select name="tag" label="Tag" items={[{ id: "all", label: "All" }, ...tags.map((id) => ({ id, label: id }))]} defaultSelectedKey="all" />
              <Select
                name="priority"
                label="Priority"
                items={[{ id: "all", label: "All" }, ...["blocker", "critical", "high", "medium", "low"].map((id) => ({ id, label: id }))]}
                defaultSelectedKey="all"
              />
            </div>
            {planDecided && <p className="text-xs font-semibold text-fg">{errorMessage(new ApiError(409, "plan-decided"))}</p>}
            <Checkbox name="includeDrafts" value="true" help={helpText("manual.includeDrafts")} helpSubject="Include drafts">
              Include drafts
            </Checkbox>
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

export interface Draft {
  steps: StepResult[];
  note: string;
  defect: string;
  /** Status set by key or button on a case without steps. */
  status: ItemStatus | null;
}

const EMPTY_DRAFT: Draft = { steps: [], note: "", defect: "", status: null };
const NO_ITEMS: CycleItem[] = [];
const LEAVE = "You have unsaved marks in this cycle. Leave anyway? They will be lost.";

export const blankSteps = (item: CycleItem) =>
  item.case.steps.map((_, index) => item.stepResults[index] ?? { status: "untested" as ItemStatus, actual: "" });

export const freshDraft = (item: CycleItem): Draft => ({ steps: blankSteps(item), note: item.note, defect: item.defectKey ?? "", status: null });

/** True when the draft holds a mark or text that the saved item does not. */
export function isUnsaved(item: CycleItem, draft: Draft): boolean {
  const saved = freshDraft(item);
  return (
    draft.note !== saved.note ||
    draft.defect !== saved.defect ||
    (draft.status !== null && draft.status !== item.status) ||
    draft.steps.some((step, at) => step.status !== saved.steps[at]?.status || step.actual !== saved.steps[at]?.actual)
  );
}

/** The next untested case after `from` in `direction`, wrapping round; -1 when no other case is untested. */
export function nextUntested(statuses: ItemStatus[], from: number, direction = 1) {
  for (let offset = 1; offset <= statuses.length; offset++) {
    const position = (from + direction * offset + statuses.length) % statuses.length;
    if (statuses[position] === "untested" && position !== from) return position;
  }
  return -1;
}

/** The step to continue with after marking `from`: the next untested one below it, else stay. */
export const nextStep = (steps: StepResult[], from: number) => {
  const at = steps.findIndex((step, position) => position > from && step.status === "untested");
  return at === -1 ? from : at;
};

/** The items with the results a save just returned laid over them, so a save does not reload the whole list. */
export function mergeSaved(items: CycleItem[], saved: ItemResult[]): CycleItem[] {
  const byCase = new Map(saved.map((result) => [result.caseId, result]));
  return items.map((item) => {
    const result = byCase.get(item.caseId);
    if (!result) return item;
    const { status, note, defectKey, executedAt, executedBy, executedByName, revision, stepResults } = result;
    return { ...item, status, note, defectKey, executedAt, executedBy, executedByName, revision, stepResults };
  });
}

/** Where a failed save shows: 409 as a conflict to reload, a bad or refused Defect key next to its box, anything else as "Not saved". */
export function saveFailure(error: unknown, item: CycleItem, defect: string): { kind: "conflict" | "defect" | "other"; message: string } {
  if (error instanceof ApiError) {
    if (error.status === 409 && error.message === "conflict") return { kind: "conflict", message: errorMessage(error) };
    if (error.status === 403 && error.message === "forbidden" && defect !== (item.defectKey ?? "")) return { kind: "defect", message: MESSAGES["defect-forbidden"]! };
    if (error.field === "defectKey") return { kind: "defect", message: errorMessage(error) };
  }
  return { kind: "other", message: errorMessage(error) };
}

/** The 409 text once the winning save is known: who and when (a null name, as for external accounts, reads "someone"). */
export function conflictMessage(theirs: CycleItem & { history?: HistoryEntry[] }): string {
  const at = theirs.executedAt ?? theirs.history?.[0]?.at;
  return `Saved by ${theirs.executedByName ?? theirs.executedBy ?? "someone"}${at ? " at " + formatTime(at) : ""}. Your marks are kept; save again to replace them.`;
}

/** A name from the server; null (external account, no tester name) reads as a dash. */
const who = (name: string | null | undefined) => name || "—";

/** Prefill of the defect dialog: a title cut to 250 and a text cut to 20,000 characters (the server's limits). */
export function defectDraft(item: CycleItem, results: StepResult[], note: string, failedAt: number | null) {
  const { key, title, steps } = item.case;
  const lines = [`Case: ${key} (${title})`];
  if (failedAt !== null) {
    lines.push("", "Steps:");
    steps.slice(0, failedAt + 1).forEach((step, at) => lines.push(`${at + 1}. ${step.action}`, `   Expected: ${step.expected}`));
    lines.push("", `Actual: ${results[failedAt]?.actual || "(not typed)"}`);
  }
  if (note) lines.push("", `Note: ${note}`);
  const head = failedAt === null ? `[${key}] ${title}` : `[${key}] step ${failedAt + 1}: ${steps[failedAt]!.action}`;
  return { title: head.slice(0, 250), description: lines.join("\n").slice(0, 20000) };
}

type Advance = "stay" | "auto" | "next";

/** Draft 1 frame (g): one case at a time, step by step, keyboard first. */
function CyclePage({ cycleId }: { cycleId: string }) {
  const cycle = useResource(() => testApi.cycle(cycleId), cycleId);
  const [index, setIndex] = useState(0);
  const [stepState, setStepState] = useState<{ caseId: string; step: number }>();
  // One draft per case, in memory only: marks and text survive switching cases and are gone after a reload of the tab.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [autoAdvance, setAutoAdvance] = useState(true);
  const [onlyLeft, setOnlyLeft] = useState(false);
  const [failure, setFailure] = useState<string>();
  /** The failed save was a 409: the case offers Reload and keeps the marks. */
  const [conflict, setConflict] = useState(false);
  const [defectError, setDefectError] = useState<string>();
  const [showHistory, setShowHistory] = useState(false);
  /** Results returned by saves since the last load, laid over the loaded items. */
  const [saved, setSaved] = useState<{ counts: Cycle["counts"]; results: Record<string, ItemResult> } | null>(null);
  const [defect, setDefect] = useState<{ caseId: string; caseKey: string; title: string; description: string; draft: Draft; step: number | null } | null>(null);
  /** The defect was created but its evidence was not attached (TB-059b). Not tied to a case: auto-advance moves on, the notice stays until dismissed. */
  const [attachNote, setAttachNote] = useState<string>();
  const [noTracker, setNoTracker] = useState<string>();
  const [announcement, setAnnouncement] = useState("");
  const [exporting, setExporting] = useState(false);
  const [closing, setClosing] = useState(false);
  const { can, user, hosted, manualBrowser } = useMe();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<CycleItem | null>(null);
  /** Hosted only: the runner list shows all cases, the ones assigned to me, or the ones nobody has. */
  const [assigneeFilter, setAssigneeFilter] = useState<AssigneeFilter>("all");
  /** Hosted only: cases ticked in the list for a bulk assignment. */
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  /** The browser panel is shown (TB-053); the session itself lives in the desktop app until it is reset or closed. */
  const [browserOpen, setBrowserOpen] = useState(false);
  /** The panel reports a session of this cycle; a capture is only asked for while it is open. */
  const sessionOpen = useRef(false);
  /** The latest capture, so that D can wait for it before its dialog hides the view. */
  const lastCapture = useRef<Promise<void> | null>(null);
  /** Why a step has no automatic evidence, by "<caseId>:<step number>". */
  const [captureNotes, setCaptureNotes] = useState<Record<string, string>>({});
  /** Counts finished captures; the evidence list reloads on each. */
  const [captured, setCaptured] = useState(0);
  /** Files stored per case, as far as the cases opened since the page loaded have told. */
  const [evidenceCounts, setEvidenceCounts] = useState<Record<string, number>>({});
  const countEvidence = useCallback((id: string, count: number) => setEvidenceCounts((all) => (all[id] === count ? all : { ...all, [id]: count })), []);
  const placed = useRef(false);
  const listRef = useRef<HTMLOListElement>(null);
  const runner = useRef<HTMLElement>(null);
  /** Last step failed with F: the case is saved when the Actual box is left. */
  const pending = useRef(false);
  /** True while a save is in flight; a second press must not record twice. */
  const saving = useRef(false);
  /** Set while a key moves the focus into an Actual box, so that the box does not take over as the current step. */
  const skipStep = useRef(false);
  /** Cases saved since the last reload, with the draft that was saved (none for a bulk mark); that draft goes once the saved item is back, text typed during the save stays. */
  const savedIds = useRef(new Map<string, Draft | undefined>());
  /** Revision fetched after a 409, per case: the next save sends it and replaces the other result. */
  const freshRevision = useRef<Record<string, number>>({});
  /** The 409 message per case with the revision it was found at, for a case that was left meanwhile. */
  const conflicts = useRef<Record<string, { revision: number; message: string }>>({});
  /** The open case, readable after an await. */
  const openId = useRef<string | undefined>(undefined);
  const items = useMemo(() => (saved && cycle.data ? mergeSaved(cycle.data.items, Object.values(saved.results)) : (cycle.data?.items ?? NO_ITEMS)), [cycle.data, saved]);
  const current: CycleItem | undefined = items[index];
  openId.current = current?.caseId;
  const closed = cycle.data?.status === "closed";
  const draft = current ? (drafts[current.caseId] ?? freshDraft(current)) : EMPTY_DRAFT;
  const setDraft = (value: Draft) => current && setDrafts((all) => ({ ...all, [current.caseId]: value }));
  const unsavedIds = new Set(items.filter((item) => drafts[item.caseId] && isUnsaved(item, drafts[item.caseId]!)).map((item) => item.caseId));
  const unsaved = unsavedIds.size;
  // The current step belongs to one case; a save of the same case keeps it (an Esc save rebuilds the item, the step must not jump
  // back to 1), a new case starts on its first open step, else its first failed one. Derived in render, not set in an effect,
  // so that a key pressed right after a switch never acts on the old case's step.
  const untested = draft.steps.findIndex((item) => item.status === "untested");
  const firstStep = untested !== -1 ? untested : Math.max(draft.steps.findIndex((item) => item.status === "failed"), 0);
  const step = stepState && current && stepState.caseId === current.caseId ? Math.min(stepState.step, Math.max(draft.steps.length - 1, 0)) : firstStep;
  const setStep = (value: number) => current && setStepState({ caseId: current.caseId, step: value });

  // Open on the first untested case once the cycle loads.
  useEffect(() => {
    if (placed.current || !items.length) return;
    placed.current = true;
    const first = items.findIndex((item) => item.status === "untested");
    if (first > 0) setIndex(first);
  }, [items.length]);

  useEffect(() => {
    if (!current) return;
    // A conflict found while another case was open is shown again when this case comes back, until the case is saved or reloaded.
    const kept = conflicts.current[current.caseId];
    const live = kept?.revision === current.revision ? kept : undefined;
    if (!live) delete conflicts.current[current.caseId];
    setFailure(live?.message);
    setConflict(!!live);
    setDefectError(undefined);
    setNoTracker(undefined);
    pending.current = false;
  }, [current?.caseId, current?.executedAt, current?.revision]);

  // A fresh load already holds every save.
  useEffect(() => setSaved(null), [cycle.data]);

  useEffect(() => {
    if (!savedIds.current.size) return;
    const gone = savedIds.current;
    savedIds.current = new Map();
    setDrafts((all) => Object.fromEntries(Object.entries(all).filter(([id, kept]) => !gone.has(id) || (gone.get(id) !== undefined && gone.get(id) !== kept))));
  }, [cycle.data, saved]);

  // Closing the tab or following a link away asks first, but only while marks or text are unsaved.
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    // The router asks this before it leaves the page (links, navigate, back); false keeps the cycle and its drafts.
    setLeaveGuard(() => confirm(LEAVE));
    return () => {
      removeEventListener("beforeunload", warn);
      setLeaveGuard(null);
    };
  }, [unsaved > 0]);

  // A removed case can leave the open position past the end of the shorter list.
  useEffect(() => {
    if (items.length && index >= items.length) setIndex(items.length - 1);
  }, [items.length]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const statuses = items.map((item) => item.status);
  const next = current ? nextUntested(statuses, index) : -1;
  const statusOf = (value: Draft) => (current && current.case.steps.length ? caseStatus(value.steps, current.case.steps.length) : (value.status ?? current?.status ?? "untested"));

  const keepSaved = (response: Cycle & { saved: ItemResult[] }) =>
    setSaved((all) => ({ counts: response.counts, results: { ...all?.results, ...Object.fromEntries(response.saved.map((result) => [result.caseId, result])) } }));

  // "stay" keeps the case open; "auto" opens the next untested case when auto-advance is on; "next" is Save & next.
  const save = async (value: Draft, advance: Advance = "stay") => {
    if (!current || saving.current) return;
    saving.current = true;
    try {
      const known = freshRevision.current[current.caseId];
      const response = await testApi.record(cycleId, [
        {
          caseId: current.caseId,
          status: statusOf(value),
          note: value.note,
          defectKey: value.defect || null,
          steps: current.case.steps.length ? value.steps : undefined,
          revision: known === undefined ? current.revision : Math.max(current.revision, known),
        },
      ]);
      delete freshRevision.current[current.caseId];
      delete conflicts.current[current.caseId];
      setFailure(undefined);
      setConflict(false);
      setDefectError(undefined);
      pending.current = false;
      savedIds.current.set(current.caseId, value);
      keepSaved(response);
      if (advance !== "stay") {
        if (autoAdvance && next !== -1) setIndex(next);
        else if (advance === "next" && index < items.length - 1) setIndex(index + 1);
      }
    } catch (error) {
      // The case stays current with every mark and text; a conflict offers Reload and keeps them.
      const failed = saveFailure(error, current, value.defect);
      if (failed.kind === "conflict") {
        // Name the account that saved first and take its revision, so that the next save replaces theirs; without the answer the plain message stays.
        const theirs = await testApi.cycleItem(cycleId, current.caseId).catch(() => null);
        if (theirs) {
          freshRevision.current[current.caseId] = theirs.revision;
          failed.message = conflictMessage(theirs);
        }
        conflicts.current[current.caseId] = { revision: current.revision, message: failed.message };
      }
      // The tester may have moved on while the answer came; the message waits for the case to be opened again.
      if (openId.current !== current.caseId) return;
      setConflict(failed.kind === "conflict");
      setDefectError(failed.kind === "defect" ? failed.message : undefined);
      setFailure(failed.kind === "defect" ? undefined : failed.message);
    } finally {
      saving.current = false;
    }
  };
  // The case key makes each text differ from the last, so a repeated mark is still read out.
  const announce = (position: number, status: ItemStatus, steps: StepResult[]) =>
    setAnnouncement(`${current?.case.key} step ${position + 1} ${status}, ${steps.filter((item) => item.status !== "untested").length} of ${steps.length}`);
  // The mark never waits for this and never depends on it: a refusal or a failure only leaves a notice on the step.
  const capture = (position: number) => {
    if (!current || !browserOpen || !sessionOpen.current) return;
    const key = current.caseId + ":" + (position + 1);
    lastCapture.current = browserApi.capture(cycleId, current.caseId, position + 1).then(
      (result) => result.notice,
      () => "not-captured" as const,
    ).then((notice) => {
      setCaptureNotes((all) => {
        const { [key]: _gone, ...rest } = all;
        return notice ? { ...rest, [key]: CAPTURE_NOTICES[notice] } : rest;
      });
      if (notice) setAnnouncement(`Step ${position + 1}: ${CAPTURE_NOTICES[notice]}`);
      setCaptured((count) => count + 1);
    });
  };
  const apply = (position: number, status: ItemStatus) => {
    if (capturesMark(status)) capture(position);
    const steps = draft.steps.map((item, at) => (at === position ? { ...item, status } : item));
    const value = { ...draft, steps };
    setDraft(value);
    setStep(nextStep(steps, position));
    announce(position, status, steps);
    return value;
  };
  /** Focus a box of the case; the step the keys act on stays where it is. */
  const focusBox = (name: string) => {
    skipStep.current = true;
    runner.current?.querySelector<HTMLInputElement>(`[name="${name}"]`)?.focus();
    skipStep.current = false;
  };
  const mark = (status: ItemStatus) => {
    if (!current || closed) return;
    pending.current = false;
    if (!current.case.steps.length) {
      const value = { ...draft, status };
      setDraft(value);
      return void save(value, "auto");
    }
    const value = apply(step, status);
    if (status === "failed") focusBox("actual-" + step);
    // Marking the last open step finishes the case; a failure waits until its Actual box is left.
    if (value.steps.every((item) => item.status !== "untested")) {
      if (status === "failed") pending.current = true;
      else void save(value, "auto");
    }
  };
  const passRemaining = () => {
    if (!current || closed) return;
    pending.current = false;
    if (!current.case.steps.length) return mark("passed");
    const steps = draft.steps.map((item) => (item.status === "untested" ? { ...item, status: "passed" as ItemStatus } : item));
    const value = { ...draft, steps };
    capture(step);
    setDraft(value);
    setAnnouncement(`Remaining steps passed, ${steps.length} of ${steps.length}`);
    void save(value, "auto");
  };
  // D: fail the step (when none failed yet) and open the defect dialog; without a tracker or the right, fail only.
  const failWithDefect = () => {
    if (!current || !cycle.data || closed) return;
    if (!can(cycle.data.projectId, "defects.write")) return mark("failed");
    pending.current = false;
    const stepped = current.case.steps.length > 0;
    let at = stepped ? draft.steps.findIndex((item) => item.status === "failed") : -1;
    let value = draft;
    const before = lastCapture.current;
    if (at === -1) {
      at = step;
      value = stepped ? apply(step, "failed") : { ...draft, status: "failed" as ItemStatus };
      if (!stepped) setDraft(value);
    }
    if (cycle.data.trackerConfigured === false) {
      setNoTracker(current.caseId);
      return void focusBox("defect");
    }
    const opened = { caseId: current.caseId, caseKey: current.case.key, draft: value, step: stepped ? at + 1 : null, ...defectDraft(current, value.steps, value.note, stepped ? at : null) };
    // The dialog hides the browser view, so a capture just asked for settles first.
    if (lastCapture.current && lastCapture.current !== before) void lastCapture.current.then(() => setDefect(opened));
    else setDefect(opened);
  };

  // P F B S U set the current step (or case); A passes the rest; D fails with a defect; Enter saves and advances;
  // N / Shift+N next or previous untested; Esc (or Enter after a last failed step) leaves a text box.
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (closed || event.repeat || event.ctrlKey || event.metaKey || event.altKey || document.querySelector("[role=dialog]")) return;
      if (typing(event.target)) {
        // Esc or Enter that ends an IME composition (Telex, CJK) must not leave the box with half a word.
        if (event.isComposing || event.keyCode === 229) return;
        const box = event.target as HTMLElement;
        if ((event.key === "Escape" || (event.key === "Enter" && pending.current && box.tagName === "INPUT")) && runner.current?.contains(box)) {
          event.preventDefault();
          box.blur();
          runner.current.focus();
          if (pending.current) void save(draft, "auto");
        }
        return;
      }
      // defaultPrevented: the global handler already used this key (g then s navigates, it is not Skip).
      if (event.defaultPrevented || goPending() || !shortcutsOn()) return;
      const key = event.key.toLowerCase();
      if (KEYS[key] && !event.shiftKey) {
        event.preventDefault();
        mark(KEYS[key]!);
      } else if (key === "a" && !event.shiftKey) {
        event.preventDefault();
        passRemaining();
      } else if (key === "d" && !event.shiftKey) {
        event.preventDefault();
        failWithDefect();
      } else if (key === "enter") {
        if ((event.target as HTMLElement).closest("button, a")) return;
        event.preventDefault();
        void save(draft, "next");
      } else if (key === "n") {
        event.preventDefault();
        const target = nextUntested(statuses, index, event.shiftKey ? -1 : 1);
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
  const counts = saved?.counts ?? data?.counts ?? { passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 0 };
  const all = items.length;
  const done = all - counts.untested;
  const failedStep = draft.steps.findIndex((item) => item.status === "failed");
  const people = hosted && user?.kind !== "external";
  const assigning = !!data && people && !closed && can(data.projectId, "manual.execute");
  const shown = items
    .map((item, position) => ({ item, position }))
    .filter(({ item, position }) => position === index || ((!onlyLeft || item.status === "untested") && matchesAssignee(item, assigneeFilter, user?.username)));
  const blocked = current ? removalBlock(current, evidenceCounts[current.caseId] ?? 0) : null;

  return (
    <>
      {/* Always mounted so that a screen reader hears each change. */}
      <p aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </p>
      <PageHeader
        title={data?.name ?? "Cycle"}
        description={data && [data.tester, closed ? "closed" : "open", "created " + ago(data.createdAt)].filter(Boolean).join(" · ")}
        actions={
          data && (
            <>
              {!closed && manualBrowser && can(data.projectId, "manual.execute") && (
                <Button variant="secondary" aria-pressed={browserOpen} onPress={() => setBrowserOpen(!browserOpen)}>
                  <Globe aria-hidden="true" />
                  Browser
                </Button>
              )}
              <Button variant="secondary" onPress={() => setExporting(true)}>
                <Download aria-hidden="true" />
                Report…
              </Button>
              {!closed && can(data.projectId, "manual.execute") && (
                <Button variant="secondary" onPress={() => setAdding(true)}>
                  <Plus aria-hidden="true" />
                  Add cases
                </Button>
              )}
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
              ["A", "pass remaining"],
              ["D", "fail & defect"],
              ["Esc", "leave a text box"],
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
          {unsaved > 0 && <Badge tone="warning">{unsaved} unsaved</Badge>}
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
        <div className={cx("grid min-h-0 grid-cols-1 items-start gap-3.5", browserOpen && data ? "lg:grid-cols-[240px_minmax(0,1fr)_minmax(0,1fr)]" : "lg:grid-cols-[300px_minmax(0,1fr)]")}>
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
            {people && (
              <div className="flex flex-col gap-2 px-3 pb-2.5">
                <SegmentedControl
                  label="Assignee"
                  value={assigneeFilter}
                  onChange={(id) => setAssigneeFilter(id as AssigneeFilter)}
                  items={[
                    { id: "all", label: "All" },
                    { id: "mine", label: "Mine" },
                    { id: "unassigned", label: "Unassigned" },
                  ]}
                />
                {assigning && data && (
                  <AssignBar
                    cycleId={cycleId}
                    projectId={data.projectId}
                    shown={shown.map(({ item }) => item.caseId)}
                    selected={ticked}
                    onSelect={setTicked}
                    fallback={current?.caseId}
                    onAssigned={cycle.reload}
                  />
                )}
              </div>
            )}
            <ol ref={listRef} aria-label="Cases in this cycle" className="max-h-[60vh] overflow-auto">
              {shown.map(({ item, position }) => (
                <li key={item.caseId} data-index={position} className="flex items-stretch border-t border-border">
                  {assigning && (
                    <div className="grid place-items-center pl-3">
                      <Checkbox
                        help={false}
                        aria-label={"Select " + item.case.key}
                        isSelected={ticked.has(item.caseId)}
                        onChange={(on) => setTicked((now) => new Set(on ? [...now, item.caseId] : [...now].filter((id) => id !== item.caseId)))}
                      >
                        {""}
                      </Checkbox>
                    </div>
                  )}
                  <button
                    type="button"
                    aria-current={position === index ? "true" : undefined}
                    onClick={() => setIndex(position)}
                    className={cx(
                      "flex w-full min-w-0 items-center gap-2.5 px-3 py-[9px] text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset",
                      position === index ? "bg-accent-subtle shadow-[inset_3px_0_0_var(--tb-accent)]" : position === next ? "shadow-[inset_3px_0_0_var(--tb-warning)] hover:bg-surface-muted" : "hover:bg-surface-muted",
                    )}
                  >
                    <Glyph status={item.status} current={position === index} />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{item.case.key}</span>
                    {people && item.assignee && (
                      <span className="max-w-24 truncate text-[11px] text-fg-muted" title={item.assignee.username}>
                        <span className="sr-only">Assigned to </span>
                        {item.assignee.name}
                      </span>
                    )}
                    {unsavedIds.has(item.caseId) && <span className="text-[11px] font-semibold text-warning-fg">unsaved</span>}
                    {!!evidenceCounts[item.caseId] && (
                      <span className="inline-flex items-center gap-0.5 text-[11px] text-fg-muted tabular-nums">
                        <Paperclip aria-hidden="true" className="size-3" />
                        {evidenceCounts[item.caseId]}
                        <span className="sr-only"> files</span>
                      </span>
                    )}
                    <span className="text-[11px] text-fg-muted">{position === index ? (item.status === "untested" ? "current" : "current · " + ITEM[item.status][1]) : position === next ? "→ next untested" : ITEM[item.status][1]}</span>
                  </button>
                </li>
              ))}
            </ol>
          </Panel>

          {current && (
            <section
              ref={runner}
              tabIndex={-1}
              aria-label={"Case " + current.case.key}
              className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5 outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <span className="font-mono text-[11px] text-fg-muted">
                    {[current.case.key, current.case.priority, current.case.folder, "v" + current.caseVersion].filter(Boolean).join(" · ")}
                  </span>
                  <h2 className="text-base font-extrabold text-heading">{current.case.title}</h2>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {current.differsFromBaseline && <Badge tone="warning">Not the baseline version</Badge>}
                  {people && current.assignee && <Badge>Assigned to {current.assignee.name}</Badge>}
                  {!!evidenceCounts[current.caseId] && (
                    <Badge>
                      {evidenceCounts[current.caseId]} {evidenceCounts[current.caseId] === 1 ? "file" : "files"}
                    </Badge>
                  )}
                  {failedStep !== -1 ? (
                    <Badge tone="danger">step {failedStep + 1} failed</Badge>
                  ) : (
                    <Badge tone={ITEM[statusOf(draft)][0]}>{ITEM[statusOf(draft)][1]}</Badge>
                  )}
                </div>
              </div>
              {current.differsFromBaseline && (
                <p className="text-xs text-fg-muted">
                  {current.baselineVersion == null
                    ? "This case is not in the plan's frozen baseline."
                    : `This item is at version ${current.caseVersion}; the plan's frozen baseline holds version ${current.baselineVersion}.`}
                </p>
              )}
              {current.case.objective && (
                <div className="text-xs">
                  <SectionLabel>Objective</SectionLabel>
                  <p className="mt-1 whitespace-pre-line [overflow-wrap:anywhere]">{current.case.objective}</p>
                </div>
              )}
              <LineBlock title="Precondition" lines={current.case.preconditions} />
              <LineBlock title="Test data" lines={current.case.testData} />
              {!closed && data && <BrowserOnlyNotice projectId={data.projectId} environmentId={data.environmentId} />}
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
                                  name={"actual-" + position}
                                  label={`Actual result, step ${position + 1}`}
                                  hideLabel
                                  help={false}
                                  placeholder="Actual…"
                                  value={result.actual}
                                  onFocus={() => skipStep.current || setStep(position)}
                                  onChange={(actual) => setDraft({ ...draft, steps: draft.steps.map((entry, at) => (at === position ? { ...entry, actual } : entry)) })}
                                />
                              )}
                            </td>
                            <td role="cell" className={cx(cell, "py-1.5 max-md:before:content-['Status']")}>
                              <SegmentedControl
                                label={`Status, step ${position + 1}`}
                                value={result.status === "untested" ? "" : result.status}
                                onChange={(status) => apply(position, status as ItemStatus)}
                                items={(["passed", "failed", "blocked", "skipped"] as const).map((status) => ({ id: status, label: ITEM[status][2] }))}
                              />
                              {captureNotes[current.caseId + ":" + (position + 1)] && <p className="mt-1 text-[11px] font-semibold text-warning-fg">{captureNotes[current.caseId + ":" + (position + 1)]}</p>}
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
                <TextField name="note" label="Note" multiline rows={2} value={draft.note} onChange={(note) => setDraft({ ...draft, note })} isDisabled={closed} />
                <TextField
                  name="defect"
                  label="Defect"
                  placeholder="PROJ-123"
                  spellCheck="false"
                  value={draft.defect}
                  onChange={(defect) => (setDefectError(undefined), setDraft({ ...draft, defect }))}
                  isDisabled={closed}
                  isInvalid={!!defectError}
                  errorMessage={defectError}
                  description={
                    noTracker === current.caseId ? (
                      <>
                        No issue tracker is set up for this project.{" "}
                        {data && can(data.projectId, "settings.manage") && can(data.projectId, "integrations.manage") ? (
                          <>
                            Set it up on the project's{" "}
                            <a
                              href={href("projects/" + data.projectId, { tab: "integrations" })}
                              className="rounded-sm font-bold text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus"
                            >
                              Integrations tab
                            </a>
                            , or type a defect key.
                          </>
                        ) : (
                          "Ask a Lead to set it up on the project's Integrations tab, or type a defect key."
                        )}
                      </>
                    ) : undefined
                  }
                />
              </div>
              {data && user?.kind !== "external" && (
                <CaseEvidence
                  cycleId={cycleId}
                  caseId={current.caseId}
                  projectId={data.projectId}
                  step={current.case.steps.length ? step + 1 : null}
                  closed={closed}
                  onCount={countEvidence}
                  refresh={captured}
                />
              )}
              {failure && conflict ? (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <ErrorBlock>{failure}</ErrorBlock>
                  </div>
                  <Button variant="secondary" onPress={cycle.reload}>
                    Reload case
                  </Button>
                </div>
              ) : (
                failure && <ErrorBlock onRetry={() => void save(draft)}>Not saved: {failure}</ErrorBlock>
              )}
              {attachNote && (
                <ErrorBlock onRetry={() => setAttachNote(undefined)} retryLabel="Dismiss">
                  {attachNote}
                </ErrorBlock>
              )}
              {!closed && (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  {data && can(data.projectId, "defects.write") && (
                    <Button variant="danger-outline" onPress={failWithDefect}>
                      <Bug aria-hidden="true" />
                      Fail &amp; create defect (D) ↗
                    </Button>
                  )}
                  {current.case.steps.length > 0 && (
                    <Button variant="secondary" onPress={passRemaining}>
                      Pass remaining &amp; save (A)
                    </Button>
                  )}
                  <MenuTrigger>
                    <Button variant="ghost">
                      <CheckCheck aria-hidden="true" />
                      Mark remaining cases…
                    </Button>
                    <Menu
                      aria-label="Mark this and the cases below"
                      onAction={(key) => {
                        const rest = items.slice(index).filter((item) => item.status === "untested");
                        void testApi
                          .record(
                            cycleId,
                            rest.map((item) => ({ caseId: item.caseId, status: key as ItemStatus, note: item.note, defectKey: item.defectKey, revision: item.revision })),
                          )
                          .then(
                            (response) => (rest.forEach((item) => savedIds.current.set(item.caseId, undefined)), keepSaved(response)),
                            (error) => {
                              const failed = saveFailure(error, current, current.defectKey ?? "");
                              setConflict(failed.kind === "conflict");
                              setFailure(failed.kind === "conflict" ? MESSAGES["batch-conflict"] : failed.message);
                            },
                          );
                      }}
                    >
                      {(["blocked", "skipped", "passed"] as const).map((status) => (
                        <MenuItem key={status} id={status}>
                          Untested from here as {ITEM[status][1]}
                        </MenuItem>
                      ))}
                    </Menu>
                  </MenuTrigger>
                  <HelpTip subject="Marking the rest">{helpText("manual.markRemaining")}</HelpTip>
                  {data && can(data.projectId, "manual.execute") && (
                    <>
                      <Button variant="ghost" isDisabled={blocked !== null} aria-describedby={blocked ? "remove-reason" : undefined} onPress={() => setRemoving(current)}>
                        <Trash2 aria-hidden="true" />
                        Remove from cycle
                      </Button>
                      <HelpTip subject="Remove from cycle">{helpText("manual.removeCase")}</HelpTip>
                      {blocked && (
                        <span id="remove-reason" className="text-[11px] text-fg-muted">
                          {blocked}
                        </span>
                      )}
                    </>
                  )}
                  <span className="flex-1" />
                  <Button onPress={() => void save(draft, "next")}>
                    Save &amp; next (Enter){next !== -1 && autoAdvance ? " → " + items[next]!.case.key : ""}
                  </Button>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-x-3 text-[11px] text-fg-muted">
                {current.executedAt &&
                  (!hosted && !current.executedByName ? (
                    <>
                      <p>
                        Executed by: your name is not set.{" "}
                        <a href={href("settings")} className="rounded-sm font-bold text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus">
                          Set it in Settings
                        </a>
                        .
                      </p>
                      <p>{formatTime(current.executedAt)}</p>
                    </>
                  ) : (
                    <p>
                      Executed by {who(current.executedByName)} · {formatTime(current.executedAt)}
                    </p>
                  ))}
                <Button variant="ghost" size="sm" aria-expanded={showHistory} onPress={() => setShowHistory(!showHistory)}>
                  {showHistory ? "Hide history" : "Show history"}
                </Button>
              </div>
              {showHistory && <CaseHistory cycleId={cycleId} item={current} />}
            </section>
          )}
          {browserOpen && data && (
            <BrowserPanel cycleId={cycleId} projectId={data.projectId} environmentId={data.environmentId} onSession={(open) => (sessionOpen.current = open)} />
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
      {adding && data && (
        <AddCasesDialog cycleId={cycleId} projectId={data.projectId} planId={data.planId} inCycle={new Set(items.map((item) => item.caseId))} onOpenChange={setAdding} onAdded={cycle.reload} />
      )}
      <ConfirmDialog
        title={`Remove ${removing?.case.key ?? "this case"} from the cycle?`}
        body={`${removing ? removing.case.key + ": " + removing.case.title + ". " : ""}It leaves ${data?.name ?? "this cycle"} only; the case stays in the project and can be added again.`}
        confirmLabel="Remove from cycle"
        isOpen={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        onConfirm={async () => {
          if (!removing) return;
          const id = removing.caseId;
          await testApi.removeItem(cycleId, id);
          setDrafts((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== id)));
          setTicked((now) => new Set([...now].filter((key) => key !== id)));
          cycle.reload();
        }}
      />
      {exporting && <ExportDialog kind="cycle" path={`/cycles/${cycleId}/report`} subject={data?.name} isOpen onOpenChange={setExporting} />}
      <DefectDialog
        projectId={data?.projectId ?? ""}
        cycleId={cycleId}
        value={defect}
        onAttachFailed={(text) => {
          setAttachNote(text);
          setAnnouncement(text);
        }}
        onClose={() => {
          setDefect(null);
          // The dialog gives focus back to where it came from; if that is gone, the runner takes it.
          setTimeout(() => document.activeElement === document.body && runner.current?.focus(), 50);
        }}
        onCreated={(key) => {
          // Nothing is saved before the issue exists; the marks and the new key are saved together.
          if (!defect) return;
          setAttachNote(undefined);
          const value = { ...defect.draft, defect: key };
          setDrafts((all) => ({ ...all, [defect.caseId]: value }));
          void save(value, "auto");
        }}
      />
    </>
  );
}

/** Who saved which result and when, newest first; read from the server (at most 50) and again after each save of the case. */
function CaseHistory({ cycleId, item }: { cycleId: string; item: CycleItem }) {
  const history = useResource(() => testApi.cycleItem(cycleId, item.caseId), `${cycleId}:${item.caseId}:${item.revision}`);
  const entries = history.data?.history ?? [];
  return (
    <div className="min-h-16 text-xs">
      <SectionLabel>History</SectionLabel>
      {history.error ? (
        <ErrorBlock onRetry={history.reload}>{errorMessage(history.error)}</ErrorBlock>
      ) : history.loading && !history.data ? (
        <Loading />
      ) : !entries.length ? (
        <p className="mt-1 text-fg-muted">No result saved for this case yet.</p>
      ) : (
        <>
          <ol aria-label={`History of ${item.case.key}`} className="mt-1 flex flex-col gap-1">
            {entries.map((entry, at) => (
              <li key={at} className="flex flex-wrap items-center gap-x-2">
                <Badge tone={ITEM[entry.status][0]}>{ITEM[entry.status][1]}</Badge>
                <span className="min-w-0 [overflow-wrap:anywhere]">{who(entry.executedByName)}</span>
                <span className="text-fg-muted">{formatTime(entry.at)}</span>
                {entry.defectKey && <span className="font-mono">Defect {entry.defectKey}</span>}
                {entry.note && <span className="basis-full min-w-0 whitespace-pre-wrap text-fg-muted [overflow-wrap:anywhere]">{entry.note}</span>}
              </li>
            ))}
          </ol>
          {entries.length >= 50 && <p className="mt-1 text-fg-muted">Showing the latest 50 entries.</p>}
        </>
      )}
    </div>
  );
}

/** The prefilled defect: created in the project's tracker only on submit; cancelling saves nothing. */
export function DefectDialog({
  projectId,
  cycleId,
  value,
  onClose,
  onCreated,
  onAttachFailed,
}: {
  projectId: string;
  cycleId: string;
  value: { caseId: string; caseKey: string; title: string; description: string; step: number | null } | null;
  onClose: () => void;
  onCreated: (key: string) => void;
  /** The defect exists but the evidence did not attach; the text names the defect and says why. */
  onAttachFailed: (text: string) => void;
}) {
  return (
    <FormDialog
      key={value?.caseKey ?? "none"}
      title="Create defect"
      submitLabel="Create defect"
      isOpen={value !== null}
      onOpenChange={(open) => !open && onClose()}
      onSubmit={async (values) => {
        if (!value) return;
        const defect = await testApi.createDefect(projectId, { title: values.title, description: values.description, caseKey: value.caseKey });
        onCreated(defect.key);
        // The ticked files are the form's own checkboxes; the defect is never lost when attaching fails.
        const ids = Object.entries(values).filter(([name]) => name.startsWith("evidence-")).map(([, id]) => id);
        if (!ids.length) return;
        await evidenceApi.attach(defect.id, ids).catch((error) => onAttachFailed(`Defect ${defect.key} created; evidence not attached: ${errorMessage(error)}`));
      }}
    >
      {(errors) =>
        value && (
          <>
            <TextField name="title" label="Title" help={false} defaultValue={value.title} isInvalid={!!errors.title} errorMessage={errors.title} />
            <TextField name="description" label="Description" help={false} multiline rows={10} defaultValue={value.description} isInvalid={!!errors.description} errorMessage={errors.description} />
            <DefectEvidence cycleId={cycleId} caseId={value.caseId} step={value.step} />
          </>
        )
      }
    </FormDialog>
  );
}

const MAX_ATTACH = 20;

/** The case's files as checkboxes; those of the failed step start ticked (a case without steps: the files of the whole case). At most 20. */
function DefectEvidence({ cycleId, caseId, step }: { cycleId: string; caseId: string; step: number | null }) {
  const list = useResource(() => testApi.itemArtifacts(cycleId, caseId), `defect-evidence:${cycleId}:${caseId}`);
  const items = list.data?.items ?? [];
  const [touched, setTouched] = useState<ReadonlySet<string> | null>(null);
  const ticked = touched ?? new Set(items.filter((item) => item.step === step).slice(0, MAX_ATTACH).map((item) => item.id));
  const full = ticked.size >= MAX_ATTACH;
  const toggle = (id: string, on: boolean) => setTouched(new Set(on ? [...ticked, id] : [...ticked].filter((other) => other !== id)));
  return (
    <fieldset className="flex flex-col gap-1.5 text-xs">
      <legend className="mb-1 text-[11px] font-bold text-fg-muted">Evidence to attach</legend>
      {list.error ? (
        <p role="alert" className="text-danger-fg">
          {errorMessage(list.error)} The defect can still be created without evidence.
        </p>
      ) : list.loading && !list.data ? (
        <Loading />
      ) : !items.length ? (
        <p className="text-fg-muted">This case has no evidence to attach.</p>
      ) : (
        <>
          <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
            {items.map((item) => (
              <Checkbox
                key={item.id}
                help={false}
                name={"evidence-" + item.id}
                value={item.id}
                isSelected={ticked.has(item.id)}
                isDisabled={full && !ticked.has(item.id)}
                onChange={(on) => toggle(item.id, on)}
              >
                {item.name} ({item.step === null ? "whole case" : "step " + item.step})
              </Checkbox>
            ))}
          </div>
          <p className="min-h-4 text-fg-muted tabular-nums">
            {ticked.size} of {MAX_ATTACH} selected{full ? ". The limit is 20 files per defect; untick one to choose another." : ""}
          </p>
        </>
      )}
    </fieldset>
  );
}
