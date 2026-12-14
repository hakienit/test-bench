import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { auditClone, type Db, getRepository, getRepositoryClone, transaction, updateRepositoryClone } from "@test-bench/core";
import { classify, FETCH_TIMEOUT_MS, gitArgs, gitEnvironment, LS_REMOTE_TIMEOUT_MS, MERGE_TIMEOUT_MS, probeSetup, run, userSshCommand } from "./local-git.ts";
import { lockfileChanged } from "./local-setup.ts";
import { repositoryBranch } from "./repositories.ts";

// Local mode keeps a clone made by Test Bench on its default branch by fast-forward (TB-043, ADR 0022 amendment). The
// read-only checks come first and a skip happens before the fetch, so it changes no ref; the only write to the working
// tree is `merge --ff-only <full id>`. Nothing resets, rebases, stashes, cleans, checks out or pushes.

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SKIPPED = new Set(["local-changes", "other-branch", "not-fast-forward"]);

type Outcome = { state: "up-to-date"; branch: string; commit: string } | { state: "update-skipped" | "update-failed"; reason: string };

const ended = (reason: string): Outcome => ({ state: SKIPPED.has(reason) ? "update-skipped" : "update-failed", reason });

/**
 * Fetches the default branch from the address stored at clone time and fast-forwards the folder to it, or records why
 * not. Nothing happens for a repository without a clone that ended with a commit. An abort before the merge ends
 * `update-failed: interrupted`; the merge itself only stops at its own limit, so a checkout is never cut off half-way.
 * `merging(true)` is called when the merge starts and `merging(false)` when it ended, however it ended (TB-044).
 * Returns the old and new commit when the merge moved HEAD, and whether a root lockfile changed between them (TB-095:
 * the repository is then set up). The update's own git compares them before the outcome is written, so the state goes
 * from `updating` straight to a setup; a new commit that cannot be read is compared as HEAD and still returned.
 */
