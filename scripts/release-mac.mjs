// One command for the PM's Mac: `pnpm release [X.Y.Z or X.Y.Z-rc.N] [--rc] [--minor|--major] [--yes] [--local]`
// (deploy/README.md section 9; `pnpm release:mac` is the same command). It builds the dmg on this Mac and publishes it
// with the gh login (ADR 0083); GitHub Actions only builds a copy for comparison and publishes nothing.
//   no flag  first checks, changing nothing: Apple silicon, the tools, the gh login (hakienit, push right on both
//            repositories), a green ci run of origin/main, scripts/ equal to origin/main's, no release or tag of the version
//            in the releases repository. Then, on one temporary worktree of origin/main: bumps the version and CHANGELOG.md,
//            runs the coupling guard with the private denylist, commits, tags, builds the dmg, mounts it read-only to check
//            the version, label, arm64 and the ad-hoc signature, checks that the tree is still the release commit,
//            assembles, asks once, pushes the commit to main and the tag in one atomic, non-forced push, proves that origin
//            holds them, and only then reads the token of the gh login into memory and publishes with release-publish.mjs
//            (its requests are the only HTTP of this command). Answering n is the rehearsal: everything has run, nothing is
//            pushed or published. It never pushes the local main.
//   --local <version>  builds the dmg of an existing tag and copies it to ~/Downloads (no token, no upload)
//   --local with no version  for hand checks before any tag (ADR 0078): builds the origin/main commit at the version in its
//            apps/desktop/package.json, writes the dmg and SHA256SUMS to ~/Downloads/test-bench-<version>-<commit 7>/ and
//            prints the commit and the SHA-256. No version check, no prompt, no upload; it never touches the
//            quarantine mark of any file.
// Everything runs from fresh detached worktrees under the OS temp folder, so the PM's own checkout (dirty, on another branch)
// is never read or changed; they are removed at the end, also on failure or a signal. Node built-ins only (plus the helpers
// of the sibling scripts, which use built-ins too), so it runs before any `pnpm install`. A local build has no release source,
// so the app it makes does not check for updates. The children get no token-like variable (see cleanEnv).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { installerFileName } from "./desktop-package.mjs";
import { bumpVersion, formatSums, parseSums } from "./desktop-release.mjs";
import { checkReleaseList, hasTagRef, REPO as RELEASES, run as publishRun } from "./release-publish.mjs";

const VERSION = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;
const USAGE = "Usage: pnpm release [X.Y.Z or X.Y.Z-rc.N] [--rc] [--minor | --major] [--yes] [--local]";
const MAIN = "refs/remotes/origin/main";
const ORIGIN = /^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)hakienit\/test-bench(\.git)?$/;
const SOURCE_REPO = "hakienit/test-bench";
const LOGIN = "hakienit";
export const RELEASE_SOURCE = "https://api.github.com/repos/hakienit/test-bench-releases";
const BUMPED = ["apps/desktop/package.json", "apps/server/src/main.ts", "CHANGELOG.md"];

export function parseRelease(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      local: { type: "boolean" }, rc: { type: "boolean" }, minor: { type: "boolean" }, major: { type: "boolean" },
      yes: { type: "boolean" },
    },
  });
  const [version, ...rest] = positionals;
  if (rest.length > 0) throw new Error(USAGE);
  if (version && !VERSION.test(version)) throw new Error(`Not a version: ${version} (expected X.Y.Z or X.Y.Z-rc.N, without the v). ${USAGE}`);
  if (version && (values.rc || values.minor || values.major)) throw new Error(`A version and --rc, --minor or --major do not go together. ${USAGE}`);
  if (values.minor && values.major) throw new Error(`--minor and --major do not go together. ${USAGE}`);
  if (values.local && !version && (values.rc || values.minor || values.major)) throw new Error(`--local with no version builds origin/main and does not go with --rc, --minor or --major. ${USAGE}`);
  return {
    version, tag: version && `v${version}`, local: Boolean(values.local), rc: Boolean(values.rc), minor: Boolean(values.minor),
    major: Boolean(values.major), yes: Boolean(values.yes),
  };
}

