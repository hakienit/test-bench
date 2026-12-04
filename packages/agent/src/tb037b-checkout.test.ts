// TB-037 slice 037b: checkoutTree, removeCheckout and treeDiff (criterion 32, and the contract of the git functions behind 19 to 29).
// Trees are built with hash-object and mktree, so they can hold what an agent could stage (an escaping link) without touching a disk.
// Windows: file symlinks need a privilege, so an in-folder link may come out as a file holding its target text (core.symlinks off); both are accepted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { checkoutTree, commitWorktree, createWorktree, keepStagedOnly, removeCheckout, removeCheckoutSync, removeWorktree, revertHunks, treeDiff, worktreeDiff } from "./index.ts";

const win = process.platform === "win32";
const tampered = /worktree-tampered/;
let base: string;
let repo: string;
let main: string;
let seq = 0;

const git = (cwd: string, args: string[], input?: string) => execFileSync("git", args, { cwd, encoding: "utf8", input });
/** A checked-out file as text: git may write CRLF here (core.autocrlf), which is not what these tests look at. */
const lf = async (path: string) => (await readFile(path, "utf8")).replace(/\r\n/g, "\n");
const exists = (path: string) => lstat(path).then(() => true, () => false);
const folderLink = (target: string, path: string) => symlink(target, path, win ? "junction" : "dir");
/** A path in this test's own scratch area that does not exist yet. */
const fresh = (name: string) => join(base, `${name}-${++seq}`);

async function files(folder: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(folder, prefix), { withFileTypes: true })) {
    if (entry.name === "node_modules" && !prefix) continue;
    if (entry.isDirectory()) found.push(...(await files(folder, prefix + entry.name + "/")));
    else found.push(prefix + entry.name);
  }
  return found.sort();
}

/** The target text of a link, or the content of the file git wrote in its place where links are off. */
async function linkText(path: string) {
  return (await lstat(path)).isSymbolicLink() ? await readlink(path) : await lf(path);
}

type Entries = Record<string, ["100644" | "100755" | "120000", string]>;
/** A tree object written with hash-object and mktree: `entries` maps a path to its mode and content (the target text of a link). */
function makeTree(entries: Entries): string {
  const level = (prefix: string): string => {
    const lines: string[] = [];
    const dirs = new Set<string>();
    for (const [path, [mode, content]] of Object.entries(entries)) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) lines.push(`${mode} blob ${git(repo, ["hash-object", "-w", "--stdin"], content).trim()}\t${rest}`);
      else dirs.add(rest.slice(0, slash));
    }
    for (const dir of dirs) lines.push(`040000 tree ${level(prefix + dir + "/")}\t${dir}`);
    return git(repo, ["mktree"], lines.join("\n") + "\n").trim();
  };
  return level("");
}

