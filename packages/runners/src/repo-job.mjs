// The git steps of a hosted repository job (docs/adr/0007). The launcher starts this through run-exec.mjs in a
// run-like container, one command per container; no argument list comes from `app`:
//   fetch <gitDir> <url> <branch|""> <base|"">      token container: git directory and scratch folder only, never a checkout
//   checkout <gitDir> <repo> <0|1> <base|"">        git directory read-only, checkout read-write, no token
//   adopt <repo> <url>                              a hand clone's .git/config gets the token-free address as origin
// `base` is the commit the checkout last received (docs/adr/0008), "" for a first clone; it never comes from the checkout.
// Every git call gets a fixed environment and configuration, so nothing from a checkout or the image steers it.
// Before it contacts the host, fetch removes lock files a killed git left and, above PRUNE_BYTES, prunes the git
// directory without the credential (TB-018): it prints "Cleaned up git data: ..." and a PRUNED marker with the sizes,
// or "Cleanup failed: <fixed reason>", and goes on.
// Exit codes (fetch): 0 ok, 10 authentication-failed, 11 repository-not-found, 12 branch-not-found,
// 13 network-failed, 14 too-large (also when still above the limit after a prune), 19 anything else;
// checkout: 0 or 20; adopt: 0 or 19.
// Plain JavaScript, like run-exec.mjs: it runs in the job container without type stripping.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";

export const RESULT = "TEST_BENCH_RESULT";
export const MAX_GIT_BYTES = 2 * 1024 ** 3;
export const PRUNE_BYTES = 1024 ** 3;
export const PRUNE_TIMEOUT_MS = 5 * 60_000;
export const PRUNED = "TEST_BENCH_PRUNE";
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$/;
const MAX_CAPTURE = 64 * 1024;
// 12 characters is for rows stored before TB-017 (docs/adr/0009); the fetch step prints the full id.
export const BASE = /^(?:[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/;
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json"];
/** Configuration every git call gets after its own (GIT_CONFIG_COUNT wins over files). */
const SAFE_CONFIG = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["protocol.allow", "never"],
  ["protocol.https.allow", "always"],
  ["http.followRedirects", "false"],
  ["submodule.recurse", "false"],
  ["credential.helper", ""],
  // No background gc or maintenance outliving the step.
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];
/** The only keys `init --bare` and this script write; any other key could name a command `git prune` runs. */
const PRUNE_KEYS = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "extensions.objectformat",
  "remote.origin.url",
]);