export function checkPlatform(platform) {
  if (platform !== "darwin-arm64") throw new Error(`This builds the Mac installer and runs only on an Apple silicon Mac (this is ${platform}).`);
}

// The tools a release needs, checked in this order before anything changes.
export const TOOLS = [
  ["gh", "gh not found; install the GitHub CLI (brew install gh), then run gh auth login as hakienit."],
  ["pnpm", "pnpm not found; run `corepack enable` once, then run this again."],
  ["hdiutil", "hdiutil not found; it is part of macOS, so check that /usr/bin is on PATH."],
  ["codesign", "codesign not found; it is part of macOS, so check that /usr/bin is on PATH."],
  ["plutil", "plutil not found; it is part of macOS, so check that /usr/bin is on PATH."],
  ["lipo", "lipo not found; install the Xcode Command Line Tools with xcode-select --install."],
];

// null when the newest ci run of the commit passed; else what stops the release: missing, its status or its conclusion.
export function ciState(json) {
  const latest = json?.workflow_runs?.[0];
  if (!latest) return "missing";
  if (latest.status !== "completed") return String(latest.status);
  return latest.conclusion === "success" ? null : String(latest.conclusion);
}

// The shas origin reports for its main and for the commit the tag points to (`^{}`, the peeled annotated tag).
export function remoteHolds({ lsRemote, tag }) {
  const lines = (lsRemote ?? "").split("\n").map((line) => line.trim().split(/\s+/));
  const sha = (ref) => lines.find(([, name]) => name === ref)?.[0];
  return { main: sha("refs/heads/main"), peeled: sha(`refs/tags/${tag}^{}`) };
}

export const formatSize = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

// Mounts the built dmg read-only (no Finder window, no auto-open) and checks what the release must be: the version and
// label in Info.plist, an arm64 executable and the ad-hoc signature. The dmg is always detached, and the mount point is
// removed only when empty (never recursively: it may still be a volume).
export async function selfCheck({ dmg, version, label, exec, makeDir, env }) {
  const options = { env, what: "Self-check", quiet: true };
  const mnt = makeDir();
  try {
    await exec("hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mnt, dmg], options);
    const apps = readdirSync(mnt).filter((entry) => entry.endsWith(".app"));
    if (apps.length !== 1) throw new Error("The built dmg holds no app; nothing was pushed.");
    const app = join(mnt, apps[0]);
    const read = async (key) => {
      try {
        return (await exec("plutil", ["-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")], options)).trim();
      } catch {
        return "none";
      }
    };
    const [short, labelRead] = [await read("CFBundleShortVersionString"), await read("TestBenchVersionLabel")];
    if (short !== version || labelRead !== label) {
      throw new Error(`The built app says ${short} and ${labelRead}; expected ${version} and ${label}; nothing was pushed.`);
    }
    const executable = await read("CFBundleExecutable");
    const arch = executable === "none" ? "none" : (await exec("lipo", ["-archs", join(app, "Contents", "MacOS", executable)], options)).trim();
    let signature;
    try {
      signature = /^Signature=adhoc$/m.test(await exec("codesign", ["-dv", app], options)) ? "adhoc" : "signed";
    } catch {
      signature = "unsigned";
    }
    if (arch !== "arm64" || signature !== "adhoc") throw new Error(`The built app is ${arch}, ${signature}; expected arm64, adhoc; nothing was pushed.`);
  } finally {
    try {
      await exec("hdiutil", ["detach", mnt], options);
    } catch {
      try {
        await exec("hdiutil", ["detach", "-force", mnt], options);
      } catch {
        // still mounted: the rmdir below fails too and the folder stays; `hdiutil detach` by hand
      }
    }
    try {
      rmdirSync(mnt);
    } catch {
      // not empty or still a volume
    }
  }
}

const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const dotted = (line) => line.join(".");

