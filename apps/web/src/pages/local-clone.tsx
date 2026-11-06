import { useState } from "react";
import { Badge, type BadgeTone, Button, Dialog, TextField } from "@test-bench/ui";
import { api, errorMessage, MESSAGES, type CloneView, type Repository } from "../api";
import { useFormSubmit } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { ago, cloneReasonText, localUpdateText } from "../run-ui";

// Local instances only (TB-042): clone a GitLab project over SSH with the user's own git and key.
// Test Bench has no token, password or key field; the server decides every path and answer.

/** The folder the clone creates, shown before submit: the last part of the address without `.git`, inside the parent. */
export function clonePreview(url: string, parent: string) {
  const name = url.trim().replace(/\.git$/, "").split(/[/:]/).pop() ?? "";
  const folder = parent.trim().replace(/[\\/]+$/, "");
  if (!name || !parent.trim()) return "";
  // A Windows path (backslashes, no slash) is joined with a backslash.
  return folder + (parent.includes("\\") && !parent.includes("/") ? "\\" : "/") + name;
}

export function CloneDialog({ projectId, onClose, onCloned }: { projectId: string; onClose: () => void; onCloned: () => void }) {
  // Read when the dialog opens: it shows the warnings and whether the desktop folder picker exists.
  const setup = useResource(() => api.gitSetup(), "git-setup");
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState("");
  const [picking, setPicking] = useState(false);
  const { errors, setErrors, busy, submit } = useFormSubmit(async (values) => {
    const input = { name: values.name!.trim(), url: values.url!.trim(), parent: values.parent!.trim() };
    await api.cloneRepository(projectId, values.branch?.trim() ? { ...input, branch: values.branch.trim() } : input);
    onCloned();
  }, onClose);

  const missing = setup.data
    ? [!setup.data.git.found && MESSAGES["git-not-found"], !setup.data.ssh.found && MESSAGES["ssh-not-found"]].filter((text): text is string => !!text)
    : [];
  const preview = clonePreview(url, parent);

  const choose = async () => {
    setPicking(true);
    try {
      const { path } = await api.pickFolder();
      // Cancelling the dialog keeps what is typed.
      if (path) {
        setParent(path);
        setErrors({});
      }
    } catch (error) {
      setErrors({ parent: errorMessage(error) });
    } finally {
      setPicking(false);
    }
  };

  return (
    <Dialog
      title="Clone from GitLab"
      isOpen
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button variant="secondary" onPress={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="form-clone-from-gitlab" isDisabled={busy || !setup.data || missing.length > 0}>
            Clone
          </Button>
        </>
      }
    >
      <form id="form-clone-from-gitlab" onSubmit={submit} className="grid gap-4" autoComplete="off">
        <p className="text-sm text-fg-muted">Test Bench clones with your computer's own SSH setup. It never asks for or stores a credential.</p>
        {/* One fixed region for the setup check: loading, warnings or its own error. */}
        <div className="grid gap-2 empty:hidden">
          {setup.loading && !setup.data && <p className="text-sm text-fg-muted">Loading…</p>}
          {setup.error !== undefined && !setup.data && (
            <p role="alert" className="text-sm text-danger-fg">
              {errorMessage(setup.error)}
            </p>
          )}
          {missing.map((text) => (
            <p key={text} role="alert" className="rounded-xl border border-warning bg-warning-subtle px-4 py-2.5 text-xs text-warning-fg">
              {text}
            </p>
          ))}
        </div>
        <TextField name="name" label="Name" help={helpText("project.repository.name")} placeholder="web" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
        <TextField
          name="url"
          label="GitLab SSH address"
          help={helpText("clone.url")}
          placeholder="git@gitlab.example.com:group/project.git"
          description="Copy it from GitLab's Clone button, under Clone with SSH."
          value={url}
          onChange={setUrl}
          isInvalid={!!errors.url}
          errorMessage={errors.url}
        />
        <div className="grid gap-2">
          <TextField
            name="parent"
            label="Parent folder"
            help={helpText("clone.parent")}
            placeholder={setup.data?.folderPicker ? undefined : "/Users/you/code"}
            description={setup.data?.folderPicker ? undefined : "The full path of the folder that will hold the clone."}
            value={parent}
            onChange={setParent}
            isInvalid={!!errors.parent}
            errorMessage={errors.parent}
          />
          {setup.data?.folderPicker && (
            <div>
              <Button variant="secondary" size="sm" isDisabled={picking} onPress={() => void choose()}>
                Choose folder
              </Button>
            </div>
          )}
        </div>
        <p role="status" className="min-h-4 text-xs text-fg-muted [overflow-wrap:anywhere]">
          {preview && "Test Bench creates " + preview}
        </p>
        <TextField
          name="branch"
          label="Branch"
          help={helpText("project.repository.branch")}
          description="Optional. Leave empty for GitLab's default branch."
          isInvalid={!!errors.branch}
          errorMessage={errors.branch}
        />
        {errors.form && (
          <p role="alert" className="text-sm text-danger-fg">
            {errors.form}
          </p>
        )}
      </form>
    </Dialog>
  );
}

const STATE: Record<CloneView["state"], [BadgeTone, string]> = {
  cloning: ["info", "Cloning"],
  cloned: ["success", "Cloned"],
  failed: ["danger", "Failed"],
  cancelled: ["neutral", "Cancelled"],
  updating: ["info", "Updating"],
  "up-to-date": ["success", "Up to date"],
  "update-skipped": ["warning", "Update skipped"],
  "update-failed": ["danger", "Update failed"],
};

/** The clone's state under the repository's location: badge, progress or reason, and Cancel while it runs. */
export function CloneStatus({ repository, clone, onChange }: { repository: Repository; clone: CloneView; onChange: () => void }) {
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tone, label] = STATE[clone.state];
  const cancel = async () => {
    setCancelling(true);
    setError(null);
    try {
      await api.cancelClone(repository.id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setCancelling(false);
      onChange();
    }
  };
  const hasCode = clone.state !== "cloning" && clone.state !== "failed" && clone.state !== "cancelled";
  const where = hasCode ? [clone.checkedOutBranch, clone.commit].filter(Boolean).join(" at ") : "";
  const updateText = () => localUpdateText(clone.reason, { host: clone.host, branch: clone.checkedOutBranch, defaultBranch: repository.defaultBranch });
  return (
    <div className="mt-1.5 flex flex-col items-start gap-1">
      {/* Always present so a screen reader announces a change of state. */}
      <span role="status">
        <Badge tone={tone}>{label}</Badge>
      </span>
      {clone.state === "cloning" && (
        <>
          <span role="status" className="text-fg-muted">
            {clone.progress ?? "Connecting"}
          </span>
          <Button variant="secondary" size="sm" aria-label={"Cancel clone " + repository.name} isDisabled={cancelling} onPress={() => void cancel()}>
            Cancel
          </Button>
        </>
      )}
      {where && <span className="text-fg-muted">{where}</span>}
      {hasCode && clone.updatedAt && <span className="text-fg-muted">Updated {ago(clone.updatedAt)}</span>}
      {clone.state === "update-skipped" && (
        <p role="status" className="text-warning-fg">
          {updateText()}
        </p>
      )}
      {clone.state === "update-failed" && (
        <p role="alert" className="text-danger-fg">
          {updateText()}
        </p>
      )}
      {clone.state === "failed" && (
        <p role="alert" className="text-danger-fg">
          {cloneReasonText(clone.reason, clone.host)}
        </p>
      )}
      {error && (
        <p role="alert" className="text-danger-fg">
          {error}
        </p>
      )}
    </div>
  );
}
