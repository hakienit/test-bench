// Unpacked desktop build for the platform this runs on: `pnpm --filter @test-bench/desktop package` (ADR 0016).
// 1 build the web app and the shell, 2 stage a link-free server tree, 3 fetch the pinned official Node,
// 4 electron-builder --dir into apps/desktop/dist/app. Installers, signing and CI are TB-031.
// `--stage-only` stops after step 3.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

// Same Node as the Dockerfile and the CI node jobs; update together (deploy/README.md section 1 step 6).
export const NODE_VERSION = "24.22.1";

// SHA-256 of the official archives (https://nodejs.org/dist/v24.22.1/SHASUMS256.txt, copied here on purpose:
// a hash fetched next to the file proves nothing). Build on the platform itself.
const RUNTIMES = {
  "darwin-arm64": {
    archive: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7",
    binary: "bin/node",
  },
  "win32-x64": {
    archive: `node-v${NODE_VERSION}-win-x64.zip`,
    sha256: "d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5",
    binary: "node.exe",
  },
  "linux-x64": {
    archive: `node-v${NODE_VERSION}-linux-x64.tar.gz`,
    sha256: "eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c",
    binary: "bin/node",
  },
};

export const PLATFORMS = Object.keys(RUNTIMES);

export function nodeRuntime(key) {
  const runtime = RUNTIMES[key];
  if (!runtime) throw new Error(`No desktop build for ${key}. Supported: ${PLATFORMS.join(", ")}.`);
  const folder = runtime.archive.replace(/\.(tar\.gz|zip)$/, "");
  return {
    ...runtime,
    url: `https://nodejs.org/dist/v${NODE_VERSION}/${runtime.archive}`,
    members: [`${folder}/${runtime.binary}`, `${folder}/LICENSE`],
    outName: runtime.binary.split("/").pop(),
  };
}

const NEVER_STAGED = new Set([
  "node_modules", ".git", "coverage", "test-results", "playwright-report", "storybook-static", "e2e", ".test-bench",
  ".worktrees",
]);

// Whether a path (posix, relative to the repository root) goes into the packaged server: no tests, no e2e,
// no build output except the web app, no secrets, no desktop app.
export function includeInStage(rel) {
  const parts = rel.split("/");
  if (parts.some((part) => NEVER_STAGED.has(part))) return false;
  if (parts[0] === "apps" && parts[1] === "desktop") return false;
  if (parts.includes("dist") && !rel.startsWith("apps/web/dist/") && rel !== "apps/web/dist") return false;
  const name = parts[parts.length - 1];
  return !/\.(test|spec)\.[cm]?[jt]sx?$/.test(name) && !name.startsWith(".env") && !name.endsWith(".log");
}

// Symlinks and junctions under a tree (lstat does not follow them; Node reports a junction as a symlink).
export function findLinks(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) found.push(path);
      else if (entry.isDirectory()) walk(path);
    }
  };
  walk(dir);
  return found;
}

// Remove every node_modules/@test-bench folder: pnpm links the workspace packages there, and Node refuses to
// strip types under node_modules; apps/server/src/workspace-resolve.mjs finds them instead.
export function removeWorkspaceLinks(dir) {
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.name === "@test-bench" && current.endsWith("node_modules")) rmSync(path, { recursive: true, force: true });
      else if (entry.isDirectory()) walk(path);
    }
  };
  walk(dir);
}

// Copy the files of `from` that pass the filter; only regular files and folders (a link in the sources is skipped).
function copyTree(root, rel, to) {
  const from = join(root, rel);
  const stat = lstatSync(from);
  if (stat.isDirectory()) {
    if (!includeInStage(rel)) return;
    for (const name of readdirSync(from)) copyTree(root, `${rel}/${name}`, to);
  } else if (stat.isFile() && includeInStage(rel)) {
    mkdirSync(dirname(join(to, rel)), { recursive: true });
    copyFileSync(from, join(to, rel));
  }
}