export async function localUpdateJob(
  input: { db: Db; repositoryId: string; sshAuthSock?: string; merging?: (on: boolean) => void },
  signal: AbortSignal,
): Promise<{ from: string; to: string; lockfileChanged: boolean } | void> {
  const { db, repositoryId } = input;
  const clone = getRepositoryClone(db, repositoryId);
  if (!clone?.commit) return;
  const repository = getRepository(db, repositoryId);
  const location = repository.location;
  updateRepositoryClone(db, repositoryId, { state: "updating", reason: null });
  let work: string | null = null;
  let shifted: { from: string; to: string; lockfileChanged: boolean } | null = null;

  const steps = async (): Promise<Outcome> => {
    // Reported, never created; a link or a `.git` file (a worktree, a `gitdir:` elsewhere) is not this clone.
    if (!(await lstat(location).catch(() => null))?.isDirectory()) return ended("folder-missing");
    if (!(await lstat(join(location, ".git")).catch(() => null))?.isDirectory()) return ended("update-failed");
    const setup = await probeSetup();
    if (!setup.git.found || !setup.gitCommand) return ended("git-not-found");
    if (!setup.ssh.found) return ended("ssh-not-found");
    const git = setup.gitCommand;
    const branch = repositoryBranch(repository.defaultBranch);
    if (!branch) return ended("update-failed");

    work = await mkdtemp(join(tmpdir(), "tb-git-"));
    const sshCommand = await userSshCommand(git, signal, { cwd: work, ceiling: dirname(work), sshAuthSock: input.sshAuthSock });
    // The ceiling is the folder's parent: git never picks up a repository (or its config) above the clone.
    const env = gitEnvironment({ sshCommand, withSshCommand: true, sshAuthSock: input.sshAuthSock, ceiling: dirname(location) });
    const options = { cwd: location, env, timeoutMs: LS_REMOTE_TIMEOUT_MS, signal };

    const named = await run([...git, ...gitArgs.branch()], options);
    const id = await run([...git, ...gitArgs.commit()], options);
    if (signal.aborted) return ended("interrupted");
    const current = named.exitCode === 0 ? named.stdout[0]?.trim() : undefined;
    const commit = id.exitCode === 0 ? id.stdout[0]?.trim() : undefined;
    if (!current) return ended(classify(named.stderr, "update-failed"));
    if (!commit || !COMMIT.test(commit)) return ended(classify(id.stderr, "update-failed"));
    // What is on disk now, whatever the outcome: a run's warning names it. "HEAD" is a detached commit.
    const checkedOut = current === "HEAD" ? null : current;
    updateRepositoryClone(db, repositoryId, { checkedOutBranch: checkedOut, commit });
    if (checkedOut !== branch) return ended("other-branch");

    // Optional locks off: status would otherwise refresh the index, a write in the user's folder.
    const status = await run([...git, ...gitArgs.status()], { ...options, env: { ...env, GIT_OPTIONAL_LOCKS: "0" } });
    if (signal.aborted) return ended("interrupted");
    if (status.exitCode !== 0) return ended("update-failed");
    if (status.stdout.length) return ended("local-changes");

    const fetched = await run([...git, ...gitArgs.fetch(clone.url, branch)], { ...options, timeoutMs: FETCH_TIMEOUT_MS });
    if (signal.aborted) return ended("interrupted");
    if (fetched.timedOut) return ended("timeout");
    if (fetched.exitCode !== 0) return ended(classify(fetched.stderr, "update-failed"));
    const listed = await run([...git, ...gitArgs.remoteCommit(branch)], options);
    if (signal.aborted) return ended("interrupted");
    const remote = listed.exitCode === 0 ? listed.stdout[0]?.trim() : undefined;
    if (!remote || !COMMIT.test(remote)) return ended("update-failed");
    if (remote === commit) return { state: "up-to-date", branch, commit };

    // Behind: fast-forward. Ahead (local commits not pushed yet): nothing to do (EM). Otherwise diverged.
    const behind = await run([...git, ...gitArgs.isAncestor(commit, remote)], options);
    if (signal.aborted) return ended("interrupted");
    if (behind.exitCode === 1) {
      const ahead = await run([...git, ...gitArgs.isAncestor(remote, commit)], options);
      if (signal.aborted) return ended("interrupted");
      if (ahead.exitCode === 0) return { state: "up-to-date", branch, commit };
      return ended(ahead.exitCode === 1 ? "not-fast-forward" : "update-failed");
    }
    if (behind.exitCode !== 0) return ended("update-failed");

    const steady = { ...options, signal: new AbortController().signal };
    // The shell and the server's own stop wait for this flag instead of killing the merge (TB-044).
    input.merging?.(true);
    const merged = await run([...git, ...gitArgs.fastForward(remote)], { ...steady, timeoutMs: MERGE_TIMEOUT_MS }).finally(() => input.merging?.(false));
    if (merged.timedOut) return ended("timeout");
    // Files in the way (changed since the status, or untracked ones the new commit adds): git refuses, nothing moves.
    if (merged.exitCode !== 0) return ended(classify(merged.stderr, "update-failed"));
    const now = await run([...git, ...gitArgs.commit()], steady);
    const read = now.exitCode === 0 ? now.stdout[0]?.trim() : undefined;
    const moved = read && COMMIT.test(read) ? read : null;
    shifted = { from: commit, to: moved ?? "HEAD", lockfileChanged: await lockfileChanged(git, location, env, commit, moved ?? "HEAD", signal) };
    return moved ? { state: "up-to-date", branch, commit: moved } : ended("update-failed");
  };

  let outcome: Outcome;
  try {
    outcome = await steps();
  } catch {
    outcome = ended("update-failed");
  }
  const workDir = work as string | null;
  if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
  transaction(db, () => {
    if (outcome.state === "up-to-date")
      updateRepositoryClone(db, repositoryId, { state: "up-to-date", reason: null, checkedOutBranch: outcome.branch, commit: outcome.commit, updatedAt: new Date().toISOString() });
    else updateRepositoryClone(db, repositoryId, { state: outcome.state, reason: outcome.reason });
    auditClone(db, repositoryId, outcome.state === "up-to-date" ? "up-to-date" : outcome.reason, "repository.update");
  });
  const moved = shifted as { from: string; to: string; lockfileChanged: boolean } | null;
  if (moved && moved.from !== moved.to) return moved;
}
