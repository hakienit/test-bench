import { useEffect, useState, type ReactNode } from "react";
import { Check, CircleDot, GitBranch, GitCommitHorizontal, GitPullRequest, Loader, Play, Sparkles, Square, Trash2, TriangleAlert, X } from "lucide-react";
import { Badge, Button, cx, ErrorBlock, Loading, PageHeader, PageTitle, Panel, ScrollArea, SectionLabel, Select, StatusIcon, TextField } from "@test-bench/ui";
import { ApiError, errorMessage, runsApi, type Run } from "../api";
import { agentApi, dollars, type Job, jobEndMessage, type ProposedCase, type Scenario, SCENARIOS, TECHNIQUES, tokensText } from "../api-agent";
import { busyRef, ConfirmDialog, FormDialog } from "../components";
import { useResource } from "../hooks";
import { href, navigate } from "../router";
import { runTag, StatusBadge, usePolling } from "../run-ui";
import { CaseActions, CaseMarks, DefectDialog, type DefectSource, QuarantineDialog, useCaseMarks } from "./case-actions";
import { CaseChecklist } from "./case-checklist";
import { FixTestControl, FixTestDialog, FixTestReason, useFixTests } from "./fix-test";
import { ProposalQueue, RulesReport } from "./proposal-queue";
import { JOB_STATUS } from "./workbench";

const WAITING = new Set(["queued", "running"]);

const CATEGORY_TONE = { defect: "danger", flaky: "warning", environment: "neutral", "intended-change": "accent" } as const;

type Decisions = Record<string, "approve" | "reject">;

interface DiffFile {
  path: string;
  hunks: Array<{ header: string; lines: string[] }>;
}

/** Splits a unified diff into files and hunks; header lines before the first hunk are dropped. */
export function parseDiff(patch: string): DiffFile[] {
  return patch
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith("diff --git "))
    .map((part) => {
      // "diff --git a/X b/X" names X twice unless renamed, so split at the midpoint: X may itself contain " b/" (same as the server).
      const both = part.slice("diff --git a/".length, part.indexOf("\n"));
      const half = both.slice(0, (both.length - 3) / 2);
      const path = both === half + " b/" + half ? half : (/^diff --git a\/(.+?) b\//.exec(part)?.[1] ?? "file");
      const hunks: DiffFile["hunks"] = [];
      for (const line of part.split("\n")) {
        if (line.startsWith("@@")) hunks.push({ header: line, lines: [] });
        else if (hunks.length && line !== "\\ No newline at end of file") hunks.at(-1)!.lines.push(line);
      }
      for (const hunk of hunks) while (hunk.lines.at(-1) === "") hunk.lines.pop();
      return { path, hunks };
    });
}

// Everything but tab that can hide code from a reader: C0/C1 controls (a lone CR looks like a space), bidi overrides and isolates, line separators.
const HIDDEN = /([\x00-\x08\x0B-\x1F\x7F-\x9F\u{61C}\u{200E}\u{200F}\u{2028}\u{2029}\u{202A}-\u{202E}\u{2066}-\u{2069}])/u;

/** One diff line with hidden characters shown as marker chips (`\r`, `<U+202E>`); the character itself is not rendered, so it cannot reorder or hide the text. */
export function DiffLine({ text }: { text: string }) {
  // A single CR at the end is a CRLF line ending: nothing follows it, so it hides nothing and is not marked.
  if (text.endsWith("\r")) text = text.slice(0, -1);
  if (!text) return " ";
  return text.split(HIDDEN).map((part, at) => {
    if (at % 2 === 0) return part;
    const code = "U+" + part.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return (
      <span key={at} role="img" aria-label={part === "\r" ? "carriage return (U+000D)" : `hidden character ${code}`} className="mx-px select-none rounded-sm bg-warning-subtle px-1 font-bold text-warning-fg">
        {part === "\r" ? "\\r" : `<${code}>`}
      </span>
    );
  });
}

type Stage = { label: string; note: string; state: "done" | "on" | "gate" | "todo" | "failed" };

function stages(job: Job, verify: Run | null | undefined, reviewed: boolean): Stage[] {
  const write = SCENARIOS.find((item) => item.id === job.scenario)?.capability === "write";
  const stopped = job.status === "failed" || job.status === "cancelled";
  const files = job.output?.files ?? [];
  const drafted = job.output?.cases?.length ?? job.output?.gaps?.reduce((sum, gap) => sum + gap.cases.length, 0) ?? job.output?.items?.length ?? job.output?.kept ?? 0;
  const delivered = ["committed", "pushed", "merge-request"].includes(job.status);
  const queued = job.status === "queued";
  const place = `queued${job.queuePosition ? ", position " + job.queuePosition : ""}`;
  if (!write)
    return [
      { label: "Analyze", note: "inputs read", state: "done" },
      { label: "Draft", note: queued ? place : job.status === "running" ? "agent working" : stopped ? (job.status === "failed" ? "stopped with an error" : "cancelled") : `${drafted} drafted`, state: queued ? "todo" : job.status === "running" ? "on" : stopped ? "failed" : "done" },
      { label: "Review", note: job.status === "review" ? "waiting for you" : queued || job.status === "running" || stopped ? "not reached" : "reviewed", state: job.status === "review" ? "gate" : queued || job.status === "running" || stopped ? "todo" : "done" },
      { label: "Apply", note: job.status === "accepted" ? "accepted" : job.status === "rejected" ? "rejected" : "locked until review", state: job.status === "accepted" || job.status === "rejected" ? "done" : "todo" },
      { label: "Done", note: "kept in history", state: job.status === "accepted" || job.status === "rejected" ? "done" : "todo" },
    ];
  return [
    { label: "Analyze", note: queued ? "waiting for its turn" : "worktree ready", state: queued ? "todo" : "done" },
    {
      label: "Generate",
      note: queued ? place : job.status === "running" ? "agent working" : stopped ? (job.status === "failed" ? "stopped with an error" : "cancelled") : `${files.length} file${files.length === 1 ? "" : "s"} changed`,
      state: queued ? "todo" : job.status === "running" ? "on" : stopped ? "failed" : "done",
    },
    { label: "Review code", note: job.status === "review" && !reviewed ? "waiting for you" : queued || job.status === "running" || stopped ? "not reached" : "reviewed", state: job.status === "review" && !reviewed ? "gate" : queued || job.status === "running" || stopped ? "todo" : "done" },
    {
      label: "Verify",
      note: verify ? `${runTag(verify.id)} ${verify.status}` : job.status === "review" && reviewed ? "ready to run" : "locked until review",
      state: verify?.status === "passed" ? "done" : verify && (verify.status === "running" || verify.status === "queued") ? "on" : verify ? "failed" : "todo",
    },
    { label: "Deliver", note: job.mergeRequestUrl ? "merge request open" : delivered ? job.status : "commit, push, review", state: job.status === "merge-request" ? "done" : delivered ? "on" : "todo" },
  ];
}

