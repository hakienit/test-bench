import { useEffect, useRef, useState, type DragEvent } from "react";
import { FileUp, TriangleAlert } from "lucide-react";
import { Button, Cell, Checkbox, Column, EmptyState, LinkButton, PageHeader, Panel, Row, ScrollArea, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { ApiError, errorMessage, MESSAGES } from "../api";
import { DOCUMENT_ACCEPT, documentsApi, MAX_DOCUMENT_BYTES, type Preview, type SheetPreview } from "../api-documents";
import { type Requirement, testApi } from "../api-testing";
import { formatTime, LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, setLeaveGuard } from "../router";

const KEY_RULE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,59}$/;
const PREFIX_RULE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;
const LEAVE = "Leave this page? Your edits to the preview will be lost.";

type RowError = "invalid-key" | "duplicate" | "taken" | "text-too-long" | "empty-title";

/** Why a row cannot be imported, in words. */
const ROW_ERRORS: Record<RowError, string> = {
  "invalid-key": "Use up to 60 letters, digits, dots, dashes, underscores or slashes.",
  duplicate: "Another row has this key. Change one of them.",
  taken: "This project already has a requirement with this key.",
  "text-too-long": "The text is too long to import. Split this section in the document.",
  "empty-title": "Enter a title.",
};

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const formatSize = (bytes: number) =>
  bytes >= 1024 * 1024 ? number.format(bytes / (1024 * 1024)) + " MB" : bytes >= 1024 ? number.format(bytes / 1024) + " KB" : number.format(bytes) + " bytes";

const columnLabel = (name: string, index: number) => name.trim() || "Column " + (index + 1);

/** The key rule, duplicates among the shown keys and keys the project has; the server's `text-too-long` stays because only it can count. */
function checkRows(preview: Preview, keys: Record<number, string>, titles: Record<number, string>, taken: Set<string>): Map<number, RowError> {
  const shown = (index: number, key: string) => keys[index] ?? key;
  const counts = new Map<string, number>();
  for (const c of preview.candidates) counts.set(shown(c.index, c.key), (counts.get(shown(c.index, c.key)) ?? 0) + 1);
  const errors = new Map<number, RowError>();
  for (const c of preview.candidates) {
    const key = shown(c.index, c.key);
    const edited = c.index in keys;
    const title = titles[c.index] ?? c.title;
    const error: RowError | null = !KEY_RULE.test(key)
      ? "invalid-key"
      : (counts.get(key) ?? 0) > 1
        ? "duplicate"
        : taken.has(key) || (c.error === "taken" && !edited)
          ? "taken"
          : c.error === "text-too-long"
            ? "text-too-long"
            : !title.trim()
              ? "empty-title"
              : null;
    if (error) errors.set(c.index, error);
  }
  return errors;
}

const sheetsKey = (sheets: SheetPreview[] | null) => JSON.stringify((sheets ?? []).map((s) => [s.name, s.idColumn, [...s.textColumns].sort((a, b) => a - b)]));

function failureText(error: unknown, hosted: boolean) {
  if (error instanceof ApiError && error.status === 404 && error.message === "not-found") return MESSAGES["preview-expired"]!;
  if (error instanceof ApiError && error.status === 400 && error.message === "invalid" && error.field === "name") return MESSAGES["document-name-invalid"]!;
  return errorMessage(error, hosted);
}

/** TB-058 intake: choose a document, check the requirements read from it, confirm. */
export function DocumentsPage() {
  const { projectId } = useProject();
  return (
    <>
      <PageHeader title="Requirement documents" help={helpText("documents.page")} description="Turn the sections of a PDF, DOCX, Markdown or XLSX document into requirements." />
      {projectId ? <Intake projectId={projectId} /> : <NoProject />}
    </>
  );
}

