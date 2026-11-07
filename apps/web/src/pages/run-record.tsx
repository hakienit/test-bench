import { useState, type ReactNode } from "react";
import { Copy } from "lucide-react";
import { Badge, Button, Panel, StatusIcon } from "@test-bench/ui";
import type { Run, ResultStep, RunRecord } from "../api";
import { duration } from "../run-ui";

const NOT_RECORDED = "Not recorded";

/** The short form of a commit; the full one is in the title and behind the copy button. */
const short = (sha: string) => sha.slice(0, 12);

function Commit({ commit }: { commit: { sha: string; dirty: boolean | null } }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <span title={commit.sha} className="font-mono text-[11px]">
        {short(commit.sha)}
      </span>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Copy full commit"
        onPress={() => void navigator.clipboard?.writeText(commit.sha).then(() => setCopied(true))}
      >
        <Copy aria-hidden="true" />
      </Button>
      <span role="status" className="sr-only">
        {copied ? "Copied the full commit." : ""}
      </span>
      {commit.dirty === true && <Badge tone="warning">uncommitted changes</Badge>}
      {commit.dirty === false && <span className="text-fg-muted">no uncommitted changes</span>}
      {commit.dirty === null && <span className="text-fg-muted">uncommitted changes unknown</span>}
    </>
  );
}

/**
 * What the run ran on (TB-052): environment, app version, test commit and requested cases that matched no test.
 * `record` null reads "Not recorded" in every row; a key the server left out (an external account) hides its row.
 */
export function RunRecordPanel({ record }: { record: Run["record"] }) {
  const known: RunRecord | null = record ?? null;
  const rows: Array<[string, ReactNode]> = [];

  if (!known) rows.push(["Environment", NOT_RECORDED]);
  else if (known.environment !== undefined) {
    const env = known.environment;
    rows.push([
      "Environment",
      env === null ? (
        "None"
      ) : (
        <span className="[overflow-wrap:anywhere]">
          <b>{env.name}</b> {"production" in env && env.production && <Badge tone="warning">Production</Badge>}
          {"baseUrl" in env && <span className="block text-fg-muted">{env.baseUrl}</span>}
        </span>
      ),
    ]);
  }

  const version = known?.appVersion;
  if (!known || version !== undefined)
    rows.push([
      "App version",
      version === null || version === undefined ? (
        NOT_RECORDED
      ) : version === "unknown" ? (
        "Unknown: the version URL did not answer in time or with a usable value."
      ) : version === "not-exposed" ? (
        "Not exposed: the environment has no version URL."
      ) : (
        <span className="[overflow-wrap:anywhere]">
          {version.version ?? "no version"}
          {version.commit && <span className="ml-2 font-mono text-[11px] text-fg-muted">commit {version.commit}</span>}
        </span>
      ),
    ]);

  const commit = known?.testCommit;
  if (!known || commit !== undefined)
    rows.push([
      "Test commit",
      commit === null || commit === undefined ? NOT_RECORDED : commit === "unknown" ? "Unknown" : <span className="flex flex-wrap items-center gap-1.5"><Commit commit={commit} /></span>,
    ]);

  if (known?.notFound?.length)
    rows.push([
      "Not found",
      <span key="nf" className="[overflow-wrap:anywhere]">
        <span className="font-mono text-[11px] text-warning-fg">{known.notFound.join(", ")}</span>
        <span className="block text-fg-muted">Requested case keys that matched no test.</span>
      </span>,
    ]);

  return (
    <Panel title="Run record" aside="what it ran on">
      <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-2.5 gap-y-1.5 text-xs">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-fg-muted">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  );
}

/** A result's numbered steps, folded under the row; opens with the keyboard like any disclosure. */
export function StepList({ steps }: { steps: ResultStep[] }) {
  const failed = steps.filter((step) => step.status === "failed").length;
  return (
    <details className="mt-1 text-[11px]">
      <summary className="w-fit cursor-pointer rounded text-fg-muted outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
        Steps ({steps.length}
        {failed ? `, ${failed} failed` : ""})
      </summary>
      <ol className="mt-1 flex flex-col gap-1">
        {steps.map((step) => (
          <li key={step.number} className="flex items-start gap-2">
            <StatusIcon outcome={step.status} label={step.status} />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className="font-mono">{step.number}.</span> {step.title}
              {step.error && <span className="mt-0.5 line-clamp-4 block whitespace-pre-wrap text-danger-fg">{step.error}</span>}
            </span>
            <span className="shrink-0 text-right text-fg-muted tabular-nums">{duration(step.durationMs)}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}
