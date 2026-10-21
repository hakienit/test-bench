import { useState } from "react";
import { Download } from "lucide-react";
import { Button, PageHeader, Panel, Select } from "@test-bench/ui";
import type { ReportKind } from "@test-bench/reports/model";
import { runsApi } from "../api";
import { testApi } from "../api-testing";
import { ExportDialog } from "../export-dialog";
import { useResource } from "../hooks";
import { useProject } from "../project-context";
import { href } from "../router";
import { ago, runTag } from "../run-ui";

function download(url: string) {
  Object.assign(document.createElement("a"), { href: url, download: "" }).click();
}

/** Draft 1 Reports & exports: every report Test Bench builds, each exported through the same dialog. */
export function ReportsPage() {
  const { projectId, projects } = useProject();
  const runs = useResource(() => (projectId ? runsApi.runs({ projectId, limit: 50 }) : Promise.resolve(null)), "reports-runs:" + projectId);
  const cycles = useResource(() => (projectId ? testApi.cycles(projectId) : Promise.resolve([])), "reports-cycles:" + projectId);
  const finished = (runs.data?.items ?? []).filter((run) => run.status !== "running" && run.status !== "queued");
  const [runId, setRunId] = useState<string | null>(null);
  const [cycleId, setCycleId] = useState<string | null>(null);
  const [open, setOpen] = useState<{ kind: ReportKind; path: string; subject: string } | null>(null);
  if (!projectId) return <PageHeader title="Reports & exports" />;
  const project = projects?.find((item) => item.id === projectId)?.name ?? "";
  const run = finished.find((item) => item.id === runId) ?? finished[0];
  const cycle = cycles.data?.find((item) => item.id === cycleId) ?? cycles.data?.[0];
  const exportButton = (kind: ReportKind, path: string, subject: string, disabled = false) => (
    <Button variant="secondary" isDisabled={disabled} onPress={() => setOpen({ kind, path, subject })}>
      <Download aria-hidden="true" />
      Export…
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Reports & exports"
        description="Built on this computer from the stored results; nothing is uploaded. HTML for every report, other formats where they help."
        actions={
          <a
            href={href("history")}
            className="inline-flex h-8 items-center rounded-lg border border-border-strong bg-surface px-3 text-xs font-bold text-fg outline-none hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-focus"
          >
            Run history ›
          </a>
        }
      />
      <div className="grid items-start gap-3.5 lg:grid-cols-2">
        <Panel title="Test summary report" aside="HTML · PDF">
          <p className="-mt-1 text-xs text-fg-muted">Runs, pass rate per day, suites, modules, failing and flaky cases and manual QC for a date range.</p>
          <div>{exportButton("summary", `/projects/${projectId}/reports/summary`, project)}</div>
        </Panel>
        <Panel title="Release readiness report" aside="HTML · PDF · DOCX">
          <p className="-mt-1 text-xs text-fg-muted">A GO, CONDITIONAL or NO-GO recommendation from the exit criteria, residual risks and a sign-off table.</p>
          <div>{exportButton("gate", `/projects/${projectId}/reports/gate`, project)}</div>
        </Panel>
        <Panel title="Test run report" aside="HTML · PDF · XLSX · CSV · JSON">
          {finished.length ? (
            <>
              <Select
                label="Run"
                items={finished.map((item) => ({ id: item.id, label: `${runTag(item.id)} · ${item.label} · ${item.passed}/${item.total} · ${ago(item.createdAt)}` }))}
                selectedKey={run?.id ?? null}
                onSelectionChange={(key) => setRunId(String(key))}
              />
              <div>{run && exportButton("run", `/runs/${run.id}/report`, `${run.label} ${runTag(run.id)}`)}</div>
            </>
          ) : (
            <p className="text-xs text-fg-muted">{runs.loading ? "Loading…" : "No finished runs yet."}</p>
          )}
        </Panel>
        <Panel title="Manual QC report" aside="HTML · PDF · XLSX · DOCX">
          {cycles.data?.length ? (
            <>
              <Select label="Cycle" items={cycles.data.map((item) => ({ id: item.id, label: `${item.name} · ${item.status}` }))} selectedKey={cycle?.id ?? null} onSelectionChange={(key) => setCycleId(String(key))} />
              <div>{cycle && exportButton("cycle", `/cycles/${cycle.id}/report`, cycle.name)}</div>
            </>
          ) : (
            <p className="text-xs text-fg-muted">{cycles.loading ? "Loading…" : "No cycles yet."}</p>
          )}
        </Panel>
        <Panel title="Test specification" aside="HTML · PDF · DOCX · XLSX · CSV · JSON">
          <p className="-mt-1 text-xs text-fg-muted">Every case with owner, requirements and steps. XLSX, CSV and JSON keep the import format, so an export can be edited and imported again.</p>
          <div>{exportButton("cases", `/projects/${projectId}/cases/export`, project)}</div>
        </Panel>
        <Panel title="Empty import templates" aside="XLSX · CSV · JSON">
          <p className="-mt-1 text-xs text-fg-muted">Start an import from one of these.</p>
          <div className="flex flex-wrap gap-1.5">
            {["xlsx", "csv", "json"].map((format) => (
              <Button key={format} size="sm" variant="secondary" aria-label={`Empty template as ${format.toUpperCase()}`} onPress={() => download(testApi.templateUrl(format))}>
                {format.toUpperCase()}
              </Button>
            ))}
          </div>
        </Panel>
      </div>
      {open && <ExportDialog key={open.path} kind={open.kind} path={open.path} subject={open.subject} isOpen onOpenChange={(value) => !value && setOpen(null)} />}
    </>
  );
}