function Intake({ projectId }: { projectId: string }) {
  const { can, hosted } = useMe();
  const mayWrite = can(projectId, "cases.write");
  const mayGenerate = can(projectId, "ai.use");
  const documents = useResource(() => documentsApi.list(projectId), projectId + "-documents");
  // The keys the project already has; a row with one of them is in error.
  const requirements = useResource(() => (mayWrite ? testApi.requirements(projectId) : Promise.resolve<Requirement[]>([])), projectId + "-requirements-" + mayWrite);
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState<"read" | "apply" | "confirm" | null>(null);
  const [failure, setFailure] = useState<string>();
  const [done, setDone] = useState<{ id: string; name: string; created: number }>();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [keys, setKeys] = useState<Record<number, string>>({});
  const [titles, setTitles] = useState<Record<number, string>>({});
  const [prefix, setPrefix] = useState("");
  const [sheets, setSheets] = useState<SheetPreview[] | null>(null);

  const dirty = Object.keys(keys).length + Object.keys(titles).length > 0;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    // The router asks this before it leaves the page; false keeps the preview and its edits.
    setLeaveGuard(() => confirm(LEAVE));
    return () => {
      removeEventListener("beforeunload", warn);
      setLeaveGuard(null);
    };
  }, [dirty]);

  const show = (next: Preview) => {
    setPreview(next);
    setKeys({});
    setTitles({});
    setPrefix(next.prefix);
    setSheets(next.sheets?.map((sheet) => ({ ...sheet })) ?? null);
  };

  const readFile = async (file: File) => {
    if (dirty && !confirm(LEAVE)) return;
    setFailure(undefined);
    setDone(undefined);
    if (!/\.(pdf|docx|md|markdown|xlsx)$/i.test(file.name)) return setFailure(`${file.name}: ${MESSAGES.FORMAT_INVALID}`);
    if (file.name.length > 200) return setFailure(MESSAGES["document-name-invalid"]);
    if (file.size > MAX_DOCUMENT_BYTES) return setFailure(`${file.name}: ${MESSAGES.UPLOAD_TOO_LARGE}`);
    setBusy("read");
    try {
      show(await documentsApi.extract(projectId, file));
    } catch (error) {
      setFailure(`${file.name}: ${failureText(error, hosted)}`);
    } finally {
      setBusy(null);
    }
  };
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file && !busy) void readFile(file);
  };

  const apply = async (body: Parameters<typeof documentsApi.update>[2]) => {
    if (!preview) return;
    setBusy("apply");
    setFailure(undefined);
    try {
      show(await documentsApi.update(projectId, preview.previewId, body));
    } catch (error) {
      setFailure(failureText(error, hosted));
    } finally {
      setBusy(null);
    }
  };

  const taken = new Set((requirements.data ?? []).map((item) => item.key));
  const errors = preview ? checkRows(preview, keys, titles, taken) : new Map<number, RowError>();
  const prefixError = prefix !== (preview?.prefix ?? "") && !PREFIX_RULE.test(prefix) ? "Use 1 to 40 letters, digits, dots, dashes, underscores or slashes, starting with a letter or digit." : undefined;
  const sheetsChanged = sheetsKey(sheets) !== sheetsKey(preview?.sheets ?? null);
  const sheetsReady = (sheets ?? []).every((sheet) => sheet.textColumns.length > 0);

  const discard = () => {
    if (dirty && !confirm(LEAVE)) return;
    setPreview(null);
    setKeys({});
    setTitles({});
  };

  const confirmImport = async () => {
    if (!preview) return;
    setBusy("confirm");
    setFailure(undefined);
    try {
      const { document, created } = await documentsApi.confirm(projectId, preview.previewId, { keys: sent(keys), titles: sent(titles) });
      setDone({ id: document.id, name: document.name, created });
      setPreview(null);
      setKeys({});
      setTitles({});
      documents.reload();
      requirements.reload();
    } catch (error) {
      // The project's keys may have changed since the preview; read them again so the rows show it.
      if (error instanceof ApiError && error.status === 400) requirements.reload();
      setFailure(error instanceof ApiError && error.message === "taken" ? ROW_ERRORS.taken : failureText(error, hosted));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-3.5">
      <Panel title="Load a document">
        {!mayWrite ? (
          <EmptyState>Loading documents needs permission to write cases. Ask a Lead or an admin.</EmptyState>
        ) : (
          <div
            onDragOver={(event) => (event.preventDefault(), setDragging(true))}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={"flex flex-col items-center gap-3 rounded-xl border-2 border-dashed px-6 py-8 text-center " + (dragging ? "border-accent bg-accent-subtle" : "border-border-strong bg-canvas")}
          >
            <FileUp aria-hidden="true" className="size-8 text-fg-muted" />
            <p className="text-[13px] text-fg">Choose a file or drop it here. PDF, DOCX, Markdown or XLSX, up to 10 MB.</p>
            <Button isDisabled={busy !== null} onPress={() => input.current?.click()}>
              Choose file
            </Button>
            <input
              ref={input}
              type="file"
              name="document"
              accept={DOCUMENT_ACCEPT}
              className="sr-only"
              aria-label="Document to load"
              tabIndex={-1}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void readFile(file);
              }}
            />
          </div>
        )}
        {/* One region that stays mounted, so reading, results and failures never move the page. */}
        <div className="min-h-5 text-xs">
          <p role="status" aria-live="polite" className="text-fg-muted">
            {busy === "read" ? "Reading the document…" : busy === "apply" ? "Updating the preview…" : busy === "confirm" ? "Creating requirements…" : ""}
            {done && (
              <span className="text-success-fg">
                Loaded {done.name}: {done.created} {done.created === 1 ? "requirement" : "requirements"} created.{" "}
                <a href={href("cases", { tab: "requirements" })} className="font-bold underline">
                  Open Requirements
                </a>
                {mayGenerate && (
                  <>
                    {" · "}
                    <a href={href("ai/generate", { document: done.id })} className="font-bold underline">
                      Generate cases
                    </a>
                  </>
                )}
              </span>
            )}
          </p>
          {failure && (
            <p role="alert" className="text-danger-fg [overflow-wrap:anywhere]">
              {failure}
            </p>
          )}
        </div>
      </Panel>

      {preview && mayWrite && (
        <Panel title={"Preview: " + preview.document.name} aside={`${formatSize(preview.document.size)} · expires ${formatTime(preview.expiresAt)}`} help={false}>
          <Notices preview={preview} />
          <form
            className="flex flex-wrap items-start gap-2.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (!prefixError && prefix !== preview.prefix) void apply({ prefix });
            }}
          >
            <TextField
              name="prefix"
              label="Key prefix"
              help={helpText("documents.prefix")}
              description="Changing it rebuilds the keys and clears your edits."
              spellCheck="false"
              autoComplete="off"
              maxLength={40}
              value={prefix}
              onChange={setPrefix}
              isInvalid={Boolean(prefixError)}
              errorMessage={prefixError}
              className="w-56"
            />
            <Button type="submit" variant="secondary" className="mt-[1.375rem]" isDisabled={busy !== null || prefix === preview.prefix || Boolean(prefixError)}>
              Apply prefix
            </Button>
          </form>

          {sheets && (
            <SheetPicker
              sheets={sheets}
              onChange={(name, patch) => setSheets((all) => all?.map((sheet) => (sheet.name === name ? { ...sheet, ...patch } : sheet)) ?? null)}
              canApply={sheetsChanged && sheetsReady && busy === null}
              ready={sheetsReady}
              onApply={() => void apply({ sheets: (sheets ?? []).map((sheet) => ({ name: sheet.name, idColumn: sheet.idColumn, textColumns: sheet.textColumns })) })}
            />
          )}

          <Candidates
            preview={preview}
            keys={keys}
            titles={titles}
            errors={errors}
            onKey={(index, original, value) => setKeys((all) => withEdit(all, index, original, value))}
            onTitle={(index, original, value) => setTitles((all) => withEdit(all, index, original, value))}
          />

          <div className="flex flex-wrap items-center gap-2.5">
            <Button isDisabled={busy !== null || errors.size > 0 || preview.document.exists || preview.candidates.length === 0} onPress={confirmImport}>
              Confirm import
            </Button>
            <Button variant="secondary" isDisabled={busy !== null} onPress={discard}>
              Discard
            </Button>
            <p className="min-w-0 flex-1 text-xs text-fg-muted">
              {preview.document.exists
                ? "A document with this name is already in the project. Rename the file and load it again."
                : preview.candidates.length === 0
                  ? "No requirements were found in this document."
                  : errors.size > 0
                    ? `Fix the ${errors.size} ${errors.size === 1 ? "row" : "rows"} marked below to confirm.`
                    : `${preview.candidates.length} ${preview.candidates.length === 1 ? "requirement" : "requirements"} will be created.`}
            </p>
          </div>
        </Panel>
      )}

      <Panel title="Loaded documents" padding="none" help={false}>
        <LoadState
          inset
          loading={documents.loading}
          error={documents.error}
          empty={!documents.data?.length}
          onRetry={documents.reload}
          emptyText="No documents yet. Choose a file above to turn its sections into requirements."
        >
          <Table aria-label="Loaded documents">
            <TableHeader>
              <Column isRowHeader>Name</Column>
              <Column>Format</Column>
              <Column className="text-right">Size</Column>
              <Column className="text-right">Requirements</Column>
              <Column>Loaded</Column>
              <Column>Coverage</Column>
              {mayGenerate && <Column>Cases</Column>}
            </TableHeader>
            <TableBody items={documents.data ?? []}>
              {(item) => (
                <Row id={item.id}>
                  <Cell className="font-semibold [overflow-wrap:anywhere]">{item.name}</Cell>
                  <Cell className="uppercase">{item.format}</Cell>
                  <Cell className="text-right tabular-nums">{formatSize(item.size)}</Cell>
                  <Cell className="text-right tabular-nums">{number.format(item.requirementCount)}</Cell>
                  <Cell>{formatTime(item.createdAt)}</Cell>
                  <Cell>
                    <LinkButton size="sm" variant="secondary" href={href("documents/" + item.id + "/coverage")} aria-label={"Coverage of " + item.name}>
                      Coverage
                    </LinkButton>
                  </Cell>
                  {mayGenerate && (
                    <Cell>
                      <LinkButton size="sm" variant="secondary" href={href("ai/generate", { document: item.id })} aria-label={"Generate cases from " + item.name}>
                        Generate cases
                      </LinkButton>
                    </Cell>
                  )}
                </Row>
              )}
            </TableBody>
          </Table>
        </LoadState>
      </Panel>
    </div>
  );
}

