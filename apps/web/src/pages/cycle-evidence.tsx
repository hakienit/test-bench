import { useEffect, useRef, useState } from "react";
import { FileText, FileUp, Paperclip, RotateCw, Trash2 } from "lucide-react";
import { Badge, Button, cx, Dialog, EmptyState, ErrorBlock, LinkButton, Loading, Panel, ProgressBar, SegmentedControl } from "@test-bench/ui";
import { type Artifact, artifactUrl, errorMessage, MESSAGES } from "../api";
import { testApi } from "../api-testing";
import { ConfirmDialog } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { formatSize } from "./run-evidence";

/** Files one action may attach, and what a case keeps from testers (the server's caps; it decides). */
export const MAX_PICK = 5;
export const MANUAL_LIMIT = 20;

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/** Only stored images are ever shown inline; PDF and text are downloaded, never framed. */
export const isImage = (type: string) => /^image\/(png|jpeg|webp|gif)$/.test(type);

/** A pasted image has no file name worth keeping. */
export const pasteName = (type: string) => `paste.${EXTENSIONS[type] ?? "png"}`;

/** One attach action takes 1 to 5 files; more is refused whole, with a code from MESSAGES. */
export function pickFiles(files: File[]): { files: File[]; error?: string } {
  return files.length > MAX_PICK ? { files: [], error: "too-many-picked" } : { files };
}

/** Items in the server's order (step, whole case last) as runs of one step. */
export function groupBySteps(items: Artifact[]): Array<{ step: number | null; items: Artifact[] }> {
  const groups: Array<{ step: number | null; items: Artifact[] }> = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.step === item.step) last.items.push(item);
    else groups.push({ step: item.step, items: [item] });
  }
  return groups;
}

interface Upload {
  id: number;
  caseId: string;
  file: File;
  name: string;
  kind: "screenshot" | "file";
  step: number | null;
  state: "uploading" | "failed";
  error?: string;
}

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/**
 * Evidence of the open case (TB-051c): paste, choose or drop 1 to 5 files, thumbnails by step, preview, delete and retry.
 * `step` is the current step number (1-based), null for a case without steps. Mounted once per cycle page so that an upload
 * that fails while another case is open still waits here for its retry. The server checks type, size and quotas.
 */
