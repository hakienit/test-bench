import { type CSSProperties, useState } from "react";
import { Download } from "lucide-react";
import { Badge, Button, Menu, MenuItem, MenuTrigger, PageHeader, Panel, ScrollArea, SegmentedControl, Select, TextField } from "@test-bench/ui";
import { api, type Run, runsApi } from "../api";
import type { Defect, Quarantine } from "../api-testing";
import { LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useProject } from "../project-context";
import { href, type Location, navigate } from "../router";
import type { ReportKind } from "@test-bench/reports/model";
import { ExportDialog } from "../export-dialog";
import { CodeNotes, duration, runTag, StatusBadge } from "../run-ui";
import { CaseActions, CaseMarks, caseKey, DefectDialog, type DefectSource, QuarantineDialog } from "./case-actions";

const PAGE = 50;
/** Local calendar day, so a run at 01:00 counts on the day the tester saw it. */
const day = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const addDays = (value: string, days: number) => {
  const date = new Date(value + "T00:00:00");
  date.setDate(date.getDate() + days);
  return day(date);
};
/** Start of a local day as the UTC timestamp the server compares with. */
const startOf = (value: string) => new Date(value + "T00:00:00").toISOString();

/** Pass rate per day from the runs in range; flaky-heavy days amber, below 80% red (Draft 1). */
export function dailyRates(runs: Run[]) {
  const days = new Map<string, { passed: number; total: number; flaky: number; runs: number }>();
  for (const run of runs) {
    if (!run.total || (run.status !== "passed" && run.status !== "failed")) continue;
    const key = day(new Date(run.createdAt));
    const entry = days.get(key) ?? { passed: 0, total: 0, flaky: 0, runs: 0 };
    entry.passed += run.passed;
    entry.total += run.total;
    entry.flaky += run.flaky;
    entry.runs += 1;
    days.set(key, entry);
  }
  return [...days]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, entry]) => ({ date, ...entry, rate: entry.passed / entry.total, tone: entry.passed / entry.total < 0.8 ? "failed" : entry.flaky > 3 ? "flaky" : "passed" }));
}

export function csv(runs: Run[]) {
  // A spreadsheet runs cells that start with = + - @ (or a tab or CR before them) as formulas; an apostrophe keeps them text.
  const cell = (raw: string | number) => {
    const value = typeof raw === "string" && /^[\t\r ]*[=+\-@]/.test(raw) ? "'" + raw : String(raw);
    return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  };
  return [
    ["Run", "Suite", "Environment", "Status", "Started", "Total", "Passed", "Failed", "Flaky", "Skipped", "Duration ms"],
    ...runs.map((run) => [run.id, run.label, run.record?.environment?.name ?? "", run.status, run.createdAt, run.total, run.passed, run.failed, run.flaky, run.skipped, run.durationMs]),
  ]
    .map((row) => row.map(cell).join(","))
    .join("\n");
}

function download(url: string, name?: string) {
  Object.assign(document.createElement("a"), { href: url, download: name ?? "" }).click();
}

/** Opens the chart scrolled to the latest day; a stable function, so it runs on mount only and never resets the reader's scroll. */
const toLatest = (element: HTMLElement | null) => {
  const box = element?.parentElement;
  if (box) box.scrollLeft = box.scrollWidth;
};

/** Draft 1 frame (h): finished runs in a date range, the daily pass rate and one run's report. */
export function HistoryPage({ location }: { location: Location }) {
  const { projectId } = useProject();
  if (!projectId)
    return (
      <>
        <PageHeader title="Run history" />
        <NoProject />
      </>
    );
  return <History projectId={projectId} location={location} />;
}

