import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { allowed, disallowed, pnpmCommand } from "./licence-check.mjs";

test("reads SPDX OR and AND expressions", () => {
  assert.equal(allowed("(MIT OR GPL-3.0-or-later)"), true);
  assert.equal(allowed("(MIT AND Zlib)"), true);
  assert.equal(allowed("(MIT AND GPL-3.0)"), false);
  assert.equal(allowed("GPL-3.0 OR AGPL-3.0"), false);
  // Parentheses group: AND still needs the GPL part allowed.
  assert.equal(allowed("GPL-3.0 AND (MIT OR ISC)"), false);
  assert.equal(allowed("(MIT OR ISC) AND Zlib"), true);
  assert.equal(allowed("MIT OR (GPL-3.0 AND ISC)"), true);
  assert.equal(allowed("((GPL-3.0 OR MIT) AND (ISC OR AGPL-3.0))"), true);
  assert.equal(allowed("(GPL-3.0) OR (AGPL-3.0 AND MIT)"), false);
});

test("lists only packages outside the permissive allowlist", () => {
  assert.deepEqual(
    disallowed({
      MIT: [{ name: "react" }],
      "OFL-1.1": [{ name: "@fontsource-variable/inter" }],
      "GPL-3.0": [{ name: "copyleft-lib" }],
      Unknown: [{ name: "mystery" }],
    }),
    ["copyleft-lib (GPL-3.0)", "mystery (Unknown)"],
  );
});

test("runs a JS pnpm entry through node and a native pnpm binary directly", () => {
  const args = ["-r", "licenses", "list", "--prod", "--json"];
  for (const file of ["/x/pnpm.js", "/x/pnpm.cjs", "C:\\x\\pnpm.MJS"])
    assert.deepEqual(pnpmCommand(file, args), [process.execPath, [file, ...args]]);
  assert.deepEqual(pnpmCommand("/opt/homebrew/bin/pnpm", args), ["/opt/homebrew/bin/pnpm", args]);
  assert.deepEqual(pnpmCommand("C:\\x\\pnpm.exe", args), ["C:\\x\\pnpm.exe", args]);
});

test("licence check and notices refuse to run outside pnpm", () => {
  // Off linux x64 the notices script stops at its platform gate first (third-party-notices.test.mjs).
  const scripts = [["licence-check.mjs", "pnpm licences"]];
  if (process.platform === "linux" && process.arch === "x64") scripts.push(["third-party-notices.mjs", "pnpm notices"]);
  for (const [script, command] of scripts) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    assert.notEqual(result.status, 0, script);
    assert.match(result.stderr, new RegExp("Run through pnpm: " + command), script);
  }
});

test("licence check refuses outside pnpm when started through a symlinked path", async () => {
  // Without realpath the main block was skipped and the script exited 0 doing nothing.
  const root = await mkdtemp(join(tmpdir(), "licence-check-"));
  try {
    await mkdir(join(root, "real", "scripts"), { recursive: true });
    await copyFile(fileURLToPath(new URL("licence-check.mjs", import.meta.url)), join(root, "real", "scripts", "licence-check.mjs"));
    await symlink(join(root, "real"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const result = spawnSync(process.execPath, [join(root, "link", "scripts", "licence-check.mjs")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Run through pnpm: pnpm licences/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
