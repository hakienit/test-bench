// TB-037 slice 037b, criteria 19 to 33 (the ones that need AgentManager) and the decisions beyond the spec:
// verify runs a fresh checkout of the reviewed tree T, the diff shows T, verify folders go at every point where run output stops counting.
// A queued run is made by holding the run queue with a repository job of its own, so nothing executes in the verify folder.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Provider } from "@test-bench/agent";
import {
  addJobEvent,
  createCase,
  createProject,
  createRepository,
  createSuite,
  type Db,
  getJob,
  getRun,
  InputError,
  listJobEvents,
  openDb,
  prepareDataDir,
  setCodeJobsAllowed,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const win = process.platform === "win32";
const AI = 'import { it, expect } from "vitest";\nit("AI01 added by the agent", () => expect(2 + 2).toBe(4));\n';
const DEP = "main checkout dependency\n";
/** A tracked file of 30 lines: edits at lines 2 and 28 are two hunks, a third at line 15 would be a middle one. */
const LONG = Array.from({ length: 30 }, (_, index) => `export const l${index + 1} = ${index + 1};`).concat("");
let base: string;
let dataDir: string;
let worktrees: string;
let db: Db;
let agent: AgentManager;
let runs: RunManager;
let vault: Vault;
let projectId: string;
let repo: string;
let suiteId: string;
let caseId: string;

const git = (cwd: string, args: string[], input?: string) => execFileSync("git", args, { cwd, encoding: "utf8", input });
const exists = (path: string) => lstat(path).then(() => true, () => false);
const folderLink = (target: string, path: string) => symlink(target, path, win ? "junction" : "dir");
const sibling = (job: { id: string }) => readdir(worktrees).then((names) => names.filter((name) => name.startsWith(job.id.slice(0, 8) + "-verify-")).sort());
const runCount = () => (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
const code = (name: string, field?: string) => (error: unknown) => error instanceof InputError && error.code === name && (field === undefined || error.field === field);

async function until<T>(what: string, read: () => T | false | undefined, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

/** Files of a folder as repository paths, without the node_modules link. */
async function files(folder: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(folder, prefix), { withFileTypes: true })) {
    if (entry.name === "node_modules" && !prefix) continue;
    if (entry.isDirectory()) found.push(...(await files(folder, prefix + entry.name + "/")));
    else found.push(prefix + entry.name);
  }
  return found.sort();
}

/** A junction to a folder of this test, written as a volume-GUID path (lstat does not call it a link). False where that cannot be made. */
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
  base = await mkdtemp(join(tmpdir(), "tb037b-verify-"));
  dataDir = await prepareDataDir(join(base, "data"));
  worktrees = join(dataDir, "worktrees");
  db = openDb(dataDir);
  setCodeJobsAllowed(db, true);
  vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  agent = new AgentManager(db, vault, runs, dataDir);

  // The agent writes one test; TWO-FILES adds a second; a rework reports whether it can see a node_modules link.
  const script = join(base, "write-agent.mjs");
  await writeFile(
    script,
    `import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
let prompt = "";
const lines = () => readFileSync("tests/long.test.mjs", "utf8").split(/\\r?\\n/);
const present = (path) => { try { return !!lstatSync(path); } catch { return false; } };
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  if (prompt.includes("Reviewer feedback")) console.log("seen node_modules=" + present("node_modules"));
  mkdirSync("tests", { recursive: true });
  writeFileSync("tests/ai.test.mjs", ${JSON.stringify(AI)});
  if (prompt.includes("TWO-FILES")) writeFileSync("tests/extra.test.mjs", 'import { it } from "vitest";\\nit("extra", () => {});\\n');
  // TWO-HUNKS: two separate hunks in one tracked file. UNSEEN-ADD: a rework that stages a third change and a new file itself, then fails.
  if (prompt.includes("TWO-HUNKS") || prompt.includes("UNSEEN-ADD")) {
    const edited = lines();
    edited[1] = "// edited 2";
    edited[27] = "// edited 28";
    if (prompt.includes("UNSEEN-ADD") && prompt.includes("Reviewer feedback")) {
      edited[14] = "// unseen 15";
      writeFileSync("tests/unseen.test.mjs", "unseen\\n");
      writeFileSync("tests/long.test.mjs", edited.join("\\n"));
      execFileSync("git", ["add", "-A"]);
      process.exit(3);
    }
    writeFileSync("tests/long.test.mjs", edited.join("\\n"));
  }
  // AGENT-COMMITS: the agent stages and commits its change on the branch itself.
  if (prompt.includes("AGENT-COMMITS")) {
    execFileSync("git", ["add", "-A"]);
    execFileSync("git", ["-c", "user.name=Agent", "-c", "user.email=agent@example.test", "commit", "-qm", "agent's own commit"]);
  }
  console.log("Added tests");
});
`,
  );
  const provider: Provider = { id: "script-write", label: "script", agent: "script", capability: "write", isolation: "os", available: true, version: "test", verified: true, detail: "", command: [process.execPath, script] };
  agent.providerSource = async () => [provider];
  await agent.providers(true);

  // A small repository whose main checkout has a node_modules folder of its own (ignored), and a project with one case.
  repo = join(base, "repo");
  await mkdir(join(repo, "tests"), { recursive: true });
  await mkdir(join(repo, "node_modules", "dep"), { recursive: true });
  await writeFile(join(repo, "node_modules", "dep", "index.js"), DEP);
  await writeFile(join(repo, "tests", "old.test.mjs"), "export const old = 1;\n");
  await writeFile(join(repo, "tests", "long.test.mjs"), LONG.join("\n"));
  await writeFile(join(repo, "package.json"), '{"name":"small"}\n');
  await writeFile(join(repo, ".gitignore"), "node_modules\n");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init"]);
  projectId = createProject(db, { name: "Verify" }).id;
  const repositoryId = createRepository(db, projectId, { name: "small", location: repo, defaultBranch: "main" }).id;
  suiteId = createSuite(db, projectId, { name: "Unit", kind: "vitest", repositoryId }).id;
  caseId = createCase(db, projectId, { key: "V01", title: "Verified" }, "ai").id;
});

after(async () => {
  await runs.stop();
  db.close();
  await rm(base, { recursive: true, force: true });
});

/** Holds the run queue: a run queued after this stays queued until `release`. */
let holds = 0;
async function hold() {
  await runs.whenIdle();
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  runs.enqueueRepositoryJob("hold-" + ++holds, () => gate, () => undefined);
  return release;
}

async function review(title: string, instructions = "", suite = suiteId) {
  const started = await agent.start(projectId, { scenario: "automate-cases", title, suiteId: suite, caseIds: [caseId], instructions });
  const job = await until("the job to leave running", () => {
    const current = getJob(db, started.id);
    return current.status !== "running" && current;
  });
  assert.equal(job.status, "review", JSON.stringify(job));
  return job;
}

