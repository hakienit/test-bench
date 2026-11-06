import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Badge, type BadgeTone, Button, Cell, Column, ErrorBlock, Row, SegmentedControl, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { ApiError, api, errorMessage, type Dependencies, type Git, type GitState, type Presence, type Repository, type RepositoryState } from "../api";
import { ConfirmDialog, FormDialog, list, LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { dependencyReasonText, DEPENDENCY_REASONS, REASONS, UPDATE_REASONS, updateReasonText } from "../run-ui";

// Hosted instances only: GitLab connection, state and install of a project's repositories (TB-003).
// project.tsx keeps the local Repositories tab and dialog as they were and renders these when hosted.

const POLL_MS = 5000;

interface Status {
  tone: BadgeTone;
  label: string;
  detail?: string;
}

/** "just now" under a minute, else the largest whole unit. */
function age(iso: string, now = Date.now()) {
  const minutes = Math.floor((now - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 1440 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

interface CodeInput {
  presence: Presence;
  state: GitState | null;
  reason: string | null;
  /** The code is on the VM (not sent to external accounts): failures read as update failures. */
  ready?: boolean;
  /** Members only: "main at 1a2b3c4d5e6f". */
  where?: string | null;
  /** Viewers and members; never for external accounts. */
  updatedAt?: string | null;
}

function codeStatus({ presence, state, reason, ready, where, updatedAt }: CodeInput): Status {
  if (!state) {
    if (presence === "on-vm") return { tone: "neutral", label: "On the VM, not connected to GitLab" };
    if (presence === "missing") return { tone: "danger", label: "Missing on the VM: connect it" };
    if (presence === "unknown") return { tone: "neutral", label: "Cannot check now" };
    return { tone: "warning", label: "Does not run suites on this instance" };
  }
  const note = presence === "missing" ? " Missing on the VM." : presence === "unknown" ? " Cannot check now." : "";
  const base = ((): Status => {
    switch (state) {
      case "waiting":
        return { tone: "neutral", label: "Waiting for another job" };
      case "cloning":
        return { tone: "info", label: "Copying from GitLab" };
      case "updating":
        return { tone: "info", label: "Updating from GitLab" };
      case "up-to-date":
        return { tone: "success", label: "Up to date", detail: [where, updatedAt && `updated ${age(updatedAt)}`].filter(Boolean).join(", ") };
      case "adopted":
        return { tone: "warning", label: "Existing folder adopted; its code may be older than GitLab" };
      default: {
        const text =
          reason === "folder-missing" || reason === "host-not-allowed" ? UPDATE_REASONS[reason]! : ready ? updateReasonText(reason) : (reason && REASONS[reason]) || REASONS["clone-failed"]!;
        // The last good code keeps running: say where it stands (members: branch and commit; Viewers: age only).
        const when = updatedAt ? `updated ${age(updatedAt)}` : "";
        const still = ready ? ` Still on ${where ? [where, when].filter(Boolean).join(", ") : ["the code", when].filter(Boolean).join(" ")}.` : "";
        return { tone: "danger", label: "Failed", detail: text + still };
      }
    }
  })();
  return note ? { ...base, detail: ((base.detail ?? "") + note).trim() } : base;
}

function dependencyStatus(dependencies: Dependencies | null, reason: string | null): Status {
  switch (dependencies) {
    case "waiting":
      return { tone: "neutral", label: "Waiting for another job" };
    case "installing":
      return { tone: "info", label: "Installing" };
    case "installed":
      return { tone: "success", label: "Installed" };
    case "failed":
      return { tone: "danger", label: "Failed", detail: dependencyReasonText(reason) };
    case "manual":
      return { tone: "warning", label: "Install by hand", detail: DEPENDENCY_REASONS["no-lockfile"] };
    default:
      return { tone: "neutral", label: "Not installed by Test Bench" };
  }
}

const isBusy = (git: Git | null | undefined) =>
  Boolean(git && (git.state === "waiting" || git.state === "cloning" || git.state === "updating" || git.dependencies === "waiting" || git.dependencies === "installing"));

/** Reloads every few seconds while `active`; rows keep their keys, so focus stays where it is. */
function usePolling(active: boolean, reload: () => void) {
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(reload, POLL_MS);
    return () => clearInterval(timer);
  }, [active, reload]);
}

function StatusText({ status, output }: { status: Status; output?: string[] }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={status.tone} className="text-left whitespace-normal!">
          {status.label}
        </Badge>
        {status.detail && <span className="min-w-0 text-fg-muted [overflow-wrap:anywhere]">{status.detail}</span>}
      </div>
      {output && output.length > 0 && (
        <details>
          <summary className="w-fit cursor-default rounded text-xs font-semibold text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus">Output (last 50 lines)</summary>
          <pre
            role="region"
            aria-label="Output"
            tabIndex={0}
            className="mt-1 max-h-60 overflow-auto rounded-lg bg-surface-muted p-2 font-mono text-[11px] whitespace-pre-wrap text-fg outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-focus"
          >
            {output.join("\n")}
          </pre>
        </details>
      )}
    </div>
  );
}

interface Resource<T> {
  data?: T;
  error?: unknown;
  loading: boolean;
  reload: () => void;
}

/** A failed refresh keeps the rows and shows the error above them. */
function Loaded<T>({ resource, emptyText, emptyAction, children }: { resource: Resource<T[]>; emptyText: string; emptyAction?: ReactNode; children: ReactNode }) {
  const stale = resource.error !== undefined && resource.data !== undefined;
  return (
    <>
      {stale && <ErrorBlock onRetry={resource.reload}>{errorMessage(resource.error)}</ErrorBlock>}
      <LoadState
        loading={resource.loading}
        error={stale ? undefined : resource.error}
        onRetry={resource.reload}
        empty={!resource.data?.length}
        emptyText={emptyText}
        emptyAction={emptyAction}
      >
        {children}
      </LoadState>
    </>
  );
}

/** Internal accounts: the project's repositories with their GitLab state. */
export function HostedRepositories({
  repositories,
  manage,
  canRun,
  onAdd,
  onDelivery,
  onDelete,
}: {
  repositories: Resource<Repository[]>;
  manage: boolean;
  /** `runs.start` or `settings.manage`. */
  canRun: boolean;
  onAdd: () => void;
  onDelivery: (repository: Repository) => void;
  onDelete: (repository: Repository) => void;
}) {
  const [target, setTarget] = useState<{ kind: "connect" | "change" | "disconnect"; repository: Repository } | null>(null);
  const [failure, setFailure] = useState<string>();
  const { data, reload } = repositories;
  usePolling(Boolean(data?.some((repository) => isBusy(repository.git))), reload);

  const act = async (action: () => Promise<unknown>) => {
    setFailure(undefined);
    try {
      await action();
    } catch (error) {
      // HostedRepositories renders only on a hosted instance (project.tsx), so its errors use the hosted wording.
      setFailure(errorMessage(error, true));
    }
    reload();
  };

  return (
    <>
      {manage && (
        <div>
          <Button size="sm" onPress={onAdd}>
            <Plus aria-hidden="true" />
            Add repository
          </Button>
        </div>
      )}
      {failure && (
        <p role="alert" className="text-sm text-danger-fg">
          {failure}
        </p>
      )}
      <Loaded resource={repositories} emptyText="No repositories. Connect GitLab to clone one, or add a folder already under /data/repos.">
        <Table aria-label="Repositories">
          <TableHeader>
            <Column isRowHeader>Name</Column>
            <Column>Location</Column>
            <Column>Code</Column>
            <Column>Dependencies</Column>
            <Column>
              <span className="sr-only">Actions</span>
            </Column>
          </TableHeader>
          <TableBody items={data ?? []}>
            {(repo) => {
              const git = repo.git ?? null;
              const presence = repo.presence ?? "unknown";
              const busy = isBusy(git);
              const where = git?.checkedOutBranch && git.commit ? `${git.checkedOutBranch} at ${git.commit}` : null;
              const code = codeStatus({ presence, state: git?.state ?? null, reason: git?.reason ?? null, ready: git?.ready, where, updatedAt: git?.updatedAt });
              const deps = dependencyStatus(git?.dependencies ?? null, git?.dependenciesReason ?? null);
              const mayInstall = canRun && git?.ready && (git.dependencies === "failed" || git.dependencies === "manual" || git.dependencies === "none");
              return (
                <Row id={repo.id}>
                  <Cell className="font-semibold">{repo.name}</Cell>
                  <Cell className="[overflow-wrap:anywhere]">
                    {repo.location}
                    {git?.url && <div className="text-fg-muted">{git.url}</div>}
                  </Cell>
                  <Cell>
                    <StatusText status={code} output={git?.output} />
                  </Cell>
                  <Cell>
                    <StatusText status={deps} />
                  </Cell>
                  <Cell className="text-right">
                    <div className="flex flex-wrap justify-end gap-1">
                      {manage && !git && presence !== "not-runnable" && (
                        <Button variant="secondary" size="sm" onPress={() => setTarget({ kind: "connect", repository: repo })}>
                          Connect GitLab
                        </Button>
                      )}
                      {manage && git && (
                        <>
                          <Button variant="ghost" size="sm" aria-label={"Change " + repo.name} isDisabled={busy} onPress={() => setTarget({ kind: "change", repository: repo })}>
                            Change
                          </Button>
                          <Button variant="ghost" size="sm" aria-label={"Disconnect " + repo.name} isDisabled={busy} onPress={() => setTarget({ kind: "disconnect", repository: repo })}>
                            Disconnect
                          </Button>
                        </>
                      )}
                      {canRun && git?.ready && presence !== "missing" && (
                        <Button variant="secondary" size="sm" aria-label={"Update now " + repo.name} isDisabled={busy} onPress={() => act(() => api.repositoryJob(repo.id, "update"))}>
                          Update now
                        </Button>
                      )}
                      {canRun && git?.state === "failed" && (!git.ready || presence === "missing") && (
                        <Button variant="secondary" size="sm" aria-label={"Try again " + repo.name} isDisabled={busy} onPress={() => act(() => api.repositoryJob(repo.id, "clone"))}>
                          Try again
                        </Button>
                      )}
                      {mayInstall && (
                        <Button variant="secondary" size="sm" aria-label={(git.dependencies === "none" ? "Install dependencies " : "Install again ") + repo.name} isDisabled={busy} onPress={() => act(() => api.repositoryJob(repo.id, "install"))}>
                          {git.dependencies === "none" ? "Install dependencies" : "Install again"}
                        </Button>
                      )}
                      {manage && (
                        <>
                          <Button variant="ghost" size="sm" onPress={() => onDelivery(repo)}>
                            Delivery
                          </Button>
                          <Button variant="ghost" size="icon" aria-label={"Delete repository " + repo.name} onPress={() => onDelete(repo)}>
                            <Trash2 aria-hidden="true" />
                          </Button>
                        </>
                      )}
                    </div>
                  </Cell>
                </Row>
              );
            }}
          </TableBody>
        </Table>
      </Loaded>

      {target && target.kind !== "disconnect" && (
        <GitDialog
          key={target.kind + target.repository.id}
          repository={target.repository}
          onClose={() => setTarget(null)}
          onSaved={reload}
        />
      )}
      <ConfirmDialog
        title={"Disconnect " + (target?.repository.name ?? "") + "?"}
        body="Test Bench deletes the stored token. The code stays on the VM; suites keep running on it."
        confirmLabel="Disconnect"
        isOpen={target?.kind === "disconnect"}
        onOpenChange={(open) => !open && setTarget(null)}
        onConfirm={async () => {
          if (!target) return;
          try {
            await api.disconnectRepository(target.repository.id);
          } finally {
            reload();
          }
        }}
      />
    </>
  );
}

/** External accounts: state codes only, no name, address, folder or branch. */
export function ExternalRepositories({ projectId }: { projectId: string }) {
  const states: Resource<RepositoryState[]> = useResource(() => api.repositoryStates(projectId), "repository-states:" + projectId);
  usePolling(Boolean(states.data?.some((item) => item.state === "waiting" || item.state === "cloning" || item.state === "updating" || item.dependencies === "waiting" || item.dependencies === "installing")), states.reload);
  return (
    <Loaded resource={states} emptyText="No repositories.">
      <Table aria-label="Repositories">
        <TableHeader>
          <Column isRowHeader>Repository</Column>
          <Column>Code</Column>
          <Column>Dependencies</Column>
        </TableHeader>
        <TableBody items={(states.data ?? []).map((item, index) => ({ ...item, id: String(index) }))}>
          {(item) => (
            <Row id={item.id}>
              <Cell className="font-semibold">{"Repository " + (Number(item.id) + 1)}</Cell>
              <Cell>
                <StatusText status={codeStatus({ presence: item.presence, state: item.state, reason: item.reason })} />
              </Cell>
              <Cell>
                <StatusText status={dependencyStatus(item.dependencies, item.dependenciesReason)} />
              </Cell>
            </Row>
          )}
        </TableBody>
      </Table>
    </Loaded>
  );
}

const TOKEN_HELP = [
  "Deploy token: in GitLab, Settings > Repository > Deploy tokens, scope read_repository; copy the token and its user name.",
  "Project access token: Settings > Access tokens, role Reporter, scope read_repository.",
];

/** The server answers `invalid-username` for account names too; this form's text names the token user name. */
function gitError(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  if (error.message === "invalid-username") return new ApiError(error.status, "invalid-token-username", error.field);
  if (error.message === "invalid-location") return new ApiError(error.status, "invalid-location-hosted", error.field);
  return error;
}

/**
 * The token and its user name are write-only: controlled fields, emptied after every submit and on close.
 * The server never returns either, so nothing stored is ever shown or prefilled.
 */
function useCredentialFields() {
  const [token, setToken] = useState("");
  const [tokenUsername, setTokenUsername] = useState("");
  const clear = () => {
    setToken("");
    setTokenUsername("");
  };
  return { token, setToken, tokenUsername, setTokenUsername, clear };
}

function TokenFields({
  fields,
  errors,
  change,
}: {
  fields: ReturnType<typeof useCredentialFields>;
  errors: Record<string, string>;
  change?: boolean;
}) {
  const help = (lines: string[]) => (
    <>
      {lines.map((line) => (
        <span key={line} className="block">
          {line}
        </span>
      ))}
    </>
  );
  return (
    <>
      <TextField
        name="token"
        label="Read-only token"
        help={helpText("project.repository.token")}
        type="password"
        autoComplete="off"
        placeholder={change ? "Leave empty to keep the stored token" : undefined}
        value={fields.token}
        onChange={fields.setToken}
        description={help(change ? ["A new address needs a new token.", ...TOKEN_HELP] : [...TOKEN_HELP, "It is stored encrypted, never shown again, and never given to test runs."])}
        isInvalid={!!errors.token}
        errorMessage={errors.token}
      />
      <TextField
        name="tokenUsername"
        label="Token user name"
        help={helpText("project.repository.tokenUser")}
        placeholder="oauth2"
        autoComplete="off"
        value={fields.tokenUsername}
        onChange={fields.setTokenUsername}
        description={
          change
            ? "Saved only with a new token. For a deploy token, the user name GitLab showed with it; empty for an access token."
            : "For a deploy token, the user name GitLab showed with it, like gitlab+deploy-token-12. Leave empty for an access token."
        }
        isInvalid={!!errors.tokenUsername}
        errorMessage={errors.tokenUsername}
      />
    </>
  );
}

/** Connect an existing, hand-cloned row (no `git`) or change a connected one. */
function GitDialog({ repository, onClose, onSaved }: { repository: Repository; onClose: () => void; onSaved: () => void }) {
  const git = repository.git;
  const change = Boolean(git);
  const fields = useCredentialFields();
  return (
    <FormDialog
      title={change ? "Change GitLab connection of " + repository.name : "Connect " + repository.name + " to GitLab"}
      submitLabel={change ? "Save" : "Connect"}
      isOpen
      onOpenChange={(open) => {
        if (!open) {
          fields.clear();
          onClose();
        }
      }}
      onSubmit={async (values) => {
        const url = values.url?.trim() ?? "";
        const token = values.token?.trim() ?? "";
        const username = values.tokenUsername?.trim() ?? "";
        const branch = values.branch?.trim() ?? "";
        const addressChanged = !change || url !== git?.url;
        const body: Record<string, unknown> = {
          // A change sends only what differs; a branch alone is saved and the code follows it.
          ...(addressChanged && { url }),
          ...(token && { token, ...(username && { tokenUsername: username }) }),
          ...((addressChanged ? branch : change && branch !== (git?.branch ?? "")) && { branch }),
        };
        try {
          await api.setRepositoryGit(repository.id, body);
          onSaved();
        } catch (error) {
          throw gitError(error);
        } finally {
          fields.clear();
        }
      }}
    >
      {(errors) => (
        <>
          <TextField
            name="url"
            label="GitLab address"
            help={helpText("project.repository.url")}
            placeholder="https://gitlab.example.com/group/project.git"
            autoFocus
            defaultValue={git?.url ?? ""}
            description="The repository's https address, without a user name or token."
            isInvalid={!!errors.url}
            errorMessage={errors.url}
          />
          <TokenFields fields={fields} errors={errors} change={change} />
          <TextField
            name="branch"
            label="Branch"
            help={helpText("project.repository.branch")}
            placeholder="GitLab default branch"
            defaultValue={git?.branch ?? ""}
            description={
              change ? "Leave empty to use the repository's default branch. Saving another branch updates the code to it." : "Leave empty to use the repository's default branch."
            }
            isInvalid={!!errors.branch}
            errorMessage={errors.branch}
          />
        </>
      )}
    </FormDialog>
  );
}

/** Hosted "Add repository": copy from GitLab, or add a folder already on the VM. */
export function AddRepositoryDialog({
  projectId,
  isOpen,
  onOpenChange,
  onAdded,
}: {
  projectId: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: () => void;
}) {
  const [source, setSource] = useState<"gitlab" | "vm">("gitlab");
  const fields = useCredentialFields();
  return (
    <FormDialog
      title="Add repository"
      submitLabel={source === "gitlab" ? "Connect" : "Add repository"}
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) fields.clear();
        onOpenChange(open);
      }}
      onSubmit={async (values) => {
        try {
          if (source === "gitlab") {
            const username = values.tokenUsername?.trim() ?? "";
            const branch = values.branch?.trim() ?? "";
            await api.connectRepository(projectId, {
              name: values.name,
              folder: values.folder?.trim(),
              url: values.url?.trim(),
              token: values.token?.trim(),
              ...(username && { tokenUsername: username }),
              ...(branch && { branch }),
            });
          } else {
            await api.createRepository(projectId, {
              name: values.name,
              location: values.location,
              defaultBranch: values.defaultBranch || "main",
              protectedBranches: list(values.protectedBranches),
            });
          }
          onAdded();
        } catch (error) {
          throw gitError(error);
        } finally {
          fields.clear();
        }
      }}
    >
      {(errors) => (
        <>
          <SegmentedControl
            label="Source"
            value={source}
            onChange={(id) => setSource(id === "vm" ? "vm" : "gitlab")}
            items={[
              { id: "gitlab", label: "Connect GitLab" },
              { id: "vm", label: "Already on the VM" },
            ]}
          />
          <Fragment key={source}>
            {source === "gitlab" ? (
              <>
                <TextField name="name" label="Name" help={helpText("project.repository.name")} placeholder="web" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
                <TextField
                  name="folder"
                  label="Folder"
                  help={helpText("project.repository.folder")}
                  placeholder="web"
                  description="The code goes to /data/repos/<folder> on this instance. Letters, digits, ., _ or -, starting with a letter or digit."
                  isInvalid={!!errors.folder}
                  errorMessage={errors.folder}
                />
                <TextField
                  name="url"
                  label="GitLab address"
                  help={helpText("project.repository.url")}
                  placeholder="https://gitlab.example.com/group/project.git"
                  description="The repository's https address, without a user name or token."
                  isInvalid={!!errors.url}
                  errorMessage={errors.url}
                />
                <TokenFields fields={fields} errors={errors} />
                <TextField
                  name="branch"
                  label="Branch"
                  help={helpText("project.repository.branch")}
                  placeholder="GitLab default branch"
                  description="Leave empty to use the repository's default branch."
                  isInvalid={!!errors.branch}
                  errorMessage={errors.branch}
                />
              </>
            ) : (
              <>
                <TextField name="name" label="Name" help={helpText("project.repository.name")} placeholder="web" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
                <TextField
                  name="location"
                  label="Location"
                  help={helpText("project.repository.location")}
                  description="/data/repos/<name> on this instance, prepared on the VM. https URLs and other paths do not run suites here. Never include a token."
                  isInvalid={!!errors.location}
                  errorMessage={errors.location}
                />
                <TextField name="defaultBranch" label="Default branch" help={helpText("project.repository.defaultBranch")} defaultValue="main" isInvalid={!!errors.defaultBranch} errorMessage={errors.defaultBranch} />
                <TextField
                  name="protectedBranches"
                  label="Other protected branches"
                  help={helpText("project.repository.protectedBranches")}
                  description="AI jobs never push to these or to the default branch. One per line."
                  multiline
                  rows={2}
                  isInvalid={!!errors.protectedBranches}
                  errorMessage={errors.protectedBranches}
                />
              </>
            )}
          </Fragment>
        </>
      )}
    </FormDialog>
  );
}
