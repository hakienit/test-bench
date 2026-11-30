import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Copy, Pencil, Play, Plus, Trash2, Upload } from "lucide-react";
import {
  Badge,
  type BadgeTone,
  Button,
  Dialog,
  EmptyState,
  ErrorBlock,
  HelpTip,
  HistoryStrip,
  LinkButton,
  PageHeader,
  Panel,
  ScrollArea,
  SectionLabel,
  SegmentedControl,
  Select,
  StatusIcon,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextField,
} from "@test-bench/ui";
import { dashboardApi, errorMessage, runsApi, type CatalogEntry } from "../api";
import { documentsApi, type ReviewFlag } from "../api-documents";
import { EXECUTION_TYPES, type ShareItem, type TestCase, testApi } from "../api-testing";
import { ConfirmDialog, LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, type Location, navigate } from "../router";
import { ago, runTag } from "../run-ui";
import { environmentName, needsConfirmation, ProductionConfirm } from "../production-confirm";
import { AutomatedSummary, StepStatus, storedSteps, useCaseAutomated } from "./case-automated";
import { CaseEvidenceTab } from "./case-evidence";
import { FlakyTrend } from "./case-flaky";
import { CaseDialog, Requirements, TraceabilityView } from "./case-forms";
import { CaseReview } from "./case-review";
import { OfflineBanner, useShareStatus } from "./share";
import { LineBlock } from "./step-table";

const SHOWN = 200;
const VIEWS: Record<string, { label: string; match: (entry: CatalogEntry) => boolean }> = {
  failing: { label: "Failed", match: (entry) => entry.latest === "failed" },
  flaky: { label: "Flaky", match: (entry) => isFlaky(entry) },
  passing: { label: "Passed", match: (entry) => entry.latest === "passed" },
  "never-run": { label: "No result", match: (entry) => neverRun(entry) },
};
const TYPES: Record<string, (entry: CatalogEntry) => boolean> = {
  auto: (entry) => entry.source === "auto",
  manual: (entry) => entry.source === "manual",
  both: (entry) => entry.source === "both",
};

// Same rules as the server's catalog (packages/core/src/dashboard.ts).
const isFlaky = (entry: CatalogEntry) => entry.flips >= 2 || entry.history.some((item) => item.status === "flaky");
const neverRun = (entry: CatalogEntry) => entry.latest === null && entry.manual === null;
/** Folder, else suite, else the spec file's folder (imported runs have no suite). */
const module = (entry: CatalogEntry) => entry.folder || entry.suite || entry.file?.split(/[\\/]/).slice(-2, -1)[0] || "Other";
const typeLabel = (entry: CatalogEntry) => (entry.source === "both" ? "Auto + QC" : entry.source === "auto" ? "Auto" : "Manual");

function lastResult(entry: CatalogEntry): [BadgeTone, string] {
  if (entry.latest === "failed" || entry.manual?.status === "failed") return ["danger", "fail"];
  if (entry.latest === "flaky") return ["warning", "flaky"];
  if (entry.latest === "passed" || entry.manual?.status === "passed") return ["success", "pass"];
  if (entry.manual?.status === "blocked") return ["info", "blocked"];
  if (entry.latest === "skipped") return ["neutral", "skipped"];
  return ["neutral", "no result"];
}

/** Ten squares, oldest to newest; empty squares for runs that never happened. */
const strip = (entry: CatalogEntry) => [
  ...Array.from({ length: 10 - entry.history.length }, (_, index) => ({ id: "none-" + index, status: "none" })),
  ...[...entry.history].reverse().map((item, index) => ({ id: item.runId + index, status: item.status, title: runTag(item.runId) + " " + item.status })),
];

