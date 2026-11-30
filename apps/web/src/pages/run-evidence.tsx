import { useId, useState } from "react";
import { Badge, type BadgeTone, Button, Checkbox, EmptyState, ErrorBlock, HelpTip, Loading, LinkButton, Panel } from "@test-bench/ui";
import { ApiError, type Artifact, artifactUrl, errorMessage, runsApi, type RunArtifact } from "../api";
import { acceptBaselines, bundleUrl } from "../api-evidence";
import { ConfirmDialog, formatTime } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { LogViewer } from "../log-viewer";
import { useMe } from "../me-context";

const PAGE = 500;
const TEXT_KINDS = ["console-log", "network-log", "log", "error"];
const NOT_STORED: Record<string, string> = {
  size: "some files went over a size limit",
  quota: "the project is over its storage quota",
  count: "the run left more than the 2,000 files a run keeps",
  unreadable: "some traces could not be checked for secrets and were not kept",
};
const STATUS_TONE: Record<string, BadgeTone> = { failed: "danger", flaky: "warning", passed: "success", skipped: "neutral" };

/** KB or MB with the browser's own number format; 1 KB = 1024 bytes. */
export function formatSize(bytes: number) {
  const [value, unit] = bytes < 1024 ? [bytes, "byte"] : bytes < 1024 * 1024 ? [bytes / 1024, "kilobyte"] : [bytes / 1024 / 1024, "megabyte"];
  return new Intl.NumberFormat(undefined, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: 1 }).format(value);
}

function download(item: Pick<Artifact, "id" | "name">) {
  const link = document.createElement("a");
  link.href = artifactUrl(item.id);
  link.download = item.name;
  link.click();
}

/**
 * Opens a trace in the desktop viewer. Without the viewer (a plain browser, or the app cannot find Playwright) the file
 * downloads instead. Resolves to the note to show: "" when it opened, else why it did not.
 */
export async function openTrace(item: Pick<Artifact, "id" | "name">, viewer: boolean, hosted: boolean): Promise<string> {
  if (!viewer) {
    download(item);
    return "";
  }
  try {
    await runsApi.openTrace(item.id);
    return "";
  } catch (error) {
    if (error instanceof ApiError && error.message === "trace-viewer-unavailable") download(item);
    return errorMessage(error, hosted);
  }
}

/** The Evidence tab of a finished run: every stored file, grouped by test (TB-059). */
export function Evidence({ runId, status }: { runId: string; status: string }) {
  const { hosted } = useMe();
  const list = useResource(() => runsApi.artifacts(runId, { limit: PAGE }), runId + status + "evidence");
  const [more, setMore] = useState<RunArtifact[]>([]);
  const [failedOnly, setFailedOnly] = useState(false);
  const [note, setNote] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const page = list.data;
  const items = [...(page?.items ?? []), ...more];
  const shown = failedOnly ? items.filter((item) => item.resultStatus === "failed") : items;
  const groups = new Map<number | null, RunArtifact[]>();
  for (const item of shown) groups.set(item.resultSeq, [...(groups.get(item.resultSeq) ?? []), item]);

  const loadMore = () => {
    setLoadingMore(true);
    runsApi.artifacts(runId, { limit: PAGE, offset: items.length }).then(
      (next) => setMore((previous) => [...previous, ...next.items]),
      (error) => setNote(errorMessage(error, hosted)),
    ).finally(() => setLoadingMore(false));
  };
  const open = (item: RunArtifact) => openTrace(item, true, hosted).then(setNote);

  if (list.error && !page) return <ErrorBlock onRetry={list.reload}>{errorMessage(list.error, hosted)}</ErrorBlock>;
  if (!page) return <Panel><Loading /></Panel>;
  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center gap-3">
        <Checkbox help={false} isSelected={failedOnly} onChange={setFailedOnly}>
          Failed only
        </Checkbox>
        <span className="text-xs text-fg-muted tabular-nums">{page.total} file{page.total === 1 ? "" : "s"}</span>
        {shown.some((item) => item.resultSeq !== null && item.resultStatus === "failed") && <HelpTip subject="Download evidence">{helpText("evidence.bundle")}</HelpTip>}
      </div>
      {page.notStored.length > 0 && (
        <div role="alert" className="rounded-xl border border-warning bg-warning-subtle px-4 py-2.5 text-xs text-warning-fg">
          Some artifacts were not stored: {page.notStored.map((reason) => NOT_STORED[reason] ?? reason).join("; ")}.
        </div>
      )}
      <div aria-live="polite" className="min-h-4 text-xs text-fg-muted">
        {note}
      </div>
      {!shown.length && (
        <Panel>
          <EmptyState>{page.total ? "No failed result has evidence." : "This run left no evidence."}</EmptyState>
        </Panel>
      )}
      {[...groups].map(([seq, group]) => {
        const first = group[0]!;
        const visual = group.filter((item) => item.kind === "visual-diff");
        return (
          <Panel
            key={seq ?? "run"}
            padding="none"
            aside={
              seq !== null &&
              first.resultStatus === "failed" && (
                <LinkButton variant="secondary" size="sm" href={bundleUrl(runId, seq)} download aria-label={`Download evidence of ${first.caseKey ?? first.testTitle ?? "test " + seq}`}>
                  Download evidence
                </LinkButton>
              )
            }
            title={
              seq === null ? (
                "Whole run"
              ) : (
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-mono text-xs">{first.caseKey ?? "not recorded"}</span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">{first.testTitle ?? "Test not recorded"}</span>
                  {first.resultStatus && <Badge tone={STATUS_TONE[first.resultStatus] ?? "neutral"}>{first.resultStatus}</Badge>}
                </span>
              )
            }
          >
            <ul>
              {group.filter((item) => item.kind !== "visual-diff").map((item) => (
                <Row key={item.id} item={item} traceViewer={page.traceViewer} onOpenTrace={open} />
              ))}
            </ul>
            {visual.length > 0 && (
              <div className="border-t border-border px-4 py-3">
                <VisualDiffs items={visual} accept={first.resultStatus === "failed" && seq !== null ? { runId, onAccepted: list.reload } : undefined} />
              </div>
            )}
          </Panel>
        );
      })}
      {items.length < page.total && (
        <div>
          <Button variant="secondary" isDisabled={loadingMore} onPress={loadMore}>
            {loadingMore ? "Loading…" : `Load more (${page.total - items.length} left)`}
          </Button>
        </div>
      )}
    </div>
  );
}

