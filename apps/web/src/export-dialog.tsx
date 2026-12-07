import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import { Button, ChoiceChips, Dialog, SectionLabel, Select, TextField } from "@test-bench/ui";
import { DEFAULT_STYLE, KIND_TITLES, PDF_ROW_LIMIT, PDF_SECONDS, REPORT_FORMATS, type ReportFormat, type ReportKind, type ReportStyle } from "@test-bench/reports/model";
import { ApiError, errorMessage, MESSAGES } from "./api";
import { useMe } from "./me-context";

Object.assign(MESSAGES, {
  "pdf-browser-missing": "PDF needs Chrome, Edge, Chromium or Brave on this computer. Export HTML instead and print it from your browser.",
  "pdf-failed": "The browser could not print the PDF. Export HTML and print it from the browser.",
});

const STYLES: Array<{ id: ReportStyle; name: string; text: string }> = [
  { id: "executive", name: "Executive brief", text: "The decision first: KPI tiles, charts and short lists. For managers and product owners." },
  { id: "formal", name: "Formal document", text: "Document control, numbered sections and tables, sign-off. For approval and audit; prints A4 with page numbers." },
  { id: "analysis", name: "Engineering analysis", text: "Dense and diagnostic: failure categories, error groups, retries, slowest cases, every result. Prints landscape." },
];

const LAYOUTS: Array<{ id: "import" | "workbook"; name: string; text: string }> = [
  { id: "import", name: "Import format", text: "The import template's columns, to edit and import again." },
  { id: "workbook", name: "Workbook with results", text: "One sheet with readable columns and one cycle's results, to paste into a team workbook." },
];

const NO_CYCLE = "none";

const FORMAT_NOTES: Record<ReportFormat, string> = {
  html: "One file that opens offline in any browser and prints to PDF.",
  pdf: "Printed from the HTML by Chrome, Edge, Chromium or Brave on this computer.",
  docx: "Word document in the formal layout, to edit before it is signed.",
  xlsx: "Spreadsheet: a summary sheet, then the data.",
  csv: "Data only, one row per result.",
  json: "Data only, for scripts and other tools.",
};

const HOSTED_PDF_NOTE = "Printed from the HTML by this instance's PDF service. Nothing to install on your computer.";
const HOSTED_PDF_FAILED = "The PDF service could not print this report. Try again, or export HTML and print it from your browser. If it keeps failing, tell an administrator.";

const day = (date: Date) => date.toLocaleDateString("en-CA");

/**
 * Export a report: format (HTML always offered), layout, release and author. The file comes from the
 * server; errors such as a missing browser for PDF show here instead of a broken download.
 */
