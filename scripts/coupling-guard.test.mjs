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

test("a missing denylist only warns, in CI too; a denylisted name fails", async () => {
  // A copy in an empty folder scans only that folder, which has no private denylist.
  const root = await mkdtemp(join(tmpdir(), "coupling-guard-"));
  try {
    await mkdir(join(root, "scripts"));
    await copyFile(fileURLToPath(new URL("coupling-guard.mjs", import.meta.url)), join(root, "scripts", "coupling-guard.mjs"));
    const run = (env) => spawnSync(process.execPath, [join(root, "scripts", "coupling-guard.mjs")], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, encoding: "utf8" });
    for (const env of [{}, { CI: "true" }]) {
      const result = run(env);
      assert.equal(result.status, 0);
      assert.match(result.stderr, /generic checks only/);
    }
    assert.equal(run({ CI: "true", TEST_BENCH_DENYLIST: "acme corp" }).status, 0);
    await writeFile(join(root, "notes.md"), "made for Acme Corp\n");
    assert.equal(run({ CI: "true", TEST_BENCH_DENYLIST: "acme corp" }).status, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the guard scans when started through a symlinked path", async () => {
  // Without realpath the main block was skipped and the guard exited 0 without scanning; a denylisted name must fail.
  const root = await mkdtemp(join(tmpdir(), "coupling-guard-"));
  try {
    await mkdir(join(root, "real", "scripts"), { recursive: true });
    await copyFile(fileURLToPath(new URL("coupling-guard.mjs", import.meta.url)), join(root, "real", "scripts", "coupling-guard.mjs"));
    await writeFile(join(root, "real", "notes.md"), "made for Acme Corp\n");
    await symlink(join(root, "real"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const result = spawnSync(process.execPath, [join(root, "link", "scripts", "coupling-guard.mjs")], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CI: "true", TEST_BENCH_DENYLIST: "acme corp" },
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

test("TB-037 AC18: an SVG is scanned, so a denylisted name in brand/logo.svg fails the guard", async () => {
  const root = await mkdtemp(join(tmpdir(), "coupling-guard-"));
  try {
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "brand"));
    await copyFile(fileURLToPath(new URL("coupling-guard.mjs", import.meta.url)), join(root, "scripts", "coupling-guard.mjs"));
    const run = () =>
      spawnSync(process.execPath, [join(root, "scripts", "coupling-guard.mjs")], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CI: "true", TEST_BENCH_DENYLIST: "acme corp" },
        encoding: "utf8",
      });
    await writeFile(join(root, "brand", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"></svg>\n');
    assert.equal(run().status, 0);
    await writeFile(join(root, "brand", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">\n<!-- Acme Corp -->\n</svg>\n');
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /coupling: brand\/logo\.svg:2/);
    assert.deepEqual(await findCoupling(root, [/acme corp/i]), ["brand/logo.svg:2"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