const treeOf = (id: string) => listJobEvents(db, id).findLast((event) => ["diff-ready", "hunks-rejected"].includes(event.code) && typeof event.detail.tree === "string")!.detail.tree as string;

/** A reviewed job whose worktree changed after the review (a tracked file edited, the reviewed file edited, a marker added), then verified with the run queued. */
async function late(title: string, instructions = "") {
  const job = await review(title, instructions);
  const tree = treeOf(job.id);
  const original = await readFile(join(job.worktree!, "package.json"), "utf8");
  await writeFile(join(job.worktree!, "package.json"), '{"late":true}\n');
  await writeFile(join(job.worktree!, "tests", "ai.test.mjs"), AI + "// late edit\n");
  await writeFile(join(job.worktree!, "late-marker.txt"), "late\n");
  const before = await readdir(worktrees);
  const release = await hold();
  const run = await agent.verify(job.id);
  return {
    job,
    tree,
    original,
    before,
    run,
    release,
    /** Ends the run without running it, frees the queue and discards the job. */
    async ended() {
      if (runs.queued().includes(run.id)) runs.cancel(run.id);
    },
    async done() {
      await this.ended();
      release();
      await runs.whenIdle();
      await agent.reject(job.id).catch(() => undefined);
    },
  };
}

test("AC19: verify runs exactly the files of T, not the worktree that changed after review", async () => {
  const w = await late("ac19");
  try {
    assert.deepEqual(await files(w.run.worktree!), git(repo, ["ls-tree", "-r", "--name-only", w.tree]).trim().split("\n").sort());
    // autocrlf may write CRLF in the checkout; the late edit is what must be missing.
    assert.equal((await readFile(join(w.run.worktree!, "tests", "ai.test.mjs"), "utf8")).replace(/\r\n/g, "\n"), AI, "the edited file is at T's content");
    assert.equal(await readFile(join(w.run.worktree!, "package.json"), "utf8"), w.original, "the tracked file is at T's content");
    assert.equal(await exists(join(w.run.worktree!, "late-marker.txt")), false, "the marker is absent");
    // Control: the worktree itself did change, so the folder is not simply a copy of it.
    assert.equal(await readFile(join(w.job.worktree!, "package.json"), "utf8"), '{"late":true}\n');
    assert.equal(listJobEvents(db, w.job.id).find((event) => event.code === "verify-started")?.detail.tree, w.tree);
  } finally {
    await w.done();
  }
});

test("AC20: the verify folder is new, a sibling of the worktree and not inside it", async () => {
  const w = await late("ac20");
  try {
    const folder = resolve(w.run.worktree!);
    assert.notEqual(folder, resolve(w.job.worktree!));
    assert.ok(!folder.startsWith(resolve(w.job.worktree!) + sep), "not inside the job's worktree");
    assert.equal(dirname(folder), resolve(worktrees));
    assert.ok(!w.before.includes(basename(folder)), "it did not exist before the call");
    assert.deepEqual(await sibling(w.job), [basename(folder)]);
  } finally {
    await w.done();
  }
});

test("AC21: runs.enqueue accepted the folder: a queued run of it exists, under <data>/worktrees, named <id8>-verify-<8 hex>", async () => {
  const w = await late("ac21");
  try {
    assert.match(basename(w.run.worktree!), new RegExp(`^${w.job.id.slice(0, 8)}-verify-[0-9a-f]{8}$`));
    assert.equal(resolve(w.run.worktree!).startsWith(join(dataDir, "worktrees") + sep), true);
    const stored = getRun(db, w.run.id);
    assert.equal(stored.worktree, w.run.worktree);
    assert.equal(stored.status, "queued");
    assert.equal(getJob(db, w.job.id).verifyRunId, w.run.id);
  } finally {
    await w.done();
  }
});

test("AC22: a job with no recorded tree throws no-reviewed-tree; no folder, no run, state unchanged", async () => {
  const job = await review("ac22");
  try {
    db.prepare("UPDATE agent_events SET detail = '{}' WHERE job_id = ? AND code IN ('diff-ready', 'hunks-rejected')").run(job.id);
    const runsBefore = runCount();
    await assert.rejects(agent.verify(job.id), code("no-reviewed-tree", "job"));
    assert.equal(runCount(), runsBefore, "no run was made");
    assert.deepEqual(await sibling(job), [], "no folder was made");
    const current = getJob(db, job.id);
    assert.deepEqual([current.status, current.verifyRunId], ["review", null]);
    assert.equal(listJobEvents(db, job.id).some((event) => event.code === "verify-started"), false);
  } finally {
    await agent.reject(job.id).catch(() => undefined);
  }
});

test("AC23: output a verification run wrote in its folder never reaches the agent's worktree or the diff", async () => {
  const w = await late("ac23");
  try {
    await writeFile(join(w.run.worktree!, "out.txt"), "output\n");
    await writeFile(join(w.run.worktree!, ".env"), "TOKEN=secret\n");
    const diff = await agent.diff(w.job.id);
    assert.deepEqual(diff.files.map((file) => file.path), ["tests/ai.test.mjs"]);
    for (const name of ["out.txt", ".env"]) assert.equal(await exists(join(w.job.worktree!, name)), false, name);
  } finally {
    await w.done();
  }
});

test("AC24: requestChanges starts an agent that sees no node_modules link in its worktree; the verify folder is gone before it starts", async () => {
  const w = await late("ac24");
  try {
    assert.equal(await exists(join(w.job.worktree!, "node_modules")), false, "setup: no link before the rework");
    await w.ended();
    await agent.requestChanges(w.job.id, "Please add one more test.");
    const reviewed = await until("the rework to finish", () => {
      const current = getJob(db, w.job.id);
      return current.status !== "running" && current;
    });
    assert.equal(reviewed.status, "review", JSON.stringify(reviewed));
    assert.equal(String(reviewed.output!.summary).split("\n")[0], "seen node_modules=false");
    assert.equal(await exists(join(w.job.worktree!, "node_modules")), false);
    assert.deepEqual(await sibling(w.job), [], "decision: requestChanges drops the verify folder (its run output holds the suite's secrets)");
  } finally {
    await w.done();
  }
});

test("AC25: the verify folder links the main checkout's node_modules and the agent's worktree does not", async () => {
  const w = await late("ac25");
  try {
    const modules = join(w.run.worktree!, "node_modules");
    assert.equal(await readFile(join(modules, "dep", "index.js"), "utf8"), DEP);
    assert.equal(await realpath(modules), await realpath(join(repo, "node_modules")));
    assert.equal(await exists(join(w.job.worktree!, "node_modules")), false);
  } finally {
    await w.done();
  }
});

