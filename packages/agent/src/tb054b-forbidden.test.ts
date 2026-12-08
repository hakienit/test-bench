import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorktree, forbiddenChange, treeDiff, worktreeDiff } from "./index.ts";

test("TB-054b criterion 34: test files and helpers inside the working folder are allowed", () => {
  const allowed = ["e2e/login.spec.ts", "e2e/a.test.tsx", "e2e/helpers/sign-in.mts", "e2e/h.cts", "e2e/h.js", "e2e/h.jsx", "e2e/h.mjs", "e2e/h.cjs", "e2e/data/users.json", "e2e/types.d.ts"];
  assert.equal(forbiddenChange(allowed, "e2e"), null);
  // The folder as a suite may store it: a trailing separator, Windows separators, or the repository root.
  assert.equal(forbiddenChange(allowed, "e2e/"), null);
  assert.equal(forbiddenChange(["tests/web/a.spec.ts"], "tests\\web"), null);
  // At the repository root only test-shaped paths pass: a test file name, or a file below a test folder at any depth.
  assert.equal(forbiddenChange(["a.spec.ts", "src/a.test.ts", "src/foo.test.ts", "tests/login.spec.ts", "tests/helpers/sign-in.ts", "e2e/pages/login.ts", "tests/pages/login.ts", "packages/web/test/h.mjs", "src/__tests__/data.json"], ""), null);
  assert.equal(forbiddenChange([], "e2e"), null);
});

test("TB-054b criterion 34: every refused shape is named, the first in order", () => {
  const refused: Array<[string, string]> = [
    ["src/app.ts", "e2e"], // outside the folder
    ["e2e-evil/a.spec.ts", "e2e"], // a sibling with the folder's name as a prefix
    ["e2e", "e2e"], // the folder itself
    ["e2e/.env", "e2e"],
    ["e2e/.auth/state.json", "e2e"],
    [".github/workflows/ci.json", ""],
    [".gitlab-ci.yml", ""],
    ["e2e/node_modules/x/index.js", "e2e"],
    ["e2e/Node_Modules/x/index.js", "e2e"],
    ["e2e/notes.md", "e2e"],
    ["e2e/a.spec.TS", "e2e"],
    ["e2e/Makefile", "e2e"],
    ["e2e/run.sh", "e2e"],
    ["e2e/package.json", "e2e"],
    ["e2e/Package.JSON", "e2e"],
    ["e2e/package-lock.json", "e2e"],
    ["pnpm-lock.yaml", ""],
    ["yarn.lock", ""],
    ["bun.lockb", ""],
    ["e2e/playwright.config.ts", "e2e"],
    ["e2e/eslint.config.mjs", "e2e"],
    ["e2e/tsconfig.json", "e2e"],
    ["e2e/tsconfig.e2e.json", "e2e"],
    // numstat shows a rename as one line; the new side here leaves the folder.
    ["e2e/a.spec.ts => src/a.ts", "e2e"],
    ["e2e/{a.ts => b.ts}", "e2e"],
  ];
  for (const [path, dir] of refused) assert.equal(forbiddenChange([path], dir), path, path);
  assert.equal(forbiddenChange(["e2e/ok.spec.ts", "src/a.ts", "package.json"], "e2e"), "src/a.ts");
});

test("TB-054b criterion 34: with the suite at the repository root, application source is refused", () => {
  for (const path of ["src/api/session.ts", "app.ts", "server/index.js", "src/data.json", "testing/a.ts", "e2e.ts", "src/latest.ts", "tests", "e2e/tsconfig.json", "tests/package.json", "e2e/.env", "tests/node_modules/x/a.js", "tests/notes.md"])
    assert.equal(forbiddenChange([path], ""), path, path);
  assert.equal(forbiddenChange(["tests/login.spec.ts", "src/api/session.ts"], ""), "src/api/session.ts");
  // A file-based router serves anything below app or pages, test-shaped or not.
  for (const path of ["app/test/page.tsx", "pages/api/test/route.ts", "pages/home.test.tsx", "src/app/x.test.ts", "src/pages/a.test.ts", "packages/web/test/pages/a.ts"])
    assert.equal(forbiddenChange([path], ""), path, path);
  // Page objects under a top-level test folder are no route.
  assert.equal(forbiddenChange(["tests/login.spec.ts", "src/foo.test.ts", "tests/apps/a.spec.ts", "tests/pages/login.ts", "e2e/pages/login.ts", "e2e/app/a.spec.ts"], ""), null);
  // The same source file inside a non-empty working folder keeps the prefix rule.
  assert.equal(forbiddenChange(["src/api/session.ts"], "src"), null);
});

test("TB-054b criterion 34: a file moved out of the working folder shows as a delete plus an add, and the add is refused", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-forbidden-"));
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    const repo = join(base, "repo");
    await mkdir(join(repo, "e2e"), { recursive: true });
    // Enough lines that git would pair the two paths as a rename.
    await writeFile(join(repo, "e2e", "a.spec.ts"), Array.from({ length: 20 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n");
    run(repo, "init", "-q", "-b", "main");
    run(repo, "add", ".");
    run(repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", "init");
    const path = join(base, "worktrees", "job");
    await createWorktree({ repository: repo, path, branch: "test/ai-move", base: "main" });
    await mkdir(join(path, "src"));
    await rename(join(path, "e2e", "a.spec.ts"), join(path, "src", "a.ts"));
    const diff = await worktreeDiff(repo, path, "main", true);
    assert.deepEqual(diff.files.map((file) => file.path).sort(), ["e2e/a.spec.ts", "src/a.ts"]);
    assert.doesNotMatch(diff.patch, /^rename (from|to) /m);
    assert.equal(forbiddenChange(diff.files.map((file) => file.path), "e2e"), "src/a.ts");
    // The reviewed tree reads the same, so commit and verify count the same files and hunks.
    assert.deepEqual((await treeDiff(repo, "main", diff.tree!)).files.map((file) => file.path).sort(), ["e2e/a.spec.ts", "src/a.ts"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
