import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Copy, Pencil, Play, Plus, Trash2, Upload } from "lucide-react";
import {
  Badge,
  type BadgeTone,
  Button,
  Dialog,
  HistoryStrip,
  PageHeader,
  Panel,
  SectionLabel,
  SegmentedControl,
  Select,
  StatusIcon,
  TextField,
} from "@test-bench/ui";
import { dashboardApi, errorMessage, runsApi, type CatalogEntry } from "../api";
import { type TestCase, testApi } from "../api-testing";
import { ConfirmDialog } from "../components";
import { useResource } from "../hooks";
import { useProject } from "../project-context";
import { href, type Location, navigate } from "../router";
import { ago, runTag } from "../run-ui";
import { CaseDialog, Requirements, TraceabilityView } from "./case-forms";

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
    item?.preconditions.length ? "Preconditions:\n" + item.preconditions.map((line) => "- " + line).join("\n") : "",
    item?.steps.length ? "Steps:\n" + item.steps.map((step, index) => `${index + 1}. ${step.action} — expected: ${step.expected}`).join("\n") : "",
    entry.history.length ? "Last runs, newest first: " + entry.history.map((run) => run.status).join(", ") : "No automated runs yet.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Draft 1 frame (e): the case catalog with saved views, inline history and the case drawer. */
