import { findCommand } from "@test-bench/agent";
import { type Db, getRepositoryGit, type RunCode, type RunRecord } from "@test-bench/core";
import { gitEnvironment, HARDENING, run } from "./local-git.ts";

// A run's test code commit and its not-found keys (TB-052, ADR 0036).

const GIT_TIMEOUT_MS = 10_000;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The commit the run's tests come from. Local: the user's git in the run's folder, hardened as every local git call
 * (ADR 0022), no ssh, 10 s per call; no git or no checkout is "unknown". Hosted never runs git on a checkout a run can
 * write (ADR 0007): a GitLab-connected repository's full commit after the run's own update, `dirty` false only when that
 * update succeeded (the tree was reset to it); every other folder is "unknown". Output is parsed only, never logged.
 */
export async function testCommitOf(input: {
  db: Db;
  confined: boolean;
  repositoryId: string;
  root: string;
  runCode: RunCode | null;
  signal?: AbortSignal;
}): Promise<RunRecord["testCommit"]> {
  if (input.confined) {
    const commit = input.runCode ? getRepositoryGit(input.db, input.repositoryId)?.commit : null;
    return commit && SHA.test(commit) ? { sha: commit, dirty: input.runCode!.updateReason === null ? false : null } : "unknown";
  }
  const git = await findCommand("git");
  if (!git) return "unknown";
  const options = { cwd: input.root, env: gitEnvironment({ withSshCommand: false }), timeoutMs: GIT_TIMEOUT_MS, signal: input.signal ?? new AbortController().signal };
  const head = await run([...git, ...HARDENING, "rev-parse", "HEAD"], options).catch(() => null);
  const sha = head?.exitCode === 0 && head.stdout.length === 1 ? head.stdout[0]!.trim() : "";
  if (!SHA.test(sha)) return "unknown";
  const status = await run([...git, ...HARDENING, "status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=all"], options).catch(() => null);
  return { sha, dirty: status?.exitCode === 0 ? status.stdout.length > 0 : null };
}

/**
 * The requested keys no result matched, sorted: a key matches a result whose case ID (without the `-XXXXXX` suffix) is
 * the key, or whose title or file names it as a word.
 */
export function notFoundKeys(caseFilter: string[] | null, results: Array<{ caseId: string; title: string; file: string | null }>): string[] {
  if (!caseFilter) return [];
  return caseFilter
    .filter((key) => {
      const word = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      return !results.some((item) => item.caseId.replace(/-[A-F0-9]{6}$/, "") === key || word.test(item.title) || (item.file !== null && word.test(item.file)));
    })
    .sort();
}
