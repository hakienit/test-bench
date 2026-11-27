// TB-037 slice 037a, criteria 34 and 36 to 41: hard links and link rules of the worktree walk (criterion 35 is in apps/server).
// Windows: hard links and junctions run; file symlinks need a privilege and their cases skip with a reason.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createWorktree, linkModules, removeWorktree, revertHunks, worktreeDiff } from "./index.ts";

const win = process.platform === "win32";
const tampered = /worktree-tampered/;
let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb037a-links-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const exists = (path: string) => stat(path).then(() => true, () => false);
const folderLink = (target: string, path: string) => symlink(target, path, win ? "junction" : "dir");
const nlink = async (path: string) => (await stat(path)).nlink;

/** A repository with tracked notes.txt and tests/old.test.mjs, one worktree of it, and a folder outside both. */
async function fixture(name: string, ignore = "") {
  const repo = join(base, name + "-repo");
  await mkdir(join(repo, "tests"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "notes.txt"), "one\n");
  await writeFile(join(repo, "tests", "old.test.mjs"), "export const old = 1;\n");
  if (ignore) await writeFile(join(repo, ".gitignore"), ignore);
  git(repo, "add", ".");
  git(repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  const path = join(base, "worktrees", name);
  const branch = `test/ai-${name}-01234567`;
  await createWorktree({ repository: repo, path, branch, base: "main" });
  const outside = join(base, name + "-outside");
  await mkdir(outside, { recursive: true });
  return { repo, path, outside, done: () => removeWorktree(repo, path, branch) };
}

/** Puts a changed file in the worktree that shares its bytes with a file outside: a new one, or a tracked one rewritten. */
async function planted(kind: "new" | "modified", path: string, outside: string) {
  const secret = join(outside, "secret.txt");
  await writeFile(secret, "OUTSIDE BYTES\n");
  const file = kind === "new" ? "tests/linked.test.mjs" : "tests/old.test.mjs";
  if (kind === "modified") await rm(join(path, file));
  await link(secret, join(path, file));
  assert.equal(await nlink(secret), 2, "setup: the outside file has a second name");
  return { file, secret };
}

for (const kind of ["new", "modified"] as const) {
  test(`AC34: a ${kind} file hard-linked to a file outside the worktree gives worktree-tampered and no patch`, async () => {
    const { repo, path, outside, done } = await fixture("ac34-" + kind);
    try {
      // Control: an ordinary change is reviewed, so the refusal below comes from the link.
      await writeFile(join(path, "notes.txt"), "two\n");
      assert.deepEqual((await worktreeDiff(repo, path, "main")).files.map((file) => file.path), ["notes.txt"]);
      const { secret } = await planted(kind, path, outside);
      await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
      await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
      assert.equal(await readFile(secret, "utf8"), "OUTSIDE BYTES\n");
    } finally {
      await done();
    }
  });

  test(`AC36: revertHunks on a ${kind} file hard-linked to a file outside the worktree gives worktree-tampered`, async () => {
    const { repo, path, outside, done } = await fixture("ac36-" + kind);
    try {
      const { file, secret } = await planted(kind, path, outside);
      await assert.rejects(revertHunks(repo, path, "main", [{ file, hunk: 0 }], join(base, "tmp", `ac36-${kind}.patch`)), tampered);
      assert.equal(await nlink(join(path, file)), 2, "nothing was reverted");
      assert.equal(await readFile(secret, "utf8"), "OUTSIDE BYTES\n");
    } finally {
      await done();
    }
  });
}

test("AC37: an unchanged tracked file with link count 2 passes; only changed files count", async () => {
  const { repo, path, outside, done } = await fixture("ac37");
  try {
    await link(join(path, "notes.txt"), join(outside, "notes-alias.txt"));
    assert.equal(await nlink(join(path, "notes.txt")), 2, "setup: the tracked file has a second name");
    await writeFile(join(path, "tests", "new.test.mjs"), "export const added = 1;\n");
    for (const stage of [false, true]) {
      const diff = await worktreeDiff(repo, path, "main", stage);
      assert.deepEqual(diff.files.map((file) => file.path), ["tests/new.test.mjs"]);
      assert.match(diff.patch, /\+export const added/);
    }
  } finally {
    await done();
  }
});

test("AC38: a changed file hard-linked to another file inside the worktree is refused", async () => {
  const { repo, path, done } = await fixture("ac38");
  try {
    await writeFile(join(path, "tests", "a.test.mjs"), "export const a = 1;\n");
    assert.ok((await worktreeDiff(repo, path, "main")).files.length > 0, "control: the file alone is fine");
    await link(join(path, "tests", "a.test.mjs"), join(path, "tests", "b.test.mjs"));
    await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
    await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
  } finally {
    await done();
  }
});

// A cycle of two links. Linux: file symlinks. Windows: junctions, which need no privilege; the OS may refuse to create the cycle.
async function makeLoop(folder: string): Promise<{ links: string[]; skip?: string }> {
  const a = join(folder, "loop-a");
  const b = join(folder, "loop-b");
  try {
    if (win) {
      await folderLink(b, a);
      await folderLink(a, b);
    } else {
      await symlink(b, a);
      await symlink(a, b);
    }
  } catch (error) {
    return { links: [a, b], skip: `cannot create a link loop here: ${(error as Error).message}` };
  }
  const code = await stat(a).then(() => "", (error: NodeJS.ErrnoException) => error.code ?? "");
  if (!code || code === "ENOENT") return { links: [a, b], skip: `this OS reports the loop as ${code || "readable"}, not an error other than ENOENT` };
  return { links: [a, b] };
}

test("AC39: a link whose realpath fails with an error other than ENOENT (a loop) gives worktree-tampered", async (t) => {
  const { repo, path, done } = await fixture("ac39");
  let links: string[] = [];
  try {
    await writeFile(join(path, "notes.txt"), "two\n");
    assert.ok((await worktreeDiff(repo, path, "main")).files.length > 0, "control: the walk passes without the loop");
    const loop = await makeLoop(path);
    links = loop.links;
    if (loop.skip) return t.skip(loop.skip);
    await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
    await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
  } finally {
    for (const item of links) await rm(item, { force: true }).catch(() => undefined);
    await done();
  }
});

test("AC40: a dangling link (stat says ENOENT) is skipped as before", async (t) => {
  const { repo, path, outside, done } = await fixture("ac40");
  const links: string[] = [];
  try {
    // A folder link whose target is gone (a junction on Windows).
    const gone = join(outside, "gone");
    await mkdir(gone);
    await folderLink(gone, join(path, "dangling-folder"));
    links.push(join(path, "dangling-folder"));
    await rm(gone, { recursive: true });
    // A file symlink to nothing, where the OS lets this account make one.
    if (await symlink(join(outside, "missing.txt"), join(path, "dangling-file")).then(() => true, () => false)) links.push(join(path, "dangling-file"));
    else t.diagnostic("file symlinks need a privilege here; only the folder link ran");
    await writeFile(join(path, "notes.txt"), "two\n");
    const diff = await worktreeDiff(repo, path, "main");
    assert.ok(diff.files.some((file) => file.path === "notes.txt"));
    assert.ok((await worktreeDiff(repo, path, "main", true)).tree);
  } finally {
    for (const item of links) await rm(item, { force: true }).catch(() => undefined);
    await done();
  }
});

test("AC41: tests/.git as a link to a folder outside is refused though tests is ignored; a real nested repository there still passes", async () => {
  const { repo, path, outside, done } = await fixture("ac41", "tests/\n");
  const links: string[] = [];
  try {
    // A real repository made by git init in an ignored folder passes, and so does a plain folder named .git.
    await mkdir(join(path, "tests", "fixture"), { recursive: true });
    git(join(path, "tests", "fixture"), "init", "-q");
    await mkdir(join(path, "tests", ".git"));
    await writeFile(join(path, "notes.txt"), "two\n");
    assert.deepEqual((await worktreeDiff(repo, path, "main")).files.map((file) => file.path), ["notes.txt"]);
    await rm(join(path, "tests", ".git"), { recursive: true });

    // The same name as a junction (a symlink on Linux) to a folder outside the worktree.
    await mkdir(join(outside, "elsewhere"));
    await writeFile(join(outside, "elsewhere", "config"), "x\n");
    await folderLink(join(outside, "elsewhere"), join(path, "tests", ".git"));
    links.push(join(path, "tests", ".git"));
    await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
    await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
  } finally {
    for (const item of links) await rm(item, { force: true }).catch(() => undefined);
    await done();
  }
});

test("AC41: a link named .git in any case is refused, as a folder link and as a file link", async (t) => {
  const { repo, path, outside, done } = await fixture("ac41-case", "tests/\n");
  const links: string[] = [];
  try {
    await mkdir(join(outside, "elsewhere"));
    await writeFile(join(outside, "file.txt"), "x\n");
    for (const name of [".GIT", ".Git"]) {
      await mkdir(join(path, "tests", "deep"), { recursive: true });
      const at = join(path, "tests", "deep", name);
      await folderLink(join(outside, "elsewhere"), at);
      links.push(at);
      await assert.rejects(worktreeDiff(repo, path, "main"), tampered, `folder link ${name}`);
      await rm(at);
      links.pop();
    }
    const file = join(path, "tests", ".git");
    if (await symlink(join(outside, "file.txt"), file).then(() => true, () => false)) {
      links.push(file);
      await assert.rejects(worktreeDiff(repo, path, "main"), tampered, "file link .git");
    } else t.diagnostic("file symlinks need a privilege here; the file-link variant was skipped");
    assert.ok(await exists(join(outside, "file.txt")));
  } finally {
    for (const item of links) await rm(item, { force: true }).catch(() => undefined);
    await done();
  }
});

// Round 2. The bytes carry no newline, so no line-ending filter can change the blob id.
/** The id git would give the file's bytes; `git cat-file -e` on it must fail while nothing stored them. */
function assertNotStored(repo: string, secret: string, what: string) {
  const id = git(repo, "hash-object", "-t", "blob", "--no-filters", secret).trim();
  assert.throws(() => git(repo, "cat-file", "-e", id), `${what}: the outside bytes (${id}) must not be in the object store`);
}

for (const [rule, ignore] of [["node_modules/", "node_modules/\n"], ["/node_modules", "/node_modules\n"], ["no ignore rule", ""]] as const) {
  test(`AC34 (hidden path): a hard link at pkg/node_modules is refused by diff, revertHunks and linkModules and never stored (${rule})`, async () => {
    const { repo, path, outside, done } = await fixture("hidden-" + (ignore.replace(/\W/g, "") || "none"), ignore);
    try {
      const secret = join(outside, "secret.txt");
      await writeFile(secret, "OUTSIDE-BYTES-hidden");
      await writeFile(join(path, "tests", "old.test.mjs"), "export const old = 2;\n"); // a real hunk for revertHunks
      await mkdir(join(path, "pkg"));
      await link(secret, join(path, "pkg", "node_modules"));
      assert.equal(await nlink(secret), 2, "setup: the outside file has a second name");
      await assert.rejects(worktreeDiff(repo, path, "main"), tampered, "diff");
      await assert.rejects(worktreeDiff(repo, path, "main", true), tampered, "staged diff");
      await assert.rejects(revertHunks(repo, path, "main", [{ file: "tests/old.test.mjs", hunk: 0 }], join(base, "tmp", "hidden.patch")), tampered, "revertHunks");
      await assert.rejects(linkModules(repo, path), tampered, "linkModules");
      assertNotStored(repo, secret, rule);
      assert.equal(await readFile(join(path, "tests", "old.test.mjs"), "utf8"), "export const old = 2;\n", "revertHunks changed nothing");
    } finally {
      await done();
    }
  });
}

test("AC34 (hidden path): a regular file named pkg/node_modules is a staged path nobody sees, so it is refused", async () => {
  const { repo, path, done } = await fixture("hidden-regular", "node_modules/\n");
  try {
    await mkdir(join(path, "pkg"));
    await writeFile(join(path, "pkg", "node_modules"), "not a folder\n");
    await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
    await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
    await assert.rejects(linkModules(repo, path), tampered);
  } finally {
    await done();
  }
});

test("AC34 (hidden path): files inside a nested pkg/node_modules folder are shown as before, and a hard link among them is refused", async () => {
  const { repo, path, outside, done } = await fixture("hidden-folder");
  try {
    await mkdir(join(path, "pkg", "node_modules"), { recursive: true });
    await writeFile(join(path, "pkg", "node_modules", "x.js"), "export const x = 1;\n");
    const diff = await worktreeDiff(repo, path, "main", true);
    assert.deepEqual(diff.files.map((file) => file.path), ["pkg/node_modules/x.js"]);
    assert.match(diff.patch, /\+export const x = 1;/);
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "OUTSIDE-BYTES-nested");
    await link(secret, join(path, "pkg", "node_modules", "y.js"));
    await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
    await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
    assertNotStored(repo, secret, "nested folder");
  } finally {
    await done();
  }
});

for (const kind of ["new", "modified"] as const) {
  test(`AC34 (before add): after a refusal the outside bytes of a ${kind} hard-linked file are not in the main repository's object store`, async () => {
    const { repo, path, outside, done } = await fixture("preadd-" + kind);
    try {
      const secret = join(outside, "secret.txt");
      await writeFile(secret, "OUTSIDE-BYTES-" + kind);
      const file = kind === "new" ? "tests/linked.test.mjs" : "tests/old.test.mjs";
      if (kind === "modified") await rm(join(path, file));
      await link(secret, join(path, file));
      assertNotStored(repo, secret, "before any call");
      await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
      assertNotStored(repo, secret, "worktreeDiff");
      await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
      assertNotStored(repo, secret, "worktreeDiff staged");
      await assert.rejects(revertHunks(repo, path, "main", [{ file, hunk: 0 }], join(base, "tmp", `preadd-${kind}.patch`)), tampered);
      assertNotStored(repo, secret, "revertHunks");
      await assert.rejects(linkModules(repo, path), tampered);
      assertNotStored(repo, secret, "linkModules");
    } finally {
      await done();
    }
  });
}
