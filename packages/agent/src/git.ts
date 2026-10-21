import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { dirname, join } from "node:path";
import { safeEnvironment } from "@test-bench/core";

export class GitError extends Error {}

const MAX_DIFF = 2 * 1024 * 1024;
// node_modules is linked from the main checkout so suites can run; it is never part of a diff or commit.
const EXCLUDE = [":(exclude)node_modules", ":(exclude)**/node_modules"];

export function git(args: string[], cwd: string, extra: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      "git",
      ["-c", "core.longpaths=true", "-c", "core.quotepath=off", ...args],
      {
        cwd,
        env: { ...safeEnvironment(process.env), GIT_TERMINAL_PROMPT: "0", ...extra },
        maxBuffer: MAX_DIFF * 2,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        // Warnings (line endings, hints) come first; the cause is the fatal or error line.
        const lines = String(stderr || error.message)
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        reject(new GitError((lines.find((line) => /^(fatal|error):/.test(line)) ?? lines.at(-1) ?? "git-failed").slice(0, 300)));
      },
    ),
  );
}

/** Agent branches start with the repository's prefix and never touch the default or a protected branch. */
export function agentBranch(prefix: string, slug: string, jobId: string): string {
  const clean = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return prefix + (clean || "job") + "-" + jobId.slice(0, 8);
}

export function assertSafeBranch(branch: string, prefix: string, protectedBranches: string[]) {
  if (!branch.startsWith(prefix) || !/^[a-z0-9]+\/[a-z0-9]+(-[a-z0-9]+)*$/.test(branch) || protectedBranches.includes(branch))
    throw new GitError("branch-not-allowed");
}

export async function createWorktree(options: { repository: string; path: string; branch: string; base: string }) {
  if (!(await stat(join(options.repository, ".git")).then(() => true, () => false))) throw new GitError("not-a-git-repository");
  await git(["rev-parse", "--verify", "--quiet", options.base + "^{commit}"], options.repository).catch(() => {
    throw new GitError("base-branch-missing");
  });
  // checkout.workers=1 avoids a Windows race when creating worktrees.
  await git(["-c", "checkout.workers=1", "worktree", "add", "-b", options.branch, options.path, options.base], options.repository);
}

// Hooks run from the worktree, so they would run agent-edited scripts (pre-commit, pre-push, post-commit).
const NO_HOOKS = ["-c", "core.hooksPath=" + devNull];

/**
 * Links the main checkout's node_modules into the worktree so suites can run. Called only after
 * the agent has finished: while it works, a link would let it write into the main checkout.
 * Ignored files never show in the diff, so they are removed first: an agent could plant its own
 * node_modules or a .env.local that the suite would then load with its secrets.
 */
export async function linkModules(repository: string, path: string) {
  const modules = join(repository, "node_modules");
  const target = join(path, "node_modules");
  await unlinkModules(path);
  await stageAll(path);
  await git(["clean", "-fdx", "-q"], path);
  if (await stat(modules).then((s) => s.isDirectory(), () => false))
    await symlink(modules, target, process.platform === "win32" ? "junction" : "dir");
}

/** Removes the node_modules link before an agent works in the worktree again. */
export async function unlinkModules(path: string) {
  const link = join(path, "node_modules");
  if ((await lstat(link).catch(() => null))?.isSymbolicLink()) await unlink(link);
}

/**
 * Leaves only what the agent staged: tracked files back to the index, everything else (test output,
 * traces, auth state a verification run wrote with the suite's secrets) removed. node_modules is
 * unlinked first, so cleaning can never reach the main checkout through the link.
 */
export async function keepStagedOnly(path: string) {
  await unlinkModules(path);
  await git(["restore", "--worktree", "--", "."], path);
  await git(["clean", "-fdx", "-q"], path);
}

/** Unlinks node_modules first (removing through a link would delete the main checkout's packages). */
export async function removeWorktree(repository: string, path: string, deleteBranch?: string) {
  await unlinkModules(path);
  await git(["worktree", "remove", "--force", path], repository).catch(() => undefined);
  if (await stat(path).then(() => true, () => false)) {
    for (const entry of await readdir(path)) if ((await lstat(join(path, entry))).isSymbolicLink()) await unlink(join(path, entry));
    await rm(path, { recursive: true, force: true });
  }
  await git(["worktree", "prune"], repository).catch(() => undefined);
  if (deleteBranch) await git(["branch", "-D", deleteBranch], repository).catch(() => undefined);
}

export interface Diff {
  files: Array<{ path: string; added: number; removed: number }>;
  patch: string;
  truncated: boolean;
}

/** Everything the agent changed since the base, new files included. */
/** Stages everything except the linked node_modules (projects that do not ignore it would commit the link). */
async function stageAll(path: string) {
  await git(["add", "-A"], path);
  await git(["rm", "-r", "--cached", "--ignore-unmatch", "-q", "node_modules"], path);
}

