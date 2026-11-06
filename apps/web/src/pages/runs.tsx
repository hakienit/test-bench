import { useState } from "react";
import { CircleDot, Play } from "lucide-react";
import { Badge, Button, EmptyState, ErrorBlock, LinkButton, Loading, PageHeader, Panel, ResultBar, ScrollArea } from "@test-bench/ui";
import { dashboardApi, errorMessage, runsApi, type Run } from "../api";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href } from "../router";
import { ago, CodeNotes, duration, runTag, StatusBadge, usePolling } from "../run-ui";

const RECENT = 25;

/** Draft 1 Live runs: the active run and the queue in order, then the latest finished runs. */
export function RunsPage() {
  const { projectId } = useProject();
  const { hosted, can } = useMe();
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
        description={
          hosted
            ? "One run at a time on this instance; the rest wait in order. Leaving a page never cancels a run."
            : "One run at a time on this computer; the rest wait in order. Leaving a page never cancels a run."
        }
        actions={
          can(projectId, "runs.start") && (
            <LinkButton href={href("run")}>
              <Play aria-hidden="true" /> Run suites
            </LinkButton>
          )
        }
      />
      <Panel padding="none" title="Now" aside={now.length ? `${now.length} run${now.length === 1 ? "" : "s"}` : undefined}>
        {live.error !== undefined && !live.data ? (
          <ErrorBlock inset onRetry={live.reload}>
            {errorMessage(live.error)}
          </ErrorBlock>
        ) : now.length ? (
          <ul>
            {now.map((run, index) => (
              <NowRow key={run.id} run={run} position={index} />
            ))}
          </ul>
        ) : (
          <>{live.loading ? <Loading inset /> : <EmptyState inset>Nothing is running or queued.</EmptyState>}</>
        )}
      </Panel>
      <Panel
        padding="none"
        title="Finished"
        aside={
          <LinkButton variant="ghost" size="sm" href={href("history")}>
            Older runs in Run history ›
          </LinkButton>
        }
      >
        {recent.error !== undefined ? (
          <ErrorBlock inset onRetry={recent.reload}>
            {errorMessage(recent.error)}
          </ErrorBlock>
        ) : finished.length ? (
          <ScrollArea label="Finished runs">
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
                      <CodeNotes code={run.code} />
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
          </ScrollArea>
        ) : recent.loading ? (
          <Loading inset />
        ) : (
          <EmptyState inset>No finished runs yet.</EmptyState>
        )}
      </Panel>
    </>
  );
}

function NowRow({ run, position }: { run: Run; position: number }) {
  const { can } = useMe();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();
  const progress = run.progress;
  const total = progress?.total ?? 0;
  return (
    <li className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-2.5 text-xs">
      <Badge tone={run.status === "running" ? "info" : "neutral"}>
        {run.status === "running" ? (
          <>
            <CircleDot aria-hidden="true" className="size-3" /> Running
          </>
        ) : (
          `Queued · ${position} ahead`
        )}
      </Badge>
      <a href={href("runs/" + run.id)} className="min-w-32 flex-1 truncate rounded-sm font-semibold outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
        {runTag(run.id)} {run.label}
      </a>
      {run.status === "running" && (
        <>
          <span className="tabular-nums text-fg-muted">{total ? `${progress!.completed}/${total}` : progress?.completed ? `${progress.completed} done` : "starting"}</span>
          <ResultBar
            className="w-full sm:w-40"
            total={total || progress?.completed || 1}
            passed={progress?.passed}
            failed={progress?.failed}
            flaky={progress?.flaky}
            label={total ? `${progress!.completed} of ${total} cases done` : "Starting"}
          />
        </>
      )}
      {can(run.projectId, "runs.start") &&
        (confirming ? (
          <span className="flex items-center gap-2">
            {run.status === "running" ? "Cancel run?" : "Remove from queue?"}
            <Button
              variant="danger"
              size="sm"
              onPress={() =>
                runsApi.cancel(run.id).then(
                  () => setConfirming(false),
                  (cause) => (setConfirming(false), setError(errorMessage(cause))),
                )
              }
            >
              Yes
            </Button>
            <Button variant="secondary" size="sm" autoFocus onPress={() => setConfirming(false)}>
              No
            </Button>
          </span>
        ) : (
          <Button variant="ghost" size="sm" onPress={() => (setError(undefined), setConfirming(true))}>
            {run.status === "running" ? "Cancel" : "Remove from queue"}
          </Button>
        ))}
      {error && (
        <p role="alert" className="w-full text-danger-fg">
          {error}
        </p>
      )}
    </li>
  );
}
