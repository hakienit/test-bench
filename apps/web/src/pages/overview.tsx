import { Badge, Button, CountChip, HistoryStrip, PageHeader, Panel, ResultBar, SectionLabel } from "@test-bench/ui";
import { dashboardApi, errorMessage, type Dashboard } from "../api";
import { useResource } from "../hooks";
import { useProject } from "../project-context";
import { href, navigate } from "../router";
import { ago, runTag, usePolling } from "../run-ui";

const link = "rounded-md outline-none focus-visible:ring-2 focus-visible:ring-focus";
const linkButton = (primary: boolean) =>
  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-bold whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-canvas " +
  (primary ? "border-accent bg-accent text-on-accent hover:bg-accent-hover" : "border-border-strong bg-surface text-fg hover:bg-surface-muted");

/** Draft 1 frame (a): the morning glance for the chosen project. */
export function OverviewPage() {
  const { projects, projectId, loading } = useProject();
  if (!projectId)
    return (
      <>
        <PageHeader title="Overview" />
        {!loading && (
          <Panel>
            <p className="text-[13px] text-fg-muted">
              No projects yet.{" "}
              <a href={href("projects")} className="font-bold text-accent-fg underline">
                Add one on Projects
              </a>
              .
            </p>
          </Panel>
        )}
      </>
    );
  return <ProjectOverview projectId={projectId} name={projects?.find((project) => project.id === projectId)?.name ?? ""} />;
}

function ProjectOverview({ projectId, name }: { projectId: string; name: string }) {
  const dashboard = useResource(() => dashboardApi.dashboard(projectId), "dashboard:" + projectId);
  const data = dashboard.data;
  usePolling(true, dashboard.reload, 5000);
  const latest = data?.recent[0];
  return (
    <>
      <PageHeader
        title="Overview"
        description={
          <>
            {name}
            {data && ` · ${data.suites.length} suite${data.suites.length === 1 ? "" : "s"}`}
            {latest && ` · last run ${ago(latest.createdAt)}`}
            {dashboard.loading && data && " · refreshing"}
          </>
        }
        actions={
          <>
            {latest && (
              <a href={href("runs/" + latest.id)} className={linkButton(false)}>
                Open latest run
              </a>
            )}
            <a href={href("run")} className={linkButton(true)}>
              ▶ Run suites
            </a>
          </>
        }
      />
      {dashboard.error !== undefined && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-danger-fg bg-danger-subtle px-4 py-2.5 text-xs text-danger-fg">
          {errorMessage(dashboard.error)}
          {data && " Showing the last data loaded."}
          <Button variant="secondary" size="sm" onPress={dashboard.reload}>
            Retry
          </Button>
        </div>
      )}
      {!data ? (
        !dashboard.error && <p className="text-xs text-fg-muted">Loading…</p>
      ) : (
        <Loaded data={data} />
      )}
    </>
  );
}

