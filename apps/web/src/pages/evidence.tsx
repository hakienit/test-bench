import { useState } from "react";
import { Activity, FileText, Image as ImageIcon, Video } from "lucide-react";
import { Badge, Button, Checkbox, EmptyState, ErrorBlock, Loading, PageHeader, Select, TextField } from "@test-bench/ui";
import { ApiError, artifactUrl, errorMessage, MESSAGES } from "../api";
import { evidenceApi, type GalleryFilters, KINDS, type ListedArtifact, REVIEW_STATES } from "../api-evidence";
import { NoProject, formatTime } from "../components";
import { altText, EvidencePreview, PAGE, stepLabel, usePagedEvidence } from "../evidence-preview";
import { helpText } from "../help-texts";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, type Location, navigate } from "../router";
import { runTag } from "../run-ui";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ALL = "all";
const ENV = "env:";
const KIND_ITEMS = [{ id: ALL, label: "All kinds" }, ...KINDS.map((kind) => ({ id: kind as string, label: kind }))];
const REVIEW_ITEMS = [{ id: ALL, label: "Any" }, { id: "pending", label: "To review" }, { id: "accepted", label: "Accepted" }];

/** The address is untrusted: a value the server would answer 400 for counts as no filter. */
function readFilters(query: URLSearchParams): GalleryFilters {
  const kind = query.get("kind") ?? "";
  const environment = query.get("environment") ?? "";
  const from = query.get("from") ?? "";
  const to = query.get("to") ?? "";
  return {
    kind: KINDS.includes(kind as never) ? kind : undefined,
    failed: query.get("failed") === "1" ? "1" : undefined,
    environment: environment.length >= 1 && environment.length <= 100 ? environment : undefined,
    from: DAY.test(from) ? from : undefined,
    to: DAY.test(to) ? to : undefined,
    review: REVIEW_STATES.includes(query.get("review") ?? "") ? query.get("review")! : undefined,
  };
}

/** Project gallery (TB-059b): every stored file, newest first, with filters in the address. */
export function EvidencePage({ location }: { location: Location }) {
  const { projectId } = useProject();
  if (!projectId)
    return (
      <>
        <PageHeader title="Evidence" />
        <NoProject />
      </>
    );
  return <Gallery projectId={projectId} location={location} />;
}

const ICONS: Record<string, typeof FileText> = { screenshot: ImageIcon, "visual-diff": ImageIcon, video: Video, trace: Activity };

