import { useRef, useState, type DragEvent } from "react";
import { Download, FileUp } from "lucide-react";
import { Button, EmptyState, PageHeader, Panel, SectionLabel } from "@test-bench/ui";
import { ApiError, errorMessage } from "../api";
import { testApi } from "../api-testing";
import { NoProject } from "../components";
import { ExportDialog } from "../export-dialog";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href } from "../router";

const FORMATS = [
  ["json", "JSON", "The full case format; best for scripts and agents."],
  ["csv", "CSV", "One row per case, 18 columns; steps and lists are JSON cells. Edit in any spreadsheet."],
  ["xlsx", "XLSX", "One visible sheet named Cases, no formulas or macros."],
  ["pdf", "PDF", "Read from the text of a case document."],
  ["docx", "DOCX", "Read from a Word case document without links or embeds."],
] as const;

/** Empty templates come in the formats the importer reads as tables. */
const TEMPLATE_FORMATS: string[] = ["json", "csv", "xlsx"];

/** Labels for the case fields an import error names (API field names, ADR 0030). */
const FIELD_LABELS: Record<string, string> = {
  key: "case ID",
  title: "title",
  folder: "folder",
  category: "category",
  priority: "priority",
  owner: "owner",
  status: "status",
  preconditions: "preconditions",
  steps: "steps",
  tags: "tags",
  requirementKeys: "requirement links",
  riskKeys: "risk keys",
  objective: "objective",
  testData: "test data",
  postconditions: "postconditions",
  executionType: "execution type",
  estimateMinutes: "estimate minutes",
  automation: "automation link",
};

/** A domain error names its case and field as "KEY.field" and carries no values; other errors name neither. */
function importMessage(error: unknown): string {
  const field = error instanceof ApiError ? error.field : undefined;
  const dot = field?.lastIndexOf(".") ?? -1;
  if (!field || dot < 0) return errorMessage(error);
  const label = FIELD_LABELS[field.slice(dot + 1)];
  return `Case ${field.slice(0, dot)}${label ? ", " + label : ""}: ${errorMessage(error)}`;
}

function download(url: string) {
  Object.assign(document.createElement("a"), { href: url, download: "" }).click();
}

/** Draft 1 Import: pick a file, Test Bench reads it in a sandbox, then reports what changed. */
export function ImportPage() {
  const { projectId } = useProject();
  const { can } = useMe();
  const input = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  const [exporting, setExporting] = useState(false);

  const importFile = async (file: File) => {
    if (!projectId) return;
    const format = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (!FORMATS.some(([id]) => id === format)) return setResult({ ok: false, text: `${file.name}: use a JSON, CSV, XLSX, PDF or DOCX file.` });
    setReading(file.name);
    setResult(undefined);
    try {
      const counts = await testApi.importCases(projectId, format, file);
      setResult({ ok: true, text: `Imported ${file.name}: ${counts.created} new, ${counts.updated} updated, ${counts.unchanged} unchanged.` });
    } catch (error) {
      setResult({ ok: false, text: `${file.name}: ${importMessage(error)}` });
    } finally {
      setReading(null);
    }
  };
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) void importFile(file);
  };

  return (
    <>
      <PageHeader
        title="Import cases"
        description="Cases with the same ID are updated as a new version; nothing is deleted."
        actions={
          projectId && (
            <Button variant="secondary" onPress={() => setExporting(true)}>
              <Download aria-hidden="true" />
              Export cases…
            </Button>
          )
        }
      />
      {!projectId ? (
        <NoProject />
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-3.5 xl:grid-cols-[minmax(0,1fr)_330px]">
          <Panel>
            {!can(projectId, "cases.write") ? (
              <EmptyState>Importing cases needs permission to write cases. Ask a Lead or an admin.</EmptyState>
            ) : (
              <>
                <div
                  onDragOver={(event) => (event.preventDefault(), setDragging(true))}
                  onDragLeave={() => setDragging(false)}
                  onDrop={onDrop}
                  className={
                    "flex flex-col items-center gap-3 rounded-xl border-2 border-dashed px-6 py-12 text-center " +
                    (dragging ? "border-accent bg-accent-subtle" : "border-border-strong bg-canvas")
                  }
                >
                  <FileUp aria-hidden="true" className="size-8 text-fg-muted" />
                  <p className="text-[13px] text-fg">{reading ? `Reading ${reading}…` : "Choose a file or drop it here. JSON, CSV, XLSX, PDF or DOCX."}</p>
                  <Button isDisabled={Boolean(reading)} onPress={() => input.current?.click()}>
                    Choose file
                  </Button>
                  <input
                    ref={input}
                    type="file"
                    accept=".json,.csv,.xlsx,.pdf,.docx"
                    className="sr-only"
                    aria-label="Case file to import"
                    tabIndex={-1}
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = "";
                      if (file) void importFile(file);
                    }}
                  />
                </div>
                {result && (
                  <p role={result.ok ? "status" : "alert"} className={"text-xs " + (result.ok ? "text-success-fg" : "text-danger-fg")}>
                    {result.text}{" "}
                    {result.ok && (
                      <a href={href("cases")} className="font-bold underline">
                        Open Test cases
                      </a>
                    )}
                  </p>
                )}
              </>
            )}
          </Panel>
          <aside aria-label="Formats" className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5">
            <SectionLabel>Formats and templates</SectionLabel>
            <p className="text-xs text-fg-muted">Files are read in a sandbox without network access. Start from an empty template to match the columns.</p>
            <ul className="text-xs">
              {FORMATS.map(([id, label, text]) => (
                <li key={id} className="flex items-start gap-2.5 border-t border-border py-2">
                  <span className="w-10 shrink-0 font-mono text-[11px] font-bold">{label}</span>
                  <span className="flex-1 text-fg-muted">{text}</span>
                  {TEMPLATE_FORMATS.includes(id) && (
                    <Button variant="ghost" size="sm" aria-label={`Download empty ${label} template`} onPress={() => download(testApi.templateUrl(id))}>
                      <Download aria-hidden="true" />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </aside>
        </div>
      )}
      {exporting && projectId && <ExportDialog kind="cases" path={`/projects/${projectId}/cases/export`} isOpen onOpenChange={setExporting} />}
    </>
  );
}
