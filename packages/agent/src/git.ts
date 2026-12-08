import { execFile } from "node:child_process";
import { type Dirent, existsSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { safeEnvironment } from "@test-bench/core";
import { findCommand } from "./command.ts";

export class GitError extends Error {}

const MAX_DIFF = 2 * 1024 * 1024;
const TREE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
// node_modules is linked from the main checkout into verification folders so suites can run; it is never part of a diff or commit.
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
        // No replace refs: one would let diff and checkout show other bytes than the objects committed and pushed.
        env: { ...safeEnvironment(process.env), GIT_TERMINAL_PROMPT: "0", ...extra, GIT_NO_REPLACE_OBJECTS: "1" },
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
    if (walk) await assertPlainWorktree(run, path, self);
    return run;
  }
  throw new GitError("worktree-missing");
}

/**
 * Refuses links that lead out of the worktree or to a folder (git follows Windows junctions, so a
 * tests/fixtures junction to ~/.ssh would be staged), and nested repositories (their files show only
 * as "Subproject commit" in the diff, yet a verification run would execute them). Only the root .git
 * file is expected; node_modules is linked into verification folders, never here. A link to a folder is refused even
 * where ignored: with core.ignorecase a junction t/FIXTURES in place of tracked t/fixtures/ passes
 * check-ignore, yet add follows it and clean deletes through it. Nested repositories and file links
 * a verification run leaves in ignored, untracked folders (git-init fixtures, a virtualenv's python)
 * are allowed: git neither stages nor follows them, and cleans them before the next run.
 */