function Gallery({ projectId, location }: { projectId: string; location: Location }) {
  const { hosted } = useMe();
  const filters = readFilters(location.query);
  const filtered = Object.values(filters).some(Boolean);
  const set = (updates: Record<string, string | undefined>) => navigate("evidence", { ...Object.fromEntries(location.query), ...updates });
  const list = usePagedEvidence(
    (offset) => evidenceApi.projectArtifacts(projectId, { ...filters, limit: PAGE, offset }),
    `evidence:${projectId}:${JSON.stringify(filters)}`,
  );
  const [open, setOpen] = useState<number | null>(null);
  // The filter choices do not depend on the other filters; keep the last list while a new page loads.
  const [known, setKnown] = useState<string[]>([]);
  const fromServer = list.page?.environments;
  if (fromServer && fromServer.join("\n") !== known.join("\n")) setKnown(fromServer);
  const environments = filters.environment && !known.includes(filters.environment) ? [...known, filters.environment] : known;
  // A 400 on `range` belongs to the To field, not to the page.
  const rangeError = list.error instanceof ApiError && list.error.field === "range" ? MESSAGES["invalid-range"] : undefined;
  const error = rangeError ? undefined : list.error;

  return (
    <>
      <PageHeader title="Evidence" description="Files tests and testers left, newest first" help={helpText("evidence.filters")} />
      <div className="flex flex-wrap items-end gap-2.5">
        <Select
          label="Kind"
          help={false}
          className="w-44 max-w-full"
          items={KIND_ITEMS}
          selectedKey={filters.kind ?? ALL}
          onSelectionChange={(key) => set({ kind: key === ALL ? undefined : String(key) })}
        />
        <Select
          label="Review"
          help={helpText("evidence.review")}
          className="w-40 max-w-full"
          items={REVIEW_ITEMS}
          selectedKey={filters.review ?? ALL}
          onSelectionChange={(key) => set({ review: key === ALL ? undefined : String(key) })}
        />
        <Select
          label="Environment"
          help={false}
          className="w-48 max-w-full"
          // Names carry a prefix so that an environment called "all" never meets the All item's key.
          items={[{ id: ALL, label: "All environments" }, ...environments.map((name) => ({ id: ENV + name, label: name }))]}
          selectedKey={filters.environment ? ENV + filters.environment : ALL}
          onSelectionChange={(key) => set({ environment: key === ALL ? undefined : String(key).slice(ENV.length) })}
        />
        <TextField label="From" help={false} type="date" name="from" className="w-40 max-w-full" value={filters.from ?? ""} onChange={(value) => set({ from: value || undefined })} />
        <TextField
          label="To"
          help={false}
          type="date"
          name="to"
          className="w-40 max-w-full"
          value={filters.to ?? ""}
          onChange={(value) => set({ to: value || undefined })}
          isInvalid={Boolean(rangeError)}
          errorMessage={rangeError}
        />
        <Checkbox help={false} isSelected={filters.failed === "1"} onChange={(on) => set({ failed: on ? "1" : undefined })}>
          Failed only
        </Checkbox>
      </div>
      <p aria-live="polite" className="min-h-4 text-xs text-fg-muted tabular-nums">
        {list.page && !rangeError ? `Showing ${list.items.length} of ${list.total}` : ""}
      </p>
      {error ? (
        <ErrorBlock onRetry={list.reload}>{errorMessage(error, hosted)}</ErrorBlock>
      ) : list.loading ? (
        <Loading />
      ) : rangeError ? null : !list.items.length ? (
        <EmptyState
          action={
            filtered && (
              <Button variant="secondary" size="sm" onPress={() => set({ kind: undefined, failed: undefined, environment: undefined, from: undefined, to: undefined, review: undefined })}>
                Clear filters
              </Button>
            )
          }
        >
          {filtered ? "No evidence matches these filters. Change or clear them." : "No evidence yet. Run a suite or attach evidence to a manual test, and it shows here."}
        </EmptyState>
      ) : (
        <ul aria-label="Evidence" className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3">
          {list.items.map((item, index) => (
            <Card key={item.id} item={item} onOpen={() => setOpen(index)} review={Boolean(filters.review)} />
          ))}
        </ul>
      )}
      {list.moreError !== undefined && (
        <p role="alert" className="text-xs text-danger-fg">
          {errorMessage(list.moreError, hosted)}
        </p>
      )}
      {list.items.length < list.total && (
        <div>
          <Button variant="secondary" isDisabled={list.loadingMore} onPress={list.loadMore}>
            {list.loadingMore ? "Loading…" : `Load more (${list.total - list.items.length} left)`}
          </Button>
        </div>
      )}
      <EvidencePreview items={list.items} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />
    </>
  );
}

function Card({ item, onOpen, review }: { item: ListedArtifact; onOpen: () => void; review: boolean }) {
  const Icon = ICONS[item.kind] ?? FileText;
  return (
    <li className="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full flex-col gap-1.5 rounded-xl border border-border bg-surface p-2 text-left text-[11px] outline-none hover:border-border-strong focus-visible:ring-2 focus-visible:ring-focus"
      >
        <span className="flex h-24 w-full items-center justify-center overflow-hidden rounded-md bg-canvas text-fg-muted">
          {item.type.startsWith("image/") ? (
            <img src={artifactUrl(item.id)} alt={altText(item)} loading="lazy" className="max-h-full max-w-full object-contain" />
          ) : (
            <span className="flex flex-col items-center gap-1">
              <Icon aria-hidden="true" className="size-6" />
              <span>{item.kind}</span>
            </span>
          )}
        </span>
        <span className="truncate font-semibold text-heading" title={item.name}>
          {item.name}
        </span>
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-fg-muted">
          <span className="font-mono">{item.caseKey ?? "No case"}</span>
          <span>{stepLabel(item.step)}</span>
          {item.failed && <Badge tone="danger">failed</Badge>}
        </span>
        <span className="text-fg-muted">{formatTime(item.createdAt)}</span>
      </button>
      {review && (
        <div className="flex flex-col gap-0.5 px-1 text-[11px] text-fg-muted [overflow-wrap:anywhere]">
          <span className={item.baselinePath ? "font-mono" : undefined}>{item.baselinePath ? `Baseline: ${item.baselinePath}` : "Baseline path not recorded"}</span>
          {item.baselineAccepted && (
            <span className="text-fg">
              {item.baselineAccepted.by ? `Accepted by ${item.baselineAccepted.by} on ${formatTime(item.baselineAccepted.at)}` : `Accepted on ${formatTime(item.baselineAccepted.at)}`}
            </span>
          )}
          {item.runId && (
            <a
              href={href("runs/" + item.runId, { tab: "evidence" })}
              aria-label={`Review in run ${runTag(item.runId)}: ${item.name}`}
              className="w-fit rounded-sm font-bold text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              Review in run
            </a>
          )}
        </div>
      )}
    </li>
  );
}
