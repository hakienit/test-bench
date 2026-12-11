// One command for the PM's Mac: `pnpm release [X.Y.Z or X.Y.Z-rc.N] [--rc] [--minor|--major] [--yes] [--notes <file>] [--local]`
// (deploy/README.md section 9; `pnpm release:mac` is the same command). It ends with a GitLab release page that lists the
// macOS, Windows and Linux installers, so installed apps see the update notice.
//   no version  the next one from the v* tags on origin/main (see nextVersion); it is shown and confirmed first
//   1. bump     only when v<version> does not exist and origin/main does not carry it: version, CHANGELOG heading, commit
//               and push to main from a temp worktree (bumpVersion in desktop-release.mjs)
//   2. tag      `desktop-release.mjs check` on that commit, then the tag is created and pushed (only that ref)
//   3. CI       waits for the tag pipeline through the GitLab API (check, desktop-linux, desktop-windows, desktop-upload)
//   4. mac      the tag's own `desktop-release.mjs mac` in a fresh worktree (dmg and SHA256SUMS), unless SHA256SUMS exists
//   5. release  the tag's own `desktop-release.mjs release`, unless the release exists; then the links are printed
// Every step is skipped when its result already exists, so running the same command again resumes after a failure.
//   --local  no token, no upload: builds the dmg of an existing tag and copies it to ~/Downloads
//   --local with no version  for hand checks before any tag (ADR 0078): builds the origin/main commit at the version in its
//            apps/desktop/package.json, writes the dmg and SHA256SUMS to ~/Downloads/test-bench-<version>-<commit 7>/ and
//            prints the commit and the SHA-256. No version check, no token, no prompt, no upload; it never touches the
//            quarantine mark of any file.
// Builds run from fresh detached worktrees under the OS temp folder, so the PM's own checkout (dirty, on another branch)
// is never read or changed; they are removed at the end, also on failure. Node built-ins only (plus the helpers of the
// sibling scripts, which use built-ins too), so it runs before any `pnpm install`. The token (GITLAB_TOKEN, else the one
// glab stores for the host, else asked with no echo) lives in this process, and reaches only the headers of the GitLab
// requests and the environment of the mac and release children: never argv, a file or output.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { installerFileName } from "./desktop-package.mjs";
import { bumpVersion, formatSums, gitlab, gitlabFromRemote } from "./desktop-release.mjs";

const PACKAGE = "test-bench-desktop";
const VERSION = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;
const USAGE = "Usage: pnpm release [X.Y.Z or X.Y.Z-rc.N] [--rc] [--minor | --major] [--yes] [--notes <file>] [--local]";
const MAIN = "refs/remotes/origin/main";
const WATCHED = ["check", "desktop-linux", "desktop-windows", "desktop-upload"];
const POLL_MS = 15_000;
const APPEAR_MS = 5 * 60_000;
const TIMEOUT_MS = 60 * 60_000;
const DEFAULT_NOTES = "Checked with apps/desktop/e2e/RELEASE-CHECKLIST.md: not yet run for this version.\n";

export function parseRelease(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      local: { type: "boolean" }, rc: { type: "boolean" }, minor: { type: "boolean" }, major: { type: "boolean" },
      yes: { type: "boolean" }, notes: { type: "string" },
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
    major: Boolean(values.major), yes: Boolean(values.yes), notes: values.notes,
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

// The links of the generic package, in the order testers need them: Mac, Windows, Linux, checksums.
export function downloadLinks({ api, project, version }) {
  const base = `${api}/projects/${project}/packages/generic/${PACKAGE}/${encodeURIComponent(version)}`;
  return [...["darwin-arm64", "win32-x64", "linux-x64"].map((target) => installerFileName(target, version)), "SHA256SUMS"]
    .map((name) => ({ name, url: `${base}/${encodeURIComponent(name)}` }));
}

// The Conventional Commit subjects for a new CHANGELOG section; the release commits themselves are left out.
export function releaseSubjects(log) {
  return log.split("\n").map((line) => line.trim())
    .filter((line) => /^[a-z]+(\([^)]+\))?!?: \S/.test(line) && !line.startsWith("chore(release):"));
}