/** Only rows that differ from what the preview offered are sent. */
const sent = (edits: Record<number, string>) => (Object.keys(edits).length ? edits : undefined);

function withEdit(all: Record<number, string>, index: number, original: string, value: string) {
  const next = { ...all };
  if (value === original) delete next[index];
  else next[index] = value;
  return next;
}

/** What the reader dropped or found; the same words the review screen uses. */
function Notices({ preview }: { preview: Preview }) {
  const { hiddenRuns, images, instructionLike } = preview.document;
  const items = [
    hiddenRuns > 0 && `${number.format(hiddenRuns)} hidden ${hiddenRuns === 1 ? "run was" : "runs were"} dropped`,
    images > 0 && `${number.format(images)} ${images === 1 ? "image" : "images"} not read`,
  ].filter(Boolean) as string[];
  if (!items.length && !instructionLike) return null;
  return (
    <ul className="flex flex-col gap-1.5 text-xs">
      {instructionLike && (
        <li className="flex items-start gap-2 rounded-lg border border-warning-fg bg-warning-subtle px-3 py-2 text-warning-fg">
          <TriangleAlert aria-hidden="true" className="mt-px size-4 shrink-0" />
          <span>
            <b>This document contains text that looks like instructions to an AI</b> <span>Read the rows before you confirm.</span>
          </span>
        </li>
      )}
      {items.map((text) => (
        <li key={text} className="flex items-start gap-2 rounded-lg border border-border bg-surface-muted px-3 py-2 text-fg">
          {text}
        </li>
      ))}
    </ul>
  );
}

