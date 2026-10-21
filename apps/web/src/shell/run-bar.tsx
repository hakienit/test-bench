import { useEffect, useRef, useState, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { Button, ResultBar } from "@test-bench/ui";
import { dashboardApi, runsApi, type Live, type Run } from "../api";
import { href, type Location } from "../router";
import { duration } from "../run-ui";

/** How long a finished run stays as "Finished · …" before it becomes "Last run … · View". */
const FINISHED_MS = 60_000;

/**
 * Draft 1 run bar: follows the user across pages while a run is live, then shows the finished state.
 * The visible text updates on every poll; the status region only announces milestones (start, each
 * 25%, a change in failures, finish), so screen readers are not flooded.
 */
export function RunBar({ location }: { location: Location }) {
  const [live, setLive] = useState<Live | null>(null);
  const [offline, setOffline] = useState(false);
  const [finished, setFinished] = useState<{ run: Run; at: number } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [now, setNow] = useState(Date.now);
  const last = useRef<{ id: string; quarter: number; failed: number } | null>(null);

  const active = live?.active ?? null;
  useEffect(() => {
    let stopped = false;
    const poll = () =>
      dashboardApi.live().then(
        (data) => {
          if (stopped) return;
          setLive(data);
          setOffline(false);
          setNow(Date.now());
        },
        () => !stopped && setOffline(true),
      );
    void poll();
    const timer = setInterval(() => document.visibilityState === "visible" && void poll(), active ? 1500 : 5000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [Boolean(active)]);

  // Milestones and the switch to the finished state.
  useEffect(() => {
    const previous = last.current;
    // A failed read (server gone) only skips the finished state; the run is still in History.
    const finish = (id: string, then = "") =>
      void runsApi.run(id).then(
        (run) => {
          setFinished({ run, at: Date.now() });
          setAnnouncement(`Finished: ${run.label}, ${run.failed} failed, ${run.flaky} flaky.${then}`);
        },
        () => {},
      );
    if (active) {
      const progress = active.progress;
      const quarter = progress?.total ? Math.floor((progress.completed / progress.total) * 4) : 0;
      const failed = progress?.failed ?? 0;
      if (!previous || previous.id !== active.id) {
        setAnnouncement(`Run started: ${active.label}.`);
        // A queued run can start in the same poll the previous one ends, so the id changes without passing through null.
        if (previous) finish(previous.id, ` Run started: ${active.label}.`);
      } else if (failed !== previous.failed) setAnnouncement(`${failed} failed so far in ${active.label}.`);
      else if (quarter > previous.quarter && quarter < 4) setAnnouncement(`${active.label} is ${quarter * 25}% done.`);
      last.current = { id: active.id, quarter, failed };
      setConfirming(false);
    } else if (previous && live) {
      last.current = null;
      finish(previous.id);
    }
  }, [active?.id, active?.progress?.completed, active?.progress?.failed, live]);


  const queued = live?.queued.length ?? 0;
  const onRunPage = (id: string) => location.path[0] === "runs" && location.path[1] === id;
  // One live region that stays mounted whatever the bar shows, so screen readers hear every milestone.
  const status = (
    <span role="status" className="sr-only">
      {announcement}
    </span>
  );
  let bar: ReactNode = null;

  if (active) {
    const progress = active.progress;
    const total = progress?.total ?? active.total;
    const completed = progress?.completed ?? 0;
    const passed = (progress?.passed ?? 0) + (progress?.flaky ?? 0);
    const elapsed = active.startedAt ? now - Date.parse(active.startedAt) : 0;
    const left = total && completed ? (elapsed / completed) * (total - completed) : null;
    bar = (
      <Bar label="Run in progress">
        <span className="font-extrabold text-accent-fg">● Running</span>
        <span className="min-w-0 truncate">
          <strong>{active.label}</strong>
          {total ? ` · ${completed}/${total}` : completed ? ` · ${completed} done` : " · starting"}
          {completed > 0 && ` · ${Math.round((passed / completed) * 100)}% passing so far`}
          {progress?.failed ? ` · ${progress.failed} failed` : ""}
        </span>
        <ResultBar
          className="hidden w-[180px] shrink-0 md:flex"
          // Without a total (Vitest reports none up front) the bar shows the split of what is done.
          total={total || completed || 1}
          passed={progress?.passed}
          failed={progress?.failed}
          flaky={progress?.flaky}
          label={`${completed} of ${total || "?"} cases done`}
        />
        <span className="hidden text-fg-muted lg:inline">
          {offline ? "Reconnecting…" : duration(elapsed) + " elapsed" + (left !== null ? " · about " + duration(left) + " left" : "")}
        </span>
        <span className="flex-1" />
        {queued > 0 && (
          <a href={href("runs")} className="rounded-md font-semibold text-heading underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
            <Lock aria-hidden="true" className="mr-1 inline size-3" />+{queued} queued
          </a>
        )}
        {onRunPage(active.id) ? (
          <span className="text-fg-muted">This page is the run.</span>
        ) : confirming ? (
          <span className="flex items-center gap-2">
            Cancel run?
            <Button variant="danger-outline" size="sm" onPress={() => void runsApi.cancel(active.id).finally(() => setConfirming(false))}>
              Yes
            </Button>
            <Button variant="secondary" size="sm" autoFocus onPress={() => setConfirming(false)}>
              No
            </Button>
          </span>
        ) : (
          <>
            <Button variant="ghost" onPress={() => setConfirming(true)}>
              Cancel
            </Button>
            <a href={href("runs/" + active.id)} className={linkButton}>
              Open run ›
            </a>
          </>
        )}
      </Bar>
    );
  }

  if (!active && finished && dismissed !== finished.run.id) {
    const { run } = finished;
    const fresh = now - finished.at < FINISHED_MS;
    bar = (
      <Bar label="Last run">
        {fresh ? (
          <span>
            <strong>Finished</strong> · {run.label} · {run.failed} failed · {run.flaky} flaky
          </span>
        ) : (
          <span>Last run {run.label}</span>
        )}
        <span className="flex-1" />
        <Button variant="ghost" onPress={() => setDismissed(run.id)}>
          Dismiss
        </Button>
        {!onRunPage(run.id) && (
          <a href={href("runs/" + run.id)} className={linkButton}>
            {fresh ? "Open run ›" : "View"}
          </a>
        )}
      </Bar>
    );
  }

  return (
    <>
      {status}
      {bar}
    </>
  );
}

const linkButton =
  "inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-lg border border-border-strong bg-surface px-3 text-xs font-bold text-fg outline-none hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-focus";

function Bar({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="flex min-h-[46px] items-center gap-3 border-t border-border bg-info-subtle px-4 text-xs text-heading">
      {children}
    </section>
  );
}