function History({ projectId, location }: { projectId: string; location: Location }) {
  const query = location.query;
  const today = day(new Date());
  const from = query.get("from") ?? addDays(today, -18);
  const to = query.get("to") ?? today;
  const status = query.get("status") ?? "all";
  const suiteId = query.get("suite") ?? "all";
  // The URL is untrusted: anything but an environment ID or "none" counts as no filter, so the server never answers 400.
  const rawEnvironment = query.get("environment") ?? "";
  const environmentId = rawEnvironment === "none" || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawEnvironment) ? rawEnvironment : "all";
  const set = (updates: Record<string, string | undefined>) => navigate("history", { ...Object.fromEntries(query), ...updates });
  const [offset, setOffset] = useState(0);
  const [mode, setMode] = useState("percent");
  const [selected, setSelected] = useState<string | null>(null);
  const [exporting, setExporting] = useState<{ kind: ReportKind; path: string; subject: string } | null>(null);
  const filters = { projectId, suiteId: suiteId === "all" ? undefined : suiteId, environmentId: environmentId === "all" ? undefined : environmentId, from: startOf(from), to: startOf(addDays(to, 1)) };
  const runs = useResource(() => runsApi.runs({ ...filters, status: status === "all" ? undefined : status, limit: PAGE, offset }), JSON.stringify([filters, status, offset]));
  // shortcut: the trend reads at most 200 runs in range; add a server aggregate if ranges grow past that.
  const trend = useResource(() => runsApi.runs({ ...filters, limit: 200 }), JSON.stringify(filters) + "trend");
  const suites = useResource(() => runsApi.suites(projectId), projectId);
  const environments = useResource(() => api.environments(projectId), projectId + ":environments");
  const environmentItems = [
    { id: "all", label: "All environments" },
    ...(environments.data ?? []).map((environment) => ({ id: environment.id, label: environment.name })),
    { id: "none", label: "No environment" },
  ];
  // A deleted environment's runs still match its ID, so a link to it keeps working and shows a placeholder.
  if (environmentId !== "all" && !environmentItems.some((item) => item.id === environmentId) && environments.data) environmentItems.push({ id: environmentId, label: "Deleted environment" });
  const items = runs.data?.items ?? [];
  const total = runs.data?.total ?? 0;
  const run = items.find((item) => item.id === selected) ?? items.find((item) => item.status === "failed" || item.status === "passed");
  const known = new Map(dailyRates(trend.data?.items ?? []).map((rate) => [rate.date, rate]));
  // One slot per day in range (at most the last 31), so a single day does not fill the chart.
  const slots: string[] = [];
  for (let date = to; date >= from && slots.length < 31; date = addDays(date, -1)) slots.unshift(date);
  const rates = slots.map((date) => known.get(date) ?? { date, passed: 0, total: 0, flaky: 0, runs: 0, rate: 0, tone: "none" });
  const max = Math.max(1, ...rates.map((rate) => rate.total));

  return (
    <>
      <PageHeader
        title="Run history"
        description={`Finished runs, ${from} – ${to}`}
        actions={
          <MenuTrigger>
            <Button>
              <Download aria-hidden="true" />
              Export
            </Button>
            <Menu
              aria-label="Export"
              onAction={(key) => {
                const value = String(key);
                if (value === "csv") download(URL.createObjectURL(new Blob([csv(trend.data?.items ?? [])], { type: "text/csv" })), `runs-${from}-${to}.csv`);
                else if (value === "run" && run) setExporting({ kind: "run", path: `/runs/${run.id}/report`, subject: `${run.label} ${runTag(run.id)}` });
                else setExporting({ kind: value as ReportKind, path: `/projects/${projectId}/reports/${value}`, subject: `${from} – ${to}` });
              }}
            >
              <MenuItem id="summary">Test summary report…</MenuItem>
              <MenuItem id="gate">Release readiness report…</MenuItem>
              {run && <MenuItem id="run">Run report · {runTag(run.id)}…</MenuItem>}
              <MenuItem id="csv">CSV · runs in this filter</MenuItem>
            </Menu>
          </MenuTrigger>
        }
      />
      <div className="flex flex-wrap items-end gap-2.5">
        <TextField label="From" type="date" className="w-40 max-w-full" value={from} onChange={(value) => value && (setOffset(0), set({ from: value }))} />
        <TextField label="To" type="date" className="w-40 max-w-full" value={to} onChange={(value) => value && (setOffset(0), set({ to: value }))} />
        <Select
          label="Suite"
          className="w-48 max-w-full"
          items={[{ id: "all", label: "All suites" }, ...(suites.data ?? []).map((suite) => ({ id: suite.id, label: suite.name }))]}
          selectedKey={suiteId}
          onSelectionChange={(key) => (setOffset(0), set({ suite: key === "all" ? undefined : String(key) }))}
        />
        <Select
          label="Environment"
          help={helpText("history.environment")}
          className="w-48 max-w-full"
          items={environmentItems}
          selectedKey={environmentId}
          onSelectionChange={(key) => (setOffset(0), set({ environment: key === "all" ? undefined : String(key) }))}
        />
        <SegmentedControl
          label="Status"
          value={status}
          onChange={(id) => (setOffset(0), set({ status: id === "all" ? undefined : id }))}
          items={[
            { id: "all", label: "All" },
            { id: "failed", label: "Failed" },
            { id: "flaky", label: "Flaky" },
            { id: "passed", label: "Passed" },
          ]}
        />
      </div>

      <div className="grid grid-cols-1 items-start gap-3.5 xl:grid-cols-[minmax(0,1fr)_300px]">
        <Panel padding="none">
          <LoadState
            loading={runs.loading}
            error={runs.error}
            onRetry={runs.reload}
            inset
            empty={!items.length}
            emptyText={suiteId !== "all" || environmentId !== "all" || status !== "all" ? "No runs match these filters." : "No runs in this date range."}
            emptyAction={
              <Button variant="secondary" size="sm" onPress={() => (setOffset(0), set({ from: addDays(today, -90), to: today }))}>
                Widen to 90 days
              </Button>
            }
          >
            <ScrollArea label="Finished runs">
              <table aria-label="Finished runs" className="w-full text-xs">
                <thead>
                  <tr className="text-left text-fg-muted">
                    {["Run", "Suite", "Environment", "Started", "Status", "Cases", "Duration", "Report"].map((label) => (
                      <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    // Focus inside the row (its link or button) picks it for the report panel, like a click.
                    <tr key={item.id} onClick={() => setSelected(item.id)} onFocus={() => setSelected(item.id)} className={item.id === run?.id ? "bg-accent-subtle" : "hover:bg-surface-muted"}>
                      <td className="border-b border-border px-2.5 py-2 font-mono text-[11px]">
                        <a href={href("runs/" + item.id)} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
                          {runTag(item.id)}
                        </a>
                      </td>
                      <td className="border-b border-border px-2.5 py-2 font-semibold">{item.label}</td>
                      <td className="max-w-40 truncate border-b border-border px-2.5 py-2 text-fg-muted" title={item.record?.environment?.name}>
                        {item.record?.environment?.name ?? "—"}
                      </td>
                      <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">
                        {new Date(item.createdAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                      </td>
                      <td className="border-b border-border px-2.5 py-2">
                        <span className="flex flex-wrap gap-1">
                          <StatusBadge status={item.status} />
                          {item.failed > 0 && <Badge tone="danger">{item.failed} failed</Badge>}
                          {item.flaky > 0 && <Badge tone="warning">{item.flaky} flaky</Badge>}
                        </span>
                        <CodeNotes code={item.code} />
                      </td>
                      <td className="border-b border-border px-2.5 py-2 tabular-nums">{item.total ? `${item.passed}/${item.total}` : "—"}</td>
                      <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{item.durationMs ? duration(item.durationMs) : "—"}</td>
                      <td className="border-b border-border px-2.5 py-1.5">
                        {item.status !== "running" && item.status !== "queued" ? (
                          <Button size="sm" variant="secondary" aria-label={`Export report of run ${runTag(item.id)}`} onPress={() => setExporting({ kind: "run", path: `/runs/${item.id}/report`, subject: `${item.label} ${runTag(item.id)}` })}>
                            Export
                          </Button>
                        ) : (
                          <span className="text-fg-muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollArea>
          </LoadState>
          {total > PAGE && (
            <div className="flex items-center gap-3 px-4 py-2.5 text-xs text-fg-muted">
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

        <div className="flex flex-col gap-3">
          <Panel
            title="Pass rate per day"
            aside={
              <SegmentedControl
                label="Show"
                value={mode}
                onChange={setMode}
                items={[
                  { id: "percent", label: "%" },
                  { id: "count", label: "count" },
                ]}
              />
            }
          >
            <LoadState loading={trend.loading} error={trend.error} onRetry={trend.reload} empty={!known.size} emptyText="No finished runs with results in this range.">
              <ScrollArea label="Pass rate per day">
                {/* Phone only: a slot is a 24 px bar and a 4 px gap, so 31 days scroll inside the chart. From sm up the bars share the width. */}
                <div ref={toLatest} style={{ "--days": rates.length } as CSSProperties} className="max-sm:min-w-[calc(var(--days)*1.75rem)] sm:px-2">
                  <ul aria-label="Pass rate per day" className="flex h-[120px] items-end gap-1 border-b border-border-strong sm:gap-px">
                    {rates.map((rate) => {
                      const height = mode === "percent" ? rate.rate : rate.total / max;
                      if (!rate.total)
                        return (
                          <li key={rate.date} className="h-full min-w-0 flex-1 max-sm:min-w-6">
                            <span className="sr-only">{rate.date}: no runs</span>
                          </li>
                        );
                      return (
                        <li key={rate.date} className="h-full min-w-0 flex-1 max-sm:min-w-6">
                        <button
                          type="button"
                          aria-label={`${rate.date}: ${Math.round(rate.rate * 100)}% passed, ${rate.passed} of ${rate.total} cases, ${rate.flaky} flaky. Show this day.`}
                          title={`${rate.date} · ${Math.round(rate.rate * 100)}% · ${rate.passed}/${rate.total}`}
                          onClick={() => (setOffset(0), set({ from: rate.date, to: rate.date }))}
                          className="flex h-full w-full items-end rounded-t outline-none focus-visible:ring-2 focus-visible:ring-focus"
                        >
                          <svg aria-hidden="true" className="h-full w-full" preserveAspectRatio="none" viewBox="0 0 10 100">
                            <rect
                              className={rate.tone === "failed" ? "fill-danger-fg" : rate.tone === "flaky" ? "fill-warning" : "fill-success"}
                              x="0"
                              y={100 - Math.max(2, height * 100)}
                              width="10"
                              height={Math.max(2, height * 100)}
                              rx="1"
                            />
                          </svg>
                        </button>
                        </li>
                      );
                    })}
                  </ul>
                  <div aria-hidden="true" className="flex gap-1 pt-1 text-[10px] text-fg-muted sm:gap-px">
                    {rates.map((rate, index) => (
                      <span key={rate.date} className="min-w-0 flex-1 text-center whitespace-nowrap max-sm:min-w-6">
                        {/* Phone: every day. From sm up: about ten labels, always the last day. */}
                        <span className="sm:hidden">{rate.date.slice(8)}</span>
                        <span className="max-sm:hidden">{index === rates.length - 1 || (rates.length - 1 - index) % Math.ceil(rates.length / 10) === 0 ? rate.date.slice(8) : ""}</span>
                      </span>
                    ))}
                  </div>
                </div>
              </ScrollArea>
              <p className="text-[11px] text-fg-muted">Amber: more than 3 flaky cases. Red: below 80%. Click a bar to show that day.</p>
            </LoadState>
          </Panel>
          {run && (
            <Panel title={`Report · run ${runTag(run.id)}`}>
              <p className="-mt-1 text-xs text-fg-muted">
                {run.label} · {run.passed}/{run.total} passed. HTML, PDF, XLSX, CSV or JSON, in the layout you choose.
              </p>
              <div>
                <Button variant="secondary" onPress={() => setExporting({ kind: "run", path: `/runs/${run.id}/report`, subject: `${run.label} ${runTag(run.id)}` })}>
                  <Download aria-hidden="true" />
                  Export…
                </Button>
              </div>
            </Panel>
          )}
          <FlakyPanel projectId={projectId} suites={suites.data ?? []} suiteId={suiteId === "all" ? undefined : suiteId} />
        </div>
      </div>
      {exporting && <ExportDialog key={exporting.path} kind={exporting.kind} path={exporting.path} subject={exporting.subject} range={{ from, to }} isOpen onOpenChange={(value) => !value && setExporting(null)} />}
    </>
  );
}

function FlakyPanel({ projectId, suites, suiteId }: { projectId: string; suites: Array<{ id: string; name: string }>; suiteId?: string }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const id = suiteId ?? chosen ?? suites[0]?.id ?? null;
  const flaky = useResource(() => (id ? runsApi.flaky(id) : Promise.resolve([])), id ?? "none");
  const [defect, setDefect] = useState<DefectSource | null>(null);
  const [quarantine, setQuarantine] = useState<{ caseId: string; flaky: boolean } | null>(null);
  // No run here, so nothing is read on load: a row shows what its saves answered.
  const [defects, setDefects] = useState<Defect[]>([]);
  const [quarantines, setQuarantines] = useState<Quarantine[]>([]);
  const defectsOf = (caseId: string) => defects.filter((item) => item.caseKey === caseKey(caseId));
  const quarantineOf = (caseId: string) => quarantines.find((entry) => entry.caseKey === caseKey(caseId)) ?? null;
  if (!suites.length) return null;
  return (
    <Panel title="Flaky cases" aside="last 20 runs">
      {!suiteId && (
        <Select label="Suite" hideLabel items={suites.map((suite) => ({ id: suite.id, label: suite.name }))} selectedKey={id} onSelectionChange={(key) => setChosen(String(key))} />
      )}
      <LoadState loading={flaky.loading} error={flaky.error} onRetry={flaky.reload} empty={!flaky.data?.length} emptyText="No flaky cases.">
        <ul className="text-xs">
          {flaky.data?.slice(0, 12).map((item) => (
            <li key={item.caseId} className="flex items-center gap-2 border-t border-border py-1.5">
              <a href={href("cases", { case: caseKey(item.caseId) })} className="font-mono text-[11px] hover:underline">
                {item.caseId}
              </a>
              <span className="min-w-0 flex-1 truncate text-fg-muted">{item.title}</span>
              <CaseMarks defects={defectsOf(item.caseId)} quarantine={quarantineOf(item.caseId)} />
              <Badge tone="warning">
                {item.failed} failed · {item.passed} passed
              </Badge>
              <CaseActions
                projectId={projectId}
                caseId={item.caseId}
                onDefect={() => setDefect({ kind: "flaky", target: { caseId: item.caseId, title: item.title, message: null } })}
                onQuarantine={() => setQuarantine({ caseId: item.caseId, flaky: true })}
              />
            </li>
          ))}
        </ul>
      </LoadState>
      <DefectDialog projectId={projectId} runId={null} source={defect} linked={defect ? defectsOf(defect.target.caseId) : []} onClose={() => setDefect(null)} onSaved={(saved) => setDefects((list) => [...list, saved])} />
      <QuarantineDialog projectId={projectId} target={quarantine} onClose={() => setQuarantine(null)} onSaved={(saved) => setQuarantines((list) => [saved, ...list.filter((entry) => entry.caseKey !== saved.caseKey)])} />
    </Panel>
  );
}
