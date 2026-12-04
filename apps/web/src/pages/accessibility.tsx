import { type FormEvent, useEffect, useRef, useState } from "react";
import { Download, Paperclip, Trash2 } from "lucide-react";
import { Badge, type BadgeTone, Button, ChoiceChips, cx, Dialog, EmptyState, ErrorBlock, focusRing, Loading, PageHeader, Panel, ScrollArea, Select, TextField } from "@test-bench/ui";
import { ApiError, MESSAGES } from "../api";
import {
  A11Y_LABELS,
  A11Y_VALUES,
  a11yApi,
  a11yError,
  type A11yMatrix,
  type A11yReportFormat,
  type A11yRow,
  type A11yTargetId,
  type A11yValue,
  NOTE_REQUIRED,
} from "../api-accessibility";
import { ConfirmDialog, FormDialog, formatTime, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { type Location, navigate, useLocation } from "../router";
import { formatSize } from "./run-evidence";

const NUMBER = new Intl.NumberFormat();
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 20;
const TOO_LARGE = "The file is larger than 10 MB. Attach a smaller one.";
const REPORT_FORMATS: Array<{ id: A11yReportFormat; label: string }> = [
  { id: "html", label: "HTML" },
  { id: "pdf", label: "PDF" },
  { id: "docx", label: "DOCX" },
];
// The colour backs the words and carries no judgement of the whole product.
const TONES: Record<A11yValue, BadgeTone> = {
  supports: "success",
  "partially supports": "warning",
  "does not support": "danger",
  "not applicable": "neutral",
  "not evaluated": "neutral",
};
const th = "border-b border-border px-2.5 py-[7px] text-left text-xs font-bold text-fg-muted";
const td = "border-b border-border px-2.5 py-2 align-top";

const ValueBadge = ({ value }: { value: A11yValue }) => <Badge tone={TONES[value]}>{A11Y_LABELS[value]}</Badge>;
const who = (by: string | null, at: string | null) => (at ? [by || null, formatTime(at)].filter(Boolean).join(", ") : "—");

/**
 * The report buttons: the file is fetched here, so a refusal (no target, no PDF browser) is a message and nothing is saved.
 * Presses during a request are ignored (no disabled button, which would drop the focus).
 */
export function ReportExport({ projectId }: { projectId: string }) {
  const { hosted } = useMe();
  const [busy, setBusy] = useState<A11yReportFormat | null>(null);
  const [status, setStatus] = useState("");
  const [failure, setFailure] = useState("");
  const run = async (format: A11yReportFormat) => {
    if (busy) return;
    setBusy(format);
    setFailure("");
    setStatus(`Preparing the ${format.toUpperCase()} report…`);
    try {
      await a11yApi.report(projectId, format);
      setStatus(`The ${format.toUpperCase()} report was saved.`);
    } catch (error) {
      setStatus("");
      setFailure(a11yError(error, hosted));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="flex flex-col gap-1.5">
      <div role="group" aria-label="Export the report" className="flex flex-wrap items-center gap-1.5">
        {REPORT_FORMATS.map((format) => (
          <Button key={format.id} variant="secondary" size="sm" onPress={() => void run(format.id)}>
            <Download aria-hidden="true" />
            {format.label}
          </Button>
        ))}
      </div>
      <p aria-live="polite" className="sr-only">
        {status}
      </p>
      <p role={failure ? "alert" : undefined} className="min-h-4 text-xs text-danger-fg [overflow-wrap:anywhere]">
        {failure}
      </p>
    </div>
  );
}

/** One criterion: history, evidence and, with `manual.execute`, the save form, the upload and the delete. */
function Details({
  projectId,
  target,
  row,
  canRecord,
  onChanged,
  onStale,
  onClose,
}: {
  projectId: string;
  target: A11yTargetId;
  row: A11yRow;
  canRecord: boolean;
  onChanged: () => void;
  onStale: () => void;
  onClose: () => void;
}) {
  const { hosted } = useMe();
  const detail = useResource(() => a11yApi.detail(projectId, row.criterion), `a11y-detail:${projectId}:${target}:${row.criterion}`);
  const [value, setValue] = useState<A11yValue>(row.value);
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<{ value?: string; note?: string; form?: string }>({});
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const attach = useRef<HTMLButtonElement>(null);
  const attempted = useRef(false);
  const files = detail.data?.evidence ?? [];

  // The attach button is disabled while a file goes up, which drops the focus; put it back when the attempt ends.
  useEffect(() => {
    if (!uploading && attempted.current) attach.current?.focus();
    attempted.current = uploading;
  }, [uploading]);

  /** The server decided the target moved: close, reload the matrix and let the page say so. */
  const refused = (error: unknown) => {
    if (error instanceof ApiError && error.message === "target-changed") {
      onStale();
      return true;
    }
    return false;
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const first = (name: string) => form.current?.querySelector<HTMLElement>(`[name=${name}]`)?.focus();
    if (NOTE_REQUIRED.includes(value) && !note.trim()) {
      setErrors({ note: MESSAGES["note-required"]! });
      return first("note");
    }
    setSaving(true);
    setErrors({});
    try {
      await a11yApi.save(projectId, { target, criterion: row.criterion, value, note });
      setNote("");
      setAnnouncement(`Result saved for criterion ${row.criterion}.`);
      detail.reload();
      onChanged();
    } catch (error) {
      if (refused(error)) return;
      const text = a11yError(error, hosted);
      const field = error instanceof ApiError ? (error.message === "note-required" ? "note" : error.field) : undefined;
      setErrors(field === "note" || field === "value" ? { [field]: text } : { form: text });
      if (field === "note") queueMicrotask(() => first("note"));
    } finally {
      setSaving(false);
    }
  };

  const send = async (file: File) => {
    if (file.size > MAX_BYTES) return setUploadError(TOO_LARGE);
    setUploading(true);
    setUploadError("");
    try {
      await a11yApi.attach(projectId, target, row.criterion, file);
      setAnnouncement(`${file.name} attached.`);
      detail.reload();
      onChanged();
    } catch (error) {
      if (!refused(error)) setUploadError(a11yError(error, hosted));
    } finally {
      setUploading(false);
    }
  };

  const heading = "text-xs font-bold text-heading";
  return (
    <Dialog title={`Criterion ${row.criterion}: ${row.title}`} size="wide" isOpen onOpenChange={(open) => !open && onClose()}>
      <div className="flex flex-col gap-5">
        <p aria-live="polite" className="sr-only">
          {announcement}
        </p>
        <p className="text-xs text-fg-muted">
          Level {row.level} · current result <ValueBadge value={row.value} />
        </p>
        {detail.error && !detail.data ? (
          <ErrorBlock onRetry={detail.reload}>{a11yError(detail.error, hosted)}</ErrorBlock>
        ) : !detail.data ? (
          <Loading />
        ) : (
          <>
            {canRecord && (
              <form ref={form} onSubmit={(event) => void save(event)} noValidate autoComplete="off" aria-label="Record a result" className="flex flex-col gap-3">
                <h3 className={heading}>Record a result</h3>
                <Select
                  label="Result"
                  help={false}
                  items={A11Y_VALUES.map((id) => ({ id, label: A11Y_LABELS[id] }))}
                  selectedKey={value}
                  onSelectionChange={(key) => setValue(String(key) as A11yValue)}
                  isInvalid={Boolean(errors.value)}
                  errorMessage={errors.value}
                />
                <TextField
                  label="Note"
                  name="note"
                  help={false}
                  multiline
                  rows={3}
                  value={note}
                  onChange={setNote}
                  description="Up to 2,000 characters. Required for Partially supports and Does not support."
                  isInvalid={Boolean(errors.note)}
                  errorMessage={errors.note}
                />
                <p role={errors.form ? "alert" : undefined} className="min-h-4 text-xs text-danger-fg [overflow-wrap:anywhere]">
                  {errors.form}
                </p>
                <div>
                  <Button type="submit">
                    {saving ? "Saving…" : "Save result"}
                  </Button>
                </div>
              </form>
            )}
            <section aria-labelledby="a11y-history" className="flex flex-col gap-2">
              <h3 id="a11y-history" className={heading}>
                History
              </h3>
              {detail.data.history.length ? (
                <ol className="flex flex-col gap-2">
                  {detail.data.history.map((entry, index) => (
                    <li key={index} className="flex flex-col gap-1 rounded-lg border border-border px-3 py-2 text-xs">
                      <span className="flex flex-wrap items-center gap-2">
                        <ValueBadge value={entry.value} />
                        <span className="text-fg-muted">{who(entry.by, entry.at)}</span>
                      </span>
                      {entry.note && <span className="text-fg whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.note}</span>}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-xs text-fg-muted">No result has been recorded for this criterion.</p>
              )}
            </section>
            <section aria-labelledby="a11y-evidence" className="flex flex-col gap-2">
              <div className="flex items-center gap-3">
                <h3 id="a11y-evidence" className={heading}>
                  Evidence
                </h3>
                <span className="ml-auto text-xs text-fg-muted tabular-nums">
                  {files.length} of {MAX_FILES} files
                </span>
              </div>
              {files.length ? (
                <ul className="flex flex-col gap-2">
                  {files.map((file) => (
                    <li key={file.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border px-3 py-2 text-xs">
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        {/* Images open inline, other types download; the server decides (nosniff, ADR 0071). */}
                        <a
                          href={a11yApi.evidenceUrl(projectId, file.id)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={cx("rounded-sm font-semibold text-accent-fg underline [overflow-wrap:anywhere]", focusRing)}
                        >
                          {file.name}
                        </a>
                        <span className="text-fg-muted tabular-nums">
                          {formatSize(file.size)} · {formatTime(file.createdAt)}
                          {file.createdBy ? ` · ${file.createdBy}` : ""}
                        </span>
                      </span>
                      {canRecord && (
                        <Button variant="ghost" size="sm" aria-label={`Delete ${file.name}`} onPress={() => setDeleting({ id: file.id, name: file.name })}>
                          <Trash2 aria-hidden="true" />
                          Delete
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-fg-muted">No evidence is attached to this criterion.</p>
              )}
              {canRecord && (
                <div className="flex flex-col gap-1.5">
                  <div>
                    <Button ref={attach} variant="secondary" size="sm" isDisabled={uploading || files.length >= MAX_FILES} onPress={() => picker.current?.click()}>
                      <Paperclip aria-hidden="true" />
                      {uploading ? "Attaching…" : "Attach a file…"}
                    </Button>
                    <input
                      ref={picker}
                      type="file"
                      name="evidence"
                      accept=".png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.log"
                      className="sr-only"
                      aria-label={`File to attach to criterion ${row.criterion}`}
                      tabIndex={-1}
                      disabled={uploading}
                      onChange={(event) => {
                        const file = event.currentTarget.files?.[0];
                        event.currentTarget.value = "";
                        if (file) void send(file);
                      }}
                    />
                  </div>
                  <p className="text-xs text-fg-muted">PNG, JPEG, WebP, GIF, PDF, TXT or LOG, up to 10 MB each.</p>
                  <p role={uploadError ? "alert" : undefined} className="min-h-4 text-xs text-danger-fg [overflow-wrap:anywhere]">
                    {uploadError}
                  </p>
                </div>
              )}
            </section>
          </>
        )}
      </div>
      <ConfirmDialog
        title={`Delete ${deleting?.name ?? "this file"}?`}
        body="The file is removed from this criterion and cannot be restored."
        confirmLabel="Delete file"
        isOpen={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await a11yApi.deleteEvidence(projectId, deleting.id);
          } catch (error) {
            // A file that is already gone is the state the person asked for.
            if (!(error instanceof ApiError && error.message === "not-found")) throw error;
          }
          setAnnouncement(`${deleting.name} deleted.`);
          detail.reload();
          onChanged();
        }}
      />
    </Dialog>
  );
}

const targetItems = (matrix: A11yMatrix) =>
  matrix.targets.filter((item) => item.id !== matrix.target?.id).map((item) => ({ id: item.id, label: `${item.name}, version ${item.version}` }));

/** First pin: the catalogue the server sent, listed with its version (two entries share a name). */
function TargetPicker({ matrix, onPin }: { matrix: A11yMatrix; onPin: (id: A11yTargetId) => Promise<void> }) {
  const [choice, setChoice] = useState<A11yTargetId | null>(null);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const { hosted } = useMe();
  return (
    <form
      noValidate
      className="flex flex-col gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!choice || pending) return;
        setPending(true);
        setFailure("");
        try {
          await onPin(choice);
        } catch (error) {
          setFailure(a11yError(error, hosted));
        } finally {
          setPending(false);
        }
      }}
    >
      <div className="flex flex-wrap items-end gap-2">
        <Select className="w-72 max-w-full" label="Target" help={false} placeholder="Choose a target" items={targetItems(matrix)} selectedKey={choice} onSelectionChange={(key) => setChoice(key as A11yTargetId)} />
        <Button type="submit">Pin</Button>
      </div>
      <p role={failure ? "alert" : undefined} className="min-h-4 text-xs text-danger-fg [overflow-wrap:anywhere]">
        {failure}
      </p>
    </form>
  );
}

function ChangeTarget({ matrix, onPin }: { matrix: A11yMatrix; onPin: (id: A11yTargetId) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<A11yTargetId | null>(null);
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        onPress={() => {
          setChoice(null);
          setOpen(true);
        }}
      >
        Change target
      </Button>
      <FormDialog
        title="Change target"
        submitLabel="Pin target"
        isOpen={open}
        onOpenChange={setOpen}
        submitDisabled={!choice}
        onSubmit={async () => {
          if (choice) await onPin(choice);
        }}
      >
        {() => (
          <>
            <p>The new target starts with every criterion not evaluated. The results recorded for the current target stay stored, and pinning that target again shows them.</p>
            <Select
              label="New target"
              help={false}
              placeholder="Choose a target"
              items={targetItems(matrix)}
              selectedKey={choice}
              onSelectionChange={(key) => setChoice(key as A11yTargetId)}
            />
          </>
        )}
      </FormDialog>
    </>
  );
}

const FILTER_KEY = "result";
const filterOf = (location: Location): A11yValue | "all" => {
  const value = location.query.get(FILTER_KEY);
  return A11Y_VALUES.find((id) => id === value) ?? "all";
};

function Matrix({ projectId, location }: { projectId: string; location: Location }) {
  const { can, hosted } = useMe();
  const canPin = can(projectId, "settings.manage");
  const canRecord = can(projectId, "manual.execute");
  const loaded = useResource(() => a11yApi.matrix(projectId), "a11y-matrix:" + projectId);
  // The answer of a pin replaces the matrix without a second read; any reload after that wins.
  const [pinned, setPinned] = useState<A11yMatrix>();
  useEffect(() => setPinned(undefined), [loaded.data]);
  const matrix = pinned ?? loaded.data;
  const [open, setOpen] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const filter = filterOf(location);

  const pin = async (id: A11yTargetId) => {
    const next = await a11yApi.pin(projectId, id);
    setPinned(next);
    setNotice("");
    setOpen(null);
    setAnnouncement(`Target set to ${next.target?.name ?? ""}, version ${next.target?.version ?? ""}.`);
  };

  const heading = (
    <PageHeader
      title="Accessibility"
      help={helpText("accessibility.page")}
      description="The team's own result for each criterion of one accessibility target."
      actions={matrix?.target ? <ReportExport projectId={projectId} /> : undefined}
    />
  );

  if (!matrix) {
    return (
      <>
        {heading}
        {loaded.error ? (
          <ErrorBlock onRetry={loaded.error instanceof ApiError && loaded.error.status === 403 ? undefined : loaded.reload}>{a11yError(loaded.error, hosted)}</ErrorBlock>
        ) : (
          <Loading />
        )}
      </>
    );
  }

  const { target, rows, counts } = matrix;
  const shown = filter === "all" ? rows : rows.filter((row) => row.value === filter);
  const detailRow = open ? rows.find((row) => row.criterion === open) : undefined;

  return (
    <div className="flex flex-col gap-3.5">
      {heading}
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <p role={notice ? "alert" : undefined} className="min-h-4 text-sm text-danger-fg">
        {notice}
      </p>
      <Panel title="Target">
        {target ? (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1 text-[13px] font-semibold text-heading">
                {target.name}, version {target.version}
              </p>
              {canPin && <ChangeTarget matrix={matrix} onPin={pin} />}
            </div>
            <p className="text-xs text-fg">{matrix.statement}</p>
            <p className="text-xs text-fg-muted [overflow-wrap:anywhere]">{target.attribution}</p>
          </>
        ) : (
          <>
            <p className="text-[13px] font-semibold text-heading">No target set</p>
            {canPin && (
              <>
                <p className="text-xs text-fg-muted">Choose the standard to record results against. You can change it later.</p>
                <TargetPicker matrix={matrix} onPin={pin} />
              </>
            )}
          </>
        )}
      </Panel>
      {target && (
        <Panel title="Criteria" padding="none">
          <div className="flex flex-col gap-3 px-4 pb-3">
            <ChoiceChips
              label="Show criteria by result"
              value={filter}
              onChange={(id) => navigate("accessibility", { [FILTER_KEY]: id === "all" ? undefined : id })}
              items={[
                { id: "all", label: <>All <span className="tabular-nums">{NUMBER.format(rows.length)}</span></> },
                ...A11Y_VALUES.map((id) => ({
                  id,
                  label: (
                    <>
                      {A11Y_LABELS[id]} <span className="tabular-nums">{NUMBER.format(counts[id])}</span>
                    </>
                  ),
                })),
              ]}
            />
            <p aria-live="polite" className="sr-only">
              {NUMBER.format(shown.length)} criteria shown
            </p>
          </div>
          {shown.length ? (
            <ScrollArea label="Scrollable table of criteria">
              <table className="w-full border-separate border-spacing-0 text-xs">
                <caption className="sr-only">{`${target.name}, version ${target.version}: the result recorded for each criterion`}</caption>
                <thead>
                  <tr>
                    <th scope="col" className={th}>
                      Criterion
                    </th>
                    <th scope="col" className={th}>
                      Level
                    </th>
                    <th scope="col" className={th}>
                      Title
                    </th>
                    <th scope="col" className={th}>
                      Result
                    </th>
                    <th scope="col" className={th}>
                      Note
                    </th>
                    <th scope="col" className={th}>
                      Recorded
                    </th>
                    <th scope="col" className={cx(th, "text-right")}>
                      Evidence
                    </th>
                    <th scope="col" className={th}>
                      <span className="sr-only">Details</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((row) => (
                    <tr key={row.criterion} className="text-fg">
                      <th scope="row" className={cx(td, "text-left font-semibold whitespace-nowrap tabular-nums")}>
                        {row.criterion}
                      </th>
                      <td className={td}>{row.level}</td>
                      <td className={cx(td, "min-w-48 [overflow-wrap:anywhere]")}>{row.title}</td>
                      <td className={td}>
                        <ValueBadge value={row.value} />
                      </td>
                      <td className={cx(td, "min-w-40 max-w-72 text-fg-muted [overflow-wrap:anywhere]")}>
                        <span className="line-clamp-3 whitespace-pre-line">{row.note || "—"}</span>
                      </td>
                      <td className={cx(td, "min-w-36 text-fg-muted")}>{who(row.by, row.at)}</td>
                      <td className={cx(td, "text-right tabular-nums")}>{NUMBER.format(row.evidence)}</td>
                      <td className={td}>
                        <Button variant="ghost" size="sm" aria-label={`Details of criterion ${row.criterion}`} onPress={() => setOpen(row.criterion)}>
                          Details
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollArea>
          ) : (
            <EmptyState inset>No criteria match</EmptyState>
          )}
        </Panel>
      )}
      {target && detailRow && (
        <Details
          key={detailRow.criterion}
          projectId={projectId}
          target={target.id}
          row={detailRow}
          canRecord={canRecord}
          onChanged={loaded.reload}
          onStale={() => {
            setOpen(null);
            setNotice(MESSAGES["target-changed"]!);
            loaded.reload();
          }}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

/** TB-080b: the accessibility criterion matrix of the project, internal members only (the server answers 403 to an external account). */
export function AccessibilityPage({ location }: { location?: Location }) {
  const { projectId } = useProject();
  const own = useLocation();
  if (!projectId)
    return (
      <>
        <PageHeader title="Accessibility" />
        <NoProject />
      </>
    );
  return <Matrix key={projectId} projectId={projectId} location={location ?? own} />;
}