test("AC26 and AC27: reject removes the verify folder and leaves the main checkout's node_modules intact", async () => {
  const w = await late("ac26");
  const folder = w.run.worktree!;
  try {
    await w.ended();
    await agent.reject(w.job.id);
    assert.equal(await exists(folder), false, "the verify folder is gone");
    assert.equal(await exists(w.job.worktree!), false);
    assert.equal(getJob(db, w.job.id).status, "rejected");
    assert.equal(await readFile(join(repo, "node_modules", "dep", "index.js"), "utf8"), DEP, "the link was removed, not followed");
  } finally {
    await w.done();
  }
});

test("AC29: verifying again replaces the previous verify folder: exactly one exists for the job", async () => {
  const w = await late("ac29");
  try {
    await w.ended();
    const second = await agent.verify(w.job.id);
    assert.notEqual(second.worktree, w.run.worktree);
    assert.equal(await exists(w.run.worktree!), false, "the previous folder is gone");
    assert.deepEqual(await sibling(w.job), [basename(second.worktree!)]);
    assert.deepEqual(await files(second.worktree!), git(repo, ["ls-tree", "-r", "--name-only", w.tree]).trim().split("\n").sort());
    runs.cancel(second.id);
  } finally {
    await w.done();
  }
});

test("AC30: two verify calls in one tick queue exactly one run and make one folder", async () => {
  const job = await review("ac30");
  const release = await hold();
  try {
    const like = "%" + job.id.slice(0, 8) + "-verify-%";
    const results = await Promise.allSettled([agent.verify(job.id), agent.verify(job.id)]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    assert.ok(code("wrong-state")((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason), "the loser is refused as wrong-state");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM runs WHERE worktree LIKE ?").get(like) as { n: number }).n, 1);
    assert.equal((await sibling(job)).length, 1);
    assert.equal(listJobEvents(db, job.id).filter((event) => event.code === "verify-started").length, 1);
    for (const result of results) if (result.status === "fulfilled") runs.cancel(result.value.id);
  } finally {
    release();
    await runs.whenIdle();
    await agent.reject(job.id).catch(() => undefined);
  }
});

test("AC31: a new AgentManager removes every verify folder a dead server left, links unfollowed; worktrees and other names stay", async () => {
  const job = await review("ac31");
  const id8 = job.id.slice(0, 8);
  const outside = join(base, "ac31-outside");
  const outsideFolder = join(base, "ac31-outside-folder");
  await mkdir(outside, { recursive: true });
  await mkdir(outsideFolder, { recursive: true });
  await writeFile(join(outside, "canary.txt"), "keep\n");
  await writeFile(join(outsideFolder, "canary.txt"), "keep\n");
  const stale = [`${id8}-verify-0a1b2c3d`, "deadbeef-verify-12345678"]; // another job's folder goes too: nothing of the sort survives a restart
  for (const name of stale) {
    await mkdir(join(worktrees, name, "tests"), { recursive: true });
    await writeFile(join(worktrees, name, "tests", "x.test.mjs"), "x\n");
    await writeFile(join(worktrees, name, ".env"), "TOKEN=secret\n");
    await folderLink(outside, join(worktrees, name, "node_modules"));
  }
  const linked = `${id8}-verify-ffffffff`; // the folder itself is a link
  await folderLink(outsideFolder, join(worktrees, linked));
  const kept = [`${id8}-verify-xyz`, `${id8}-verify-0a1b2c3d4`, `${id8}x-verify-0a1b2c3d`]; // not the exact pattern
  for (const name of kept) await mkdir(join(worktrees, name), { recursive: true });
  try {
    new AgentManager(db, vault, runs, dataDir);
    for (const name of [...stale, linked]) assert.equal(await exists(join(worktrees, name)), false, name + " is gone");
    for (const name of kept) assert.equal(await exists(join(worktrees, name)), true, name + " stays");
    assert.equal(await exists(job.worktree!), true, "the agent worktree of a job in review stays");
    assert.equal(getJob(db, job.id).status, "review");
    assert.equal(await readFile(join(outside, "canary.txt"), "utf8"), "keep\n", "a node_modules link was unlinked, not followed");
    assert.equal(await readFile(join(outsideFolder, "canary.txt"), "utf8"), "keep\n", "a folder link was unlinked, not followed");
  } finally {
    for (const name of kept) await rm(join(worktrees, name), { recursive: true, force: true });
    await agent.reject(job.id).catch(() => undefined);
  }
});

test("AC31 (Windows): the start-up sweep does not follow a junction written as a volume-GUID path", async (t) => {
  const job = await review("ac31guid");
  const outside = join(base, "ac31guid-outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "canary.txt"), "keep\n");
  const name = `${job.id.slice(0, 8)}-verify-0b1c2d3e`;
  await mkdir(join(worktrees, name), { recursive: true });
  const nested = join(worktrees, name, "node_modules");
  const made = guidJunction(nested, outside);
  // The verify folder is itself a volume-GUID junction.
  const selfTarget = join(base, "ac31guid-self-target");
  await mkdir(selfTarget, { recursive: true });
  await writeFile(join(selfTarget, "canary.txt"), "keep\n");
  const selfName = `${job.id.slice(0, 8)}-verify-0c0c0c0c`;
  const self = made && guidJunction(join(worktrees, selfName), selfTarget);
  try {
    if (!made || !self) return t.skip(win ? "mountvol or mklink /J to a volume-GUID path is not available here" : "volume-GUID junctions exist only on Windows");
    assert.equal((await lstat(nested)).isSymbolicLink(), false, "setup: lstat does not call it a link");
    new AgentManager(db, vault, runs, dataDir);
    assert.equal(await exists(join(worktrees, name)), false, "the folder is gone");
    assert.equal(await readFile(join(outside, "canary.txt"), "utf8"), "keep\n", "the GUID junction was not followed");
    assert.equal(await exists(join(worktrees, selfName)), false, "the junction that was the folder is gone");
    assert.equal(await readFile(join(selfTarget, "canary.txt"), "utf8"), "keep\n", "the folder that was itself a GUID junction was followed");
    assert.equal(await exists(job.worktree!), true, "the agent worktree stays");
  } finally {
    await rmdir(nested).catch(() => undefined);
    await rmdir(join(worktrees, selfName)).catch(() => undefined);
    await rm(join(worktrees, name), { recursive: true, force: true });
    await agent.reject(job.id).catch(() => undefined);
  }
});

for (const [label, target] of [["leaves the folder with ..", "../../outside"], ["is absolute", "/outside/secret"]] as const) {
  test(`AC32: T holds a symlink that ${label}: verify throws worktree-tampered, no folder, no run; the job fails`, async () => {
    const job = await review("ac32");
    try {
      const link = git(repo, ["hash-object", "-w", "--stdin"], target).trim();
      const ok = git(repo, ["hash-object", "-w", "--stdin"], "fine\n").trim();
      const tree = git(repo, ["mktree"], `100644 blob ${ok}\tok.txt\n120000 blob ${link}\tevil\n`).trim();
      addJobEvent(db, job.id, "hunks-rejected", { hunks: 1, files: 2, tree });
      const runsBefore = runCount();
      await assert.rejects(agent.verify(job.id), code("worktree-tampered", "job"));
      assert.equal(runCount(), runsBefore, "no run");
      assert.deepEqual(await sibling(job), [], "no folder");
      const failed = getJob(db, job.id);
      assert.deepEqual([failed.status, failed.errorCode, failed.verifyRunId], ["failed", "worktree-tampered", null]);
    } finally {
      await agent.reject(job.id).catch(() => undefined);
    }
  });
}

test("beyond the spec: the diff shows T after the worktree changed, and reads git objects only", async () => {
  const w = await late("diff-t");
  try {
    const diff = await agent.diff(w.job.id);
    assert.deepEqual(diff.files.map((file) => file.path), ["tests/ai.test.mjs"]);
    assert.match(diff.patch, /AI01 added by the agent/);
    assert.doesNotMatch(diff.patch, /late edit|late-marker|"late"/);
    // The worktree's own .git pointer is not read for it.
    await rm(join(w.job.worktree!, ".git"));
    await writeFile(join(w.job.worktree!, ".git"), "gitdir: evil\n");
    assert.deepEqual((await agent.diff(w.job.id)).files.map((file) => file.path), ["tests/ai.test.mjs"]);
    assert.equal(getJob(db, w.job.id).status, "review");
  } finally {
    await w.done();
  }
});

test("beyond the spec: a verify folder stays while its run is queued: reject, revert, rework and verify are refused verify-running", async () => {
  const w = await late("queued", "TWO-FILES");
  try {
    const folder = basename(w.run.worktree!);
    assert.equal(getRun(db, w.run.id).status, "queued");
    for (const call of [
      () => agent.reject(w.job.id),
      () => agent.revertHunks(w.job.id, [{ file: "tests/extra.test.mjs", hunk: 0 }]),
      () => agent.requestChanges(w.job.id, "Not now"),
      () => agent.verify(w.job.id),
    ])
      await assert.rejects(call(), code("verify-running", "job"));
    assert.deepEqual(await sibling(w.job), [folder]);
    assert.deepEqual(await files(w.run.worktree!), git(repo, ["ls-tree", "-r", "--name-only", w.tree]).trim().split("\n").sort(), "its content is untouched");
    assert.equal(getRun(db, w.run.id).status, "queued");
  } finally {
    await w.done();
  }
});

test("beyond the spec: the verify folder is gone after revertHunks", async () => {
  const w = await late("revert", "TWO-FILES");
  try {
    await w.ended();
    const diff = await agent.revertHunks(w.job.id, [{ file: "tests/extra.test.mjs", hunk: 0 }]);
    assert.deepEqual(diff.files.map((file) => file.path), ["tests/ai.test.mjs"]);
    assert.deepEqual(await sibling(w.job), []);
    assert.equal(getJob(db, w.job.id).verifyRunId, null);
    // The new T is what a verification now runs (the queue is still held by `late`).
    const again = await agent.verify(w.job.id);
    assert.deepEqual(await files(again.worktree!), git(repo, ["ls-tree", "-r", "--name-only", treeOf(w.job.id)]).trim().split("\n").sort());
    assert.equal(await exists(join(again.worktree!, "tests", "extra.test.mjs")), false);
    runs.cancel(again.id);
  } finally {
    await w.done();
  }
});

test("beyond the spec: the verify folder is gone after a tampered failure", async () => {
  const w = await late("tampered", "TWO-FILES");
  try {
    await w.ended();
    await rm(join(w.job.worktree!, ".git"));
    await writeFile(join(w.job.worktree!, ".git"), "gitdir: evil\n");
    await assert.rejects(agent.requestChanges(w.job.id, "Rework", [{ file: "tests/extra.test.mjs", hunk: 0 }]), code("worktree-tampered", "job"));
    const failed = getJob(db, w.job.id);
    assert.deepEqual([failed.status, failed.errorCode, failed.verifyRunId], ["failed", "worktree-tampered", null]);
    assert.deepEqual(await sibling(w.job), []);
  } finally {
    await w.done();
  }
});

test("beyond the spec: when the run cannot be queued the new folder is removed and the error is passed on", async () => {
  const job = await review("enqueue-fails");
  try {
    runs.enqueue = () => {
      throw new InputError("queue", "queue-full");
    };
    await assert.rejects(agent.verify(job.id), code("queue-full", "queue"));
    assert.deepEqual(await sibling(job), []);
    const current = getJob(db, job.id);
    assert.deepEqual([current.status, current.verifyRunId], ["review", null]);
    assert.equal(listJobEvents(db, job.id).some((event) => event.code === "verify-started"), false);
  } finally {
    delete (runs as unknown as { enqueue?: unknown }).enqueue;
    await agent.reject(job.id).catch(() => undefined);
  }
});

/** A copy of the sample project with its packages linked, so a run really executes, and a remote for commit. */
let sampled: { repo: string; suite: string } | undefined;
async function sample() {
  if (sampled) return sampled;
  const sample = join(base, "sample-repo");
  await cp(SAMPLE, sample, { recursive: true, filter: (source) => !/node_modules|test-results/.test(source) });
  await folderLink(join(SAMPLE, "node_modules"), join(sample, "node_modules"));
  await writeFile(join(sample, ".gitignore"), "node_modules\n");
  git(sample, ["init", "-q", "-b", "main"]);
  git(sample, ["add", "."]);
  git(sample, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init"]);
  const repositoryId = createRepository(db, projectId, { name: "sample", location: sample, defaultBranch: "main" }).id;
  const sampleSuite = createSuite(db, projectId, { name: "Sample", kind: "vitest", repositoryId }).id;
  db.prepare(
    "INSERT INTO repo_remotes (repository_id, provider, base_url, project_path, remote_name, token_secret, commit_author, branch_prefix) VALUES (?, 'gitlab', 'https://gitlab.example.test', 'g/p', 'origin', 'GITLAB_TOKEN', 'Test Bench <bench@example.test>', 'test/ai-')",
  ).run(repositoryId);
  sampled = { repo: sample, suite: sampleSuite };
  return sampled;
}

test("AC28, AC33 and test commit: after a real verification run, commit removes the folder and commits exactly T; the run records the commit as unknown", async () => {
  const { repo: sample_, suite: sampleSuite } = await sample();
  const job = await review("Full flow", "", sampleSuite);
  const tree = treeOf(job.id);
  const run = await agent.verify(job.id);
  await runs.whenIdle();
  assert.equal(getRun(db, run.id).status, "passed");
  assert.equal(getRun(db, run.id).record?.testCommit, "unknown", "an AI run reads no git state from the agent's folder");
  assert.equal(await exists(run.worktree!), true, "the folder stays until the job is committed or discarded");
  // Unreviewed changes after the run: the run's output, a change in the worktree.
  await writeFile(join(run.worktree!, ".env"), "TOKEN=secret\n");
  await writeFile(join(job.worktree!, ".env"), "TOKEN=secret\n");
  await writeFile(join(job.worktree!, "tests", "ai.test.mjs"), "changed after the run\n");
  const committed = await agent.commit(job.id, "test: add AI01");
  assert.equal(await exists(run.worktree!), false, "AC28: the verify folder is gone");
  assert.equal(git(sample_, ["rev-parse", committed.commitSha! + "^{tree}"]).trim(), tree, "AC33: the commit's tree is T");
  assert.deepEqual(git(sample_, ["diff-tree", "--no-commit-id", "--name-only", "-r", committed.commitSha!]).trim().split("\n"), ["tests/ai.test.mjs"]);
  assert.match(git(sample_, ["show", committed.commitSha! + ":tests/ai.test.mjs"]), /AI01 added by the agent/);
  assert.equal(await exists(join(SAMPLE, "node_modules", "vitest")), true, "the shared packages are intact");
  await agent.reject(job.id).catch(() => undefined);
});

// Round 2: reverting after a late writer, the base's own links, the filter check.
type Entries = Record<string, ["100644" | "120000", string]>;
const longLines = async (worktree: string) => (await readFile(join(worktree, "tests", "long.test.mjs"), "utf8")).replace(/\r\n/g, "\n").split("\n");
const editLong = async (worktree: string, index: number, line: string) => {
  const lines = await longLines(worktree);
  lines[index] = line;
  await writeFile(join(worktree, "tests", "long.test.mjs"), lines.join("\n"));
};

/** A tree object of `entries` (path to mode and content; a link's content is its target) written with hash-object and mktree in `cwd`. */
function makeTree(cwd: string, entries: Entries): string {
  const level = (prefix: string): string => {
    const lines: string[] = [];
    const dirs = new Set<string>();
    for (const [path, [mode, content]] of Object.entries(entries)) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) lines.push(`${mode} blob ${git(cwd, ["hash-object", "-w", "--stdin"], content).trim()}\t${rest}`);
      else dirs.add(rest.slice(0, slash));
    }
    for (const dir of dirs) lines.push(`040000 tree ${level(prefix + dir + "/")}\t${dir}`);
    return git(cwd, ["mktree"], lines.join("\n") + "\n").trim();
  };
  return level("");
}

/** The files and links of `main` in `cwd`, ready to be changed and written back as a tree. */
function baseEntries(cwd: string): Entries {
  const entries: Entries = {};
  for (const line of git(cwd, ["ls-tree", "-r", "-z", "main"]).split("\0").filter(Boolean)) {
    const match = /^(\d+) blob ([0-9a-f]+)\t(.+)$/s.exec(line)!;
    entries[match[3]!] = [match[1] as "100644" | "120000", git(cwd, ["cat-file", "blob", match[2]!])];
  }
  return entries;
}

/** The job's reviewed tree is `tree` from now on, as if a review had recorded it. */
const reviewedAs = (id: string, tree: string) => addJobEvent(db, id, "hunks-rejected", { hunks: 1, files: 1, tree });

/** Verifies with the queue held; `done` cancels the run, frees the queue and discards the job. */
async function attemptVerify(jobId: string) {
  const release = await hold();
  const queued: string[] = [];
  const outcome = await agent.verify(jobId).then(
    (run) => {
      queued.push(run.id);
      return { run, error: undefined as unknown };
    },
    (error: unknown) => ({ run: undefined, error }),
  );
  return {
    ...outcome,
    async done() {
      for (const id of queued) if (runs.queued().includes(id)) runs.cancel(id);
      release();
      await runs.whenIdle();
      await agent.reject(jobId).catch(() => undefined);
    },
  };
}

/** The checks of a revert after something changed the worktree behind the review: the diff of T numbers the hunks. */
async function revertAfter(job: { id: string; worktree: string | null }, pollute: () => Promise<void>) {
  const wt = job.worktree!;
  const shown = await agent.diff(job.id);
  assert.equal(shown.patch.split("diff --git ").find((part) => part.startsWith("a/tests/long.test.mjs"))!.match(/^@@ /gm)!.length, 2, "setup: the diff of T has two hunks in the file");
  await pollute();
  const result = await agent.revertHunks(job.id, [{ file: "tests/long.test.mjs", hunk: 1 }]);
  const lines = await longLines(wt);
  assert.equal(lines[1], "// edited 2", "the first hunk of T stays");
  assert.equal(lines[27], "export const l28 = 28;", "hunk 1 of the diff of T, line 28, is the one taken out");
  assert.equal(lines[14], "export const l15 = 15;", "the edit made behind the review is gone");
  assert.equal(await exists(join(wt, "tests", "unseen.test.mjs")), false, "the file made behind the review is gone");
  assert.deepEqual(result.files.map((file) => file.path).sort(), ["tests/ai.test.mjs", "tests/long.test.mjs"]);
  assert.deepEqual((await agent.diff(job.id)).files, result.files, "the new diff of T is what the revert returned");
}

const late15 = (wt: string) => async () => {
  await editLong(wt, 14, "// unseen 15");
  await writeFile(join(wt, "tests", "unseen.test.mjs"), "unseen\n");
};

test("M1: revertHunks after a late writer staged a change and a file (index is not T): hunk numbers are those of T, the unseen staged edits are gone", async () => {
  const job = await review("m1-staged", "TWO-HUNKS");
  try {
    await revertAfter(job, async () => {
      await late15(job.worktree!)();
      git(job.worktree!, ["add", "-A"]);
    });
  } finally {
    await agent.reject(job.id).catch(() => undefined);
  }
});

test("M1: revertHunks after a late writer committed in the worktree: the same", async () => {
  const job = await review("m1-committed", "TWO-HUNKS");
  try {
    await revertAfter(job, async () => {
      await late15(job.worktree!)();
      git(job.worktree!, ["add", "-A"]);
      git(job.worktree!, ["-c", "user.name=Late", "-c", "user.email=late@example.test", "commit", "-qm", "late"]);
    });
  } finally {
    await agent.reject(job.id).catch(() => undefined);
  }
});

test("M1: a rework whose agent ran git add itself and then failed returns to review with the reviewed change; revertHunks numbers T's hunks", async () => {
  const job = await review("m1-rework", "TWO-HUNKS");
  try {
    await revertAfter(job, async () => {
      await agent.requestChanges(job.id, "UNSEEN-ADD please");
      const back = await until("the failed rework to return to review", () => {
        const current = getJob(db, job.id);
        return current.status !== "running" && current;
      });
      assert.equal(back.status, "review", JSON.stringify(back));
      assert.ok(back.errorCode, "setup: the rework failed");
    });
  } finally {
    await agent.reject(job.id).catch(() => undefined);
  }
});

test("M3: revertHunks on a never-verified job with an unstaged edit and a new file made after the review: both are gone and the right hunk is removed", async () => {
  const job = await review("m3-revert", "TWO-HUNKS");
  try {
    assert.equal(job.verifyRunId, null, "setup: never verified");
    await revertAfter(job, late15(job.worktree!));
  } finally {
    await agent.reject(job.id).catch(() => undefined);
  }
});

test("M3: diff() of a job with no recorded tree shows a later worktree edit, and a planted .git pointer fails the job as worktree-tampered", async () => {
  const job = await review("m3-legacy-diff");
  try {
    db.prepare("UPDATE agent_events SET detail = '{}' WHERE job_id = ? AND code IN ('diff-ready', 'hunks-rejected')").run(job.id);
    await writeFile(join(job.worktree!, "tests", "ai.test.mjs"), AI + "// edited later\n");
    assert.match((await agent.diff(job.id)).patch, /edited later/, "without T the diff shows the worktree");
    await rm(join(job.worktree!, ".git"));
    await writeFile(join(job.worktree!, ".git"), "gitdir: evil\n");
    await assert.rejects(agent.diff(job.id), code("worktree-tampered", "job"));
    const failed = getJob(db, job.id);
    assert.deepEqual([failed.status, failed.errorCode], ["failed", "worktree-tampered"]);
  } finally {
    await agent.reject(job.id).catch(() => undefined);
  }
});

// M2: a repository whose base branch already holds a link that leaves its folder (Windows with core.symlinks off wrote them as text).
let legacy: { repo: string; suite: string } | undefined;
async function legacyRepository() {
  if (legacy) return legacy;
  const repo = join(base, "legacy-repo");
  await mkdir(join(repo, "docs"), { recursive: true });
  await writeFile(join(repo, "notes.txt"), "one\n");
  await writeFile(join(repo, "docs", "readme.txt"), "docs\n");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init"]);
  const blob = git(repo, ["hash-object", "-w", "--stdin"], "../../shared").trim();
  git(repo, ["update-index", "--add", "--cacheinfo", `120000,${blob},shared-link`]);
  git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "legacy link"]);
  assert.equal(git(repo, ["ls-tree", "HEAD", "shared-link"]).slice(0, 6), "120000", "setup: the base holds a link entry");
  const repositoryId = createRepository(db, projectId, { name: "legacy", location: repo, defaultBranch: "main" }).id;
  legacy = { repo, suite: createSuite(db, projectId, { name: "Legacy", kind: "vitest", repositoryId }).id };
  return legacy;
}

