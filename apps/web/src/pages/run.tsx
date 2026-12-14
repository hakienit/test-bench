import { useContext, useEffect, useId, useRef, useState } from "react";
import { Bug, Check, CircleDot, Download, Loader, MoreHorizontal, RotateCcw, Sparkles } from "lucide-react";
import {
  Badge,
  type BadgeTone,
  Button,
  CountChip,
  EmptyState,
  ErrorBlock,
  HistoryStrip,
  LinkButton,
  Loading,
  Menu,
  MenuItem,
  MenuTrigger,
  PageHeader,
  PageTitle,
  Panel,
  ResultBar,
  ScrollArea,
  SectionLabel,
  SegmentedControl,
  StatusIcon,
  TextField,
  type Outcome,
} from "@test-bench/ui";
import { api, errorMessage, HOSTED_RUN_ERRORS, type Result, RUN_ERRORS, type Run, type RunArtifact, type RunEvent, runsApi } from "../api";
import { agentApi, textProviderReady } from "../api-agent";
import { type Gate, testApi } from "../api-testing";
import { ExportDialog } from "../export-dialog";
import { RunStatusContext } from "../shell/nav";
import { shortcutsOn } from "../shell/shortcuts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { environmentName, needsConfirmation, ProductionConfirm } from "../production-confirm";
import { CaseActions, caseKey, CaseMarks, type CaseTarget, DefectDialog, type DefectSource, QuarantineDialog, useCaseMarks } from "./case-actions";
import { Evidence, openTrace, VisualDiffs } from "./run-evidence";
import { GatePanel, gateBadge } from "./run-gate";
import { LivePanel } from "./run-live";
import { AccessibilityPanel } from "./run-accessibility";
import { LoadPanel } from "./run-load";
import { PerformancePanel } from "./run-performance";
import { RunRecordPanel, StepList } from "./run-record";
import { href, navigate } from "../router";
import { ago, CodeWarnings, duration, runTag, toolNotInstalledText, usePolling } from "../run-ui";

const PAGE = 50;
type Filter = "all" | "failed" | "flaky" | "passed" | "skipped" | "queued";
const VIEWS = ["overview", "results", "errors", "log", "evidence"] as const;
type View = (typeof VIEWS)[number];

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

const caseTarget = (item: Result): CaseTarget => ({ caseId: item.caseId, title: item.title, message: item.message });

