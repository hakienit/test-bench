import { useEffect, useRef, useState } from "react";
import { Badge, type BadgeTone, Panel, StatusIcon } from "@test-bench/ui";
import { liveFrameUrl, type LiveStep, type LiveView } from "../api";
import { helpText } from "../help-texts";
import { duration } from "../run-ui";

const KIND: Record<LiveStep["kind"], string> = { "pw:api": "action", expect: "check", step: "step" };
const TONE: Record<LiveStep["state"], BadgeTone> = { running: "info", passed: "success", failed: "danger" };

const NO_PICTURE: Record<Exclude<LiveView["picture"], "live">, string> = {
  waiting: "Waiting for the first picture…",
  unavailable: "Live picture needs Playwright 1.59 or newer.",
  headed: "The browser window on this computer is the live view.",
};

/** The picture sits in a fixed box, so a new frame, or none, never moves the page. */
function Picture({ runId, live }: { runId: string; live: LiveView }) {
  // A frame that cannot be loaded (the test ended between two polls) waits for the next one.
  const [failedAt, setFailedAt] = useState<string | null>(null);
  const showing = live.picture === "live" && live.frameAt !== null && failedAt !== live.frameAt;
  return (
    <div className="grid aspect-video w-full place-items-center overflow-hidden rounded-lg border border-border bg-canvas">
      {showing ? (
        <img
          src={liveFrameUrl(runId, live.frameAt!)}
          alt={`Live picture of ${live.frameCaseId ?? "the running test"}`}
          onError={() => setFailedAt(live.frameAt)}
          className="size-full object-contain"
        />
      ) : (
        <p className="px-4 text-center text-xs text-fg-muted">{live.picture === "live" ? NO_PICTURE.waiting : NO_PICTURE[live.picture]}</p>
      )}
    </div>
  );
}

/** Steps of the followed test, newest at the bottom; it follows the end until the reader scrolls up. */
function Steps({ steps }: { steps: LiveStep[] }) {
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const last = steps.at(-1)?.id;
  useEffect(() => {
    const element = box.current;
    if (atEnd.current && element) element.scrollTop = element.scrollHeight;
  }, [last, steps.length]);
  return (
    <div
      ref={box}
      role="region"
      aria-label="Steps of the running test"
      tabIndex={0}
      onScroll={(event) => {
        const element = event.currentTarget;
        atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
      }}
      className="h-48 overflow-auto rounded-lg border border-border bg-canvas outline-none focus-visible:ring-2 focus-visible:ring-focus"
    >
      {steps.length ? (
        <ol className="text-xs">
          {steps.map((step) => (
            <li
              key={step.id}
              className={"flex items-start gap-2 border-b border-border px-2.5 py-1.5 last:border-b-0 " + (step.state === "failed" ? "bg-danger-subtle text-danger-fg" : "")}
            >
              <StatusIcon outcome={step.state === "running" ? "running" : step.state} label={step.state} />
              <Badge tone={TONE[step.state]}>{KIND[step.kind]}</Badge>
              <span className="min-w-0 flex-1 font-mono text-[11px] [overflow-wrap:anywhere]">{step.title}</span>
              <span className="shrink-0 text-right text-[11px] tabular-nums">{step.state === "running" || step.durationMs === null ? step.state : duration(step.durationMs)}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="px-3 py-2.5 text-xs text-fg-muted">No steps yet.</p>
      )}
    </div>
  );
}

/** The picture and steps of the test the run is on (TB-052). `live` is the run's `live` block. */
export function LivePanel({ runId, live }: { runId: string; live: LiveView }) {
  const first = live.steps[0];
  const current = [...live.steps].reverse().find((step) => step.state === "running") ?? live.steps.at(-1);
  const caseId = first?.caseId ?? live.frameCaseId;
  return (
    <Panel
      title={caseId ? `Live view · ${caseId}${first ? ` · attempt ${first.attempt}` : ""}` : "Live view"}
      aside={live.picture === "live" ? "picture refreshes about once a second" : undefined}
      help={helpText("run.live")}
    >
      <Picture runId={runId} live={live} />
      {/* Only the current step is announced, never the list. */}
      <p aria-live="polite" className="min-h-4 text-xs text-fg-muted [overflow-wrap:anywhere]">
        {current ? `Now: ${current.title}` : ""}
      </p>
      <Steps steps={live.steps} />
    </Panel>
  );
}
