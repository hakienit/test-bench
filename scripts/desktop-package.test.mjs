import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NODE_VERSION, PLATFORMS, findLinks, includeInStage, nodeRuntime, removeWorkspaceLinks } from "./desktop-package.mjs";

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
  assert.match(await read(".gitlab-ci.yml"), new RegExp(`image: node:${NODE_VERSION}\\n`));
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
    await mkdir(join(dir, "node_modules", "react"));
    removeWorkspaceLinks(dir);
    assert.deepEqual(findLinks(dir), []);
    assert.equal(await readFile(join(dir, "target", "a.txt"), "utf8"), "a");
    await assert.rejects(readFile(join(dir, "node_modules", "@test-bench", "core", "a.txt")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
