import { useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Badge, Button, EmptyState, ErrorBlock, Loading, SectionLabel } from "@test-bench/ui";
import { errorMessage } from "../api";
import { evidenceApi } from "../api-evidence";
import type { Step } from "../api-testing";
import { formatTime } from "../components";
import { EvidencePreview, Origin, PAGE, SOURCES, usePagedEvidence } from "../evidence-preview";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { formatSize } from "./run-evidence";

/** `step` is the route's filter: a step number, `none` (whole test), `extra`, or nothing for all evidence. */
function Files({ projectId, caseId, step, empty }: { projectId: string; caseId: string; step?: string; empty: string }) {
  const { hosted } = useMe();
  const list = usePagedEvidence((offset) => evidenceApi.caseArtifacts(caseId, { step, limit: PAGE, offset }), `case-evidence:${projectId}:${caseId}:${step ?? "all"}`);
  const [open, setOpen] = useState<number | null>(null);
  if (list.error) return <ErrorBlock onRetry={list.reload}>{errorMessage(list.error, hosted)}</ErrorBlock>;
  if (list.loading) return <Loading />;
  if (!list.items.length) return <EmptyState>{empty}</EmptyState>;
  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col">
        {list.items.map((item, index) => (
          <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border py-1.5 first:border-t-0">
            <button
              type="button"
              onClick={() => setOpen(index)}
              className="flex min-w-0 flex-1 basis-48 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              <Badge>{item.kind}</Badge>
              <span className="min-w-0 truncate font-mono text-[11px]" title={item.name}>
                {item.name}
              </span>
            </button>
            <span className="text-fg-muted tabular-nums">{formatSize(item.size)}</span>
            <Badge>{SOURCES[item.source]}</Badge>
            <Origin item={item} />
            <span className="text-fg-muted">{formatTime(item.createdAt)}</span>
            <span className="text-fg-muted">Attempt {item.attempt ?? "not recorded"}</span>
            {item.failed && <Badge tone="danger">failed</Badge>}
          </li>
        ))}
      </ul>
      {list.moreError !== undefined && (
        <p role="alert" className="text-danger-fg">
          {errorMessage(list.moreError, hosted)}
        </p>
      )}
      {list.items.length < list.total && (
        <div>
          <Button variant="secondary" size="sm" isDisabled={list.loadingMore} onPress={list.loadMore}>
            {list.loadingMore ? "Loading…" : `Load more (${list.total - list.items.length} left)`}
          </Button>
        </div>
      )}
      <EvidencePreview items={list.items} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />
    </div>
  );
}

/** One row that loads its files when it is opened. */
function Section({ title, ...files }: { title: string; projectId: string; caseId: string; step: string; empty: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="rounded-lg border border-border">
      <Button variant="ghost" className="w-full justify-start text-left" aria-expanded={open} aria-controls={id} onPress={() => setOpen(!open)}>
        <ChevronRight aria-hidden="true" className={open ? "rotate-90" : undefined} />
        <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
      </Button>
      <div id={id} hidden={!open} className="px-3 pb-2">
        {open && <Files {...files} />}
      </div>
    </li>
  );
}

/** The Evidence tab of a saved case (TB-059b): by step of the current version, then everything newest first. */
export function CaseEvidenceTab({ projectId, caseId, steps }: { projectId: string; caseId: string; steps: Step[] }) {
  // A step the case does not have only shows when some file carries one.
  const extra = useResource(() => evidenceApi.caseArtifacts(caseId, { step: "extra", limit: 1 }), `case-evidence-extra:${projectId}:${caseId}`);
  const common = { projectId, caseId };
  return (
    <div className="flex flex-col gap-3 text-xs text-fg">
      <SectionLabel>By step</SectionLabel>
      <ul className="flex flex-col gap-1.5">
        {steps.map((step) => (
          <Section key={step.number} {...common} title={`Step ${step.number}: ${step.action}`} step={String(step.number)} empty="No evidence for this step." />
        ))}
        <Section {...common} title="Whole test" step="none" empty="No evidence for the whole test." />
        {(extra.data?.total ?? 0) > 0 && <Section {...common} title="Extra step" step="extra" empty="No evidence for steps this case does not have." />}
      </ul>
      <SectionLabel>All evidence</SectionLabel>
      <Files {...common} empty="No evidence yet for this case. Run it, or attach files in a manual cycle, and it shows here." />
    </div>
  );
}