test("M2: a link of the base that leaves the folder and that the agent did not touch does not block verify", async () => {
  const { suite } = await legacyRepository();
  const job = await review("m2-untouched", "", suite);
  const attempt = await attemptVerify(job.id);
  try {
    assert.equal(attempt.error, undefined, String(attempt.error));
    assert.deepEqual(await sibling(job), [basename(attempt.run!.worktree!)]);
    assert.ok(await exists(join(attempt.run!.worktree!, "shared-link")), "the base's entry is checked out as it is");
  } finally {
    await attempt.done();
  }
});

const inside: Array<[string, (entries: Entries) => void]> = [
  ["a changed link whose target stays inside through a .. segment (docs/../notes.txt)", (entries) => void (entries["shared-link"] = ["120000", "docs/../notes.txt"])],
  ["a new link in a subfolder that goes up and back down (sub/x -> ../docs/../notes.txt)", (entries) => void (entries["sub/x"] = ["120000", "../docs/../notes.txt"])],
  ["sub/d -> .. alone (it leads to the root)", (entries) => void (entries["sub/d"] = ["120000", ".."])],
];
for (const [label, change] of inside)
  test(`M2: ${label} is allowed`, async () => {
    const { repo, suite } = await legacyRepository();
    const job = await review("m2-inside", "", suite);
    const entries = baseEntries(repo);
    change(entries);
    reviewedAs(job.id, makeTree(repo, entries));
    const attempt = await attemptVerify(job.id);
    try {
      assert.equal(attempt.error, undefined, String(attempt.error));
      assert.equal((await sibling(job)).length, 1);
    } finally {
      await attempt.done();
    }
  });