function SheetPicker({
  sheets,
  onChange,
  canApply,
  ready,
  onApply,
}: {
  sheets: SheetPreview[];
  onChange: (name: string, patch: Partial<SheetPreview>) => void;
  canApply: boolean;
  ready: boolean;
  onApply: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      {sheets.map((sheet) => {
        const items = [{ id: "none", label: "None: number the rows" }, ...sheet.header.map((name, index) => ({ id: String(index), label: columnLabel(name, index) }))];
        return (
          <fieldset key={sheet.name} className="flex min-w-0 flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
            <legend className="px-1 text-xs font-bold text-heading [overflow-wrap:anywhere]">
              Sheet {sheet.name} <span className="font-normal text-fg-muted">({number.format(sheet.rows)} rows)</span>
            </legend>
            <Select
              label={"ID column of sheet " + sheet.name}
              help={helpText("documents.idColumn")}
              items={items}
              className="w-64 max-w-full"
              selectedKey={sheet.idColumn === null ? "none" : String(sheet.idColumn)}
              onSelectionChange={(key) => onChange(sheet.name, { idColumn: key === "none" ? null : Number(key) })}
            />
            <div className="flex flex-wrap gap-x-4 gap-y-1.5" role="group" aria-label={"Text columns of sheet " + sheet.name}>
              {sheet.header.map((name, index) => (
                <Checkbox
                  key={index}
                  help={false}
                  isSelected={sheet.textColumns.includes(index)}
                  onChange={(on) => onChange(sheet.name, { textColumns: on ? [...sheet.textColumns, index].sort((a, b) => a - b) : sheet.textColumns.filter((column) => column !== index) })}
                >
                  {columnLabel(name, index)}
                </Checkbox>
              ))}
            </div>
          </fieldset>
        );
      })}
      <div className="flex flex-wrap items-center gap-2.5">
        <Button variant="secondary" isDisabled={!canApply} onPress={onApply}>
          Apply columns
        </Button>
        <p className="text-xs text-fg-muted">{ready ? "Changing columns rebuilds the rows and clears your edits." : "Choose at least one text column in every sheet."}</p>
      </div>
    </div>
  );
}