export async function worktreeDiff(path: string, base: string): Promise<Diff> {
  await stageAll(path);
  const numstat = await git(["diff", "--cached", "--numstat", base, "--", ".", ...EXCLUDE], path);
  const patch = await git(["diff", "--cached", "--no-color", "--no-ext-diff", base, "--", ".", ...EXCLUDE], path);
  return {
    files: numstat
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [added, removed, ...file] = line.split("\t");
        return { path: file.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0 };
      }),
    patch: patch.slice(0, MAX_DIFF),
    truncated: patch.length > MAX_DIFF,
  };
}

/**
 * Takes chosen hunks back out of the agent's change (Draft 1 "Reject hunk"): hunks are counted per
 * file from 0, in the order of the staged diff. The rest of the change stays.
 */
export async function revertHunks(path: string, base: string, chosen: Array<{ file: string; hunk: number }>, scratchFile: string): Promise<Diff> {
  await stageAll(path);
  const patch = await git(["diff", "--cached", "--no-color", "--no-ext-diff", base, "--", ".", ...EXCLUDE], path);
  const parts: string[] = [];
  for (const file of patch.split(/^(?=diff --git )/m).filter((part) => part.startsWith("diff --git "))) {
    // "diff --git a/X b/X" names X twice unless renamed, so split at the midpoint: X may itself contain " b/".
    const both = file.slice("diff --git a/".length, file.indexOf("\n"));
    const half = both.slice(0, (both.length - 3) / 2);
    const name = both === half + " b/" + half ? half : /^diff --git a\/(.+?) b\//.exec(file)?.[1];
    const wanted = new Set(chosen.filter((item) => item.file === name).map((item) => item.hunk));
    if (!wanted.size) continue;
    const [header, ...hunks] = file.split(/^(?=@@ )/m);
    const kept = hunks.filter((_, index) => wanted.has(index));
    if (kept.length) parts.push(header + kept.map((hunk) => (hunk.endsWith("\n") ? hunk : hunk + "\n")).join(""));
  }
  if (!parts.length) throw new GitError("no-such-hunk");
  await mkdir(dirname(scratchFile), { recursive: true });
  await writeFile(scratchFile, parts.join(""));
  try {
    await git(["apply", "-R", "--index", "--whitespace=nowarn", scratchFile], path);
  } finally {
    await rm(scratchFile, { force: true });
  }
  return worktreeDiff(path, base);
}

export async function commitWorktree(path: string, message: string, author: string): Promise<string> {
  const match = /^(.+) <(.+)>$/.exec(author);
  if (!match) throw new GitError("invalid-author");
  await stageAll(path);
  if (!(await git(["diff", "--cached", "--name-only"], path)).trim()) throw new GitError("nothing-to-commit");
  await git([...NO_HOOKS, "-c", "user.name=" + match[1], "-c", "user.email=" + match[2], "commit", "--no-gpg-sign", "-m", message], path);
  return (await git(["rev-parse", "HEAD"], path)).trim();
}

/** Pushes only this branch, never with force, through the repository's own git credentials. */
export async function pushBranch(path: string, remote: string, branch: string) {
  // The SSH agent and proxy settings reach only the push: safeEnvironment drops them because it also feeds the AI agent.
  const network = Object.entries(process.env).filter(([name, value]) => value && ["SSH_AUTH_SOCK", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"].includes(name.toUpperCase()));
  const env = Object.fromEntries(network) as Record<string, string>;
  // Hooks are off, so git-lfs's pre-push hook is too: upload LFS objects first, as that hook would (afterwards lfs push sees nothing new).
  if ((await git(["lfs", "ls-files", "--name-only"], path, env).catch(() => "")).trim()) await git(["lfs", "push", remote, branch], path, env);
  await git([...NO_HOOKS, "push", remote, `refs/heads/${branch}:refs/heads/${branch}`], path, env);
}

export async function openMergeRequest(
  remote: { provider: "gitlab" | "github"; baseUrl: string; projectPath: string },
  token: string,
  request: { source: string; target: string; title: string; description: string },
): Promise<string | null> {
  const init: RequestInit = { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000) };
  let response: Response;
  try {
    if (remote.provider === "gitlab")
      response = await fetch(`${remote.baseUrl}/api/v4/projects/${encodeURIComponent(remote.projectPath)}/merge_requests`, {
        ...init,
        headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
        body: JSON.stringify({
          source_branch: request.source,
          target_branch: request.target,
          title: request.title,
          description: request.description,
          remove_source_branch: true,
        }),
      });
    else {
      const api = remote.baseUrl === "https://github.com" ? "https://api.github.com" : remote.baseUrl + "/api/v3";
      response = await fetch(`${api}/repos/${remote.projectPath}/pulls`, {
        ...init,
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        body: JSON.stringify({ head: request.source, base: request.target, title: request.title, body: request.description }),
      });
    }
  } catch {
    throw new GitError("remote-unreachable");
  }
  if (!response.ok) throw new GitError(response.status === 401 || response.status === 403 ? "remote-denied" : "merge-request-failed");
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const url = remote.provider === "gitlab" ? body.web_url : body.html_url;
  if (typeof url !== "string") throw new GitError("merge-request-failed");
  // The page shows this as a link, and a javascript: URL from a rogue host would run on click. The merge request
  // exists either way, so it is kept without a link: failing here would make a retry open a second one.
  return /^https?:\/\//i.test(url) ? url : null;
}