async function assertPlainWorktree(run: WorktreeGit, path: string, root: string) {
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

/** Returns the base commit the branch starts from: commitWorktree's parent, whatever the agent commits on the branch. */
export async function createWorktree(options: { repository: string; path: string; branch: string; base: string }): Promise<string> {
  if (!(await stat(join(options.repository, ".git")).then(() => true, () => false))) throw new GitError("not-a-git-repository");
  if (options.base.startsWith("-")) throw new GitError("base-branch-missing");
  const sha = (
    await git(["rev-parse", "--verify", "--quiet", "--end-of-options", options.base + "^{commit}"], options.repository).catch(() => {
      throw new GitError("base-branch-missing");
    })
  ).trim();
  // checkout.workers=1 avoids a Windows race when creating worktrees.
  await git(["-c", "checkout.workers=1", "worktree", "add", "-b", options.branch, "--end-of-options", options.path, sha], options.repository);
  return sha;
}

/**
 * Where the link `name` -> `target` leads, as the folders that must be real folders in the tree for it to stay
 * inside the checkout; null when it leaves it. Absolute targets (/x, \x, C:\x, C:x, \\host\x) and targets that
 * climb above the root leave it. A ".." after a name stays inside only if that name is a folder: were it a link
 * (d -> "..", then e -> "d/..") the OS would climb from where it points. Segments of dots and spaces count as
 * "..", as Windows trims them; both separators count, as Windows reads either.
 */
function linkFolders(name: string, target: string): string[] | null {
  if (/^([\\/]|[a-zA-Z]:)/.test(target) || /[\0\n]/.test(target)) return null;
  const stack = name.split("/").slice(0, -1);
  const fixed = stack.length;
  const folders: string[] = [];
  for (const part of target.split(/[\\/]/)) {
    if (part === "" || part === ".") continue;
    if (!/^[. ]+$/.test(part)) stack.push(part);
    else if (!stack.length) return null;
    else {
      // The link's own folders are folders of the tree; names from the target are checked below.
      if (stack.length > fixed) folders.push(stack.join("/"));
      stack.pop();
    }
  }
  return folders;
}

/**
 * Checks tree `tree` out into the new folder `folder` for a verification run, from git objects only: git starts
 * in the main repository's git directory with a scratch index, so nothing the agent's worktree holds (its .git
 * file, config, attributes, files that only stage to the reviewed ones) is read. Attributes come from the tree
 * and the main repository. A link the agent added or changed against `base` (every link without one) that leads
 * out of the folder is refused before the folder exists; links the base already had are its owners' business.
 * With a base, the tree's attributes get the same check as the worktree's (assertFiltersKept), as defence in depth.
 * The main checkout's node_modules is linked in so suites can run.
 */
export async function checkoutTree(repository: string, tree: string, folder: string, base?: string): Promise<void> {
  if (!TREE.test(tree)) throw new GitError("invalid-tree");
  const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repository)).trim();
  const objects = (args: string[], env: Record<string, string> = {}, input?: string) => git(["--git-dir=" + common, ...args], common, env, input);
  if ((await objects(["cat-file", "-t", tree]).catch(() => "")).trim() !== "tree") throw new GitError("invalid-tree");
  // Without a base everything counts as changed: the empty tree (in the repository's hash) is the base.
  const from = base ?? (await objects(["hash-object", "-t", "tree", "--stdin"], {}, "")).trim();
  const raw = (await objects(["diff-tree", "-r", "-z", "--no-renames", "--end-of-options", from, tree])).split("\0");
  const folders: string[] = [];
  const paths: string[] = [];
  // shortcut: one git call per changed link; use cat-file --batch with a byte parser if agents add links by the thousand.
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [, mode, , id] = raw[index]!.split(" ");
    paths.push(raw[index + 1]!);
    if (mode !== "120000") continue;
    const needed = linkFolders(raw[index + 1]!, await objects(["cat-file", "blob", id!]));
    if (!needed) throw new GitError("worktree-tampered");
    folders.push(...needed);
  }
  if (folders.length) {
    const types = (await objects(["cat-file", "--batch-check=%(objecttype)"], {}, folders.map((path) => tree + ":" + path + "\n").join(""))).split("\n");
    if (folders.some((path, index) => path.includes("\n") || types[index] !== "tree")) throw new GitError("worktree-tampered");
  }
  // A case-insensitive file system merges folders that differ only in case, and checkout-index may then apply one's
  // .gitattributes to the other's files: such folders may hold none.
  if (["win32", "darwin"].includes(process.platform) || (await objects(["config", "--bool", "core.ignorecase"]).catch(() => "")).trim() === "true") {
    const first = new Map<string, string>();
    const colliding = new Set<string>();
    for (const dir of (await objects(["ls-tree", "-r", "-d", "-z", "--name-only", "--end-of-options", tree])).split("\0").filter(Boolean)) {
      const other = first.get(dir.toLowerCase());
      if (other === undefined) first.set(dir.toLowerCase(), dir);
      else colliding.add(other).add(dir);
    }
    const list = [...colliding];
    if (list.some((dir) => dir.includes("\n"))) throw new GitError("worktree-tampered");
    const types = list.length ? (await objects(["cat-file", "--batch-check=%(objecttype)"], {}, list.map((dir) => tree + ":" + dir + "/.gitattributes\n").join(""))).split("\n") : [];
    if (list.some((_, index) => !types[index]?.endsWith(" missing"))) throw new GitError("worktree-tampered");
  }
  // Beside the folder, under <data>/worktrees: never the OS temp folder, which agents get as their own.
  const scratch = await mkdtemp(join(dirname(folder), ".tb-checkout-"));
  try {
    const index = { GIT_INDEX_FILE: join(scratch, "index") };
    const baseIndex = { GIT_INDEX_FILE: join(scratch, "base") };
    await objects(["read-tree", "--end-of-options", tree], index);
    // Without a base there are no rules to keep: the worktree's check at review stands alone.
    if (base) {
      await objects(["read-tree", "--end-of-options", from], baseIndex);
      await assertFiltersKept((args, env, input) => objects(args, env, input), paths, baseIndex, index);
    }
    await mkdir(folder);
    try {
      await git(["-C", folder, "--git-dir=" + common, "--work-tree=" + folder, "checkout-index", "-a", "-f"], common, index);
      const modules = join(repository, "node_modules");
      if (await stat(modules).then((s) => s.isDirectory(), () => false))
        await symlink(modules, join(folder, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      await removeCheckout(folder);
      throw error;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Removes a link without following it. Links are found by readdir's entry type, never lstat: lstat calls a
 * Windows junction to a volume path a folder, and recursive removal could delete through it. unlink refuses
 * such a junction (EPERM) and rmdir removes only the junction; on POSIX rmdir never follows a link.
 */
const removeLink = (path: string) => unlink(path).catch(() => rmdir(path));
const removeLinkSync = (path: string) => {
  try {
    unlinkSync(path);
  } catch {
    rmdirSync(path);
  }
};
const linksIn = (entries: Dirent[]) => entries.filter((entry) => entry.isSymbolicLink()).map((entry) => join(entry.parentPath, entry.name));

/**
 * Removes a verification folder (or a link in its place), every link in it first (node_modules among them), never
 * what a link points at. The folder's own type comes from its parent's listing, for the same reason.
 */
export async function removeCheckout(folder: string): Promise<void> {
  const entry = (await readdir(dirname(folder), { withFileTypes: true }).catch(() => [])).find((item) => item.name === basename(folder));
  if (!entry) return;
  if (!entry.isDirectory()) return removeLink(folder);
  for (const link of linksIn(await readdir(folder, { withFileTypes: true, recursive: true }))) await removeLink(link);
  await rm(folder, { recursive: true, force: true });
}

/** removeCheckout for the server's synchronous start-up sweep. */
export function removeCheckoutSync(folder: string) {
  const entry = existsSync(dirname(folder)) ? readdirSync(dirname(folder), { withFileTypes: true }).find((item) => item.name === basename(folder)) : undefined;
  if (!entry) return;
  if (!entry.isDirectory()) return removeLinkSync(folder);
  for (const link of linksIn(readdirSync(folder, { withFileTypes: true, recursive: true }))) removeLinkSync(link);
  rmSync(folder, { recursive: true, force: true });
}

/** Removes a node_modules link (jobs verified before verification folders had one in their worktree). */
export async function unlinkModules(path: string) {
  const entry = (await readdir(path, { withFileTypes: true }).catch(() => [])).find((item) => item.name === "node_modules");
  if (entry?.isSymbolicLink()) await removeLink(join(path, "node_modules"));
}

/**
 * Leaves only what the agent staged: tracked files back to the index, everything else (test output,
 * traces, auth state a verification run once wrote here with the suite's secrets) removed. node_modules is
 * unlinked before the walk, which refuses links, and before cleaning, which could reach the main checkout through it.
 * With `tree` (the reviewed one) the index is set to it first: an agent that ran git add itself left another index,
 * and hunk numbers must match the diff of the reviewed tree.
 */
export async function keepStagedOnly(repository: string, path: string, tree?: string) {
  await unlinkModules(path);
  const run = await worktreeGit(repository, path);
  if (tree) {
    if (!TREE.test(tree)) throw new GitError("invalid-tree");
    await run(["read-tree", "--end-of-options", tree]);
  }
  await run(["restore", "--worktree", "--", "."]);
  await run(["clean", "-ffdx", "-q"]);
}

/**
 * Removes the folder without following any link in it (removing through one could delete the main checkout's
 * packages, or more; git's own removal is not trusted with that), then prune drops git's record of it.
 */
export async function removeWorktree(repository: string, path: string, deleteBranch?: string) {
  await removeCheckout(path);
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
    const known = new Set((await run(["ls-tree", "-r", "--end-of-options", base])).split("\n").filter((line) => line.startsWith("160000 ")).map((line) => line.split("\t")[1]));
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
  // Beside the worktree, under <data>/worktrees: never the OS temp folder, which agents get as their own.
  const scratch = await mkdtemp(join(dirname(path), ".tb-diff-"));
  try {
    const extra = stage ? undefined : { GIT_INDEX_FILE: join(scratch, "index") };
    // Without the copy an empty index works too; it only costs hashing every file again. The copy keeps the
    // index's mtime: git's racy-entry check compares file mtimes with it, so a fresh mtime would hide a file
    // rewritten with the same size in the same second.
    if (!stage) await cp(join(run.dir, "index"), join(scratch, "index"), { preserveTimestamps: true }).catch(() => undefined);
    await stageAll(run, base, extra);
    await assertBaseFilters(run, base, join(scratch, "base"), extra);
    // No textconv: the converters are configured, but the agent's .gitattributes picks the files they read.
    // No renames: a move shows as a delete and an add, so a rule on each path (forbiddenChange) sees both sides.
    const numstat = await run(["diff", "--cached", "--numstat", "--no-renames", "--no-textconv", "--end-of-options", base, "--", ".", ...EXCLUDE], extra);
    // --text: its "binary" or "-diff" would show code as "Binary files differ" (numstat ignores it: such files count 0 lines).
    const patch = await run(["diff", "--cached", "--no-color", "--text", "--no-renames", "--no-ext-diff", "--no-textconv", "--end-of-options", base, "--", ".", ...EXCLUDE], extra);
    return toDiff(numstat, patch, stage ? (await run(["write-tree"])).trim() : undefined);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function toDiff(numstat: string, patch: string, tree?: string): Diff {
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
}

/**
 * The change from `base` to the reviewed tree, read from git objects in the main repository: what verification
 * checks out and commit writes, whatever a process left behind has since done to the worktree. Same options as
 * worktreeDiff, so hunks count the same.
 */
export async function treeDiff(repository: string, base: string, tree: string): Promise<Diff> {
  if (!TREE.test(tree)) throw new GitError("invalid-tree");
  const range = ["--end-of-options", base, tree, "--", ".", ...EXCLUDE];
  const numstat = await git(["diff", "--numstat", "--no-renames", "--no-textconv", ...range], repository);
  const patch = await git(["diff", "--no-color", "--text", "--no-renames", "--no-ext-diff", "--no-textconv", ...range], repository);
  return toDiff(numstat, patch, tree);
}

/**
 * A clean filter (git-lfs, where installed), a working-tree-encoding or ident ("$Id: anything $" is
 * stored as "$Id$") stores something other than the file a run executes, so the diff would show a
 * pointer, re-encoded text or less than the code. Rule: every path the change touches keeps the base's
 * attributes both as `add` read them (from the worktree, where an ignored .gitattributes can hide a staged one)
 * and as checkoutTree applies them (from the staged tree); a change to any .gitattributes extends that to every
 * staged path. So checkout runs no filter, encoding or ident on a path that the base did not give it. A changed
 * .lfsconfig is refused: git-lfs would fetch the files it smudges from a server the agent chose.
 * The base's rules come from a scratch index, so any git version works.
 */
async function assertBaseFilters(run: WorktreeGit, base: string, baseIndex: string, extra?: Record<string, string>) {
  const paths = await run(["diff", "--cached", "--name-only", "--no-renames", "-z", "--end-of-options", base, "--", ".", ...EXCLUDE], extra);
  if (!paths) return;
  await run(["read-tree", "--end-of-options", base], { GIT_INDEX_FILE: baseIndex });
  await assertFiltersKept(run, paths.split("\0").filter(Boolean), { GIT_INDEX_FILE: baseIndex }, extra, true);
}

/**
 * The rule of assertBaseFilters, for changed `paths`: the staged index (and with `worktree`, the worktree as add
 * read it) gives each the base index's filter, working-tree-encoding and ident; with a changed .gitattributes,
 * every staged path. A changed .lfsconfig is refused.
 */
async function assertFiltersKept(
  run: (args: string[], env?: Record<string, string>, input?: string) => Promise<string>,
  paths: string[],
  base: Record<string, string>,
  staged: Record<string, string> | undefined,
  worktree = false,
) {
  if (!paths.length) return;
  const names = paths.map((path) => path.slice(path.lastIndexOf("/") + 1).toLowerCase());
  if (names.includes(".lfsconfig")) throw new GitError("worktree-tampered");
  const check = (input: string, cached: boolean, env?: Record<string, string>) =>
    run(["check-attr", ...(cached ? ["--cached"] : []), "-z", "--stdin", "filter", "working-tree-encoding", "ident"], env, input);
  const input = paths.join("\0") + "\0";
  const expected = await check(input, true, base);
  if ((worktree && (await check(input, false, staged)) !== expected) || (await check(input, true, staged)) !== expected) throw new GitError("worktree-tampered");
  if (!names.includes(".gitattributes")) return;
  const all = await run(["ls-files", "-z"], staged);
  if ((await check(all, true, staged)) !== (await check(all, true, base))) throw new GitError("worktree-tampered");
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
  const patch = await run(["diff", "--cached", "--no-color", "--text", "--no-renames", "--no-ext-diff", "--no-textconv", "--end-of-options", base, "--", ".", ...EXCLUDE]);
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
 * Commits exactly the tree that was verified (checkoutTree's), never the worktree as it is now:
 * a process the agent left behind may have changed files there after the review.
 */
export async function commitWorktree(
  repository: string,
  path: string,
  tree: string,
  message: string,
  author: string,
  base?: string,
  branch?: string,
): Promise<string> {
  const match = /^(.+) <(.+)>$/.exec(author);
  if (!match) throw new GitError("invalid-author");
  if (!TREE.test(tree)) throw new GitError("invalid-tree");
  if (base !== undefined && !TREE.test(base)) throw new GitError("invalid-base");
  // The job's branch by name: HEAD is a symbolic ref in a git directory the agent may write, and could name another.
  const ref = branch === undefined ? "HEAD" : "refs/heads/" + branch;
  if (branch !== undefined && (branch.startsWith("-") || !(await git(["check-ref-format", ref], repository).then(() => true, () => false))))
    throw new GitError("branch-not-allowed");
  // Reads only the git directory, so what is in the worktree now does not matter here.
  const run = await worktreeGit(repository, path, false);
  const head = (await run(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"])).trim();
  // The parent is the job's base commit, never the branch tip: commits the agent made itself on the branch (their
  // messages, authors, other trees) were never reviewed and are dropped. Jobs from before the base was recorded use the tip.
  const parent = base ? (await run(["rev-parse", "--verify", "--end-of-options", base + "^{commit}"])).trim() : head;
  if ((await run(["rev-parse", "--verify", parent + "^{tree}"])).trim() === tree) throw new GitError("nothing-to-commit");
  const sha = (await run(["-c", "user.name=" + match[1], "-c", "user.email=" + match[2], "commit-tree", "--no-gpg-sign", "-p", parent, "-m", message, tree])).trim();
  // Moves the job's branch only if nothing else moved it meanwhile.
  await run(["update-ref", "-m", "commit: " + message.split("\n")[0], "--end-of-options", ref, sha, head]);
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