/** An https address without user info, query or fragment, exactly as URL writes it (TB-003 field rules). */
export function validUrl(url) {
  if (typeof url !== "string" || url.length > 1024 || /[\s\u0000-\u001f\u007f-\u009f?#]/.test(url) || !url.startsWith("https://")) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.pathname.length > 1 && parsed.href === url;
}

/** A branch name git and the command line cannot misread (TB-003 field rules). */
export function validBranch(branch) {
  return (
    typeof branch === "string" &&
    branch.length >= 1 &&
    branch.length <= 255 &&
    !/[\s\u0000-\u001f\u007f-\u009f~^:?*[\\]/.test(branch) &&
    !/^[-/]/.test(branch) &&
    !/(\/|\.|\.lock)$/.test(branch) &&
    !/\.\.|\/\/|@\{/.test(branch)
  );
}

/**
 * The whole environment of a git child: PATH, HOME and TMPDIR of this process, fixed settings, the given paths and
 * `config` after SAFE_CONFIG. Nothing else of `base` (no GIT_TRACE*, no TB_GIT_*) reaches git.
 */
export function gitEnv(base, paths, config = []) {
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR"].filter((key) => base[key]).map((key) => [key, base[key]]));
  Object.assign(env, { LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GIT_LFS_SKIP_SMUDGE: "1" }, paths);
  const all = [...SAFE_CONFIG, ...config];
  env.GIT_CONFIG_COUNT = String(all.length);
  all.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** The exit code for a failed network git call, from its stderr under LC_ALL=C. */
export function failure(stderr) {
  // With the credential in a header and prompts off, git answers a 401 with "could not read Username".
  if (/Authentication failed|could not read (Username|Password)|returned error: 40[13]\b/.test(stderr)) return 10;
  if (/repository '[^']*' not found|returned error: 404\b/.test(stderr)) return 11;
  // Debian's git (libcurl-gnutls) says "server certificate verification failed" without naming SSL or TLS.
  if (/Could not resolve host|Failed to connect|Connection timed out|Connection refused|SSL|gnutls|TLS|server certificate/.test(stderr)) return 13;
  return 19;
}

/** The branch HEAD points at in `ls-remote --symref <url> HEAD` output, or null. */
export function defaultBranch(output) {
  return /^ref: refs\/heads\/([^\t\n]+)\tHEAD$/m.exec(output)?.[1] ?? null;
}

/** True when `ls-remote --heads` output lists exactly refs/heads/<branch>. */
export function hasBranch(output, branch) {
  return output.split("\n").some((line) => /^[0-9a-f]{40,64}\t/.test(line) && line.slice(line.indexOf("\t") + 1) === "refs/heads/" + branch);
}

/** Reads the credential from the job's run.env variables and removes both from `env`; null when unusable. */
export function takeCredential(env) {
  const token = env.TB_GIT_TOKEN;
  const username = env.TB_GIT_USERNAME;
  delete env.TB_GIT_TOKEN;
  delete env.TB_GIT_USERNAME;
  if (typeof token !== "string" || !/^[\x21-\x7e]{8,512}$/.test(token) || typeof username !== "string" || !USERNAME.test(username)) return null;
  return { token, username };
}

/** Replaces the token and `<user name>:<token>`, plain, URL- and base64-encoded, with [secret]. */
function redactor(credential) {
  const values = [credential.token, `${credential.username}:${credential.token}`];
  const needles = [...new Set(values.flatMap((value) => [value, encodeURIComponent(value), Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url")]))].sort(
    (a, b) => b.length - a.length,
  );
  return (text) => needles.reduce((result, needle) => result.split(needle).join("[secret]"), text);
}

const defaultWrite = (stream, text) => void process[stream].write(text);

/**
 * Runs git without a shell; stderr goes on to `write` line by line through `redact`. `detached` puts git and the
 * children it starts (pack-objects) in their own process group, so `killGroup` stops them all.
 */
function git(args, env, { write, redact = (text) => text, watch, detached = false }) {
  return new Promise((resolve) => {
    const child = spawn("git", args, { env, cwd: "/", stdio: ["ignore", "pipe", "pipe"], detached });
    let stdout = "";
    let stderr = "";
    let line = "";
    const stop = watch?.(child);
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout = (stdout + chunk).slice(-1024 * 1024)));
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-MAX_CAPTURE);
      const lines = (line + chunk).split("\n");
      line = lines.pop() ?? "";
      for (const item of lines) write("stderr", redact(item) + "\n");
    });
    const finish = (code) => {
      stop?.();
      if (line) write("stderr", redact(line) + "\n");
      line = "";
      resolve({ code, stdout, stderr });
    };
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
  });
}

/** Bytes under `root`, links counted as themselves and never followed. */
async function treeSize(root) {
  let total = 0;
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const path = join(root, entry.name);
    total += (await lstat(path).catch(() => null))?.size ?? 0;
    if (entry.isDirectory()) total += await treeSize(path);
  }
  return total;
}

/**
 * Git data size as shown to members: "1.5 GB" from 1 GiB on, else whole MB (1024 based, like the 2 GB limit).
 * Rounded down, so nothing under 1 GiB reads "1024 MB" and nothing under 2 GiB reads "2.0 GB".
 */
export function gitSize(bytes) {
  return bytes >= 1024 ** 3 ? `${(Math.floor((bytes * 10) / 1024 ** 3) / 10).toFixed(1)} GB` : `${Math.floor(bytes / 1024 ** 2)} MB`;
}

/** Real directories directly under `dir` and their files, links never followed; [] when `dir` is not a real directory. */
async function entries(dir) {
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return [];
  return (await readdir(dir, { withFileTypes: true }).catch(() => [])).map((entry) => ({ entry, path: join(dir, entry.name) }));
}

/**
 * Lock files and half-written packs (.tmp-*, tmp_*) a killed git left (one job at a time uses the git directory);
 * removes regular files only.
 */
async function clearLocks(gitDir) {
  const found = ["shallow.lock", "HEAD.lock", "config.lock", "packed-refs.lock"].map((name) => join(gitDir, name));
  const walk = async (dir) => {
    for (const { entry, path } of await entries(dir)) {
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".lock")) found.push(path);
    }
  };
  await walk(join(gitDir, "refs"));
  if ((await lstat(join(gitDir, "objects")).catch(() => null))?.isDirectory())
    for (const { entry, path } of await entries(join(gitDir, "objects", "pack")))
      if (entry.name.endsWith(".keep") || entry.name.startsWith(".tmp-") || entry.name.startsWith("tmp_")) found.push(path);
  for (const path of found) if ((await lstat(path).catch(() => null))?.isFile()) await unlink(path).catch(() => {});
}

/**
 * Drops what no ref reaches, with the base pinned as refs/test-bench/base first; no gc, maintenance or reflog expire.
 * Branch refs other than HEAD's branch and its refs/remotes/origin twin are deleted, so an old branch's objects go.
 * Returns null when done or the fixed reason for "Cleanup failed"; at `timeoutMs` the running git and its children
 * are killed.
 */
