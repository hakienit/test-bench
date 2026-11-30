import { type ReactNode, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Badge, Button, Dialog, HelpTip, LinkButton } from "@test-bench/ui";
import { artifactUrl } from "./api";
import type { EvidencePage, ListedArtifact } from "./api-evidence";
import { formatTime } from "./components";
import { helpText } from "./help-texts";
import { useResource } from "./hooks";
import { LogViewer } from "./log-viewer";
import { href } from "./router";
import { runTag } from "./run-ui";
import { formatSize } from "./pages/run-evidence";

export const PAGE = 50;
const TEXT_KINDS = ["console-log", "network-log", "log", "error"];
export const SOURCES = { run: "Test run", auto: "Automatic capture", manual: "Manual" } as const;

export const stepLabel = (step: number | null) => (step === null ? "Whole test" : "Step " + step);

/** The text alternative of an image, in the gallery and in the preview: "<case key or No case> step <n or whole test>: <name>". */
export const altText = (item: ListedArtifact) => `${item.caseKey ?? "No case"} step ${item.step ?? "whole test"}: ${item.name}`;

/** Where a file came from: the run (a link) or the manual cycle's name. */
export function Origin({ item }: { item: ListedArtifact }) {
  const link = "rounded-sm font-bold text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus";
  if (item.runId) return <a href={href("runs/" + item.runId)} className={link}>Run {runTag(item.runId)}</a>;
  if (item.cycleId) return <a href={href("manual/" + item.cycleId)} className={link}>{item.cycleName ?? "Cycle"}</a>;
  return <span>Not recorded</span>;
}

/**
 * Pages of evidence from one list route: the first page loads with `key` (name every filter in it), "Load more" appends
 * the next 50. A key change drops the old rows at once, so another filter's files never show.
 */
export function usePagedEvidence<T extends EvidencePage>(load: (offset: number) => Promise<T>, key: string) {
  // The answer carries its key and never rejects, so a stale page or error of the previous key is never read as this one's.
  const first = useResource<{ key: string; page?: T; error?: unknown }>(() => load(0).then((page) => ({ key, page }), (error) => ({ key, error })), key);
  const [more, setMore] = useState<{ key: string; items: ListedArtifact[] }>({ key, items: [] });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>();
  const current = first.data?.key === key ? first.data : undefined;
  const page = current?.page;
  const extra = more.key === key ? more.items : [];
  // A file stored while paging shifts the offsets; a repeated id shows once.
  const items = [...new Map([...(page?.items ?? []), ...extra].map((item) => [item.id, item])).values()];
  const loadMore = () => {
    setLoadingMore(true);
    setMoreError(undefined);
    load((page?.items.length ?? 0) + extra.length)
      .then((next) => setMore((previous) => ({ key, items: [...(previous.key === key ? previous.items : []), ...next.items] })), setMoreError)
      .finally(() => setLoadingMore(false));
  };
  return { page, items, total: page?.total ?? 0, loading: !current, error: current?.error, reload: first.reload, loadMore, loadingMore, moreError };
}

const isTyping = (target: EventTarget | null) => target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT|VIDEO)$/.test(target.tagName);

/** One file in a dialog: its picture, video, text or a download, its record, and the neighbours in `items` by arrow key. */
export function EvidencePreview({ items, index, onIndex, onClose }: { items: ListedArtifact[]; index: number | null; onIndex: (index: number) => void; onClose: () => void }) {
  const item = index === null ? undefined : items[index];
  useEffect(() => {
    if (index === null) return;
    const move = (event: KeyboardEvent) => {
      if (isTyping(event.target) || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "ArrowLeft" && index > 0) onIndex(index - 1);
      else if (event.key === "ArrowRight" && index < items.length - 1) onIndex(index + 1);
    };
    addEventListener("keydown", move);
    return () => removeEventListener("keydown", move);
  }, [index, items.length, onIndex]);

  return (
    <Dialog
      title={item?.name ?? "Evidence"}
      size="wide"
      isOpen={item !== undefined}
      onOpenChange={(open) => !open && onClose()}
      footer={
        item && (
          <>
            <span aria-live="polite" className="mr-auto text-xs text-fg-muted tabular-nums">
              {index! + 1} of {items.length}
            </span>
            <Button variant="secondary" aria-label="Previous file" isDisabled={index === 0} onPress={() => onIndex(index! - 1)}>
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button variant="secondary" aria-label="Next file" isDisabled={index === items.length - 1} onPress={() => onIndex(index! + 1)}>
              <ChevronRight aria-hidden="true" />
            </Button>
            <LinkButton variant="secondary" href={artifactUrl(item.id)} download={item.name}>
              Download
            </LinkButton>
          </>
        )
      }
    >
      {item && <Body key={item.id} item={item} />}
    </Dialog>
  );
}

function Body({ item }: { item: ListedArtifact }) {
  const text = TEXT_KINDS.includes(item.kind) || item.type.startsWith("text/");
  const row = (label: string, value: ReactNode) => (
    <div className="flex gap-2">
      <dt className="w-24 shrink-0 text-fg-muted">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
  return (
    <div className="flex flex-col gap-3 text-xs text-fg">
      {item.type.startsWith("image/") ? (
        <img src={artifactUrl(item.id)} alt={altText(item)} className="mx-auto block max-h-[60vh] max-w-full object-contain" />
      ) : item.type.startsWith("video/") ? (
        <video src={artifactUrl(item.id)} controls preload="metadata" aria-label={altText(item)} className="mx-auto max-h-[60vh] max-w-full" />
      ) : text ? (
        <LogViewer id={item.id} name={item.name} />
      ) : (
        <p>{item.name} ({formatSize(item.size)}) is not shown here. Download it to open it.</p>
      )}
      <dl className="flex flex-col gap-1">
        {row("Name", item.name)}
        {row("Kind", <Badge>{item.kind}</Badge>)}
        {row("Case", item.caseKey ?? "No case")}
        {row("Step", stepLabel(item.step))}
        {row("Date", formatTime(item.createdAt))}
        {row("Source", <><Origin item={item} /> · {SOURCES[item.source]}</>)}
        {row("Attempt", item.attempt ?? "Not recorded")}
        {row("Environment", item.environment ?? "Not recorded")}
        {row("Size", formatSize(item.size))}
        {row(
          "Defects",
          item.defects.length ? (
            <ul className="flex flex-wrap gap-x-3">
              {item.defects.map((defect) => (
                <li key={defect.id}>
                  {defect.url && /^https?:\/\//i.test(defect.url) ? (
                    <a href={defect.url} target="_blank" rel="noopener noreferrer" className="rounded-sm font-bold text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus">
                      {defect.key}
                    </a>
                  ) : (
                    defect.key
                  )}
                </li>
              ))}
            </ul>
          ) : (
            "None"
          ),
        )}
      </dl>
      <p className="flex flex-wrap items-center gap-1 [overflow-wrap:anywhere]">
        SHA-256: {item.sha256 ? <code className="font-mono text-[11px]">{item.sha256}</code> : "not recorded"}
        <HelpTip subject="SHA-256">{helpText("evidence.sha256")}</HelpTip>
      </p>
    </div>
  );
}