export function ExportDialog({
  kind,
  path,
  subject,
  isOpen,
  onOpenChange,
  range,
  planId,
  cycles,
}: {
  kind: ReportKind;
  /** API path without /api/v1 and query, e.g. /runs/RUN-…/report. */
  path: string;
  /** What is exported, shown under the title: a run label, a cycle name. */
  subject?: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /** Summary and gate cover a date range; it starts as this one or the last 7 days. */
  range?: { from: string; to: string };
  /** The release readiness report adds this plan's baseline and decision (TB-075c). */
  planId?: string;
  /** Cases only: the cycles to take results from for the "Workbook with results" XLSX (local mode). */
  cycles?: Array<{ id: string; name: string; status: string }>;
}) {
  const { hosted } = useMe();
  const formats = REPORT_FORMATS[kind];
  const [format, setFormat] = useState<ReportFormat>("html");
  const [style, setStyle] = useState<ReportStyle>(DEFAULT_STYLE[kind]);
  const [release, setRelease] = useState("");
  const [author, setAuthor] = useState("");
  const [from, setFrom] = useState(range?.from ?? day(new Date(Date.now() - 6 * 86_400_000)));
  const [to, setTo] = useState(range?.to ?? day(new Date()));
  const [layout, setLayout] = useState<"import" | "workbook">("import");
  const [cyclePick, setCyclePick] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [failure, setFailure] = useState<{ field?: string; text: string }>();
  const abort = useRef<AbortController>(undefined);
  const designed = format === "html" || format === "pdf";
  const document = designed || format === "docx";
  const workbook = kind === "cases" && format === "xlsx" && cycles !== undefined && !hosted;
  const results = workbook && layout === "workbook";
  // Until the tester picks, the first cycle (the newest) or none.
  const cycleKey = cyclePick ?? cycles?.[0]?.id ?? NO_CYCLE;
  const ranged = kind === "summary" || kind === "gate";

  useEffect(() => () => abort.current?.abort(), []);

  // Any close, also Escape and the Cancel button, stops a download that is still building.
  const changeOpen = (open: boolean) => {
    if (!open) abort.current?.abort();
    onOpenChange(open);
  };

  const download = async () => {
    if (ranged && (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to)) {
      setFailure({ field: from > to ? "to" : "from", text: "Choose a From date on or before the To date." });
      return;
    }
    setBusy(true);
    setFailure(undefined);
    const params = new URLSearchParams({ format });
    if (designed) params.set("style", style);
    if (document && release.trim()) params.set("release", release.trim());
    if (document && author.trim()) params.set("author", author.trim());
    if (results) {
      params.set("layout", "workbook");
      if (cycleKey !== NO_CYCLE) params.set("cycleId", cycleKey);
    }
    if (planId && kind === "gate") params.set("planId", planId);
    if (ranged) {
      // The range is local days; the server compares UTC instants, the end exclusive.
      params.set("from", new Date(from + "T00:00:00").toISOString());
      const end = new Date(to + "T00:00:00");
      end.setDate(end.getDate() + 1);
      params.set("to", end.toISOString());
    }
    const controller = new AbortController();
    const { signal } = controller;
    abort.current = controller;
    const timer = setTimeout(() => setWaiting(true), 10_000);
    try {
      const response = await fetch(`/api/v1${path}?${params}`, { credentials: "same-origin", signal });
      if (signal.aborted) return;
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new ApiError(response.status, data.error ?? "request-failed", data.field);
      }
      const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? `report.${format}`;
      const blob = await response.blob();
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob);
      Object.assign(window.document.createElement("a"), { href: url, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      onOpenChange(false);
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof ApiError ? error.message : "";
      const pdfFailed = hosted && (code === "pdf-failed" || code === "pdf-browser-missing");
      let text = pdfFailed ? HOSTED_PDF_FAILED : errorMessage(error);
      if (code === "pdf-too-large" || code === "pdf-timeout") {
        const names = (["html", "docx", "xlsx"] as const).filter((id) => formats.includes(id)).map((id) => id.toUpperCase());
        const alternatives = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : names.join("");
        text =
          code === "pdf-too-large"
            ? `PDF is limited to ${PDF_ROW_LIMIT} rows and this report has more. Export ${alternatives} instead.`
            : `Printing took longer than ${PDF_SECONDS} seconds, which happens with reports near the ${PDF_ROW_LIMIT}-row PDF limit. Export ${alternatives} instead.`;
      }
      if (code === "invalid" && error instanceof ApiError && (error.field === "cycleId" || error.field === "layout"))
        text = error.field === "cycleId" ? "That cycle is no longer available. Choose another cycle, or No cycle." : "Workbook results are not available here. Choose Import format.";
      setFailure({ field: error instanceof ApiError ? error.field : undefined, text });
    } finally {
      clearTimeout(timer);
      setWaiting(false);
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={"Export " + KIND_TITLES[kind].toLowerCase()}
      isOpen={isOpen}
      onOpenChange={changeOpen}
      footer={
        <>
          <Button variant="secondary" onPress={() => changeOpen(false)}>
            Cancel
          </Button>
          <Button isDisabled={busy} onPress={() => void download()}>
            <Download aria-hidden="true" />
            {busy ? "Building…" : `Download ${format.toUpperCase()}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-xs text-fg">
        {subject && <p className="-mt-1 text-fg-muted">{subject}</p>}
        <section className="flex flex-col gap-1.5">
          <SectionLabel>Format</SectionLabel>
          <ChoiceChips label="Format" value={format} onChange={(id) => setFormat(id as ReportFormat)} items={formats.map((id) => ({ id, label: id.toUpperCase() }))} />
          <p className="text-fg-muted">{format === "pdf" && hosted ? HOSTED_PDF_NOTE : FORMAT_NOTES[format]}</p>
        </section>
        {designed ? (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5">
              <SectionLabel>Layout</SectionLabel>
            </legend>
            {STYLES.map((item) => (
              <label
                key={item.id}
                className={
                  "flex cursor-default gap-2.5 rounded-xl border px-3 py-2.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus " +
                  (style === item.id ? "border-accent bg-accent-subtle" : "border-border hover:bg-surface-muted")
                }
              >
                <input type="radio" name="report-style" value={item.id} checked={style === item.id} onChange={() => setStyle(item.id)} className="mt-0.5 accent-[var(--tb-accent)]" />
                <span>
                  <b>{item.name}</b>
                  {item.id === DEFAULT_STYLE[kind] && <span className="ml-1.5 text-fg-muted">(usual for this report)</span>}
                  <span className="mt-0.5 block text-fg-muted">{item.text}</span>
                </span>
              </label>
            ))}
          </fieldset>
        ) : format === "docx" ? (
          <p className="text-fg-muted">Word files use the formal layout.</p>
        ) : null}
        {workbook && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5">
              <SectionLabel>Spreadsheet</SectionLabel>
            </legend>
            {LAYOUTS.map((item) => (
              <label
                key={item.id}
                className={
                  "flex cursor-default gap-2.5 rounded-xl border px-3 py-2.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus " +
                  (layout === item.id ? "border-accent bg-accent-subtle" : "border-border hover:bg-surface-muted")
                }
              >
                <input type="radio" name="case-sheet-layout" value={item.id} checked={layout === item.id} onChange={() => setLayout(item.id)} className="mt-0.5 accent-[var(--tb-accent)]" />
                <span>
                  <b>{item.name}</b>
                  <span className="mt-0.5 block text-fg-muted">{item.text}</span>
                </span>
              </label>
            ))}
            {results && (
              <Select
                label="Results from"
                help={false}
                items={[{ id: NO_CYCLE, label: "No cycle" }, ...cycles.map((item) => ({ id: item.id, label: `${item.name} · ${item.status}` }))]}
                selectedKey={cycleKey}
                onSelectionChange={(key) => setCyclePick(String(key))}
                isInvalid={failure?.field === "cycleId"}
              />
            )}
          </fieldset>
        )}
        {ranged && (
          <div className="grid grid-cols-2 gap-3">
            <TextField label="From" type="date" value={from} onChange={setFrom} isInvalid={failure?.field === "from"} />
            <TextField label="To" type="date" value={to} onChange={setTo} isInvalid={failure?.field === "to"} />
          </div>
        )}
        {document && (
          <div className="grid grid-cols-2 gap-3">
            <TextField label="Release or build" placeholder="2.4.0-rc.3" value={release} onChange={setRelease} isInvalid={failure?.field === "release"} />
            <TextField label="Prepared by" placeholder="QC lead" value={author} onChange={setAuthor} isInvalid={failure?.field === "author"} />
          </div>
        )}
        {busy && waiting && <p role="status" className="text-fg-muted">{`Large reports can take up to ${PDF_SECONDS} seconds.`}</p>}
        {failure && (
          <p role="alert" className="text-danger-fg">
            {failure.text}
          </p>
        )}
      </div>
    </Dialog>
  );
}