/** A plain-text brief an agent or a colleague can work from. */
function brief(entry: CatalogEntry, item?: TestCase) {
  return [
    `Case ${entry.key}: ${entry.title}`,
    `Module: ${module(entry)} · Type: ${typeLabel(entry)}${item ? " · Priority: " + item.priority : ""}${entry.owner ? " · Owner: " + entry.owner : ""}`,
    entry.file ? `Spec: ${entry.file}` : "",
    item?.objective ? "Objective: " + item.objective : "",
    item?.preconditions.length ? "Preconditions:\n" + item.preconditions.map((line) => "- " + line).join("\n") : "",
    item?.testData.length ? "Test data:\n" + item.testData.map((line) => "- " + line).join("\n") : "",
    item?.steps.length
      ? "Steps:\n" + item.steps.map((step) => `${step.number}. ${step.action}${step.data ? " (data: " + step.data + ")" : ""} — expected: ${step.expected}`).join("\n")
      : "",
    item?.postconditions.length ? "Postconditions:\n" + item.postconditions.map((line) => "- " + line).join("\n") : "",
    entry.history.length ? "Last runs, newest first: " + entry.history.map((run) => run.status).join(", ") : "No automated runs yet.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The "Conflict" / "Not shared yet" mark of a case a sync left alone, and its last author. */
function ShareMarks({ mark, author }: { mark: ShareItem | undefined; author?: string }) {
  return (
    <>
      {mark?.state === "conflict" && <Badge tone="warning" className="ml-2">Conflict</Badge>}
      {mark?.state === "pending" && <Badge className="ml-2">Not shared yet</Badge>}
      {author && <span className="block text-[11px] text-fg-muted">Last change by {author}</span>}
    </>
  );
}

/** Draft 1 frame (e): the case catalog with saved views, inline history and the case drawer. */
export function CasesPage({ location }: { location: Location }) {
  const { projectId } = useProject();
  if (!projectId)
    return (
      <>
        <PageHeader title="Test cases" />
        <NoProject />
      </>
    );
  return <Catalog projectId={projectId} location={location} />;
}

function Catalog({ projectId, location }: { projectId: string; location: Location }) {
  const query = location.query;
  const tab = query.get("tab") ?? "cases";
  const view = query.get("view") ?? "";
  const folder = query.get("module") ?? "";
  const type = query.get("type") ?? "";
  const execution = query.get("execution") ?? "";
  const owner = query.get("owner");
  const open = query.get("case");
  // `?requirement=<key>` opens that requirement's detail on the Requirements tab (links from search).
  const openRequirement = query.get("requirement");
  const set = (updates: Record<string, string | undefined>) =>
    navigate("cases", { ...Object.fromEntries(query), ...updates });

  const { can } = useMe();
  const catalog = useResource(() => dashboardApi.catalog(projectId), projectId);
  const cases = useResource(() => testApi.cases(projectId), projectId + "-cases");
  // The ranking is fetched in the Flaky view only (TB-083a).
  const rates = useResource(() => (view === "flaky" ? dashboardApi.flakyRates(projectId) : Promise.resolve({ items: [] })), projectId + "-flaky-rates-" + (view === "flaky"));
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(SHOWN);
  const [editing, setEditing] = useState<TestCase | "new" | null>(null);
  const [notice, setNotice] = useState("");
  const [requirementCount, setRequirementCount] = useState<number>();
  const table = useRef<HTMLTableSectionElement>(null);
  const share = useShareStatus(projectId);
  const reload = () => (catalog.reload(), cases.reload(), share.reload());
  // Cases a sync left alone, by local case id.
  const marks = new Map((share.data?.items ?? []).filter((mark) => mark.caseId).map((mark) => [mark.caseId, mark]));
  const markOf = (key: string): ShareItem | undefined => marks.get(byKey.get(key)?.id ?? null);

  const all = catalog.data ?? [];
  const modules = [...new Set(all.map(module))].sort();
  const owners = [...new Set(all.map((entry) => entry.owner).filter(Boolean))].sort();
  const q = search.trim().toLowerCase();
  const byKey = new Map((cases.data ?? []).map((item) => [item.key, item]));
  const filtered = all.filter(
    (entry) =>
      (!view || VIEWS[view]?.match(entry)) &&
      (!folder || module(entry) === folder) &&
      (!type || TYPES[type]?.(entry)) &&
      // Entries without a case (automated-only) have no execution type and drop out.
      (!execution || byKey.get(entry.key)?.executionType === execution) &&
      // "-" in the URL means cases without an owner (empty values are dropped from the hash).
      (owner === null || entry.owner === (owner === "-" ? "" : owner)) &&
      (!q ||
        entry.key.toLowerCase().includes(q) ||
        entry.title.toLowerCase().includes(q) ||
        byKey.get(entry.key)?.steps.some((step) => (step.action + " " + step.expected).toLowerCase().includes(q))),
  );
  // Flaky view: ranked cases first in ranking order, the rest by key; the catalog's order while loading or after an error.
  const showRates = view === "flaky";
  const ranking = new Map((rates.data?.items ?? []).map((item, index) => [item.caseKey, { ...item, index }] as const));
  const ordered =
    showRates && !rates.loading && !rates.error
      ? [...filtered].sort((a, b) => (ranking.get(a.key)?.index ?? Infinity) - (ranking.get(b.key)?.index ?? Infinity) || a.key.localeCompare(b.key))
      : filtered;
  const rateCell = (key: string) => {
    if (rates.loading) return "…";
    if (rates.error) return "—";
    const rate = ranking.get(key);
    return rate ? `${Math.round(rate.rate * 100)}% (${rate.flaky} of ${rate.results})` : "None";
  };
  useEffect(() => setShown(SHOWN), [view, folder, type, execution, q]);
  const entry = open ? all.find((item) => item.key === open) : undefined;

  const copyBrief = () =>
    void navigator.clipboard
      ?.writeText(
        [`Test cases (${filtered.length})${view ? " · " + VIEWS[view]?.label : ""}${folder ? " · " + folder : ""}`, ...ordered.slice(0, SHOWN).map((item) => `${item.key} [${lastResult(item)[1]}] ${item.title}`)].join("\n"),
      )
      .then(() => setNotice(`Copied a brief of ${Math.min(filtered.length, SHOWN)} cases.`));

  // j/k move between rows (Draft 1); Enter follows the focused row's link.
  const onRowKey = (event: KeyboardEvent) => {
    if (event.key !== "j" && event.key !== "k" && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const links = [...(table.current?.querySelectorAll<HTMLElement>("a[data-row]") ?? [])];
    const index = links.indexOf(document.activeElement as HTMLElement);
    const next = links[event.key === "j" || event.key === "ArrowDown" ? index + 1 : Math.max(0, index - 1)];
    if (next) (event.preventDefault(), next.focus());
  };

  return (
    <>
      <PageHeader
        title="Test cases"
        description={
          tab === "requirements" ? (
            requirementCount === undefined ? undefined : `${requirementCount} requirement${requirementCount === 1 ? "" : "s"}`
          ) : catalog.data ? (folder ? `${filtered.length} in ${folder} · ${all.length} total` : `${filtered.length} shown · ${all.length} total`) : undefined
        }
        actions={
          <>
            <SegmentedControl
              label="Case views"
              value={tab}
              onChange={(id) => set({ tab: id === "cases" ? undefined : id, case: undefined, requirement: undefined })}
              items={[
                { id: "cases", label: "Cases" },
                { id: "requirements", label: "Requirements" },
                { id: "traceability", label: "Traceability" },
              ]}
            />
            {can(projectId, "cases.write") && (
              <LinkButton variant="secondary" href={href("import")}>
                <Upload aria-hidden="true" />
                Import cases
              </LinkButton>
            )}
            <span className="inline-flex h-8 items-center gap-0.5">
              <Button variant="secondary" onPress={copyBrief}>
                <Copy aria-hidden="true" />
                Copy agent brief
              </Button>
              <HelpTip subject="Copy agent brief">{helpText("cases.agentBrief")}</HelpTip>
            </span>
            {can(projectId, "cases.write") && (
              <Button onPress={() => setEditing("new")}>
                <Plus aria-hidden="true" />
                New case
              </Button>
            )}
          </>
        }
      />
      <OfflineBanner status={share.data} />
      {notice && (
        <p role="status" className="text-xs text-success-fg">
          {notice}
        </p>
      )}
      {tab === "requirements" ? (
        <Requirements projectId={projectId} openKey={openRequirement} onOpen={(key) => set({ requirement: key })} onCount={setRequirementCount} onLinked={reload} />
      ) : tab === "traceability" ? (
        <TraceabilityView projectId={projectId} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2.5">
            <TextField label="Search" hideLabel placeholder="Search ID, title, step text" className="w-full sm:w-[260px]" value={search} onChange={setSearch} />
            {modules.length > 1 && modules.length <= 4 ? (
              <SegmentedControl
                label="Module"
                value={folder || "all"}
                onChange={(id) => set({ module: id === "all" ? undefined : id })}
                items={[{ id: "all", label: "All" }, ...modules.map((name) => ({ id: name, label: name }))]}
              />
            ) : modules.length > 4 ? (
              <Select
                label="Module"
                hideLabel
                className="max-sm:min-w-32 max-sm:flex-1 sm:w-48"
                items={[{ id: "all", label: "Module: All" }, ...modules.map((name) => ({ id: name, label: name }))]}
                selectedKey={folder || "all"}
                onSelectionChange={(key) => set({ module: key === "all" ? undefined : String(key) })}
              />
            ) : null}
            <Select
              label="Last result"
              hideLabel
              className="max-sm:min-w-32 max-sm:flex-1 sm:w-40"
              items={[{ id: "any", label: "Last result: Any" }, ...Object.entries(VIEWS).map(([id, item]) => ({ id, label: "Last result: " + item.label }))]}
              selectedKey={view || "any"}
              onSelectionChange={(key) => set({ view: key === "any" ? undefined : String(key) })}
            />
            <Select
              label="Type"
              hideLabel
              className="max-sm:min-w-32 max-sm:flex-1 sm:w-36"
              items={[
                { id: "any", label: "Type: Any" },
                { id: "auto", label: "Type: Auto" },
                { id: "manual", label: "Type: Manual" },
                { id: "both", label: "Type: Auto + QC" },
              ]}
              selectedKey={type || "any"}
              onSelectionChange={(key) => set({ type: key === "any" ? undefined : String(key) })}
            />
            <Select
              label="Execution type"
              hideLabel
              help={false}
              className="max-sm:min-w-32 max-sm:flex-1 sm:w-56"
              items={[{ id: "any", label: "Execution: Any" }, ...EXECUTION_TYPES.map((item) => ({ id: item.id, label: "Execution: " + item.label }))]}
              selectedKey={execution || "any"}
              onSelectionChange={(key) => set({ execution: key === "any" ? undefined : String(key) })}
            />
            <Select
              label="Owner"
              hideLabel
              className="max-sm:min-w-32 max-sm:flex-1 sm:w-36"
              items={[
                { id: "*any", label: "Owner: Any" },
                ...owners.map((name) => ({ id: name, label: "Owner: " + name })),
                { id: "*none", label: "Owner: nobody" },
              ]}
              selectedKey={owner === null ? "*any" : owner === "-" ? "*none" : owner}
              onSelectionChange={(key) => set({ owner: key === "*any" ? undefined : key === "*none" ? "-" : String(key) })}
            />
          </div>

          <Panel padding="none">
            <LoadState
              loading={catalog.loading}
              error={catalog.error}
              onRetry={catalog.reload}
              inset
              empty={!catalog.data?.length}
              emptyText="No test cases yet."
              emptyAction={
                can(projectId, "cases.write") && (
                  <>
                    <Button variant="secondary" onPress={() => setEditing("new")}>
                      <Plus aria-hidden="true" />
                      New case
                    </Button>
                    <LinkButton variant="secondary" href={href("import")}>
                      <Upload aria-hidden="true" />
                      Import cases
                    </LinkButton>
                  </>
                )
              }
            >
              {showRates && Boolean(rates.error) && !rates.loading && (
                <ErrorBlock inset onRetry={rates.reload}>
                  Flaky rates could not be loaded.
                </ErrorBlock>
              )}
              <ScrollArea label="Test cases">
                <table aria-label="Test cases" className="w-full text-xs" onKeyDown={onRowKey}>
                  <thead>
                    <tr className="text-left text-fg-muted">
                      {["ID", "Title", "Type", "Last", "Last 10 runs", "Owner"].map((label) => (
                        <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold whitespace-nowrap">
                          {label}
                        </th>
                      ))}
                      {showRates && (
                        <th scope="col" className="border-b border-border px-2.5 py-[7px] font-bold whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            Flaky rate, 30 days
                            <HelpTip subject="Flaky rate, 30 days">{helpText("cases.flakyRate")}</HelpTip>
                          </span>
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody ref={table}>
                    {ordered.slice(0, shown).map((item) => {
                      const [tone, word] = lastResult(item);
                      return (
                        <tr
                          key={item.key}
                          onClick={(event) => !(event.target as HTMLElement).closest("a") && set({ case: item.key })}
                          className={"cursor-default " + (item.key === open ? "bg-accent-subtle" : "hover:bg-surface-muted")}
                        >
                          <td className="border-b border-border px-2.5 py-2 font-mono text-[11px] whitespace-nowrap">
                            <a
                              data-row
                              href={href("cases", { ...Object.fromEntries(query), case: item.key })}
                              className="rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
                            >
                              {item.key}
                            </a>
                          </td>
                          <td className="border-b border-border px-2.5 py-2">
                            {item.title}
                            <ShareMarks mark={markOf(item.key)} author={byKey.get(item.key)?.updatedBy} />
                          </td>
                          <td className="border-b border-border px-2.5 py-2 whitespace-nowrap">{typeLabel(item)}</td>
                          <td className="border-b border-border px-2.5 py-2">
                            <Badge tone={tone}>{word}</Badge>
                          </td>
                          <td className="border-b border-border px-2.5 py-2">
                            <HistoryStrip label={`Last ${item.history.length} runs, oldest first`} items={strip(item)} />
                          </td>
                          <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{item.owner || "—"}</td>
                          {showRates && <td className="border-b border-border px-2.5 py-2 whitespace-nowrap tabular-nums">{rateCell(item.key)}</td>}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </ScrollArea>
              {!filtered.length && (
                <EmptyState inset action={<Button variant="secondary" size="sm" onPress={() => (setSearch(""), navigate("cases"))}>Clear filters</Button>}>
                  No cases match these filters.
                </EmptyState>
              )}
            </LoadState>
            {filtered.length > shown && (
              <div className="flex items-center gap-3 px-4 py-2.5 text-xs text-fg-muted">
                Showing {shown} of {filtered.length}.
                <Button variant="secondary" size="sm" onPress={() => setShown(shown + SHOWN)}>
                  Show {Math.min(SHOWN, filtered.length - shown)} more
                </Button>
              </div>
            )}
          </Panel>
        </>
      )}

      <CaseDrawer
        projectId={projectId}
        entry={entry}
        item={entry ? byKey.get(entry.key) : undefined}
        mark={entry ? markOf(entry.key) : undefined}
        isOpen={Boolean(open)}
        missing={Boolean(open && catalog.data && !entry)}
        openKey={open}
        onClose={() => set({ case: undefined })}
        onEdit={(item) => setEditing(item)}
        onDeleted={() => (set({ case: undefined }), reload())}
      />
      <CaseDialog key={editing === "new" ? "new" : (editing?.id ?? "none")} projectId={projectId} value={editing} onClose={() => setEditing(null)} onSaved={reload} />
    </>
  );
}

function CaseDrawer({
  projectId,
  entry,
  item,
  mark,
  isOpen,
  missing,
  openKey,
  onClose,
  onEdit,
  onDeleted,
}: {
  projectId: string;
  entry: CatalogEntry | undefined;
  item: TestCase | undefined;
  mark: ShareItem | undefined;
  isOpen: boolean;
  missing: boolean;
  openKey: string | null;
  onClose: () => void;
  onEdit: (item: TestCase) => void;
  onDeleted: () => void;
}) {
  const suites = useResource(() => runsApi.suites(projectId), projectId + "-suites");
  // One request for the anchor lines ("FR-012 §3.2.1, p.7"), made only while a case is open.
  const requirements = useResource(() => (isOpen ? testApi.requirements(projectId) : Promise.resolve([])), projectId + "-drawer-requirements-" + isOpen);
  const { hosted, can, me, user } = useMe();
  // "To review" flags (TB-058d) quote requirement keys: internal accounts only, and only while a saved case is open.
  const internal = Boolean(me) && user?.kind !== "external";
  const flags = useResource(
    () => (isOpen && item && internal ? documentsApi.reviewFlags(projectId, { caseId: item.id }).then((answer) => answer.items) : Promise.resolve<ReviewFlag[]>([])),
    projectId + "-case-flags-" + (item ? item.id + "-" + item.version : "none") + "-" + internal,
  );
  const [message, setMessage] = useState<{ ok: boolean; text: string; runId?: string }>();
  const [deleting, setDeleting] = useState(false);
  // The production environment of the suite whose name must be typed before the case runs.
  const [confirming, setConfirming] = useState<string | null>(null);
  const automated = useCaseAutomated(item?.id);
  const automatedSteps = storedSteps(automated.data);
  const [tab, setTab] = useState("details");
  useEffect(() => (setMessage(undefined), setTab("details")), [openKey]);
  const suite = entry && suites.data?.find((candidate) => candidate.kind === "playwright" && candidate.name === entry.suite);
  const runnable = suite && /^[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){0,2}[a-z]?$/.test(entry!.key);
  const [tone, word] = entry ? lastResult(entry) : (["neutral", ""] as [BadgeTone, string]);
  const flips = entry?.flips ?? 0;
  const queued = (run: { id: string; label: string }) => setMessage({ ok: true, text: `Queued ${run.label}.`, runId: run.id });

  return (
    <Dialog title={openKey ?? "Case"} placement="drawer" isOpen={isOpen} onOpenChange={(value) => !value && onClose()}>
      {missing && <p>No case {openKey} in this project.</p>}
      {entry && (
        <Tabs selectedKey={tab} onSelectionChange={(key) => setTab(String(key))}>
          <TabList aria-label="Case sections">
            <Tab id="details">Details</Tab>
            {item && <Tab id="review">Review</Tab>}
            {item && internal && <Tab id="evidence">Evidence</Tab>}
          </TabList>
          <TabPanel id="details" className="flex flex-col gap-3 text-xs text-fg">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={tone}>
                Last: {word}
                {entry.latestAt ? " · " + ago(entry.latestAt) : ""}
              </Badge>
              {entry.manual && <Badge tone="neutral">Manual: {entry.manual.status}</Badge>}
              <ShareMarks mark={mark} />
              {mark?.state === "conflict" && (
                <a href={href("projects/" + projectId, { tab: "share" })} className="font-bold text-accent-fg hover:underline">
                  Resolve
                </a>
              )}
            </div>
            {item && flags.data?.length ? (
              <div role="status" className="flex flex-col gap-1.5 rounded-lg border border-warning-fg bg-warning-subtle px-3 py-2 text-warning-fg">
                {flags.data.map((flag) => (
                  <p key={flag.requirementId} className="[overflow-wrap:anywhere]">
                    To review: {flag.requirementKey} changed in version {flag.documentVersion} of {flag.documentName}
                  </p>
                ))}
                <div className="flex flex-wrap items-center gap-2">
                  {can(projectId, "cases.write") && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onPress={() =>
                        documentsApi.clearReviewFlags(item.id).then(flags.reload, (error) => setMessage({ ok: false, text: errorMessage(error, hosted) }))
                      }
                    >
                      Still valid
                    </Button>
                  )}
                  <span className="text-fg">Edit the case if the new text changes what it tests, or mark it Still valid.</span>
                </div>
              </div>
            ) : null}
            <h3 className="text-[15px] leading-snug font-extrabold text-heading">{entry.title}</h3>
            <dl className="grid grid-cols-[96px_1fr] gap-x-2.5 gap-y-1">
              <dt className="text-fg-muted">Module</dt>
              <dd>{module(entry)}</dd>
              <dt className="text-fg-muted">Owner</dt>
              <dd>{entry.owner || "Nobody yet"}</dd>
              <dt className="text-fg-muted">Type</dt>
              <dd>
                {typeLabel(entry)}
                {entry.suite ? ` (${entry.suite})` : ""}
              </dd>
              {item && (
                <>
                  <dt className="text-fg-muted">Priority</dt>
                  <dd>{item.priority}</dd>
                  <dt className="text-fg-muted">Version</dt>
                  <dd>
                    v{item.version} · {item.status}
                  </dd>
                  {item.updatedBy && (
                    <>
                      <dt className="text-fg-muted">Last change by</dt>
                      <dd>{item.updatedBy}</dd>
                    </>
                  )}
                  <dt className="text-fg-muted">Execution</dt>
                  <dd>
                    {EXECUTION_TYPES.find((type) => type.id === item.executionType)?.label ?? item.executionType}
                    {item.estimateMinutes ? ` · ${item.estimateMinutes} min` : ""}
                  </dd>
                  {item.automation && (
                    <>
                      <dt className="text-fg-muted">Automation</dt>
                      <dd className="[overflow-wrap:anywhere]">
                        <span className="font-mono text-[11px]">{item.automation.specFile}</span>
                        <span className="block">{item.automation.testTitle}</span>
                        {item.automation.commit && <span className="block font-mono text-[11px] text-fg-muted">{item.automation.commit}</span>}
                        {item.automation.forVersion < item.version && (
                          <span className="block text-warning-fg">{`Automation written for v${item.automation.forVersion}, case is v${item.version}`}</span>
                        )}
                      </dd>
                    </>
                  )}
                </>
              )}
              {entry.file && (
                <>
                  <dt className="text-fg-muted">Spec</dt>
                  <dd className="font-mono text-[11px] [overflow-wrap:anywhere]">{entry.file}</dd>
                </>
              )}
              {item?.requirementKeys.length ? (
                <>
                  <dt className="text-fg-muted">Requirements</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    {item.requirementKeys.map((key, at) => {
                      const found = requirements.data?.find((requirement) => requirement.key === key);
                      const line = found?.anchor ? key + " " + found.anchor : key;
                      return (
                        <Fragment key={key}>
                          {at > 0 && ", "}
                          {found?.documentId ? (
                            <a href={href("documents/" + found.documentId + "/coverage", { requirement: key })} className="font-bold text-accent-fg underline">
                              {line}
                            </a>
                          ) : (
                            <span>{line}</span>
                          )}
                        </Fragment>
                      );
                    })}
                  </dd>
                </>
              ) : null}
              {item?.riskKeys.length ? (
                <>
                  <dt className="text-fg-muted">Risks</dt>
                  <dd>{item.riskKeys.join(", ")}</dd>
                </>
              ) : null}
            </dl>
            {item?.objective ? (
              <>
                <SectionLabel>Objective</SectionLabel>
                <p className="whitespace-pre-line [overflow-wrap:anywhere]">{item.objective}</p>
              </>
            ) : null}
            {item?.preconditions.length ? (
              <>
                <SectionLabel>Precondition</SectionLabel>
                <ul className="list-disc pl-4">
                  {item.preconditions.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </>
            ) : null}
            {item && <LineBlock title="Test data" lines={item.testData} />}
            <SectionLabel>Steps</SectionLabel>
            {item?.steps.length ? (
              <ol>
                {item.steps.map((step) => (
                  <li key={step.number} className="flex items-start gap-2.5 py-1.5">
                    <span aria-hidden="true" className="inline-grid size-5 shrink-0 place-items-center rounded-full bg-surface-muted text-[11px] font-extrabold text-fg-muted">
                      {step.number}
                    </span>
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <b>{step.action}</b>
                      {step.data && <span className="block text-fg-muted">Test data: {step.data}</span>}
                      <span className="block text-fg-muted">Expected: {step.expected}</span>
                    </span>
                    <StepStatus step={automatedSteps.get(step.number)} />
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-fg-muted">{entry.source === "auto" ? "Automated only: the steps live in the spec file." : "No steps written yet."}</p>
            )}
            <AutomatedSummary result={automated.data} error={automated.error} version={item?.version} stepNumbers={item?.steps.map((step) => step.number) ?? []} />
            {item && <LineBlock title="Postconditions" lines={item.postconditions} />}
            <SectionLabel>Last 10 runs · oldest → newest</SectionLabel>
            {entry.history.length ? (
              <>
                <HistoryStrip label={`Last ${entry.history.length} runs`} items={strip(entry)} />
                <p className="text-[11px] text-fg-muted">
                  {flips} flip{flips === 1 ? "" : "s"} in {entry.history.length}
                  {isFlaky(entry) ? ", flaky (2 or more flips, or a pass on retry)" : ", not flaky"}
                  {entry.latestRunId && (
                    <>
                      {" · "}
                      <a href={href("runs/" + entry.latestRunId)} className="font-bold text-accent-fg hover:underline">
                        latest run {runTag(entry.latestRunId)}
                      </a>
                    </>
                  )}
                </p>
              </>
            ) : (
              <p className="text-fg-muted">Never run by a suite.</p>
            )}
            <FlakyTrend key={entry.key} projectId={projectId} caseKey={entry.key} />
            {message && (
              <p role={message.ok ? "status" : "alert"} className={message.ok ? "text-success-fg" : "text-danger-fg"}>
                {message.text}{" "}
                {message.runId && (
                  <a href={href("runs/" + message.runId)} className="font-bold underline">
                    Open run
                  </a>
                )}
              </p>
            )}
            <div className="mt-1 flex flex-wrap gap-2">
              {runnable && can(projectId, "runs.start") && (
                <Button
                  onPress={() =>
                    runsApi.start(suite!.id, { caseIds: [entry.key] }).then(queued, async (error) => {
                      // A production environment answers 409; ask for its name, then start again with the confirmation.
                      // The 409 carries no ID: the retry confirms with the suite's environment.
                      const name = needsConfirmation(error) ? await environmentName(projectId, suite!.environmentId) : null;
                      if (name === null) setMessage({ ok: false, text: errorMessage(error, hosted) });
                      else setConfirming(name);
                    })
                  }
                >
                  <Play aria-hidden="true" />
                  Run this case
                </Button>
              )}
              {item && can(projectId, "cases.write") && (
                <Button variant="secondary" onPress={() => onEdit(item)}>
                  <Pencil aria-hidden="true" />
                  Edit
                </Button>
              )}
              <Button
                variant="secondary"
                onPress={() => void navigator.clipboard?.writeText(brief(entry, item)).then(() => setMessage({ ok: true, text: "Copied the agent brief." }))}
              >
                <Copy aria-hidden="true" />
                Copy agent brief
              </Button>
              {item && (
                <LinkButton variant="secondary" href={href("manual")}>
                  Open in Manual QC
                </LinkButton>
              )}
              {item && can(projectId, "cases.write") && (
                <Button variant="ghost" onPress={() => setDeleting(true)}>
                  <Trash2 aria-hidden="true" />
                  Delete
                </Button>
              )}
            </div>
            <ProductionConfirm
              environment={confirming}
              title="Run on production?"
              confirmLabel="Run this case"
              onConfirm={() => runsApi.start(suite!.id, { caseIds: [entry.key], confirmProduction: suite!.environmentId ?? undefined }).then(queued)}
              onClose={() => setConfirming(null)}
            />
            <ConfirmDialog
              title={"Delete " + entry.key + "?"}
              body="Its versions are deleted too. A case that is in a cycle cannot be deleted; mark it deprecated instead."
              confirmLabel="Delete"
              isOpen={deleting}
              onOpenChange={setDeleting}
              onConfirm={async () => {
                await testApi.deleteCase(item!.id);
                onDeleted();
              }}
            />
          </TabPanel>
          {item && (
            <TabPanel id="review">
              <CaseReview key={item.id + "-" + item.version} caseId={item.id} version={item.version} projectId={projectId} steps={item.steps} />
            </TabPanel>
          )}
          {item && internal && (
            <TabPanel id="evidence">
              <CaseEvidenceTab key={item.id + "-" + item.version} projectId={projectId} caseId={item.id} steps={item.steps} />
            </TabPanel>
          )}
        </Tabs>
      )}
    </Dialog>
  );
}