// The v* tags (finals and rcs) as lines [X, Y, Z]: the newest line, its tag name, the finals and the highest rc per line.
export function parseTags(tags) {
  const finals = [];
  const rcs = new Map();
  const all = [];
  for (const tag of tags) {
    const match = /^v(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(tag);
    if (!match) continue;
    const line = match.slice(1, 4).map(Number);
    const n = match[4] === undefined ? Infinity : Number(match[4]);
    all.push({ tag, line, n });
    if (n === Infinity) finals.push(line);
    else rcs.set(dotted(line), Math.max(rcs.get(dotted(line)) ?? 0, n));
  }
  all.sort((a, b) => compare(a.line, b.line) || a.n - b.n);
  finals.sort(compare);
  return { finals, rcs, newest: all.at(-1)?.line ?? null, newestTag: all.at(-1)?.tag ?? null };
}

// Which version `pnpm release` means without an argument. `tags` are the v* tags reachable from origin/main.
//   plain  newest line has rc tags and no final: finalize it; otherwise the next patch
//   --rc   newest line has rc tags and no final: the next rc of it; otherwise the next patch as rc.1
//   --minor, --major  from the newest line (the version on main when there is no tag), always rc.1 with --rc
export function nextVersion({ tags, mainVersion, rc = false, minor = false, major = false }) {
  const { finals, rcs, newest } = parseTags(tags);
  if (!newest && !/^\d+\.\d+\.\d+$/.test(mainVersion ?? "")) throw new Error("No release tag yet and no version in apps/desktop/package.json on origin/main.");
  const base = newest ?? mainVersion.split(".").map(Number);
  const open = newest && rcs.has(dotted(newest)) && !finals.some((line) => compare(line, newest) === 0);
  let line = base;
  let n = 1;
  if (major) line = [base[0] + 1, 0, 0];
  else if (minor) line = [base[0], base[1] + 1, 0];
  else if (newest && !open) line = [base[0], base[1], base[2] + 1];
  else if (open && rc) n = rcs.get(dotted(newest)) + 1;
  return rc ? `${dotted(line)}-rc.${n}` : dotted(line);
}

// An explicit version must be higher than every released one; an rc may sit on its own, not yet released, line.
export function checkExplicit({ version, tags }) {
  const { finals } = parseTags(tags);
  const line = version.split("-")[0].split(".").map(Number);
  const top = finals.at(-1);
  if (top && compare(line, top) <= 0) throw new Error(`${version} is not higher than the released v${dotted(top)}; pick a higher version.`);
}

// The Conventional Commit subjects for a new CHANGELOG section; the release commits themselves are left out.
export function releaseSubjects(log) {
  return log.split("\n").map((line) => line.trim())
    .filter((line) => /^[a-z]+(\([^)]+\))?!?: \S/.test(line) && !line.startsWith("chore(release):"));
}

// What the children see: no token-like variable (any name with TOKEN, SECRET, PASSWORD or PASSPHRASE), nothing of gh or
// GitHub (GH_*, GITHUB_*), no npm_* of the `pnpm run` that started us (they describe the PM's checkout), except npm_execpath,
// which the build uses to find the same pnpm.
export function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/(TOKEN|SECRET|PASSWORD|PASSPHRASE)/i.test(key) && !/^(GH|GITHUB)_/i.test(key) && key !== "INIT_CWD"
    && (!key.toLowerCase().startsWith("npm_") || key === "npm_execpath")));
}

// The steps inside the worktree; a release and the origin/main build skip "Version check" (no tag yet when they build).
// `source` may be undefined: then the app is built with no release source (no update check).
export function steps({ tag, version, source }) {
  return [
    { what: "Version check", args: ["scripts/desktop-release.mjs", "check", "--tag", tag] },
    { what: "Install", pnpm: ["install", "--frozen-lockfile", "--ignore-scripts"] },
    { what: "Build", args: ["scripts/desktop-package.mjs", "--installer", "--target", "darwin-arm64", "--label", version, ...(source === undefined ? [] : ["--release-source", source])] },
  ];
}

export const tailLines = (text, count = 10) => text.trimEnd().split("\n").slice(-count).join("\n");

