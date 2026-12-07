import { useState } from "react";
import { Download } from "lucide-react";
import { Button, EmptyState, ErrorBlock, LinkButton, Loading, PageHeader, Panel, Select } from "@test-bench/ui";
import type { ReportKind } from "@test-bench/reports/model";
import { errorMessage, runsApi } from "../api";
import { documentsApi } from "../api-documents";
import { testApi } from "../api-testing";
import { NoProject } from "../components";
import { ExportDialog } from "../export-dialog";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href } from "../router";
import { ago, runTag } from "../run-ui";
import { ReportExport } from "./accessibility";

function download(url: string) {
  Object.assign(document.createElement("a"), { href: url, download: "" }).click();
}

/** Draft 1 Reports & exports: every report Test Bench builds, each exported through the same dialog. */
export function ReportsPage() {
  const { projectId, projects } = useProject();
  const { hosted, user, can } = useMe();
  // Documents and requirement text are internal: an external account neither sees the card nor makes the request.
  const internal = user?.kind !== "external";
  const documents = useResource(() => (projectId && internal ? documentsApi.list(projectId) : Promise.resolve([])), "reports-documents:" + projectId + ":" + internal);
  const runs = useResource(() => (projectId ? runsApi.runs({ projectId, limit: 50 }) : Promise.resolve(null)), "reports-runs:" + projectId);
  const cycles = useResource(() => (projectId ? testApi.cycles(projectId) : Promise.resolve([])), "reports-cycles:" + projectId);
  const finished = (runs.data?.items ?? []).filter((run) => run.status !== "running" && run.status !== "queued");
  const [runId, setRunId] = useState<string | null>(null);
  const [cycleId, setCycleId] = useState<string | null>(null);
  const plans = useResource(() => (projectId ? testApi.plans(projectId) : Promise.resolve([])), "reports-plans:" + projectId);
  const [planId, setPlanId] = useState("none");
  const [open, setOpen] = useState<{ kind: ReportKind; path: string; subject: string; planId?: string } | null>(null);
  if (!projectId)
    return (
      <>
        <PageHeader title="Reports & exports" />
        <NoProject />
      </>
    );
  const project = projects?.find((item) => item.id === projectId)?.name ?? "";
  const run = finished.find((item) => item.id === runId) ?? finished[0];
  const cycle = cycles.data?.find((item) => item.id === cycleId) ?? cycles.data?.[0];
  const plan = plans.data?.find((item) => item.id === planId);
  const exportButton = (kind: ReportKind, path: string, subject: string, title: string, forPlan?: string) => (
    <Button variant="secondary" aria-label={"Export " + title} onPress={() => setOpen({ kind, path, subject, planId: forPlan })}>
      <Download aria-hidden="true" />
      Export…
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Reports & exports"
        description={
          hosted
            ? "Built on this instance from its stored results; nothing is sent outside it. HTML for every report, other formats where they help."
            : "Built on this computer from the stored results; nothing is uploaded. HTML for every report, other formats where they help."
        }
        actions={
          <LinkButton variant="secondary" href={href("history")}>
            Run history ›
          </LinkButton>
        }
      />
      <div className="grid items-start gap-3.5 grid-cols-1 lg:grid-cols-2">
        <Panel title="Test summary report" aside="HTML · PDF">
          <p className="-mt-1 text-xs text-fg-muted">Runs, pass rate per day, suites, modules, failing and flaky cases and manual QC for a date range.</p>
          <div>{exportButton("summary", `/projects/${projectId}/reports/summary`, project, "Test summary report")}</div>
        </Panel>
        <Panel title="Release readiness report" aside="HTML · PDF · DOCX">
          <p className="-mt-1 text-xs text-fg-muted">A GO, CONDITIONAL or NO-GO recommendation from the exit criteria, residual risks and a sign-off table.</p>
          {plans.error && !plans.data ? (
            <ErrorBlock onRetry={plans.reload}>{errorMessage(plans.error)}</ErrorBlock>
          ) : (
            plans.data &&
            plans.data.length > 0 && (
              <Select
                label="Plan"
                help={false}
                description="Adds the plan's baseline and recorded decision to the report."
                items={[{ id: "none", label: "No plan" }, ...plans.data.map((item) => ({ id: item.id, label: item.name }))]}
                selectedKey={plan?.id ?? "none"}
                onSelectionChange={(key) => setPlanId(String(key))}
              />
            )
          )}
          <div>{exportButton("gate", `/projects/${projectId}/reports/gate`, plan ? `${project} · ${plan.name}` : project, "Release readiness report", plan?.id)}</div>
        </Panel>
        <Panel title="Test run report" aside="HTML · PDF · XLSX · CSV · JSON">
          {runs.error ? (
            <ErrorBlock onRetry={runs.reload}>{errorMessage(runs.error)}</ErrorBlock>
          ) : finished.length ? (
            <>
              <Select
                label="Run"
                items={finished.map((item) => ({ id: item.id, label: `${runTag(item.id)} · ${item.label} · ${item.passed}/${item.total} · ${ago(item.createdAt)}` }))}
                selectedKey={run?.id ?? null}
                onSelectionChange={(key) => setRunId(String(key))}
              />
              <div>{run && exportButton("run", `/runs/${run.id}/report`, `${run.label} ${runTag(run.id)}`, "Test run report")}</div>
            </>
          ) : (
            <>{runs.loading ? <Loading /> : <EmptyState>No finished runs yet.</EmptyState>}</>
          )}
        </Panel>
        <Panel title="Manual QC report" aside="HTML · PDF · XLSX · DOCX">
          {cycles.error ? (
            <ErrorBlock onRetry={cycles.reload}>{errorMessage(cycles.error)}</ErrorBlock>
          ) : cycles.data?.length ? (
            <>
              <Select label="Cycle" items={cycles.data.map((item) => ({ id: item.id, label: `${item.name} · ${item.status}` }))} selectedKey={cycle?.id ?? null} onSelectionChange={(key) => setCycleId(String(key))} />
              <div>{cycle && exportButton("cycle", `/cycles/${cycle.id}/report`, cycle.name, "Manual QC report")}</div>
            </>
          ) : (
            <>{cycles.loading ? <Loading /> : <EmptyState>No cycles yet.</EmptyState>}</>
          )}
        </Panel>
        <Panel title="Test specification" aside="HTML · PDF · DOCX · XLSX · CSV · JSON">
          <p className="-mt-1 text-xs text-fg-muted">Every case with owner, requirements and steps. XLSX, CSV and JSON keep the import format, so an export can be edited and imported again.{hosted ? "" : " On a computer, XLSX can also be a workbook with one cycle's results."}</p>
          <div>{exportButton("cases", `/projects/${projectId}/cases/export`, project, "Test specification")}</div>
        </Panel>
        {internal && (
          <Panel title="Requirement coverage" aside="Per document">
            {documents.error ? (
              <ErrorBlock onRetry={documents.reload}>{errorMessage(documents.error)}</ErrorBlock>
            ) : documents.data?.length ? (
              <>
                <p className="-mt-1 text-xs text-fg-muted">Open a document to see which of its requirements have cases and how those cases last ran.</p>
                <ul className="flex flex-col gap-1.5 text-xs">
                  {documents.data.map((item) => (
                    <li key={item.id} className="flex items-baseline justify-between gap-2">
                      <a
                        href={href("documents/" + item.id + "/coverage")}
                        aria-label={"Coverage of " + item.name}
                        className="min-w-0 rounded-sm font-bold break-words text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus"
                      >
                        {item.name}
                      </a>
                      <span className="shrink-0 text-fg-muted tabular-nums">
                        {item.requirementCount} requirement{item.requirementCount === 1 ? "" : "s"}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : documents.loading ? (
              <Loading />
            ) : (
              <EmptyState
                action={
                  can(projectId, "cases.write") ? (
                    <LinkButton variant="secondary" size="sm" href={href("documents")}>
                      Load a document
                    </LinkButton>
                  ) : undefined
                }
              >
                No requirement documents are loaded yet.
              </EmptyState>
            )}
          </Panel>
        )}
        <Panel title="Accessibility conformance report" aside="HTML · PDF · DOCX">
          <p className="-mt-1 text-xs text-fg-muted">The results the team recorded against the project's accessibility target, one row per criterion. Names are left out for external accounts.</p>
          <ReportExport projectId={projectId} />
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
      {open && <ExportDialog key={open.path + (open.planId ?? "")} kind={open.kind} path={open.path} subject={open.subject} planId={open.planId} cycles={open.kind === "cases" ? cycles.data ?? [] : undefined} isOpen onOpenChange={(value) => !value && setOpen(null)} />}
    </>
  );
}