export function stageServer(root, to) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  const files = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "apps/web/package.json"];
  for (const name of readdirSync(join(root, "examples"), { withFileTypes: true })) {
    if (name.isDirectory() && existsSync(join(root, "examples", name.name, "package.json"))) {
      files.push(`examples/${name.name}/package.json`);
    }
  }
  for (const rel of [...files, "apps/server", "apps/web/dist", "packages"]) copyTree(root, rel, to);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal}).`);
}

// pnpm through the script that started this one when there is one (no shell), else from PATH.
function pnpm(args, cwd, env = {}) {
  const exec = process.env.npm_execpath;
  const options = { cwd, env: { ...process.env, ...env } };
  if (exec && /\.[cm]?js$/.test(exec) && /pnpm/i.test(exec)) run(process.execPath, [exec, ...args], options);
  else run("pnpm", args, { ...options, shell: process.platform === "win32" });
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// Download the archive when the cached copy is missing or wrong, and refuse it unless it has the pinned hash.
async function fetchArchive(runtime, downloads) {
  const archive = join(downloads, runtime.archive);
  if (existsSync(archive) && sha256(archive) === runtime.sha256) return archive;
  mkdirSync(downloads, { recursive: true });
  const partial = `${archive}.part`;
  console.log(`Downloading ${runtime.url}`);
  const response = await fetch(runtime.url);
  if (!response.ok || !response.body) throw new Error(`Download of ${runtime.url} failed: HTTP ${response.status}.`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  const actual = sha256(partial);
  if (actual !== runtime.sha256) {
    rmSync(partial, { force: true });
    throw new Error(`${runtime.archive} has SHA-256 ${actual}, expected ${runtime.sha256}. Not used.`);
  }
  renameSync(partial, archive);
  return archive;
}

// The archive goes into its own empty folder; only the binary and its LICENSE are copied out.
export async function stageNode(desktop, to) {
  const key = `${process.platform}-${process.arch}`;
  const runtime = nodeRuntime(key);
  const downloads = join(desktop, "dist", "download");
  const archive = await fetchArchive(runtime, downloads);
  const unpacked = join(downloads, "unpacked");
  rmSync(unpacked, { recursive: true, force: true });
  mkdirSync(unpacked, { recursive: true });
  // Windows: the system tar (bsdtar) reads zip; a GNU tar earlier on PATH does not.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  run(tar, ["-xf", archive, "-C", unpacked, ...runtime.members]);
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  const binary = join(to, runtime.outName);
  copyFileSync(join(unpacked, runtime.members[0]), binary);
  copyFileSync(join(unpacked, runtime.members[1]), join(to, "LICENSE"));
  rmSync(unpacked, { recursive: true, force: true });
  const version = spawnSync(binary, ["--version"], { encoding: "utf8" });
  if (version.stdout?.trim() !== `v${NODE_VERSION}`) {
    throw new Error(`${binary} reports "${version.stdout?.trim()}", expected v${NODE_VERSION}.`);
  }
}

// Installs run with --ignore-scripts, so Electron's own download step has not run.
function ensureElectronBinary(desktop) {
  const dir = dirname(createRequire(join(desktop, "package.json")).resolve("electron"));
  if (!existsSync(join(dir, "path.txt"))) run(process.execPath, [join(dir, "install.js")], { cwd: dir });
}

export async function main(argv = process.argv.slice(2)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const desktop = join(root, "apps", "desktop");
  const stage = join(desktop, "dist", "stage");

  pnpm(["--filter", "@test-bench/web", "build"], root);
  pnpm(["--filter", "@test-bench/desktop", "build"], root);

  const server = join(stage, "server");
  stageServer(root, server);
  pnpm(["install", "--prod", "--frozen-lockfile", "--ignore-scripts", "--config.node-linker=hoisted"], server, { CI: "true" });
  removeWorkspaceLinks(server);
  const links = findLinks(server);
  if (links.length > 0) throw new Error(`Links remain in the staged server:\n${links.slice(0, 10).join("\n")}`);

  await stageNode(desktop, join(stage, "node"));
  if (argv.includes("--stage-only")) return;

  ensureElectronBinary(desktop);
  pnpm(["exec", "electron-builder", "--dir", "--config", "electron-builder.yml", "--publish", "never"], desktop, {
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
  });
  console.log(`Unpacked app: ${join(desktop, "dist", "app")}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
