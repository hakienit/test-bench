// One command for the PM's Mac: `pnpm release [X.Y.Z or X.Y.Z-rc.N] [--rc] [--minor|--major] [--yes] [--local]`
// (deploy/README.md section 9; `pnpm release:mac` is the same command). It starts a release; GitHub Actions builds and
// publishes it (ADR 0082, .github/workflows/release.yml). It makes no HTTP request and reads no token.
//   no flag  bumps the version and CHANGELOG.md on a temporary worktree of origin/main, runs the coupling guard there with the
//            private denylist, commits, tags, asks once, then pushes the commit to main and the tag in one atomic,
//            non-forced push. It never pushes the local main. The last line names the Actions page of release.yml.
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
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { installerFileName } from "./desktop-package.mjs";
import { bumpVersion, formatSums } from "./desktop-release.mjs";

const VERSION = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;
const USAGE = "Usage: pnpm release [X.Y.Z or X.Y.Z-rc.N] [--rc] [--minor | --major] [--yes] [--local]";
const MAIN = "refs/remotes/origin/main";
const ORIGIN = /^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)hakienit\/test-bench(\.git)?$/;
const WORKFLOW = "https://github.com/hakienit/test-bench/actions/workflows/release.yml";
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

// What the children see: no token-like variable (any name with TOKEN, SECRET, PASSWORD or PASSPHRASE), no npm_* of the
// `pnpm run` that started us (they describe the PM's checkout), except npm_execpath, which the build uses to find the same pnpm.
export function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/(TOKEN|SECRET|PASSWORD|PASSPHRASE)/i.test(key) && key !== "INIT_CWD" && (!key.toLowerCase().startsWith("npm_") || key === "npm_execpath")));
}

// The steps inside the worktree (local builds only). `source` may be undefined: then the app is built with no release
// source (no update check).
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

// The seam for tests: platform, environment, git, children, folders, the prompt, the clock and the log are injected.
export async function run(argv, deps = {}) {
  const ctx = {
    env: process.env, platform: `${process.platform}-${process.arch}`, git: runGit, exec, confirm, denylist: readDenylist,
    now: () => new Date(), log: console.log, home: homedir(), makeDir: () => mkdtempSync(join(tmpdir(), "test-bench-release-")), ...deps,
  };
  const opts = parseRelease(argv);
  const env = cleanEnv(ctx.env);
  if (opts.local) {
    // Only the local build runs pnpm and builds a Mac app; the release push builds nothing.
    checkPlatform(ctx.platform);
    try {
      await ctx.exec("pnpm", ["--version"], { env, what: "pnpm", quiet: true });
    } catch {
      throw new Error("pnpm not found; run `corepack enable` once, then run this again.");
    }
  } else {
    // The URL is never printed: it may carry credentials. The push URLs count too: a stale pushurl or a pushInsteadOf
    // rewrite would send the push elsewhere (`--push` applies both; the fetch URL is the answer when none is set).
    const refuse = () => { throw new Error("origin is not github.com/hakienit/test-bench; nothing was pushed."); };
    if (!ORIGIN.test(ctx.git(["remote", "get-url", "origin"]) ?? "")) refuse();
    if (!(ctx.git(["remote", "get-url", "--push", "--all", "origin"]) ?? "").split("\n").every((url) => ORIGIN.test(url))) refuse();
  }
  if (ctx.git(["fetch", "--tags", "origin"]) === null) throw new Error("Cannot fetch tags from origin (see the git message above).");
  const mainCommit = ctx.git(["rev-parse", "--verify", "--quiet", `${MAIN}^{commit}`]);
  if (!mainCommit) throw new Error("Cannot find origin/main after the fetch; is the default branch named main?");

  const made = new Set(); // worktree folders
  let localTag = null; // a tag made here and not pushed yet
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
    cleanup();
    process.exit(code);
  }]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    if (!opts.local) await release({ ctx, opts, env, tree, mainCommit, setTag: (tag) => { localTag = tag; } });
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

// Bump on a worktree of origin/main, check, commit, tag, ask, push main and the tag atomically (ADR 0082, C4).
async function release({ ctx, opts, env, tree, mainCommit, setTag }) {
  const tags = (ctx.git(["tag", "--merged", MAIN, "--list", "v[0-9]*"]) ?? "").split("\n").filter(Boolean);
  const package_ = ctx.git(["show", `${MAIN}:apps/desktop/package.json`]);
  const version = opts.version ?? nextVersion({ tags, mainVersion: package_ ? JSON.parse(package_).version : undefined, ...opts });
  const tag = `v${version}`;
  if (ctx.git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`])) throw new Error(`Tag ${tag} already exists; pick another version.`);
  if (opts.version) checkExplicit({ version, tags });
  ctx.log(`Newest release tag on main: ${parseTags(tags).newestTag ?? "none"}`);
  ctx.log(`Release ${version} (tag ${tag}).`);

  const commit = await tree(mainCommit, async (dir) => {
    const read = (path) => readFileSync(join(dir, path), "utf8");
    const previous = parseTags(tags).newestTag;
    const subjects = releaseSubjects(ctx.git(["log", "--no-merges", "--format=%s", previous ? `${previous}..${mainCommit}` : mainCommit]) ?? "");
    const bumped = bumpVersion({
      tag, desktopJson: read(BUMPED[0]), mainTs: read(BUMPED[1]), changelog: read(BUMPED[2]), date: ctx.now().toISOString().slice(0, 10), subjects,
    });
    if (!bumped.changed) return mainCommit;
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
    return ctx.git(["rev-parse", "HEAD"], dir);
  });
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error("Cannot read the release commit; nothing was pushed.");
  if (ctx.git(["tag", "-a", tag, "-m", tag, commit]) === null) throw new Error(`Cannot create the tag ${tag} (see the git message above); nothing was pushed.`);
  setTag(tag); // removed again on every way out until the push succeeds
  if (!opts.yes) {
    const answer = (await ctx.confirm(`Push ${commit.slice(0, 7)} to main and the tag ${tag} to origin? The release workflow then builds and publishes it to hakienit/test-bench-releases. [y/N] `)).trim();
    if (!/^y(es)?$/i.test(answer)) throw new Error("Cancelled; nothing was pushed.");
  }
  if (ctx.git(["push", "--atomic", "--no-verify", "origin", `${commit}:refs/heads/main`, `refs/tags/${tag}`]) === null) {
    throw new Error("The push was refused (origin/main may have moved); nothing was pushed. Run pnpm release again.");
  }
  setTag(null);
  ctx.log(`Pushed ${tag} (${commit.slice(0, 7)}) and main.`);
  ctx.log(`Release workflow: ${WORKFLOW}`);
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
