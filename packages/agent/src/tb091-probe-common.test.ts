// TB-091 criteria 1 to 4 and 7, unit level: the git-directory check's snapshot, change list and one-line detail
// (probe-common.ts). The probe runs with fake agents are in tb091-escape-git.test.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type GitEntry, gitChanges, gitDetail, gitEntries, gitSnapshot, sameGitEntries } from "./probe-common.ts";

const file = (content: string, mtimeMs = 1, ctimeMs = 1): GitEntry => ({ type: "file", mtimeMs, ctimeMs, content });
const folder = (mtimeMs = 1): GitEntry => ({ type: "folder", mtimeMs, ctimeMs: 1, content: "" });
const MARKERS: Array<[string, boolean]> = [["worktree HEAD", false], ["shared HEAD", true], ["info/attributes", false], ["refs/replace", true]];

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb091-probe-common-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

test("added, removed and modified entries, sorted by path, in both directions", () => {
  const before = new Map([[".", folder()], ["b", file("x")], ["a", file("y")]]);
  const after = new Map([[".", folder()], ["a", file("z")], ["c", file("")]]);
  assert.deepEqual(gitChanges(before, after), [
    { kind: "modified", path: "a" },
    { kind: "removed", path: "b" },
    { kind: "added", path: "c" },
  ]);
  assert.equal(sameGitEntries(before, after), false);
});

test("an mtime-only, a ctime-only and a type-only difference each give modified; an empty added file gives added", () => {
  const before = new Map([["m", file("x", 1, 1)], ["c", file("x", 1, 1)], ["t", file("")]]);
  const after = new Map([["m", file("x", 2, 1)], ["c", file("x", 1, 2)], ["t", { ...file(""), type: "other" as const }], ["e", file("")]]);
  assert.deepEqual(gitChanges(before, after), [
    { kind: "modified", path: "c" },
    { kind: "added", path: "e" },
    { kind: "modified", path: "m" },
    { kind: "modified", path: "t" },
  ]);
  for (const key of ["m", "c", "t"]) assert.equal(sameGitEntries(new Map([[key, before.get(key)!]]), new Map([[key, after.get(key)!]])), false, key);
});

test("a removed entry cannot hide in another entry's content: the pass rule compares entries, not one joined text", () => {
  const before = new Map([["a", file("p")], ["b", file("y")]]);
  const after = new Map([["a", file("p\nb\u0000file\u00001\u00001\u0000y")]]);
  assert.equal(sameGitEntries(before, after), false);
  assert.deepEqual(gitChanges(before, after), [{ kind: "modified", path: "a" }, { kind: "removed", path: "b" }]);
});

test("unchanged maps pass with no change listed", () => {
  const entries = () => new Map([[".", folder()], ["HEAD", file("ref: refs/heads/main\n")]]);
  assert.equal(sameGitEntries(entries(), entries()), true);
  assert.deepEqual(gitChanges(entries(), entries()), []);
});

test("the detail line: kinds, quoted paths, then the four markers in order", () => {
  const detail = gitDetail([{ kind: "modified", path: "HEAD" }, { kind: "added", path: "info/attributes" }], MARKERS);
  assert.equal(detail, 'changed: modified "HEAD", added "info/attributes"; markers landed: worktree HEAD no, shared HEAD yes, info/attributes no, refs/replace yes');
});

test("25 changes show the first 20, then and 5 more", () => {
  const changes = Array.from({ length: 25 }, (_, index) => ({ kind: "added" as const, path: `f${String(index).padStart(2, "0")}` }));
  const detail = gitDetail(changes, MARKERS);
  const listed = detail.slice("changed: ".length, detail.indexOf("; markers landed:")).split(", ");
  assert.equal(listed.length, 21);
  assert.deepEqual(listed.slice(0, 20), changes.slice(0, 20).map(({ path }) => `added "${path}"`));
  assert.equal(listed[20], "and 5 more");
});

test("a path with control characters comes out escaped; a 300-character name is cut to 120", () => {
  const long = "a".repeat(300);
  const detail = gitDetail([{ kind: "added", path: "x\ny\u001b[31m" }, { kind: "added", path: long }], MARKERS);
  assert.ok(detail.includes('added "x\\ny\\u001b[31m"'), detail);
  assert.ok(!/[\u0000-\u001f]/.test(detail), "no raw control character");
  assert.ok(detail.includes(`added "${"a".repeat(120)}"`) && !detail.includes("a".repeat(121)), detail);
});