// What the children see: no token, no npm_* of the `pnpm run` that started us (they describe the PM's checkout),
// except npm_execpath, which the build uses to find the same pnpm.
export function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    key !== "GITLAB_TOKEN" && key !== "GH_TOKEN" && key !== "GITHUB_TOKEN" && key !== "INIT_CWD" && (!key.toLowerCase().startsWith("npm_") || key === "npm_execpath")));
}

// The steps inside the worktree. `token` never appears here: it goes only into the environment of the release step.
// `source` may be undefined for a local build: then the app is built with no release source (no update check).
export function steps({ tag, version, local, source }) {
  if (!local) return [{ what: "Release build", args: ["scripts/desktop-release.mjs", "mac", "--tag", tag], token: true }];
  return [
    { what: "Version check", args: ["scripts/desktop-release.mjs", "check", "--tag", tag] },
    { what: "Install", pnpm: ["install", "--frozen-lockfile", "--ignore-scripts"] },
    { what: "Build", args: ["scripts/desktop-package.mjs", "--installer", "--target", "darwin-arm64", "--label", version, ...(source === undefined ? [] : ["--release-source", source])] },
  ];
}

export const tailLines = (text, count = 10) => text.trimEnd().split("\n").slice(-count).join("\n");

// Polls the tag pipeline (and its jobs) until desktop-upload succeeded. One line per change; a failed or canceled watched
// job stops with its name and web URL; no pipeline after 5 minutes or no end after 60 minutes stops too.
export async function waitForPipeline(api, { tag, commit, log, now, sleep }) {
  const start = now();
  let last = "";
  for (;;) {
    const path = `/pipelines?ref=${encodeURIComponent(tag)}&sha=${commit}&order_by=id&sort=desc&per_page=1`;
    const [pipeline] = await (await api.request("GET", path)).json();
    if (!pipeline && now() - start > APPEAR_MS) throw new Error(`No pipeline for ${tag} after 5 minutes; check that CI is enabled for tags and the tag matches vX.Y.Z or vX.Y.Z-rc.N.`);
    if (pipeline) {
      const jobs = await (await api.request("GET", `/pipelines/${pipeline.id}/jobs?per_page=100`)).json();
      const watched = WATCHED.map((name) => jobs.find((job) => job.name === name)).filter(Boolean);
      const bad = watched.find((job) => job.status === "failed" || job.status === "canceled");
      if (bad) throw new Error(`CI job ${bad.name} ${bad.status}: ${bad.web_url}`);
      if (watched.some((job) => job.name === "desktop-upload" && job.status === "success")) return pipeline;
      if (["success", "failed", "canceled", "skipped"].includes(pipeline.status)) {
        throw new Error(`The pipeline ${pipeline.status} without a successful desktop-upload: ${pipeline.web_url}`);
      }
      const line = watched.map((job) => `${job.name} ${job.status}`).join(", ") || `pipeline ${pipeline.status}`;
      if (line !== last) log(`CI ${tag}: ${line}`);
      last = line;
    } else if (last !== "none") {
      log(`CI ${tag}: waiting for the pipeline to start`);
      last = "none";
    }
    if (now() - start > TIMEOUT_MS) throw new Error(`Timed out after 60 minutes; the pipeline is still running: ${pipeline?.web_url ?? "none yet"}`);
    await sleep(POLL_MS);
  }
}

// shortcut: no escape-sequence handling (arrow keys land in the token), paste is the use case; revisit if it bites.
export function applyKey(buf, chunk) {
  for (const ch of chunk) {
    if (ch === "\r" || ch === "\n") return { buf, done: true };
    if (ch === "\u0003" || ch === "\u0004") return { buf, abort: true };
    if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
    else if (ch >= " ") buf += ch;
  }
  return { buf };
}

function askToken() {
  const { stdin } = process;
  if (!stdin.isTTY) throw new Error("GITLAB_TOKEN is not set and there is no terminal to ask for it.");
  return new Promise((resolveToken, reject) => {
    let buf = "";
    process.stderr.write("GitLab token (api scope; typing is hidden): ");
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    const onData = (chunk) => {
      const key = applyKey(buf, chunk);
      buf = key.buf;
      if (!key.done && !key.abort) return;
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      if (key.abort || !buf.trim()) reject(new Error(key.abort ? "Cancelled." : "No token entered."));
      else resolveToken(buf.trim());
    };
    stdin.on("data", onData);
  });
}

