// One command for the PM's Mac: `pnpm release:mac <X.Y.Z or X.Y.Z-rc.N> [--local]` (deploy/README.md section 9).
// Builds from a fresh detached worktree of the tag under the OS temp folder, so the PM's own checkout (dirty, on
// another branch) is never read or changed; the worktree is removed at the end, also on failure.
//   default  runs the tag's own `desktop-release.mjs mac` there (uploads the dmg, writes SHA256SUMS), then prints
//            the download links of the package test-bench-desktop/<version>
//   --local  no token, no upload: builds the dmg and copies it to ~/Downloads (before v* tags are protected)
// Node built-ins only (plus the two helpers of the sibling scripts, which use built-ins too), so it runs before any
// `pnpm install`. The token is asked with no echo, lives in this process, and reaches only the environment of the
// desktop-release child: never argv, a file or output.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { installerFileName } from "./desktop-package.mjs";
import { gitlabFromRemote } from "./desktop-release.mjs";

const PACKAGE = "test-bench-desktop";
const VERSION = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;
const USAGE = "Usage: pnpm release:mac <X.Y.Z or X.Y.Z-rc.N> [--local]";

export function parseRelease(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { local: { type: "boolean" } } });
  const [version, ...rest] = positionals;
  if (!version || rest.length > 0) throw new Error(USAGE);
  if (!VERSION.test(version)) throw new Error(`Not a version: ${version} (expected X.Y.Z or X.Y.Z-rc.N, without the v). ${USAGE}`);
  return { version, tag: `v${version}`, local: Boolean(values.local) };
}

export function checkPlatform(platform) {
  if (platform !== "darwin-arm64") throw new Error(`This builds the Mac installer and runs only on an Apple silicon Mac (this is ${platform}).`);
}

// The links of the generic package, in the order testers need them: Mac, Windows, Linux, checksums.
export function downloadLinks({ api, project, version }) {
  const base = `${api}/projects/${project}/packages/generic/${PACKAGE}/${encodeURIComponent(version)}`;
  return [...["darwin-arm64", "win32-x64", "linux-x64"].map((target) => installerFileName(target, version)), "SHA256SUMS"]
    .map((name) => ({ name, url: `${base}/${encodeURIComponent(name)}` }));
}

// What the children see: no token, no npm_* of the `pnpm run` that started us (they describe the PM's checkout),
// except npm_execpath, which the build uses to find the same pnpm.
export function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    key !== "GITLAB_TOKEN" && key !== "INIT_CWD" && (!key.toLowerCase().startsWith("npm_") || key === "npm_execpath")));
}

// The steps inside the worktree. `token` never appears here: it goes only into the environment of the release step.
export function steps({ tag, version, local, source }) {
  if (!local) return [{ what: "Release build", args: ["scripts/desktop-release.mjs", "mac", "--tag", tag], token: true }];
  return [
    { what: "Version check", args: ["scripts/desktop-release.mjs", "check", "--tag", tag] },
    { what: "Install", pnpm: ["install", "--frozen-lockfile", "--ignore-scripts"] },
    { what: "Build", args: ["scripts/desktop-package.mjs", "--installer", "--target", "darwin-arm64", "--label", version, "--release-source", source] },
  ];
}

export const tailLines = (text, count = 10) => text.trimEnd().split("\n").slice(-count).join("\n");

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

// Streams the child's output live and keeps the last 4000 characters for the failure message.
function exec(command, args, { cwd, env, what, quiet = false }) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const [stream, sink] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.on("data", (chunk) => {
        if (!quiet) sink.write(chunk);
        out = (out + chunk).slice(-4000);
      });
    }
    child.on("error", (error) => reject(new Error(`${what}: cannot start ${command}: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolveDone(out);
      else reject(new Error(`${what} failed (${code === null ? "killed" : `exit ${code}`}). Last lines:\n${tailLines(out)}`));
    });
  });
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// stdout trimmed, or null when git fails (its own message goes to the terminal).
function runGit(args, cwd = ROOT) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.error) throw new Error(`Cannot run git: ${result.error.message}`);
  return result.status === 0 ? result.stdout.trim() : null;
}

// The seam for tests: platform, environment, git, child processes, the token prompt and the folders are injected.
export async function run(argv, deps = {}) {
  const ctx = {
    env: process.env, platform: `${process.platform}-${process.arch}`, git: runGit, exec, askToken, log: console.log,
    home: homedir(), makeDir: () => mkdtempSync(join(tmpdir(), "test-bench-release-")), ...deps,
  };
  const { version, tag, local } = parseRelease(argv);
  checkPlatform(ctx.platform);
  const env = cleanEnv(ctx.env);
  try {
    await ctx.exec("pnpm", ["--version"], { env, what: "pnpm", quiet: true });
  } catch {
    throw new Error("pnpm not found; run `corepack enable` once, then run this again.");
  }
  const token = local ? undefined : (ctx.env.GITLAB_TOKEN || await ctx.askToken());
  if (ctx.git(["fetch", "--tags", "origin"]) === null) throw new Error("Cannot fetch tags from origin (see the git message above).");
  if (!ctx.git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`])) {
    throw new Error(`Tag ${tag} does not exist on origin; tag the release commit and push the tag first.`);
  }
  const origin = ctx.git(["remote", "get-url", "origin"]);
  if (!origin) throw new Error("No origin remote; cannot find the GitLab project.");
  const { api, project } = gitlabFromRemote(origin);
  const source = `${api}/projects/${project}`;

  const dir = ctx.makeDir();
  const cleanup = () => {
    ctx.git(["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    ctx.git(["worktree", "prune"]);
  };
  const onSigint = () => {
    cleanup();
    process.exit(130);
  };
  process.on("SIGINT", onSigint);
  try {
    if (ctx.git(["worktree", "add", "--detach", dir, tag]) === null) throw new Error(`Cannot create a worktree of ${tag}.`);
    ctx.log(`Building ${tag} in ${dir} (your checkout is not touched).`);
    for (const step of steps({ tag, version, local, source })) {
      const [command, args] = step.pnpm ? ["pnpm", step.pnpm] : [process.execPath, step.args];
      const stepEnv = step.token ? { ...env, GITLAB_TOKEN: token } : env;
      try {
        await ctx.exec(command, args, { cwd: dir, env: stepEnv, what: step.what });
      } catch (error) {
        throw new Error(token ? error.message.replaceAll(token, "[token]") : error.message);
      }
    }
    if (local) {
      const name = installerFileName("darwin-arm64", version);
      const target = join(ctx.home, "Downloads", name);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(dir, "apps", "desktop", "dist", "app", name), target);
      ctx.log(`Local build, not uploaded: ${target}`);
      ctx.log(`SHA-256: ${createHash("sha256").update(readFileSync(target)).digest("hex")}`);
    } else {
      ctx.log(`Published ${PACKAGE}/${version}. Download links (Reporter access to the project needed):`);
      for (const { name, url } of downloadLinks({ api, project, version })) ctx.log(`  ${name}: ${url}`);
    }
  } finally {
    process.off("SIGINT", onSigint);
    cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