// Children still running. Each one leads its own process group (macOS), so a signal stops pnpm and everything it started.
const running = new Set();
export function stopChildren() {
  for (const child of running) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
}

// Streams the child's output live and keeps the last 4000 characters for the failure message.
export function exec(command, args, { cwd, env, what, quiet = false }) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    running.add(child);
    let out = "";
    for (const [stream, sink] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.on("data", (chunk) => {
        if (!quiet) sink.write(chunk);
        out = (out + chunk).slice(-4000);
      });
    }
    child.on("error", (error) => {
      running.delete(child);
      reject(new Error(`${what}: cannot start ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      running.delete(child);
      if (code === 0) resolveDone(out);
      else reject(new Error(`${what} failed (${code === null ? "killed" : `exit ${code}`}). Last lines:\n${tailLines(out)}`));
    });
  });
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// stdout trimmed, or null when git fails (its own message goes to the terminal). No token in its environment.
function runGit(args, cwd = ROOT) {
  const result = spawnSync("git", args, { cwd, env: cleanEnv(process.env), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.error) throw new Error(`Cannot run git: ${result.error.message}`);
  return result.status === 0 ? result.stdout.trim() : null;
}

// What the build, guard and self-check children see: cleanEnv without the SSH agent, which only git needs for the push.
export function buildEnv(env) {
  const { SSH_AUTH_SOCK: _agent, ...rest } = cleanEnv(env);
  return rest;
}

// The URL is never printed: it may carry credentials. The push URLs count too: a stale pushurl or a pushInsteadOf
// rewrite would send the push elsewhere (`--push` applies both; the fetch URL is the answer when none is set).
function checkOrigin(git) {
  const refuse = () => { throw new Error("origin is not github.com/hakienit/test-bench; nothing was pushed."); };
  if (!ORIGIN.test(git(["remote", "get-url", "origin"]) ?? "")) refuse();
  if (!(git(["remote", "get-url", "--push", "--all", "origin"]) ?? "").split("\n").every((url) => ORIGIN.test(url))) refuse();
}

// gh with the PM's own environment (a GH_TOKEN of the shell applies). Its stderr is dropped and its stdout is never logged
// or put in a message; a gh that cannot start answers 127.
function runGh(args, env) {
  const result = spawnSync("gh", args, { cwd: ROOT, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  return { status: result.error ? 127 : (result.status ?? 1), stdout: result.stdout ?? "" };
}

// An executable file of that name in a folder of PATH.
function onPath(tool, env) {
  return (env.PATH ?? "").split(delimiter).filter(Boolean).some((folder) => {
    try {
      accessSync(join(folder, tool), constants.X_OK);
      return statSync(join(folder, tool)).isFile();
    } catch {
      return false;
    }
  });
}

// One read-only `gh api` call, its stdout trimmed; `valid` checks a JSON answer when given. The path is named without its query.
function ghApi(gh, path, { jq, valid } = {}) {
  const { status, stdout } = gh(["api", path, ...(jq ? ["--jq", jq] : [])]);
  const failed = (why) => new Error(`gh api ${path.split("?")[0]} failed (${why}); check the network and gh auth status; nothing was changed.`);
  if (status !== 0) throw failed(`exit ${status}`);
  if (!valid) return stdout.trim();
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw failed("no JSON answer");
  }
  if (!valid(data)) throw failed("unexpected answer");
  return data;
}

// One answer line from the terminal; the caller decides what it means (anything but y or yes is no). End of input is an empty answer.
async function confirm(question) {
  if (!process.stdin.isTTY) throw new Error("No terminal to confirm on; pass --yes to run without asking.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl-C reaches readline, not the process: pass it on so the signal handlers clean up.
  rl.on("SIGINT", () => process.emit("SIGINT"));
  try {
    return await Promise.race([rl.question(question), new Promise((done) => rl.once("close", () => done("")))]);
  } finally {
    rl.close();
  }
}

// The private name list of the PM's checkout, as text for the guard's TEST_BENCH_DENYLIST; "" when there is none.
function readDenylist() {
  try {
    return readFileSync(join(ROOT, "private", "denylist.txt"), "utf8");
  } catch {
    return "";
  }
}

// The seam for tests: platform, environment, git, gh, the tool lookup, children, folders, the prompt, the clock, fetch and sleep
// (passed to release-publish.mjs only) and the log are injected.
export async function run(argv, deps = {}) {
  const ctx = {
    env: process.env, platform: `${process.platform}-${process.arch}`, git: runGit, exec, confirm, denylist: readDenylist,
    now: () => new Date(), log: console.log, home: homedir(), makeDir: () => mkdtempSync(join(tmpdir(), "test-bench-release-")),
    fetch: globalThis.fetch, ...deps,
  };
  ctx.gh ??= (args) => runGh(args, ctx.env);
  ctx.has ??= (tool) => onPath(tool, ctx.env);
  const opts = parseRelease(argv);
  const env = buildEnv(ctx.env);
  checkPlatform(ctx.platform);
  if (opts.local) {
    try {
      await ctx.exec("pnpm", ["--version"], { env, what: "pnpm", quiet: true });
    } catch {
      throw new Error("pnpm not found; run `corepack enable` once, then run this again.");
    }
  } else {
    for (const [tool, message] of TOOLS) if (!ctx.has(tool)) throw new Error(message);
    checkOrigin(ctx.git);
    if (ctx.gh(["auth", "status", "--hostname", "github.com"]).status !== 0) throw new Error(`gh is not logged in; run gh auth login as ${LOGIN}.`);
    const login = ghApi(ctx.gh, "user", { jq: ".login" });
    if (login !== LOGIN) throw new Error(`gh is logged in as ${login}, not ${LOGIN}; run gh auth switch -u ${LOGIN}.`);
    for (const repo of [SOURCE_REPO, RELEASES]) {
      if (ghApi(ctx.gh, `repos/${repo}`, { jq: ".permissions.push" }) !== "true") throw new Error(`The gh login ${login} cannot push to ${repo}; nothing was changed.`);
    }
  }
  if (ctx.git(["fetch", "--tags", "origin"]) === null) throw new Error("Cannot fetch tags from origin (see the git message above).");
  const mainCommit = ctx.git(["rev-parse", "--verify", "--quiet", `${MAIN}^{commit}`]);
  if (!mainCommit) throw new Error("Cannot find origin/main after the fetch; is the default branch named main?");

  const made = new Set(); // worktree folders
  let localTag = null; // a tag made here and not pushed yet
  let left = null; // after the push: what a stop leaves on GitHub
  const drop = (dir) => {
    ctx.git(["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    made.delete(dir);
  };
  const cleanup = () => {
    for (const dir of [...made]) drop(dir);
    ctx.git(["worktree", "prune"]);
    if (localTag) ctx.git(["tag", "-d", localTag]);
    localTag = null;
  };
  const tree = async (ref, fn) => {
    const dir = ctx.makeDir();
    made.add(dir);
    try {
      if (ctx.git(["worktree", "add", "--detach", dir, ref]) === null) throw new Error(`Cannot create a worktree of ${ref}.`);
      return await fn(dir);
    } finally {
      drop(dir);
    }
  };
  const onSignals = { SIGINT: 130, SIGHUP: 129, SIGTERM: 143 };
  const handlers = Object.entries(onSignals).map(([signal, code]) => [signal, () => {
    stopChildren();
    if (left) ctx.log(`Stopped after the push. ${left()}`);
    cleanup();
    process.exit(code);
  }]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    if (!opts.local) await release({ ctx, opts, env, tree, mainCommit, setTag: (tag) => { localTag = tag; }, setLeft: (note) => { left = note; } });
    else await local({ ctx, opts, env, tree, mainCommit });
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    cleanup();
  }
}

async function local({ ctx, opts, env, tree, mainCommit }) {
  const fromMain = !opts.version; // hand checks: build origin/main, no tag (ADR 0078)
  let version = opts.version;
  let tag;
  let tagCommit;
  if (fromMain) {
    const package_ = ctx.git(["show", `${MAIN}:apps/desktop/package.json`]);
    version = package_ ? JSON.parse(package_).version : undefined;
    // The folder name is built from these two only, so nothing in it can leave ~/Downloads.
    if (!VERSION.test(version ?? "")) throw new Error("No valid version (X.Y.Z) in apps/desktop/package.json on origin/main.");
    if (!/^[0-9a-f]{40}$/.test(mainCommit)) throw new Error("origin/main is not a full commit hash.");
  } else {
    tag = `v${version}`;
    tagCommit = ctx.git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  }
  // No release source: a local build does not configure the app's update check.
  const source = undefined;
  ctx.log("Notice: building with no release source, so the update check is not configured.");
  if (fromMain) await buildMain({ ctx, env, tree, version, commit: mainCommit, source });
  else await buildLocal({ ctx, env, tree, tag, version, tagCommit, source });
}

// After the gh checks: ci and scripts/ checks, the version, the releases repository checks, then on one worktree of origin/main:
// bump, guard, commit, tag, build, self-check, assemble, ask, push main and the tag atomically, prove the push, publish (ADR 0083).
async function release({ ctx, opts, env, tree, mainCommit, setTag, setLeft }) {
  const runsPath = `repos/${SOURCE_REPO}/actions/workflows/ci.yml/runs?head_sha=${mainCommit}&branch=main&event=push&per_page=1`;
  const ci = ciState(ghApi(ctx.gh, runsPath, { valid: (data) => typeof data === "object" && data !== null }));
  if (ci !== null) throw new Error(`ci has not passed on origin/main ${mainCommit.slice(0, 7)} (${ci}); nothing was changed.`);
  // The code that runs is the reviewed code: scripts/ here (tracked changes, staged or not, and untracked files) is origin/main's,
  // and no file there is hidden from the diff by assume-unchanged (lowercase tag in ls-files -v) or skip-worktree (S).
  const hidden = (ctx.git(["ls-files", "-v", "--", "scripts/"]) ?? "x").split("\n").some((line) => /^[a-zS]/.test(line));
  if (ctx.git(["diff", "--name-only", MAIN, "--", "scripts/"]) !== "" || ctx.git(["ls-files", "--others", "--exclude-standard", "--", "scripts/"]) !== "" || hidden) {
    throw new Error("scripts/ in this checkout differs from origin/main; run git pull and try again; nothing was changed.");
  }

  const tags = (ctx.git(["tag", "--merged", MAIN, "--list", "v[0-9]*"]) ?? "").split("\n").filter(Boolean);
  const package_ = ctx.git(["show", `${MAIN}:apps/desktop/package.json`]);
  const version = opts.version ?? nextVersion({ tags, mainVersion: package_ ? JSON.parse(package_).version : undefined, ...opts });
  const tag = `v${version}`;
  if (ctx.git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`])) throw new Error(`Tag ${tag} already exists; pick another version.`);
  if (opts.version) checkExplicit({ version, tags });
  ctx.log(`Newest release tag on main: ${parseTags(tags).newestTag ?? "none"}`);
  ctx.log(`Release ${version} (tag ${tag}).`);
  const list = ghApi(ctx.gh, `repos/${RELEASES}/releases?per_page=100`, { valid: Array.isArray });
  checkReleaseList({ list, tag, suffix: ` Release ${tag} was not published.` });
  if (hasTagRef(ghApi(ctx.gh, `repos/${RELEASES}/git/matching-refs/tags/${tag}`, { valid: Array.isArray }), tag)) {
    throw new Error(`tag ${tag} already exists in ${RELEASES}; nothing was changed`);
  }

  // One worktree to the end: what is built, checked, assembled and published is the release commit, never the PM's checkout.
  await tree(mainCommit, async (dir) => {
    const read = (path) => readFileSync(join(dir, path), "utf8");
    const previous = parseTags(tags).newestTag;
    const subjects = releaseSubjects(ctx.git(["log", "--no-merges", "--format=%s", previous ? `${previous}..${mainCommit}` : mainCommit]) ?? "");
    const bumped = bumpVersion({
      tag, desktopJson: read(BUMPED[0]), mainTs: read(BUMPED[1]), changelog: read(BUMPED[2]), date: ctx.now().toISOString().slice(0, 10), subjects,
    });
    let commit = mainCommit; // already at the version (a run again after a failure past the push): no second commit
    if (bumped.changed) {
      for (const [path, text] of [[BUMPED[0], bumped.desktopJson], [BUMPED[1], bumped.mainTs], [BUMPED[2], bumped.changelog]]) writeFileSync(join(dir, path), text);
      // The commit subjects land in a tracked file and the guard is the only full name check, so it runs here with the private list.
      // The hooks do not run in this worktree (no node_modules); CI checks the pushed commit.
      const denylist = ctx.denylist();
      if (!denylist) ctx.log("Notice: no private denylist found; the coupling guard runs its generic checks only.");
      await ctx.exec(process.execPath, ["scripts/coupling-guard.mjs"], { cwd: dir, env: denylist ? { ...env, TEST_BENCH_DENYLIST: denylist } : env, what: "Coupling guard" });
      ctx.log(`Setting version ${version} on main (${BUMPED.join(", ")}).`);
      if (ctx.git(["commit", "--no-verify", "-m", `chore(release): ${tag}`, "--", ...BUMPED], dir) === null) {
        throw new Error("Cannot commit the version bump (see the git message above); nothing was pushed.");
      }
      commit = ctx.git(["rev-parse", "HEAD"], dir);
    }
    if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error("Cannot read the release commit; nothing was pushed.");
    if (ctx.git(["tag", "-a", tag, "-m", tag, commit]) === null) throw new Error(`Cannot create the tag ${tag} (see the git message above); nothing was pushed.`);
    setTag(tag); // removed again on every way out until the push succeeds
    const short = commit.slice(0, 7);

    for (const step of steps({ version, source: RELEASE_SOURCE }).filter((step) => step.what !== "Version check")) {
      const [command, args] = step.pnpm ? ["pnpm", step.pnpm] : [process.execPath, step.args];
      await ctx.exec(command, args, { cwd: dir, env, what: step.what });
    }
    const name = installerFileName("darwin-arm64", version);
    await selfCheck({ dmg: join(dir, "apps", "desktop", "dist", "app", name), version: version.split("-")[0], label: version, exec: ctx.exec, makeDir: ctx.makeDir, env });
    if (ctx.git(["rev-parse", "HEAD"], dir) !== commit || ctx.git(["status", "--porcelain", "--untracked-files=no"], dir) !== "") {
      throw new Error(`The build tree is not the release commit ${short}; nothing was pushed.`);
    }
    const out = join(dir, "release");
    await publishRun(["assemble", "--tag", tag, "--out", out, "--commit", commit], { root: dir, log: ctx.log });
    const size = formatSize(statSync(join(out, name)).size);
    const [{ sha256 }] = parseSums(readFileSync(join(out, "SHA256SUMS"), "utf8"));

    if (!opts.yes) {
      const answer = (await ctx.confirm(`Push ${short} to main and the tag ${tag} to origin, then publish ${name} (${size}, SHA-256 ${sha256}) to ${RELEASES}? [y/N] `)).trim();
      if (!/^y(es)?$/i.test(answer)) throw new Error("Cancelled; nothing was pushed or published.");
    }
    checkOrigin(ctx.git); // again: the build ran for minutes, and the remote must still be the one checked first
    if (ctx.git(["push", "--atomic", "--no-verify", "origin", `${commit}:refs/heads/main`, `refs/tags/${tag}`]) === null) {
      throw new Error("The push was refused (origin/main may have moved); nothing was pushed or published. Run pnpm release again.");
    }
    setTag(null);
    const progress = {};
    const leftNote = () => `Left: the tag ${tag} and commit ${short} on ${SOURCE_REPO}`
      + (progress.installCommit ? `, install.sh committed as ${progress.installCommit.slice(0, 7)} to ${RELEASES} main` : "")
      + (progress.draft ? `, a draft of ${tag} in ${RELEASES}` : "")
      + `. Delete the draft and the tag, then run pnpm release ${version} again; see deploy/README.md section 9, "Delete a bad release".`;
    setLeft(leftNote);
    ctx.log(`Pushed ${tag} (${short}) and main.`);
    // The third pattern makes the peeled line of the annotated tag appear whatever the pattern rules are.
    const held = remoteHolds({ lsRemote: ctx.git(["ls-remote", "origin", "refs/heads/main", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]), tag });
    const onMain = () => held.main === commit
      || (ctx.git(["fetch", "origin", "main"]) !== null && ctx.git(["merge-base", "--is-ancestor", commit, MAIN]) !== null);
    if (held.peeled !== commit || !onMain()) throw new Error(`origin does not hold ${short} as ${tag}; nothing was published. ${leftNote()}`);

    // The token is read here, once, after every build step; it stays in memory and release-publish.mjs redacts it.
    try {
      const { status, stdout } = ctx.gh(["auth", "token", "--hostname", "github.com"]);
      const token = status === 0 ? stdout.trim() : "";
      if (!token) throw new Error("gh auth token gave no token; run gh auth status.");
      await publishRun(["publish", "--tag", tag, "--dir", out], { root: dir, token, fetch: ctx.fetch, sleep: ctx.sleep, log: ctx.log, progress });
    } catch (error) {
      throw new Error(`${error?.message ?? error} ${leftNote()}`);
    }
  });
}

