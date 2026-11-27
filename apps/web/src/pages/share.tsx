import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { Badge, Button, Dialog, LinkButton, Panel, SectionLabel, TextField } from "@test-bench/ui";
import { ApiError, errorMessage, MESSAGES } from "../api";
import { type ShareItem, type ShareStatus, type SyncResult, testApi } from "../api-testing";
import { ConfirmDialog, FormDialog, formatTime, LoadState, useFormSubmit } from "../components";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { href } from "../router";

const WARNING = "Everyone who can open this folder can read these cases. Never put passwords or tokens in case text.";

const ATTENTION = {
  "invalid-json": "Not valid JSON.",
  "conflict-markers": "Contains git conflict markers. Resolve them in git.",
  "conflicted-copy": "A conflicted copy made by your sync tool. Keep one file and delete the other.",
  "unknown-file": "Not a Test Bench file.",
  "too-large": "Larger than 8 MiB.",
  "folder-too-large": "More than 20,000 files or 256 MiB in all: the folder was not synced. Remove files, then choose Sync now.",
} as const;

/** The project's share status; hosted instances have no sharing, so nothing is requested there. */
export function useShareStatus(projectId: string) {
  const { hosted } = useMe();
  return useResource<ShareStatus | null>(() => (hosted ? Promise.resolve(null) : testApi.share(projectId)), "share-" + projectId + hosted);
}

/** Shown at the top of the project and cases pages when the last sync could not reach the folder. */
export function OfflineBanner({ status }: { status: ShareStatus | null | undefined }) {
  const sync = status?.lastSync;
  if (!sync || sync.ok || sync.error !== "share-folder-unavailable") return null;
  return (
    <p role="status" className="rounded-lg bg-warning-subtle px-3 py-2 text-sm text-warning-fg">
      Shared folder not reachable: working offline
    </p>
  );
}

/**
 * Runs an action; when the server asks for the tester name, asks for it and then runs the action again.
 * `run` answers false when the action was deferred that way.
 */
export function useTesterGuard(onFailure: (message: string) => void, onRetried?: () => void) {
  const [pending, setPending] = useState<{ action: () => Promise<unknown> } | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      return true;
    } catch (error) {
      if (!(error instanceof ApiError && error.message === "tester-name-required")) throw error;
      setPending({ action });
      return false;
    }
  };
  const dialog = pending && (
    <TesterNameDialog
      onClose={() => setPending(null)}
      onSaved={() => void run(pending.action).then(() => onRetried?.(), (error) => onFailure(errorMessage(error)))}
    />
  );
  return { run, dialog };
}

function TesterNameDialog({ onSaved, onClose }: { onSaved: () => void; onClose: () => void }) {
  const tester = useResource(testApi.tester, "tester");
  if (tester.loading && !tester.data) return null;
  return (
    <FormDialog
      title="Your name"
      submitLabel="Save name"
      isOpen
      onOpenChange={(open) => !open && onClose()}
      onSubmit={async (values) => {
        await testApi.setTester((values.name ?? "").trim());
        onSaved();
      }}
    >
      {(errors) => (
        <>
          <p className="text-sm text-fg-muted">{MESSAGES["tester-name-required"]}</p>
          <TextField
            name="name"
            label="Your name"
            description="1 to 80 characters."
            defaultValue={tester.data?.name ?? tester.data?.suggested ?? ""}
            maxLength={80}
            autoFocus
            isInvalid={!!errors.name}
            errorMessage={errors.name}
          />
        </>
      )}
    </FormDialog>
  );
}

const by = (item: ShareItem) => item.by || "a teammate";

function describe(item: ShareItem) {
  if (item.state === "pending") return "Not shared yet. The next sync writes it to the folder.";
  if (item.state === "key-clash") return `Same key as another case here, from ${by(item)}. Give it a free key to keep both.`;
  if (item.reason === "deleted-remote") return `Deleted by ${by(item)}, changed by you.`;
  if (item.reason === "has-results") return `Deleted by ${by(item)}; it is in a cycle here, so it stays. Keep it, or mark it deprecated.`;
  if (item.reason === "in-baseline") return `Deleted by ${by(item)}; it is in a release baseline here, so it stays.`;
  return `Changed here and by ${by(item)}${item.at ? " on " + formatTime(item.at) : ""}. Neither side was overwritten.`;
}

function RenameForm({ onRename }: { onRename: (key: string) => Promise<void> }) {
  const { errors, busy, submit } = useFormSubmit((values) => onRename((values.key ?? "").trim()));
  return (
    <form onSubmit={submit} className="flex flex-wrap items-start gap-2">
      <TextField name="key" label="New key" placeholder="L02" isInvalid={!!errors.key} errorMessage={errors.key} />
      <Button type="submit" size="sm" variant="secondary" className="mt-6" isDisabled={busy}>
        Rename
      </Button>
      {errors.form && (
        <p role="alert" className="basis-full text-sm text-danger-fg">
          {errors.form}
        </p>
      )}
    </form>
  );
}

