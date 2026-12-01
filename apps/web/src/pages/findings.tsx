import { useEffect, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { Badge, type BadgeTone, Button, Cell, Column, PageHeader, Row, Select, Table, TableBody, TableHeader } from "@test-bench/ui";
import { ApiError, errorMessage } from "../api";
import {
  type Finding,
  type FindingFilters,
  type FindingsPage as Page,
  findingsApi,
  formatDay,
  locationText,
  overdue,
  SEVERITIES,
  SEVERITY_LABEL,
  STATUS_LABEL,
  STATUSES,
  statusText,
} from "../api-findings";
import { formatTime, LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import type { Location } from "../router";
import { navigate } from "../router";
import { FindingDialog } from "./finding-dialog";

const PAGE = 50;
const MAX_BYTES = 20 * 1024 * 1024;
const ALL = "all";
const OWNER = "owner:";
// Keys carry a prefix too, so a requirement or risk called "all" never meets the All item's key.
const KEY = "key:";
const TOO_LARGE = "The file is larger than 20 MB. Split it and upload the parts.";
const SEVERITY_TONE: Record<Finding["severity"], BadgeTone> = { critical: "danger", high: "danger", medium: "warning", low: "info", info: "neutral" };
const STATUS_ITEMS = [{ id: ALL, label: "All statuses" }, ...STATUSES.map((status) => ({ id: status as string, label: STATUS_LABEL[status] }))];
const SEVERITY_ITEMS = [{ id: ALL, label: "All severities" }, ...SEVERITIES.map((severity) => ({ id: severity as string, label: SEVERITY_LABEL[severity] }))];

/** The address is untrusted: a value the server would answer 400 for counts as no filter. */
function readFilters(query: URLSearchParams): FindingFilters {
  const status = query.get("status") ?? "";
  const severity = query.get("severity") ?? "";
  const owner = query.get("owner") ?? "";
  const requirement = (query.get("requirement") ?? "").trim();
  const risk = (query.get("risk") ?? "").trim();
  return {
    status: STATUSES.includes(status as never) ? status : undefined,
    severity: SEVERITIES.includes(severity as never) ? severity : undefined,
    owner: owner.length >= 1 && owner.length <= 80 ? owner : undefined,
    requirement: requirement.length >= 1 && requirement.length <= 60 ? requirement : undefined,
    risk: risk.length >= 1 && risk.length <= 60 ? risk : undefined,
  };
}

/** The first page loads with `key` (name every filter in it); "Load more" appends the next 50. Another filter's rows never show. */
function usePagedFindings(projectId: string, filters: FindingFilters) {
  const key = `findings:${projectId}:${JSON.stringify(filters)}`;
  // The answer carries its key and never rejects, so a stale page or error of the previous key is never read as this one's.
  const first = useResource<{ key: string; page?: Page; error?: unknown }>(
    () => findingsApi.list(projectId, { ...filters, limit: PAGE, offset: 0 }).then((page) => ({ key, page }), (error) => ({ key, error })),
    key,
  );
  // `last` is how many rows the latest answer held; `patches` are findings changed in the dialog, shown in place.
  const [more, setMore] = useState<{ page?: Page; items: Finding[]; last?: number; patches: Record<string, Finding> }>({ items: [], patches: {} });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>();
  const current = first.data?.key === key ? first.data : undefined;
  const page = current?.page;
  // A reload gives a new page object, which drops the appended rows and the patches (the first page is read again).
  const own = more.page === page ? more : { items: [], last: undefined, patches: {} };
  // The next offset counts raw rows, so a de-duplicated list never asks for the same page again.
  const raw = (page?.items.length ?? 0) + own.items.length;
  // A finding stored while paging shifts the offsets; a repeated id shows once.
  const items = [...new Map([...(page?.items ?? []), ...own.items].map((item) => [item.id, own.patches[item.id] ?? item])).values()];
  const hasMore = Boolean(page) && raw < page!.total && (own.last ?? page!.items.length) >= PAGE;
  const loadMore = () => {
    setLoadingMore(true);
    setMoreError(undefined);
    findingsApi
      .list(projectId, { ...filters, limit: PAGE, offset: raw })
      .then((next) => setMore((previous) => ({ page, items: [...(previous.page === page ? previous.items : []), ...next.items], last: next.items.length, patches: previous.page === page ? previous.patches : {} })), setMoreError)
      .finally(() => setLoadingMore(false));
  };
  /** A saved change replaces its row in place, so the rows "Load more" added stay and the row keeps its place and focus. */
  const patch = (item: Finding) => setMore((previous) => ({ ...(previous.page === page ? previous : { items: [] }), page, patches: { ...(previous.page === page ? previous.patches : {}), [item.id]: item } }));
  return { page, items, total: page?.total ?? 0, left: (page?.total ?? 0) - raw, hasMore, loading: !current, error: current?.error, reload: first.reload, loadMore, loadingMore, moreError, patch };
}

/** TB-081a: one row per finding of the project, filters in the address, a dialog for the details and the changes. */
export function FindingsPage({ location }: { location: Location }) {
  const { projectId } = useProject();
  if (!projectId)
    return (
      <>
        <PageHeader title="Security findings" />
        <NoProject />
      </>
    );
  return <Register projectId={projectId} location={location} />;
}

function Register({ projectId, location }: { projectId: string; location: Location }) {
  const { can } = useMe();
  const mayImport = can(projectId, "defects.write");
  const filters = readFilters(location.query);
  const filtered = Object.values(filters).some(Boolean);
  const set = (updates: Record<string, string | undefined>) => navigate("findings", { ...Object.fromEntries(location.query), ...updates });
  const list = usePagedFindings(projectId, filters);
  const [open, setOpen] = useState<string | null>(null);
  // The owner choices do not depend on the other filters; keep the last list while a new page loads.
  const [known, setKnown] = useState<string[]>([]);
  const fromServer = list.page?.owners;
  if (fromServer && fromServer.join("\n") !== known.join("\n")) setKnown(fromServer);
  const owners = filters.owner && !known.includes(filters.owner) ? [...known, filters.owner] : known;
  // Same for the requirement and risk choices, which also ignore the other filters.
  const [knownRequirements, setKnownRequirements] = useState<string[]>([]);
  const [knownRisks, setKnownRisks] = useState<string[]>([]);
  const requirementsFromServer = list.page?.requirements;
  if (requirementsFromServer && requirementsFromServer.join("\n") !== knownRequirements.join("\n")) setKnownRequirements(requirementsFromServer);
  const risksFromServer = list.page?.risks;
  if (risksFromServer && risksFromServer.join("\n") !== knownRisks.join("\n")) setKnownRisks(risksFromServer);
  const requirements = filters.requirement && !knownRequirements.includes(filters.requirement) ? [...knownRequirements, filters.requirement] : knownRequirements;
  const risks = filters.risk && !knownRisks.includes(filters.risk) ? [...knownRisks, filters.risk] : knownRisks;
  const today = new Date();

  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const attempted = useRef(false);
  // The button is disabled while the import runs, which drops focus; put it back when the attempt ends.
  useEffect(() => {
    if (!pending && attempted.current) button.current?.focus();
    attempted.current = pending;
  }, [pending]);

  async function importFile(file: File) {
    if (file.size > MAX_BYTES) return setMessage({ ok: false, text: TOO_LARGE });
    setPending(true);
    setMessage(undefined);
    try {
      const done = await findingsApi.importFile(projectId, file);
      setMessage({ ok: true, text: `Added ${done.added}, seen ${done.seen}, reopened ${done.reopened}, skipped ${done.skipped}` });
      list.reload();
    } catch (failure) {
      setMessage({ ok: false, text: failure instanceof ApiError && failure.message === "body-too-large" ? TOO_LARGE : errorMessage(failure) });
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Security findings"
        description="Scanner results, one row per finding"
        help={helpText("findings.page")}
        actions={
          mayImport && (
            <>
              <Button ref={button} variant="secondary" size="sm" isDisabled={pending} onPress={() => input.current?.click()}>
                <Upload aria-hidden="true" />
                {pending ? "Uploading…" : "Upload SARIF"}
              </Button>
              <input
                ref={input}
                type="file"
                name="sarif"
                accept=".sarif,.json"
                className="sr-only"
                aria-label="SARIF file"
                tabIndex={-1}
                disabled={pending}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void importFile(file);
                }}
              />
            </>
          )
        }
      />
      <div className="flex flex-wrap items-end gap-2.5">
        <Select
          label="Status"
          help={helpText("findings.status")}
          className="w-44 max-w-full"
          items={STATUS_ITEMS}
          selectedKey={filters.status ?? ALL}
          onSelectionChange={(key) => set({ status: key === ALL ? undefined : String(key) })}
        />
        <Select
          label="Severity"
          help={false}
          className="w-44 max-w-full"
          items={SEVERITY_ITEMS}
          selectedKey={filters.severity ?? ALL}
          onSelectionChange={(key) => set({ severity: key === ALL ? undefined : String(key) })}
        />
        <Select
          label="Owner"
          help={false}
          className="w-48 max-w-full"
          // Names carry a prefix so that an owner called "all" never meets the All item's key.
          items={[{ id: ALL, label: "All owners" }, ...owners.map((name) => ({ id: OWNER + name, label: name }))]}
          selectedKey={filters.owner ? OWNER + filters.owner : ALL}
          onSelectionChange={(key) => set({ owner: key === ALL ? undefined : String(key).slice(OWNER.length) })}
        />
        <Select
          label="Requirement"
          help={false}
          className="w-48 max-w-full"
          items={[{ id: ALL, label: "All requirements" }, ...requirements.map((name) => ({ id: KEY + name, label: name }))]}
          selectedKey={filters.requirement ? KEY + filters.requirement : ALL}
          onSelectionChange={(key) => set({ requirement: key === ALL ? undefined : String(key).slice(KEY.length) })}
        />
        <Select
          label="Risk"
          help={false}
          className="w-48 max-w-full"
          items={[{ id: ALL, label: "All risks" }, ...risks.map((name) => ({ id: KEY + name, label: name }))]}
          selectedKey={filters.risk ? KEY + filters.risk : ALL}
          onSelectionChange={(key) => set({ risk: key === ALL ? undefined : String(key).slice(KEY.length) })}
        />
      </div>
      {/* Always mounted so an upload's result and the count are announced and nothing jumps. */}
      <p role="status" className={"min-h-4 text-xs " + (message?.ok === false ? "text-danger-fg" : "text-success-fg")}>
        {message?.text}
      </p>
      <p aria-live="polite" className="min-h-4 text-xs text-fg-muted tabular-nums">
        {list.page && !list.error ? `Showing ${list.items.length} of ${list.total}` : ""}
      </p>
      <LoadState
        loading={list.loading}
        error={list.error}
        onRetry={list.reload}
        empty={!list.items.length}
        emptyText={filtered ? "No findings match these filters. Change or clear them." : "No findings yet. Upload a SARIF file or send one from CI."}
        emptyAction={
          filtered && (
            <Button variant="secondary" size="sm" onPress={() => set({ status: undefined, severity: undefined, owner: undefined, requirement: undefined, risk: undefined })}>
              Clear filters
            </Button>
          )
        }
      >
        <Table aria-label="Security findings">
          <TableHeader>
            <Column>Severity</Column>
            <Column isRowHeader>Title</Column>
            <Column>Location</Column>
            <Column>Tool and rule</Column>
            <Column>Status</Column>
            <Column>Owner</Column>
            <Column>Due</Column>
            <Column>Last seen</Column>
          </TableHeader>
          <TableBody items={list.items}>
            {(item) => (
              <Row id={item.id} onAction={() => setOpen(item.id)} className="cursor-default">
                <Cell>
                  <Badge tone={SEVERITY_TONE[item.severity]}>{SEVERITY_LABEL[item.severity]}</Badge>
                </Cell>
                <Cell className="max-w-xs min-w-40 font-semibold [overflow-wrap:anywhere]">
                  <span className="line-clamp-3">{item.title}</span>
                </Cell>
                <Cell className="max-w-56 font-mono text-fg-muted [overflow-wrap:anywhere]">
                  <span className="line-clamp-2">{locationText(item) || "—"}</span>
                </Cell>
                <Cell className="max-w-48 text-fg-muted [overflow-wrap:anywhere]">
                  <span className="line-clamp-2">
                    {item.tool} · {item.ruleId}
                  </span>
                </Cell>
                <Cell>
                  {statusText(item)}
                  {item.expired && <span className="block text-xs font-semibold text-warning-fg">Accepted risk expired</span>}
                </Cell>
                <Cell className="max-w-40 [overflow-wrap:anywhere]">{item.owner ?? "—"}</Cell>
                <Cell className="whitespace-nowrap">
                  {item.due ? formatDay(item.due) : "—"}
                  {overdue(item, today) && <span className="block text-xs font-bold text-danger-fg">Overdue</span>}
                </Cell>
                <Cell className="whitespace-nowrap text-fg-muted">{formatTime(item.lastSeen)}</Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </LoadState>
      {list.moreError !== undefined && (
        <p role="alert" className="text-xs text-danger-fg">
          {errorMessage(list.moreError)}
        </p>
      )}
      {list.hasMore && (
        <div>
          <Button variant="secondary" isDisabled={list.loadingMore} onPress={list.loadMore}>
            {list.loadingMore ? "Loading…" : `Load more (${list.left} left)`}
          </Button>
        </div>
      )}
      {open && <FindingDialog key={open} findingId={open} projectId={projectId} onClose={() => setOpen(null)} onChanged={list.patch} />}
    </>
  );
}