async function buildLocal({ ctx, env, tree, tag, version, tagCommit, source }) {
  if (!tagCommit) throw new Error(`Tag ${tag} does not exist; --local builds an existing tag.`);
  await tree(tag, async (dir) => {
    ctx.log(`Building ${tag} in ${dir} (your checkout is not touched).`);
    for (const step of steps({ tag, version, source })) {
      const [command, args] = step.pnpm ? ["pnpm", step.pnpm] : [process.execPath, step.args];
      await ctx.exec(command, args, { cwd: dir, env, what: step.what });
    }
    const name = installerFileName("darwin-arm64", version);
    const target = join(ctx.home, "Downloads", name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(dir, "apps", "desktop", "dist", "app", name), target);
    ctx.log(`Local build, not uploaded: ${target}`);
    ctx.log(`SHA-256: ${createHash("sha256").update(readFileSync(target)).digest("hex")}`);
  });
}

// ADR 0078: the dmg of the origin/main commit, in its own folder with SHA256SUMS, for hand checks before a tag exists.
async function buildMain({ ctx, env, tree, version, commit, source }) {
  const downloads = join(ctx.home, "Downloads");
  const folder = join(downloads, `test-bench-${version}-${commit.slice(0, 7)}`);
  if (dirname(folder) !== downloads) throw new Error("The output folder is outside Downloads.");
  await tree(commit, async (dir) => {
    ctx.log(`Building origin/main ${commit.slice(0, 7)} (version ${version}) in ${dir} (your checkout is not touched).`);
    for (const step of steps({ version, source }).filter((step) => step.what !== "Version check")) {
      const [command, args] = step.pnpm ? ["pnpm", step.pnpm] : [process.execPath, step.args];
      await ctx.exec(command, args, { cwd: dir, env, what: step.what });
    }
    const name = installerFileName("darwin-arm64", version);
    const target = join(folder, name);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    copyFileSync(join(dir, "apps", "desktop", "dist", "app", name), target);
    const sha256 = createHash("sha256").update(readFileSync(target)).digest("hex");
    writeFileSync(join(folder, "SHA256SUMS"), formatSums([{ sha256, name }]));
    ctx.log(`Local build of origin/main, not uploaded: ${target}`);
    ctx.log(`Commit: ${commit}`);
    ctx.log(`Release source: ${source ?? "none (the update check is not configured)"}`);
    ctx.log(`SHA-256: ${sha256}`);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