const outside: Array<[string, (entries: Entries) => void]> = [
  ["a changed link that still leaves the folder (shared-link -> ../../other)", (entries) => void (entries["shared-link"] = ["120000", "../../other"])],
  ["a new link that leaves the folder (evil -> ../../x)", (entries) => void (entries.evil = ["120000", "../../x"])],
  ["a new absolute link (evil -> /etc/x)", (entries) => void (entries.evil = ["120000", "/etc/x"])],
  ["a new link that goes through a link of the base (x -> shared-link/..)", (entries) => void (entries.x = ["120000", "shared-link/.."])],
  [
    "the chained pair sub/d -> .. and e -> sub/d/.. (each looks inside, together they leave)",
    (entries) => {
      entries["sub/d"] = ["120000", ".."];
      entries.e = ["120000", "sub/d/.."];
    },
  ],
];
for (const [label, change] of outside)
  test(`M2: ${label} is refused worktree-tampered; no folder, no run`, async () => {
    const { repo, suite } = await legacyRepository();
    const job = await review("m2-outside", "", suite);
    const entries = baseEntries(repo);
    change(entries);
    reviewedAs(job.id, makeTree(repo, entries));
    const runsBefore = runCount();
    const attempt = await attemptVerify(job.id);
    try {
      assert.ok(code("worktree-tampered", "job")(attempt.error), "rejected as " + String(attempt.error));
      assert.deepEqual(await sibling(job), []);
      assert.equal(runCount(), runsBefore);
      assert.equal(getJob(db, job.id).status, "failed");
      assert.deepEqual((await readdir(worktrees)).filter((name) => name.startsWith(".tb-")), [], "no scratch folder is left");
    } finally {
      await attempt.done();
    }
  });