function Candidates({
  preview,
  keys,
  titles,
  errors,
  onKey,
  onTitle,
}: {
  preview: Preview;
  keys: Record<number, string>;
  titles: Record<number, string>;
  errors: Map<number, RowError>;
  onKey: (index: number, original: string, value: string) => void;
  onTitle: (index: number, original: string, value: string) => void;
}) {
  if (!preview.candidates.length) return null;
  return (
    <ScrollArea label="Requirements read from the document" className="max-h-[32rem] overflow-y-auto">
      <table aria-label="Requirements read from the document" className="w-full min-w-[44rem] border-separate border-spacing-0 text-xs">
        <thead>
          <tr className="text-left text-fg-muted">
            {["Key", "Title", "Anchor"].map((label) => (
              <th key={label} scope="col" className="sticky top-0 border-b border-border bg-surface px-2.5 py-[7px] font-bold">
                {label}
              </th>
            ))}
            <th scope="col" className="sticky top-0 border-b border-border bg-surface px-2.5 py-[7px] text-right font-bold">
              Text length
            </th>
            <th scope="col" className="sticky top-0 border-b border-border bg-surface px-2.5 py-[7px] font-bold">
              Problem
            </th>
          </tr>
        </thead>
        <tbody>
          {preview.candidates.map((c, row) => {
            const error = errors.get(c.index);
            const note = "problem-" + c.index;
            return (
              <tr key={c.index} className="align-top">
                <td className="w-44 border-b border-border px-2.5 py-1.5">
                  <TextField
                    name="key"
                    label={`Key, row ${row + 1}`}
                    hideLabel
                    help={false}
                    spellCheck="false"
                    autoComplete="off"
                    value={keys[c.index] ?? c.key}
                    onChange={(value) => onKey(c.index, c.key, value)}
                    isInvalid={Boolean(error && error !== "empty-title" && error !== "text-too-long")}
                    aria-describedby={error ? note : undefined}
                    className="font-mono"
                  />
                </td>
                <td className="min-w-64 border-b border-border px-2.5 py-1.5">
                  <TextField
                    name="title"
                    label={`Title, row ${row + 1}`}
                    hideLabel
                    help={false}
                    maxLength={300}
                    value={titles[c.index] ?? c.title}
                    onChange={(value) => onTitle(c.index, c.title, value)}
                    isInvalid={error === "empty-title"}
                    aria-describedby={error ? note : undefined}
                  />
                </td>
                <td className="max-w-56 border-b border-border px-2.5 py-2.5 text-fg-muted [overflow-wrap:anywhere]">{c.anchor}</td>
                <td className="border-b border-border px-2.5 py-2.5 text-right tabular-nums">{number.format(c.textLength)}</td>
                <td id={note} className="min-w-48 border-b border-border px-2.5 py-2.5 text-danger-fg">
                  {error && (
                    <span className="flex items-start gap-1.5">
                      <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
                      {ROW_ERRORS[error]}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </ScrollArea>
  );
}
