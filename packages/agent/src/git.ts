import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { safeEnvironment } from "@test-bench/core";
import { findCommand } from "./command.ts";

export class GitError extends Error {}

const MAX_DIFF = 2 * 1024 * 1024;
// node_modules is linked from the main checkout so suites can run; it is never part of a diff or commit.
const EXCLUDE = [":(exclude)node_modules", ":(exclude)**/node_modules"];
// On every call: hooks and fsmonitor run commands, and an agent could have written them (pre-commit, a planted config).
const HARDENED = ["-c", "core.longpaths=true", "-c", "core.quotepath=off", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + devNull];

let binary: Promise<string> | undefined;

/** git's absolute path, found once on PATH: Windows would also look up a bare "git" in the working folder. */
function gitBinary(): Promise<string> {
  binary ??= findCommand("git").then((command) => {
    if (command?.length !== 1) {
      binary = undefined;
      throw new GitError("git-not-installed");
    }
    return command[0]!;
  });
  return binary;
}

export async function git(args: string[], cwd: string, extra: Record<string, string> = {}, input?: string): Promise<string> {
  const file = await gitBinary();
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...HARDENED, ...args],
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
    );
    // A git that exits before reading all of it fails through its exit code, not an EPIPE here.
    child.stdin?.on("error", () => undefined);
    if (input !== undefined) child.stdin?.end(input);
  });
}

type WorktreeGit = ((args: string[], extra?: Record<string, string>, input?: string) => Promise<string>) & { dir: string; path: string };

/**
 * Git for a job's worktree, located through the main repository. The worktree's .git file is
 * agent-writable (a planted "gitdir: evil" brings its own config and fsmonitor), so git never reads
 * it; one that no longer points at the worktree's git directory means the agent tampered with it.
 * `walk` off: the caller reads only the git directory, never the worktree's files.
 */
async function worktreeGit(repository: string, path: string, walk = true): Promise<WorktreeGit> {
  const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repository)).trim();
  const real = (target: string) => realpath(target).catch(() => "");
  const self = await real(path);
  for (const name of await readdir(join(common, "worktrees")).catch(() => [] as string[])) {
    const dir = join(common, "worktrees", name);
    // git's own record, written into the main repository at creation: <worktree>/.git.
    const back = (await readFile(join(dir, "gitdir"), "utf8").catch(() => "")).trim();
    if (!back || !self || (await real(dirname(resolve(dir, back)))) !== self) continue;
    const pointer = join(path, ".git");
    // lstat first: a FIFO or a link in its place would block or redirect the read.
    const recorded = (await lstat(pointer).catch(() => null))?.isFile() ? /^gitdir: (.+?)\r?\n?$/.exec(await readFile(pointer, "utf8"))?.[1] : undefined;
    if (!recorded || (await real(resolve(path, recorded))) !== (await real(dir))) throw new GitError("worktree-tampered");
    // Started in the git directory, which the agent cannot write; git itself then moves into the worktree.
    const run = Object.assign(
      (args: string[], extra?: Record<string, string>, input?: string) => git(["-C", path, "--git-dir=" + dir, "--work-tree=" + path, ...args], dir, extra, input),
      { dir, path },
    );
    if (walk) await assertPlainWorktree(run, repository, path, self);
    return run;
  }
  throw new GitError("worktree-missing");
}

/**
 * Refuses links that lead out of the worktree or to a folder (git follows Windows junctions, so a
 * tests/fixtures junction to ~/.ssh would be staged), and nested repositories (their files show only
 * as "Subproject commit" in the diff, yet a verification run would execute them). Only the root .git
 * file and the node_modules link to the main checkout are expected. A link to a folder is refused even
 * where ignored: with core.ignorecase a junction t/FIXTURES in place of tracked t/fixtures/ passes
 * check-ignore, yet add follows it and clean deletes through it. Nested repositories and file links
 * a verification run leaves in ignored, untracked folders (git-init fixtures, a virtualenv's python)
 * are allowed: git neither stages nor follows them, and cleans them before the next run.
 */
