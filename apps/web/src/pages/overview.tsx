import { useEffect } from "react";
import { Play } from "lucide-react";
import { Badge, CountChip, EmptyState, ErrorBlock, HistoryStrip, LinkButton, Loading, PageHeader, Panel, ResultBar, ScrollArea, SectionLabel } from "@test-bench/ui";
import { dashboardApi, errorMessage, type Dashboard } from "../api";
import { nextRunText, scheduleItemText } from "../api-schedules";
import { NoProject } from "../components";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, navigate, readLocation, useLocation } from "../router";
import { ago, runTag, usePolling } from "../run-ui";
import { useStartHidden } from "../guidance";
import { SampleNotice, StartSlot, TrySampleButton } from "./setup-checklist";

const link = "rounded-md outline-none focus-visible:ring-2 focus-visible:ring-focus";

/** The last `?project=` value acted on (decision 3 of TB-078b). */
let appliedProject: string | null = null;

/** Draft 1 frame (a): the morning glance for the chosen project. */
export function OverviewPage() {
  const { projects, projectId, choose, loading, reload } = useProject();
  const { hosted, user } = useMe();
  const startHidden = useStartHidden();
  const current = projects?.find((project) => project.id === projectId);
  // A notice links to `overview?project=<id>`: pick that project once per new value. The address is not touched on arrival
  // (the desktop shell marks the notice read only while the hash still equals the link); a later pick of another project
  // drops the query, so the same link opened again is a real hash change.
  const wanted = useLocation().query.get("project");
  useEffect(() => {
    if (!wanted) appliedProject = null;
    else if (wanted !== appliedProject && projects?.some((project) => project.id === wanted)) {
      appliedProject = wanted;
      choose(wanted);
    } else if (wanted === appliedProject && projectId && projectId !== wanted) {
      history.replaceState(null, "", "#/overview");
      dispatchEvent(new HashChangeEvent("hashchange"));
    }
  });
  // The app remounts this page (keyed by project) on a switcher pick, so the memory lives outside it; it is cleared once the address leaves the query.
  useEffect(() => () => {
    if (readLocation().query.get("project") !== appliedProject) appliedProject = null;
  }, []);
  if (projectId) return <ProjectOverview key={projectId} projectId={projectId} name={current?.name ?? ""} sample={current?.sample === true} />;
  return (
    <>
      <PageHeader title="Overview" />
      {noProjectBody()}
    </>
  );

  // Local: NoProject, the checklist below it and "Try the sample project" in the checklist (beside NoProject while it is hidden).
  // A hosted admin with no project gets the checklist instead of NoProject; everyone else keeps NoProject.
  function noProjectBody() {
    if (!hosted)
      return (
        <>
          <NoProject />
          {projects && startHidden && <TrySampleButton />}
          {projects && <StartSlot projectId={null} suites={0} />}
        </>
      );
    if (!user?.admin) return <NoProject />;
    if (!projects && loading) return <Loading inset />;
    // The list read failed; the checklist would spin with no error and no way to retry.
    if (!projects) return <ErrorBlock onRetry={reload}>The project list could not be loaded.</ErrorBlock>;
    // Hidden with no project to look at: the plain no-project block, not an empty page.
    return startHidden ? <NoProject /> : <StartSlot projectId={null} suites={0} />;
  }
}

function ProjectOverview({ projectId, name, sample }: { projectId: string; name: string; sample: boolean }) {
  const dashboard = useResource(() => dashboardApi.dashboard(projectId), "dashboard:" + projectId);
  const data = dashboard.data;
  const { can } = useMe();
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
          </>
        }
        actions={
          <>
            {latest && (
              <LinkButton variant="secondary" href={href("runs/" + latest.id)}>
                Open latest run
              </LinkButton>
            )}
            {/* With no runs the empty block below holds the page's one primary. */}
            {can(projectId, "runs.start") && (
              <LinkButton variant={data && !data.recent.length ? "secondary" : "primary"} href={href("run")}>
                <Play aria-hidden="true" /> Run suites
              </LinkButton>
            )}
          </>
        }
      />
      {sample ? <SampleNotice /> : <StartSlot projectId={projectId} suites={data?.suites.length ?? (dashboard.error !== undefined ? null : undefined)} onRetrySuites={dashboard.reload} />}
      {dashboard.error !== undefined && (
        <ErrorBlock onRetry={dashboard.reload}>
          {errorMessage(dashboard.error)}
          {data && " Showing the last data loaded."}
        </ErrorBlock>
      )}
      {!data ? (
        !dashboard.error && <Loading />
      ) : (
        <Loaded data={data} projectId={projectId} />
      )}
    </>
  );
}

