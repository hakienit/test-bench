// Desktop build: `pnpm --filter @test-bench/desktop package` (ADR 0016, ADR 0019).
// 1 build the web app and the shell, 2 stage a link-free server tree, 3 fetch the pinned official Node,
// 4 electron-builder into apps/desktop/dist/app: unpacked (default) or, with `--installer`, the release file.
// `--stage-only` stops after step 3. `--target` defaults to this computer; the one cross build is win32-x64 on
// linux-x64 (CI, Wine). `--label` (X.Y.Z or X.Y.Z-rc.N) defaults to the version in apps/desktop/package.json.
// `--release-source <url>` writes dist/main/release.json (source and label) for the app's update check (ADR 0080);
// without it none.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Same Node as the Dockerfile and the CI node jobs; update together (deploy/README.md section 1 step 6).
export const NODE_VERSION = "24.22.1";

// SHA-256 of the official archives (https://nodejs.org/dist/v24.22.1/SHASUMS256.txt, copied here on purpose:
// a hash fetched next to the file proves nothing). The desktop-windows CI job checks the linux-x64 one too.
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

// Per target: electron-builder platform, format and CPU, the end of the published file name (literal OS and CPU,
// ADR 0019), and the keyring binary the staged server must hold (under node_modules/@napi-rs).
const INSTALLERS = {
  "darwin-arm64": { args: ["--mac", "dmg", "--arm64"], suffix: "macos-arm64.dmg", keyring: "keyring-darwin-arm64/keyring.darwin-arm64.node" },
  "win32-x64": { args: ["--win", "nsis", "--x64"], suffix: "windows-x64-setup.exe", keyring: "keyring-win32-x64-msvc/keyring.win32-x64-msvc.node" },
  "linux-x64": { args: ["--linux", "deb", "--x64"], suffix: "linux-x64.deb", keyring: "keyring-linux-x64-gnu/keyring.linux-x64-gnu.node" },
};

// A target builds on itself; the one cross build is Windows on a Linux runner. darwin-arm64 only on a Mac.
export function checkTarget(target, host) {
  if (!INSTALLERS[target] || (target !== host && !(target === "win32-x64" && host === "linux-x64"))) {
    throw new Error(`No ${target} build on ${host}.`);
  }
}

export function installerFileName(target, label) {
  if (!INSTALLERS[target]) throw new Error(`No desktop build for ${target}. Supported: ${PLATFORMS.join(", ")}.`);
  if (!/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(label)) throw new Error(`Not a release label: ${label} (expected X.Y.Z or X.Y.Z-rc.N).`);
  return `test-bench-${label}-${INSTALLERS[target].suffix}`;
}

// The release address baked into the app (ADR 0080): exactly https://api.github.com/repos/<owner>/<repo>, matched
// on the text as given (no port, query, fragment, credentials or trailing slash). The app applies the same rule
// and treats a bad file as missing.
const RELEASE_SOURCE = /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;

export function checkReleaseSource(source) {
  const match = typeof source === "string" ? RELEASE_SOURCE.exec(source) : null;
  if (!match || match[2] === "." || match[2] === "..") {
    throw new Error("Not a release source: expected https://api.github.com/repos/<owner>/<repo>, no port, query, fragment, credentials or trailing slash.");
  }
  return source;
}

// The repository page for a checked source (a .deb needs a homepage).
export function releaseHomepage(source) {
  const [, owner, repo] = RELEASE_SOURCE.exec(checkReleaseSource(source));
  return `https://github.com/${owner}/${repo}`;
}

// dist/main/release.json: the update source and this build's label (X.Y.Z or X.Y.Z-rc.N), which the app reads as
// its installed version.
export function releaseFile(source, label) {
  return `${JSON.stringify({ source: checkReleaseSource(source), label })}\n`;
}