async function prune(gitDir, base, local, packing, io, timeoutMs) {
  let child = null;
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    if (child) killGroup(child);
  }, timeoutMs);
  const watch = (started) => {
    child = started;
    if (late) killGroup(started);
    return () => (child = null);
  };
  const options = { ...io, watch, detached: true };
  const run = (args, env = local) => git(args, env, options);
  const exited = (code) => (code === null ? "git was stopped" : `git exited with code ${code}`);
  try {
    // No --includes: an include.path key is refused, never followed.
    const listed = await run(["config", "--file", join(gitDir, "config"), "--name-only", "--list"]);
    if (late) return "took too long";
    if (listed.code !== 0 || listed.stdout.split("\n").some((key) => key && !PRUNE_KEYS.has(key.toLowerCase()))) return "unexpected git settings";
    const from = await resolveBase(base, local, options);
    if (late) return "took too long";
    const pinned = await run(from ? ["update-ref", "refs/test-bench/base", from] : ["update-ref", "-d", "refs/test-bench/base"]);
    if (late) return "took too long";
    if (pinned.code !== 0) return "the last good commit could not be kept";
    const head = await run(["symbolic-ref", "-q", "HEAD"]);
    if (late) return "took too long";
    if (head.code !== 0) return exited(head.code);
    const branch = head.stdout.trim();
    const keep = new Set([branch, "refs/remotes/origin/" + branch.slice("refs/heads/".length)]);
    const refs = await run(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]);
    if (late) return "took too long";
    if (refs.code !== 0) return exited(refs.code);
    for (const ref of refs.stdout.split("\n")) {
      if (!ref || keep.has(ref)) continue;
      // --no-deref: a symbolic ref goes itself, never the branch it points at.
      const deleted = await run(["update-ref", "--no-deref", "-d", ref]);
      if (late) return "took too long";
      if (deleted.code !== 0) return exited(deleted.code);
    }
    for (const [args, env] of [
      [["repack", "-a", "-d", "-q"], packing],
      [["prune", "--expire=now"], local],
    ]) {
      const done = await run(args, env);
      if (late) return "took too long";
      if (done.code !== 0) return exited(done.code);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** SIGKILL to the process group of a `detached` git; the child alone when the group is gone or never started. */
function killGroup(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

const absolute = (path) => typeof path === "string" && isAbsolute(path) && normalize(path) === path && path !== "/";
const validBase = (base) => base === "" || BASE.test(base);

/** The full id of `base` when it names a commit in the git directory, else null (unknown, ambiguous or ""). */
async function resolveBase(base, env, io) {
  if (!base) return null;
  const found = await git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], env, io);
  const id = found.stdout.trim();
  return found.code === 0 && /^[0-9a-f]{40,64}$/.test(id) ? id : null;
}

/**
 * fetch <gitDir> <url> <branch> <base>: the credential comes from `env` (run.env) and goes only to the two git children
 * that talk to the host, as a header scoped to it. `testEnv` is for tests only (a CA for the local server); main
 * never passes it.
 */