function ItemRow({
  item,
  busy,
  onResolve,
  onDelete,
  onRename,
}: {
  item: ShareItem;
  busy: boolean;
  onResolve: (choice: "mine" | "theirs") => void;
  onDelete: () => void;
  onRename: (key: string) => Promise<void>;
}) {
  const deleted = item.reason === "deleted-remote";
  return (
    <li className="py-3">
      <div role="group" aria-label={"Case " + item.key} className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-semibold">{item.key}</span>
          {item.state === "pending" && <Badge>Not shared yet</Badge>}
          {item.state === "conflict" && <Badge tone="warning">Conflict</Badge>}
          {item.state === "key-clash" && <Badge tone="warning">Same key</Badge>}
          {item.state === "kept" && <Badge tone="info">Kept</Badge>}
        </div>
        <p className="text-sm text-fg-muted">{describe(item)}</p>
        {item.state === "conflict" && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => onResolve("mine")}>
              {deleted ? "Keep it" : "Keep mine"}
            </Button>
            <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => (deleted ? onDelete() : onResolve("theirs"))}>
              {deleted ? "Delete here" : "Take theirs"}
            </Button>
          </div>
        )}
        {item.state === "key-clash" && <RenameForm onRename={onRename} />}
      </div>
    </li>
  );
}

function SyncSummary({ sync }: { sync: SyncResult }) {
  return sync.ok ? (
    <p className="text-sm">
      Last sync {formatTime(sync.at)}: {sync.written} written, {sync.applied} applied, {sync.conflicts} conflicting.
    </p>
  ) : (
    <p className="text-sm text-warning-fg">
      Last sync {formatTime(sync.at)} did not run. {MESSAGES[sync.error ?? ""] ?? ""}
    </p>
  );
}