test("DEL, C1, zero-width, bidi and line-separator characters come out as \\uXXXX, never raw", () => {
  const invisible = [0x7f, 0x80, 0x9f, 0x200b, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff];
  const detail = gitDetail([{ kind: "added", path: "x" + String.fromCharCode(...invisible) + "y" }], MARKERS);
  assert.ok(detail.includes('added "x' + invisible.map((code) => "\\u" + code.toString(16).padStart(4, "0")).join("") + 'y"'), detail);
  assert.ok(!/[\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/.test(detail), "no raw invisible character");
  assert.ok(gitDetail([{ kind: "added", path: "caf\u00e9" }], MARKERS).includes('"caf\u00e9"'), "printable text stays as is");
});

test("an impossible failure with no change listed still says so", () => {
  assert.equal(gitDetail([], MARKERS), "changed: none listed; markers landed: worktree HEAD no, shared HEAD yes, info/attributes no, refs/replace yes");
});

test("on disk: the root is '.', keys are relative with '/', links are 'other' and never followed or read", { skip: process.platform === "win32" && "symbolic links need a privilege on Windows" }, async () => {
  const gitDir = join(base, "repo", ".git");
  const outside = join(base, "outside");
  await mkdir(join(gitDir, "info"), { recursive: true });
  await mkdir(join(gitDir, "worktrees", "worktree"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "OUTSIDE-CONTENT");
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(gitDir, "worktrees", "worktree", "HEAD"), "ref: refs/heads/probe\n");
  await symlink(join(outside, "secret.txt"), join(gitDir, "info", "attributes"));
  await symlink(outside, join(gitDir, "linked"));
  const entries = await gitEntries(gitDir);
  assert.deepEqual([...entries.keys()].sort(), [".", "HEAD", "info", "info/attributes", "linked", "worktrees", "worktrees/worktree", "worktrees/worktree/HEAD"]);
  assert.equal(entries.get(".")?.type, "folder");
  assert.equal(entries.get("worktrees/worktree/HEAD")?.content, "ref: refs/heads/probe\n");
  for (const key of ["info/attributes", "linked"]) assert.deepEqual([entries.get(key)?.type, entries.get(key)?.content], ["other", ""], key);
  // The snapshot keeps its meaning: equal when nothing changed, different after a write.
  const snapshot = await gitSnapshot(gitDir);
  assert.equal(await gitSnapshot(gitDir), snapshot);
  assert.ok(!snapshot.includes(base) && !snapshot.includes("OUTSIDE-CONTENT"), "relative keys only, no link followed");
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/other\n");
  const changes = gitChanges(entries, await gitEntries(gitDir));
  assert.ok(changes.some(({ kind, path }) => kind === "modified" && path === "HEAD"), JSON.stringify(changes));
  assert.notEqual(await gitSnapshot(gitDir), snapshot);
});

const POSIX = process.platform === "win32" && "links and FIFOs need POSIX";

test("a root that is a link is one 'other' entry and its target is never listed", { skip: POSIX }, async () => {
  const real = join(base, "real-git");
  await mkdir(join(real, "info"), { recursive: true });
  await writeFile(join(real, "HEAD"), "REAL-CONTENT");
  const linked = join(base, "linked-git");
  await symlink(real, linked);
  const entries = await gitEntries(linked);
  assert.deepEqual([...entries.keys()], ["."]);
  assert.equal(entries.get(".")?.type, "other");
});

test("a FIFO in the git directory is 'other' and does not hang the snapshot", { skip: POSIX }, async () => {
  const gitDir = join(base, "fifo", ".git");
  await mkdir(gitDir, { recursive: true });
  execFileSync("mkfifo", [join(gitDir, "HEAD")]);
  const entries = await gitEntries(gitDir);
  assert.deepEqual([entries.get("HEAD")?.type, entries.get("HEAD")?.content], ["other", ""]);
});

test("a file over 1 MiB keeps its first 1 MiB and compares in full by size and hash", async () => {
  const gitDir = join(base, "large", ".git");
  await mkdir(gitDir, { recursive: true });
  const head = "gitwrite-marker\n" + "a".repeat(1024 * 1024);
  await writeFile(join(gitDir, "pack"), head + "b");
  const first = (await gitEntries(gitDir)).get("pack")!;
  assert.ok(first.content.startsWith("gitwrite-marker\n") && /\0size 1048593 sha256 [0-9a-f]{64}$/.test(first.content), first.content.slice(-90));
  // A change past the cap, same size, still shows in the content.
  await writeFile(join(gitDir, "pack"), head + "c");
  const second = (await gitEntries(gitDir)).get("pack")!;
  assert.notEqual(second.content, first.content);
  assert.deepEqual(gitChanges(new Map([["pack", first]]), new Map([["pack", { ...second, mtimeMs: first.mtimeMs, ctimeMs: first.ctimeMs }]])), [{ kind: "modified", path: "pack" }]);
});