export function CaseEvidence({
  cycleId,
  caseId,
  projectId,
  step,
  closed,
  onCount,
  refresh = 0,
}: {
  cycleId: string;
  caseId: string;
  projectId: string;
  step: number | null;
  closed: boolean;
  /** Files stored for a case, for the list row and the case header. */
  onCount: (caseId: string, count: number) => void;
  /** Changes when files were stored from outside this list (an automatic capture); the list reloads. */
  refresh?: number;
}) {
  const { can, hosted } = useMe();
  const editable = !closed && can(projectId, "manual.execute");
  const list = useResource(() => testApi.itemArtifacts(cycleId, caseId).then((loaded) => ({ caseId, items: loaded.items ?? [] })), `${cycleId}:${caseId}:evidence`);
  // A key change keeps the last answer until the new one arrives; another case's files are never shown.
  const data = list.data?.caseId === caseId ? list.data : undefined;
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [target, setTarget] = useState<"step" | "case">("step");
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<Artifact | null>(null);
  const [deleting, setDeleting] = useState<Artifact | null>(null);
  const [note, setNote] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const counter = useRef(0);
  const open = useRef(caseId);
  open.current = caseId;
  const items = data?.items ?? [];
  const manual = items.filter((item) => item.source === "manual").length;
  const mine = uploads.filter((upload) => upload.caseId === caseId);

  useEffect(() => {
    if (data) onCount(caseId, data.items.length);
  }, [data]);

  useEffect(() => {
    if (refresh) list.reload();
  }, [refresh]);

  const send = async (upload: Upload) => {
    setUploads((all) => all.map((entry) => (entry.id === upload.id ? { ...entry, state: "uploading", error: undefined } : entry)));
    try {
      await testApi.attach(cycleId, upload.caseId, upload.file, { kind: upload.kind, name: upload.name, step: upload.step });
      setUploads((all) => all.filter((entry) => entry.id !== upload.id));
      if (open.current === upload.caseId) list.reload();
      setAnnouncement(`${upload.name} attached${upload.step ? ", step " + upload.step : ""}`);
    } catch (error) {
      const text = errorMessage(error, hosted);
      setUploads((all) => all.map((entry) => (entry.id === upload.id ? { ...entry, state: "failed", error: text } : entry)));
      setAnnouncement(`${upload.name} not attached: ${text}`);
    }
  };

  const attach = (files: File[], kind: "screenshot" | "file") => {
    if (!files.length) return;
    const picked = pickFiles(files);
    setNote(picked.error ? MESSAGES[picked.error]! : "");
    const started: Upload[] = picked.files.map((file) => ({
      id: ++counter.current,
      caseId,
      file,
      name: kind === "screenshot" ? pasteName(file.type) : file.name,
      kind,
      step: step !== null && target === "step" ? step : null,
      state: "uploading",
    }));
    setUploads((all) => [...all, ...started]);
    for (const upload of started) void send(upload);
  };

  // The paste handler lives on the document and always reads the latest props.
  const latest = useRef({ attach, editable });
  latest.current = { attach, editable };
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (!latest.current.editable || document.querySelector("[role=dialog]")) return;
      const images = [...(event.clipboardData?.files ?? [])].filter((file) => isImage(file.type));
      // Text in the clipboard belongs to the box that has the focus; a screenshot has none.
      if (!images.length || (typing(event.target) && event.clipboardData?.getData("text/plain"))) return;
      event.preventDefault();
      latest.current.attach(images, "screenshot");
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  const groups = groupBySteps(items);
  const shownTarget = step === null ? "case" : target;

  return (
    <Panel
      title="Evidence"
      help={helpText("manual.evidence")}
      aside={<span className="tabular-nums">{manual} of {MANUAL_LIMIT} files</span>}
      className="gap-2.5"
    >
      <p aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </p>
      {editable && (
        <div
          onDragOver={(event) => (event.preventDefault(), setDragging(true))}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            attach([...event.dataTransfer.files], "file");
          }}
          className={cx(
            "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-dashed px-3 py-2.5 text-xs",
            dragging ? "border-accent bg-accent-subtle" : "border-border-strong bg-canvas",
          )}
        >
          <FileUp aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
          <span className="min-w-0 flex-1 text-fg-muted">Paste a screenshot (Ctrl+V or Cmd+V), drop files here, or choose up to {MAX_PICK} files.</span>
          {step !== null && (
            <SegmentedControl
              label="Attach to"
              value={shownTarget}
              onChange={(id) => setTarget(id as "step" | "case")}
              items={[
                { id: "step", label: `Step ${step}` },
                { id: "case", label: "Whole case" },
              ]}
            />
          )}
          <Button variant="secondary" onPress={() => input.current?.click()}>
            <Paperclip aria-hidden="true" />
            Choose files…
          </Button>
          <input
            ref={input}
            type="file"
            multiple
            accept=".png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.log"
            className="sr-only"
            aria-label="Files to attach to this case"
            tabIndex={-1}
            onChange={(event) => {
              const files = [...(event.currentTarget.files ?? [])];
              event.currentTarget.value = "";
              attach(files, "file");
            }}
          />
        </div>
      )}
      <p role={note ? "alert" : undefined} className="min-h-4 text-xs text-danger-fg">
        {note}
      </p>
      {list.error && !data ? (
        <ErrorBlock onRetry={list.reload}>{errorMessage(list.error, hosted)}</ErrorBlock>
      ) : !data ? (
        <Loading />
      ) : !items.length && !mine.length ? (
        <EmptyState>{editable ? "No evidence yet. Paste a screenshot or attach a file." : "No evidence was attached to this case."}</EmptyState>
      ) : (
        <div className="flex flex-col gap-2.5">
          {mine.length > 0 && (
            <ul aria-label="Uploads in progress" className="flex flex-col gap-2">
              {mine.map((upload) => (
                <li key={upload.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-border px-3 py-2 text-xs">
                  <span className="grid size-10 shrink-0 place-items-center rounded-md border border-dashed border-border-strong text-fg-muted" aria-hidden="true">
                    <FileText className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    {upload.state === "uploading" ? (
                      <ProgressBar isIndeterminate label={`Uploading ${upload.name}…`} />
                    ) : (
                      <>
                        <p className="[overflow-wrap:anywhere] font-semibold text-heading">{upload.name}: upload failed, retry</p>
                        <p className="text-danger-fg">{upload.error}</p>
                      </>
                    )}
                  </div>
                  {upload.state === "failed" && (
                    <span className="flex gap-1.5">
                      <Button variant="secondary" size="sm" aria-label={`Retry ${upload.name}`} onPress={() => void send(upload)}>
                        <RotateCw aria-hidden="true" />
                        Retry
                      </Button>
                      <Button variant="ghost" size="sm" aria-label={`Discard ${upload.name}`} onPress={() => setUploads((all) => all.filter((entry) => entry.id !== upload.id))}>
                        Discard
                      </Button>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {groups.map((group) => (
            <section key={group.step ?? "case"} aria-label={group.step === null ? "Whole case" : `Step ${group.step}`} className="flex flex-col gap-1.5">
              <h3 className="text-[11px] font-bold text-fg-muted">{group.step === null ? "Whole case" : `Step ${group.step}`}</h3>
              <ul className="flex flex-wrap gap-2.5">
                {group.items.map((item) => (
                  <li key={item.id} className="flex w-36 flex-col gap-1 rounded-lg border border-border p-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setViewing(item)}
                      className="flex h-20 w-full items-center justify-center overflow-hidden rounded-md bg-canvas outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      {isImage(item.type) ? (
                        <img src={artifactUrl(item.id)} alt={`${item.name}, ${item.step ? "step " + item.step : "whole case"}`} loading="lazy" className="max-h-full max-w-full object-contain" />
                      ) : (
                        <span className="flex flex-col items-center gap-1 px-1 text-fg-muted">
                          <FileText aria-hidden="true" className="size-5" />
                          <span className="sr-only">{`${item.name}, ${item.step ? "step " + item.step : "whole case"}`}</span>
                        </span>
                      )}
                    </button>
                    <span className="truncate font-semibold text-heading" title={item.name}>
                      {item.name}
                    </span>
                    <span className="flex flex-wrap items-center gap-1 text-fg-muted tabular-nums">
                      {formatSize(item.size)}
                      {item.source === "auto" && <Badge>auto</Badge>}
                    </span>
                    <span className="flex flex-wrap items-center gap-1">
                      {!isImage(item.type) && (
                        <LinkButton variant="ghost" size="sm" href={artifactUrl(item.id)} download={item.name} aria-label={`Download ${item.name}`}>
                          Download
                        </LinkButton>
                      )}
                      {editable && (
                        <Button variant="ghost" size="sm" aria-label={`Delete ${item.name}`} onPress={() => setDeleting(item)}>
                          <Trash2 aria-hidden="true" />
                          Delete
                        </Button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      <Dialog
        title={viewing?.name ?? "Evidence"}
        isOpen={viewing !== null}
        onOpenChange={(isOpen) => !isOpen && setViewing(null)}
        footer={
          viewing && (
            <LinkButton variant="secondary" href={artifactUrl(viewing.id)} download={viewing.name}>
              Download
            </LinkButton>
          )
        }
      >
        {viewing &&
          (isImage(viewing.type) ? (
            <img src={artifactUrl(viewing.id)} alt={viewing.name} className="mx-auto block max-h-[70vh] max-w-full object-contain" />
          ) : (
            <p className="[overflow-wrap:anywhere]">
              {viewing.name} ({formatSize(viewing.size)}) is not shown here. Download it to open it.
            </p>
          ))}
      </Dialog>
      <ConfirmDialog
        title={`Delete ${deleting?.name ?? "this file"}?`}
        body="The file is removed from this case and cannot be restored."
        confirmLabel="Delete file"
        isOpen={deleting !== null}
        onOpenChange={(isOpen) => !isOpen && setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          await testApi.deleteArtifact(cycleId, deleting.id);
          setAnnouncement(`${deleting.name} deleted`);
          list.reload();
        }}
      />
    </Panel>
  );
}
