import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findCoupling, GENERIC_PATTERNS, loadDenylist, parseDenylist } from "./coupling-guard.mjs";

test("reports generic coupling and denylisted names outside skipped folders", async () => {
  const root = await mkdtemp(join(tmpdir(), "coupling-guard-"));
  try {
    await mkdir(join(root, "apps/server"), { recursive: true });
    await mkdir(join(root, "private"), { recursive: true });
    await mkdir(join(root, "packages/ui/storybook-static"), { recursive: true });
    await writeFile(join(root, "apps/server/clean.mjs"), 'import x from "../../../examples/a.mjs";\n');
    await writeFile(join(root, "apps/server/out.mjs"), 'import y from "../../../../other-repo/a.mjs";\n');
    await writeFile(join(root, "apps/server/shared.mjs"), 'const a = 1;\nimport x from "@shared/utils/cx";\n');
    await writeFile(join(root, "apps/server/client.ts"), "// built for Acme Corp\n");
    await writeFile(join(root, "private/denylist.txt"), "# private\nacme corp\n");
    await writeFile(join(root, "private/notes.md"), "Acme Corp details\n");
    await writeFile(join(root, "packages/ui/storybook-static/x.js"), "acme corp\n");

    assert.deepEqual((await findCoupling(root)).sort(), ["apps/server/out.mjs:1", "apps/server/shared.mjs:2"]);
    const denylist = await loadDenylist(root, {});
    assert.deepEqual((await findCoupling(root, [...GENERIC_PATTERNS, ...denylist])).sort(), [
      "apps/server/client.ts:1",
      "apps/server/out.mjs:1",
      "apps/server/shared.mjs:2",
    ]);
    assert.equal((await loadDenylist(root, { TEST_BENCH_DENYLIST: "one\ntwo" })).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing denylist fails in CI and only warns locally", async () => {
  // A copy in an empty folder scans only that folder, which has no private denylist.
  const root = await mkdtemp(join(tmpdir(), "coupling-guard-"));
  try {
    await mkdir(join(root, "scripts"));
    await copyFile(fileURLToPath(new URL("coupling-guard.mjs", import.meta.url)), join(root, "scripts", "coupling-guard.mjs"));
    const run = (env) => spawnSync(process.execPath, [join(root, "scripts", "coupling-guard.mjs")], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env } }).status;
    assert.equal(run({}), 0);
    assert.equal(run({ CI: "true" }), 1);
    assert.equal(run({ CI: "true", TEST_BENCH_DENYLIST: "acme corp" }), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the guard scans when started through a symlinked path", async () => {
  // Without realpath the main block was skipped and the guard exited 0 without scanning; CI with no denylist must exit 1.
  const root = await mkdtemp(join(tmpdir(), "coupling-guard-"));
  try {
    await mkdir(join(root, "real", "scripts"), { recursive: true });
    await copyFile(fileURLToPath(new URL("coupling-guard.mjs", import.meta.url)), join(root, "real", "scripts", "coupling-guard.mjs"));
    await symlink(join(root, "real"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const result = spawnSync(process.execPath, [join(root, "link", "scripts", "coupling-guard.mjs")], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CI: "true" },
    });
    assert.equal(result.status, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseDenylist skips blanks and comments and ignores case", () => {
  const patterns = parseDenylist("# c\n\nfoo\\b\n");
  assert.equal(patterns.length, 1);
  assert.ok(patterns[0].test("FOO bar"));
});
