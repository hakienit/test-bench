import { Badge, Button, PageHeader, Panel, ResultBar } from "@test-bench/ui";
import { dashboardApi, errorMessage, runsApi, type Run } from "../api";
import { useResource } from "../hooks";
import { useProject } from "../project-context";
import { href } from "../router";
import { ago, duration, runTag, StatusBadge, usePolling } from "../run-ui";

const RECENT = 25;

/** Draft 1 Live runs: the active run and the queue in order, then the latest finished runs. */
export function RunsPage() {
  const { projectId } = useProject();
  const live = useResource(dashboardApi.live, "live");
  const recent = useResource(() => runsApi.runs({ projectId: projectId ?? undefined, limit: RECENT }), "recent:" + projectId);
  usePolling(true, live.reload, 2000);
  usePolling(Boolean(live.data?.active || live.data?.queued.length), recent.reload, 5000);
  const now = [...(live.data?.active ? [live.data.active] : []), ...(live.data?.queued ?? [])];
  const finished = (recent.data?.items ?? []).filter((run) => run.status !== "running" && run.status !== "queued");

  return (
    <>
      <PageHeader
        title="Live runs"
        description="One run at a time on this computer; the rest wait in order. Leaving a page never cancels a run."
        actions={
          <a
            href={href("run")}
            className="inline-flex h-8 items-center rounded-lg border border-accent bg-accent px-3 text-xs font-bold text-on-accent outline-none hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2"
          >
            ▶ Run suites
          </a>
        }
      />
      <Panel padding="none" title="Now" aside={now.length ? `${now.length} run${now.length === 1 ? "" : "s"}` : undefined}>
        {live.error !== undefined && !live.data ? (
          <p role="alert" className="px-4 pb-3 text-xs text-danger-fg">
            {errorMessage(live.error)}
          </p>
        ) : now.length ? (
          <ul>
            {now.map((run, index) => (
              <NowRow key={run.id} run={run} position={index} />
            ))}
          </ul>
        ) : (
          <p className="px-4 pb-3.5 text-xs text-fg-muted">{live.loading ? "Loading…" : "Nothing is running or queued."}</p>
        )}
      </Panel>
      <Panel padding="none" title="Finished" aside={<a href={href("history")} className="font-bold text-accent-fg hover:underline">Older runs in Run history ›</a>}>
        {recent.error !== undefined ? (
          <p role="alert" className="px-4 pb-3 text-xs text-danger-fg">
            {errorMessage(recent.error)}
          </p>
        ) : finished.length ? (
          <div className="overflow-x-auto">
            <table aria-label="Finished runs" className="w-full text-xs">
              <thead>
                <tr className="text-left text-fg-muted">
                  {["Run", "Suite", "Status", "Result", "Took", "When"].map((label) => (
                    <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {finished.map((run) => (
                  <tr key={run.id} className="hover:bg-surface-muted">
                    <td className="border-b border-border px-2.5 py-2 font-mono text-[11px]">
                      <a href={href("runs/" + run.id)} className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
                        {runTag(run.id)}
                      </a>
                    </td>
                    <td className="border-b border-border px-2.5 py-2 font-semibold">{run.label}</td>
                    <td className="border-b border-border px-2.5 py-2">
                      <StatusBadge status={run.status} />
                    </td>
                    <td className="border-b border-border px-2.5 py-2 tabular-nums">
                      {run.total ? (
                        <span className="flex flex-wrap items-center gap-1.5">
                          {run.passed}/{run.total}
                          {run.failed > 0 && <Badge tone="danger">{run.failed} failed</Badge>}
                          {run.flaky > 0 && <Badge tone="warning">{run.flaky} flaky</Badge>}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{run.durationMs ? duration(run.durationMs) : "—"}</td>
                    <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{ago(run.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="px-4 pb-3.5 text-xs text-fg-muted">{recent.loading ? "Loading…" : "No finished runs yet."}</p>
        )}
      </Panel>
    </>
  );
}

function NowRow({ run, position }: { run: Run; position: number }) {
  const progress = run.progress;
  const total = progress?.total ?? 0;
  return (
    <li className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-2.5 text-xs">
      <Badge tone={run.status === "running" ? "info" : "neutral"}>{run.status === "running" ? "◉ Running" : `Queued · ${position} ahead`}</Badge>
      <a href={href("runs/" + run.id)} className="min-w-0 flex-1 truncate font-semibold hover:underline">
        {runTag(run.id)} {run.label}
      </a>
      {run.status === "running" && (
        <>
          <span className="tabular-nums text-fg-muted">{total ? `${progress!.completed}/${total}` : progress?.completed ? `${progress.completed} done` : "starting"}</span>
          <ResultBar
            className="w-40"
            total={total || progress?.completed || 1}
            passed={progress?.passed}
            failed={progress?.failed}
            flaky={progress?.flaky}
            label={total ? `${progress!.completed} of ${total} cases done` : "Starting"}
          />
        </>
      )}
      <Button variant="ghost" size="sm" onPress={() => void runsApi.cancel(run.id)}>
        {run.status === "running" ? "Cancel" : "Remove from queue"}
      </Button>
    </li>
  );
}
