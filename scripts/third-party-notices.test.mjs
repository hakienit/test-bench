import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { onImagePlatform, platformGate } from "./third-party-notices.mjs";

test("only linux x64 is the image platform", () => {
  assert.equal(onImagePlatform("linux", "x64"), true);
  assert.equal(onImagePlatform("linux", "arm64"), false);
  assert.equal(onImagePlatform("darwin", "arm64"), false);
  assert.equal(onImagePlatform("win32", "x64"), false);
});

test("off the image platform, check skips with exit 0 and write refuses with exit 1", () => {
  assert.equal(platformGate(true, "linux", "x64"), null);
  assert.equal(platformGate(false, "linux", "x64"), null);
  const skip = platformGate(true, "darwin", "arm64", "");
  assert.equal(skip.exitCode, 0);
  assert.match(skip.message, /skipped.*linux-x64/);
  const refuse = platformGate(false, "win32", "x64");
  assert.equal(refuse.exitCode, 1);
  assert.match(refuse.message, /linux x64/);
});

test("in CI, check off the image platform fails instead of skipping", () => {
  assert.equal(platformGate(true, "linux", "x64", "true"), null);
  const fail = platformGate(true, "linux", "arm64", "true");
  assert.equal(fail.exitCode, 1);
  assert.match(fail.message, /must run on linux x64/);
  assert.equal(platformGate(false, "linux", "arm64", "true").exitCode, 1);
});

// Wiring: the real script, run with no pnpm, must stop at the gate before it reads npm_execpath.
test("the script applies the gate", { skip: onImagePlatform() }, () => {
  const script = fileURLToPath(new URL("./third-party-notices.mjs", import.meta.url));
  // No CI variable unless a case sets it; SystemRoot keeps node alive on Windows.
  const run = (env, ...args) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, ...env } });
  const check = run({}, "--check");
  assert.equal(check.status, 0);
  assert.equal(check.stderr.trim().split("\n").length, 1);
  assert.match(check.stderr, /skipped/);
  const ciCheck = run({ CI: "true" }, "--check");
  assert.equal(ciCheck.status, 1);
  assert.match(ciCheck.stderr, /must run on linux x64/);
  const write = run({});
  assert.equal(write.status, 1);
  assert.match(write.stderr, /Refusing/);
});
