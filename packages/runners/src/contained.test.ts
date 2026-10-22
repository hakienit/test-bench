import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { readContained } from "./contained.ts";

let base: string;
let root: string;

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-contained-")));
  root = join(base, "run");
  await mkdir(join(root, "sub"), { recursive: true });
  await writeFile(join(root, "sub", "report.json"), "{}");
  await writeFile(join(base, "bench.db"), "secret database");
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

// Windows may refuse symlinks without privileges: those checks are skipped there.
const link = (target: string, path: string, type?: "dir") => symlink(target, path, type).then(() => true, () => false);

test("reads a regular file inside the root, within the limit", async () => {
  assert.equal((await readContained(join(root, "sub", "report.json"), root, 10))?.toString(), "{}");
  assert.equal(await readContained(join(root, "sub", "report.json"), root, 1), null, "over the limit");
  assert.equal(await readContained(join(root, "missing.json"), root, 10), null);
  assert.equal(await readContained(join(root, "sub"), root, 10), null, "a directory");
  assert.equal(await readContained(join(root, "..", "bench.db"), root, 100), null, "a path out of the root");
  assert.equal(await readContained(join(root, "sub", "report.json"), join(base, "gone"), 10), null, "a missing root");
});

test("refuses a symlink at the last step and a linked folder out of the root", async (t) => {
  if (!(await link(join(base, "bench.db"), join(root, "leak.png")))) return t.skip("no symlink privilege");
  assert.equal(await readContained(join(root, "leak.png"), root, 100), null);
  assert.ok(await link(base, join(root, "up"), "dir"));
  assert.equal(await readContained(join(root, "up", "bench.db"), root, 100), null);
  // A link that stays inside the root is still a link at the last step.
  assert.ok(await link(join(root, "sub", "report.json"), join(root, "same.json")));
  assert.equal(await readContained(join(root, "same.json"), root, 100), null);
});

test("a FIFO is refused without blocking the reader", { skip: process.platform !== "linux" }, async () => {
  execFileSync("mkfifo", [join(root, "pipe.json")]);
  assert.equal(await readContained(join(root, "pipe.json"), root, 100), null);
});