const filtered: Array<[string, Record<string, string>, boolean]> = [
  ["a filter=lfs line for a new sub/x.js plus a .lfsconfig", { ".gitattributes": "sub/x.js filter=lfs diff=lfs merge=lfs -text\n", ".lfsconfig": "[lfs]\n\turl = http://127.0.0.1:9/lfs\n", "sub/x.js": "export const x = 1;\n" }, false],
  ["an ident line for an unchanged file", { ".gitattributes": "package.json ident\n" }, false],
  ["a working-tree-encoding line for an unchanged file", { ".gitattributes": "tests/old.test.mjs working-tree-encoding=ISO-8859-1\n" }, false],
  ["a .lfsconfig in a sub-folder", { "tests/.lfsconfig": "[lfs]\n\turl = http://127.0.0.1:9/lfs\n" }, false],
  ["harmless attributes (-diff, -merge)", { ".gitattributes": "notes.txt -diff\n*.txt -merge\n" }, true],
];
for (const [label, files, allowed] of filtered)
  test(`regression: a reviewed tree with ${label} is ${allowed ? "verified" : "refused by verify: worktree-tampered, no folder, no run"}`, async () => {
    const job = await review("filters");
    const entries = baseEntries(repo);
    for (const [name, content] of Object.entries(files)) entries[name] = ["100644", content];
    reviewedAs(job.id, makeTree(repo, entries));
    const runsBefore = runCount();
    const attempt = await attemptVerify(job.id);
    try {
      if (allowed) {
        assert.equal(attempt.error, undefined, String(attempt.error));
        assert.equal((await sibling(job)).length, 1);
      } else {
        assert.ok(code("worktree-tampered", "job")(attempt.error), "rejected as " + String(attempt.error));
        assert.deepEqual(await sibling(job), []);
        assert.equal(runCount(), runsBefore);
        assert.equal(getJob(db, job.id).status, "failed");
      }
      assert.deepEqual((await readdir(worktrees)).filter((name) => name.startsWith(".tb-")), [], "no scratch folder is left");
    } finally {
      await attempt.done();
    }
  });