function Loaded({ data }: { data: Dashboard }) {
  const noRuns = !data.recent.length;
  return (
    <>
      <div role="group" aria-label="Catalog filters" className="flex flex-wrap items-center gap-2.5">
        <SectionLabel>Catalog</SectionLabel>
        <CountChip tone="failed" label="Failed" count={data.counts.failed} onPress={() => navigate("cases", { view: "failing" })} />
        <CountChip tone="flaky" label="Flaky" count={data.counts.flaky} onPress={() => navigate("cases", { view: "flaky" })} />
        <CountChip tone="none" label="No result" count={data.counts.noResult} onPress={() => navigate("cases", { view: "never-run" })} />
        <span className="hidden text-xs text-fg-muted sm:inline">Click a count to open Test cases filtered to it.</span>
      </div>

      {noRuns && (
        <Panel>
          <div className="flex flex-wrap items-center gap-3 text-[13px]">
            <span className="text-fg-muted">
              {data.suites.length ? `No runs yet. Run ${data.suites[0]!.name} to set a baseline.` : "No suites yet. Add one to run tests from Test Bench."}
            </span>
            <a href={href("run")} className={linkButton(true)}>
              {data.suites.length ? "▶ Run suites" : "Add a suite"}
            </a>
          </div>
        </Panel>
      )}

      {(data.suites.length > 0 || data.qc) && (
        <ul aria-label="Last finished run per suite" className="grid grid-cols-2 gap-2.5 md:grid-cols-3 xl:grid-cols-6">
          {data.suites.map((suite) => (
            <li key={suite.id} className="flex flex-col gap-1 rounded-xl border border-border bg-surface px-3 py-2.5">
              <span className="truncate text-xs font-extrabold text-heading">{suite.name}</span>
              <span className="truncate text-[11px] text-fg-muted">
                {suite.last ? (
                  <a href={href("runs/" + suite.last.id)} className={link + " hover:underline"}>
                    {runTag(suite.last.id)} · {ago(suite.last.createdAt)}
                    {suite.last.target && suite.last.target !== "default" ? " · " + suite.last.target : ""}
                  </a>
                ) : (
                  suite.kind + " · never run"
                )}
              </span>
              <span className="text-xl leading-tight font-extrabold text-fg tabular-nums">
                {suite.last ? suite.last.passed : "—"}
                {suite.last && <span className="text-[13px] font-normal text-fg-muted">/{suite.last.total}</span>}
              </span>
              <HistoryStrip
                label={`Last ${suite.history.length} runs`}
                items={[
                  // Empty squares fill the strip to ten so every card lines up (Draft 1 "no run").
                  ...Array.from({ length: Math.max(0, 10 - suite.history.length) }, (_, index) => ({ id: "empty-" + index, status: "none" })),
                  ...suite.history.slice(-10).map((run) => ({ id: run.id, status: run.failed ? "failed" : run.flaky ? "flaky" : run.status, title: runTag(run.id) + " " + run.status })),
                ]}
              />
              <span className="flex flex-wrap gap-1">
                {suite.last?.failed ? <Badge tone="danger">{suite.last.failed} failed</Badge> : null}
                {suite.last?.flaky ? <Badge tone="warning">{suite.last.flaky} flaky</Badge> : null}
                {suite.last && !suite.last.failed && !suite.last.flaky && suite.last.status === "passed" && <Badge tone="success">clean</Badge>}
                {suite.last && suite.last.status !== "passed" && suite.last.status !== "failed" && <Badge>{suite.last.status}</Badge>}
              </span>
            </li>
          ))}
          {data.qc && (
            <li className="flex flex-col gap-1 rounded-xl border border-border bg-surface px-3 py-2.5">
              <span className="truncate text-xs font-extrabold text-heading">Manual QC</span>
              <span className="truncate text-[11px] text-fg-muted">
                {data.qc.name}
                {data.qc.tester && " · " + data.qc.tester}
              </span>
              <span className="text-xl leading-tight font-extrabold text-fg tabular-nums">
                {data.qc.total - (data.qc.counts.untested ?? 0)}
                <span className="text-[13px] font-normal text-fg-muted">/{data.qc.total}</span>
              </span>
              <QcBar qc={data.qc} />
              <span className="flex">{data.qc.counts.untested ? <Badge>{data.qc.counts.untested} untested</Badge> : <Badge tone="success">done</Badge>}</span>
            </li>
          )}
        </ul>
      )}

      <div className="grid gap-3.5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Panel padding="none" title="Needs attention" aside={`${data.attention.total} item${data.attention.total === 1 ? "" : "s"} · sorted by severity`}>
          {data.attention.items.length ? (
            <ul>
              {data.attention.items.map((item) => (
                <li key={item.key}>
                  <a
                    href={item.jobId ? href("ai/jobs/" + item.jobId) : href("cases", { case: item.key })}
                    className="flex items-center gap-2.5 border-t border-border px-3 py-[9px] text-xs outline-none hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset"
                  >
                    <Badge tone={item.tone}>{item.kind}</Badge>
                    <span className="font-mono text-[11px]">{item.key}</span>
                    <span className="min-w-0 flex-1 truncate">{item.title}</span>
                    <span className="hidden text-[11px] text-fg-muted sm:inline">{item.folder}</span>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className="border-t border-border px-4 py-3 text-xs text-fg-muted">Nothing needs attention: no failing, flaky, blocked or unrun cases.</p>
          )}
          {data.attention.total > data.attention.items.length && (
            <a href={href("cases", { view: "failing" })} className={"mx-4 my-2.5 self-start text-xs font-bold text-accent-fg hover:underline " + link}>
              Show all in Test cases ›
            </a>
          )}
        </Panel>

        <div className="flex flex-col gap-3.5">
          <Panel title="Your QC queue">
            {data.qc ? (
              <>
                <p className="-mt-2 text-xs text-fg-muted">
                  {data.qc.name}
                  {data.qc.tester && " · " + data.qc.tester} · {data.qc.counts.untested ?? 0} untested
                  {data.qc.next && ", next " + data.qc.next}
                </p>
                <QcBar qc={data.qc} />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-fg-muted">
                    {data.qc.total - (data.qc.counts.untested ?? 0)} of {data.qc.total} done
                  </span>
                  <a href={href("manual/" + data.qc.cycleId)} className={linkButton(true)}>
                    Resume QC ›
                  </a>
                </div>
              </>
            ) : (
              <p className="-mt-1 text-xs text-fg-muted">
                No open cycle.{" "}
                <a href={href("manual")} className={"font-bold text-accent-fg hover:underline " + link}>
                  Start one in Manual QC
                </a>
                .
              </p>
            )}
          </Panel>
          <Panel padding="none" title="Recent runs">
            {data.recent.length ? (
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-fg-muted">
                    {["Run", "Suite", "Result", "When"].map((label) => (
                      <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.recent.map((run) => (
                    <tr key={run.id} className="hover:bg-surface-muted">
                      <td className="border-b border-border px-2.5 py-2 font-mono text-[11px]">
                        <a href={href("runs/" + run.id)} className={link + " hover:underline"}>
                          {runTag(run.id)}
                        </a>
                      </td>
                      <td className="max-w-32 truncate border-b border-border px-2.5 py-2">{run.label}</td>
                      <td className={"border-b border-border px-2.5 py-2 tabular-nums " + (run.failed ? "text-danger-fg" : "")}>
                        {run.total ? `${run.passed}/${run.total}` : run.status}
                      </td>
                      <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{ago(run.createdAt).replace(" ago", "")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="px-4 pb-3 text-xs text-fg-muted">No runs yet.</p>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}

function QcBar({ qc }: { qc: NonNullable<Dashboard["qc"]> }) {
  return (
    <ResultBar
      className="my-1"
      total={qc.total}
      passed={qc.counts.passed}
      failed={qc.counts.failed}
      flaky={qc.counts.blocked}
      skipped={qc.counts.skipped}
      label={`${qc.counts.passed ?? 0} passed, ${qc.counts.failed ?? 0} failed, ${qc.counts.blocked ?? 0} blocked, ${qc.counts.untested ?? 0} untested`}
    />
  );
}
