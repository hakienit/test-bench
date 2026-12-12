import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  NODE_VERSION, PLATFORMS, checkReleaseSource, checkTarget, electronChecksums, findLinks, includeInStage, installerArgs, installerFileName,
  labelArgs, nodeRuntime, releaseFile, releaseHomepage, removeWorkspaceLinks,
} from "./desktop-package.mjs";

const read = (name) => readFile(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");

test("pins an official Node archive and its SHA-256 for each supported platform", () => {
  assert.deepEqual(PLATFORMS, ["darwin-arm64", "win32-x64", "linux-x64"]);
  const expected = {
    "darwin-arm64": ["node-v24.22.1-darwin-arm64.tar.gz", "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7"],
    "win32-x64": ["node-v24.22.1-win-x64.zip", "d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5"],
    "linux-x64": ["node-v24.22.1-linux-x64.tar.gz", "eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c"],
  };
  for (const key of PLATFORMS) {
    const runtime = nodeRuntime(key);
    assert.equal(runtime.url, `https://nodejs.org/dist/v24.22.1/${expected[key][0]}`);
    assert.equal(runtime.sha256, expected[key][1]);
    assert.match(runtime.sha256, /^[0-9a-f]{64}$/);
    assert.ok(runtime.members[0].endsWith(key === "win32-x64" ? "/node.exe" : "/bin/node"));
    assert.ok(runtime.members[1].endsWith("/LICENSE"));
  }
  assert.throws(() => nodeRuntime("linux-arm64"), /No desktop build for linux-arm64/);
});

test("uses the Node version of the image and the CI node jobs", async () => {
  assert.match(await read("Dockerfile"), new RegExp(`FROM node:${NODE_VERSION}-bookworm-slim AS build`));
  assert.match(await read(".github/workflows/ci.yml"), new RegExp(`image: node:${NODE_VERSION}\\n`));
});

test("stages server sources and the web build, not tests, e2e, secrets or the desktop app", () => {
  for (const rel of [
    "package.json", "pnpm-lock.yaml", "apps/server/src/main.ts", "apps/server/src/workspace-resolve.mjs",
    "apps/server/package.json", "apps/web/dist", "apps/web/dist/index.html", "apps/web/dist/assets/app.js",
    "packages/core/src/index.ts", "packages/runners/reporters/vitest.mjs", "packages/cases/import/worker.mjs",
  ]) assert.equal(includeInStage(rel), true, rel);
  for (const rel of [
    "apps/server/src/api.test.ts", "packages/ui/src/button.test.tsx", "scripts/x.test.mjs", "apps/web/e2e/run.spec.ts",
    "packages/reports/e2e/pdf.ts", "packages/runners/e2e", "apps/desktop/package.json", "apps/desktop/dist/main/main.js",
    "apps/server/node_modules/x/index.js", "packages/core/dist/index.js", "apps/server/dist/a.js", ".git/config",
    "apps/server/.env", "apps/server/.env.local", "apps/server/run.log", "packages/ui/coverage/index.html",
  ]) assert.equal(includeInStage(rel), false, rel);
});

async function tree() {
  const dir = await mkdtemp(join(tmpdir(), "tb-desktop-package-"));
  await mkdir(join(dir, "node_modules", "@test-bench"), { recursive: true });
  await mkdir(join(dir, "packages", "core", "node_modules", "@test-bench"), { recursive: true });
  await mkdir(join(dir, "target"));
  await writeFile(join(dir, "target", "a.txt"), "a");
  return dir;
}

// A junction needs no privilege on Windows; elsewhere it is an ordinary symlink.
const link = (dir, from, to) => symlink(join(dir, to), join(dir, from), "junction");

test("finds a symlink or junction anywhere in a tree and does not follow it", async () => {
  const dir = await tree();
  try {
    assert.deepEqual(findLinks(dir), []);
    await link(dir, "packages/core/node_modules/@test-bench/core", "target");
    assert.deepEqual(findLinks(dir), [join(dir, "packages", "core", "node_modules", "@test-bench", "core")]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("removes node_modules/@test-bench at every depth and leaves the link targets alone", async () => {
  const dir = await tree();
  try {
    await link(dir, "node_modules/@test-bench/core", "target");
    await link(dir, "packages/core/node_modules/@test-bench/server", "target");
    await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
    await link(dir, "node_modules/.bin/nanoid", "target");
    await mkdir(join(dir, "node_modules", "react"));
    removeWorkspaceLinks(dir);
    assert.deepEqual(findLinks(dir), []);
    assert.equal(await readFile(join(dir, "target", "a.txt"), "utf8"), "a");
    await assert.rejects(readFile(join(dir, "node_modules", "@test-bench", "core", "a.txt")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// TB-031: one installer per target, named with the label, the OS and the CPU (ADR 0019).
test("AC4: installer names hold the label, the OS and the CPU, one distinct name per target", () => {
  const expected = {
    "darwin-arm64": "test-bench-0.1.0-macos-arm64.dmg",
    "win32-x64": "test-bench-0.1.0-windows-x64-setup.exe",
    "linux-x64": "test-bench-0.1.0-linux-x64.deb",
  };
  for (const label of ["0.1.0", "0.1.0-rc.2"]) {
    const names = PLATFORMS.map((target) => installerFileName(target, label));
    assert.equal(new Set(names).size, 3, names.join(" "));
    for (const [i, name] of names.entries()) {
      assert.equal(name, expected[PLATFORMS[i]].replace("0.1.0", label));
      assert.ok(name.includes(`-${label}-`), name);
      assert.match(name, /-(macos-arm64|windows-x64|linux-x64)[.-]/, name);
    }
  }
  for (const label of ["v0.1.0", "0.1", "0.1.0-beta.1", "0.1.0-rc", "../0.1.0"]) {
    assert.throws(() => installerFileName("linux-x64", label), /Not a release label/, label);
  }
  assert.throws(() => installerFileName("linux-arm64", "0.1.0"), /No desktop build for linux-arm64/);
});

test("AC1: electron-builder gets the platform, the format and the CPU of each target", () => {
  assert.deepEqual(installerArgs("darwin-arm64"), ["--mac", "dmg", "--arm64"]);
  assert.deepEqual(installerArgs("win32-x64"), ["--win", "nsis", "--x64"]);
  assert.deepEqual(installerArgs("linux-x64"), ["--linux", "deb", "--x64"]);
  assert.throws(() => installerArgs("win32-arm64"), /No desktop build for win32-arm64/);
});

// TB-033 AC52, TB-093 AC1: the release address is baked in at build time, only when it is the GitHub API form.
test("TB-093 AC1: the release source is exactly https://api.github.com/repos/<owner>/<repo>", () => {
  const api = "https://api.github.com/repos";
  for (const ok of [
    `${api}/hakienit/test-bench-releases`, `${api}/a/b`, `${api}/A-1/r.e_p-o`, `${api}/${"o".repeat(39)}/${"r".repeat(100)}`,
    `${api}/o/.r`, `${api}/o/...`,
  ]) assert.equal(checkReleaseSource(ok), ok);
  for (const bad of [
    "", undefined, 42, `http://api.github.com/repos/o/r`, "https://api.github.com:443/repos/o/r", "https://u:p@api.github.com/repos/o/r",
    "https://u@api.github.com/repos/o/r", `${api}/o/r?x=1`, `${api}/o/r?`, `${api}/o/r#a`, `${api}/o/r/`, `${api}/o/r/releases`,
    `${api}/o`, `${api}/o/`, `${api}//r`, `${api}/o/r r`, `${api}/o/.`, `${api}/o/..`, `${api}/-o/r`, `${api}/o_x/r`,
    `${api}/${"o".repeat(40)}/r`, `${api}/o/${"r".repeat(101)}`, "https://github.com/repos/o/r", "https://API.GITHUB.COM/repos/o/r",
    "https://api.github.com.example.test/repos/o/r", "https://api.github.com/repos/o/r\n", "http://127.0.0.1:4000/repos/o/r",
    "https://gitlab.example.test/api/v4/projects/42", "https://gitlab.example.test/api/v4/projects/group%2Ftest-bench",
  ]) assert.throws(() => checkReleaseSource(bad), /^Error: Not a release source: expected https:\/\/api\.github\.com\/repos\/<owner>\/<repo>/, String(bad));
});

test("TB-093 AC31-34: release.json holds the source and the build's label; the homepage is the repository page", () => {
  const source = "https://api.github.com/repos/hakienit/test-bench-releases";
  assert.deepEqual(JSON.parse(releaseFile(source, "0.1.0-rc.7")), { source, label: "0.1.0-rc.7" });
  assert.ok(releaseFile(source, "0.1.0").endsWith("}\n"));
  assert.equal(releaseHomepage(source), "https://github.com/hakienit/test-bench-releases");
  assert.throws(() => releaseFile("https://gitlab.example.test/api/v4/projects/42", "0.1.0"), /^Error: Not a release source/);
});

// TB-094 AC26: the label reaches Info.plist in its own key; CFBundleShortVersionString stays X.Y.Z (H6 proves the plist).
test("TB-094 AC26: the macOS build writes the label into TestBenchVersionLabel, other targets get no such argument", () => {
  assert.deepEqual(labelArgs("darwin-arm64", "0.1.0-rc.8"), ["-c.mac.extendInfo.TestBenchVersionLabel=0.1.0-rc.8"]);
  assert.deepEqual(labelArgs("darwin-arm64", "0.1.0"), ["-c.mac.extendInfo.TestBenchVersionLabel=0.1.0"]);
  assert.deepEqual(labelArgs("win32-x64", "0.1.0-rc.8"), []);
  assert.deepEqual(labelArgs("linux-x64", "0.1.0"), []);
  for (const bad of ["v0.1.0", "0.1", "0.1.0-beta.1", "0.1.0 -c.mac.hardenedRuntime=true", "0.1.0\n"]) {
    assert.throws(() => labelArgs("darwin-arm64", bad), /Not a release label/, bad);
  }
});

test("TB-094 AC26: main passes labelArgs to electron-builder and the version key is not set from the label", async () => {
  const script = await read("scripts/desktop-package.mjs");
  assert.ok(script.includes("electron.push(...labelArgs(target, label));"));
  assert.ok(!/CFBundleShortVersionString|CFBundleVersion|extraMetadata\.version/.test(script.replace(/^\s*\/\/.*$/gm, "")));
});

test("AC1: a target builds on itself, Windows also on Linux x64, macOS only on a Mac", () => {
  for (const target of PLATFORMS) assert.doesNotThrow(() => checkTarget(target, target));
  assert.doesNotThrow(() => checkTarget("win32-x64", "linux-x64"));
  for (const [target, host] of [
    ["darwin-arm64", "linux-x64"], ["darwin-arm64", "win32-x64"], ["darwin-arm64", "darwin-x64"],
    ["linux-x64", "win32-x64"], ["linux-x64", "darwin-arm64"], ["win32-x64", "darwin-arm64"],
    ["win32-x64", "linux-arm64"], ["linux-arm64", "linux-arm64"], ["darwin-x64", "darwin-x64"],
  ]) {
    assert.throws(() => checkTarget(target, host), { message: `No ${target} build on ${host}.` }, `${target} on ${host}`);
  }
});

// The cross build hands electron-builder the hash from the installed electron package, never Electron's own SHASUMS.
test("the cross-build Electron zip is pinned to the hash in the installed electron/checksums.json", async () => {
  const desktop = fileURLToPath(new URL("../apps/desktop", import.meta.url));
  const electron = JSON.parse(await read("apps/desktop/package.json")).devDependencies.electron;
  const checksums = electronChecksums(desktop, "win32-x64");
  const zip = `electron-v${electron}-win32-x64.zip`;
  assert.deepEqual(Object.keys(checksums), [zip]);
  assert.match(checksums[zip], /^[0-9a-f]{64}$/);
  assert.equal(checksums[zip], JSON.parse(await read("apps/desktop/node_modules/electron/checksums.json"))[zip]);
  assert.throws(() => electronChecksums(desktop, "win32-ia64"), { message: `electron/checksums.json has no SHA-256 for electron-v${electron}-win32-ia64.zip; not built.` });
});

test("AC4: the electron-builder file names use the literal OS and CPU, the fuses are unchanged", async () => {
  const yml = await read("apps/desktop/electron-builder.yml");
  const names = [...yml.matchAll(/^\s*artifactName: (.*)$/gm)].map((m) => m[1]);
  assert.deepEqual(names, [
    "test-bench-${env.TB_VERSION_LABEL}-macos-arm64.${ext}",
    "test-bench-${env.TB_VERSION_LABEL}-windows-x64-setup.${ext}",
    "test-bench-${env.TB_VERSION_LABEL}-linux-x64.${ext}",
  ]);
  assert.doesNotMatch(yml.replace(/^\s*#.*$/gm, ""), /\$\{arch\}/);
  assert.ok(yml.includes([
    "electronFuses:",
    "  runAsNode: false",
    "  enableNodeOptionsEnvironmentVariable: false",
    "  enableNodeCliInspectArguments: false",
    "  enableCookieEncryption: true",
    "  onlyLoadAppFromAsar: true",
    "  enableEmbeddedAsarIntegrityValidation: true",
  ].join("\n")), "electronFuses block");
  assert.match(yml, /^publish: null$/m);
  assert.match(yml, /^asar: true$/m);
  assert.match(yml, /^  deleteAppDataOnUninstall: false$/m);
  // The script passes the installed Electron for a same-platform build; a fixed one would break the cross build.
  assert.doesNotMatch(yml, /^electronDist:/m);
});
