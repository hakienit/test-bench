import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// TB-016: the container check starts Docker, so these tests only reach its usage error and its import path.
const source = fileURLToPath(new URL("../packages/runners/e2e/hosted-runs.mjs", import.meta.url));
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };

/** Copies the script to <root>/real/scripts and links <root>/link to <root>/real; the fn gets the real, linked and importer paths. */
async function withCopy(fn) {
  const root = await mkdtemp(join(tmpdir(), "hosted-runs-"));
  try {
    await mkdir(join(root, "real", "scripts"), { recursive: true });
    const real = join(root, "real", "scripts", "hosted-runs.mjs");
    await copyFile(source, real);
    await symlink(join(root, "real"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const importer = join(root, "real", "importer.mjs");
    await writeFile(importer, `import ${JSON.stringify(pathToFileURL(real).href)};\n`);
    return await fn({ real, link: join(root, "link", "scripts", "hosted-runs.mjs"), importer });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const start = (...args) => spawnSync(process.execPath, args, { env, encoding: "utf8" });

test("AC8: started through a symlinked path with no argument, it prints the usage and exits 2", async () => {
  // Without realpath the main block was skipped and the script exited 0 having checked nothing.
  await withCopy(({ link }) => {
    const result = start(link);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.ok(result.stderr.startsWith("Usage: node hosted-runs.mjs <image>"), result.stderr);
  });
});

test("AC9: started by its real path with no argument, it prints the usage and exits 2", async () => {
  await withCopy(({ real }) => {
    const result = start(real);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.ok(result.stderr.startsWith("Usage: node hosted-runs.mjs <image>"), result.stderr);
  });
});

test("AC10: a module that imports the script prints nothing and exits 0", async () => {
  await withCopy(({ importer }) => {
    const result = start(importer);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  });
});