export async function fetchCommand(args, env = process.env, options = {}) {
  const { write = defaultWrite, testEnv = {}, maxBytes = MAX_GIT_BYTES, intervalMs = 2000, pruneBytes = PRUNE_BYTES, pruneTimeoutMs = PRUNE_TIMEOUT_MS } = options;
  const credential = takeCredential(env);
  const [gitDir, url, branch, base] = args;
  if (!credential || args.length !== 4 || !absolute(gitDir) || !validUrl(url) || (branch !== "" && !validBranch(branch)) || !validBase(base)) return 19;
  const redact = redactor(credential);
  const header = "Authorization: Basic " + Buffer.from(`${credential.username}:${credential.token}`).toString("base64");
  const local = { ...testEnv, ...gitEnv(env, { GIT_DIR: gitDir }) };
  const network = { ...testEnv, ...gitEnv(env, { GIT_DIR: gitDir }, [[`http.${new URL(url).origin}/.extraHeader`, header]]) };
  const io = { write, redact };

  if (!(await lstat(join(gitDir, "HEAD")).catch(() => null))) {
    if ((await git(["init", "--bare", "--quiet", "--template="], local, io)).code !== 0) return 19;
  }
  await clearLocks(gitDir);
  const before = await treeSize(gitDir);
  if (before > pruneBytes) {
    // `local` has no credential header; takeCredential already removed TB_GIT_* from `env`.
    const packing = { ...testEnv, ...gitEnv(env, { GIT_DIR: gitDir }, [
      ["repack.writeBitmaps", "false"],
      // Bounded memory and CPU in the job container.
      ["pack.threads", "1"],
      ["pack.windowMemory", "256m"],
      ["core.bigFileThreshold", "64m"],
    ]) };
    const reason = await prune(gitDir, base, local, packing, io, pruneTimeoutMs);
    const after = await treeSize(gitDir);
    if (reason) write("stdout", `Cleanup failed: ${reason}\n`);
    else {
      write("stdout", `Cleaned up git data: ${gitSize(before)} to ${gitSize(after)}\n`);
      write("stdout", `${PRUNED} ${JSON.stringify({ before, after })}\n`);
    }
    if (after > maxBytes) return 14;
  }
  let name = branch;
  if (name) {
    const listed = await git(["ls-remote", "--heads", "--", url, "refs/heads/" + name], network, io);
    if (listed.code !== 0) return failure(listed.stderr);
    if (!hasBranch(listed.stdout, name)) return 12;
  } else {
    const listed = await git(["ls-remote", "--symref", "--", url, "HEAD"], network, io);
    if (listed.code !== 0) return failure(listed.stderr);
    name = defaultBranch(listed.stdout);
    if (!name) return 12;
    if (!validBranch(name)) return 19;
  }

  let tooLarge = false;
  const watch = (child) => {
    const timer = setInterval(() => {
      void treeSize(gitDir).then((size) => {
        if (size > maxBytes && !tooLarge) {
          tooLarge = true;
          child.kill("SIGKILL");
        }
      });
    }, intervalMs);
    return () => clearInterval(timer);
  };
  const fetched = await git(["fetch", "--depth", "1", "--no-tags", "--no-recurse-submodules", "--", url, `+refs/heads/${name}:refs/remotes/origin/${name}`], network, {
    ...io,
    watch,
  });
  if (tooLarge) return 14;
  if (fetched.code !== 0) return failure(fetched.stderr);

  for (const step of [
    ["update-ref", "refs/heads/" + name, "refs/remotes/origin/" + name],
    ["symbolic-ref", "HEAD", "refs/heads/" + name],
    ["config", "remote.origin.url", url],
  ])
    if ((await git(step, local, io)).code !== 0) return 19;
  const head = await git(["rev-parse", "--verify", "HEAD^{commit}"], local, io);
  const commit = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) return 19;
  // Without a known base nothing says the lockfile stayed: the install runs.
  const from = await resolveBase(base, local, io);
  const lockfileChanged = !from || (await git(["diff-tree", "--quiet", from, commit, "--", ...LOCKFILES], local, io)).code !== 0;
  write("stdout", `${RESULT} ${JSON.stringify({ branch: name, commit, lockfileChanged })}\n`);
  return 0;
}

/**
 * checkout <gitDir> <repo> <clean> <base>: HEAD's files into the checkout with an index in /tmp; no token exists here.
 * With a known base its tree is loaded into the index first, so files it tracked and HEAD does not are removed and
 * untracked files stay (docs/adr/0008); without one HEAD's files are written and nothing is removed.
 */
export async function checkoutCommand(args, env = process.env, options = {}) {
  const { write = defaultWrite } = options;
  const [gitDir, repo, clean, base] = args;
  if (args.length !== 4 || !absolute(gitDir) || !absolute(repo) || (clean !== "0" && clean !== "1") || !validBase(base)) return 20;
  const scratch = mkdtempSync(join(tmpdir(), "tb-index-"));
  try {
    const local = gitEnv(env, { GIT_DIR: gitDir, GIT_WORK_TREE: repo, GIT_INDEX_FILE: join(scratch, "index") });
    const from = await resolveBase(base, local, { write });
    if (from && (await git(["read-tree", from], local, { write })).code !== 0) return 20;
    if ((await git(["read-tree", "--reset", "-u", "HEAD"], local, { write })).code !== 0) return 20;
    // Untracked files a run left behind go; ignored ones (node_modules) stay.
    if (clean === "1" && (await git(["clean", "-f", "-d"], local, { write })).code !== 0) return 20;
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** adopt <repo> <url>: rewrites only remote.origin.url of a hand clone's own config file; runs nothing of it. */
export async function adoptCommand(args, env = process.env, options = {}) {
  const { write = defaultWrite } = options;
  const [repo, url] = args;
  if (args.length !== 2 || !absolute(repo) || !validUrl(url)) return 19;
  const dir = join(repo, ".git");
  const file = join(dir, "config");
  // A link would make git write wherever it points.
  if (!(await lstat(dir).catch(() => null))?.isDirectory() || !(await lstat(file).catch(() => null))?.isFile()) return 19;
  const local = gitEnv(env, { GIT_CEILING_DIRECTORIES: "/" });
  return (await git(["config", "--file", file, "remote.origin.url", url], local, { write })).code === 0 ? 0 : 19;
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const commands = { fetch: fetchCommand, checkout: checkoutCommand, adopt: adoptCommand };
  const failed = command === "checkout" ? 20 : 19;
  process.exitCode = Object.hasOwn(commands, command) ? await commands[command](args).catch(() => failed) : failed;
}