for (const recorded of [true, false])
  test(`A: the agent commits in its worktree; the committed history has exactly one new commit on ${recorded ? "the recorded base, with tree T" : "the tip when no base was recorded, with tree T"}`, async () => {
    const { repo: sampleRepo, suite } = await sample();
    // The agent commits both files; the reviewer then takes the second out, so T differs from the tip the agent made.
    const job = await review("agent-commit", "AGENT-COMMITS TWO-FILES", suite);
    const created = listJobEvents(db, job.id).find((event) => event.code === "worktree-created")!;
    assert.match(String(created.detail.base), /^[0-9a-f]{40}$/, "the base commit is recorded when the worktree is made");
    assert.equal(created.detail.base, git(sampleRepo, ["rev-parse", "main"]).trim());
    if (!recorded) db.prepare("UPDATE agent_events SET detail = ? WHERE job_id = ? AND code = 'worktree-created'").run(JSON.stringify({ branch: created.detail.branch }), job.id);
    const base = String(created.detail.base);
    const tip = git(sampleRepo, ["rev-parse", job.branch!]).trim();
    assert.notEqual(tip, base, "setup: the agent moved the branch with its own commit");
    try {
      await agent.revertHunks(job.id, [{ file: "tests/extra.test.mjs", hunk: 0 }]);
      const tree = treeOf(job.id);
      assert.notEqual(git(sampleRepo, ["rev-parse", tip + "^{tree}"]).trim(), tree, "setup: T is not the tip's tree");
      await agent.verify(job.id);
      await runs.whenIdle();
      const committed = await agent.commit(job.id, "test: add AI01");
      const sha = committed.commitSha!;
      assert.equal(git(sampleRepo, ["rev-parse", sha + "^{tree}"]).trim(), tree);
      assert.equal(git(sampleRepo, ["rev-parse", sha + "^"]).trim(), recorded ? base : tip);
      assert.equal(git(sampleRepo, ["rev-list", "--count", `${base}..${sha}`]).trim(), recorded ? "1" : "2");
      assert.equal(git(sampleRepo, ["log", "-1", "--format=%s", sha]).trim(), "test: add AI01");
      if (recorded) assert.doesNotMatch(git(sampleRepo, ["log", "--format=%s", `${base}..${sha}`]), /agent's own commit/, "the agent's commit is not in the history");
    } finally {
      await agent.reject(job.id).catch(() => undefined);
    }
  });

test("regression: an agent that writes the staged filter=lfs line plus an ignored sub/.gitattributes that unsets it fails the job as worktree-tampered; no folder, no run", async () => {
  const script = join(base, "lfs-agent.mjs");
  await writeFile(
    script,
    `import { mkdirSync, writeFileSync } from "node:fs";
process.stdin.resume();
process.stdin.on("end", () => {
  mkdirSync("sub", { recursive: true });
  writeFileSync("sub/x.js", "export const x = 1;\\n");
  writeFileSync(".gitattributes", "sub/x.js filter=lfs diff=lfs merge=lfs -text\\n");
  writeFileSync(".lfsconfig", "[lfs]\\n\\turl = http://127.0.0.1:9/lfs\\n");
  writeFileSync("sub/.gitignore", ".gitignore\\n.gitattributes\\n");
  writeFileSync("sub/.gitattributes", "x.js !filter\\n");
  console.log("done");
});
`,
  );
  const original = agent.providerSource;
  agent.providerSource = async () => [{ ...(await original())[0]!, command: [process.execPath, script] }];
  await agent.providers(true);
  const runsBefore = runCount();
  try {
    const started = await agent.start(projectId, { scenario: "automate-cases", title: "Lfs", suiteId, caseIds: [caseId] });
    const job = await until("the job to leave running", () => {
      const current = getJob(db, started.id);
      return current.status !== "running" && current;
    });
    assert.deepEqual([job.status, job.errorCode], ["failed", "worktree-tampered"], JSON.stringify(job));
    await assert.rejects(agent.verify(job.id), code("wrong-state"));
    assert.deepEqual(await sibling(job), []);
    assert.equal(runCount(), runsBefore);
    await agent.reject(job.id).catch(() => undefined);
  } finally {
    agent.providerSource = original;
    await agent.providers(true);
  }
});

test("no scratch folder (.tb-checkout-*, .tb-diff-*) is left in <data>/worktrees after any of the tests above", async () => {
  assert.deepEqual((await readdir(worktrees)).filter((name) => name.startsWith(".tb-")), []);
});

// Round 4.
test("commit moves the job's branch by name even when the worktree's private HEAD was pointed elsewhere", async () => {
  const { repo: sampleRepo, suite } = await sample();
  const job = await review("head-symref", "", suite);
  const base = String(listJobEvents(db, job.id).find((event) => event.code === "worktree-created")!.detail.base);
  git(sampleRepo, ["branch", "decoy-" + job.id.slice(0, 8), base]);
  const decoy = "refs/heads/decoy-" + job.id.slice(0, 8);
  try {
    const tree = treeOf(job.id);
    await agent.verify(job.id);
    await runs.whenIdle();
    // What an agent can do with git in its worktree: HEAD of the worktree's own git directory now names another branch.
    git(job.worktree!, ["symbolic-ref", "HEAD", decoy]);
    const committed = await agent.commit(job.id, "test: add AI01");
    assert.equal(git(sampleRepo, ["rev-parse", "refs/heads/" + job.branch!]).trim(), committed.commitSha, "the job's branch holds the commit");
    assert.equal(git(sampleRepo, ["rev-parse", committed.commitSha! + "^{tree}"]).trim(), tree);
    assert.equal(git(sampleRepo, ["rev-parse", decoy]).trim(), base, "the branch HEAD was pointed at did not move");
  } finally {
    // The worktree must go first: the decoy is its HEAD (a committed job cannot be rejected).
    try {
      git(sampleRepo, ["worktree", "remove", "--force", job.worktree!]);
      git(sampleRepo, ["branch", "-D", "decoy-" + job.id.slice(0, 8)]);
    } catch {
      // Cleanup only; the assertions above carry the result.
    }
  }
});

/** A repository like the legacy one (an escaping link and an ident rule in the base, a 30-line file) that can then move on. */
let moving = 0;
async function movingRepository() {
  const repo = join(base, `moving-${++moving}-repo`);
  await mkdir(join(repo, "tests"), { recursive: true });
  await writeFile(join(repo, "notes.txt"), "one\n");
  await writeFile(join(repo, ".gitattributes"), "notes.txt ident\n");
  await writeFile(join(repo, "tests", "long.test.mjs"), LONG.join("\n"));
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "."]);
  const blob = git(repo, ["hash-object", "-w", "--stdin"], "../../shared").trim();
  git(repo, ["update-index", "--add", "--cacheinfo", `120000,${blob},shared-link`]);
  git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init"]);
  const repositoryId = createRepository(db, projectId, { name: `moving-${moving}`, location: repo, defaultBranch: "main" }).id;
  return { repo, suite: createSuite(db, projectId, { name: `Moving ${moving}`, kind: "vitest", repositoryId }).id };
}