/** The project's shared folder: set it, sync, and settle what a sync could not decide alone. */
export function SharePanel({ projectId, share }: { projectId: string; share: ReturnType<typeof useShareStatus> }) {
  const status = share.data;
  const sync = status?.lastSync;
  const [editing, setEditing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [deleting, setDeleting] = useState<ShareItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const tester = useTesterGuard(setFailure, share.reload);

  /** One action at a time; its error shows under the buttons. */
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setFailure("");
    try {
      await tester.run(action);
      share.reload();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const resolve = (item: ShareItem, choice: "mine" | "theirs" | "rename", key?: string) =>
    tester.run(() => testApi.resolveShare(projectId, { shareId: item.shareId, choice, key })).then(() => share.reload());

  return (
    <Panel title="Shared folder">
      <p className="max-w-2xl text-sm text-fg-muted">
        Cases and requirements are written to a folder your team shares, such as one in your git repository or a synced folder, and teammates' changes are read from it.
        Test Bench never runs git: commit and push as you do for any file.
      </p>
      <LoadState loading={share.loading} error={share.error} onRetry={share.reload} empty={!status} emptyText="">
        <div className="flex flex-col gap-3">
          {status?.folder ? <p className="font-mono text-sm [overflow-wrap:anywhere]">{status.folder}</p> : <p className="text-sm text-fg-muted">No shared folder yet. Set one to share this project's cases.</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant={status?.folder ? "secondary" : "primary"} onPress={() => setEditing(true)}>
              {status?.folder ? "Change folder" : "Set shared folder"}
            </Button>
            {status?.folder && (
              <>
                <Button size="sm" isDisabled={busy || status.running} onPress={() => void perform(() => testApi.syncShare(projectId))}>
                  <RefreshCw aria-hidden="true" />
                  Sync now
                </Button>
                <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => setStopping(true)}>
                  Stop sharing
                </Button>
              </>
            )}
          </div>
          {status?.running && <p role="status" className="text-sm text-fg-muted">{MESSAGES["sync-running"]}</p>}
          {failure && (
            <p role="alert" className="text-sm text-danger-fg">
              {failure}
            </p>
          )}
          {status?.folder && (sync ? <SyncSummary sync={sync} /> : <p className="text-sm text-fg-muted">Not synced yet.</p>)}

          {sync?.skipped.length ? (
            <section className="flex flex-col gap-1">
              <SectionLabel>Skipped files</SectionLabel>
              <p className="text-sm text-fg-muted">These files were not imported. Fix them, then sync again.</p>
              <ul className="flex flex-col gap-1 text-sm">
                {sync.skipped.map((entry) => (
                  <li key={entry.file + entry.field}>
                    <span className="font-mono">{entry.file}</span>: {entry.field} — {errorMessage(new ApiError(400, entry.error))}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {sync?.attention.length ? (
            <section className="flex flex-col gap-1">
              <SectionLabel>Needs attention</SectionLabel>
              <ul className="flex flex-col gap-1 text-sm">
                {sync.attention.map((entry) => (
                  <li key={entry.file}>
                    <span className="font-mono">{entry.file}</span>: {ATTENTION[entry.reason]}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {status?.items?.length ? (
            <section className="flex flex-col gap-1">
              <SectionLabel>Not in sync</SectionLabel>
              <ul className="divide-y divide-border">
                {status.items.map((item) => (
                  <ItemRow
                    key={item.shareId}
                    item={item}
                    busy={busy}
                    onResolve={(choice) => void perform(() => testApi.resolveShare(projectId, { shareId: item.shareId, choice }))}
                    onDelete={() => setDeleting(item)}
                    onRename={(key) => resolve(item, "rename", key)}
                  />
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </LoadState>

      <FormDialog
        title="Set shared folder"
        submitLabel="Save folder"
        isOpen={editing}
        onOpenChange={setEditing}
        onSubmit={async (values) => {
          await tester.run(() => testApi.setShare(projectId, (values.path ?? "").trim()));
          share.reload();
        }}
      >
        {(errors) => (
          <>
            <p className="text-sm text-fg-muted">{WARNING}</p>
            <TextField
              name="path"
              label="Folder path"
              description="The full path of a folder on this computer. It must be outside Test Bench's data folder."
              defaultValue={status?.folder ?? ""}
              autoFocus
              isInvalid={!!errors.path}
              errorMessage={errors.path}
            />
          </>
        )}
      </FormDialog>
      <ConfirmDialog
        title="Stop sharing?"
        body="This project stops syncing with the folder. The files stay in the folder and the cases stay here."
        confirmLabel="Stop sharing"
        isOpen={stopping}
        onOpenChange={setStopping}
        onConfirm={async () => {
          await testApi.removeShare(projectId);
          share.reload();
        }}
      />
      <ConfirmDialog
        title={"Delete " + (deleting?.key ?? "") + " here?"}
        body="The case is deleted on this computer. Your teammate already deleted it from the folder. A case that is in a cycle cannot be deleted; mark it deprecated instead."
        confirmLabel="Delete here"
        isOpen={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        onConfirm={() => (deleting ? resolve(deleting, "theirs") : Promise.resolve())}
      />
      {tester.dialog}
    </Panel>
  );
}

/** "Join a shared folder" on the projects page: creates the project from the folder, then offers to open it. */
export function JoinFolderDialog({ isOpen, onOpenChange, onJoined }: { isOpen: boolean; onOpenChange: (open: boolean) => void; onJoined: () => void }) {
  const [joined, setJoined] = useState<{ id: string; cases: number; requirements: number } | null>(null);
  const [failure, setFailure] = useState("");
  const guard = useTesterGuard(setFailure);
  const { errors, setErrors, busy, submit } = useFormSubmit(async (values) => {
    const attempt = async () => {
      try {
        const result = await testApi.joinShare((values.path ?? "").trim());
        setJoined({ id: result.project.id, ...result.imported });
        onJoined();
        onOpenChange(true);
      } catch (error) {
        // A project of this name exists: the folder is connected from that project instead.
        throw error instanceof ApiError && error.message === "taken" ? new ApiError(400, "share-name-taken") : error;
      }
    };
    setFailure("");
    if (!(await guard.run(attempt))) onOpenChange(false);
  });
  const close = () => {
    setJoined(null);
    setErrors({});
    onOpenChange(false);
  };

  return (
    <>
      <Dialog
        title="Join a shared folder"
        isOpen={isOpen}
        onOpenChange={(open) => (open ? onOpenChange(true) : close())}
        footer={
          joined ? (
            <>
              <Button variant="secondary" onPress={close}>
                Close
              </Button>
              <LinkButton href={href("projects/" + joined.id)} onPress={close}>
                Open project
              </LinkButton>
            </>
          ) : (
            <>
              <Button variant="secondary" onPress={close}>
                Cancel
              </Button>
              <Button type="submit" form="join-share-form" isDisabled={busy}>
                Join folder
              </Button>
            </>
          )
        }
      >
        {joined ? (
          <p role="status" className="text-sm">
            Imported {joined.cases} cases and {joined.requirements} requirements.
          </p>
        ) : (
          <form id="join-share-form" onSubmit={submit} className="grid gap-4" autoComplete="off">
            <p className="text-sm text-fg-muted">Creates a project from a folder your team shares and imports its cases and requirements. {WARNING}</p>
            <TextField
              name="path"
              label="Folder path"
              description="The full path of the shared folder on this computer."
              autoFocus
              isInvalid={!!errors.path}
              errorMessage={errors.path}
            />
            {errors.form && (
              <p role="alert" className="text-sm text-danger-fg">
                {errors.form}
              </p>
            )}
          </form>
        )}
      </Dialog>
      {failure && (
        <p role="alert" className="text-sm text-danger-fg">
          {failure}
        </p>
      )}
      {guard.dialog}
    </>
  );
}
