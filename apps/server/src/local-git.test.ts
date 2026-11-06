import assert from "node:assert/strict";
import { chmod, chown, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { absentOrEmpty, cleanClone, shellFolderPicker } from "./local-clone.ts";
import { classify, gitArgs, gitEnvironment, HARDENING, progressOf, run } from "./local-git.ts";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-local-git-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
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
  const safe = Object.keys(gitEnvironment({ withSshCommand: false })).filter((key) => !["GIT_TERMINAL_PROMPT", "LC_ALL"].includes(key));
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
  assert.deepEqual(keys(own), [...safe, "GIT_CEILING_DIRECTORIES", "GIT_SSH_COMMAND", "GIT_TERMINAL_PROMPT", "LC_ALL", "SSH_AUTH_SOCK"].sort());

  const config = gitEnvironment({ withSshCommand: false, sshCommand: "ignored", sshAuthSock: "/tmp/agent.sock" });
  assert.ok(!("GIT_SSH_COMMAND" in config), "the config call reads core.sshCommand without an override");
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

const identity = async (path: string) => {
  const found = await lstat(path, { bigint: true });
  return `${found.dev}:${found.ino}`;
};

test("TB-042 AC31: cleanup removes a folder the clone created, empties one that was empty, and leaves links, files and other paths alone", async () => {
  const outside = join(base, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "mine");

  const created = join(base, "created");
  await mkdir(join(created, ".git", "objects"), { recursive: true });
  await writeFile(join(created, "README.md"), "x");
  await symlink(outside, join(created, "link"));
  await cleanClone(created, "remove-folder", await identity(created));
  await assert.rejects(readdir(created), { code: "ENOENT" });

  const existing = join(base, "existing");
  await mkdir(join(existing, ".git"), { recursive: true });
  await writeFile(join(existing, "file.txt"), "x");
  await symlink(outside, join(existing, "link"));
  await cleanClone(existing, "empty-folder", await identity(existing));
  assert.deepEqual(await readdir(existing), [], "the folder stays, empty");
  assert.deepEqual(await readdir(outside), ["keep.txt"], "a link inside is removed, never followed");

  const linked = join(base, "linked");
  await symlink(outside, linked);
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

test("TB-042 AC31 (security): a folder replaced since the write step, e.g. cloned by hand while Test Bench was down, is never cleaned", async () => {
  const target = join(base, "replaced");
  await mkdir(target);
  const recorded = await identity(target);
  // The user removes the folder and clones again by hand: same path, another folder.
  await rm(target, { recursive: true });
  await mkdir(join(base, "spacer"));
  await mkdir(join(target, ".git"), { recursive: true });
  await writeFile(join(target, "work.txt"), "mine");
  assert.notEqual(await identity(target), recorded);
  await cleanClone(target, "remove-folder", recorded);
  await cleanClone(target, "empty-folder", recorded);
  assert.deepEqual((await readdir(target)).sort(), [".git", "work.txt"], "the hand-made folder keeps everything");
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