function Loaded({ data, projectId }: { data: Dashboard; projectId: string }) {
  const { can, user } = useMe();
  const noRuns = !data.recent.length;
  const requirements = data.requirements;
  const canRun = can(projectId, "runs.start");
  const canManage = can(projectId, "suites.manage");
  const hasSuites = data.suites.length > 0;
  const schedule = data.schedule;
  const scheduleItems = schedule?.items ?? [];
  const attentionCount = data.attention.total + scheduleItems.length;
  // Local mode can do everything, so it always takes the first branch of each case.
  const askLead = "No suites yet. Ask a Lead or an admin to add one.";
  const notRunner = "Runs are started by someone with permission to run suites.";
  const emptyText = hasSuites
    ? canRun
      ? `No runs yet. Run ${data.suites[0]!.name} to set a baseline.`
      : "No runs yet. " + notRunner
    : canManage
      ? "No suites yet. Add one to run tests from Test Bench."
      : canRun
        ? askLead
        : askLead + " " + notRunner;
  const emptyAction = (hasSuites ? canRun : canManage) ? (
    <LinkButton href={href("run")}>
      {hasSuites ? (
        <>
          <Play aria-hidden="true" /> Run suites
        </>
      ) : (
        "Add a suite"
      )}
    </LinkButton>
  ) : canRun ? undefined : (
    <>
      <LinkButton variant="secondary" href={href("history")}>
        Run history
      </LinkButton>
      <LinkButton variant="secondary" href={href("cases")}>
        Test cases
      </LinkButton>
    </>
  );
  return (
    <>
      <div role="group" aria-label="Catalog filters" className="flex flex-wrap items-center gap-2.5">
        <SectionLabel>Catalog</SectionLabel>
        <CountChip tone="failed" label="Failed" count={data.counts.failed} onPress={() => navigate("cases", { view: "failing" })} />
        <CountChip tone="flaky" label="Flaky" count={data.counts.flaky} onPress={() => navigate("cases", { view: "flaky" })} />
        <CountChip tone="none" label="No result" count={data.counts.noResult} onPress={() => navigate("cases", { view: "never-run" })} />
        <span className="hidden text-xs text-fg-muted sm:inline">Click a count to open Test cases filtered to it.</span>
      </div>

      {schedule?.next && <p className="text-xs text-fg-muted">{nextRunText(schedule.next)}</p>}

      {/* Requirement text is internal; an external account never sees the line. Absent when no requirement is loaded. */}
      {user?.kind !== "external" && requirements && requirements.total > 0 && (
        <p className="text-xs text-fg-muted">
          <a href={href("cases", { tab: "traceability" })} className={link + " font-bold text-accent-fg underline"}>
            Requirements covered: {requirements.covered} of {requirements.total}
          </a>
        </p>
      )}

      {noRuns && (
        <Panel>
          <EmptyState action={emptyAction}>{emptyText}</EmptyState>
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
              <span className="flex">
                {data.qc.counts.untested ? (
                  <Badge>{data.qc.counts.untested} untested</Badge>
                ) : data.qc.counts.failed ? (
                  <Badge tone="danger">done · {data.qc.counts.failed} failed</Badge>
                ) : (
                  <Badge tone="success">done</Badge>
                )}
              </span>
            </li>
          )}
        </ul>
      )}

      <div className="grid grid-cols-1 items-start gap-3.5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Panel padding="none" title="Needs attention" aside={`${attentionCount} item${attentionCount === 1 ? "" : "s"} · sorted by severity`}>
          {scheduleItems.length > 0 && (
            <ul aria-label="Scheduled runs">
              {scheduleItems.map((item) => (
                <li key={item.kind + ":" + item.suiteId}>
                  <a
                    href={href("run")}
                    className="flex items-center gap-2.5 border-t border-border px-3 py-[9px] text-xs outline-none first:border-t-0 hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset"
                  >
                    <Badge tone="warning">Schedule</Badge>
                    <span className="min-w-0 flex-1 break-words">{scheduleItemText(item)}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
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
          ) : scheduleItems.length === 0 && (
            <EmptyState inset>Nothing needs attention: no failing, flaky, blocked or unrun cases.</EmptyState>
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
                  <LinkButton variant="secondary" href={href("manual/" + data.qc.cycleId)}>
                    Resume QC ›
                  </LinkButton>
                </div>
              </>
            ) : (
              <EmptyState
                action={
                  <LinkButton variant="secondary" size="sm" href={href("manual")}>
                    Start one in Manual QC
                  </LinkButton>
                }
              >
                No open cycle.
              </EmptyState>
            )}
          </Panel>
          <Panel padding="none" title="Recent runs">
            {data.recent.length ? (
              <ScrollArea label="Recent runs">
              <table aria-label="Recent runs" className="w-full text-xs">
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
              </ScrollArea>
            ) : (
              <EmptyState inset>No runs yet.</EmptyState>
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