// The token `glab auth login` stored for this host (config or keyring), or "" when glab is missing or not logged in.
function glabToken(host) {
  const result = spawnSync("glab", ["config", "get", "token", "--host", host], { env: cleanEnv(process.env), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout.trim() : "";
}

// The answer line; the caller decides what it means (default no).
async function prompt(question) {
  if (!process.stdin.isTTY) throw new Error("No terminal to confirm on; pass --yes to run without asking.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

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

// The seam for tests: platform, environment, git, children, network, clock, prompts and folders are injected.
export async function run(argv, deps = {}) {
  const ctx = {
    env: process.env, platform: `${process.platform}-${process.arch}`, git: runGit, exec, askToken, glabToken, prompt, fetch: globalThis.fetch,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)), now: Date.now, today: () => new Date().toISOString().slice(0, 10),
    log: console.log, home: homedir(), makeDir: () => mkdtempSync(join(tmpdir(), "test-bench-release-")), ...deps,
  };
  const opts = parseRelease(argv);
  checkPlatform(ctx.platform);
  const env = cleanEnv(ctx.env);
  try {
    await ctx.exec("pnpm", ["--version"], { env, what: "pnpm", quiet: true });
  } catch {
    throw new Error("pnpm not found; run `corepack enable` once, then run this again.");
  }
  if (opts.notes && !existsSync(resolve(opts.notes))) throw new Error(`Notes file not found: ${opts.notes}`);
  if (ctx.git(["fetch", "--tags", "origin"]) === null) throw new Error("Cannot fetch tags from origin (see the git message above).");
  const origin = ctx.git(["remote", "get-url", "origin"]);
  if (!origin) throw new Error("No origin remote; cannot find the GitLab project.");
  // A local build needs the origin project only for the app's update check. When origin is not a GitLab remote (GitHub comes
  // with TB-093/TB-094), build with no release source instead of a wrong one; the publish path needs the project, so it fails.
  let apiUrl;
  let project;
  let noSource = false;
  try {
    ({ api: apiUrl, project } = gitlabFromRemote(origin));
  } catch (error) {
    if (!opts.local) throw error;
    noSource = true;
    ctx.log(`Notice: building with no release source, so the update check is not configured (${error.message})`);
  }
  const mainCommit = ctx.git(["rev-parse", "--verify", "--quiet", `${MAIN}^{commit}`]);
  if (!mainCommit) throw new Error("Cannot find origin/main after the fetch; is the default branch named main?");

  const tags = (ctx.git(["tag", "--merged", MAIN, "--list", "v[0-9]*"]) ?? "").split("\n").filter(Boolean);
  const fromMain = opts.local && !opts.version; // hand checks: build origin/main, no tag (ADR 0078)
  let version = opts.version;
  if (fromMain) {
    const package_ = ctx.git(["show", `${MAIN}:apps/desktop/package.json`]);
    version = package_ ? JSON.parse(package_).version : undefined;
    // The folder name is built from these two only, so nothing in it can leave ~/Downloads.
    if (!VERSION.test(version ?? "")) throw new Error("No valid version (X.Y.Z) in apps/desktop/package.json on origin/main.");
    if (!/^[0-9a-f]{40}$/.test(mainCommit)) throw new Error("origin/main is not a full commit hash.");
  } else if (!version) {
    const package_ = ctx.git(["show", `${MAIN}:apps/desktop/package.json`]);
    version = nextVersion({ tags, mainVersion: package_ ? JSON.parse(package_).version : undefined, ...opts });
  }
  let tag;
  let tagCommit;
  const choose = (next) => {
    const commit = ctx.git(["rev-parse", "--verify", "--quiet", `refs/tags/v${next}^{commit}`]);
    if (!commit && !opts.local) checkExplicit({ version: next, tags });
    [version, tag, tagCommit] = [next, `v${next}`, commit];
  };
  const announce = () => {
    ctx.log(`Newest release tag on main: ${parseTags(tags).newestTag ?? "none"}`);
    ctx.log(`Release ${version} (tag ${tag})${tagCommit ? ": the tag exists, so this continues where it stopped" : ""}.`);
    ctx.log("Steps: bump version and CHANGELOG on main if needed, tag, wait for CI, build the dmg, create the release page.");
  };
  // An explicit version is checked now; a computed one is higher by construction.
  if (opts.version) choose(version);
  else if (!fromMain) {
    tag = `v${version}`;
    tagCommit = ctx.git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  }
  if (!opts.local) announce();
  // The PM answers y, n, or a version of his own (three wrong answers stop it); --yes skips the question.
  for (let wrong = 0; !opts.local && !opts.yes; ) {
    const answer = (await ctx.prompt(`Release ${version}? [y/N, or type a version] `)).trim();
    if (/^y(es)?$/i.test(answer)) break;
    if (!answer || /^no?$/i.test(answer)) throw new Error("Not confirmed; nothing was changed.");
    try {
      if (!VERSION.test(answer)) throw new Error(`${answer} is not a version (X.Y.Z or X.Y.Z-rc.N).`);
      choose(answer);
      announce();
    } catch (error) {
      ctx.log(error.message);
      if (++wrong >= 3) throw new Error("Not confirmed after three answers; nothing was changed.");
    }
  }
  const token = opts.local ? undefined : (ctx.env.GITLAB_TOKEN || fromGlab() || await ctx.askToken());
  const source = noSource ? undefined : `${apiUrl}/projects/${project}`;
  function fromGlab() {
    const found = ctx.glabToken(new URL(apiUrl).host);
    if (found) ctx.log("Using the GitLab token glab stores for this host.");
    return found;
  }

  const made = new Map(); // folder -> true when it is a worktree
  const drop = (dir) => {
    if (made.get(dir)) ctx.git(["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    made.delete(dir);
  };
  const cleanup = () => {
    for (const dir of [...made.keys()]) drop(dir);
    ctx.git(["worktree", "prune"]);
  };
  const scratch = () => {
    const dir = ctx.makeDir();
    made.set(dir, false);
    return dir;
  };
  const tree = async (ref, fn) => {
    const dir = ctx.makeDir();
    made.set(dir, true);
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
  let pushed = false;
  try {
    if (fromMain) await buildMain({ ctx, env, tree, version, commit: mainCommit, source });
    else if (opts.local) await buildLocal({ ctx, env, tree, tag, version, tagCommit, source });
    else await publish();
  } catch (error) {
    const message = token ? error.message.replaceAll(token, "[token]") : error.message;
    throw new Error(pushed ? `${message}\nThe tag ${tag} is on origin. Fix the cause, then run \`pnpm release ${version}\` again: it continues where it stopped.` : message);
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    cleanup();
  }

  async function publish() {
    const api = gitlab({ api: apiUrl, project, header: "Authorization", token, fetch: ctx.fetch });
    const tokenEnv = { ...env, GITLAB_TOKEN: token };
    const node = process.execPath;
    const getRelease = async () => (await api.request("GET", `/releases/${encodeURIComponent(tag)}`, { missing: true }))?.json() ?? null;
    let commit = tagCommit;
    if (commit) {
      if (ctx.git(["merge-base", "--is-ancestor", commit, MAIN]) === null) {
        throw new Error(`Tag ${tag} points to ${commit.slice(0, 7)}, which is not on origin/main; only what is on main is published. Use a higher version.`);
      }
      pushed = true;
    } else {
      commit = await tree(mainCommit, async (dir) => {
        const read = (...parts) => readFileSync(join(dir, ...parts), "utf8");
        const files = { desktopJson: read("apps", "desktop", "package.json"), mainTs: read("apps", "server", "src", "main.ts"), changelog: read("CHANGELOG.md") };
        const previous = ctx.git(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", mainCommit]);
        const subjects = releaseSubjects(ctx.git(["log", "--no-merges", "--format=%s", previous ? `${previous}..${mainCommit}` : mainCommit]) ?? "");
        const bumped = bumpVersion({ tag, ...files, date: ctx.today(), subjects });
        if (bumped.changed) {
          writeFileSync(join(dir, "apps", "desktop", "package.json"), bumped.desktopJson);
          writeFileSync(join(dir, "apps", "server", "src", "main.ts"), bumped.mainTs);
          writeFileSync(join(dir, "CHANGELOG.md"), bumped.changelog);
        }
        await ctx.exec(node, ["scripts/desktop-release.mjs", "check", "--tag", tag], { cwd: dir, env, what: "Version check" });
        if (bumped.changed) {
          ctx.log(`Setting version ${version} on main (apps/desktop/package.json, the server VERSION, the CHANGELOG heading).`);
          const message = join(scratch(), "commit-message.txt");
          writeFileSync(message, `chore(release): ${version}\n`);
          // The commit-msg hook's own check runs here. --no-verify skips only the pre-commit hook (guard, typecheck): a fresh
          // worktree has no node_modules for it, and CI runs `check` on the pushed commit.
          await ctx.exec(node, ["scripts/check-commit-msg.mjs", message], { cwd: dir, env, what: "Commit message check" });
          const files3 = ["apps/desktop/package.json", "apps/server/src/main.ts", "CHANGELOG.md"];
          if (ctx.git(["add", ...files3], dir) === null || ctx.git(["commit", "--no-verify", "-F", message], dir) === null) {
            throw new Error("Cannot commit the version bump (see the git message above); nothing was pushed.");
          }
          if (ctx.git(["push", "origin", "HEAD:refs/heads/main"], dir) === null) {
            throw new Error("origin/main moved or refused the push of the version bump (see the git message above); run this command again.");
          }
        }
        return ctx.git(["rev-parse", "HEAD"], dir);
      });
      if (ctx.git(["tag", tag, commit]) === null) throw new Error(`Cannot create the tag ${tag} (see the git message above).`);
      if (ctx.git(["push", "origin", `refs/tags/${tag}`]) === null) {
        ctx.git(["tag", "-d", tag]);
        throw new Error(`Cannot push the tag ${tag} (see the git message above); run this command again.`);
      }
      pushed = true;
      ctx.log(`Tagged ${tag} at ${commit.slice(0, 7)} and pushed the tag.`);
    }

    let page = await getRelease();
    if (page) ctx.log(`The release ${tag} already exists.`);
    else {
      await waitForPipeline(api, { tag, commit, log: ctx.log, now: ctx.now, sleep: ctx.sleep });
      if (await api.get(version, "SHA256SUMS")) ctx.log("SHA256SUMS is already in the package: the macOS build is done, skipping it.");
      else {
        await tree(tag, (dir) => ctx.exec(node, ["scripts/desktop-release.mjs", "mac", "--tag", tag], { cwd: dir, env: tokenEnv, what: "Release build" }));
      }
      let notes = opts.notes && resolve(opts.notes);
      if (!notes) {
        notes = join(scratch(), "notes.md");
        writeFileSync(notes, DEFAULT_NOTES);
      }
      await tree(tag, (dir) => ctx.exec(node, ["scripts/desktop-release.mjs", "release", "--tag", tag, "--notes", notes], { cwd: dir, env: tokenEnv, what: "Release page" }));
      page = await getRelease();
    }
    ctx.log(`Release page: ${page?._links?.self ?? `${source} (Deploy, Releases)`}`);
    ctx.log("Downloads (Reporter access to the project needed):");
    for (const { name, url } of downloadLinks({ api: apiUrl, project, version })) ctx.log(`  ${name}: ${url}`);
  }
}

async function buildLocal({ ctx, env, tree, tag, version, tagCommit, source }) {
  if (!tagCommit) throw new Error(`Tag ${tag} does not exist; --local builds an existing tag.`);
  await tree(tag, async (dir) => {
    ctx.log(`Building ${tag} in ${dir} (your checkout is not touched).`);
    for (const step of steps({ tag, version, local: true, source })) {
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
    for (const step of steps({ version, local: true, source }).filter((step) => step.what !== "Version check")) {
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