async function assertPlainWorktree(run: WorktreeGit, repository: string, path: string, root: string) {
  const modules = await realpath(join(repository, "node_modules")).catch(() => "");
  const suspect: string[] = [];
  const pending = [path];
  while (pending.length) {
    const folder = pending.pop()!;
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      // Links first: the .git name rule below would judge a .git link as a nested repository and let it pass where ignored.
      if (entry.isSymbolicLink()) {
        // A .git link hands git a repository (config, hooks, objects) the agent chose.
        if (entry.name.toLowerCase() === ".git") throw new GitError("worktree-tampered");
        const target = await realpath(full).catch(() => null);
        if (target === null) {
          // A dangling link is stored as its text and reads nothing; a loop, a denied or an odd target git may still follow.
          const code = await stat(full).then(() => "", (error: NodeJS.ErrnoException) => error.code);
          if (code === "ENOENT") continue;
          throw new GitError("worktree-tampered");
        }
        if (folder === path && entry.name === "node_modules" && modules && target === modules) continue;
        if ((await stat(full)).isDirectory()) throw new GitError("worktree-tampered");
        if (!target.startsWith(root + sep)) suspect.push(full);
      } else if (entry.name.toLowerCase() === ".git") {
        // The folder holding it is the nested repository: an ignore rule for ".git" alone must not pass it.
        if (folder !== path) suspect.push(folder);
      } else if (entry.isDirectory()) pending.push(full);
    }
  }
  if (!suspect.length) return;
  const names = suspect.map((full) => relative(path, full).split(sep).join("/"));
  const ignored = new Set((await run(["check-ignore", "-z", "--stdin"], undefined, names.join("\0") + "\0").catch(() => "")).split("\0"));
  if (names.some((name) => !ignored.has(name))) throw new GitError("worktree-tampered");
  // check-ignore looks tracked paths up by exact case; the file system (and add) may not.
  const lower = names.map((name) => name.toLowerCase());
  const tracked = (await run(["ls-files", "-z"])).toLowerCase().split("\0");
  if (tracked.some((file) => lower.some((name) => file === name || file.startsWith(name + "/")))) throw new GitError("worktree-tampered");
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
  if (options.base.startsWith("-")) throw new GitError("base-branch-missing");
  await git(["rev-parse", "--verify", "--quiet", "--end-of-options", options.base + "^{commit}"], options.repository).catch(() => {
    throw new GitError("base-branch-missing");
  });
  // checkout.workers=1 avoids a Windows race when creating worktrees.
  await git(["-c", "checkout.workers=1", "worktree", "add", "-b", options.branch, "--end-of-options", options.path, options.base], options.repository);
}

/**
 * Links the main checkout's node_modules into the worktree so suites can run. Called only after
 * the agent has finished: while it works, a link would let it write into the main checkout.
 * Ignored files never show in the diff, so they are removed first: an agent could plant its own
 * node_modules or a .env.local that the suite would then load with its secrets.
 * `reviewed` is the tree a person read; any other (a process the agent left behind kept writing) is
 * refused. Returns the tree about to be verified: commitWorktree commits exactly that tree.
 */
