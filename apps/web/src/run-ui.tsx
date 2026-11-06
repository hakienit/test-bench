import { useEffect } from "react";
import { Badge, type BadgeTone } from "@test-bench/ui";
import type { Project, RunCode, RunStatus } from "./api";
import { useProject } from "./project-context";

const STATUS: Record<RunStatus, [BadgeTone, string]> = {
  queued: ["neutral", "Queued"],
  running: ["accent", "Running"],
  passed: ["success", "Passed"],
  failed: ["danger", "Failed"],
  error: ["warning", "Error"],
  cancelled: ["neutral", "Cancelled"],
};

export function StatusBadge({ status }: { status: RunStatus | "skipped" }) {
  if (status === "skipped") return <Badge>Skipped</Badge>;
  const [tone, label] = STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

export function duration(ms: number) {
  if (ms < 1000) return ms + " ms";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return seconds + " s";
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + " min " + (seconds % 60) + " s" : Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}

/** Calls `load` every `ms` while `active` and the tab is visible; a page keeps focus because rows keep their keys. */
export function usePolling(active: boolean, reload: () => void, ms = 1500) {
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => document.visibilityState === "visible" && reload(), ms);
    // Catch up at once when the tab comes back.
    const onVisible = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", onVisible);
    return () => (clearInterval(timer), document.removeEventListener("visibilitychange", onVisible));
  }, [active, reload, ms]);
}

/** The project chosen in the top bar. */
export function useProjectChoice(): [Project[] | undefined, string | null, (id: string) => void, boolean] {
  const { projects, projectId, choose, loading } = useProject();
  return [projects, projectId, choose, loading];
}

/** Short run label for tables and crumbs: the random end of `RUN-<time>-<hex>`. */
export const runTag = (id: string) => "#" + id.slice(-4);

/** "47m ago", "2h ago", "3d ago". */
export function ago(iso: string, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.round(minutes / 60);
  return hours < 24 ? hours + "h ago" : Math.round(hours / 24) + "d ago";
}

// Hosted repositories (TB-003, TB-004): reason texts shared by the Repositories tab and the run pages.
export const REASONS: Record<string, string> = {
  "authentication-failed":
    "GitLab refused the token user name and token: the token may be wrong, expired or revoked, or lack the read_repository scope; a deploy token needs the user name GitLab showed with it.",
  "repository-not-found": "GitLab found no repository at this address that the token can see. Check the address, and that the token has access to the project.",
  "branch-not-found": "The branch does not exist in GitLab.",
  "network-failed": "GitLab could not be reached from this instance.",
  timeout: "Copying took longer than 10 minutes and was stopped.",
  "too-large": "The repository is larger than 2 GB and was not copied.",
  interrupted: "Test Bench or its runner restarted during the job. Try again.",
  "runner-unavailable": "The runner service is not available. Ask an admin to check it.",
  "confinement-failed": "The job could not be isolated, so it did not start. Ask an admin to check the runner service.",
  "folder-in-use": "The folder already holds another checkout. Choose another folder.",
  "clone-failed": "Copying from GitLab failed.",
  "adopt-failed": "The existing folder could not be adopted.",
  "out-of-memory":
    "The job ran out of memory and was stopped. Ask whoever operates the VM to raise TB_JOB_MEMORY, or use a smaller repository or branch.",
};

/** Local clone from GitLab over SSH (TB-042): why a clone failed. `{host}` is the clone's GitLab host; TB-043 reuses these for updates. */
export const CLONE_REASONS: Record<string, string> = {
  "ssh-key-missing":
    "{host} did not accept an SSH key from this computer. Add your SSH key to GitLab, load it with ssh-add, and check that ssh -T git@{host} works in a terminal.",
  "host-key-unknown": "This computer does not trust {host} yet. Run ssh -T git@{host} once in a terminal, check the fingerprint, and accept it.",
  "host-key-changed": "The key of {host} differs from the one this computer trusts. Do not continue until a GitLab admin confirms the change.",
  "repository-not-found": "GitLab found no project at this address that your key can read. The project may not exist, or your key has no access to it.",
  "branch-not-found": "The branch does not exist in GitLab.",
  "network-failed": "{host} could not be reached from this computer.",
  "folder-not-empty": "The folder was filled by something else before the clone could start. Choose an empty folder.",
  timeout: "Cloning took longer than 30 minutes and was stopped.",
  interrupted: "Test Bench stopped during the clone. Delete this repository and clone again.",
  "clone-failed": "Cloning failed. Run the same clone in a terminal to see git's message.",
};

export const cloneReasonText = (reason: string | null, host: string) =>
  ((reason && CLONE_REASONS[reason]) || CLONE_REASONS["clone-failed"]!).replaceAll("{host}", host);

/** Wording of a failed update, used when the code is on the VM; the other reasons keep `REASONS`. */
export const UPDATE_REASONS: Record<string, string> = {
  "update-failed": "Updating from GitLab failed.",
  "folder-missing": "The folder is missing on the VM. Use Try again to copy it again.",
  "host-not-allowed": "This instance may no longer send a token to this host. Ask whoever operates the VM to add it to TB_GIT_HOSTS.",
  timeout: "The update took longer than 10 minutes and was stopped.",
  "too-large": "The repository's git data is larger than 2 GB even after cleaning up, so the update was stopped. Use a smaller repository or branch.",
  interrupted: "The update was stopped before it finished: Test Bench or its runner restarted, or its run was cancelled.",
};

export const DEPENDENCY_REASONS: Record<string, string> = {
  "install-failed": "Install failed.",
  timeout: "Install took longer than 10 minutes and was stopped.",
  "no-lockfile": 'No pnpm-lock.yaml or package-lock.json: install it on the VM (deploy/README.md, "Running suites on a hosted instance").',
};

export const updateReasonText = (reason: string | null) => (reason && (UPDATE_REASONS[reason] ?? REASONS[reason])) || UPDATE_REASONS["update-failed"]!;
export const dependencyReasonText = (reason: string | null) => (reason && (DEPENDENCY_REASONS[reason] ?? REASONS[reason])) || DEPENDENCY_REASONS["install-failed"]!;

const OLDER_CODE = "Ran on older code because the update failed";
const BAD_DEPENDENCIES = "Ran with dependencies that failed to install";

/** Run lists: the warnings as text lines under the status badge. Renders nothing without a warning. */
export function CodeNotes({ code }: { code?: RunCode }) {
  if (!code?.updateReason && !code?.dependenciesReason) return null;
  return (
    <div className="mt-1 text-[11px] text-warning-fg">
      {code.updateReason && <p>{OLDER_CODE}</p>}
      {code.dependenciesReason && <p>{BAD_DEPENDENCIES}</p>}
    </div>
  );
}

/** Run page: the same warnings with their reasons. */
export function CodeWarnings({ code }: { code?: RunCode }) {
  if (!code?.updateReason && !code?.dependenciesReason) return null;
  const box = "rounded-xl border border-warning bg-warning-subtle px-4 py-2.5 text-xs text-warning-fg";
  return (
    <>
      {code.updateReason && (
        <div role="status" className={box}>
          {OLDER_CODE}. {updateReasonText(code.updateReason)}
        </div>
      )}
      {code.dependenciesReason && (
        <div role="status" className={box}>
          {BAD_DEPENDENCIES}. {dependencyReasonText(code.dependenciesReason)}
        </div>
      )}
    </>
  );
}