export function installerArgs(target) {
  if (!INSTALLERS[target]) throw new Error(`No desktop build for ${target}. Supported: ${PLATFORMS.join(", ")}.`);
  return [...INSTALLERS[target].args];
}

// The label goes into the macOS Info.plist as TestBenchVersionLabel, so install-mac.sh can tell an rc from its final
// (they share CFBundleShortVersionString). The label is checked by installerFileName. H6: `plutil -p` on a real build.
export function labelArgs(target, label) {
  installerFileName(target, label);
  return target === "darwin-arm64" ? [`-c.mac.extendInfo.TestBenchVersionLabel=${label}`] : [];
}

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
// strip types under node_modules; apps/server/src/workspace-resolve.mjs finds them instead. Also every
// node_modules/.bin: command shims the server never runs, symbolic links on Linux and macOS.
export function removeWorkspaceLinks(dir) {
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if ((entry.name === "@test-bench" || entry.name === ".bin") && current.endsWith("node_modules")) rmSync(path, { recursive: true, force: true });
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
export function pnpm(args, cwd, env = {}) {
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
export async function stageNode(desktop, to, target) {
  const runtime = nodeRuntime(target);
  const downloads = join(desktop, "dist", "download");
  const archive = await fetchArchive(runtime, downloads);
  const unpacked = join(downloads, "unpacked");
  rmSync(unpacked, { recursive: true, force: true });
  mkdirSync(unpacked, { recursive: true });
  if (process.platform === "win32") {
    // Windows: the system tar (bsdtar) reads zip; a GNU tar earlier on PATH does not.
    run(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", archive, "-C", unpacked, ...runtime.members]);
  } else if (archive.endsWith(".zip")) {
    // The Windows zip on a Linux runner: GNU tar cannot read zip, so `unzip` from the build image.
    run("unzip", ["-q", archive, ...runtime.members, "-d", unpacked]);
  } else {
    run("tar", ["-xf", archive, "-C", unpacked, ...runtime.members]);
  }
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  const binary = join(to, runtime.outName);
  copyFileSync(join(unpacked, runtime.members[0]), binary);
  copyFileSync(join(unpacked, runtime.members[1]), join(to, "LICENSE"));
  rmSync(unpacked, { recursive: true, force: true });
  // A foreign binary cannot run here; the pinned archive hash stands for it.
  if (target !== `${process.platform}-${process.arch}`) return;
  const version = spawnSync(binary, ["--version"], { encoding: "utf8" });
  if (version.stdout?.trim() !== `v${NODE_VERSION}`) {
    throw new Error(`${binary} reports "${version.stdout?.trim()}", expected v${NODE_VERSION}.`);
  }
}

const electronDir = (desktop) => dirname(createRequire(join(desktop, "package.json")).resolve("electron"));

// Installs run with --ignore-scripts, so Electron's own download step has not run.
function ensureElectronBinary(desktop) {
  const dir = electronDir(desktop);
  if (!existsSync(join(dir, "path.txt"))) run(process.execPath, [join(dir, "install.js")], { cwd: dir });
}

// The target's Electron zip and its SHA-256 from the installed electron package (the lockfile pins it), for
// electron-builder's electronDownload.checksums: no SHASUMS256.txt fetched next to the zip is trusted.
export function electronChecksums(desktop, target) {
  const dir = electronDir(desktop);
  const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const zip = `electron-v${version}-${target}.zip`;
  const sha256 = JSON.parse(readFileSync(join(dir, "checksums.json"), "utf8"))[zip];
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error(`electron/checksums.json has no SHA-256 for ${zip}; not built.`);
  return { [zip]: sha256 };
}

export async function main(argv = process.argv.slice(2)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const desktop = join(root, "apps", "desktop");
  const stage = join(desktop, "dist", "stage");
  const host = `${process.platform}-${process.arch}`;
  const { values } = parseArgs({
    args: argv,
    options: {
      target: { type: "string", default: host },
      installer: { type: "boolean", default: false },
      label: { type: "string" },
      "stage-only": { type: "boolean", default: false },
      "release-source": { type: "string" },
    },
  });
  const { target } = values;
  checkTarget(target, host);
  if (values["release-source"] !== undefined) checkReleaseSource(values["release-source"]);
  const label = values.label ?? JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
  const fileName = installerFileName(target, label);

  pnpm(["--filter", "@test-bench/web", "build"], root);
  pnpm(["--filter", "@test-bench/desktop", "build"], root);
  // Only a release build carries an address; a stale file from an earlier run must not leak into a dev build.
  const releaseJson = join(desktop, "dist", "main", "release.json");
  rmSync(releaseJson, { force: true });
  if (values["release-source"] !== undefined) {
    mkdirSync(dirname(releaseJson), { recursive: true });
    writeFileSync(releaseJson, releaseFile(values["release-source"], label));
  }

  const server = join(stage, "server");
  stageServer(root, server);
  if (target !== host) {
    // The target's prebuilt native packages (keyring, the pdfjs canvas), set in the staged copy only. pnpm 9.15
    // has no CLI flag for it, and the setting is not part of the lockfile, so --frozen-lockfile still holds.
    const manifest = JSON.parse(readFileSync(join(server, "package.json"), "utf8"));
    const [os, cpu] = target.split("-");
    manifest.pnpm = { ...manifest.pnpm, supportedArchitectures: { os: [os], cpu: [cpu] } };
    writeFileSync(join(server, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  pnpm(["install", "--prod", "--frozen-lockfile", "--ignore-scripts", "--config.node-linker=hoisted"], server, { CI: "true" });
  removeWorkspaceLinks(server);
  const links = findLinks(server);
  if (links.length > 0) throw new Error(`Links remain in the staged server:\n${links.slice(0, 10).join("\n")}`);
  const keyring = join(server, "node_modules", "@napi-rs", INSTALLERS[target].keyring);
  if (!existsSync(keyring)) throw new Error(`The staged server has no keyring binary for ${target} (${keyring}); not packaged.`);

  await stageNode(desktop, join(stage, "node"), target);
  if (values["stage-only"]) return;

  // Same target: the Electron binary already installed. Another target: electron-builder downloads that
  // target's Electron and checks it against the hash pinned in electron/checksums.json, through a config that
  // extends electron-builder.yml (a zip name holds dots, so no -c.electronDownload.checksums flag can carry it).
  const electron = [];
  let config = "electron-builder.yml";
  if (target === host) {
    ensureElectronBinary(desktop);
    electron.push("-c.electronDist=node_modules/electron/dist");
  } else {
    config = join(desktop, "dist", `electron-builder.${target}.json`);
    const checksums = electronChecksums(desktop, target);
    writeFileSync(config, `${JSON.stringify({ extends: "file:electron-builder.yml", electronDownload: { checksums } }, null, 2)}\n`);
  }
  const args = values.installer ? installerArgs(target) : ["--dir", ...installerArgs(target).filter((arg) => arg.startsWith("--"))];
  // A .deb needs a homepage; the releases repository's page, never a value in tracked files.
  if (values["release-source"] !== undefined) electron.push(`-c.extraMetadata.homepage=${releaseHomepage(values["release-source"])}`);
  electron.push(...labelArgs(target, label));
  const out = join(desktop, "dist", "app");
  const installer = join(out, fileName);
  if (values.installer) rmSync(installer, { force: true }); // "produced" means by this run
  pnpm(["exec", "electron-builder", ...args, "--config", config, "--publish", "never", ...electron], desktop, {
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
    TB_VERSION_LABEL: label,
  });
  if (!values.installer) {
    console.log(`Unpacked app: ${out}`);
    return;
  }
  if (!existsSync(installer)) throw new Error(`electron-builder did not write ${fileName} into ${out}.`);
  console.log(`Installer: ${installer}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