function Row({ item, traceViewer, onOpenTrace }: { item: RunArtifact; traceViewer: boolean; onOpenTrace: (item: RunArtifact) => void }) {
  const [viewing, setViewing] = useState(false);
  const text = TEXT_KINDS.includes(item.kind) || item.type.startsWith("text/");
  return (
    <li className="flex flex-col gap-2 border-t border-border px-4 py-2.5 text-xs first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Badge>{item.kind}</Badge>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={item.name}>
          {item.name}
        </span>
        <span className="w-20 text-right text-fg-muted tabular-nums">{formatSize(item.size)}</span>
        <span className="w-36 text-fg-muted">Attempt {item.attempt ?? "not recorded"}</span>
        <span className="flex flex-wrap gap-1.5">
          {text && (
            <Button variant="secondary" size="sm" aria-expanded={viewing} aria-label={(viewing ? "Hide " : "View ") + item.name} onPress={() => setViewing(!viewing)}>
              {viewing ? "Hide" : "View"}
            </Button>
          )}
          {item.kind === "trace" && traceViewer && (
            <Button variant="secondary" size="sm" aria-label={"Open trace " + item.name} onPress={() => onOpenTrace(item)}>
              Open trace
            </Button>
          )}
          <LinkButton variant="ghost" size="sm" href={artifactUrl(item.id)} download={item.name} aria-label={"Download " + item.name}>
            Download
          </LinkButton>
        </span>
      </div>
      {item.type.startsWith("image/") && (
        <a href={artifactUrl(item.id)} target="_blank" rel="noopener noreferrer" className="w-fit rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-focus">
          <img src={artifactUrl(item.id)} alt={item.name} loading="lazy" className="block max-h-28 max-w-full rounded-lg border border-border" />
        </a>
      )}
      {item.type.startsWith("video/") && (
        <video src={artifactUrl(item.id)} controls preload="none" aria-label={item.name} className="max-h-64 w-full max-w-xl rounded-lg border border-border" />
      )}
      {viewing && <LogViewer id={item.id} name={item.name} />}
    </li>
  );
}

type Variant = "expected" | "actual" | "diff";
const VARIANTS: Variant[] = ["expected", "actual", "diff"];
const VARIANT_LABEL: Record<Variant, string> = { expected: "Expected", actual: "Actual", diff: "Diff" };
const ACCEPTED_NOTE = "Downloaded: unpack it at your repository root, then commit";

/** Only the Evidence tab passes it, and only for a failed result: the group may then offer "Accept as new baseline". */
export interface AcceptGroup {
  runId: string;
  onAccepted: () => void;
}