export function CasesPage({ location }: { location: Location }) {
  const { projectId, loading } = useProject();
  if (!projectId)
    return (
      <>
        <PageHeader title="Test cases" />
        {!loading && (
          <Panel>
            <p className="text-[13px] text-fg-muted">
              Create a project first on{" "}
              <a className="font-bold text-accent-fg underline" href={href("projects")}>
                Projects
              </a>
              .
            </p>
          </Panel>
        )}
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
  const owner = query.get("owner");
  const open = query.get("case");
  const set = (updates: Record<string, string | undefined>) =>
    navigate("cases", { ...Object.fromEntries(query), ...updates });

  const catalog = useResource(() => dashboardApi.catalog(projectId), projectId);
  const cases = useResource(() => testApi.cases(projectId), projectId + "-cases");
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(SHOWN);
  const [editing, setEditing] = useState<TestCase | "new" | null>(null);
  const [notice, setNotice] = useState("");
  const table = useRef<HTMLTableSectionElement>(null);
  const reload = () => (catalog.reload(), cases.reload());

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
      // "-" in the URL means cases without an owner (empty values are dropped from the hash).
      (owner === null || entry.owner === (owner === "-" ? "" : owner)) &&
      (!q ||
        entry.key.toLowerCase().includes(q) ||
        entry.title.toLowerCase().includes(q) ||
        byKey.get(entry.key)?.steps.some((step) => (step.action + " " + step.expected).toLowerCase().includes(q))),
  );
  useEffect(() => setShown(SHOWN), [view, folder, type, q]);
  const entry = open ? all.find((item) => item.key === open) : undefined;

  const copyBrief = () =>
    void navigator.clipboard
      ?.writeText(
        [`Test cases (${filtered.length})${view ? " · " + VIEWS[view]?.label : ""}${folder ? " · " + folder : ""}`, ...filtered.slice(0, SHOWN).map((item) => `${item.key} [${lastResult(item)[1]}] ${item.title}`)].join("\n"),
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
          catalog.data ? (folder ? `${filtered.length} in ${folder} · ${all.length} total` : `${filtered.length} shown · ${all.length} total`) : undefined
        }
        actions={
          <>
            <SegmentedControl
              label="Case views"
              value={tab}
              onChange={(id) => set({ tab: id === "cases" ? undefined : id, case: undefined })}
              items={[
                { id: "cases", label: "Cases" },
                { id: "requirements", label: "Requirements" },
                { id: "traceability", label: "Traceability" },
              ]}
            />
            <a
              href={href("import")}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-xs font-bold text-fg outline-none hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-focus"
            >
              <Upload aria-hidden="true" className="size-3.5" />
              Import
            </a>
            <Button variant="secondary" onPress={copyBrief}>
              <Copy aria-hidden="true" />
              Copy agent brief
            </Button>
            <Button onPress={() => setEditing("new")}>
              <Plus aria-hidden="true" />
              New case
            </Button>
          </>
        }
      />
      {notice && (
        <p role="status" className="text-xs text-success-fg">
          {notice}
        </p>
      )}
      {tab === "requirements" ? (
        <Requirements projectId={projectId} />
      ) : tab === "traceability" ? (
        <TraceabilityView projectId={projectId} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2.5">
            <TextField label="Search" hideLabel placeholder="Search ID, title, step text" className="w-[260px]" value={search} onChange={setSearch} />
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
                className="w-48"
                items={[{ id: "all", label: "Module: All" }, ...modules.map((name) => ({ id: name, label: name }))]}
                selectedKey={folder || "all"}
                onSelectionChange={(key) => set({ module: key === "all" ? undefined : String(key) })}
              />
            ) : null}
            <Select
              label="Last result"
              hideLabel
              className="w-40"
              items={[{ id: "any", label: "Last result: Any" }, ...Object.entries(VIEWS).map(([id, item]) => ({ id, label: "Last result: " + item.label }))]}
              selectedKey={view || "any"}
              onSelectionChange={(key) => set({ view: key === "any" ? undefined : String(key) })}
            />
            <Select
              label="Type"
              hideLabel
              className="w-36"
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
              label="Owner"
              hideLabel
              className="w-36"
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
            {catalog.error ? (
              <p role="alert" className="px-4 py-3 text-xs text-danger-fg">
                {errorMessage(catalog.error)}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table aria-label="Test cases" className="w-full text-xs" onKeyDown={onRowKey}>
                  <thead>
                    <tr className="text-left text-fg-muted">
                      {["ID", "Title", "Type", "Last", "Last 10 runs", "Owner"].map((label) => (
                        <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold whitespace-nowrap">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody ref={table}>
                    {filtered.slice(0, shown).map((item) => {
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
                          <td className="border-b border-border px-2.5 py-2">{item.title}</td>
                          <td className="border-b border-border px-2.5 py-2 whitespace-nowrap">{typeLabel(item)}</td>
                          <td className="border-b border-border px-2.5 py-2">
                            <Badge tone={tone}>{word}</Badge>
                          </td>
                          <td className="border-b border-border px-2.5 py-2">
                            <HistoryStrip label={`Last ${item.history.length} runs, oldest first`} items={strip(item)} />
                          </td>
                          <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{item.owner || "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {catalog.loading && !catalog.data && <p className="px-4 py-3 text-xs text-fg-muted">Loading…</p>}
            {catalog.data && !filtered.length && (
              <div className="flex items-center gap-3 px-4 py-3 text-xs text-fg-muted">
                No cases match these filters.
                <Button variant="secondary" size="sm" onPress={() => (setSearch(""), navigate("cases"))}>
                  Clear filters
                </Button>
              </div>
            )}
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
  isOpen: boolean;
  missing: boolean;
  openKey: string | null;
  onClose: () => void;
  onEdit: (item: TestCase) => void;
  onDeleted: () => void;
}) {
  const suites = useResource(() => runsApi.suites(projectId), projectId + "-suites");
  const [message, setMessage] = useState<{ ok: boolean; text: string; runId?: string }>();
  const [deleting, setDeleting] = useState(false);
  useEffect(() => setMessage(undefined), [openKey]);
  const suite = entry && suites.data?.find((candidate) => candidate.kind === "playwright" && candidate.name === entry.suite);
  const runnable = suite && /^[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){0,2}[a-z]?$/.test(entry!.key);
  const [tone, word] = entry ? lastResult(entry) : (["neutral", ""] as [BadgeTone, string]);
  const flips = entry?.flips ?? 0;

  return (
    <Dialog title={openKey ?? "Case"} placement="drawer" isOpen={isOpen} onOpenChange={(value) => !value && onClose()}>
      {missing && <p>No case {openKey} in this project.</p>}
      {entry && (
        <div className="flex flex-col gap-3 text-xs text-fg">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={tone}>
              Last: {word}
              {entry.latestAt ? " · " + ago(entry.latestAt) : ""}
            </Badge>
            {entry.manual && <Badge tone="neutral">Manual: {entry.manual.status}</Badge>}
          </div>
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
              </>
            )}
            {entry.file && (
              <>
                <dt className="text-fg-muted">Spec</dt>
                <dd className="font-mono text-[11px] break-all">{entry.file}</dd>
              </>
            )}
            {item?.requirementKeys.length ? (
              <>
                <dt className="text-fg-muted">Requirements</dt>
                <dd>{item.requirementKeys.join(", ")}</dd>
              </>
            ) : null}
          </dl>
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
          <SectionLabel>Steps</SectionLabel>
          {item?.steps.length ? (
            <ol>
              {item.steps.map((step, index) => (
                <li key={index} className="flex items-start gap-2.5 py-1.5">
                  <span aria-hidden="true" className="inline-grid size-5 shrink-0 place-items-center rounded-full bg-surface-muted text-[11px] font-extrabold text-fg-muted">
                    {index + 1}
                  </span>
                  <span>
                    <b>{step.action}</b>
                    <span className="block text-fg-muted">Expected: {step.expected}</span>
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-fg-muted">{entry.source === "auto" ? "Automated only: the steps live in the spec file." : "No steps written yet."}</p>
          )}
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
            {runnable && (
              <Button
                onPress={() =>
                  runsApi.start(suite!.id, { caseIds: [entry.key] }).then(
                    (run) => setMessage({ ok: true, text: `Queued ${run.label}.`, runId: run.id }),
                    (error) => setMessage({ ok: false, text: errorMessage(error) }),
                  )
                }
              >
                <Play aria-hidden="true" />
                Run this case
              </Button>
            )}
            {item && (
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
              <a
                href={href("manual")}
                className="inline-flex h-8 items-center rounded-lg border border-border-strong bg-surface px-3 text-xs font-bold text-fg outline-none hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-focus"
              >
                Open in Manual QC
              </a>
            )}
            {item && (
              <Button variant="ghost" onPress={() => setDeleting(true)}>
                <Trash2 aria-hidden="true" />
                Delete
              </Button>
            )}
          </div>
          <ConfirmDialog
            title={"Delete " + entry.key + "?"}
            body="Its versions are deleted too. Cycles that already ran it keep their results."
            confirmLabel="Delete"
            isOpen={deleting}
            onOpenChange={setDeleting}
            onConfirm={async () => {
              await testApi.deleteCase(item!.id);
              onDeleted();
            }}
          />
        </div>
      )}
    </Dialog>
  );
}
