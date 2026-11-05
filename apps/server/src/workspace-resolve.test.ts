import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// TB-030 contract D: the packaged server has no node_modules links, so the hook maps `@test-bench/*` to the workspace folders.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const { resolveWorkspace } = (await import(new URL("./workspace-resolve.mjs", import.meta.url).href)) as {
  resolveWorkspace: (specifier: string, root?: string) => string | null;
};
let base = "";

before(async () => {
  // A root whose `evil` package exports a file outside it.
  base = await mkdtemp(join(tmpdir(), "tb-resolve-"));
  await mkdir(join(base, "root", "packages", "evil"), { recursive: true });
  await writeFile(join(base, "root", "packages", "evil", "package.json"), JSON.stringify({ exports: { ".": "../../../outside.ts", "./ok": "./src/ok.ts" } }));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

test("workspace names and subpaths map to the package folders through their exports", () => {
  const url = (path: string) => pathToFileURL(join(ROOT, path)).href;
  assert.equal(resolveWorkspace("@test-bench/core"), url("packages/core/src/index.ts"));
  assert.equal(resolveWorkspace("@test-bench/reports/model"), url("packages/reports/src/model.ts"));
  assert.equal(resolveWorkspace("@test-bench/server"), url("apps/server/src/server.ts"));
  assert.equal(resolveWorkspace("@test-bench/server/main"), url("apps/server/src/main.ts"));
  assert.equal(resolveWorkspace("@test-bench/evil/ok", join(base, "root")), pathToFileURL(join(base, "root", "packages", "evil", "src", "ok.ts")).href);
});

test("anything else goes to the default resolution", () => {
  for (const specifier of ["node:fs", "typescript", "@test-bench/missing", "@test-bench/reports/nope", "@test-bench/../core", "@test-bench/core/../../x", "./local.ts"])
    assert.equal(resolveWorkspace(specifier), null, specifier);
});

test("an export that points outside the root is refused", () => {
  assert.throws(() => resolveWorkspace("@test-bench/evil", join(base, "root")), /outside the root/);
});