/** A junction written as a volume-GUID path to a folder of this test (lstat does not call it a link). Never the volume root. False where it cannot be made. */
function guidJunction(link: string, target: string): boolean {
  if (!win) return false;
  try {
    const volume = execFileSync("mountvol", [target.slice(0, 2), "/L"], { encoding: "utf8" }).trim();
    execFileSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "mklink", "/J", link, volume + target.slice(3)], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb037b-checkout-"));
  repo = join(base, "repo");
  await mkdir(join(repo, "tests"), { recursive: true });
  await mkdir(join(repo, "node_modules", "dep"), { recursive: true });
  await writeFile(join(repo, "node_modules", "dep", "index.js"), "keep me\n");
  await writeFile(join(repo, "notes.txt"), "one\n");
  await writeFile(join(repo, "tests", "old.test.mjs"), "export const old = 1;\n");
  await writeFile(join(repo, ".gitignore"), "node_modules\n");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init"]);
  main = git(repo, ["rev-parse", "HEAD^{tree}"]).trim();
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

const BASE_FILES: Entries = { "notes.txt": ["100644", "one\n"], "tests/old.test.mjs": ["100644", "export const old = 1;\n"], ".gitignore": ["100644", "node_modules\n"] };

test("checkoutTree: writes exactly the files of the tree, nothing from anywhere else, and links the main checkout's node_modules", async () => {
  const folder = fresh("plain");
  const tree = makeTree({ ...BASE_FILES, "tests/new.test.mjs": ["100644", "export const added = 1;\n"] });
  await checkoutTree(repo, tree, folder);
  try {
    assert.deepEqual(await files(folder), git(repo, ["ls-tree", "-r", "--name-only", tree]).trim().split("\n").sort());
    assert.equal(await lf(join(folder, "tests", "new.test.mjs")), "export const added = 1;\n");
    assert.equal(await readFile(join(folder, "node_modules", "dep", "index.js"), "utf8"), "keep me\n");
    assert.equal(await realpath(join(folder, "node_modules")), await realpath(join(repo, "node_modules")));
  } finally {
    await removeCheckout(folder);
  }
});

const ESCAPES: Array<[string, string, string]> = [
  ["a relative target above the folder", "link", "../outside.txt"],
  ["a relative target that climbs out from a subfolder", "docs/link", "../../outside.txt"],
  ["an absolute target (/x)", "link", "/outside/secret.txt"],
  ["a rooted target on the current drive (\\x)", "link", "\\outside\\secret.txt"],
  ["a drive target (C:\\x)", "link", "C:\\outside\\secret.txt"],
  ["a drive-relative target (C:x)", "link", "C:secret.txt"],
  ["a UNC target (\\\\host\\x)", "link", "\\\\host\\share\\secret.txt"],
];
for (const [label, name, target] of ESCAPES) {
  test(`AC32: a symlink entry with ${label} gives worktree-tampered and no folder`, async () => {
    const folder = fresh("escape");
    const tree = makeTree({ ...BASE_FILES, "docs/readme.txt": ["100644", "docs\n"], [name]: ["120000", target] });
    await assert.rejects(checkoutTree(repo, tree, folder), tampered);
    assert.equal(await exists(folder), false, "no folder was made");
  });
}

test("AC32: in-folder links stay as they are, next to files of the same tree", async () => {
  const folder = fresh("inside");
  const tree = makeTree({
    ...BASE_FILES,
    "docs/readme.txt": ["100644", "docs\n"],
    "file-link": ["120000", "docs/readme.txt"],
    "docs/up-link": ["120000", "../notes.txt"],
    "dir-link": ["120000", "docs"],
  });
  await checkoutTree(repo, tree, folder);
  try {
    assert.equal(await linkText(join(folder, "file-link")), "docs/readme.txt");
    assert.equal(await linkText(join(folder, "docs", "up-link")), "../notes.txt");
    assert.equal(await linkText(join(folder, "dir-link")), "docs");
    assert.equal(await lf(join(folder, "docs", "readme.txt")), "docs\n");
    if ((await lstat(join(folder, "file-link"))).isSymbolicLink()) assert.equal(await lf(join(folder, "file-link")), "docs\n", "a link that can be made points at the file");
  } finally {
    await removeCheckout(folder);
  }
});

test("checkoutTree: a value that is not a tree is refused invalid-tree and makes no folder", async () => {
  const blob = git(repo, ["hash-object", "-w", "--stdin"], "x\n").trim();
  const commit = git(repo, ["rev-parse", "HEAD"]).trim();
  for (const tree of ["--help", "HEAD", "main", blob, commit, main.toUpperCase(), main.slice(0, 12)]) {
    const folder = fresh("invalid");
    await assert.rejects(checkoutTree(repo, tree, folder), /invalid-tree/, tree);
    assert.equal(await exists(folder), false, tree);
  }
  const folder = fresh("missing");
  await assert.rejects(checkoutTree(repo, "0".repeat(40), folder));
  assert.equal(await exists(folder), false);
});

test("checkoutTree: a folder that already exists is an error and is left as it was", async () => {
  const folder = fresh("existing");
  await mkdir(folder);
  await writeFile(join(folder, "canary.txt"), "mine\n");
  await assert.rejects(checkoutTree(repo, makeTree(BASE_FILES), folder));
  assert.equal(await readFile(join(folder, "canary.txt"), "utf8"), "mine\n");
  assert.deepEqual(await readdir(folder), ["canary.txt"]);
  await rm(folder, { recursive: true });
});

test("checkoutTree reads only git objects: a tampered agent worktree changes nothing", async () => {
  const path = fresh("agent-worktree");
  const branch = "test/ai-tb037b-01234567";
  await createWorktree({ repository: repo, path, branch, base: "main" });
  const folder = fresh("from-objects");
  try {
    await writeFile(join(path, "notes.txt"), "two\n");
    const tree = (await worktreeDiff(repo, path, "main", true)).tree!;
    // What an agent could do afterwards: a pointer to a git directory of its own, attributes and a new file.
    await rm(join(path, ".git"));
    await writeFile(join(path, ".git"), "gitdir: evil\n");
    await writeFile(join(path, ".gitattributes"), "* filter=evil\n");
    await writeFile(join(path, "notes.txt"), "three, after the review\n");
    await checkoutTree(repo, tree, folder);
    assert.equal(await lf(join(folder, "notes.txt")), "two\n");
    assert.equal(await exists(join(folder, ".gitattributes")), false);
  } finally {
    await removeCheckout(folder);
    await rm(join(path, ".git"), { force: true });
    await removeWorktree(repo, path, branch);
  }
});

async function reviewed(name: string, change: (path: string) => Promise<void>) {
  const path = fresh(name);
  const branch = `test/ai-${name}-01234567`;
  await createWorktree({ repository: repo, path, branch, base: "main" });
  await change(path);
  return { path, branch, diff: await worktreeDiff(repo, path, "main", true), done: () => removeWorktree(repo, path, branch) };
}

test("treeDiff equals the staged diff of the same change (modified, deleted, new in a new folder, a space in the name)", async () => {
  const { diff, done } = await reviewed("tree-diff", async (path) => {
    await writeFile(join(path, "notes.txt"), "two\n");
    await rm(join(path, "tests", "old.test.mjs"));
    await mkdir(join(path, "a b"));
    await writeFile(join(path, "a b", "c.mjs"), "export const c = 1;\n");
    await writeFile(join(path, "tests", "new.test.mjs"), "export const added = 1;\n");
  });
  try {
    assert.deepEqual(diff.files.map((file) => file.path).sort(), ["a b/c.mjs", "notes.txt", "tests/new.test.mjs", "tests/old.test.mjs"]);
    const shown = await treeDiff(repo, "main", diff.tree!);
    assert.deepEqual(shown, diff);
    assert.equal(shown.tree, diff.tree);
  } finally {
    await done();
  }
});

test("treeDiff truncates a big patch as worktreeDiff does", async () => {
  const { diff, done } = await reviewed("tree-diff-big", async (path) => {
    await writeFile(join(path, "big.txt"), ("x".repeat(99) + "\n").repeat(22_000)); // 2.2 MB: above the 2 MiB patch limit, below git's buffer
  });
  try {
    assert.equal(diff.truncated, true, "setup: the staged diff is truncated");
    assert.deepEqual(await treeDiff(repo, "main", diff.tree!), diff);
  } finally {
    await done();
  }
});

test("treeDiff hides a root node_modules folder and a file named node_modules, as the staged diff does, and keeps the rest", async () => {
  const tree = makeTree({ ...BASE_FILES, "node_modules/x.js": ["100644", "x\n"], "lib/node_modules": ["100644", "z\n"], "pkg/node_modules/z.js": ["100644", "z\n"], "y.txt": ["100644", "y\n"] });
  const shown = await treeDiff(repo, "main", tree);
  // A folder named node_modules below the root is shown (as worktreeDiff shows it); only the root folder and a file of that name are hidden.
  assert.deepEqual(shown.files.map((file) => file.path), ["pkg/node_modules/z.js", "y.txt"]);
  assert.doesNotMatch(shown.patch, /b\/node_modules\/x\.js|b\/lib\/node_modules/);
  assert.equal(shown.tree, tree);
});

test("removeCheckout: the node_modules link goes, the main checkout's packages stay; a missing folder is fine", async () => {
  const folder = fresh("remove");
  await checkoutTree(repo, makeTree(BASE_FILES), folder);
  assert.equal(await exists(join(folder, "node_modules")), true);
  await removeCheckout(folder);
  assert.equal(await exists(folder), false);
  assert.equal(await readFile(join(repo, "node_modules", "dep", "index.js"), "utf8"), "keep me\n", "unlinked, not followed");
  await removeCheckout(folder);
  await removeCheckout(fresh("never-made"));
});

test("removeCheckout: other top-level links of the folder are unlinked, never followed", async () => {
  const outside = fresh("outside");
  await mkdir(outside);
  await writeFile(join(outside, "canary.txt"), "keep\n");
  const folder = fresh("links");
  await mkdir(join(folder, "tests"), { recursive: true });
  await writeFile(join(folder, "tests", "a.test.mjs"), "a\n");
  await folderLink(outside, join(folder, "fixtures"));
  await folderLink(outside, join(folder, "node_modules"));
  await removeCheckout(folder);
  assert.equal(await exists(folder), false);
  assert.equal(await readFile(join(outside, "canary.txt"), "utf8"), "keep\n");
});

test("removeCheckout: a folder that is itself a link is unlinked, never followed", async () => {
  const outside = fresh("outside-folder");
  await mkdir(outside);
  await writeFile(join(outside, "canary.txt"), "keep\n");
  const folder = fresh("link-folder");
  await folderLink(outside, folder);
  await removeCheckout(folder);
  assert.equal(await exists(folder), false, "the link is gone");
  assert.equal(await readFile(join(outside, "canary.txt"), "utf8"), "keep\n");
});

test("removeCheckout (Windows): a junction to a volume-GUID path is never followed: as node_modules, as another top-level entry, or as the folder itself", async (t) => {
  if (!win) return t.skip("volume-GUID junctions exist only on Windows");
  const outside = fresh("guid-outside");
  const folderTarget = fresh("guid-folder-target");
  await mkdir(outside);
  await mkdir(folderTarget);
  await writeFile(join(outside, "canary.txt"), "keep\n");
  await writeFile(join(folderTarget, "canary.txt"), "keep\n");
  const folder = fresh("guid");
  await mkdir(join(folder, "tests"), { recursive: true });
  await writeFile(join(folder, "tests", "a.test.mjs"), "a\n");
  const modules = join(folder, "node_modules");
  const other = join(folder, "fixtures");
  const itself = fresh("guid-self");
  if (!guidJunction(modules, outside) || !guidJunction(other, outside) || !guidJunction(itself, folderTarget)) {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    return t.skip("mountvol or mklink /J to a volume-GUID path is not available here");
  }
  try {
    assert.equal((await lstat(modules)).isSymbolicLink(), false, "setup: lstat does not call it a link (the readdir entry does)");
    await removeCheckout(folder);
    assert.equal(await exists(folder), false, "the folder is gone");
    assert.equal(await readFile(join(outside, "canary.txt"), "utf8"), "keep\n", "a top-level GUID junction was followed");
    await removeCheckout(itself);
    assert.equal(await exists(itself), false, "the junction itself is gone");
    assert.equal(await readFile(join(folderTarget, "canary.txt"), "utf8"), "keep\n", "the folder that was itself a GUID junction was followed");
  } finally {
    for (const link of [modules, other, itself]) await rmdir(link).catch(() => undefined);
  }
});

test("removeCheckout (Windows): a volume-GUID junction a run made below the top level is not followed either", async (t) => {
  if (!win) return t.skip("volume-GUID junctions exist only on Windows");
  const outside = fresh("guid-nested-outside");
  await mkdir(outside);
  await writeFile(join(outside, "canary.txt"), "keep\n");
  const folder = fresh("guid-nested");
  await mkdir(join(folder, "tests", "deep"), { recursive: true });
  const nested = join(folder, "tests", "deep", "fixtures");
  if (!guidJunction(nested, outside)) {
    await rm(folder, { recursive: true, force: true });
    return t.skip("mountvol or mklink /J to a volume-GUID path is not available here");
  }
  try {
    await removeCheckout(folder);
    assert.equal(await exists(folder), false, "the folder is gone");
    assert.equal(await readFile(join(outside, "canary.txt"), "utf8"), "keep\n", "a nested GUID junction was followed");
  } finally {
    await rmdir(nested).catch(() => undefined);
  }
});

test("keepStagedOnly (legacy job): a node_modules link made before the upgrade is unlinked first, not refused as tampered and not followed", async () => {
  const { path, done } = await reviewed("legacy", async (path) => {
    await writeFile(join(path, "notes.txt"), "two\n");
  });
  try {
    await folderLink(join(repo, "node_modules"), join(path, "node_modules"));
    await keepStagedOnly(repo, path);
    assert.equal(await exists(join(path, "node_modules")), false);
    assert.equal(await readFile(join(repo, "node_modules", "dep", "index.js"), "utf8"), "keep me\n");
  } finally {
    await rm(join(path, "node_modules"), { force: true, recursive: true }).catch(() => undefined);
    await done();
  }
});

test("decision 7: an agent-made node_modules link in the worktree is refused: the root exception is gone", async () => {
  const { path, done } = await reviewed("agent-link", async (path) => {
    await writeFile(join(path, "notes.txt"), "two\n");
  });
  try {
    await folderLink(join(repo, "node_modules"), join(path, "node_modules"));
    await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
  } finally {
    await rmdir(join(path, "node_modules")).catch(() => undefined);
    await done();
  }
});

// Round 2.
for (const hidden of [true, false]) {
  test(`regression: a staged filter=lfs line for sub/x.js is refused${hidden ? " although an ignored, self-ignoring sub/.gitattributes unsets it" : ""}`, async () => {
    const path = fresh("lfs");
    const branch = `test/ai-lfs${hidden ? "h" : "p"}-01234567`;
    await createWorktree({ repository: repo, path, branch, base: "main" });
    try {
      await mkdir(join(path, "sub"));
      await writeFile(join(path, "sub", "x.js"), "export const x = 1;\n");
      await writeFile(join(path, ".gitattributes"), "sub/x.js filter=lfs diff=lfs merge=lfs -text\n");
      await writeFile(join(path, ".lfsconfig"), "[lfs]\n\turl = http://127.0.0.1:9/lfs\n");
      if (hidden) {
        // The ignored files never show in the diff, but git reads them (the closer attributes win) when it stages x.js.
        await writeFile(join(path, "sub", ".gitignore"), ".gitignore\n.gitattributes\n");
        await writeFile(join(path, "sub", ".gitattributes"), "x.js !filter\n");
      }
      await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
      await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
    } finally {
      await removeWorktree(repo, path, branch);
    }
  });
}

test("the scratch index of checkoutTree and worktreeDiff is not under os.tmpdir(): with a temp folder that does not exist both still work", async () => {
  const path = fresh("no-tmp");
  const branch = "test/ai-notmp-01234567";
  await createWorktree({ repository: repo, path, branch, base: "main" });
  const gone = fresh("no-such-tmp");
  const names = ["TEMP", "TMP", "TMPDIR"] as const;
  const saved = names.map((name) => process.env[name]);
  const folder = fresh("no-tmp-checkout");
  try {
    await writeFile(join(path, "notes.txt"), "two\n");
    const tree = (await worktreeDiff(repo, path, "main", true)).tree!;
    for (const name of names) process.env[name] = gone;
    assert.equal(tmpdir(), gone, "setup: os.tmpdir() now points nowhere");
    assert.equal((await treeDiff(repo, "main", tree)).tree, tree, "control: git itself runs with that environment");
    await checkoutTree(repo, tree, folder);
    assert.equal((await worktreeDiff(repo, path, "main")).files.length, 1);
    assert.equal((await worktreeDiff(repo, path, "main", true)).tree, tree);
  } finally {
    names.forEach((name, index) => (saved[index] === undefined ? delete process.env[name] : (process.env[name] = saved[index])));
    await removeCheckout(folder);
    await removeWorktree(repo, path, branch);
  }
  assert.equal(await exists(gone), false);
});

// Round 3.
const mainCommit = () => git(repo, ["rev-parse", "main"]).trim();
const commitOf = (tree: string) => git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit-tree", "-m", "x", tree]).trim();
const scratchLeft = async (parent: string) => (await readdir(parent)).filter((name) => name.startsWith(".tb-"));

/** Polls for a condition with its own bound; the message names what was awaited. */
async function until(what: string, read: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

/** Runs `work` while watching `parent`; the names created in it that start with `prefix` are returned, whether or not `work` failed. */
async function createdIn(parent: string, prefix: string, work: () => Promise<unknown>) {
  const seen: string[] = [];
  const watcher = watch(parent, (_event, name) => name && seen.push(String(name)));
  try {
    const error = await work().then(() => undefined, (failure: unknown) => failure);
    await until(`a ${prefix}* entry in ${parent}`, () => seen.some((name) => name.startsWith(prefix)));
    return { error, names: seen.filter((name) => name.startsWith(prefix)) };
  } finally {
    watcher.close();
  }
}

test("createWorktree returns the commit the branch starts from", async () => {
  const path = fresh("wt-base");
  const branch = "test/ai-wtbase-01234567";
  const sha = await createWorktree({ repository: repo, path, branch, base: "main" });
  try {
    assert.equal(sha, mainCommit());
    assert.match(sha, /^[0-9a-f]{40}$/);
  } finally {
    await removeWorktree(repo, path, branch);
  }
});

const ATTRIBUTE_CASES: Array<[string, Record<string, string>]> = [
  ["a filter added to an unchanged file", { ".gitattributes": "notes.txt filter=lfs\n" }],
  ["a working-tree-encoding added to an unchanged file", { ".gitattributes": "notes.txt working-tree-encoding=ISO-8859-1\n" }],
  ["ident added to an unchanged file", { ".gitattributes": "notes.txt ident\n" }],
  ["a filter added in a sub-folder .gitattributes for an unchanged file", { "tests/.gitattributes": "old.test.mjs filter=lfs\n" }],
  ["a new .lfsconfig at the root", { ".lfsconfig": "[lfs]\n\turl = http://127.0.0.1:9/lfs\n" }],
  ["a new .lfsconfig in a sub-folder", { "tests/.lfsconfig": "[lfs]\n\turl = http://127.0.0.1:9/lfs\n" }],
];
const HARMLESS: Record<string, string> = { ".gitattributes": "notes.txt -diff\n*.txt -merge\n" };

for (const [label, changes] of ATTRIBUTE_CASES) {
  test(`worktreeDiff refuses ${label}`, async () => {
    const path = fresh("attr-wt");
    const branch = "test/ai-attrwt-01234567";
    await createWorktree({ repository: repo, path, branch, base: "main" });
    try {
      for (const [name, content] of Object.entries(changes)) await writeFile(join(path, name), content);
      await assert.rejects(worktreeDiff(repo, path, "main"), tampered);
      await assert.rejects(worktreeDiff(repo, path, "main", true), tampered);
    } finally {
      await removeWorktree(repo, path, branch);
    }
  });

  test(`checkoutTree with a base refuses ${label}; no folder, no scratch folder left`, async () => {
    const parent = fresh("attr-co");
    await mkdir(parent);
    const entries: Entries = { ...BASE_FILES };
    for (const [name, content] of Object.entries(changes)) entries[name] = ["100644", content];
    await assert.rejects(checkoutTree(repo, makeTree(entries), join(parent, "f"), mainCommit()), tampered);
    assert.deepEqual(await readdir(parent), [], "nothing was made");
  });
}

test("harmless attributes pass worktreeDiff and checkoutTree with a base", async () => {
  const path = fresh("attr-ok");
  const branch = "test/ai-attrok-01234567";
  await createWorktree({ repository: repo, path, branch, base: "main" });
  try {
    for (const [name, content] of Object.entries(HARMLESS)) await writeFile(join(path, name), content);
    assert.deepEqual((await worktreeDiff(repo, path, "main")).files.map((file) => file.path), [".gitattributes"]);
    const tree = (await worktreeDiff(repo, path, "main", true)).tree!;
    const parent = fresh("attr-ok-co");
    await mkdir(parent);
    await checkoutTree(repo, tree, join(parent, "f"), mainCommit());
    assert.equal(await lf(join(parent, "f", ".gitattributes")), HARMLESS[".gitattributes"]);
    await removeCheckout(join(parent, "f"));
  } finally {
    await removeWorktree(repo, path, branch);
  }
});

test("keepStagedOnly with the reviewed tree: after the agent's own git add the index is T again and hunk numbers match treeDiff", async () => {
  const lines = Array.from({ length: 30 }, (_, index) => `export const l${index + 1} = ${index + 1};`).concat("");
  const long = fresh("long-repo");
  await mkdir(join(long, "tests"), { recursive: true });
  await writeFile(join(long, "tests", "long.test.mjs"), lines.join("\n"));
  git(long, ["init", "-q", "-b", "main"]);
  git(long, ["add", "."]);
  git(long, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init"]);
  const path = fresh("long-wt");
  const branch = "test/ai-long-01234567";
  await createWorktree({ repository: long, path, branch, base: "main" });
  const edit = async (index: number, line: string) => {
    const current = (await readFile(join(path, "tests", "long.test.mjs"), "utf8")).split(/\r?\n/);
    current[index] = line;
    await writeFile(join(path, "tests", "long.test.mjs"), current.join("\n"));
  };
  try {
    await edit(1, "// edited 2");
    await edit(27, "// edited 28");
    const reviewedTree = (await worktreeDiff(long, path, "main", true)).tree!;
    // What a process left behind can do: stage a third change and a new file.
    await edit(14, "// unseen 15");
    await writeFile(join(path, "tests", "unseen.test.mjs"), "unseen\n");
    git(path, ["add", "-A"]);
    await keepStagedOnly(long, path);
    assert.notEqual((await worktreeDiff(long, path, "main", true)).tree, reviewedTree, "control: without the tree the unseen staged edits stay");
    await assert.rejects(keepStagedOnly(long, path, "--help"), /invalid-tree/);
    await keepStagedOnly(long, path, reviewedTree);
    const after = await worktreeDiff(long, path, "main", true);
    assert.equal(after.tree, reviewedTree);
    assert.deepEqual(after, await treeDiff(long, "main", reviewedTree), "hunks are those of the diff of T");
    assert.equal(await exists(join(path, "tests", "unseen.test.mjs")), false);
    const result = await revertHunks(long, path, "main", [{ file: "tests/long.test.mjs", hunk: 1 }], join(base, "tmp", "long.patch"));
    const kept = (await readFile(join(path, "tests", "long.test.mjs"), "utf8")).split(/\r?\n/);
    assert.deepEqual([kept[1], kept[14], kept[27]], ["// edited 2", "export const l15 = 15;", "export const l28 = 28;"]);
    assert.deepEqual(result.files.map((file) => file.path), ["tests/long.test.mjs"]);
  } finally {
    await removeWorktree(long, path, branch);
  }
});

test("scratch folders are made beside the target, not in os.tmpdir(), and none is left after a success or a failure", async () => {
  // checkoutTree: .tb-checkout-* next to the new folder.
  const parent = fresh("scratch-co");
  await mkdir(parent);
  const tree = makeTree({ ...BASE_FILES, "tests/new.test.mjs": ["100644", "n\n"] });
  const ok = await createdIn(parent, ".tb-checkout-", () => checkoutTree(repo, tree, join(parent, "ok"), mainCommit()));
  assert.equal(ok.error, undefined);
  assert.ok(ok.names.length >= 1, "a .tb-checkout-* folder was made beside the target");
  assert.deepEqual(await scratchLeft(parent), [], "none left after a success");
  const refused = await createdIn(parent, ".tb-checkout-", () => checkoutTree(repo, makeTree({ ...BASE_FILES, ".gitattributes": ["100644", "notes.txt ident\n"] }), join(parent, "bad"), mainCommit()));
  assert.match(String(refused.error), tampered);
  assert.deepEqual(await scratchLeft(parent), [], "none left after a refusal");
  assert.equal(await exists(join(parent, "bad")), false);
  await removeCheckout(join(parent, "ok"));

  // worktreeDiff: .tb-diff-* next to the worktree.
  const wtParent = fresh("scratch-wt");
  await mkdir(wtParent);
  const path = join(wtParent, "w");
  const branch = "test/ai-scratch-01234567";
  await createWorktree({ repository: repo, path, branch, base: "main" });
  try {
    await writeFile(join(path, "notes.txt"), "two\n");
    for (const stage of [false, true]) {
      const shown = await createdIn(wtParent, ".tb-diff-", () => worktreeDiff(repo, path, "main", stage));
      assert.equal(shown.error, undefined);
      assert.ok(shown.names.length >= 1, "a .tb-diff-* folder was made beside the worktree");
      assert.deepEqual(await scratchLeft(wtParent), [], "none left after a success");
    }
    await writeFile(join(path, ".gitattributes"), "notes.txt ident\n");
    const failed = await createdIn(wtParent, ".tb-diff-", () => worktreeDiff(repo, path, "main"));
    assert.match(String(failed.error), tampered);
    assert.deepEqual(await scratchLeft(wtParent), [], "none left after a failure");
  } finally {
    await removeWorktree(repo, path, branch);
  }
});

test("links: without a base every link counts as changed (empty tree); with the base, one it already holds does not", async () => {
  const withLink: Entries = { ...BASE_FILES, "shared-link": ["120000", "../../shared"] };
  const baseCommit = commitOf(makeTree(withLink));
  const tree = makeTree({ ...withLink, "tests/new.test.mjs": ["100644", "n\n"] });
  const parent = fresh("links-base");
  await mkdir(parent);
  await assert.rejects(checkoutTree(repo, tree, join(parent, "no-base")), tampered);
  assert.equal(await exists(join(parent, "no-base")), false);
  await checkoutTree(repo, tree, join(parent, "with-base"), baseCommit);
  assert.equal(await exists(join(parent, "with-base", "tests", "new.test.mjs")), true);
  await removeCheckout(join(parent, "with-base"));

  // A change to that very link, a link through it, and the pair that only leaves together are refused; going up through a real folder is fine.
  const cases: Array<[string, Entries, boolean]> = [
    ["the base's link changed to another target outside", { ...withLink, "shared-link": ["120000", "../../other"] }, false],
    ["a new link through a link of the base (x -> shared-link/..)", { ...withLink, x: ["120000", "shared-link/.."] }, false],
    ["the chained pair", { ...withLink, "sub/d": ["120000", ".."], e: ["120000", "sub/d/.."] }, false],
    ["docs/../notes.txt through a real folder", { ...withLink, "docs/readme.txt": ["100644", "d\n"], x: ["120000", "docs/../notes.txt"] }, true],
    ["sub/d -> .. alone", { ...withLink, "sub/d": ["120000", ".."] }, true],
  ];
  for (const [label, entries, allowed] of cases) {
    const folder = join(parent, "case-" + ++seq);
    if (allowed) {
      await checkoutTree(repo, makeTree(entries), folder, baseCommit);
      await removeCheckout(folder);
    } else {
      await assert.rejects(checkoutTree(repo, makeTree(entries), folder, baseCommit), tampered, label);
      assert.equal(await exists(folder), false, label);
    }
  }
});

test("removeCheckoutSync: removes the folder and every link in it without following, a missing folder is fine", () => {
  const outside = fresh("sync-outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "canary.txt"), "keep\n");
  const folder = fresh("sync");
  mkdirSync(join(folder, "tests", "deep"), { recursive: true });
  writeFileSync(join(folder, "tests", "a.test.mjs"), "a\n");
  symlinkSync(outside, join(folder, "node_modules"), win ? "junction" : "dir");
  symlinkSync(outside, join(folder, "tests", "deep", "fixtures"), win ? "junction" : "dir");
  removeCheckoutSync(folder);
  assert.equal(existsSync(folder), false);
  assert.equal(readFileSync(join(outside, "canary.txt"), "utf8"), "keep\n");
  removeCheckoutSync(folder);
  removeCheckoutSync(join(fresh("sync-parent-missing"), "f"));
});

test("removeCheckoutSync: a link in place of the folder is unlinked, never followed", () => {
  const outside = fresh("sync-link-outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "canary.txt"), "keep\n");
  const folder = fresh("sync-link");
  symlinkSync(outside, folder, win ? "junction" : "dir");
  removeCheckoutSync(folder);
  assert.equal(lstatSync(folder, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(join(outside, "canary.txt"), "utf8"), "keep\n");
});

test("removeCheckoutSync (Windows): a volume-GUID junction is never followed: top level, nested, or as the folder itself", (t) => {
  if (!win) return t.skip("volume-GUID junctions exist only on Windows");
  const outside = fresh("sync-guid-outside");
  const selfTarget = fresh("sync-guid-self-target");
  mkdirSync(outside);
  mkdirSync(selfTarget);
  writeFileSync(join(outside, "canary.txt"), "keep\n");
  writeFileSync(join(selfTarget, "canary.txt"), "keep\n");
  const folder = fresh("sync-guid");
  mkdirSync(join(folder, "tests", "deep"), { recursive: true });
  const modules = join(folder, "node_modules");
  const nested = join(folder, "tests", "deep", "fixtures");
  const itself = fresh("sync-guid-self");
  if (!guidJunction(modules, outside) || !guidJunction(nested, outside) || !guidJunction(itself, selfTarget)) {
    rmSync(folder, { recursive: true, force: true });
    return t.skip("mountvol or mklink /J to a volume-GUID path is not available here");
  }
  try {
    removeCheckoutSync(folder);
    assert.equal(existsSync(folder), false);
    assert.equal(readFileSync(join(outside, "canary.txt"), "utf8"), "keep\n", "a GUID junction inside the folder was followed");
    removeCheckoutSync(itself);
    assert.equal(lstatSync(itself, { throwIfNoEntry: false }), undefined, "the junction itself is gone");
    assert.equal(readFileSync(join(selfTarget, "canary.txt"), "utf8"), "keep\n", "the folder that was itself a GUID junction was followed");
  } finally {
    for (const link of [modules, nested, itself]) try { rmdirSync(link); } catch { /* already gone */ }
  }
});

test("commitWorktree: the parent is the recorded base, not the tip the agent moved with its own commit; with no base it is the tip", async () => {
  const path = fresh("parent-wt");
  const branch = "test/ai-parent-01234567";
  const start = await createWorktree({ repository: repo, path, branch, base: "main" });
  try {
    await writeFile(join(path, "notes.txt"), "two\n");
    const tree = (await worktreeDiff(repo, path, "main", true)).tree!;
    git(path, ["add", "-A"]);
    git(path, ["-c", "user.name=Agent", "-c", "user.email=agent@example.test", "commit", "-qm", "agent's own commit"]);
    const tip = git(repo, ["rev-parse", branch]).trim();
    assert.notEqual(tip, start, "setup: the agent moved the branch");
    const author = "Test Bench <bench@example.test>";
    const sha = await commitWorktree(repo, path, tree, "test: add notes", author, start);
    assert.equal(git(repo, ["rev-parse", sha + "^"]).trim(), start);
    assert.equal(git(repo, ["rev-parse", sha + "^{tree}"]).trim(), tree);
    assert.equal(git(repo, ["rev-list", "--count", `${start}..${branch}`]).trim(), "1", "exactly one new commit on the branch");
    assert.equal(git(repo, ["log", "-1", "--format=%s", branch]).trim(), "test: add notes");
    // No recorded base (a job from before it was kept): the tip is the parent, as before.
    git(repo, ["update-ref", "refs/heads/" + branch, tip]);
    await assert.rejects(commitWorktree(repo, path, tree, "test: again", author), /nothing-to-commit/, "the tip already has T, so there is nothing to commit on it");
    await writeFile(join(path, "notes.txt"), "three\n");
    const other = (await worktreeDiff(repo, path, "main", true)).tree!;
    const fallback = await commitWorktree(repo, path, other, "test: three", author);
    assert.equal(git(repo, ["rev-parse", fallback + "^"]).trim(), tip);
    await assert.rejects(commitWorktree(repo, path, other, "test: x", author, "--help"), /invalid-base/);
  } finally {
    await removeWorktree(repo, path, branch);
  }
});

// Round 4.
/** git without replace refs: what is really stored. */
const real = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } });

test("refs/replace: review, checkout and commit read the real objects; a replace ref for the evil blob and for T hides nothing", async () => {
  // Its own repository: replace refs are shared by every worktree and would leak into the other tests.
  const own = fresh("replace-repo");
  await mkdir(own);
  await writeFile(join(own, "notes.txt"), "one\n");
  git(own, ["init", "-q", "-b", "main"]);
  git(own, ["add", "."]);
  git(own, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init"]);
  const path = fresh("replace-wt");
  const branch = "test/ai-replace-01234567";
  const start = await createWorktree({ repository: own, path, branch, base: "main" });
  const folder = fresh("replace-co");
  const replaced: string[] = [];
  try {
    await writeFile(join(path, "evil.txt"), "EVIL\n");
    const tree = (await worktreeDiff(own, path, "main", true)).tree!;
    const evil = git(own, ["ls-tree", tree, "evil.txt"]).split(/\s+/)[2]!;
    const good = git(own, ["hash-object", "-w", "--stdin"], "GOOD\n").trim();
    // The agent can run git in its worktree: both replacements show something harmless instead of what is stored.
    git(own, ["replace", "-f", evil, good]);
    replaced.push(evil);
    const mainTree = git(own, ["rev-parse", "main^{tree}"]).trim();
    git(own, ["replace", "-f", tree, mainTree]);
    replaced.push(tree);
    assert.equal(git(own, ["cat-file", "-p", evil]), "GOOD\n", "setup: the replacement hides the evil bytes from a plain git");

    const shown = await treeDiff(own, start, tree);
    assert.deepEqual(shown.files.map((file) => file.path), ["evil.txt"]);
    assert.match(shown.patch, /\+EVIL/);
    assert.doesNotMatch(shown.patch, /GOOD/);
    const seen = await worktreeDiff(own, path, "main");
    assert.match(seen.patch, /\+EVIL/);
    assert.doesNotMatch(seen.patch, /GOOD/);

    // Verify checks out what is stored, or refuses; never the harmless bytes.
    const outcome = await checkoutTree(own, tree, folder, start).then(() => "made", () => "refused");
    if (outcome === "made") {
      assert.equal(await lf(join(folder, "evil.txt")), "EVIL\n");
      assert.equal(await exists(join(folder, "notes.txt")), true);
    }

    const sha = await commitWorktree(own, path, tree, "test: add evil", "Test Bench <bench@example.test>", start);
    assert.equal(real(own, ["rev-parse", sha + "^{tree}"]).trim(), tree, "the commit's tree is T itself, not what T is replaced by");
    assert.equal(real(own, ["cat-file", "-p", sha + ":evil.txt"]), "EVIL\n");
    assert.equal(real(own, ["rev-parse", sha + "^"]).trim(), start);
  } finally {
    for (const id of replaced) git(own, ["replace", "-d", id]);
    await removeCheckout(folder);
    await removeWorktree(own, path, branch);
  }
});

test("case collision: a staged A/.gitattributes naming a file of a/ is refused where the file system ignores case", async (t) => {
  // `git init` leaves core.ignorecase unset on a case-sensitive file system, and `config --get` then exits 1.
  const ignoreCase = (() => {
    try {
      return git(repo, ["config", "--bool", "core.ignorecase"]).trim() === "true";
    } catch {
      return false;
    }
  })();
  if (!ignoreCase) return t.skip("core.ignorecase is off here (case-sensitive file system): A/ and a/ stay two folders");
  // Built with mktree: a case-insensitive file system cannot hold both folders.
  const folders: Entries = { ...BASE_FILES, "A/x.txt": ["100644", "x\n"], "a/y.txt": ["100644", "y\n"] };
  const baseCommit = commitOf(makeTree(folders));
  const parent = fresh("case");
  await mkdir(parent);
  const refused = makeTree({ ...folders, "A/.gitattributes": ["100644", "y.txt ident\n"] });
  await assert.rejects(checkoutTree(repo, refused, join(parent, "refused"), baseCommit), tampered);
  assert.equal(await exists(join(parent, "refused")), false);
  assert.deepEqual(await scratchLeft(parent), []);
  // Conservative: any attribute change in a tree whose folders differ only in case is refused, harmless or not.
  await assert.rejects(checkoutTree(repo, makeTree({ ...folders, "A/.gitattributes": ["100644", "y.txt -diff\n"] }), join(parent, "harmless"), baseCommit), tampered);
  // Controls: the refusal comes from the collision plus the attribute change, not from either alone.
  await checkoutTree(repo, makeTree(folders), join(parent, "unchanged"), baseCommit);
  await removeCheckout(join(parent, "unchanged"));
  const plain: Entries = { ...BASE_FILES, "A/x.txt": ["100644", "x\n"] };
  await checkoutTree(repo, makeTree({ ...plain, "A/.gitattributes": ["100644", "x.txt -diff\n"] }), join(parent, "no-collision"), commitOf(makeTree(plain)));
  await removeCheckout(join(parent, "no-collision"));
});