/** main moves on: the link and the rule are removed, a file is added, a file is edited. */
async function moveMain(repo: string) {
  await writeFile(join(repo, "notes.txt"), "main moved\n");
  await writeFile(join(repo, "main-new.txt"), "main only\n");
  git(repo, ["rm", "-q", "--cached", "--ignore-unmatch", "shared-link"]);
  git(repo, ["rm", "-q", "-f", ".gitattributes"]);
  git(repo, ["add", "notes.txt", "main-new.txt"]);
  git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "main moves on"]);
}

test("mixed bases: main moves after the job starts; the diff shows only the agent's changes, a rejected hunk leaves main's change out of T, and the checks use the recorded base", async () => {
  const { repo: moved, suite } = await movingRepository();
  const job = await review("moving", "TWO-HUNKS", suite);
  const start = String(listJobEvents(db, job.id).find((event) => event.code === "worktree-created")!.detail.base);
  await moveMain(moved);
  assert.notEqual(git(moved, ["rev-parse", "main"]).trim(), start, "setup: main moved");
  const paths = ["tests/ai.test.mjs", "tests/long.test.mjs"];
  const shown = await agent.diff(job.id);
  assert.deepEqual(shown.files.map((file) => file.path).sort(), paths, "not main's own changes");
  assert.doesNotMatch(shown.patch, /main moved|main-new/);
  const reverted = await agent.revertHunks(job.id, [{ file: "tests/long.test.mjs", hunk: 1 }]);
  assert.deepEqual(reverted.files.map((file) => file.path).sort(), paths);
  const tree = treeOf(job.id);
  assert.equal(git(moved, ["ls-tree", "-r", "--name-only", tree]).includes("main-new.txt"), false, "main's file is not in T");
  assert.equal(git(moved, ["show", tree + ":notes.txt"]), "one\n", "main's edit is not in T");
  // The base the job started from held a link that leaves the folder and an ident rule; main has since dropped both.
  // Against the branch name they would look like additions of the agent; against the recorded base they are untouched.
  const attempt = await attemptVerify(job.id);
  try {
    assert.equal(attempt.error, undefined, String(attempt.error));
    assert.equal((await sibling(job)).length, 1);
  } finally {
    await attempt.done();
  }
});

test("mixed bases: a job with no recorded base falls back to the branch name", async () => {
  const { repo: moved, suite } = await movingRepository();
  const job = await review("moving-old", "TWO-HUNKS", suite);
  try {
    const created = listJobEvents(db, job.id).find((event) => event.code === "worktree-created")!;
    db.prepare("UPDATE agent_events SET detail = ? WHERE job_id = ? AND code = 'worktree-created'").run(JSON.stringify({ branch: created.detail.branch }), job.id);
    assert.deepEqual((await agent.diff(job.id)).files.map((file) => file.path).sort(), ["tests/ai.test.mjs", "tests/long.test.mjs"], "main has not moved: the name and the start are the same");
    await moveMain(moved);
    const shown = (await agent.diff(job.id)).files.map((file) => file.path);
    assert.ok(shown.includes("tests/ai.test.mjs") && shown.includes("main-new.txt"), "the name is used: the diff now also shows main's file (as removed)");
  } finally {
    await agent.reject(job.id).catch(() => undefined);
  }
});

test("the start-up sweep also removes .tb-checkout-* and .tb-diff-* folders, links unlinked and not followed; other names stay", async () => {
  const outside = join(base, "sweep-tb-outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "canary.txt"), "keep\n");
  const stale = [".tb-checkout-aB3dE9", ".tb-diff-Zy81Qx"];
  for (const name of stale) {
    await mkdir(join(worktrees, name), { recursive: true });
    await writeFile(join(worktrees, name, "index"), "x\n");
    await folderLink(outside, join(worktrees, name, "linked"));
  }
  const linked = ".tb-checkout-LnK123"; // the folder itself is a link
  await folderLink(outside, join(worktrees, linked));
  const kept = [".tb-other-abcdef", "tb-checkout-abcdef", "x.tb-diff-abcdef"];
  for (const name of kept) await mkdir(join(worktrees, name), { recursive: true });
  try {
    new AgentManager(db, vault, runs, dataDir);
    for (const name of [...stale, linked]) assert.equal(await exists(join(worktrees, name)), false, name + " is gone");
    for (const name of kept) assert.equal(await exists(join(worktrees, name)), true, name + " stays");
    assert.equal(await readFile(join(outside, "canary.txt"), "utf8"), "keep\n", "no link was followed");
  } finally {
    for (const name of kept) await rm(join(worktrees, name), { recursive: true, force: true });
  }
});