export async function linkModules(repository: string, path: string, reviewed?: string): Promise<string> {
  const run = await worktreeGit(repository, path);
  const modules = join(repository, "node_modules");
  const target = join(path, "node_modules");
  await unlinkModules(path);
  await stageAll(run, "HEAD");
  const tree = (await run(["write-tree"])).trim();
  if (reviewed && tree !== reviewed) throw new GitError("changed-since-review");
  // The run executes the reviewed files themselves, not worktree bytes that only stage to them (ident, eol, a
  // filter the base uses). read-tree drops the stat cache, else checkout-index skips files that look unchanged.
  await run(["read-tree", tree]);
  await run(["checkout-index", "-f", "-a"]);
  await run(["clean", "-ffdx", "-q"]);
  if (await stat(modules).then((s) => s.isDirectory(), () => false))
    await symlink(modules, target, process.platform === "win32" ? "junction" : "dir");
  return tree;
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
export async function keepStagedOnly(repository: string, path: string) {
  const run = await worktreeGit(repository, path);
  await unlinkModules(path);
  await run(["restore", "--worktree", "--", "."]);
  await run(["clean", "-ffdx", "-q"]);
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
  /** Staged diffs only: the tree shown, which verification later requires unchanged. */
  tree?: string;
}

/** True for a regular file with a second name; a path that does not stat fails closed unless git reported it deleted. */
const hardLinked = (run: WorktreeGit, name: string, deleted = false) =>
  lstat(join(run.path, name)).then(
    (s) => s.isFile() && s.nlink > 1,
    (error: NodeJS.ErrnoException) => !(deleted && error.code === "ENOENT"),
  );

/**
 * Stages everything except the linked node_modules (projects that do not ignore it would commit the link).
 * A changed file with a second name (a hard link) is refused: add stages the bytes of a file outside the
 * worktree, and whoever holds the other name can change them after the review. Checked before add, so
 * refused bytes are never hashed into the object store, and again after it for a file swapped in between;
 * files unchanged against `base` are never looked at.
 */
async function stageAll(run: WorktreeGit, base: string, extra?: Record<string, string>) {
  // status writes no objects; submodules ignored, else it would start git in a folder the agent controls.
  const status = await run(["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignore-submodules=all", "--", ".", ":(exclude)node_modules"], extra);
  const entries = status.split("\0").filter(Boolean);
  if ((await Promise.all(entries.map((entry) => hardLinked(run, entry.slice(3), entry.slice(0, 2).includes("D"))))).includes(true))
    throw new GitError("worktree-tampered");
  await run(["add", "-A"], extra);
  await run(["rm", "-r", "--cached", "--ignore-unmatch", "-q", "--", "node_modules"], extra);
  // A submodule entry the branch did not have points at code nobody can review.
  const links = (await run(["ls-files", "-s"], extra)).split("\n").filter((line) => line.startsWith("160000 "));
  if (links.length) {
    const known = new Set((await run(["ls-tree", "-r", "HEAD"])).split("\n").filter((line) => line.startsWith("160000 ")).map((line) => line.split("\t")[1]));
    if (links.some((line) => !known.has(line.split("\t")[1]))) throw new GitError("worktree-tampered");
  }
  const changed = async (exclude: string[]) =>
    (await run(["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=d", "-z", "--end-of-options", base, "--", ".", ...exclude], extra)).split("\0").filter(Boolean);
  const staged = await changed([]);
  const shown = new Set(await changed(EXCLUDE));
  // A staged path the diff hides (a file named node_modules below the root) would be committed unreviewed.
  if (staged.some((name) => !shown.has(name))) throw new GitError("worktree-tampered");
  // A path that no longer stats (removed after add, or a name git output could not carry) fails closed.
  if ((await Promise.all(staged.map((name) => hardLinked(run, name)))).includes(true)) throw new GitError("worktree-tampered");
}

/**
 * Everything the agent changed since the base, new files included. Without `stage` the worktree's
 * index stays as it is (a page load must not change what keepStagedOnly keeps): new files are
 * added to a copy of it instead.
 */
export async function worktreeDiff(repository: string, path: string, base: string, stage = false): Promise<Diff> {
  const run = await worktreeGit(repository, path);
  const scratch = await mkdtemp(join(tmpdir(), "tb-diff-"));
  try {
    const extra = stage ? undefined : { GIT_INDEX_FILE: join(scratch, "index") };
    // Without the copy an empty index works too; it only costs hashing every file again. The copy keeps the
    // index's mtime: git's racy-entry check compares file mtimes with it, so a fresh mtime would hide a file
    // rewritten with the same size in the same second.
    if (!stage) await cp(join(run.dir, "index"), join(scratch, "index"), { preserveTimestamps: true }).catch(() => undefined);
    await stageAll(run, base, extra);
    await assertBaseFilters(run, base, join(scratch, "base"), extra);
    // No textconv: the converters are configured, but the agent's .gitattributes picks the files they read.
    const numstat = await run(["diff", "--cached", "--numstat", "--no-textconv", "--end-of-options", base, "--", ".", ...EXCLUDE], extra);
    // --text: its "binary" or "-diff" would show code as "Binary files differ" (numstat ignores it: such files count 0 lines).
    const patch = await run(["diff", "--cached", "--no-color", "--text", "--no-ext-diff", "--no-textconv", "--end-of-options", base, "--", ".", ...EXCLUDE], extra);
    const tree = stage ? (await run(["write-tree"])).trim() : undefined;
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
      ...(tree ? { tree } : {}),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * A clean filter (git-lfs, where installed), a working-tree-encoding or ident ("$Id: anything $" is
 * stored as "$Id$") stores something other than the file a run executes, so the diff would show a
 * pointer, re-encoded text or less than the code. Changed
 * paths must keep the base's: read from the worktree as `add` does, against the base tree's own rules
 * (a scratch index, so any git version works).
 */
async function assertBaseFilters(run: WorktreeGit, base: string, baseIndex: string, extra?: Record<string, string>) {
  const paths = await run(["diff", "--cached", "--name-only", "--no-renames", "-z", "--end-of-options", base, "--", ".", ...EXCLUDE], extra);
  if (!paths) return;
  await run(["read-tree", "--end-of-options", base], { GIT_INDEX_FILE: baseIndex });
  const check = (options: string[], env?: Record<string, string>) => run(["check-attr", ...options, "-z", "--stdin", "filter", "working-tree-encoding", "ident"], env, paths);
  if ((await check([], extra)) !== (await check(["--cached"], { GIT_INDEX_FILE: baseIndex }))) throw new GitError("worktree-tampered");
}

/**
 * Takes chosen hunks back out of the agent's change (Draft 1 "Reject hunk"): hunks are counted per
 * file from 0, in the order of the staged diff. The rest of the change stays.
 */
export async function revertHunks(
  repository: string,
  path: string,
  base: string,
  chosen: Array<{ file: string; hunk: number }>,
  scratchFile: string,
): Promise<Diff> {
  const run = await worktreeGit(repository, path);
  await stageAll(run, base);
  // The same hunks the page showed (--text, as in worktreeDiff); the result below checks the filters.
  const patch = await run(["diff", "--cached", "--no-color", "--text", "--no-ext-diff", "--no-textconv", "--end-of-options", base, "--", ".", ...EXCLUDE]);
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
    await run(["apply", "-R", "--index", "--whitespace=nowarn", scratchFile]);
  } finally {
    await rm(scratchFile, { force: true });
  }
  return worktreeDiff(repository, path, base, true);
}

/**
 * Commits exactly the tree that was verified (from linkModules), never the worktree as it is now:
 * the verification run may have written storage state, reports or a .env there that nobody reviewed.
 */
export async function commitWorktree(repository: string, path: string, tree: string, message: string, author: string): Promise<string> {
  const match = /^(.+) <(.+)>$/.exec(author);
  if (!match) throw new GitError("invalid-author");
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) throw new GitError("invalid-tree");
  // Reads only the git directory, so what the verification run left in the worktree does not matter here.
  const run = await worktreeGit(repository, path, false);
  const head = (await run(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if ((await run(["rev-parse", "--verify", head + "^{tree}"])).trim() === tree) throw new GitError("nothing-to-commit");
  const sha = (await run(["-c", "user.name=" + match[1], "-c", "user.email=" + match[2], "commit-tree", "--no-gpg-sign", "-p", head, "-m", message, tree])).trim();
  // Moves the job's branch only if nothing else moved it meanwhile.
  await run(["update-ref", "-m", "commit: " + message.split("\n")[0], "HEAD", sha, head]);
  return sha;
}

/**
 * Pushes only this branch, never with force, through the repository's own git credentials. Runs in
 * the main checkout: the branch is shared with the worktree, and nothing in the worktree is read.
 */
export async function pushBranch(repository: string, remote: string, branch: string) {
  if (remote.startsWith("-") || branch.startsWith("-")) throw new GitError("invalid-remote");
  // The SSH agent and proxy settings reach only the push: safeEnvironment drops them because it also feeds the AI agent.
  const network = Object.entries(process.env).filter(([name, value]) => value && ["SSH_AUTH_SOCK", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"].includes(name.toUpperCase()));
  const env = Object.fromEntries(network) as Record<string, string>;
  // Hooks are off, so git-lfs's pre-push hook is too: upload LFS objects first, as that hook would (afterwards lfs push sees nothing new).
  if ((await git(["lfs", "ls-files", "--name-only", branch], repository, env).catch(() => "")).trim()) await git(["lfs", "push", remote, branch], repository, env);
  await git(["push", "--end-of-options", remote, `refs/heads/${branch}:refs/heads/${branch}`], repository, env);
}

export async function openMergeRequest(
  remote: { provider: "gitlab" | "github"; baseUrl: string; projectPath: string },
  token: string,
  request: { source: string; target: string; title: string; description: string },
): Promise<string | null> {
  // GitHub's path goes into the URL as is: only "owner/repo", so a stored value cannot reach another API endpoint.
  if (remote.provider === "github" && (!/^[\w.-]+\/[\w.-]+$/.test(remote.projectPath) || remote.projectPath.split("/").some((part) => /^\.+$/.test(part))))
    throw new GitError("invalid-project-path");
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
