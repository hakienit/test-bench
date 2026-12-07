import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button, Cell, Column, CountChip, EmptyState, ErrorBlock, Panel, Row, SectionLabel, SegmentedControl, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { ApiError, MESSAGES } from "../api";
import {
  type ApplyResult,
  CLASS_LABELS,
  CLASS_ORDER,
  FIELD_LABELS,
  type Layout,
  MAPPING_FIELDS,
  type MappingBody,
  type MappingField,
  type Preview,
  type PreviewRow,
  type RowClass,
  type ValueField,
  VALUE_CHOICES,
  VALUE_FIELDS,
  type WorkbookSource,
  workbookApi,
  workbookMessage,
  issueText,
} from "../api-workbook";
import { busyRef, ConfirmDialog, formatTime, LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";

// TB-055a/b: the Workbook tab of a project (local mode only). The file is only read, through a private copy; Apply writes the new and changed rows of a check.

const NONE = "\u0000none";
const PAGE = 100;
const HEADER_ROW_TEXT = "Enter a whole number from 1 to 50.";
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const norm = (text: string) => text.trim().toLowerCase();
const count = new Intl.NumberFormat();

/** Why apply left a row of the check as it is. */
const skipReason = (entry: ApplyResult["rows"][number]) =>
  entry.class === "edited-here"
    ? "Saved in Test Bench after the check. Left as it is."
    : entry.class === "key-exists"
      ? "A case with this key was added after the check. Left as it is."
      : entry.code === "unknown-requirement"
        ? MESSAGES["workbook-unknown-requirement"]!
        : ((entry.code && MESSAGES[entry.code]) || MESSAGES.invalid!);

type Errors = Record<string, string>;
/** `focus`: move the focus to the field, as after a submit; a failed check keeps it on its button. */
interface PathError {
  text: string;
  focus: boolean;
  tick: number;
}

/** Puts a refused request next to the control it concerns: a field, the select of a header named by `detail`, or the group. */
export function placeError(error: unknown, mapping: Partial<Record<MappingField, string>>): Errors {
  const text = workbookMessage(error);
  if (!(error instanceof ApiError)) return { form: text };
  const { field, detail, message } = error;
  if (field === "mapping") {
    if (message === "mapping-incomplete" && detail && detail in FIELD_LABELS) return { ["map:" + detail]: text };
    const hits = detail ? MAPPING_FIELDS.filter((name) => mapping[name] !== undefined && norm(mapping[name]!) === norm(detail)) : [];
    return hits.length ? Object.fromEntries(hits.map((name) => ["map:" + name, text])) : { group: text };
  }
  if (field === "headerRow" && message === "invalid") return { headerRow: HEADER_ROW_TEXT };
  if (field === "sheet" || field === "headerRow" || field === "values") return { [field]: text };
  return { form: text };
}

const parseRow = (text: string) => (/^\d+$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= 50 ? Number(text) : null);

export function WorkbookPanel({ projectId }: { projectId: string }) {
  const state = useResource(() => workbookApi.get(projectId), "workbook-" + projectId);
  // The sheet names come from the last read of the file (setting the path or Read headers); the stored settings hold only the chosen one.
  const [sheets, setSheets] = useState<string[] | null>(null);
  const [notice, setNotice] = useState("");
  const [pathError, setPathError] = useState<PathError | null>(null);
  const source = state.data?.source ?? null;
  const raise = (text: string | null, focus = true) => setPathError(text ? { text, focus, tick: Date.now() } : null);

  return (
    <Panel title="Workbook">
      <p className="max-w-2xl text-sm text-fg-muted">
        Read cases from an Excel workbook (.xlsx) on this computer, for example one your team keeps in a synced folder. Test Bench reads a private copy and never changes your file.
      </p>
      {/* One polite region, always mounted: saved, read and checked results are announced here. */}
      <p role="status" className="min-h-5 text-xs text-fg-muted">
        {notice}
      </p>
      <LoadState loading={state.loading} error={state.error} empty={!state.data} emptyText="" onRetry={state.reload}>
        <SourceSection
          projectId={projectId}
          source={source}
          filePicker={state.data?.filePicker ?? false}
          error={pathError}
          onError={raise}
          onSet={(names) => {
            setSheets(names);
            setNotice(`Workbook set. ${names.length} visible sheet${names.length === 1 ? "" : "s"}.`);
            state.reload();
          }}
          onRemoved={() => {
            setSheets(null);
            setNotice("Workbook removed.");
            state.reload();
          }}
        />
        {source && (
          <MappingSection
            key={source.path}
            projectId={projectId}
            source={source}
            sheets={sheets}
            onSheets={setSheets}
            onSaved={state.reload}
            onNotice={setNotice}
            onPathError={raise}
          />
        )}
      </LoadState>
    </Panel>
  );
}

function SourceSection({
  projectId,
  source,
  filePicker,
  error,
  onError,
  onSet,
  onRemoved,
}: {
  projectId: string;
  source: WorkbookSource | null;
  filePicker: boolean;
  error: PathError | null;
  onError: (text: string | null, focus?: boolean) => void;
  onSet: (sheets: string[]) => void;
  onRemoved: () => void;
}) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState<"use" | "pick" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error?.focus) field.current?.querySelector("input")?.focus();
  }, [error?.tick]);

  const choose = async () => {
    setBusy("pick");
    onError(null);
    try {
      const picked = await workbookApi.pick(projectId);
      // Cancelling the dialog keeps what is typed.
      if (picked.path) setPath(picked.path);
    } catch (failure) {
      onError(workbookMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const use = async (event: FormEvent) => {
    event.preventDefault();
    if (!path.trim()) return onError("Enter the full path of an .xlsx file.");
    setBusy("use");
    onError(null);
    try {
      const answer = await workbookApi.setPath(projectId, path.trim());
      setPath("");
      onSet(answer.sheets);
    } catch (failure) {
      onError(workbookMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="workbook-file" className="flex flex-col gap-3">
      <h3 id="workbook-file" className="text-xs font-bold text-fg-muted uppercase">
        Workbook file
      </h3>
      {source ? (
        <dl className="grid gap-1.5 text-sm">
          <div>
            <dt className="text-xs text-fg-muted">File</dt>
            <dd className="font-semibold [overflow-wrap:anywhere]">{source.fileName}</dd>
          </div>
          <div>
            <dt className="text-xs text-fg-muted">Path</dt>
            <dd className="font-mono text-xs [overflow-wrap:anywhere]">{source.path}</dd>
          </div>
        </dl>
      ) : (
        <p className="text-sm text-fg-muted">No workbook yet. Choose the .xlsx file that holds your cases.</p>
      )}
      <form onSubmit={use} className="flex flex-col gap-2" autoComplete="off">
        <div ref={field} className="w-full max-w-xl">
          <TextField
            name="path"
            label={source ? "New workbook path" : "Workbook path"}
            help={helpText("workbook.path")}
            placeholder="/Users/you/Documents/cases.xlsx"
            spellCheck="false"
            value={path}
            onChange={(value) => {
              setPath(value);
              if (error) onError(null);
            }}
            isInvalid={!!error}
            errorMessage={error?.text}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          {filePicker && (
            <Button variant="secondary" isDisabled={busy !== null} onPress={() => void choose()} {...busyRef(busy === "pick")}>
              Choose workbook
            </Button>
          )}
          <Button type="submit" isDisabled={busy !== null} {...busyRef(busy === "use")}>
            Use this workbook
          </Button>
          {source && (
            <Button variant="danger-outline" isDisabled={busy !== null} onPress={() => setConfirm(true)}>
              Remove workbook
            </Button>
          )}
        </div>
      </form>
      {source && (
        <ConfirmDialog
          title="Remove workbook"
          body={<p className="text-sm">{`Stop reading cases from "${source.fileName}"? Its saved mapping is deleted. Cases already in this project stay as they are, and the file is not changed.`}</p>}
          confirmLabel="Remove workbook"
          isOpen={confirm}
          onOpenChange={setConfirm}
          onConfirm={async () => {
            await workbookApi.remove(projectId);
            onRemoved();
          }}
        />
      )}
    </section>
  );
}

interface ValueRow {
  id: number;
  word: string;
  target: string;
}
let nextRow = 0;
interface Draft {
  sheet: string;
  headerRow: string;
  layout: Layout;
  mapping: Partial<Record<MappingField, string>>;
  values: Record<ValueField, ValueRow[]>;
}

const draftOf = (source: WorkbookSource): Draft => ({
  sheet: source.sheet ?? "",
  headerRow: String(source.headerRow),
  layout: source.layout,
  mapping: { ...source.mapping },
  values: Object.fromEntries(VALUE_FIELDS.map((name) => [name, Object.entries(source.values[name] ?? {}).map(([word, target]) => ({ id: nextRow++, word, target }))])) as Draft["values"],
});

function MappingSection({
  projectId,
  source,
  sheets,
  onSheets,
  onSaved,
  onNotice,
  onPathError,
}: {
  projectId: string;
  source: WorkbookSource;
  sheets: string[] | null;
  onSheets: (sheets: string[]) => void;
  onSaved: () => void;
  onNotice: (text: string) => void;
  onPathError: (text: string | null, focus?: boolean) => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(source));
  const [headers, setHeaders] = useState<string[] | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [focusTick, setFocusTick] = useState(0);
  const [busy, setBusy] = useState<"headers" | "save" | "check" | "apply" | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [checkError, setCheckError] = useState("");
  const [result, setResult] = useState<ApplyResult | null>(null);
  const [confirmApply, setConfirmApply] = useState(false);
  // After the apply dialog closes the focus goes to the result; to Apply when the check stays (workbook busy); to Check workbook when the check was cleared.
  const afterApply = useRef<"result" | "apply" | "check" | null>(null);
  const resultBox = useRef<HTMLDivElement>(null);
  const checkRow = useRef<HTMLDivElement>(null);
  const applyRow = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (confirmApply || !afterApply.current) return;
    (afterApply.current === "result" ? resultBox.current : (afterApply.current === "apply" ? applyRow : checkRow).current?.querySelector("button"))?.focus();
    afterApply.current = null;
  }, [confirmApply]);

  // After a refused read or save the focus goes to the first field that carries an error.
  useEffect(() => {
    if (focusTick) form.current?.querySelector<HTMLElement>("[data-invalid] input:not([data-help-tip]), [data-invalid] button:not([data-help-tip])")?.focus();
  }, [focusTick]);

  const set = (change: Partial<Draft>, clear: string[] = []) => {
    setDraft((previous) => ({ ...previous, ...change }));
    setErrors((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) => !clear.includes(key))));
  };
  const fail = (error: unknown, focus: boolean) => {
    if (error instanceof ApiError && error.field === "path") return onPathError(workbookMessage(error), focus);
    setErrors(placeError(error, draft.mapping));
    if (focus) setFocusTick((tick) => tick + 1);
  };

  const sheetNames = useMemo(() => {
    const names = sheets ?? (source.sheet ? [source.sheet] : []);
    // A sheet the file no longer lists is not offered once the file has been read (`sheets` is set).
    return !sheets && draft.sheet && !names.includes(draft.sheet) ? [...names, draft.sheet] : names;
  }, [sheets, source.sheet, draft.sheet]);

  // The saved or chosen sheet is gone from the file: read the sheet names again without it so the select offers the sheets that exist now.
  const lostSheet = async (error: unknown) => {
    if (!(error instanceof ApiError) || (error.message !== "sheet-invalid" && error.message !== "sheet-missing")) return;
    try {
      onSheets((await workbookApi.headers(projectId)).sheets);
      setDraft((previous) => ({ ...previous, sheet: "" }));
      setHeaders(null);
    } catch {
      // The first error stays on screen.
    }
  };

  const readHeaders = async () => {
    const row = parseRow(draft.headerRow);
    if (row === null) {
      setErrors({ headerRow: HEADER_ROW_TEXT });
      return setFocusTick((tick) => tick + 1);
    }
    setBusy("headers");
    setErrors({});
    onPathError(null);
    try {
      const answer = await workbookApi.headers(projectId, draft.sheet || undefined, row);
      onSheets(answer.sheets);
      if (answer.headers) {
        setHeaders(answer.headers);
        onNotice(`Read ${answer.headers.filter((header) => header.trim()).length} headers from row ${row} of ${draft.sheet}.`);
      } else onNotice(`Found ${answer.sheets.length} visible sheet${answer.sheets.length === 1 ? "" : "s"}. Choose one, then press Read headers.`);
    } catch (error) {
      await lostSheet(error);
      fail(error, true);
    } finally {
      setBusy(null);
    }
  };

  const apply = async (shown: Preview) => {
    setBusy("apply");
    setCheckError("");
    try {
      const done = await workbookApi.apply(projectId, shown.previewId);
      setPreview(null);
      setResult(done);
      afterApply.current = "result";
      onNotice(`Applied: ${count.format(done.created)} created, ${count.format(done.updated)} updated, ${count.format(done.linked)} linked, ${count.format(done.skipped)} skipped.`);
    } catch (error) {
      // The server uses the id up before it writes, so only a busy answer leaves the check usable.
      const kept = error instanceof ApiError && error.message === "workbook-busy";
      if (!kept) setPreview(null);
      setCheckError(workbookMessage(error));
      afterApply.current = kept ? "apply" : "check";
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    const row = parseRow(draft.headerRow);
    const found: Errors = {};
    if (!draft.sheet) found.sheet = "Choose a sheet.";
    if (row === null) found.headerRow = HEADER_ROW_TEXT;
    const values: MappingBody["values"] = {};
    for (const name of VALUE_FIELDS) {
      const rows = draft.values[name].filter((entry) => entry.word.trim() || entry.target);
      if (rows.some((entry) => !entry.word.trim() || !entry.target)) found.values = `Give each ${FIELD_LABELS[name].toLowerCase()} word a Test Bench value, or remove it.`;
      else if (rows.length) values[name] = Object.fromEntries(rows.map((entry) => [entry.word.trim(), entry.target]));
    }
    if (Object.keys(found).length || row === null) {
      setErrors(found);
      return setFocusTick((tick) => tick + 1);
    }
    setBusy("save");
    setErrors({});
    onPathError(null);
    try {
      await workbookApi.setMapping(projectId, { sheet: draft.sheet, headerRow: row, layout: draft.layout, mapping: Object.fromEntries(Object.entries(draft.mapping).filter(([, header]) => header)), values });
      setPreview(null);
      setResult(null);
      setCheckError("");
      onNotice("Mapping saved. Check the workbook to see what it holds.");
      onSaved();
    } catch (error) {
      await lostSheet(error);
      fail(error, true);
    } finally {
      setBusy(null);
    }
  };

  const check = async () => {
    setBusy("check");
    setErrors({});
    setCheckError("");
    setResult(null);
    onPathError(null);
    onNotice("Checking the workbook…");
    try {
      const answer = await workbookApi.preview(projectId);
      setPreview(answer);
      const parts = CLASS_ORDER.filter((name) => answer.counts[name] > 0).map((name) => `${count.format(answer.counts[name])} ${CLASS_LABELS[name].toLowerCase()}`);
      onNotice(`Checked ${answer.sheet}: ${parts.length ? parts.join(", ") : "no rows"}. Nothing was changed.`);
    } catch (error) {
      setPreview(null);
      onNotice("");
      // The sheet names first, so the message appears with the select already offering the sheets that exist.
      await lostSheet(error);
      const message = workbookMessage(error);
      if (error instanceof ApiError && error.field === "path") onPathError(message, false);
      const placed = error instanceof ApiError && error.field === "path" ? {} : placeError(error, draft.mapping);
      setErrors(placed);
      // A message that already sits in an alert (the group, the reserved line) or on a select is not shown in a second alert: the polite region announces it once.
      if (Object.keys(placed).some((key) => key === "group" || key === "form" || key.startsWith("map:"))) onNotice(message);
      else setCheckError(message);
    } finally {
      setBusy(null);
    }
  };

  const options = (field: MappingField) => {
    const current = draft.mapping[field];
    const names = [...new Set((headers ?? []).filter((header) => header.trim()))];
    if (current && !names.includes(current)) names.push(current);
    // The id is the header text as the file holds it; only the label is shown on one line.
    return [{ id: NONE, label: "Not mapped" }, ...names.map((name) => ({ id: name, label: flat(name) }))];
  };

  const editValue = (name: ValueField, id: number, change: Partial<ValueRow>) => {
    setDraft((previous) => ({ ...previous, values: { ...previous.values, [name]: previous.values[name].map((entry) => (entry.id === id ? { ...entry, ...change } : entry)) } }));
    setErrors((previous) => ({ ...previous, values: "" }));
  };

  return (
    <>
      <section aria-labelledby="workbook-mapping" className="flex flex-col gap-4 border-t border-border pt-4">
        <h3 id="workbook-mapping" className="text-xs font-bold text-fg-muted uppercase">
          Sheet and columns
        </h3>
        <div ref={form} className="flex flex-col gap-4">
          <div className="flex flex-wrap items-start gap-3">
            <Select
              label="Sheet"
              help={helpText("workbook.sheet")}
              items={sheetNames.map((name) => ({ id: name, label: name }))}
              selectedKey={draft.sheet || null}
              placeholder="Choose a sheet"
              isDisabled={busy !== null}
              onSelectionChange={(id) => {
                set({ sheet: String(id) }, ["sheet"]);
                setHeaders(null);
              }}
              isInvalid={!!errors.sheet}
              errorMessage={errors.sheet}
              className="w-56 max-w-full"
            />
            <TextField
              name="headerRow"
              label="Header row"
              help={helpText("workbook.headerRow")}
              inputMode="numeric"
              value={draft.headerRow}
              onChange={(value) => {
                set({ headerRow: value }, ["headerRow"]);
                setHeaders(null);
              }}
              isInvalid={!!errors.headerRow}
              errorMessage={errors.headerRow}
              className="w-32"
            />
            <Button variant="secondary" className="mt-[26px]" isDisabled={busy !== null} onPress={() => void readHeaders()} {...busyRef(busy === "headers")}>
              Read headers
            </Button>
          </div>
          <SegmentedControl
            label="Steps layout"
            value={draft.layout}
            onChange={(id) => set({ layout: id as Layout })}
            items={[
              { id: "one-cell", label: "Steps in one cell" },
              { id: "row-per-step", label: "One row per step" },
            ]}
          />
          <p className="text-xs text-fg-muted">
            {draft.layout === "one-cell" ? "Each row is one case. Each line of the steps cell and of the expected results cell is one step." : "Rows with the same key, or with a blank key below a key, make one case with one step per row."}
          </p>
          <fieldset className="flex flex-col gap-3">
            <legend className="text-xs font-bold text-fg-muted">Columns for case fields</legend>
            <p className="text-xs text-fg-muted">{headers ? "Columns are found by their header text, ignoring capitals and spaces around it." : "Press Read headers to choose columns."}</p>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {MAPPING_FIELDS.map((name) => (
                <Select
                  key={name}
                  label={FIELD_LABELS[name]}
                  help={name === "key" ? helpText("workbook.key") : false}
                  description={name === "key" || name === "title" ? "Required" : undefined}
                  items={options(name)}
                  selectedKey={draft.mapping[name] ?? NONE}
                  isDisabled={!headers}
                  onSelectionChange={(id) => {
                    const header = String(id);
                    setDraft((previous) => ({ ...previous, mapping: { ...previous.mapping, [name]: header === NONE ? undefined : header } }));
                    setErrors((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== "map:" + name && key !== "group")));
                  }}
                  isInvalid={!!errors["map:" + name]}
                  errorMessage={errors["map:" + name]}
                />
              ))}
            </div>
            {errors.group && (
              <p role="alert" className="text-sm text-danger-fg">
                {errors.group}
              </p>
            )}
          </fieldset>
          <div className="flex flex-col gap-3">
            <SectionLabel>Value mapping</SectionLabel>
            <p className="text-xs text-fg-muted">If your workbook uses other words for category, priority or status, say which Test Bench value each word means. Other words must match a Test Bench value.</p>
            {VALUE_FIELDS.map((name) => (
              <fieldset key={name} className="flex flex-col gap-2 rounded-lg border border-border p-3">
                <legend className="px-1 text-xs font-bold text-fg-muted">{FIELD_LABELS[name]} words</legend>
                {draft.values[name].map((entry, index) => (
                  <div key={entry.id} className="flex flex-wrap items-end gap-2">
                    <TextField
                      label={`${FIELD_LABELS[name]} word ${index + 1} in the workbook`}
                      hideLabel
                      help={false}
                      placeholder="P1"
                      spellCheck="false"
                      maxLength={100}
                      value={entry.word}
                      onChange={(word) => editValue(name, entry.id, { word })}
                    />
                    <Select
                      label={`Test Bench ${name} for word ${index + 1}`}
                      hideLabel
                      help={false}
                      placeholder="Choose a value"
                      items={VALUE_CHOICES[name].map((id) => ({ id, label: id }))}
                      selectedKey={entry.target || null}
                      onSelectionChange={(id) => editValue(name, entry.id, { target: String(id) })}
                      className="w-44"
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${name} word ${index + 1}${entry.word.trim() ? ` "${entry.word.trim()}"` : ""}`}
                      onPress={() => setDraft((previous) => ({ ...previous, values: { ...previous.values, [name]: previous.values[name].filter((other) => other.id !== entry.id) } }))}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </div>
                ))}
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onPress={() => setDraft((previous) => ({ ...previous, values: { ...previous.values, [name]: [...previous.values[name], { id: nextRow++, word: "", target: "" }] } }))}
                  >
                    <Plus aria-hidden="true" />
                    {`Add ${name} word`}
                  </Button>
                </div>
              </fieldset>
            ))}
            {/* Reserved line: a refused save appears here without moving the buttons. */}
            <p role="alert" className="min-h-5 text-sm text-danger-fg">
              {errors.values || errors.form}
            </p>
          </div>
          <div>
            <Button isDisabled={busy !== null} onPress={() => void save()} {...busyRef(busy === "save")}>
              Save mapping
            </Button>
          </div>
        </div>
      </section>

      <section aria-labelledby="workbook-check" className="flex flex-col gap-3 border-t border-border pt-4">
        <h3 id="workbook-check" className="text-xs font-bold text-fg-muted uppercase">
          Check workbook
        </h3>
        <p className="text-sm text-fg-muted">Compares the file with this project's cases using the saved mapping. Nothing is written to your cases. Apply writes only the new and changed rows.</p>
        <div ref={checkRow}>
          <Button isDisabled={busy !== null || !source.sheet} onPress={() => void check()} {...busyRef(busy === "check")}>
            Check workbook
          </Button>
          {!source.sheet && <span className="ml-3 text-xs text-fg-muted">Save the mapping first.</span>}
        </div>
        {checkError && <ErrorBlock>{checkError}</ErrorBlock>}
        {preview && (
          <>
            <PreviewResults key={preview.previewId} preview={preview} mapping={source.mapping} />
            <div ref={applyRow}>
              <Button isDisabled={busy !== null} onPress={() => setConfirmApply(true)} {...busyRef(busy === "apply")}>
                Apply
              </Button>
            </div>
            <ConfirmDialog
              title="Apply workbook"
              body={
                <p className="text-sm">{`Create ${count.format(preview.counts.new)} cases and update ${count.format(preview.counts.changed)} cases from "${source.fileName}"? Rows marked Edited here, Key exists, Invalid or Not in workbook are left as they are. The workbook file is not changed.`}</p>
              }
              confirmLabel="Apply"
              confirmVariant="primary"
              isOpen={confirmApply}
              // Cancel and Escape do nothing while the request runs: the focus target is set only when it ends.
              onOpenChange={(open) => busy !== "apply" && setConfirmApply(open)}
              isDisabled={busy !== null}
              onConfirm={() => apply(preview)}
            />
          </>
        )}
        {result && (
          <div ref={resultBox} tabIndex={-1} className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-focus">
            <p className="font-semibold tabular-nums">{`Applied: ${count.format(result.created)} created, ${count.format(result.updated)} updated, ${count.format(result.linked)} linked, ${count.format(result.skipped)} skipped.`}</p>
            {result.rows.length > 0 && (
              <ul className="grid gap-1">
                {result.rows.map((entry) => (
                  <li key={entry.row + ":" + entry.key} className="[overflow-wrap:anywhere]">{`Row ${entry.row}, ${entry.key}: ${skipReason(entry)}`}</li>
                ))}
              </ul>
            )}
            <p className="text-fg-muted">Press Check workbook to see the rows again.</p>
          </div>
        )}
      </section>
    </>
  );
}

const issueLabel = (field: string) => FIELD_LABELS[field as MappingField] ?? (field === "steps" ? "Steps" : field);

function PreviewResults({ preview, mapping }: { preview: Preview; mapping: WorkbookSource["mapping"] }) {
  const [filter, setFilter] = useState<RowClass | null>(null);
  const [page, setPage] = useState(0);
  const indexed = useMemo(() => preview.rows.map((row, index) => ({ row, index })), [preview.rows]);
  const filtered = useMemo(() => (filter ? indexed.filter((entry) => entry.row.class === filter) : indexed), [indexed, filter]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const shown = filtered.slice(page * PAGE, (page + 1) * PAGE);

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-fg-muted">{`File last saved ${formatTime(preview.modifiedAt)}`}</p>
      {preview.conflictCopies.length > 0 && (
        <div className="rounded-md border border-border bg-surface-muted p-3 text-sm">
          <ul className="mb-2 grid gap-0.5">
            {preview.conflictCopies.map((copy) => (
              <li key={copy.name} className="[overflow-wrap:anywhere]">{`${copy.name}, saved ${formatTime(copy.modifiedAt)}`}</li>
            ))}
          </ul>
          <p>These may be conflict copies made by a sync client. Make sure you chose the current file. Test Bench does not read them.</p>
        </div>
      )}
      <div role="group" aria-label="Show rows of one class" className="flex flex-wrap gap-2">
        {CLASS_ORDER.map((name) => (
          <CountChip
            key={name}
            tone={name === "invalid" ? "failed" : "none"}
            label={CLASS_LABELS[name]}
            count={preview.counts[name]}
            selected={filter === name}
            onPress={() => {
              setFilter(filter === name ? null : name);
              setPage(0);
            }}
          />
        ))}
      </div>
      <p role="status" className="text-xs text-fg-muted tabular-nums">
        {filtered.length
          ? `Rows ${count.format(page * PAGE + 1)} to ${count.format(page * PAGE + shown.length)} of ${count.format(filtered.length)}${filter ? ` (${CLASS_LABELS[filter]})` : ""}.`
          : "No rows."}
      </p>
      {filtered.length ? (
        <Table aria-label="Workbook rows">
          <TableHeader>
            <Column className="text-right">Row</Column>
            <Column isRowHeader>Key</Column>
            <Column>Title</Column>
            <Column>Class</Column>
            <Column>Issues</Column>
          </TableHeader>
          <TableBody items={shown}>
            {({ row, index }) => (
              <Row id={index}>
                <Cell className="text-right tabular-nums">{row.row ?? "—"}</Cell>
                <Cell className="font-semibold [overflow-wrap:anywhere]">{row.key || "(no key)"}</Cell>
                <Cell className="max-w-72 [overflow-wrap:anywhere]">{row.title}</Cell>
                <Cell className="whitespace-nowrap">{CLASS_LABELS[row.class]}</Cell>
                <Cell className="min-w-64">
                  <Issues row={row} mapping={mapping} />
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      ) : (
        <EmptyState>{filter ? `No ${CLASS_LABELS[filter].toLowerCase()} rows.` : "The sheet has no case rows below the header row."}</EmptyState>
      )}
      {pages > 1 && (
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" isDisabled={page === 0} onPress={() => setPage(page - 1)}>
            Previous rows
          </Button>
          <span className="text-xs text-fg-muted tabular-nums">{`Page ${page + 1} of ${pages}`}</span>
          <Button variant="secondary" size="sm" isDisabled={page >= pages - 1} onPress={() => setPage(page + 1)}>
            Next rows
          </Button>
        </div>
      )}
    </div>
  );
}

function Issues({ row, mapping }: { row: PreviewRow; mapping: WorkbookSource["mapping"] }) {
  if (!row.errors.length && !row.warnings.length && !row.differs.length) return <span className="text-fg-muted">—</span>;
  return (
    <ul className="grid gap-0.5">
      {row.errors.map((issue, index) => (
        <li key={"e" + index} className="[overflow-wrap:anywhere]">
          {issueText(issue, mapping)}
        </li>
      ))}
      {row.warnings.map((issue, index) => (
        <li key={"w" + index} className="[overflow-wrap:anywhere]">
          <span className="font-bold">Warning: </span>
          {issueText(issue, mapping)}
        </li>
      ))}
      {row.differs.length > 0 && <li className="[overflow-wrap:anywhere]">{`Differs from the project's case in: ${row.differs.map(issueLabel).join(", ")}.`}</li>}
    </ul>
  );
}