/** Draft 1 frame (f): stage bar with the review gate, then drafts or files, the diff and the agent log. */
export function JobPage({ jobId }: { jobId: string }) {
  const job = useResource(() => agentApi.job(jobId), jobId);
  usePolling(Boolean(job.data && WAITING.has(job.data.status)), job.reload, 1500);
  const jobs = useResource(() => (job.data ? agentApi.jobs(job.data.projectId) : Promise.resolve(undefined)), "jobs:" + job.data?.projectId);
  const verify = useResource(() => (job.data?.verifyRunId ? runsApi.run(job.data.verifyRunId) : Promise.resolve(null)), job.data?.verifyRunId ?? "none");
  usePolling(verify.data?.status === "queued" || verify.data?.status === "running", verify.reload, 1500);
  // Per hunk: approve or reject; "*all" is set while every hunk is approved (the review gate).
  const [reviewed, setReviewed] = useState<Decisions>({});
  const [failure, setFailure] = useState<string>();
  const act = (work: () => Promise<unknown>) => work().then(() => (setFailure(undefined), job.reload()), (error) => setFailure(errorMessage(error)));

  if (job.error)
    return (
      <>
        <PageHeader title="Job" />
        <ErrorBlock onRetry={job.reload}>{errorMessage(job.error)}</ErrorBlock>
      </>
    );
  const data = job.data;
  if (!data)
    return (
      <>
        <PageHeader title="Job" />
        <Loading />
      </>
    );
  const scenario = SCENARIOS.find((item) => item.id === data.scenario)!;
  const write = scenario.capability === "write";
  const allReviewed = write && data.output?.files?.length ? reviewed["*all"] === "approve" : false;

  return (
    <>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <Badge tone="ai">
              <Sparkles aria-hidden="true" /> AI generated
            </Badge>
            <PageTitle>{data.title}</PageTitle>
            <Badge tone={JOB_STATUS[data.status][0]}>{JOB_STATUS[data.status][1]}</Badge>
          </div>
          <p className="mt-1 text-xs text-fg-muted">
            Job #{data.id.slice(0, 8)} · {scenario.label} · {data.agent || data.provider}
            {data.model ? " · model " + data.model : " · default model"} · started {new Date(data.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </p>
          <p className="mt-0.5 text-xs text-fg-muted tabular-nums">
            Spent {dollars(data.costUsd)}
            {typeof data.input.budgetUsd === "number" ? ` of ${dollars(data.input.budgetUsd)} budget` : ""} · Tokens: {tokensText(data.tokens)}
          </p>
          {/* Always mounted, so a change of place in the queue is announced. */}
          <p role="status" className={data.status === "queued" ? "mt-1 text-xs font-semibold text-heading" : "sr-only"}>
            {data.status === "queued" ? `Queued${data.queuePosition ? ", position " + data.queuePosition : ""}` : ""}
          </p>
        </div>
        {(jobs.data?.length ?? 0) > 1 && (
          <Select
            label="Job"
            hideLabel
            className="w-full sm:w-60"
            items={jobs.data!.map((item) => ({ id: item.id, label: "Job: " + item.title }))}
            selectedKey={data.id}
            onSelectionChange={(key) => key && key !== data.id && navigate("ai/jobs/" + String(key))}
          />
        )}
        {WAITING.has(data.status) && (
          <Button variant="danger-outline" onPress={() => act(() => agentApi.cancel(jobId))}>
            <Square aria-hidden="true" />
            Cancel job
          </Button>
        )}
      </div>

      <ol aria-label="Job stages" className="grid gap-1.5 sm:grid-cols-5">
        {stages(data, verify.data, allReviewed).map((stage, index) => (
          <li
            key={stage.label}
            aria-current={stage.state === "gate" || stage.state === "on" ? "step" : undefined}
            className={cx(
              "rounded-lg border px-2.5 py-2 text-xs font-bold",
              stage.state === "gate" ? "border-2 border-ai bg-ai-subtle text-ai" : "border-border bg-surface",
              stage.state === "done" && "text-success-fg",
              stage.state === "on" && "text-heading",
              stage.state === "failed" && "text-danger-fg",
              stage.state === "todo" && "border-dashed border-border-strong text-fg-muted",
            )}
          >
            {index + 1} · {stage.label}{" "}
            {stage.state === "done" ? (
              <>
                <Check aria-hidden="true" className="inline size-3" />
                <span className="sr-only">(done)</span>
              </>
            ) : stage.state === "gate" ? (
              <>
                <CircleDot aria-hidden="true" className="inline size-3" /> GATE
              </>
            ) : stage.state === "on" ? (
              <Loader aria-hidden="true" className="inline size-3" />
            ) : stage.state === "failed" ? (
              <>
                <X aria-hidden="true" className="inline size-3" />
                <span className="sr-only">(failed)</span>
              </>
            ) : null}
            <small className="block text-[11px] font-medium">{stage.note}</small>
          </li>
        ))}
      </ol>

      {failure && (
        <p role="alert" className="text-xs text-danger-fg">
          {failure}
        </p>
      )}
      {data.status === "review" && data.errorCode && (
        <div role="alert" className="rounded-xl border border-warning bg-warning-subtle px-4 py-2.5 text-xs text-warning-fg">
          The last rework did not finish ({jobEndMessage(data.scenario, data.errorCode)}). The change below is the one you reviewed before.
        </div>
      )}
      {data.status === "failed" && data.errorCode && (
        <ErrorBlock>
          {jobEndMessage(data.scenario, data.errorCode)}
          {data.errorCode === "agent-not-installed" && (
            <>
              {" "}
              <a href={href("settings")} className="font-bold underline">
                Set its path in Settings
              </a>
            </>
          )}
        </ErrorBlock>
      )}

      {write ? (
        <WriteJob job={data} verify={verify.data ?? null} reviewed={reviewed} setReviewed={setReviewed} act={act} />
      ) : data.scenario === "triage-failures" ? (
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-3 xl:grid-cols-[minmax(0,1fr)_280px]">
          <Triage job={data} jobs={jobs.data} act={act} />
          <AgentLog job={data} />
        </div>
      ) : data.scenario === "cases-from-documents" ? (
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-3 xl:grid-cols-[minmax(0,1fr)_280px]">
          <DocumentJob job={data} onDecided={job.reload} />
          <AgentLog job={data} />
        </div>
      ) : (
        <TextJob job={data} onDone={job.reload} />
      )}
    </>
  );
}

const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");

/** One sentence for an event of the authoring job (TB-054b); `null` for any other code. Details are keys, counts and origins, shown as text. */
function eventSentence(event: { code: string; detail: Record<string, unknown> }, scenario: Scenario): string | null {
  // Other jobs keep their log lines as the server wrote them.
  if (scenario !== "author-cases") return null;
  const d = event.detail ?? {};
  switch (event.code) {
    case "agent-started":
      return "The agent started.";
    case "browser-launched":
      return "The browser started and signed in as the test account.";
    case "case-started":
      return `Started case ${text(d.key)}.`;
    case "case-written":
      return `Wrote the test for case ${text(d.key)}.`;
    case "pass-cost": {
      const tokens = typeof d.tokensIn === "number" && typeof d.tokensOut === "number" ? tokensText({ in: d.tokensIn, out: d.tokensOut }) : "tokens not reported";
      return `Pass ${text(d.pass)}, case ${text(d.key)}: ${typeof d.costUsd === "number" ? dollars(d.costUsd) : "cost not reported"}, ${tokens}.`;
    }
    case "request-blocked":
      return `Blocked a request to ${text(d.origin) || "an unknown address"} (${text(d.layer) || "unknown"} layer${d.redirect === true ? ", after a redirect" : ""}).`;
    case "tool-refused":
      return `The browser tool refused the action ${text(d.action)}${d.code ? " (" + text(d.code) + ")" : ""}.`;
    case "read-denied":
      return `The agent tried to read a file with ${text(d.tool)} and was denied.`;
    case "log-capped":
      return "This log holds its first 200 lines; later lines are not kept.";
    case "no-changes":
      return "The agent made no changes.";
    case "failed": {
      const code = text(d.code);
      return (
        `The job ended: ${jobEndMessage(scenario, code)}` +
        (d.file ? ` File: ${text(d.file)}.` : "") +
        (d.step ? ` Sign-in step: ${text(d.step).replaceAll("-", " ")}.` : "") +
        ` (${code})`
      );
    }
    default:
      return null;
  }
}

function AgentLog({ job, children }: { job: Job; children?: ReactNode }) {
  return (
    <Panel padding="none" title="Agent log" aside={<Badge tone={JOB_STATUS[job.status][0]}>{job.status === "review" ? "waiting" : JOB_STATUS[job.status][1].toLowerCase()}</Badge>}>
      <div role="log" aria-live="off" aria-label="Agent log" tabIndex={0} className="max-h-[50vh] outline-none focus-visible:ring-2 focus-visible:ring-focus overflow-auto px-3.5 pb-2.5 font-mono text-[11px] leading-[1.7]">
      <ol>
        {(job.events ?? []).map((event) => (
          <li key={event.seq}>
            <span className="mr-2 text-fg-muted">{new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            {eventSentence(event, job.scenario) ??
              event.code + (event.detail && Object.keys(event.detail).length ? " · " + Object.entries(event.detail).map(([key, value]) => key + " " + value).join(", ") : "")}
          </li>
        ))}
        {!job.events?.length && <li className="text-fg-muted">No events yet.</li>}
      </ol>
      </div>
      {children && <div className="flex flex-col gap-2 border-t border-border px-3.5 py-2.5">{children}</div>}
    </Panel>
  );
}

const RUN_ID = /^RUN-[0-9TZ]+-[A-F0-9]{8}$/;

/**
 * The triage rows are model output, shown as text. A row gets Create defect and Quarantine only when its case ID
 * equals a failed result of the job's run, and the dialogs take that result; the AI call and rationale go only into
 * the defect description's default.
 */
function Triage({ job, jobs, act }: { job: Job; jobs: Job[] | undefined; act: (work: () => Promise<unknown>) => void }) {
  const items = job.output?.items ?? [];
  // Stored as sent by the member who started the job, so it reaches a path or link only in the shape of a run ID.
  const runId = typeof job.input.runId === "string" && RUN_ID.test(job.input.runId) ? job.input.runId : null;
  // The same read as the run's Errors tab; its total is the run's failed count (the prompt takes the first 100).
  const failed = useResource(() => (runId ? runsApi.results(runId, { status: "failed", limit: 500 }) : Promise.resolve(null)), "triage-failed:" + runId);
  const byCase = new Map((failed.data?.items ?? []).map((result) => [result.caseId, result]));
  const gone = !runId || (failed.error instanceof ApiError && failed.error.status === 404);
  const marks = useCaseMarks(job.projectId, runId ?? "", byCase.size > 0);
  const [defect, setDefect] = useState<DefectSource | null>(null);
  const [quarantine, setQuarantine] = useState<{ caseId: string; flaky: boolean } | null>(null);
  const fix = useFixTests(job.projectId, jobs);
  const [fixing, setFixing] = useState<string | null>(null);
  const total = failed.data?.total ?? 0;
  return (
    <Panel
      padding="none"
      title={`Triage · ${items.length}`}
      aside={
        runId && (
          <a href={href("runs/" + runId, { tab: "errors" })} className="font-bold text-accent-fg hover:underline">
            Open the run ›
          </a>
        )
      }
    >
      {total > 100 && <p className="px-3.5 pb-2 text-xs text-fg-muted">The first 100 of {new Intl.NumberFormat().format(total)} failures were triaged.</p>}
      {gone ? (
        <p className="px-3.5 pb-2 text-xs text-fg-muted">The run of this triage no longer exists.</p>
      ) : failed.error ? (
        <p role="alert" className="px-3.5 pb-2 text-xs text-danger-fg">
          {errorMessage(failed.error)}
        </p>
      ) : null}
      {byCase.size > 0 && items.some((item) => byCase.has(item.caseId)) && <FixTestReason fix={fix} />}
      <ScrollArea label="Triage">
        <table aria-label="Triage" className="w-full text-xs">
          <thead>
            <tr className="text-left text-fg-muted">
              {["Case", "Call", "Why", "Next step"].map((label) => (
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
            {items.map((item, index) => {
              const result = byCase.get(item.caseId);
              return (
                // By position: the model's case IDs can repeat.
                <tr key={index} className="align-top">
                  <td className="border-b border-border px-2.5 py-2 font-mono text-[11px] [overflow-wrap:anywhere]">
                    {item.caseId}
                    {result ? (
                      <CaseMarks className="mt-1 flex font-sans" defects={marks.defectsOf(result.caseId)} quarantine={marks.quarantineOf(result.caseId)} />
                    ) : (
                      failed.data && <span className="mt-0.5 block font-sans text-fg-muted">not a failure of this run</span>
                    )}
                  </td>
                  <td className="border-b border-border px-2.5 py-2">
                    <Badge tone={CATEGORY_TONE[item.category as keyof typeof CATEGORY_TONE] ?? "neutral"}>{item.category}</Badge>
                  </td>
                  <td className="border-b border-border px-2.5 py-2 [overflow-wrap:anywhere]">{item.rationale}</td>
                  <td className="border-b border-border px-2.5 py-2 text-fg-muted">{item.nextStep}</td>
                  <td className="border-b border-border px-2.5 py-1 text-right">
                    {result && (
                      <div className="flex items-center justify-end gap-1">
                        {runId && <FixTestControl fix={fix} runId={runId} caseId={result.caseId} onStart={() => setFixing(result.caseId)} />}
                        <CaseActions
                          projectId={job.projectId}
                          caseId={result.caseId}
                          onDefect={() =>
                            setDefect({ kind: "triage", target: { caseId: result.caseId, title: result.title, message: result.message }, ai: { category: String(item.category), rationale: String(item.rationale) } })
                          }
                          onQuarantine={() => setQuarantine({ caseId: result.caseId, flaky: false })}
                        />
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </ScrollArea>
      <DefectDialog projectId={job.projectId} runId={runId} source={defect} linked={defect ? marks.defectsOf(defect.target.caseId) : []} onClose={() => setDefect(null)} onSaved={marks.reload} />
      {runId && <FixTestDialog projectId={job.projectId} runId={runId} caseId={fixing} onClose={() => setFixing(null)} />}
      <QuarantineDialog projectId={job.projectId} target={quarantine} onClose={() => setQuarantine(null)} onSaved={marks.reload} />
      {job.status === "review" && (
        <div className="px-3.5 py-2.5">
          <Button onPress={() => act(() => agentApi.acknowledge(job.id))}>
            <Check aria-hidden="true" />
            Mark reviewed
          </Button>
        </div>
      )}
    </Panel>
  );
}

const CALL_RESULT = { done: "Done", "output-invalid": "Answer did not match the format", failed: "Failed" } as const;
const DROPPED_WHY = { notSelected: "named a requirement you did not choose", cut: "over the limit of 15 per requirement", invalid: "did not match the format", rejected: "rejected before" } as const;

/** A generation from a document (TB-058): counts per model call and what was kept or dropped. Never text. */
function DocumentJob({ job, onDecided }: { job: Job; onDecided: () => void }) {
  // Counts decisions, so the rules report reloads when a draft is decided.
  const [round, setRound] = useState(0);
  const output = job.output;
  const calls = output?.calls ?? [];
  const requirements = Array.isArray(job.input.requirements) ? job.input.requirements.map((item) => String((item as { key?: unknown }).key ?? "")) : [];
  const techniques = Array.isArray(job.input.techniques) ? job.input.techniques.map((id) => TECHNIQUES.find((item) => item.id === id)?.label ?? String(id)) : [];
  const dropped = Object.entries(output?.dropped ?? {}).filter(([, count]) => count > 0) as Array<[keyof typeof DROPPED_WHY, number]>;
  const budgetStop = output?.stopReason === "budget";
  const cancelled = job.status === "cancelled" || output?.stopReason === "cancelled";
  const kept = output?.kept ?? 0;
  const number = new Intl.NumberFormat();
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {job.input.instructionLike === true && (
        <p className="flex items-start gap-2 rounded-lg border border-warning-fg bg-warning-subtle px-3 py-2 text-xs text-warning-fg">
          <TriangleAlert aria-hidden="true" className="mt-px size-4 shrink-0" />
          <span>
            <b>This document contains text that looks like instructions to an AI</b> Read every draft before you accept it.
          </span>
        </p>
      )}
      <Panel title="Generation" help={false}>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
          <dt className="text-fg-muted">Requirements</dt>
          <dd className="[overflow-wrap:anywhere]">
            {number.format(requirements.length)}
            {requirements.length ? ": " + requirements.slice(0, 12).join(", ") + (requirements.length > 12 ? "…" : "") : ""}
          </dd>
          <dt className="text-fg-muted">Techniques</dt>
          <dd>{techniques.join(", ") || "none"}</dd>
          <dt className="text-fg-muted">Redaction</dt>
          <dd>{job.input.redaction === false ? "Off" : "On"}</dd>
          <dt className="text-fg-muted">Drafts kept</dt>
          <dd className="tabular-nums">{number.format(kept)}</dd>
          <dt className="text-fg-muted">Dropped</dt>
          <dd>{dropped.length ? dropped.map(([why, count]) => `${number.format(count)} ${DROPPED_WHY[why] ?? why}`).join("; ") : "none"}</dd>
        </dl>
        <div className="min-h-5 text-xs" role="status">
          {job.status === "running" && <p className="text-fg-muted">The agent is working, call by call. This page updates by itself.</p>}
          {budgetStop && (
            <p className="text-warning-fg">
              <b>stopped: budget</b> The budget was reached. Finished calls kept their drafts and no more calls started.
            </p>
          )}
          {cancelled && <p className="text-fg-muted">Cancelled. Drafts already received stay in the queue.</p>}
          {job.status === "review" && !budgetStop && <p className="text-fg-muted">Drafts wait in the queue. Nothing becomes a case until you accept it.</p>}
          {(job.status === "accepted" || job.status === "rejected") && <p className="text-fg-muted">Every draft is decided.</p>}
        </div>
      </Panel>
      <ProposalQueue
        job={job}
        onDecided={() => {
          setRound((value) => value + 1);
          onDecided();
        }}
      />
      <RulesReport job={job} round={round} />
      <Panel title={`Model calls · ${calls.length}`} padding="none" help={false}>
        {calls.length ? (
          <ScrollArea label="Model calls">
            <table aria-label="Model calls" className="w-full text-xs">
              <thead>
                <tr className="text-left text-fg-muted">
                  {["Call", "Requirements", "Result", "Drafts kept", "Cost"].map((label, at) => (
                    <th key={label} scope="col" className={cx("border-b border-border px-2.5 py-[7px] font-bold", (at === 1 || at > 2) && "text-right")}>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {calls.map((call, at) => (
                  <tr key={call.index}>
                    <td className="border-b border-border px-2.5 py-2 tabular-nums">{at + 1}</td>
                    <td className="border-b border-border px-2.5 py-2 text-right tabular-nums">{number.format(call.requirements)}</td>
                    <td className="border-b border-border px-2.5 py-2">
                      <Badge tone={call.status === "done" ? "success" : call.status === "failed" ? "danger" : "warning"}>{CALL_RESULT[call.status] ?? call.status}</Badge>
                    </td>
                    <td className="border-b border-border px-2.5 py-2 text-right tabular-nums">{number.format(call.kept)}</td>
                    <td className="border-b border-border px-2.5 py-2 text-right tabular-nums">${call.costUsd.toFixed(3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        ) : (
          <p className="px-4 pb-3 text-xs text-fg-muted">{job.status === "running" ? "No call has finished yet." : "No call finished."}</p>
        )}
      </Panel>
    </div>
  );
}

function TextJob({ job, onDone }: { job: Job; onDone: () => void }) {
  const output = job.output;
  // Accepting uses the requirement keys of the job (or of the gap), not the model's, so the review shows those.
  const jobKeys = Array.isArray(job.input.requirementKeys) ? job.input.requirementKeys.map(String) : [];
  const flat: Array<{ proposal: ProposedCase; requirementKeys: string[]; finding?: string }> = output?.cases
    ? output.cases.map((proposal) => ({ proposal, requirementKeys: jobKeys }))
    : (output?.gaps ?? []).flatMap((gap) =>
        gap.cases.map((proposal) => ({ proposal, requirementKeys: gap.requirementKey ? [gap.requirementKey] : [], finding: `${gap.requirementKey}: ${gap.finding}` })),
      );
  const [decision, setDecision] = useState<Record<number, "accept" | "reject">>({});
  const [selected, setSelected] = useState(0);
  const [result, setResult] = useState<string>();
  const open = job.status === "review";
  const accepted = flat.map((_, index) => index).filter((index) => decision[index] !== "reject");
  const current = flat[selected];

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-3 xl:grid-cols-[260px_minmax(0,1fr)_280px]">
      <Panel padding="none" title={`Drafted cases · ${flat.length}`}>
        <ul>
          {flat.map(({ proposal }, index) => (
            <li key={index}>
              <button
                type="button"
                aria-pressed={index === selected}
                onClick={() => setSelected(index)}
                className={cx(
                  "flex w-full items-start gap-2.5 border-t border-border px-3 py-[9px] text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset",
                  index === selected ? "bg-accent-subtle shadow-[inset_3px_0_0_var(--tb-accent)]" : "hover:bg-surface-muted",
                )}
              >
                <StatusIcon outcome={decision[index] === "reject" ? "failed" : decision[index] === "accept" ? "passed" : "none"} label={decision[index] ?? "not decided"} />
                <span className="min-w-0 flex-1">
                  <span className="font-mono text-[11px]">{proposal.key}</span> {decision[index] === "reject" ? <s className="text-fg-muted">{proposal.title}</s> : proposal.title}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {!flat.length && <p className="px-4 pb-3 text-xs text-fg-muted">{job.status === "running" ? "The agent is drafting…" : "No drafts."}</p>}
        <p className="flex items-center gap-2 px-3 py-2.5 text-[11px] text-fg-muted">
          <Badge tone="ai">AI</Badge> Accepted cases join Test cases with the AI label.
        </p>
      </Panel>

      <section aria-label="Draft" className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5 text-xs">
        {current ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="ai">
                <Sparkles aria-hidden="true" /> Drafted by agent
              </Badge>
              <span className="font-mono text-[11px]">{current.proposal.key}</span>
              <span className="flex-1" />
              {open && (
                <>
                  <Button variant="danger-outline" size="sm" onPress={() => setDecision({ ...decision, [selected]: "reject" })}>
                    <X aria-hidden="true" />
                    Reject
                  </Button>
                  <Button size="sm" variant="secondary" onPress={() => (setDecision({ ...decision, [selected]: "accept" }), setSelected(Math.min(selected + 1, flat.length - 1)))}>
                    <Check aria-hidden="true" />
                    Accept
                  </Button>
                </>
              )}
            </div>
            <h2 className="text-[15px] font-extrabold text-heading">{current.proposal.title}</h2>
            {current.finding && <p className="text-warning-fg">{current.finding}</p>}
            <p className="text-fg-muted">
              {[current.proposal.folder, current.proposal.priority, current.proposal.category].filter(Boolean).join(" · ")}
            </p>
            <p className="text-fg-muted">
              Requirements: {current.requirementKeys.join(", ") || "none"} (from this job; the draft&apos;s own keys are not used)
            </p>
            {current.proposal.objective && (
              <>
                <SectionLabel>Objective</SectionLabel>
                <p>{current.proposal.objective}</p>
              </>
            )}
            {current.proposal.preconditions.length > 0 && (
              <>
                <SectionLabel>Precondition</SectionLabel>
                <ul className="list-disc pl-4">
                  {current.proposal.preconditions.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </>
            )}
            {current.proposal.testData?.length ? (
              <>
                <SectionLabel>Test data</SectionLabel>
                <ul className="list-disc pl-4">
                  {current.proposal.testData.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </>
            ) : null}
            <SectionLabel>Steps</SectionLabel>
            <ol>
              {current.proposal.steps.map((step, index) => (
                <li key={index} className="flex items-start gap-2.5 py-1.5">
                  <span aria-hidden="true" className="inline-grid size-5 shrink-0 place-items-center rounded-full bg-surface-muted text-[11px] font-extrabold text-fg-muted">
                    {index + 1}
                  </span>
                  <span>
                    <b>{step.action}</b>
                    {step.data && <span className="block text-fg-muted">Data: {step.data}</span>}
                    <span className="block text-fg-muted">Expected: {step.expected}</span>
                  </span>
                </li>
              ))}
            </ol>
            {current.proposal.postconditions?.length ? (
              <>
                <SectionLabel>Postconditions</SectionLabel>
                <ul className="list-disc pl-4">
                  {current.proposal.postconditions.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </>
            ) : null}
            <CaseChecklist
              key={selected}
              value={{
                title: current.proposal.title,
                objective: current.proposal.objective ?? "",
                preconditions: current.proposal.preconditions,
                testData: current.proposal.testData ?? [],
                steps: current.proposal.steps,
                postconditions: current.proposal.postconditions ?? [],
                requirementKeys: current.requirementKeys,
                riskKeys: [],
              }}
            />
            <p className="text-[11px] text-fg-muted">Nothing is created until you press Create. Undecided drafts count as accepted.</p>
          </>
        ) : (
          <p className="text-fg-muted">{job.status === "running" ? "The agent is working. This page updates by itself." : "Nothing to review."}</p>
        )}
      </section>

      <AgentLog job={job}>
        {result && (
          <p role="status" className="text-xs">
            {result}
          </p>
        )}
        {open && (
          <div className="flex flex-wrap gap-2">
            <Button
              isDisabled={!accepted.length}
              onPress={() =>
                agentApi.accept(job.id, accepted).then(
                  (outcome) => {
                    setResult(`Created ${outcome.created.length} case(s)` + (outcome.failed.length ? `; skipped ${outcome.failed.map((f) => f.key + " (" + f.code + ")").join(", ")}` : "") + ".");
                    onDone();
                  },
                  (error) => setResult(errorMessage(error)),
                )
              }
            >
              <Check aria-hidden="true" />
              Create {accepted.length} accepted
            </Button>
            <Button variant="secondary" onPress={() => agentApi.reject(job.id).then(onDone, (error) => setResult(errorMessage(error)))}>
              Reject all
            </Button>
          </div>
        )}
      </AgentLog>
    </div>
  );
}

function WriteJob({
  job,
  verify,
  reviewed,
  setReviewed,
  act,
}: {
  job: Job;
  verify: Run | null;
  reviewed: Decisions;
  setReviewed: (value: Decisions) => void;
  act: (work: () => Promise<unknown>) => Promise<unknown>;
}) {
  const diff = useResource(() => (job.status === "review" || job.status === "committed" ? agentApi.diff(job.id) : Promise.resolve(null)), job.id + job.status + job.costUsd);
  const files = diff.data ? parseDiff(diff.data.patch) : [];
  const [selected, setSelected] = useState(0);
  const [dialog, setDialog] = useState<"verify" | "commit" | "mr" | "reject" | "changes" | null>(null);
  const [busy, setBusy] = useState(false);
  // The job and status a push was pressed on: pending until the refreshed job leaves that status; a failed push clears it.
  const [pushedFrom, setPushedFrom] = useState<string>();
  const pushing = pushedFrom === job.id + ":" + job.status;
  const file = files[Math.min(selected, Math.max(files.length - 1, 0))];
  const hunkKey = (path: string, index: number) => path + "#" + index;
  const keys = files.flatMap((item) => item.hunks.map((_, index) => hunkKey(item.path, index)));
  const approved = keys.filter((key) => reviewed[key] === "approve").length;
  const rejected = files.flatMap((item) => item.hunks.map((hunk, index) => ({ file: item.path, hunk: index, header: hunk.header }))).filter((item) => reviewed[hunkKey(item.file, item.hunk)] === "reject");
  const decide = (decision: "approve" | "reject", ...ids: string[]) => {
    const next: Decisions = { ...reviewed };
    // Pressing the same decision again clears it.
    const clear = ids.every((id) => next[id] === decision);
    for (const id of ids) clear ? delete next[id] : (next[id] = decision);
    if (keys.length && keys.every((key) => next[key] === "approve")) next["*all"] = "approve";
    else delete next["*all"];
    setReviewed(next);
  };
  const gatePassed = reviewed["*all"] === "approve";
  const verified = verify?.status === "passed";
  useEffect(() => setSelected(0), [job.id]);
  // `act` swallows the error, so the reset sits on the push promise itself.
  const push = () => {
    setPushedFrom(job.id + ":" + job.status);
    act(() =>
      agentApi.push(job.id).catch((error) => {
        setPushedFrom(undefined);
        throw error;
      }),
    );
  };
  const removeRejected = () => {
    setBusy(true);
    // Hunk numbers shift after a removal (or a refused one), so every decision is made again on the new diff.
    act(() => agentApi.revertHunks(job.id, rejected.map(({ file: path, hunk }) => ({ file: path, hunk })))).finally(() => {
      setReviewed({});
      diff.reload();
      setBusy(false);
    });
  };
  const fileState = (path: string, count: number) => {
    const states = Array.from({ length: count }, (_, at) => reviewed[hunkKey(path, at)]);
    return states.every((state) => state === "approve") ? "approve" : states.some((state) => state === "reject") ? "reject" : null;
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-3 xl:grid-cols-[260px_minmax(0,1fr)_280px]">
      <Panel padding="none" title={`Files · ${files.length}`} aside={keys.length ? `${approved}/${keys.length} approved` : undefined}>
        <ul>
          {files.map((item, index) => {
            const state = fileState(item.path, item.hunks.length);
            return (
              <li key={item.path}>
                <button
                  type="button"
                  aria-pressed={item === file}
                  onClick={() => setSelected(index)}
                  className={cx(
                    "flex w-full items-start gap-2.5 border-t border-border px-3 py-[9px] text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset",
                    item === file ? "bg-accent-subtle shadow-[inset_3px_0_0_var(--tb-accent)]" : "hover:bg-surface-muted",
                  )}
                >
                  <StatusIcon outcome={state === "approve" ? "passed" : state === "reject" ? "failed" : "none"} label={state === "approve" ? "approved" : state === "reject" ? "has rejected hunks" : "not reviewed"} />
                  <span className="min-w-0 flex-1 font-mono text-[11px] [overflow-wrap:anywhere]">{item.path}</span>
                </button>
              </li>
            );
          })}
        </ul>
        {!files.length && (
          <p className="px-4 pb-3 text-xs text-fg-muted">{job.status === "queued" ? "The job waits for its turn." : job.status === "running" ? "The agent is writing in its worktree…" : diff.loading ? "Loading the diff…" : job.mergeRequestUrl ? "Delivered." : "The worktree is closed."}</p>
        )}
        {job.branch && (
          <p className="flex items-center gap-1.5 border-t border-border px-3 py-2.5 text-[11px] text-fg-muted">
            <GitBranch aria-hidden="true" className="size-3.5" /> {job.branch} from {job.baseBranch}
            {job.commitSha && <span className="font-mono">· {job.commitSha.slice(0, 10)}</span>}
          </p>
        )}
      </Panel>

      <section aria-label="Diff" className="flex min-w-0 flex-col rounded-xl border border-border bg-surface">
        {file ? (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5 text-xs">
              <Badge tone="ai">
                <Sparkles aria-hidden="true" /> Generated by agent
              </Badge>
              <span className="min-w-0 font-mono text-[11px] [overflow-wrap:anywhere]">{file.path}</span>
              <span className="text-fg-muted">
                {file.hunks.length} hunk{file.hunks.length === 1 ? "" : "s"}
              </span>
              <span className="flex-1" />
              {job.status === "review" && (
                <>
                  <Button size="sm" variant="danger-outline" aria-pressed={fileState(file.path, file.hunks.length) === "reject"} onPress={() => decide("reject", ...file.hunks.map((_, at) => hunkKey(file.path, at)))}>
                    <X aria-hidden="true" />
                    Reject file
                  </Button>
                  <Button size="sm" variant={fileState(file.path, file.hunks.length) === "approve" ? "secondary" : "primary"} aria-pressed={fileState(file.path, file.hunks.length) === "approve"} onPress={() => decide("approve", ...file.hunks.map((_, at) => hunkKey(file.path, at)))}>
                    <Check aria-hidden="true" />
                    {fileState(file.path, file.hunks.length) === "approve" ? "File approved" : "Approve file"}
                  </Button>
                </>
              )}
            </div>
            <div className="flex flex-col gap-2.5 p-3">
              {file.hunks.map((hunk, index) => {
                const key = hunkKey(file.path, index);
                const state = reviewed[key];
                return (
                  <div
                    key={key}
                    role="region"
                    aria-label={`Hunk ${index + 1} of ${file.hunks.length}`}
                    className={cx("overflow-hidden rounded-lg border font-mono text-[11px] leading-[1.65]", state === "reject" ? "border-danger-fg" : "border-border")}
                  >
                    <div className="flex flex-wrap items-center gap-2 bg-info-subtle px-2.5 py-1 font-bold text-heading">
                      <span className="min-w-0 flex-1 truncate">
                        hunk {index + 1} of {file.hunks.length} · {hunk.header}
                      </span>
                      {job.status === "review" && (
                        <>
                          <Button size="sm" variant={state === "approve" ? "secondary" : "ghost"} aria-pressed={state === "approve"} onPress={() => decide("approve", key)}>
                            {state === "approve" ? (
                              <>
                                <Check aria-hidden="true" /> Approved
                              </>
                            ) : (
                              "Approve hunk"
                            )}
                          </Button>
                          <Button size="sm" variant={state === "reject" ? "danger-outline" : "ghost"} aria-pressed={state === "reject"} onPress={() => decide("reject", key)}>
                            {state === "reject" ? (
                              <>
                                <X aria-hidden="true" /> Rejected
                              </>
                            ) : (
                              "Reject hunk"
                            )}
                          </Button>
                        </>
                      )}
                    </div>
                    <pre tabIndex={0} className={cx("max-h-96 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-focus", state === "reject" && "line-through decoration-danger-fg/60")}>
                      {hunk.lines.map((line, number) => (
                        <div
                          key={number}
                          className={cx(
                            "px-2.5 whitespace-pre",
                            line.startsWith("+") ? "bg-success-subtle text-success-fg" : line.startsWith("-") ? "bg-danger-subtle text-danger-fg" : "text-fg-muted",
                          )}
                        >
                          <DiffLine text={line} />
                        </div>
                      ))}
                    </pre>
                  </div>
                );
              })}
            </div>
            {rejected.length > 0 && job.status === "review" && (
              <div role="status" className="mx-3 mb-2.5 flex flex-wrap items-center gap-2 rounded-lg bg-danger-subtle px-3 py-2 text-xs text-danger-fg">
                {rejected.length} hunk{rejected.length === 1 ? "" : "s"} rejected.
                <span className="flex-1" />
                <Button size="sm" variant="secondary" isDisabled={busy} onPress={removeRejected}>
                  Remove from the change
                </Button>
                <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => setDialog("changes")}>
                  Send back with a note
                </Button>
              </div>
            )}
            <p className="px-3 pb-2.5 text-[11px] text-fg-muted">
              Nothing runs until every hunk is approved. Rejected hunks are taken out of the worktree, or go back to the agent with your note.
            </p>
          </>
        ) : (
          <p className="px-4 py-3.5 text-xs text-fg-muted">{job.output?.summary ?? "No changes to show."}</p>
        )}
        {diff.data?.truncated && <p className="px-3 pb-2.5 text-xs text-warning-fg">The diff is longer than 2 MiB and is shown in part.</p>}
      </section>

      <AgentLog job={job}>
        {job.output?.summary && <p className="text-xs whitespace-pre-wrap">{job.output.summary}</p>}
        <ol className="flex flex-col gap-2 text-xs">
          <li className="flex flex-wrap items-center gap-2">
            <b className="w-14">Verify</b>
            {verify ? (
              <a href={href("runs/" + verify.id)} className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-focus">
                <StatusBadge status={verify.status} />
              </a>
            ) : (
              <span className="text-fg-muted">{gatePassed ? "Ready" : "After review"}</span>
            )}
            {job.status === "review" && (
              <Button size="sm" variant="secondary" isDisabled={!gatePassed} onPress={() => setDialog("verify")}>
                <Play aria-hidden="true" />
                {verify ? "Run again" : "Run tests"}
              </Button>
            )}
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <b className="w-14">Commit</b>
            {job.commitSha ? <Badge tone="success">Done</Badge> : <span className="text-fg-muted">{verified ? "Ready" : "After a passing run"}</span>}
            {job.status === "review" && (
              <Button size="sm" variant={verified ? "primary" : "secondary"} isDisabled={!verified} onPress={() => setDialog("commit")}>
                <GitCommitHorizontal aria-hidden="true" />
                Commit
              </Button>
            )}
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <b className="w-14">Push</b>
            {job.status === "pushed" || job.status === "merge-request" ? <Badge tone="success">Done</Badge> : <span className="text-fg-muted">After commit</span>}
            {job.status === "committed" && (
              <Button size="sm" isDisabled={pushing} {...busyRef(pushing)} onPress={push}>
                {pushing ? "Pushing…" : "Push"}
              </Button>
            )}
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <b className="w-14">Review</b>
            {job.mergeRequestUrl ? (
              <a href={job.mergeRequestUrl} target="_blank" rel="noreferrer noopener" className="font-bold text-accent-fg underline">
                Open merge request
              </a>
            ) : job.status === "pushed" ? (
              <Button size="sm" onPress={() => setDialog("mr")}>
                <GitPullRequest aria-hidden="true" />
                Open merge request
              </Button>
            ) : (
              <span className="text-fg-muted">After push</span>
            )}
          </li>
        </ol>
        <p className="text-[11px] text-fg-muted">Test Bench never pushes to a default or protected branch, never force-pushes and never merges. Commits carry no AI credit.</p>
        {job.status === "review" && (
          <Button size="sm" variant="secondary" className="self-start" onPress={() => setDialog("changes")}>
            Request changes
          </Button>
        )}
        {(job.status === "review" || job.status === "accepted") && (
          <Button size="sm" variant="ghost" className="self-start" onPress={() => setDialog("reject")}>
            <Trash2 aria-hidden="true" />
            Discard changes
          </Button>
        )}
      </AgentLog>

      <ConfirmDialog
        title="Run the suite on the agent's code?"
        body="The run gets this suite's secrets and environment. Read the whole diff first: code that misuses a secret would run with it."
        confirmLabel="I read the diff, run it"
        isOpen={dialog === "verify"}
        onOpenChange={(open) => !open && setDialog(null)}
        onConfirm={async () => {
          await agentApi.verifyJob(job.id);
          act(async () => undefined);
        }}
      />
      <ConfirmDialog
        title="Discard these changes?"
        body="The worktree and its branch are deleted."
        confirmLabel="Discard"
        isOpen={dialog === "reject"}
        onOpenChange={(open) => !open && setDialog(null)}
        onConfirm={async () => {
          await agentApi.reject(job.id);
          act(async () => undefined);
        }}
      />
      <FormDialog
        key={"changes-" + rejected.length}
        title="Request changes"
        submitLabel="Send to the agent"
        isOpen={dialog === "changes"}
        onOpenChange={(open) => !open && setDialog(null)}
        onSubmit={async (values) => {
          // One call: the server checks the note and the gates, takes the rejected hunks out, then starts the agent.
          await agentApi.requestChanges(job.id, values.note ?? "", rejected.map(({ file: path, hunk }) => ({ file: path, hunk })));
          setReviewed({});
          act(async () => undefined);
        }}
      >
        {(errors) => (
          <>
            <p className="text-xs text-fg-muted">
              The agent works again in the same worktree, without secrets: output of earlier test runs is removed first. A test run of the current change no longer counts; run the tests again after review.
            </p>
            <TextField
              name="note"
              label="What should change?"
              multiline
              rows={5}
              autoFocus
              defaultValue={rejected.length ? "I removed these hunks; do not add them back:\n" + rejected.map((item) => `- ${item.file} ${item.header}`).join("\n") + "\n\n" : ""}
              isInvalid={!!errors.note}
              errorMessage={errors.note}
            />
          </>
        )}
      </FormDialog>
      <FormDialog
        title="Commit"
        submitLabel="Commit"
        isOpen={dialog === "commit"}
        onOpenChange={(open) => !open && setDialog(null)}
        onSubmit={async (values) => {
          await agentApi.commit(job.id, values.message ?? "");
          act(async () => undefined);
        }}
      >
        {(errors) => (
          <TextField
            name="message"
            label="Commit message"
            multiline
            rows={4}
            defaultValue={"test: " + job.title.charAt(0).toLowerCase() + job.title.slice(1)}
            isInvalid={!!errors.message}
            errorMessage={errors.message ?? errors.remote}
          />
        )}
      </FormDialog>
      <FormDialog
        title="Open merge request"
        submitLabel="Open merge request"
        isOpen={dialog === "mr"}
        onOpenChange={(open) => !open && setDialog(null)}
        onSubmit={async (values) => {
          await agentApi.mergeRequest(job.id, { title: values.title, description: values.description });
          act(async () => undefined);
        }}
      >
        {(errors) => (
          <>
            <TextField name="title" label="Title" defaultValue={job.title} isInvalid={!!errors.title} errorMessage={errors.title} />
            <TextField
              name="description"
              label="Description"
              multiline
              rows={5}
              defaultValue={`## Summary\n\n${job.output?.summary ?? ""}\n\n## Changes Made\n\n${(job.output?.files ?? []).map((item) => "- `" + item.path + "`").join("\n")}\n\n## Verification\n\n- [x] Test Bench run ${job.verifyRunId ?? ""} passed`}
              description="Test Bench adds a Contributors section naming itself; do not credit AI tools."
              isInvalid={!!errors.description}
              errorMessage={errors.description}
            />
          </>
        )}
      </FormDialog>
    </div>
  );
}
