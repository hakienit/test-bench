import { useEffect, useId, useRef, useState } from "react";
import { Check, Pencil, X } from "lucide-react";
import { withAssumptions } from "@test-bench/core/case-rules";
import { Badge, type BadgeTone, Button, LinkButton, Panel, ScrollArea, SectionLabel } from "@test-bench/ui";
import { ApiError, errorMessage } from "../api";
import { agentApi, type GenerationReport, type Job, type Proposal, type ProposalEdits, TECHNIQUES } from "../api-agent";
import type { CheckOutcome } from "../api-review";
import { LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { href } from "../router";
import { CaseDialog } from "./case-forms";

const OUTCOMES: Record<CheckOutcome | "not-checked", [BadgeTone, string]> = {
  met: ["success", "Met"],
  "not-met": ["danger", "Not met"],
  flag: ["warning", "Flag (heuristic)"],
  "not-applicable": ["neutral", "Not applicable"],
  "not-checked": ["neutral", "Not checked"],
};

const FIELD_LABEL: Record<string, string> = {
  title: "Title",
  objective: "Objective",
  priority: "Priority",
  category: "Category",
  folder: "Module",
  preconditions: "Preconditions",
  testData: "Test data",
  steps: "Steps",
  postconditions: "Postconditions",
};

/** The server's field errors of a case, worded for a person; the proposal stays pending. */
export function decisionFailure(error: unknown, hosted = false): string {
  if (error instanceof ApiError && error.field === "steps" && error.message === "invalid") return "Steps: every step needs an action and an expected result.";
  if (error instanceof ApiError && error.field && FIELD_LABEL[error.field]) return `${FIELD_LABEL[error.field]}: ${errorMessage(error, hosted)}`;
  return errorMessage(error, hosted);
}

const FLAG_LABEL: Record<string, string> = {
  assumption: "assumption",
  "secret-like": "looks like a password or token",
  unsupported: "basis not found in the document",
};

const techniqueLabel = (id: string) => TECHNIQUES.find((item) => item.id === id)?.label ?? id;

const duplicateText = (of: NonNullable<Proposal["duplicateOf"]>) => `duplicate of ${of.caseKey ?? "another draft"} (${of.similarity}%)`;

function List({ title, lines }: { title: string; lines?: string[] }) {
  if (!lines?.length) return null;
  return (
    <>
      <SectionLabel>{title}</SectionLabel>
      <ul className="list-disc pl-4 [overflow-wrap:anywhere]">
        {lines.map((line, at) => (
          <li key={at}>{line}</li>
        ))}
      </ul>
    </>
  );
}

/** Every string here is model-written or document-derived: plain React text, never markup, never a link. */
function Draft({ proposal, mayAccept, disabled, drafts, onAccept, onEdit, onReject }: {
  proposal: Proposal;
  mayAccept: boolean;
  disabled: boolean;
  drafts: Map<string, Proposal>;
  onAccept: () => void;
  onEdit: () => void;
  onReject: () => void;
}) {
  const titleId = useId();
  const twin = proposal.duplicateOf?.proposalId ? drafts.get(proposal.duplicateOf.proposalId) : undefined;
  const jump = () => {
    const row = document.getElementById("proposal-" + twin!.id);
    row?.scrollIntoView?.({ block: "center" });
    row?.focus();
  };
  return (
    <li id={"proposal-" + proposal.id} tabIndex={-1} className="scroll-mt-4 rounded-lg border border-border bg-surface outline-none focus-visible:ring-2 focus-visible:ring-focus">
      <div role="group" aria-labelledby={titleId} className="flex flex-col gap-2 px-3.5 py-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="ai">{techniqueLabel(proposal.technique)}</Badge>
          <h4 id={titleId} className="min-w-0 flex-1 text-[13px] font-extrabold text-heading [overflow-wrap:anywhere]">
            {proposal.title}
          </h4>
        </div>
        {(proposal.flags.length > 0 || proposal.clean) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {proposal.clean && <Badge tone="success">clean</Badge>}
            {proposal.flags.map((flag) =>
              flag !== "duplicate" ? (
                <Badge key={flag} tone="warning">
                  {FLAG_LABEL[flag] ?? flag}
                </Badge>
              ) : twin && proposal.duplicateOf ? (
                <Button key={flag} variant="secondary" size="sm" onPress={jump}>
                  {duplicateText(proposal.duplicateOf)}
                </Button>
              ) : (
                <Badge key={flag} tone="warning">
                  {proposal.duplicateOf ? duplicateText(proposal.duplicateOf) : "duplicate"}
                </Badge>
              ),
            )}
          </div>
        )}
        <p className="text-fg-muted [overflow-wrap:anywhere]">{[proposal.priority, proposal.category].filter(Boolean).join(" · ")}</p>
        {proposal.objective && (
          <>
            <SectionLabel>Objective</SectionLabel>
            <p className="[overflow-wrap:anywhere]">{proposal.objective}</p>
          </>
        )}
        {proposal.basis && (
          <>
            <SectionLabel>Basis (from the document)</SectionLabel>
            <p className="text-fg-muted [overflow-wrap:anywhere]">{proposal.basis}</p>
          </>
        )}
        <List title="Assumptions" lines={proposal.assumptions} />
        <List title="Precondition" lines={proposal.preconditions} />
        <List title="Test data" lines={proposal.testData} />
        <SectionLabel>Steps</SectionLabel>
        <ol>
          {(proposal.steps ?? []).map((step, at) => (
            <li key={at} className="flex items-start gap-2.5 py-1">
              <span aria-hidden="true" className="inline-grid size-5 shrink-0 place-items-center rounded-full bg-surface-muted text-[11px] font-extrabold text-fg-muted">
                {at + 1}
              </span>
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <b>{step.action}</b>
                {step.data && <span className="block text-fg-muted">Data: {step.data}</span>}
                <span className="block text-fg-muted">Expected: {step.expected}</span>
              </span>
            </li>
          ))}
        </ol>
        <List title="Postconditions" lines={proposal.postconditions} />
        {proposal.checks.length > 0 && (
          <>
            <SectionLabel>Checks</SectionLabel>
            <ul className="flex flex-col divide-y divide-border">
              {proposal.checks.map((check) => {
                const [tone, outcome] = OUTCOMES[check.outcome];
                return (
                  <li key={check.id} className="flex flex-col gap-0.5 py-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] text-fg-muted">{check.id}</span>
                      {check.rule !== null && <span className="text-[11px] text-fg-muted">Rule {check.rule}</span>}
                      <b className="min-w-0 [overflow-wrap:anywhere]">{check.title}</b>
                      <Badge tone={tone}>{outcome}</Badge>
                      {check.label && <Badge tone="warning">{check.label}</Badge>}
                    </div>
                    {check.hint !== check.title && <p className="text-fg-muted [overflow-wrap:anywhere]">{check.hint}</p>}
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          {mayAccept && (
            <>
              <Button size="sm" isDisabled={disabled} onPress={onAccept}>
                <Check aria-hidden="true" />
                Accept
              </Button>
              <Button size="sm" variant="secondary" isDisabled={disabled} onPress={onEdit}>
                <Pencil aria-hidden="true" />
                Edit and accept
              </Button>
            </>
          )}
          <Button size="sm" variant="danger-outline" isDisabled={disabled} onPress={onReject}>
            <X aria-hidden="true" />
            Reject
          </Button>
        </div>
      </div>
    </li>
  );
}

/** One line for a draft somebody already decided: its content was dropped on purpose. */
function Decided({ proposal }: { proposal: Proposal }) {
  return (
    <li className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
      <Badge tone={proposal.status === "accepted" ? "success" : "neutral"}>{proposal.status === "accepted" ? "Accepted" : "Rejected"}</Badge>
      {techniqueLabel(proposal.technique)}
      {proposal.status === "accepted" &&
        (proposal.caseKey ? (
          <>
            as{" "}
            <a href={href("cases", { case: proposal.caseKey })} className="font-mono font-bold text-accent-fg underline">
              {proposal.caseKey}
            </a>
          </>
        ) : (
          "(the case was deleted)"
        ))}
    </li>
  );
}

/** The review queue of a document job (TB-058c): decisions one at a time, grouped by requirement. */
export function ProposalQueue({ job, onDecided }: { job: Pick<Job, "id" | "projectId" | "status" | "output">; onDecided: () => void }) {
  const { can, hosted } = useMe();
  const mayAccept = can(job.projectId, "cases.write");
  const proposals = useResource(() => agentApi.proposals(job.projectId, { jobId: job.id }), `proposals:${job.id}:${job.status}:${job.output?.kept ?? 0}`);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [editing, setEditing] = useState<Proposal | null>(null);
  const all = proposals.data ?? [];
  const pending = all.filter((item) => item.status === "pending");
  const clean = pending.filter((item) => item.clean);
  const drafts = new Map(pending.map((item) => [item.id, item]));
  const groups = [...all.reduce((map, item) => map.set(item.requirementKey, [...(map.get(item.requirementKey) ?? []), item]), new Map<string, Proposal[]>())];

  const refresh = () => (proposals.reload(), onDecided());
  // The list reloads after a failure too: "already-decided" means it is stale.
  const decide = async (work: () => Promise<string>) => {
    setBusy(true);
    setFailure(undefined);
    try {
      setResult(await work());
    } catch (error) {
      setResult(undefined);
      setFailure(decisionFailure(error, hosted));
    } finally {
      setBusy(false);
    }
    refresh();
  };

  const acceptClean = () =>
    decide(async () => {
      const titles = new Map(all.map((item) => [item.id, item.title ?? item.requirementKey]));
      const outcome = await agentApi.acceptClean(job.projectId, job.id);
      const failed = outcome.failed.map((item) => `${titles.get(item.id) ?? item.id} (${decisionFailure(new ApiError(0, item.error, item.field), hosted)})`);
      return (
        `Created ${outcome.created.length} case${outcome.created.length === 1 ? "" : "s"}` +
        (outcome.created.length ? ": " + outcome.created.join(", ") : "") +
        `. Skipped ${outcome.skipped}.` +
        (failed.length ? ` Failed: ${failed.join("; ")}.` : "")
      );
    });

  return (
    <Panel
      title={`Review queue · ${pending.length} waiting`}
      help={helpText("queue.drafts")}
      aside={
        mayAccept && (
          <Button size="sm" isDisabled={busy || !clean.length} onPress={acceptClean}>
            <Check aria-hidden="true" />
            {`Accept all clean (${clean.length})`}
          </Button>
        )
      }
    >
      <div role="status" aria-live="polite" className="min-h-5 text-xs">
        {result}
      </div>
      <div className="min-h-5 text-xs text-danger-fg" role={failure ? "alert" : undefined}>
        {failure}
      </div>
      {!mayAccept && <p className="text-xs text-fg-muted">Your role can reject drafts but not create cases. Ask a lead to accept them.</p>}
      <LoadState
        loading={proposals.loading}
        error={proposals.error}
        empty={!all.length}
        onRetry={proposals.reload}
        emptyText={job.status === "running" ? "Drafts appear here as the agent finishes each call." : "No drafts in this job."}
      >
        <div className="flex flex-col gap-4">
          {groups.map(([key, items]) => (
            <section key={key} aria-label={`Requirement ${key}`} className="flex flex-col gap-2">
              <h3 className="text-xs font-bold text-heading [overflow-wrap:anywhere]">
                <span className="font-mono">{key}</span>
                {items[0]!.anchor ? " " + items[0]!.anchor : ""}
              </h3>
              <ul className="flex flex-col gap-2">
                {items.map((item) =>
                  item.status === "pending" ? (
                    <Draft
                      key={item.id}
                      proposal={item}
                      mayAccept={mayAccept}
                      disabled={busy}
                      drafts={drafts}
                      onAccept={() => decide(async () => `Accepted as ${(await agentApi.acceptProposal(item.id)).key}.`)}
                      onEdit={() => setEditing(item)}
                      onReject={() => decide(async () => (await agentApi.rejectProposal(item.id), "Rejected."))}
                    />
                  ) : (
                    <Decided key={item.id} proposal={item} />
                  ),
                )}
              </ul>
            </section>
          ))}
        </div>
      </LoadState>
      <CaseDialog
        key={editing?.id ?? "none"}
        projectId={job.projectId}
        value={editing ? "new" : null}
        draft={editing ? { title: editing.title, objective: editing.objective, priority: editing.priority, category: editing.category, folder: editing.folder, preconditions: withAssumptions(editing.preconditions ?? [], editing.assumptions ?? []), testData: editing.testData, steps: editing.steps, postconditions: editing.postconditions } : undefined}
        onSave={async (input) => {
          const { title, objective, priority, category, folder, preconditions, testData, steps, postconditions } = input as ProposalEdits;
          // An empty folder would replace the server's default (the document's name).
          try {
            const created = await agentApi.acceptProposal(editing!.id, { title, objective, priority, category, ...(folder ? { folder } : {}), preconditions, testData, steps, postconditions });
            setResult(`Accepted as ${created.key}.`);
            setFailure(undefined);
          } catch (error) {
            // The dialog shows the error; the list may be stale when somebody decided first.
            if (error instanceof ApiError && error.message === "already-decided") refresh();
            throw error;
          }
        }}
        onClose={() => setEditing(null)}
        onSaved={refresh}
      />
    </Panel>
  );
}

const RULE_KIND = { computed: "computed", "computed-and-heuristic": "computed and heuristic", heuristic: "heuristic", person: "a person checks" } as const;

/** The rules report of a document job: how many drafts meet every computed rule, rule by rule, with the two downloads. */
export function RulesReport({ job, round }: { job: Pick<Job, "id" | "status" | "output">; round: number }) {
  const report = useResource(() => agentApi.report(job.id), `report:${job.id}:${job.status}:${job.output?.kept ?? 0}:${round}`);
  const data = report.data;
  return (
    <Panel title="Rules report" help={false} aside={<ReportLinks id={job.id} />}>
      <LoadState loading={report.loading} error={report.error} empty={!data?.rows.length} onRetry={report.reload} emptyText="No drafts to report on yet.">
        {data && <Report report={data} />}
      </LoadState>
    </Panel>
  );
}

function ReportLinks({ id }: { id: string }) {
  return (
    <span className="flex gap-2">
      <LinkButton size="sm" variant="secondary" href={agentApi.reportUrl(id, "csv")} download>
        Download CSV
      </LinkButton>
      <LinkButton size="sm" variant="secondary" href={agentApi.reportUrl(id, "json")} download>
        Download JSON
      </LinkButton>
    </span>
  );
}

function Report({ report }: { report: GenerationReport }) {
  const { summary } = report;
  const table = useRef<HTMLTableElement>(null);
  const [wide, setWide] = useState(false);
  // The scroll region is the table's parent (ScrollArea).
  useEffect(() => {
    const box = table.current?.parentElement;
    if (!box || typeof ResizeObserver === "undefined") return;
    const measure = () => setWide(box.scrollWidth > box.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(table.current!);
    return () => observer.disconnect();
  }, [report.rows.length, report.rules.length]);
  return (
    <div className="flex flex-col gap-3 text-xs">
      <p className="font-bold text-heading">{summary.text}</p>
      <p className="text-fg-muted tabular-nums">
        {summary.pending} waiting · {summary.accepted} accepted · {summary.rejected} rejected
      </p>
      {wide && <p className="text-fg-muted">The table is wider than the screen: scroll sideways to see the rest.</p>}
      <ScrollArea label="Rules report">
        <table ref={table} aria-label="Rules report" className="w-full min-w-[56rem] border-separate border-spacing-0">
          <thead>
            <tr className="text-left text-fg-muted">
              <th scope="col" className="border-b border-border px-2 py-1.5 font-bold">
                Draft
              </th>
              {report.rules.map((rule) => (
                <th key={rule.rule} scope="col" className="border-b border-border px-2 py-1.5 font-bold whitespace-nowrap">
                  Rule {rule.rule}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {report.rows.map((row) => (
              <tr key={row.proposalId} className="align-top">
                <th scope="row" className="max-w-64 border-b border-border px-2 py-1.5 text-left font-normal [overflow-wrap:anywhere]">
                  <span className="font-mono text-[11px]">{row.caseKey ?? row.requirementKey}</span> {row.title}
                  <span className="block text-fg-muted">{row.status === "accepted" ? "Accepted" : "Waiting"}</span>
                </th>
                {row.results.map((result) => {
                  const [tone, outcome] = OUTCOMES[result.outcome];
                  return (
                    <td key={result.rule} className="border-b border-border px-2 py-1.5">
                      <Badge tone={tone}>{outcome}</Badge>
                      {result.label && <span className="ml-1 text-warning-fg">{result.label}</span>}
                      {(result.outcome === "not-met" || result.outcome === "flag") && <span className="block text-fg-muted [overflow-wrap:anywhere]">{result.hint}</span>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
      <details>
        <summary className="cursor-pointer font-bold text-heading">The rules</summary>
        <ol className="mt-1.5 flex flex-col gap-1">
          {report.rules.map((rule) => (
            <li key={rule.rule}>
              <b>Rule {rule.rule}</b> ({RULE_KIND[rule.kind]}): {rule.text}
            </li>
          ))}
        </ol>
      </details>
      <details>
        <summary className="cursor-pointer font-bold text-heading">Mapping to ISO/IEC/IEEE 29119-3</summary>
        <p className="mt-1.5 text-fg-muted">{report.mappingNote}</p>
        <table aria-label="29119-3 mapping" className="mt-1.5 w-full max-w-xl border-separate border-spacing-0">
          <thead>
            <tr className="text-left text-fg-muted">
              <th scope="col" className="border-b border-border px-2 py-1.5 font-bold">
                ISO/IEC/IEEE 29119-3 information item
              </th>
              <th scope="col" className="border-b border-border px-2 py-1.5 font-bold">
                Test Bench field (mapped to)
              </th>
            </tr>
          </thead>
          <tbody>
            {report.mapping.map((entry) => (
              <tr key={entry.item}>
                <td className="border-b border-border px-2 py-1.5">{entry.item}</td>
                <td className="border-b border-border px-2 py-1.5">{entry.field}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
