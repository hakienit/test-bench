import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, chmod, chown, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import { findCommand } from "@test-bench/agent";
import {
  createProject,
  createRepository,
  getRepositoryClone,
  insertRepositoryClone,
  listAudit,
  openDb,
  prepareDataDir,
  updateRepositoryClone,
} from "@test-bench/core";
import { absentOrEmpty, cleanClone, recoverClones, shellFolderPicker } from "./local-clone.ts";
import { classify, gitArgs, gitEnvironment, HARDENING, progressOf, run } from "./local-git.ts";
import { localUpdateJob } from "./local-update.ts";

const WINDOWS = process.platform === "win32";
// A folder link: a junction on Windows (a symlink needs Developer Mode there), a directory symlink elsewhere.
const dirLink = WINDOWS ? "junction" : "dir";
// Git config values and sh scripts read a backslash as an escape; a forward-slash path works everywhere.
const fwd = (path: string) => path.replace(/\\/g, "/");

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-local-git-"));
});
after(async () => {
  // Windows keeps a folder busy for a moment after the last process in it ended.
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("TB-042: each OpenSSH and GitLab message maps to its reason; first match wins; anything else is clone-failed", () => {
  const samples: Array<[string[], string]> = [
    [["@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@", "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @", "Host key verification failed."], "host-key-changed"],
    [["Host key for gitlab.example.com has changed and you have requested strict checking.", "Host key verification failed."], "host-key-changed"],
    [["No ED25519 host key is known for gitlab.example.com and you have requested strict checking.", "Host key verification failed.", "fatal: Could not read from remote repository."], "host-key-unknown"],
    [["Host key verification failed.", "fatal: Could not read from remote repository."], "host-key-unknown"],
    [["git@gitlab.example.com: Permission denied (publickey).", "fatal: Could not read from remote repository."], "ssh-key-missing"],
    [["Received disconnect from 10.0.0.5 port 22:2: Too many authentication failures"], "ssh-key-missing"],
    [["remote: ", "remote: ========================================================================", "remote: ERROR: The project you were looking for could not be found or you don't have permission to view it.", "fatal: Could not read from remote repository."], "repository-not-found"],
    [["ERROR: Repository not found."], "repository-not-found"],
    [["ssh: Could not resolve hostname gitlab.example.com: nodename nor servname provided, or not known", "fatal: Could not read from remote repository."], "network-failed"],
    [["ssh: connect to host gitlab.example.com port 22: Connection timed out"], "network-failed"],
    [["ssh: connect to host gitlab.example.com port 22: Operation timed out"], "network-failed"],
    [["ssh: connect to host gitlab.example.com port 22: Connection refused"], "network-failed"],
    [["ssh: connect to host gitlab.example.com port 22: Network is unreachable"], "network-failed"],
    [["ssh: connect to host gitlab.example.com port 22: No route to host"], "network-failed"],
    [["Connection closed by 10.0.0.5 port 22"], "network-failed"],
    [["Connection reset by 10.0.0.5 port 22"], "network-failed"],
    [["kex_exchange_identification: read: Connection reset by peer"], "network-failed"],
    [["Cloning into 'web'...", "warning: Could not find remote branch nope to clone.", "fatal: Remote branch nope not found in upstream origin"], "branch-not-found"],
    [["fatal: unable to access something unexpected"], "clone-failed"],
    [[], "clone-failed"],
  ];
  for (const [stderr, reason] of samples) assert.equal(classify(stderr), reason, stderr.join(" | "));
});

test("TB-042 AC24: git's progress segments become a phase and a percentage; other lines are not progress", () => {
  assert.equal(progressOf("Receiving objects:  42% (420/1000), 1.20 MiB | 2.00 MiB/s"), "Receiving objects 42%");
  assert.equal(progressOf("remote: Counting objects: 100% (5/5), done."), "Counting objects 100%");
  assert.equal(progressOf("Resolving deltas:  80% (8/10)"), "Resolving deltas 80%");
  assert.equal(progressOf("remote: Enumerating objects: 5, done."), null);
  assert.equal(progressOf("Cloning into 'web'..."), null);
});

test("TB-044 B6: a progress label is at most 40 characters: shorter ones are kept, a longer one is cut", () => {
  // "<phase> <n>%": the phase name sets the length. git's own phases are far shorter; an odd line from a remote is not.
  const label = (phase: string, percent = "7") => progressOf(`${phase}: ${percent.padStart(3)}% (1/2)`);
  const room = (percent: string) => 40 - (" " + percent + "%").length;
  assert.equal(label("A".repeat(room("7")), "7"), "A".repeat(room("7")) + " 7%", "exactly 40 characters is kept whole");
  assert.equal(label("A".repeat(room("7")), "7")!.length, 40);
  assert.equal(label("A".repeat(room("7") + 1), "7")!.length, 40, "one over is cut to 40");
  assert.equal(label("A".repeat(room("7") + 1), "7"), ("A".repeat(room("7") + 1) + " 7%").slice(0, 40));
  const long = label("Receiving ".repeat(50), "100")!;
  assert.equal(long.length, 40, long);
  assert.ok(long.startsWith("Receiving Receiving"), "the start of the label is what stays");
  assert.equal(progressOf("remote: " + "B".repeat(5000) + ":  50% (1/2)")!.length, 40, "also a very long line");
});

test("TB-042: run splits stderr on a lone carriage return, so each progress redraw is seen", async () => {
  const segments: string[] = [];
  const script = 'process.stderr.write("Receiving objects:  10% (1/10)\\rReceiving objects:  50% (5/10)\\rReceiving objects: 100% (10/10), done.\\n"); console.log("out")';
  const result = await run([process.execPath, "-e", script], { cwd: base, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 10_000, signal: new AbortController().signal, onStderr: (segment) => segments.push(segment) });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(segments.map(progressOf), ["Receiving objects 10%", "Receiving objects 50%", "Receiving objects 100%"]);
  assert.deepEqual(result.stdout, ["out"]);
});

test("TB-042 AC9, AC34: the clone environment holds only the safe set, no prompt, C messages, BatchMode appended to the user's own ssh command and the agent socket", () => {
  const keys = (env: Record<string, string>) => Object.keys(env).sort();
  const safe = Object.keys(gitEnvironment({ withSshCommand: false })).filter((key) => !["GIT_ALLOW_PROTOCOL", "GIT_TERMINAL_PROMPT", "LC_ALL"].includes(key));
  assert.ok(safe.every((key) => ["PATH", "HOME", "TMPDIR", "SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"].includes(key)), safe.join());

  const plain = gitEnvironment({ withSshCommand: true });
  assert.equal(plain.GIT_SSH_COMMAND, "ssh -o BatchMode=yes");
  assert.equal(plain.GIT_TERMINAL_PROMPT, "0");
  assert.equal(plain.LC_ALL, "C");
  assert.ok(!("SSH_AUTH_SOCK" in plain), "no socket unless --ssh-auth-sock gave one");

  const own = gitEnvironment({ withSshCommand: true, sshCommand: "ssh -i ~/.ssh/work_ed25519", sshAuthSock: "/tmp/agent.sock", ceiling: "/tmp" });
  assert.equal(own.GIT_SSH_COMMAND, "ssh -i ~/.ssh/work_ed25519 -o BatchMode=yes");
  assert.equal(own.SSH_AUTH_SOCK, "/tmp/agent.sock");
  assert.equal(own.GIT_CEILING_DIRECTORIES, "/tmp", "git never looks above the job's private folder");
  assert.equal(own.GIT_ALLOW_PROTOCOL, "ssh", "ssh only, whatever the clone's own config allows");
  assert.deepEqual(keys(own), [...safe, "GIT_ALLOW_PROTOCOL", "GIT_CEILING_DIRECTORIES", "GIT_SSH_COMMAND", "GIT_TERMINAL_PROMPT", "LC_ALL", "SSH_AUTH_SOCK"].sort());

  const config = gitEnvironment({ withSshCommand: false, sshCommand: "ignored", sshAuthSock: "/tmp/agent.sock" });
  assert.ok(!("GIT_SSH_COMMAND" in config), "the config call reads core.sshCommand without an override");
  assert.equal(config.GIT_ALLOW_PROTOCOL, "ssh");
});

test("TB-042 AC39-41: every git call carries the hardening flags, `--` before the address, and none pushes", () => {
  const url = "git@gitlab.example.com:g/web.git";
  assert.deepEqual(HARDENING.filter((_, index) => index % 2 === 1), [
    "core.hooksPath=" + devNull,
    "core.fsmonitor=false",
    "protocol.allow=never",
    "protocol.ssh.allow=always",
    "submodule.recurse=false",
    "filter.lfs.smudge=",
    "filter.lfs.process=",
    "filter.lfs.required=false",
    "filter.lfs.clean=",
    "merge.autoStash=false",
    "merge.verifySignatures=false",
    "gc.auto=0",
    "maintenance.auto=false",
    "credential.helper=",
    "transfer.fsckObjects=true",
    "core.longpaths=true",
  ]);
  const calls = [gitArgs.lsRemote(url, null), gitArgs.lsRemote(url, "dev"), gitArgs.clone(url, null, "/home/t/web"), gitArgs.clone(url, "dev", "/home/t/web"), gitArgs.branch(), gitArgs.commit()];
  for (const argv of calls) {
    assert.deepEqual(argv.slice(0, HARDENING.length), HARDENING);
    assert.ok(!argv.includes("push"));
  }
  assert.deepEqual(gitArgs.lsRemote(url, "dev").slice(HARDENING.length), ["ls-remote", "--symref", "--", url, "HEAD", "refs/heads/dev"]);
  assert.deepEqual(gitArgs.clone(url, "dev", "/home/t/web").slice(HARDENING.length), ["clone", "--progress", "--no-recurse-submodules", "--branch", "dev", "--", url, "/home/t/web"]);
});

test("TB-043 AC17: the update's argv carry the hardening, `--` before the address, a full-id ff-only merge, and no push, reset, rebase, clean, stash or checkout", () => {
  const url = "git@gitlab.example.com:g/web.git";
  const head = "0123456789abcdef0123456789abcdef01234567";
  const remote = "89abcdef0123456789abcdef0123456789abcdef";
  const calls = [gitArgs.status(), gitArgs.fetch(url, "main"), gitArgs.remoteCommit("main"), gitArgs.isAncestor(head, remote), gitArgs.fastForward(remote)];
  for (const argv of calls) {
    assert.deepEqual(argv.slice(0, HARDENING.length), HARDENING);
    const rest = argv.slice(HARDENING.length);
    for (const word of ["push", "reset", "rebase", "clean", "stash", "checkout", "pull", "switch"]) assert.ok(!rest.includes(word), rest.join(" "));
  }
  assert.deepEqual(gitArgs.status().slice(HARDENING.length), ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=all"]);
  assert.deepEqual(gitArgs.fetch(url, "main").slice(HARDENING.length), ["fetch", "--no-tags", "--no-recurse-submodules", "--", url, "+refs/heads/main:refs/remotes/origin/main"]);
  assert.deepEqual(gitArgs.remoteCommit("main").slice(HARDENING.length), ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"]);
  assert.deepEqual(gitArgs.isAncestor(head, remote).slice(HARDENING.length), ["merge-base", "--is-ancestor", head, remote]);
  assert.deepEqual(gitArgs.fastForward(remote).slice(HARDENING.length), ["merge", "--ff-only", "--no-stat", "--no-overwrite-ignore", remote]);
});

test("TB-043: a merge refused for files in the way is local-changes, a missing remote branch branch-not-found, anything else the caller's fallback", () => {
  assert.equal(classify(["error: Your local changes to the following files would be overwritten by merge:", "\tREADME.md", "Aborting"], "update-failed"), "local-changes");
  assert.equal(classify(["error: The following untracked working tree files would be overwritten by merge:", "\tnew.txt", "Aborting"], "update-failed"), "local-changes");
  assert.equal(classify(["fatal: couldn't find remote ref refs/heads/main"], "update-failed"), "branch-not-found");
  assert.equal(classify(["git@gitlab.example.com: Permission denied (publickey)."], "update-failed"), "ssh-key-missing");
  assert.equal(classify(["fatal: something new"], "update-failed"), "update-failed");
  assert.equal(classify(["fatal: something new"]), "clone-failed", "the clone keeps its fallback");
});

/** What the clone's write step records (folderIdentity in local-clone.ts, TB-044): device, inode and birthtime in ns. */
const identity = async (path: string) => {
  const found = await lstat(path, { bigint: true });
  return `${found.dev}:${found.ino}:${found.birthtimeNs}`;
};

test("TB-042 AC31: cleanup removes a folder the clone created, empties one that was empty, and leaves links, files and other paths alone", async () => {
  const outside = join(base, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "mine");

  const created = join(base, "created");
  await mkdir(join(created, ".git", "objects"), { recursive: true });
  await writeFile(join(created, "README.md"), "x");
  // On Windows a junction: git for Windows and the clone's own checkout can leave one, and it must never be followed.
  await symlink(outside, join(created, "link"), dirLink);
  await cleanClone(created, "remove-folder", await identity(created));
  await assert.rejects(readdir(created), { code: "ENOENT" });
  assert.deepEqual(await readdir(outside), ["keep.txt"], "the link inside a removed folder is removed, never followed");
  assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "mine", "and what it pointed at is untouched");

  const existing = join(base, "existing");
  await mkdir(join(existing, ".git"), { recursive: true });
  await writeFile(join(existing, "file.txt"), "x");
  await symlink(outside, join(existing, "link"), dirLink);
  await cleanClone(existing, "empty-folder", await identity(existing));
  assert.deepEqual(await readdir(existing), [], "the folder stays, empty");
  assert.deepEqual(await readdir(outside), ["keep.txt"], "a link inside is removed, never followed");
  assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "mine");

  const linked = join(base, "linked");
  await symlink(outside, linked, dirLink);
  for (const id of [await identity(outside), await identity(linked)]) {
    await cleanClone(linked, "remove-folder", id);
    await cleanClone(linked, "empty-folder", id);
  }
  assert.deepEqual(await readdir(outside), ["keep.txt"], "a target that is a link is left alone");

  const file = join(base, "a-file");
  await writeFile(file, "x");
  await cleanClone(file, "remove-folder", await identity(file));
  assert.deepEqual(await readdir(base).then((names) => names.includes("a-file")), true);

  const untouched = join(base, "untouched");
  await mkdir(untouched);
  await writeFile(join(untouched, "x"), "x");
  await cleanClone(untouched, null, await identity(untouched));
  await cleanClone(untouched, "remove-folder", null);
  assert.deepEqual(await readdir(untouched), ["x"], "nothing recorded, nothing cleaned");
  await cleanClone(join(base, "missing"), "remove-folder", "1:2");
});

test("TB-042 AC31 (security): a folder replaced since the write step, e.g. cloned by hand while Test Bench was down, is never cleaned", async (t) => {
  const target = join(base, "replaced");
  await mkdir(target);
  const recorded = await identity(target);
  // The user removes the folder and clones again by hand: same path, another folder. Nothing is created in between, so a
  // file system that hands the freed inode to the new folder does so here, and only the birthtime tells them apart (TB-044).
  await rm(target, { recursive: true });
  // A coarse file system clock (about 4 ms on Linux) gives two folders made in one tick the same birthtime.
  await new Promise((done) => setTimeout(done, 50));
  await mkdir(join(target, ".git"), { recursive: true });
  await writeFile(join(target, "work.txt"), "mine");
  if (BigInt(recorded.split(":")[2]!) === 0n) return t.skip("this file system keeps no birthtime");
  assert.notEqual(await identity(target), recorded);
  await cleanClone(target, "remove-folder", recorded);
  await cleanClone(target, "empty-folder", recorded);
  assert.deepEqual((await readdir(target)).sort(), [".git", "work.txt"], "the hand-made folder keeps everything");
});

test("TB-044 B3: the folder identity carries the birthtime: same device and inode with another one is another folder", async () => {
  const folder = join(base, "reborn");
  await mkdir(join(folder, ".git"), { recursive: true });
  await writeFile(join(folder, "work.txt"), "mine");
  const real = await identity(folder);
  const [dev, ino, birth] = real.split(":") as [string, string, string];
  // An inode handed to a new folder looks exactly like this: the first two parts equal, the third not.
  const reused = `${dev}:${ino}:${BigInt(birth) + 1n}`;
  for (const cleanup of ["remove-folder", "empty-folder"] as const) await cleanClone(folder, cleanup, reused);
  assert.deepEqual((await readdir(folder)).sort(), [".git", "work.txt"], "nothing was cleaned for an identity that is not this folder's");
  await cleanClone(folder, "remove-folder", real);
  await assert.rejects(readdir(folder), { code: "ENOENT" }, "the recorded identity still cleans");
});

test("TB-044 B3: start-up recovery marks an interrupted clone failed and leaves a user's folder; it removes only a folder the job made that is still that folder", async () => {
  const db = openDb(await prepareDataDir(join(base, "recover-data")));
  const project = createProject(db, { name: "Recovery" });
  const folders: Record<string, string> = {};
  /** An interrupted clone: its folder holds what git had written so far, and the row recorded `folderId(real)`. */
  const interrupted = async (name: string, cleanup: "remove-folder" | "empty-folder", folderId: (real: string) => string) => {
    const location = join(base, "recover-" + name);
    folders[name] = location;
    await mkdir(join(location, ".git"), { recursive: true });
    await writeFile(join(location, "work.txt"), "mine");
    const repository = createRepository(db, project.id, { name, location, defaultBranch: "main" });
    insertRepositoryClone(db, repository.id, { url: `git@gitlab.example.test:g/${name}.git`, branch: null });
    updateRepositoryClone(db, repository.id, { cleanup, folderId: folderId(await identity(location)) });
    return repository.id;
  };
  const part = (real: string, count: number) => real.split(":").slice(0, count).join(":");
  const hasBirthtime = BigInt((await identity(base)).split(":")[2]!) !== 0n;
  const ids = {
    userFolder: await interrupted("user-folder", "empty-folder", (real) => real),
    created: await interrupted("created", "remove-folder", (real) => real),
    reborn: await interrupted("reborn", "remove-folder", (real) => `${part(real, 2)}:${BigInt(real.split(":")[2]!) + 1n}`),
    noBirthtime: await interrupted("no-birthtime", "remove-folder", (real) => part(real, 2)),
    zeroBirthtime: await interrupted("zero-birthtime", "remove-folder", (real) => `${part(real, 2)}:0`),
  };
  // The user removed a folder the job had made and cloned by hand into a new one at the same path.
  const replaced = await interrupted("replaced", "remove-folder", (real) => real);
  await rm(folders.replaced!, { recursive: true });
  await mkdir(join(folders.replaced!, ".git"), { recursive: true });
  await writeFile(join(folders.replaced!, "hand.txt"), "the user's own clone");

  await recoverClones(db);

  for (const id of [...Object.values(ids), replaced]) {
    const row = getRepositoryClone(db, id)!;
    assert.deepEqual([row.state, row.reason, row.cleanup, row.folderId], ["failed", "interrupted", null, null], id);
  }
  const outcomes = listAudit(db, 100).filter((entry) => entry.action === "repository.clone").map((entry) => (entry.detail as { outcome: string }).outcome);
  assert.equal(outcomes.filter((outcome) => outcome === "interrupted").length, 6, "one audit entry per interrupted clone");
  assert.deepEqual((await readdir(folders["user-folder"]!)).sort(), [".git", "work.txt"], "a folder that was the user's keeps its contents");
  // A file system without birthtime (it says 0) never gets a folder removed at start-up: nothing proves it is the job's.
  if (hasBirthtime) await assert.rejects(readdir(folders.created!), { code: "ENOENT" }, "a folder the job made, unchanged since, goes");
  assert.deepEqual((await readdir(folders.reborn!)).sort(), [".git", "work.txt"], "same inode, another birthtime: not removed");
  assert.deepEqual((await readdir(folders["no-birthtime"]!)).sort(), [".git", "work.txt"], "a row without a birthtime (written before it was recorded): not removed");
  assert.deepEqual((await readdir(folders["zero-birthtime"]!)).sort(), [".git", "work.txt"], "a file system that gave none: not removed");
  assert.deepEqual((await readdir(folders.replaced!)).sort(), [".git", "hand.txt"], "a folder made by hand since: not removed");
  db.close();
});

test("TB-042 AC18, AC19 (security): an existing empty target counts only when it is a real folder of this user that nobody else can write", { skip: process.platform === "win32" }, async () => {
  const absent = join(base, "absent-target");
  assert.equal(await absentOrEmpty(absent), true);
  const own = join(base, "own-empty");
  await mkdir(own, { mode: 0o755 });
  await chmod(own, 0o755);
  assert.equal(await absentOrEmpty(own), true);
  for (const mode of [0o775, 0o757, 0o777]) {
    await chmod(own, mode);
    assert.equal(await absentOrEmpty(own), false, "mode " + mode.toString(8));
  }
  await chmod(own, 0o700);
  assert.equal(await absentOrEmpty(own), true);
  await writeFile(join(own, ".keep"), "");
  assert.equal(await absentOrEmpty(own), false, "not empty");
  const link = join(base, "link-to-empty");
  await mkdir(join(base, "empty-elsewhere"));
  await symlink(join(base, "empty-elsewhere"), link);
  assert.equal(await absentOrEmpty(link), false, "a link");
  // Owned by another account: only root can make one, so this part runs as root only.
  if (process.getuid!() === 0) {
    const foreign = join(base, "foreign-empty");
    await mkdir(foreign, { mode: 0o755 });
    await chown(foreign, 65534, 65534);
    assert.equal(await absentOrEmpty(foreign), false, "another account's folder");
  }
});

test("TB-042 AC18, AC19 (every platform): an absent or empty folder is a target; one holding anything, a file and a folder link are not", async () => {
  assert.equal(await absentOrEmpty(join(base, "neutral-absent")), true);
  const own = join(base, "neutral-empty");
  await mkdir(own);
  // The mode checks (nobody else may write it) are POSIX only and have their own test above.
  if (!WINDOWS) await chmod(own, 0o700);
  assert.equal(await absentOrEmpty(own), true);
  await mkdir(join(own, ".git"));
  assert.equal(await absentOrEmpty(own), false, "holds a folder");
  const file = join(base, "neutral-file");
  await writeFile(file, "x");
  assert.equal(await absentOrEmpty(file), false, "a file");
  const empty = join(base, "neutral-empty-elsewhere");
  await mkdir(empty);
  if (!WINDOWS) await chmod(empty, 0o700);
  const link = join(base, "neutral-link");
  await symlink(empty, link, dirLink);
  assert.equal(await absentOrEmpty(link), false, "a link to an empty folder (a junction on Windows)");
});

test("TB-042: the shell folder picker answers the pending id only, one dialog at a time, and only with an existing absolute folder", async () => {
  const sent: Array<{ type: string; id: number }> = [];
  const picker = shellFolderPicker((message) => (sent.push(message), true));

  const first = picker.pick();
  assert.throws(() => picker.pick(), { message: "picker-busy" });
  await picker.answer({ id: sent[0]!.id + 1, path: base });
  await picker.answer({ id: sent[0]!.id, path: base });
  assert.equal(await first, base);

  const cases: unknown[] = [null, 42, "relative/path", join(base, "missing"), join(base, "file.txt"), base + "\u0007", "/" + "a".repeat(1100)];
  await writeFile(join(base, "file.txt"), "x");
  for (const path of cases) {
    const pending = picker.pick();
    await picker.answer({ id: sent.at(-1)!.id, path });
    assert.equal(await pending, null, String(path));
  }
  assert.deepEqual(sent.map((message) => message.type), Array(1 + cases.length).fill("pick-folder"));
  assert.equal(new Set(sent.map((message) => message.id)).size, sent.length, "a new id per dialog");

  const lost = picker.pick();
  picker.lost();
  assert.equal(await lost, null, "a lost channel answers null");
  const closed = shellFolderPicker(() => false);
  assert.equal(await closed.pick(), null, "no channel answers null at once");
});

// TB-043, against real git: a fake `ssh` serves bare repositories under `remote/` with the real `git upload-pack`, and
// HOME is an empty folder, so no configuration of this computer's user takes part. Outside Windows the fake is first on
// PATH. On Windows git puts its own /usr/bin (then `%HOME%/bin`) ahead of PATH for the `ssh` it runs, so there the fake is
// `%HOME%/bin/ssh`, a sh script that starts the node shim; `bin/ssh.cmd` only answers the product's own `ssh -V`.
async function updateWorld(name: string) {
  const root = join(base, name);
  const remote = join(root, "remote");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const log = join(root, "ssh.log");
  for (const folder of [join(remote, "g"), bin, join(home, "bin")]) await mkdir(folder, { recursive: true });
  // git for Windows converts line breaks by default; the user's own configuration here says not to.
  await writeFile(join(home, ".gitconfig"), "[core]\n\tautocrlf = false\n");
  const realGit = (await findCommand("git"))![0]!;
  const shim = `const fs = require("node:fs"), cp = require("node:child_process");
const argv = process.argv.slice(2);
if (argv.includes("-V") || argv.includes("-G")) { process.stderr.write("OpenSSH_9.6p1, fake\\n"); process.exit(0); }
const [, command, path] = /^(git-upload-pack) '(.+)'$/.exec(argv.at(-1)) ?? [];
fs.appendFileSync(${JSON.stringify(log)}, argv.at(-2) + " " + argv.at(-1) + "\\n");
if (!command) process.exit(2);
process.exit(cp.spawnSync(${JSON.stringify(realGit)}, ["upload-pack", ${JSON.stringify(remote)} + "/" + path], { stdio: "inherit" }).status ?? 1);
`;
  if (WINDOWS) {
    await writeFile(join(bin, "ssh.cjs"), shim);
    // findCommand reads this like an npm shim: the entry script between "%dp0%\" and a closing quote.
    await writeFile(join(bin, "ssh.cmd"), `@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\ssh.cjs" %*\r\n`);
    await writeFile(join(home, "bin", "ssh"), `#!/bin/sh\nexec "${fwd(process.execPath)}" "${fwd(join(bin, "ssh.cjs"))}" "$@"\n`);
  } else {
    await writeFile(join(bin, "ssh"), `#!${process.execPath}\n${shim}`);
    await chmod(join(bin, "ssh"), 0o755);
  }
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  process.env.PATH = bin + delimiter + (saved.PATH ?? "");
  process.env.HOME = home;
  const env = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.test" };
  const git = (cwd: string, ...args: string[]) => execFileSync(realGit, args, { cwd, env, encoding: "utf8" }).trim();
  const commitFile = async (cwd: string, file: string, content: string, push = true) => {
    await writeFile(join(cwd, file), content);
    git(cwd, "add", file);
    git(cwd, "commit", "-q", "-m", file);
    if (push) git(cwd, "push", "-q", "origin", "main");
    return git(cwd, "rev-parse", "HEAD");
  };
  const fetches = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  git(root, "init", "-q", "--bare", "-b", "main", join(remote, "g", "web.git"));
  git(root, "clone", "-q", join(remote, "g", "web.git"), "seed");
  const seed = join(root, "seed");
  git(seed, "checkout", "-q", "-b", "main");
  const first = await commitFile(seed, "README.md", "one\n");
  git(root, "clone", "-q", join(remote, "g", "web.git"), "web");
  const web = join(root, "web");
  // The fetch must name the stored address, never what the folder's own config says.
  git(web, "remote", "set-url", "origin", "git@elsewhere.test:other/repo.git");
  await writeFile(join(web, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch ${JSON.stringify(fwd(join(root, "hook-ran")))}\n`);
  await chmod(join(web, ".git", "hooks", "post-merge"), 0o755);

  const db = openDb(await prepareDataDir(join(root, "data")));
  const project = createProject(db, { name: "P" });
  const repository = createRepository(db, project.id, { name: "web", location: web, defaultBranch: "main" });
  insertRepositoryClone(db, repository.id, { url: "git@gitlab.example.test:g/web.git", branch: null });
  updateRepositoryClone(db, repository.id, { state: "cloned", checkedOutBranch: "main", commit: first, updatedAt: "2026-01-01T00:00:00.000Z" });
  const update = () => localUpdateJob({ db, repositoryId: repository.id }, new AbortController().signal);
  const state = () => {
    const row = getRepositoryClone(db, repository.id)!;
    return { state: row.state, reason: row.reason, branch: row.checkedOutBranch, commit: row.commit };
  };
  const refs = () => git(web, "for-each-ref") + "\n" + git(web, "rev-parse", "HEAD");
  const restore = () => {
    process.env.PATH = saved.PATH;
    process.env.HOME = saved.HOME;
  };
  return { root, remote, home, web, seed, first, db, project, repository, git, commitFile, fetches, update, state, refs, restore };
}

test("TB-043: the update fast-forwards, skips local changes, other branches and diverged history before touching anything, and keeps commits ahead", async () => {
  const { root, web, seed, first, db, project, git, commitFile, fetches, update, state, refs, repository, restore } = await updateWorld("update");
  try {

    // AC1: behind, so fast-forwarded; the clone's own hook never runs (AC15).
    const second = await commitFile(seed, "new.txt", "two\n");
    await update();
    assert.deepEqual(state(), { state: "up-to-date", reason: null, branch: "main", commit: second });
    assert.equal(await readFile(join(web, "new.txt"), "utf8"), "two\n");
    assert.notEqual(getRepositoryClone(db, repository.id)!.updatedAt, "2026-01-01T00:00:00.000Z");
    assert.deepEqual(await fetches(), ["git@gitlab.example.test git-upload-pack 'g/web.git'"], "the stored address only");
    await assert.rejects(access(join(root, "hook-ran")), "no hook ran");

    // AC3: at the remote tip, nothing changes on disk.
    const mtime = (await stat(join(web, "new.txt"))).mtimeMs;
    await update();
    assert.deepEqual(state(), { state: "up-to-date", reason: null, branch: "main", commit: second });
    assert.equal((await stat(join(web, "new.txt"))).mtimeMs, mtime);

    // AC4: a tracked change: skipped before the fetch, so no ref moves.
    const third = await commitFile(seed, "third.txt", "three\n");
    await writeFile(join(web, "README.md"), "mine\n");
    const before = { refs: refs(), fetches: (await fetches()).length };
    await update();
    assert.deepEqual(state(), { state: "update-skipped", reason: "local-changes", branch: "main", commit: second });
    assert.equal(refs(), before.refs);
    assert.equal((await fetches()).length, before.fetches, "no fetch");
    assert.equal(await readFile(join(web, "README.md"), "utf8"), "mine\n");
    git(web, "checkout", "-q", "--", "README.md");

    // AC5: another branch, or a detached commit.
    git(web, "checkout", "-q", "-b", "feature");
    await update();
    assert.deepEqual(state(), { state: "update-skipped", reason: "other-branch", branch: "feature", commit: second });
    git(web, "checkout", "-q", "--detach");
    await update();
    assert.deepEqual(state(), { state: "update-skipped", reason: "other-branch", branch: null, commit: second });
    git(web, "checkout", "-q", "main");
    assert.equal((await fetches()).length, before.fetches, "no fetch");

    // AC4: an untracked file the new commit adds: the merge refuses, the file stays.
    await writeFile(join(web, "third.txt"), "untracked\n");
    await update();
    assert.deepEqual(state(), { state: "update-skipped", reason: "local-changes", branch: "main", commit: second });
    assert.equal(await readFile(join(web, "third.txt"), "utf8"), "untracked\n");
    assert.equal(git(web, "rev-parse", "HEAD"), second);
    await rm(join(web, "third.txt"));
    await update();
    assert.deepEqual(state(), { state: "up-to-date", reason: null, branch: "main", commit: third });

    // An ignored file (a tester's .env) the new commit adds: the merge refuses rather than replace it.
    await writeFile(join(web, ".git", "info", "exclude"), ".env\n");
    await writeFile(join(web, ".env"), "SECRET=mine\n");
    const withEnv = await commitFile(seed, ".env", "SECRET=upstream\n");
    await update();
    assert.deepEqual(state(), { state: "update-skipped", reason: "local-changes", branch: "main", commit: third });
    assert.equal(await readFile(join(web, ".env"), "utf8"), "SECRET=mine\n");
    await rm(join(web, ".env"));
    await update();
    assert.deepEqual(state(), { state: "up-to-date", reason: null, branch: "main", commit: withEnv });

    // Commits ahead of the remote count as up to date (EM); diverged history is skipped.
    const ahead = await commitFile(web, "local.txt", "local\n", false);
    await update();
    assert.deepEqual(state(), { state: "up-to-date", reason: null, branch: "main", commit: ahead });
    await commitFile(seed, "other.txt", "other\n");
    await update();
    assert.deepEqual(state(), { state: "update-skipped", reason: "not-fast-forward", branch: "main", commit: ahead });
    assert.equal(git(web, "rev-parse", "HEAD"), ahead);
    await assert.rejects(access(join(root, "hook-ran")), "no hook ran");

    // AC11: the folder is gone: reported, never created. No clone row with a commit: nothing at all.
    const gone = createRepository(db, project.id, { name: "gone", location: join(root, "gone"), defaultBranch: "main" });
    insertRepositoryClone(db, gone.id, { url: "git@gitlab.example.test:g/gone.git", branch: null });
    await localUpdateJob({ db, repositoryId: gone.id }, new AbortController().signal);
    assert.equal(getRepositoryClone(db, gone.id)!.state, "cloning", "no commit: no update");
    updateRepositoryClone(db, gone.id, { state: "cloned", commit: first });
    await localUpdateJob({ db, repositoryId: gone.id }, new AbortController().signal);
    assert.deepEqual([getRepositoryClone(db, gone.id)!.state, getRepositoryClone(db, gone.id)!.reason], ["update-failed", "folder-missing"]);
    await assert.rejects(access(join(root, "gone")));

    // AC20: one audit entry per update, with names and the outcome only.
    const entries = listAudit(db, 50).filter((entry) => entry.action === "repository.update");
    assert.equal(entries.length, 12, "the call without a commit wrote none");
    assert.deepEqual(entries[0]!.detail, { projectId: project.id, repository: "gone", outcome: "folder-missing" });
    db.close();
  } finally {
    restore();
  }
});

test("TB-044 Q2: `-c core.hooksPath=<null device>` stops a post-checkout hook, the clone's own and one from the user's configuration, on every platform", async () => {
  const root = join(base, "hooks");
  const home = join(root, "home");
  const repo = join(root, "repo");
  const marker = (name: string) => join(root, name);
  const hook = (name: string) => `#!/bin/sh\necho ran > "${fwd(marker(name))}"\n`;
  await mkdir(join(home, "hooks"), { recursive: true });
  await mkdir(repo, { recursive: true });
  const realGit = (await findCommand("git"))![0]!;
  const env = { ...process.env, HOME: home, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.test" };
  const git = (...args: string[]) => execFileSync(realGit, args, { cwd: repo, env, encoding: "utf8" }).trim();
  const ran = (name: string) => access(marker(name)).then(() => true, () => false);
  await writeFile(join(home, ".gitconfig"), "[core]\n\tautocrlf = false\n");
  git("init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "a");

  // The clone's own hook: runs under plain git (the control), not under the hardening.
  await writeFile(join(repo, ".git", "hooks", "post-checkout"), hook("own"));
  await chmod(join(repo, ".git", "hooks", "post-checkout"), 0o755);
  git("checkout", "-q", "-b", "control-own");
  assert.equal(await ran("own"), true, "control: plain git runs the clone's post-checkout hook, so this test can fail");
  await rm(marker("own"));
  git(...HARDENING, "checkout", "-q", "-b", "hardened-own");
  assert.equal(await ran("own"), false, "the clone's own hook did not run");

  // The user's own configuration: a hooks folder for every repository.
  await writeFile(join(home, "hooks", "post-checkout"), hook("global"));
  await chmod(join(home, "hooks", "post-checkout"), 0o755);
  await writeFile(join(home, ".gitconfig"), `[core]\n\tautocrlf = false\n\thooksPath = ${fwd(join(home, "hooks"))}\n`);
  git("checkout", "-q", "-b", "control-global");
  assert.equal(await ran("global"), true, "control: plain git runs the user's post-checkout hook");
  await rm(marker("global"));
  git(...HARDENING, "checkout", "-q", "-b", "hardened-global");
  assert.equal(await ran("global"), false, "the user's hook did not run");
  assert.equal(await ran("own"), false, "nor did the clone's");
});

// Windows looks a bare command name up in the working folder first. The clone's folder is the working folder of every
// update call, and anything in it may be planted by the repository's code: git must still run the real ssh and sh.
test("TB-044 Q2: a fetch run in a folder holding a planted ssh.exe and sh.exe uses the real ones", { skip: !WINDOWS && "Windows looks commands up in the working folder" }, async () => {
  const world = await updateWorld("planted");
  try {
    // Programs that cannot speak git or run a script: if either were started, the update could not end up-to-date.
    const decoy = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");
    for (const name of ["ssh.exe", "sh.exe", "git.exe", "ssh-add.exe"]) await copyFile(decoy, join(world.web, name));
    const tip = await world.commitFile(world.seed, "new.txt", "two\n");
    const before = (await world.fetches()).length;
    await world.update();
    assert.deepEqual(world.state(), { state: "up-to-date", reason: null, branch: "main", commit: tip });
    assert.equal(await readFile(join(world.web, "new.txt"), "utf8"), "two\n");
    assert.equal((await world.fetches()).length, before + 1, "the fetch went through the real ssh path, to the stored address");
    assert.deepEqual((await world.fetches()).at(-1), "git@gitlab.example.test git-upload-pack 'g/web.git'");
    assert.equal(world.git(world.web, "status", "--porcelain", "--untracked-files=no"), "", "the decoys are untracked files only");
    // The same holds one folder down, where a repository's code may also put them.
    await mkdir(join(world.web, ".git", "hooks"), { recursive: true });
    for (const name of ["ssh.exe", "sh.exe"]) await copyFile(decoy, join(world.web, ".git", "hooks", name));
    const next = await world.commitFile(world.seed, "again.txt", "three\n");
    await world.update();
    assert.deepEqual(world.state(), { state: "up-to-date", reason: null, branch: "main", commit: next });
  } finally {
    world.db.close();
    world.restore();
  }
});