/** Visual-diff images of one comparison share a `group` and an attempt; each group shows expected, actual and diff. */
export function VisualDiffs({ items, max, accept }: { items: Artifact[]; max?: number; accept?: AcceptGroup }) {
  const groups = new Map<string, Artifact[]>();
  const attempts = new Map<string, Set<number | null>>();
  for (const item of items) {
    const name = item.group ?? item.name;
    const key = `${name}\u0000${item.attempt ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
    attempts.set(name, (attempts.get(name) ?? new Set()).add(item.attempt));
  }
  return (
    <div className="flex flex-col gap-3">
      {[...groups].slice(0, max).map(([key, group]) => {
        const name = group[0]!.group ?? group[0]!.name;
        // Attempts of one test share a title: only then do the image alternatives carry the attempt.
        return <ImageGroup key={key} name={name} items={group} accept={accept} multiAttempt={attempts.get(name)!.size > 1} />;
      })}
    </div>
  );
}

const alt = (variant: Variant, title: string) => `${VARIANT_LABEL[variant]} image of ${title}`;
const naturalSize = (image: HTMLImageElement) => `${image.naturalWidth}x${image.naturalHeight}`;

/** Expected and actual stacked; the slider (or arrow keys) moves the edge between them (Draft 1). */
function CompareImages({ title, who, expected, actual, onSize }: { title: string; who: string; expected: Artifact; actual: Artifact; onSize: (variant: Variant, size: string) => void }) {
  const [position, setPosition] = useState(50);
  return (
    <figure className="flex flex-col gap-1.5">
      <div className="relative overflow-hidden rounded-lg border border-border">
        <img src={artifactUrl(actual.id)} alt={alt("actual", title)} onLoad={(event) => onSize("actual", naturalSize(event.currentTarget))} className="block h-auto w-full max-w-full" />
        <img
          src={artifactUrl(expected.id)}
          alt={alt("expected", title)}
          onLoad={(event) => onSize("expected", naturalSize(event.currentTarget))}
          className="absolute inset-0 block h-full w-full object-cover object-left-top"
          style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}
        />
        <span aria-hidden="true" className="absolute inset-y-0 w-0.5 bg-accent" style={{ left: position + "%" }} />
      </div>
      <label className="flex items-center gap-2.5 text-[11px] text-fg-muted">
        Expected
        <input
          type="range"
          min={0}
          max={100}
          value={position}
          onChange={(event) => setPosition(Number(event.currentTarget.value))}
          aria-label={`Compare expected and actual, ${who}`}
          aria-valuetext={`${position}% expected, ${100 - position}% actual`}
          className="flex-1 accent-[var(--tb-accent)]"
        />
        Actual
      </label>
    </figure>
  );
}

function ImageGroup({ name, items, accept, multiAttempt }: { name: string; items: Artifact[]; accept?: AcceptGroup; multiAttempt: boolean }) {
  const { can, hosted } = useMe();
  const [mode, setMode] = useState<"side" | "slider">("side");
  const [sizes, setSizes] = useState<Partial<Record<Variant, string>>>({});
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState("");
  const id = useId();
  const [first] = items;
  const expected = items.find((item) => item.variant === "expected");
  const actual = items.find((item) => item.variant === "actual");
  const byVariant: Record<Variant, Artifact | undefined> = { expected, actual, diff: items.find((item) => item.variant === "diff") };
  const others = items.filter((item) => !VARIANTS.includes(item.variant as Variant));
  const who = (first!.testTitle ?? name) + (first!.attempt !== null ? `, attempt ${first!.attempt}` : "");
  const title = multiAttempt ? who : (first!.testTitle ?? name);
  const baselinePath = items.find((item) => item.baselinePath)?.baselinePath ?? null;
  const commit = items.find((item) => item.testCommit)?.testCommit ?? null;
  const accepted = actual?.baselineAccepted ?? null;
  // A group loaded by "Load more" is not refreshed by the reload, so a download made here counts as the acceptance.
  const isAccepted = Boolean(accepted) || done;
  const sizeNote = sizes.expected && sizes.actual && sizes.expected !== sizes.actual ? `Sizes differ: ${sizes.expected} and ${sizes.actual}` : "";
  const mayAccept = Boolean(accept && actual && can(actual.projectId, "suites.manage"));
  const onSize = (variant: Variant, size: string) => setSizes((previous) => (previous[variant] === size ? previous : { ...previous, [variant]: size }));

  // The server records the decision once and answers the zip every time, so a repeat is a plain download.
  const download = async () => {
    setBusy(true);
    setFailure("");
    try {
      await acceptBaselines(accept!.runId, [actual!.id]);
      setDone(true);
      accept!.onAccepted();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <span className="min-w-0 font-mono text-[11px] [overflow-wrap:anywhere] text-fg-muted">
          {name} · attempt {first!.attempt ?? "not recorded"}
        </span>
        {expected && actual && (
          <div role="radiogroup" aria-label={`View, ${who}`} className="flex items-center gap-3 text-xs text-fg">
            <span className="font-bold text-fg-muted">
              View
            </span>
            {(["side", "slider"] as const).map((value) => (
              <label key={value} className="flex min-h-6 items-center gap-1.5 rounded-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus">
                <input type="radio" name={id} value={value} checked={mode === value} onChange={() => setMode(value)} className="accent-[var(--tb-accent)]" />
                {value === "side" ? "Side by side" : "Slider"}
              </label>
            ))}
          </div>
        )}
      </div>
      {mode === "slider" && expected && actual ? (
        <CompareImages title={title} who={who} expected={expected} actual={actual} onSize={onSize} />
      ) : (
        <div className="grid gap-3 md:grid-cols-3">
          {VARIANTS.map((variant) => {
            const item = byVariant[variant];
            return (
              <figure key={variant} className="flex min-w-0 flex-col gap-1">
                <figcaption className="text-[11px] font-bold text-fg-muted">{VARIANT_LABEL[variant]}</figcaption>
                {item ? (
                  <img
                    src={artifactUrl(item.id)}
                    alt={alt(variant, title)}
                    loading="lazy"
                    onLoad={(event) => onSize(variant, naturalSize(event.currentTarget))}
                    className="h-auto max-w-full rounded-lg border border-border"
                  />
                ) : (
                  <div className="flex h-24 items-center justify-center rounded-lg border border-dashed border-border-strong text-xs text-fg-muted">not produced</div>
                )}
              </figure>
            );
          })}
        </div>
      )}
      {others.length > 0 && (
        <div className="grid gap-3 md:grid-cols-3">
          {others.map((item) => (
            <figure key={item.id} className="flex min-w-0 flex-col gap-1">
              <figcaption className="text-[11px] font-bold text-fg-muted">Image</figcaption>
              <img src={artifactUrl(item.id)} alt={"Image of " + title} loading="lazy" className="h-auto max-w-full rounded-lg border border-border" />
            </figure>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-0.5 text-xs text-fg-muted [overflow-wrap:anywhere]">
        <p className={baselinePath ? "font-mono" : undefined}>{baselinePath ? `Baseline: ${baselinePath}` : "Baseline path not recorded"}</p>
        <p>{commit ? `Commit: ${commit}` : "Commit not recorded"}</p>
        {accepted && (
          <p className="flex flex-wrap items-center gap-1 text-fg">
            {accepted.by ? `Accepted by ${accepted.by} on ${formatTime(accepted.at)}` : `Accepted on ${formatTime(accepted.at)}`}
            <HelpTip subject="Why the test still fails">{helpText("evidence.gateRed")}</HelpTip>
          </p>
        )}
        {mayAccept && !baselinePath && <p>Baseline path not recorded: accept is not available for this run</p>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {mayAccept && baselinePath && (
          <>
            <Button
              variant="secondary"
              size="sm"
              isDisabled={busy}
              onPress={() => {
                if (!isAccepted) return setConfirming(true);
                download().catch((error) => setFailure(errorMessage(error, hosted)));
              }}
            >
              {isAccepted ? "Download accepted baseline" : "Accept as new baseline"}
            </Button>
            <HelpTip subject="Accept as new baseline">{helpText("evidence.baseline")}</HelpTip>
          </>
        )}
        {items.map((item) => (
          <LinkButton key={item.id} variant="ghost" size="sm" href={artifactUrl(item.id)} download={item.name} aria-label={"Download " + item.name}>
            Download {item.variant ?? "image"}
          </LinkButton>
        ))}
      </div>
      <div aria-live="polite" className="flex flex-col gap-0.5 text-xs text-fg-muted">
        {sizeNote && <p>{sizeNote}</p>}
        {done && <p>{ACCEPTED_NOTE}</p>}
      </div>
      {failure && (
        <p role="alert" className="text-xs text-danger-fg">
          {failure}
        </p>
      )}
      <ConfirmDialog
        title="Accept as new baseline"
        confirmLabel="Accept and download zip"
        confirmVariant="primary"
        isOpen={confirming}
        onOpenChange={setConfirming}
        isDisabled={busy}
        onConfirm={download}
        body={
          <div className="flex flex-col gap-2 text-sm text-fg">
            <p>
              The new image will replace the baseline <code className="font-mono text-xs [overflow-wrap:anywhere]">{baselinePath}</code>.
            </p>
            <p>The test result stays failed. Unpack the zip at your repository root and commit it.</p>
            <p>Commit the new baseline and run again; until then the failure counts (quarantine or a gate override can excuse it).</p>
          </div>
        }
      />
    </div>
  );
}