/** Draft 1 frames (c) live and (d) finished: one page per run, a live view while it runs. */
export function RunPage({ runId, query }: { runId: string; query?: URLSearchParams }) {
  const { hosted, can, user } = useMe();
  const run = useResource(() => runsApi.run(runId), runId);
  const data = run.data;
  const live = data?.status === "queued" || data?.status === "running";
  usePolling(live, run.reload, 1000);
  // Tell the shell whether this run is final: a finished run belongs under Run history, not Live runs.
  const publish = useContext(RunStatusContext);
  useEffect(() => {
    publish(data ? { final: !live } : undefined);
    return () => publish(undefined);
  }, [data === undefined, live]);
  // The server pages events 200 at a time after `since`, so keep what was read and fetch only newer ones; seq gaps (pruned events) are fine.
  const seen = useRef<{ runId: string; list: RunEvent[] }>({ runId, list: [] });
  const events = useResource(async () => {
    let list = seen.current.runId === runId ? seen.current.list : [];
    for (;;) {
      const page = await runsApi.events(runId, list.at(-1)?.seq ?? -1);
      if (page.length) list = [...list, ...page];
      if (page.length < 200) break;
    }
    seen.current = { runId, list };
    return list;
  }, runId);
  usePolling(live, events.reload, 1500);
  // Polling stops with the run; read once more so the Log gets the last events.
  const wasLive = useRef(false);
  useEffect(() => {
    if (wasLive.current && !live) events.reload();
    wasLive.current = live;
  }, [live]);
  const [filter, setFilter] = useState<Filter>("all");
  // The tab comes from the URL, so an unknown one falls back rather than rendering an empty body.
  const tab = query?.get("tab");
  const [chosen, setView] = useState<View>(VIEWS.find((known) => known === tab) ?? "overview");
  // Evidence is for finished runs and internal members; the server refuses external accounts too.
  const evidenceOn = !live && !(hosted && user?.kind === "external");
  const view: View = chosen === "evidence" && !evidenceOn ? "overview" : chosen;
  const [follow, setFollow] = useState(true);
  const [failure, setFailure] = useState<string>();
  const [defect, setDefect] = useState<DefectSource | null>(null);
  const [quarantine, setQuarantine] = useState<{ caseId: string; flaky: boolean } | null>(null);
  // Linked defects and quarantine per row; external accounts get no row action, so their page reads neither.
  const marks = useCaseMarks(data?.projectId ?? "", runId, !!data && !live && data.failed + data.flaky > 0 && !(hosted && user?.kind === "external"));
  // The gate of a passed or failed run (a rule such as requireEnvironment can fail a passed one); read again after a quarantine or an override.
  const gated = data?.status === "passed" || data?.status === "failed";
  const gateState = useResource(() => (gated ? testApi.gate(runId) : Promise.resolve(null)), runId + (gated ? "-gate" : "-none"));
  // A body without a decision (an older server) shows no gate rather than half of one.
  const gate = gateState.data?.decision ? gateState.data : null;
  const finishedOnce = useRef(false);

  // A run that finishes with failures opens on Errors, as Draft 1 asks.
  useEffect(() => {
    if (!data || live || finishedOnce.current) return;
    finishedOnce.current = true;
    if (!VIEWS.find((known) => known === tab) && data.failed > 0) setView("errors");
  }, [data?.status]);

  // A rerun on a production environment answers 409; the box asks for the name, then asks again with the confirmation.
  const [confirming, setConfirming] = useState<string | null>(null);
  const rerun = () =>
    runsApi.rerunFailed(runId).then(
      (next) => navigate("runs/" + next.id),
      async (error) => {
        // The retry confirms with the ID of the previous run's environment; the 409 carries none.
        if (!needsConfirmation(error) || !data?.environmentId) return setFailure(errorMessage(error, hosted));
        const name = (await environmentName(data.projectId, data.environmentId)) ?? (data.record?.environment && "name" in data.record.environment ? data.record.environment.name : null);
        if (name === null) setFailure(errorMessage(error, hosted));
        else setConfirming(name);
      },
    );
  const rerunConfirmed = () => runsApi.rerunFailed(runId, data?.environmentId ?? undefined).then((next) => navigate("runs/" + next.id));

  // f failed, x flaky, a all; l toggles Follow; Ctrl+Enter on Errors reruns the failures.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (typing(event.target) || document.querySelector("[role=dialog]") || !shortcutsOn()) return;
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && view === "errors" && data?.failed && !live && can(data.projectId, "runs.start")) {
        event.preventDefault();
        void rerun();
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "f") setFilter("failed");
      else if (event.key === "x") setFilter("flaky");
      else if (event.key === "a") setFilter("all");
      else if (event.key === "l") setFollow((value) => !value);
      else return;
      if (view !== "overview" && view !== "results" && event.key !== "l") setView("results");
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [view, data?.failed, live]);

  if (run.error)
    return (
      <>
        <PageHeader title="Run" />
        <ErrorBlock onRetry={run.reload}>
          {errorMessage(run.error)}{" "}
          <a href={href("runs")} className="font-bold underline">
            Back to Live runs
          </a>
        </ErrorBlock>
      </>
    );
  if (!data)
    return (
      <>
        <PageHeader title="Run" />
        <Loading />
      </>
    );

  const counts = liveCounts(data);
  return (
    <>
      <Header run={data} counts={counts} gate={gate} onFailure={setFailure} onRerun={rerun} />
      {failure && (
        <ErrorBlock>{failure}</ErrorBlock>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Filter results by status" className="flex flex-wrap gap-2">
          {(live
            ? (["passed", "failed", "flaky", "skipped", ...(data.progress?.total ? (["queued"] as const) : [])] as const)
            : (["failed", "flaky", "passed", "skipped"] as const)
          ).map((status) => (
            <CountChip
              key={status}
              tone={status}
              label={status[0]!.toUpperCase() + status.slice(1)}
              count={counts[status]}
              selected={filter === status}
              onPress={() => {
                setFilter(filter === status ? "all" : status);
                if (view !== "overview" && view !== "results") setView(live ? "overview" : "results");
              }}
            />
          ))}
        </div>
        {!live && <span className="ml-1 text-xs text-fg-muted">Totals include every case</span>}
        <span className="flex-1" />
        {/* w-max keeps every tab label whole; a phone scrolls the control instead of clipping it. */}
        <div className="max-w-full overflow-x-auto">
          <div className="w-max">
            <SegmentedControl
              label="Run views"
              value={view}
              onChange={(id) => setView(id as View)}
              items={[
                { id: "overview", label: "Overview" },
                { id: "results", label: "Results" },
                { id: "errors", label: data.failed ? `Errors ${data.failed}` : "Errors" },
                { id: "log", label: "Log" },
                ...(evidenceOn ? [{ id: "evidence", label: "Evidence" }] : []),
              ]}
            />
          </div>
        </div>
      </div>

      {data.status === "queued" && (
        <Panel>
          <EmptyState>
            {data.code
              ? `Waiting for another job${data.queuePosition ? `: ${data.queuePosition} run${data.queuePosition === 1 ? "" : "s"} ahead` : ""}. Test Bench updates the code from GitLab before the run starts.`
              : `Waiting in the queue${data.queuePosition !== undefined && data.queuePosition >= 0 ? `: ${data.queuePosition} run${data.queuePosition === 1 ? "" : "s"} ahead` : ""}.`}
          </EmptyState>
        </Panel>
      )}
      {data.status === "running" && (data.code?.phase === "updating" || data.code?.phase === "installing") && (
        <Panel>
          <EmptyState>{data.code.phase === "updating" ? "Updating code from GitLab." : hosted ? "Installing dependencies after the update." : "Installing dependencies."}</EmptyState>
        </Panel>
      )}
      <CodeWarnings code={data.code} />
      {!live && data.errorCode && data.errorCode !== "suite-failed" && (
        <div role="alert" className="rounded-xl border border-warning bg-warning-subtle px-4 py-2.5 text-xs text-warning-fg">
          {(hosted ? HOSTED_RUN_ERRORS[data.errorCode] : undefined) ??
            (!hosted && data.errorCode === "tool-not-installed" ? toolNotInstalledText(data.repositorySetup) : undefined) ??
            RUN_ERRORS[data.errorCode] ??
            data.errorCode}
        </div>
      )}

      {gated && (gate || gateState.loading || !!gateState.error) && <GatePanel runId={runId} projectId={data.projectId} gate={gate} loading={gateState.loading} error={gateState.error} reload={gateState.reload} />}
      {!live && data.suiteKind === "lighthouse" && <PerformancePanel runId={runId} />}
      {!live && <LoadPanel key={runId} runId={runId} projectId={data.projectId} status={data.status} onImported={gateState.reload} />}
      {!live && <AccessibilityPanel key={runId + "-accessibility"} runId={runId} projectId={data.projectId} status={data.status} onImported={gateState.reload} />}

      {view === "overview" &&
        (live ? (
          <div className="grid min-h-0 grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
            <LiveCases events={events.data ?? []} filter={filter} queued={counts.queued} />
            <div className="flex flex-col gap-3">
              {data.live && <LivePanel runId={runId} live={data.live} />}
              <RunRecordPanel record={data.record} />
              <Layers run={data} events={events.data ?? []} />
              <Log events={events.data ?? []} follow={follow} onFollow={setFollow} compact />
            </div>
          </div>
        ) : (
          <div className="grid min-h-0 grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
            <Results run={data} filter={filter} compact marks={marks} onDefect={setDefect} onQuarantine={setQuarantine} />
            <div className="flex flex-col gap-3">
              <RunRecordPanel record={data.record} />
              <Layers run={data} events={events.data ?? []} />
              <Changes runId={runId} />
            </div>
          </div>
        ))}
      {view === "results" &&
        (live ? (
          <LiveCases events={events.data ?? []} filter={filter} queued={counts.queued} />
        ) : (
          <Results run={data} filter={filter} marks={marks} onDefect={setDefect} onQuarantine={setQuarantine} />
        ))}
      {view === "errors" && <Errors run={data} live={live} focusCase={query?.get("case") ?? null} marks={marks} onRerun={rerun} onDefect={setDefect} onQuarantine={setQuarantine} />}
      {view === "log" && <Log events={events.data ?? []} follow={follow} onFollow={setFollow} />}
      {view === "evidence" && <Evidence key={runId} runId={runId} status={data.status} />}

      <ProductionConfirm environment={confirming} title="Rerun on production?" confirmLabel="Rerun failed" onConfirm={rerunConfirmed} onClose={() => setConfirming(null)} />
      <DefectDialog projectId={data.projectId} runId={runId} source={defect} linked={defect ? marks.defectsOf(defect.target.caseId) : []} onClose={() => setDefect(null)} onSaved={marks.reload} />
      <QuarantineDialog
        projectId={data.projectId}
        target={quarantine}
        onClose={() => setQuarantine(null)}
        onSaved={() => {
          marks.reload();
          gateState.reload();
        }}
      />
    </>
  );
}

/** Counts that add up to the total: passed excludes flaky; queued is what is left while running. */
function liveCounts(run: Run): Record<Exclude<Filter, "all">, number> {
  const progress = run.progress;
  if (run.status === "running" || run.status === "queued") {
    const total = progress?.total ?? 0;
    return {
      passed: progress?.passed ?? 0,
      failed: progress?.failed ?? 0,
      flaky: progress?.flaky ?? 0,
      skipped: Math.max(0, (progress?.completed ?? 0) - (progress?.passed ?? 0) - (progress?.failed ?? 0) - (progress?.flaky ?? 0)),
      queued: Math.max(0, total - (progress?.completed ?? 0)),
    };
  }
  return { passed: run.passed - run.flaky, failed: run.failed, flaky: run.flaky, skipped: run.skipped, queued: 0 };
}

const FINISHED: Record<string, [BadgeTone, string]> = {
  passed: ["success", "Finished"],
  failed: ["danger", "Finished"],
  error: ["warning", "Stopped"],
  cancelled: ["neutral", "Cancelled"],
};

function Header({
  run,
  counts,
  gate,
  onFailure,
  onRerun,
}: {
  run: Run;
  counts: ReturnType<typeof liveCounts>;
  gate: Gate | null;
  onFailure: (message: string) => void;
  onRerun: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [exporting, setExporting] = useState(false);
  const { can } = useMe();
  const mayRun = can(run.projectId, "runs.start");
  const environments = useResource(() => api.environments(run.projectId), run.projectId);
  const environment = environments.data?.find((env) => env.id === run.environmentId)?.name;
  const live = run.status === "running" || run.status === "queued";
  const progress = run.progress;
  const total = progress?.total ?? 0;
  const completed = progress?.completed ?? 0;
  const elapsed = run.startedAt ? Date.now() - Date.parse(run.startedAt) : 0;
  const left = total && completed ? (elapsed / completed) * (total - completed) : null;
  const [tone, word] = FINISHED[run.status] ?? ["neutral", run.status];

  return (
    <div className="flex flex-wrap items-start gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <PageTitle>
            {run.label} · {runTag(run.id)}
          </PageTitle>
          {run.status === "running" && (run.code?.phase === "updating" || run.code?.phase === "installing") ? (
            <Badge tone="info">
              <CircleDot aria-hidden="true" /> {run.code.phase === "updating" ? "Updating code" : "Installing dependencies"}
            </Badge>
          ) : run.status === "running" ? (
            <Badge tone="info">
              <CircleDot aria-hidden="true" /> Running {total ? `${completed}/${total}` : ""}
            </Badge>
          ) : run.status === "queued" ? (
            <Badge>Queued</Badge>
          ) : (
            <Badge tone={tone}>
              {word}
              {run.total ? ` · ${run.passed}/${run.total}` : ""}
            </Badge>
          )}
          {run.source === "legacy" && <Badge>Imported</Badge>}
          {run.record?.environment && "production" in run.record.environment && run.record.environment.production && <Badge tone="warning">Production</Badge>}
          {gate && <Badge tone={gateBadge(gate)[0]}>{gateBadge(gate)[1]}</Badge>}
          <span className="text-xs text-fg-muted">
            {[
              live ? (run.startedAt ? "started " + new Date(run.startedAt).toLocaleTimeString() : "not started") : ago(run.createdAt),
              !live && run.durationMs ? duration(run.durationMs) : null,
              environment ?? null,
              run.target && run.target !== "default" ? run.target : null,
              run.rerunOf ? "rerun of " + runTag(run.rerunOf) : null,
              run.uploads && run.uploads >= 2 ? `Merged from ${run.uploads} uploads` : null,
              run.options?.workers ? run.options.workers + " worker" + (run.options.workers === 1 ? "" : "s") : null,
              run.options?.retries !== undefined ? "retries " + run.options.retries : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {run.code?.commit && <span className="font-mono text-xs text-fg-muted">Commit {run.code.commit}</span>}
        </div>
        {run.status === "running" && (
          <>
            <ResultBar
              className="mt-2.5"
              size="lg"
              total={total || completed || 1}
              passed={counts.passed}
              failed={counts.failed}
              flaky={counts.flaky}
              skipped={counts.skipped}
              label={total ? `${completed} of ${total} cases done` : "Starting"}
            />
            <p className="mt-2 text-xs text-fg-muted">
              {left !== null ? `≈ ${duration(left)} left · ` : total ? "" : `${completed} done, total not reported yet · `}elapsed {duration(elapsed)}
              {progress?.currentCaseId ? ` · now ${progress.currentCaseId}` : ""}
            </p>
          </>
        )}
      </div>
      {live ? (
        !mayRun ? null : confirming ? (
          <span className="flex items-center gap-2 text-xs">
            Cancel run?
            <Button variant="danger" size="sm" onPress={() => void runsApi.cancel(run.id).catch((error) => onFailure(errorMessage(error))).finally(() => setConfirming(false))}>
              Yes, cancel
            </Button>
            <Button variant="secondary" size="sm" autoFocus onPress={() => setConfirming(false)}>
              No
            </Button>
          </span>
        ) : (
          <Button variant="danger-outline" onPress={() => setConfirming(true)}>
            Cancel run
          </Button>
        )
      ) : (
        <div className="flex flex-wrap items-start gap-2">
          <MenuTrigger>
            <Button variant="secondary">
              <MoreHorizontal aria-hidden="true" />
              More
            </Button>
            <Menu
              aria-label="Run actions"
              onAction={(key) => {
                if (key === "copy") void navigator.clipboard?.writeText(run.id);
                else setExporting(true);
              }}
            >
              <MenuItem id="export">
                <Download aria-hidden="true" />
                Export report…
              </MenuItem>
              <MenuItem id="copy">Copy run ID</MenuItem>
            </Menu>
          </MenuTrigger>
          {run.failed > 0 && run.source === "native" && mayRun && (
            <Button onPress={onRerun}>
              <RotateCcw aria-hidden="true" />
              Rerun failed ({run.failed})
            </Button>
          )}
          {/* No suite or source check: an imported CI run is triaged too. */}
          {run.failed > 0 && can(run.projectId, "ai.use") && <TriageButton run={run} onFailure={onFailure} />}
        </div>
      )}
      {exporting && <ExportDialog kind="run" path={`/runs/${run.id}/report`} subject={`${run.label} ${runTag(run.id)}`} isOpen onOpenChange={setExporting} />}
    </div>
  );
}

/** Reads the AI switch first, so a run page reads providers and jobs only where AI is on. */
function TriageButton({ run, onFailure }: { run: Run; onFailure: (message: string) => void }) {
  const settings = useResource(agentApi.settings, "agent-settings");
  return settings.data?.enabled ? <TriageStart run={run} onFailure={onFailure} /> : null;
}

/** "Triage with AI", or "Open AI triage" while a triage of this run runs or waits for review. */
function TriageStart({ run, onFailure }: { run: Run; onFailure: (message: string) => void }) {
  const { hosted } = useMe();
  const providers = useResource(agentApi.providers, "agent-providers");
  // shortcut: only the project's newest 50 jobs are seen; move the check to the server if duplicates show up.
  const jobs = useResource(() => agentApi.jobs(run.projectId), "jobs:" + run.projectId);
  const [starting, setStarting] = useState(false);
  // One start per press: a second press in the same tick, before the button disables, sends nothing.
  const pending = useRef(false);
  const id = useId();
  // After a refusal the button is enabled again; focus goes back to it from <body>, where disabling dropped it.
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals) document.getElementById(id + "-button")?.focus();
  }, [refusals]);
  if (!providers.data || !jobs.data) return null;
  const open = jobs.data.find((job) => job.scenario === "triage-failures" && job.input.runId === run.id && (job.status === "running" || job.status === "review"));
  if (open)
    return (
      <LinkButton variant="secondary" href={href("ai/jobs/" + open.id)}>
        <Sparkles aria-hidden="true" />
        Open AI triage
      </LinkButton>
    );
  const ready = textProviderReady(providers.data);
  const start = () => {
    if (pending.current) return;
    pending.current = true;
    setStarting(true);
    agentApi.start(run.projectId, { scenario: "triage-failures", runId: run.id, title: "Triage " + runTag(run.id) }).then(
      (job) => navigate("ai/jobs/" + job.id),
      (error) => {
        pending.current = false;
        setStarting(false);
        setRefusals((count) => count + 1);
        onFailure(errorMessage(error, hosted));
      },
    );
  };
  return (
    <div className="flex max-w-60 flex-col items-start gap-1">
      <Button id={id + "-button"} variant="secondary" isDisabled={!ready || starting} aria-describedby={id + "-sends" + (ready ? "" : " " + id + "-reason")} onPress={start}>
        <Sparkles aria-hidden="true" />
        Triage with AI
      </Button>
      <p id={id + "-sends"} className="text-[11px] text-fg-muted">
        Sends this run's failure messages to the AI provider.
      </p>
      {!ready && (
        <p id={id + "-reason"} className="text-[11px] text-warning-fg">
          No text provider is verified
        </p>
      )}
    </div>
  );
}

interface LiveCase {
  caseId: string;
  title: string;
  state: Outcome | "retrying";
  attempt: number;
  durationMs?: number;
}

/** Case states rebuilt from the run's events, in the order cases started. */
function liveCases(events: RunEvent[]): LiveCase[] {
  const cases = new Map<string, LiveCase>();
  for (const event of events) {
    if (!event.caseId) continue;
    const entry = cases.get(event.caseId) ?? { caseId: event.caseId, title: event.title ?? "", state: "running" as const, attempt: 0 };
    if (event.title) entry.title = event.title;
    const attempt = event.attempt ?? entry.attempt;
    if (event.code === "test-started") Object.assign(entry, { state: "running", attempt });
    if (event.code === "test-finished") {
      const retrying = event.retrying;
      entry.durationMs = event.durationMs;
      entry.state = retrying ? "retrying" : event.status === "passed" ? (attempt > 0 ? "flaky" : "passed") : event.status === "failed" ? "failed" : "skipped";
    }
    cases.set(event.caseId, entry);
  }
  return [...cases.values()];
}

const STATE_TEXT: Record<LiveCase["state"], string> = {
  passed: "passed",
  failed: "failed",
  flaky: "flaky",
  skipped: "skipped",
  running: "running",
  retrying: "retrying",
  queued: "queued",
  none: "",
};

function LiveCases({ events, filter, queued }: { events: RunEvent[]; filter: Filter; queued: number }) {
  const cases = liveCases(events).filter((item) => filter === "all" || item.state === filter || (filter === "failed" && item.state === "retrying"));
  return (
    <Panel padding="none">
      <ScrollArea label="Case outcomes, live">
      <table aria-label="Case outcomes, live" className="w-full text-xs">
        <thead>
          <tr className="text-left text-fg-muted">
            <th scope="col" className="w-8 border-b border-border px-2.5 py-[7px]">
              <span className="sr-only">Status</span>
            </th>
            {["Case", "Title", "State"].map((label) => (
              <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                {label}
              </th>
            ))}
            <th scope="col" className="border-b border-border px-2.5 py-[7px] text-right font-bold">
              Time
            </th>
          </tr>
        </thead>
        <tbody>
          {cases.map((item) => (
            <tr key={item.caseId} className={item.state === "running" ? "bg-accent-subtle" : undefined}>
              <td className="border-b border-border px-2.5 py-2">
                <StatusIcon outcome={item.state === "retrying" ? "running" : item.state} label={STATE_TEXT[item.state]} />
              </td>
              <td className="border-b border-border px-2.5 py-2 font-mono text-[11px] whitespace-nowrap">{item.caseId}</td>
              <td className="border-b border-border px-2.5 py-2 min-w-40 [overflow-wrap:anywhere]">{item.title}</td>
              <td className="border-b border-border px-2.5 py-2 whitespace-nowrap">
                <StateBadge state={item.state} attempt={item.attempt} />
              </td>
              <td className="border-b border-border px-2.5 py-2 text-right whitespace-nowrap text-fg-muted">
                {item.durationMs !== undefined ? duration(item.durationMs) : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </ScrollArea>
      {(!cases.length || queued > 0) && (
        <EmptyState inset>
          {!cases.length && filter === "all" ? "Waiting for the first case… " : !cases.length ? "No cases in this state yet. " : ""}
          {queued > 0 && `${queued} case${queued === 1 ? "" : "s"} still queued.`}
        </EmptyState>
      )}
    </Panel>
  );
}

function StateBadge({ state, attempt }: { state: LiveCase["state"]; attempt: number }) {
  if (state === "failed") return <Badge tone="danger">failed</Badge>;
  if (state === "flaky") return <Badge tone="warning">flaky</Badge>;
  if (state === "running") return <Badge tone="info">running{attempt > 0 ? ` · attempt ${attempt + 1}` : ""}</Badge>;
  if (state === "retrying") return <Badge tone="info">retry {attempt + 1}</Badge>;
  return <span className="text-fg-muted">{STATE_TEXT[state]}</span>;
}

/** Draft 1 "Layers": where the run is, from its events. */
function Layers({ run, events }: { run: Run; events: RunEvent[] }) {
  const has = (code: string) => events.some((event) => event.code === code);
  const live = run.status === "running" || run.status === "queued";
  const steps: Array<[string, "done" | "on" | "todo"]> = [
    ["Start", has("runner-started") || !live ? "done" : run.status === "running" ? "on" : "todo"],
    ["Collect", has("tests-collected") || has("test-started") || (!live && run.total > 0) ? "done" : has("runner-started") ? "on" : "todo"],
    ["Cases", !live ? "done" : has("test-started") ? "on" : "todo"],
    ["Report", !live ? "done" : "todo"],
  ];
  return (
    <Panel title="Layers" aside="this run">
      <ol className="flex text-xs">
        {steps.map(([label, state]) => (
          <li
            key={label}
            aria-current={state === "on" ? "step" : undefined}
            className={
              "flex-1 border-b-[3px] px-2.5 py-2 font-semibold " +
              (state === "done" ? "border-accent text-accent-fg" : state === "on" ? "border-heading text-heading" : "border-border text-fg-muted")
            }
          >
            {label}{" "}
            {state === "done" ? (
              <>
                <Check aria-hidden="true" className="inline size-3" />
                <span className="sr-only">(done)</span>
              </>
            ) : state === "on" ? (
              <Loader aria-hidden="true" className="inline size-3" />
            ) : null}
          </li>
        ))}
      </ol>
    </Panel>
  );
}

function logLine(event: RunEvent) {
  const time = new Date(event.at).toLocaleTimeString();
  if (event.code === "runner-started") return [time, "run start", ""];
  if (event.code === "tests-collected") return [time, "collected", ""];
  if (event.code === "test-started") return [time, "start", event.caseId ?? ""];
  const retrying = event.retrying;
  const word = retrying ? "RETRY" : event.status === "passed" ? "PASS" : event.status === "failed" ? "FAIL" : "SKIP";
  return [time, word, `${event.caseId ?? ""}${event.durationMs !== undefined ? " " + duration(event.durationMs) : ""}`];
}

function Log({ events, follow, onFollow, compact }: { events: RunEvent[]; follow: boolean; onFollow: (on: boolean) => void; compact?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const lines = events.slice(-500);
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [follow, events.at(-1)?.seq]);
  return (
    <Panel
      title="Log"
      aside={
        <SegmentedControl
          label="Log scrolling"
          value={follow ? "follow" : "pause"}
          onChange={(id) => onFollow(id === "follow")}
          items={[
            { id: "follow", label: "Follow" },
            { id: "pause", label: "Pause" },
          ]}
        />
      }
    >
      <div
        ref={box}
        role="log"
        aria-live="off"
        aria-label="Run log"
        tabIndex={0}
        className={
          "overflow-auto rounded-lg border border-border bg-canvas px-3 py-2.5 font-mono text-[11px] leading-[1.7] [overflow-wrap:anywhere] outline-none focus-visible:ring-2 focus-visible:ring-focus " +
          (compact ? "h-64" : "h-[60vh]")
        }
      >
        {lines.map((event, index) => {
          const [time, word, rest] = logLine(event);
          return (
            <div key={event.seq}>
              <span className="inline-block w-8 text-fg-muted select-none">{String(index + 1).padStart(2, "0")}</span>
              {time}{" "}
              <b className={word === "FAIL" ? "text-danger-fg" : word === "RETRY" ? "text-warning-fg" : ""}>{word}</b> {rest}
            </div>
          );
        })}
        {!lines.length && <div className="text-fg-muted">No events yet.</div>}
        {follow && lines.length > 0 && <div className="text-fg-muted">▍ follow on</div>}
      </div>
    </Panel>
  );
}

function Results({
  run,
  filter,
  compact,
  marks,
  onDefect,
  onQuarantine,
}: {
  run: Run;
  filter: Filter;
  compact?: boolean;
  marks: ReturnType<typeof useCaseMarks>;
  onDefect: (source: DefectSource) => void;
  onQuarantine: (target: { caseId: string; flaky: boolean }) => void;
}) {
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  useEffect(() => setOffset(0), [filter, search]);
  const results = useResource(
    () => runsApi.results(run.id, { status: filter === "all" || filter === "queued" ? undefined : filter, search: search || undefined, limit: compact ? 12 : PAGE, offset }),
    [run.id, run.status, filter, search, offset, compact].join("|"),
  );
  const total = results.data?.total ?? 0;
  const items = results.data?.items ?? [];
  return (
    <Panel
      padding="none"
      title={compact ? "Cases" : undefined}
      aside={compact ? `${total} shown by this filter, failures first` : undefined}
    >
      {!compact && (
        <div className="px-3.5 pt-3">
          <TextField label="Search" placeholder="Case ID or title" className="w-72" value={search} onChange={setSearch} />
        </div>
      )}
      {results.error ? (
        <ErrorBlock inset onRetry={results.reload}>
          {errorMessage(results.error)}
        </ErrorBlock>
      ) : (
        <ScrollArea label="Results" className="mt-2">
        <table aria-label="Results" className="w-full text-xs">
          <thead>
            <tr className="text-left text-fg-muted">
              <th scope="col" className="w-8 border-b border-border px-2.5 py-[7px]">
                <span className="sr-only">Status</span>
              </th>
              {["Case", "Title", "Time"].map((label) => (
                <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                  {label}
                </th>
              ))}
              <th scope="col" className="border-b border-border px-2.5 py-[7px]">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const outcome: Outcome = item.flaky ? "flaky" : item.status;
              return (
                <tr key={item.seq} className="align-top hover:bg-surface-muted">
                  <td className="border-b border-border px-2.5 py-2">
                    <StatusIcon outcome={outcome} label={outcome} />
                  </td>
                  <td className="border-b border-border px-2.5 py-2 font-mono text-[11px] whitespace-nowrap">
                    <a href={href("cases", { case: caseKey(item.caseId) })} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
                      {item.caseId}
                    </a>
                  </td>
                  <td className="border-b border-border px-2.5 py-2 min-w-40 [overflow-wrap:anywhere]">
                    {item.title}
                    {item.message && <div className="mt-0.5 line-clamp-2 text-[11px] text-danger-fg">{item.message}</div>}
                    {item.flaky && (
                      <div className="mt-0.5 text-[11px] text-warning-fg">
                        passed on retry {item.retries}
                      </div>
                    )}
                    {item.steps?.length ? <StepList steps={item.steps} /> : null}
                    {item.status === "failed" && <CaseMarks className="mt-1" defects={marks.defectsOf(item.caseId)} quarantine={marks.quarantineOf(item.caseId)} />}
                  </td>
                  <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{item.durationMs ? duration(item.durationMs) : "—"}</td>
                  <td className="border-b border-border px-2.5 py-1 text-right">
                    {item.status === "failed" && (
                      <CaseActions
                        projectId={run.projectId}
                        caseId={item.caseId}
                        onDefect={() => onDefect({ kind: "result", target: caseTarget(item) })}
                        onQuarantine={() => onQuarantine({ caseId: item.caseId, flaky: false })}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </ScrollArea>
      )}
      {!results.error && !items.length && (results.loading ? <Loading inset /> : <EmptyState inset>No cases match this filter.</EmptyState>)}
      {!compact && total > PAGE && (
        <div className="flex items-center gap-3 px-3.5 py-2.5 text-xs text-fg-muted">
          <Button variant="secondary" size="sm" isDisabled={offset === 0} onPress={() => setOffset(Math.max(0, offset - PAGE))}>
            Previous
          </Button>
          <span>
            {offset + 1}–{Math.min(offset + PAGE, total)} of {total}
          </span>
          <Button variant="secondary" size="sm" isDisabled={offset + PAGE >= total} onPress={() => setOffset(offset + PAGE)}>
            Next
          </Button>
        </div>
      )}
    </Panel>
  );
}

function Changes({ runId }: { runId: string }) {
  const comparison = useResource(() => testApi.compare(runId), runId);
  const data = comparison.data;
  if (!data) return null;
  const rows: Array<[string, number, BadgeTone]> = [
    ["New failures", data.newFailures.length, "danger"],
    ["First failure ever", data.firstTimeFailures.length, "danger"],
    ["Still failing", data.stillFailing.length, "warning"],
    ["Recovered", data.recovered.length, "success"],
  ];
  return (
    <Panel title="Since the previous run" aside={data.previousRunId ? <a href={href("runs/" + data.previousRunId)} className="font-mono hover:underline">{runTag(data.previousRunId)}</a> : "first full run"}>
      <ul className="grid grid-cols-2 gap-2 text-xs">
        {rows.map(([label, count, tone]) => (
          <li key={label} className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
            {label}
            <Badge tone={count ? tone : "neutral"}>{count}</Badge>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Errors({
  run,
  live,
  focusCase,
  marks,
  onRerun,
  onDefect,
  onQuarantine,
}: {
  run: Run;
  live: boolean;
  focusCase: string | null;
  marks: ReturnType<typeof useCaseMarks>;
  onRerun: () => void;
  onDefect: (source: DefectSource) => void;
  onQuarantine: (target: { caseId: string; flaky: boolean }) => void;
}) {
  const { can, hosted } = useMe();
  const comparison = useResource(() => (live ? Promise.resolve(null) : testApi.compare(run.id)), run.id + run.status);
  const failed = useResource(() => runsApi.results(run.id, { status: "failed", limit: 500 }), run.id + run.status + "failed");
  const flaky = useResource(() => runsApi.results(run.id, { status: "flaky", limit: 200 }), run.id + run.status + "flaky");
  const evidence = useResource(() => (live ? Promise.resolve(null) : runsApi.artifacts(run.id, { limit: 500 })), run.id + run.status + "evidence");
  const groups = comparison.data?.groups ?? [];
  const initial = Math.max(0, focusCase ? groups.findIndex((group) => group.cases.some((item) => item.caseId === focusCase)) : 0);
  const [chosen, setChosen] = useState<number | null>(null);
  const index = chosen ?? initial;
  const group = groups[index];
  const byCase = new Map((failed.data?.items ?? []).map((item) => [item.caseId, item]));
  const first = group ? byCase.get(group.cases[0]!.caseId) : undefined;
  // Visual-diff files of the failed results in this group.
  const seqs = new Set(group?.cases.map((item) => byCase.get(item.caseId)?.seq));
  const shots = (evidence.data?.items ?? []).filter((item) => item.kind === "visual-diff" && item.resultSeq !== null && seqs.has(item.resultSeq));
  // Replay trace: the failed result's trace, the latest attempt first. The list fails for external accounts, so the button hides then.
  const [replayNote, setReplayNote] = useState("");
  const traces = new Map<number, RunArtifact>();
  for (const item of evidence.data?.items ?? [])
    if (item.kind === "trace" && item.resultSeq !== null && (item.attempt ?? 0) >= (traces.get(item.resultSeq)?.attempt ?? -1)) traces.set(item.resultSeq, item);

  if (live)
    return (
      <Panel>
        <EmptyState>Errors are grouped when the run finishes. Filter the live list by Failed meanwhile.</EmptyState>
      </Panel>
    );
  if (!run.failed && !run.flaky)
    return (
      <Panel>
        <EmptyState>No failures and no flaky cases in this run.</EmptyState>
      </Panel>
    );

  return (
    <div className="grid grid-cols-1 items-start gap-3.5 xl:grid-cols-[400px_minmax(0,1fr)]">
      <div className="flex flex-col gap-3">
        <Panel padding="none" title="Failed · grouped by message">
          <ul>
            {groups.map((item, position) => {
              const result = byCase.get(item.cases[0]!.caseId);
              return (
                <li key={item.signature}>
                  <button
                    type="button"
                    aria-pressed={position === index}
                    onClick={() => setChosen(position)}
                    className={
                      "flex w-full items-start gap-2.5 border-t border-border px-3 py-[9px] text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset " +
                      (position === index ? "bg-accent-subtle shadow-[inset_3px_0_0_var(--tb-accent)]" : "hover:bg-surface-muted")
                    }
                  >
                    <Badge tone="danger">×{item.cases.length}</Badge>
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 break-words">{result?.message ?? item.signature}</span>
                      <span className="block text-[11px] text-fg-muted">
                        {item.cases.length === 1 ? item.cases[0]!.caseId : `${item.cases.length} cases`}
                        {result ? ` · ${result.retries + 1} attempt${result.retries ? "s" : ""} failed` : ""}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {!groups.length && (comparison.loading ? <Loading inset label="Grouping…" /> : <EmptyState inset>No failed cases.</EmptyState>)}
        </Panel>
        {(flaky.data?.items.length ?? 0) > 0 && (
          <Panel padding="none" title={<span className="text-warning-fg">Flaky · passed on retry</span>}>
            <p className="-mt-1 px-4 pb-1.5 text-[11px] text-fg-muted">Shown apart from failures. Not counted as failed in totals or the overview.</p>
            <ul>
              {flaky.data!.items.map((item) => (
                <li key={item.seq} className="flex items-center gap-2.5 border-t border-border px-3 py-[9px] text-xs">
                  <StatusIcon outcome="flaky" label="flaky" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{item.caseId}</span>
                  <CaseMarks defects={marks.defectsOf(item.caseId)} quarantine={marks.quarantineOf(item.caseId)} />
                  <HistoryStrip
                    size="sm"
                    label={`${item.retries + 1} attempts`}
                    items={[...Array.from({ length: item.retries }, (_, n) => ({ id: "f" + n, status: "failed" })), { id: "p", status: "passed" }]}
                  />
                  <span className="text-[11px] text-fg-muted">retry {item.retries}</span>
                  <CaseActions
                    projectId={run.projectId}
                    caseId={item.caseId}
                    onDefect={() => onDefect({ kind: "result", target: caseTarget(item) })}
                    onQuarantine={() => onQuarantine({ caseId: item.caseId, flaky: true })}
                  />
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </div>

      {group && (
        <section aria-label="Error group" className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <SectionLabel>
                Error group · {group.cases.length} case{group.cases.length === 1 ? "" : "s"}
              </SectionLabel>
              <h2 className="text-sm font-extrabold [overflow-wrap:anywhere] text-heading">{group.signature.slice(0, 120)}</h2>
            </div>
            {run.source === "native" && can(run.projectId, "runs.start") && (
              <span className="rounded-md border border-border bg-canvas px-1.5 text-[11px] text-fg-muted">Ctrl+Enter reruns the failures</span>
            )}
          </div>
          <pre
            role="region"
            tabIndex={0}
            aria-label="Error message"
            className="max-h-64 overflow-auto rounded-lg border border-border bg-canvas px-3 py-2.5 font-mono text-[11px] leading-[1.7] [overflow-wrap:anywhere] whitespace-pre-wrap text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {first?.message ?? group.signature}
          </pre>
          <SectionLabel>Affected cases</SectionLabel>
          <ul className="text-xs">
            {group.cases.map((item) => {
              const result = byCase.get(item.caseId);
              const attempts = (result?.retries ?? 0) + 1;
              const trace = result ? traces.get(result.seq) : undefined;
              return (
                <li key={item.caseId} className="flex items-center gap-2.5 border-b border-border py-1.5">
                  <a href={href("cases", { case: caseKey(item.caseId) })} className="font-mono text-[11px] hover:underline">
                    {item.caseId}
                  </a>
                  <span className="min-w-0 flex-1 truncate text-fg-muted">{item.title}</span>
                  <CaseMarks defects={marks.defectsOf(item.caseId)} quarantine={marks.quarantineOf(item.caseId)} />
                  {trace && (
                    <Button variant="secondary" size="sm" aria-label={"Replay trace for " + item.caseId} onPress={() => void openTrace(trace, evidence.data?.traceViewer ?? false, hosted).then(setReplayNote)}>
                      Replay trace
                    </Button>
                  )}
                  <HistoryStrip size="sm" label={`${attempts} attempt${attempts === 1 ? "" : "s"}`} items={Array.from({ length: attempts }, (_, n) => ({ id: String(n), status: "failed" }))} />
                  <CaseActions
                    projectId={run.projectId}
                    caseId={item.caseId}
                    onDefect={() => onDefect({ kind: "result", target: result ? caseTarget(result) : { caseId: item.caseId, title: item.title, message: null } })}
                    onQuarantine={() => onQuarantine({ caseId: item.caseId, flaky: false })}
                  />
                </li>
              );
            })}
          </ul>
          <div aria-live="polite" className="min-h-4 text-xs text-fg-muted">
            {replayNote}
          </div>
          {shots.length > 0 && (
            <>
              <SectionLabel>Expected vs actual</SectionLabel>
              <VisualDiffs items={shots} max={3} />
            </>
          )}
          <div className="mt-1 flex flex-wrap gap-2">
            {run.source === "native" && can(run.projectId, "runs.start") && (
              <Button onPress={onRerun}>
                <RotateCcw aria-hidden="true" />
                Rerun failed ({run.failed})
              </Button>
            )}
            {can(run.projectId, "defects.write") && (
              <Button
                variant="secondary"
                onPress={() => onDefect({ kind: "group", target: { caseId: group.cases[0]!.caseId, title: group.cases[0]!.title, message: first?.message ?? group.signature }, cases: group.cases })}
              >
                <Bug aria-hidden="true" />
                Create defect for group
              </Button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
