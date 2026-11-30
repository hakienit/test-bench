import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Provider } from "@test-bench/agent";
import {
  createCase,
  createEnvironment,
  createProject,
  createRepository,
  createRun,
  createSuite,
  type Db,
  getJob,
  getRun,
  InputError,
  listCases,
  listJobEvents,
  listAudit,
  openDb,
  prepareDataDir,
  saveResults,
  setAiEnabled,
  setCodeJobsAllowed,
  updateJob,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { HttpError } from "./http.ts";
import { RunManager } from "./runs.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
let base: string;
let db: Db;
let agent: AgentManager;
let runs: RunManager;
let vault: Vault;
let projectId: string;
let suiteId: string;
let repositoryId: string;
let remote: string;

async function script(name: string, body: string) {
  const path = join(base, name + ".mjs");
  await writeFile(path, body);
  return path;
}

async function settled(id: string) {
  for (let i = 0; i < 300; i++) {
    const job = getJob(db, id);
    if (job.status !== "running") return job;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("job did not finish");
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-agent-api-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  setCodeJobsAllowed(db, true); // off by default (TB-036); the tests below start code jobs
  vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  agent = new AgentManager(db, vault, runs, dataDir);

  const text = await script(
    "text-agent",
    `let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  const step = { action: "Open the page", expected: "It loads" };
  const item = (key) => ({ key, title: key + " proposed", folder: "AI", priority: "medium", category: "functional", preconditions: [], steps: [step], tags: [], requirementKeys: [] });
  if (prompt.includes("Write manual test cases")) console.log(JSON.stringify({ cases: [item("AI01"), item("SUM01")] }));
  else console.log(JSON.stringify({ items: [] }));
});`,
  );
  const writer = await script(
    "write-agent",
    `import { lstatSync, readFileSync, writeFileSync } from "node:fs";
let prompt = "";
const present = (path) => { try { return !!lstatSync(path); } catch { return false; } };
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  // What a reworking agent can see before it writes anything.
  if (prompt.includes("Reviewer feedback")) console.log("seen test-results=" + present("test-results") + " node_modules=" + present("node_modules") + " package-changed=" + (readFileSync("package.json", "utf8") === "{}"));
  writeFileSync("tests/ai.test.mjs", 'import { it, expect } from "vitest";\\nit("AI01 added by the agent", () => expect(2 + 2).toBe(4));\\n');
  if (prompt.includes("TWO-FILES")) writeFileSync("tests/extra.test.mjs", 'import { it } from "vitest";\\nit("extra", () => {});\\n');
  if (prompt.includes("FAIL-RERUN")) {
    writeFileSync("tests/half-done.test.mjs", "half");
    process.exit(3);
  }
  if (prompt.includes("Reviewer feedback")) writeFileSync("tests/fixed.test.mjs", 'import { it } from "vitest";\\nit("fixed", () => {});\\n');
  console.log("Added tests for AI01");
});`,
  );
  const fake = (id: string, capability: "text" | "write", path: string): Provider => ({
    id,
    label: id,
    agent: "script",
    capability,
    isolation: "os" as const,
    available: true,
    version: "test",
    verified: true,
    detail: "",
    command: [process.execPath, path],
  });
  agent.providerSource = async () => [fake("script-write", "write", writer), fake("script-text", "text", text)];

  // A git copy of the sample project, its packages linked from the original, and a bare remote.
  // Git-ignored output of earlier runs in the original (test-results after a local e2e run) stays out of the commit.
  const repo = join(base, "repo");
  remote = join(base, "remote.git");
  await cp(SAMPLE, repo, { recursive: true, filter: (source) => !/node_modules|test-results/.test(source) });
  await symlink(join(SAMPLE, "node_modules"), join(repo, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(repo, ".gitignore"), "node_modules\n");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", remote);

  projectId = createProject(db, { name: "Agent" }).id;
  repositoryId = createRepository(db, projectId, { name: "sample", location: repo, defaultBranch: "main" }).id;
  suiteId = createSuite(db, projectId, { name: "Unit", kind: "vitest", repositoryId }).id;
});

after(async () => {
  await runs.stop();
  db.close();
  await rm(base, { recursive: true, force: true });
});

test("cases from a requirement come back as proposals; only accepted ones become AI cases", async () => {
  const job = await agent.start(projectId, { scenario: "cases-from-requirements", requirement: "3.1 Sum\n\nUsers sum two numbers.\n- Negative numbers are allowed." });
  const done = await settled(job.id);
  assert.equal(done.status, "review");
  assert.equal((done.output!.cases as unknown[]).length, 2);
  assert.equal(listCases(db, projectId).length, 0, "nothing is created before a person accepts");
  const result = agent.accept(job.id, [0]);
  assert.deepEqual(result.created, ["AI01"]);
  const created = listCases(db, projectId)[0]!;
  assert.equal(created.source, "ai");
  assert.throws(() => agent.accept(job.id, [1]), (e: unknown) => e instanceof InputError && e.code === "wrong-state");
});

test("the AI switch stops new jobs", async () => {
  setAiEnabled(db, false);
  try {
    await assert.rejects(agent.start(projectId, { scenario: "coverage-gaps" }), (e: unknown) => e instanceof InputError && e.code === "ai-disabled");
  } finally {
    setAiEnabled(db, true);
  }
});

test("TB-036: with code jobs off a write scenario is refused before any worktree; text jobs still start", async () => {
  const [aiCase] = listCases(db, projectId);
  const worktrees = join(base, "data", "worktrees");
  const existing = await readdir(worktrees).catch(() => []);
  const jobs = (db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n;
  setCodeJobsAllowed(db, false);
  try {
    for (const scenario of ["automate-cases", "fix-tests"])
      await assert.rejects(
        agent.start(projectId, { scenario, suiteId, caseIds: [aiCase!.id] }),
        (e: unknown) => e instanceof InputError && e.code === "code-jobs-off" && e.field === "scenario",
      );
    assert.deepEqual(await readdir(worktrees).catch(() => []), existing);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n, jobs, "no job row is left");
    const text = await agent.start(projectId, { scenario: "coverage-gaps" });
    assert.equal((await settled(text.id)).status, "review");
  } finally {
    setCodeJobsAllowed(db, true);
  }
  const actions = listAudit(db).map((entry) => entry.action);
  assert.ok(actions.includes("ai.code-jobs.forbid") && actions.includes("ai.code-jobs.allow"));
});

test("a write job works in its worktree and moves on only through verify, commit, push and merge request", async () => {
  const [aiCase] = listCases(db, projectId);
  const job = await agent.start(projectId, { scenario: "automate-cases", title: "Automate AI01", suiteId, caseIds: [aiCase!.id] });
  const done = await settled(job.id);
  assert.equal(done.status, "review", JSON.stringify(done));
  assert.match(done.branch!, /^test\/ai-automate-ai01-/);
  assert.deepEqual((done.output!.files as Array<{ path: string }>).map((file) => file.path), ["tests/ai.test.mjs"]);
  assert.match((await agent.diff(job.id)).patch, /AI01 added by the agent/);

  await assert.rejects(agent.commit(job.id, "test: add AI01"), (e: unknown) => e instanceof InputError && e.code === "verify-first");
  const run = await agent.verify(job.id);
  // TB-037b: the run executes a fresh checkout of the reviewed tree, a sibling of the worktree.
  assert.notEqual(run.worktree, done.worktree);
  assert.match(basename(run.worktree!), new RegExp("^" + done.id.slice(0, 8) + "-verify-[0-9a-f]{8}$"));
  assert.equal(dirname(run.worktree!), dirname(done.worktree!));
  await runs.whenIdle();
  assert.equal(getRun(db, run.id).status, "passed");
  assert.ok(getRun(db, run.id).total >= 5);

  // The remote API is a local stand-in; pushing goes to the bare repository.
  let mergeRequest: Record<string, unknown> = {};
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      mergeRequest = JSON.parse(body);
      res.end(JSON.stringify({ web_url: "https://gitlab.example.test/g/p/-/merge_requests/9" }));
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    db.prepare(
      "INSERT INTO repo_remotes (repository_id, provider, base_url, project_path, remote_name, token_secret, commit_author, branch_prefix) VALUES (?, 'gitlab', ?, 'g/p', 'origin', 'GITLAB_TOKEN', 'Test Bench <bench@example.test>', 'test/ai-')",
    ).run(repositoryId, `http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await assert.rejects(agent.push(job.id), (e: unknown) => e instanceof InputError && e.code === "wrong-state");
    await assert.rejects(agent.commit(job.id, "test: automate AI01\n\nCo-Authored-By: Claude <noreply@anthropic.com>"), (e: unknown) => e instanceof InputError && e.code === "commit-message-policy");
    // Files the verification run wrote (in its own folder), and a change after it, were never reviewed or verified.
    await writeFile(join(run.worktree!, ".env"), "TOKEN=secret\n");
    await writeFile(join(done.worktree!, ".env"), "TOKEN=secret\n");
    await writeFile(join(done.worktree!, "tests", "ai.test.mjs"), "changed after the run\n");
    const committed = await agent.commit(job.id, "test: automate AI01");
    assert.equal(await stat(run.worktree!).then(() => true, () => false), false, "the verify folder is gone after the commit");
    assert.match(committed.commitSha!, /^[0-9a-f]{40}$/);
    const show = (...args: string[]) => execFileSync("git", args, { cwd: join(base, "repo"), encoding: "utf8" });
    assert.deepEqual(show("diff-tree", "--no-commit-id", "--name-only", "-r", committed.commitSha!).trim().split("\n"), ["tests/ai.test.mjs"]);
    assert.match(show("show", committed.commitSha! + ":tests/ai.test.mjs"), /AI01 added by the agent/);
    // TB-029: a second push while the first runs is refused (assertWorktreeIdle + busy are set before push's first await), so one git push runs.
    const first = agent.push(job.id);
    await assert.rejects(agent.push(job.id), (e: unknown) => e instanceof InputError && e.code === "wrong-state");
    assert.equal((await first).status, "pushed");
    assert.equal(listJobEvents(db, job.id).filter((event) => event.code === "pushed").length, 1);
    assert.match(execFileSync("git", ["branch"], { cwd: remote, encoding: "utf8" }), /test\/ai-automate-ai01-/);
    await assert.rejects(agent.mergeRequest(job.id, {}), (e: unknown) => e instanceof InputError && e.code === "secret-missing");
    (agent as unknown as { vault: Vault }).vault.set({ projectId, name: "GITLAB_TOKEN", value: "glpat-test" });
    await assert.rejects(agent.mergeRequest(job.id, { title: "Automate AI01", description: "Generated with Claude Code" }), (e: unknown) => e instanceof InputError && e.code === "mr-description-policy");
    const final = await agent.mergeRequest(job.id, { title: "Automate AI01", description: "## Summary\n\nAdds AI01.\n\n## Verification\n\n- run " + run.id });
    assert.equal(final.status, "merge-request");
    assert.equal(final.mergeRequestUrl, "https://gitlab.example.test/g/p/-/merge_requests/9");
    assert.equal(mergeRequest.target_branch, "main");
    assert.match(String(mergeRequest.description), /## Contributors\n\n- Test Bench: automated job/);
    // TB-068 (TS-SEC-10): the audit entries of the job's steps hold project, branch and address only: no file content, token or description.
    const entries = listAudit(db, 200).filter((entry) => entry.target === job.id);
    assert.deepEqual(entries.map((entry) => entry.action).sort(), ["agent.commit", "agent.merge-request", "agent.push", "agent.start"]);
    const text = JSON.stringify(entries);
    for (const value of ["AI01 added by the agent", "glpat-test", "TOKEN=secret", "Adds AI01", "changed after the run"]) assert.ok(!text.includes(value), "an audit entry of the code job holds: " + value);
  } finally {
    await new Promise((closed) => server.close(closed));
  }
});

test("rejecting a write job removes its worktree and branch but keeps the main checkout's packages", async () => {
  const [aiCase] = listCases(db, projectId);
  const job = await agent.start(projectId, { scenario: "automate-cases", title: "Discard me", suiteId, caseIds: [aiCase!.id] });
  const done = await settled(job.id);
  await agent.reject(job.id);
  assert.equal(await stat(done.worktree!).then(() => true, () => false), false);
  assert.ok(await stat(join(SAMPLE, "node_modules", "vitest")).then(() => true, () => false));
  assert.equal(getJob(db, job.id).status, "rejected");
});

test("a reviewer rejects one hunk and asks for changes; the agent works on in the same worktree", async () => {
  const [aiCase] = listCases(db, projectId);
  const job = await agent.start(projectId, { scenario: "automate-cases", title: "Partial", suiteId, caseIds: [aiCase!.id], instructions: "TWO-FILES", budgetUsd: 1 });
  const done = await settled(job.id);
  assert.deepEqual((done.output!.files as Array<{ path: string }>).map((file) => file.path).sort(), ["tests/ai.test.mjs", "tests/extra.test.mjs"]);

  // Stale or malformed hunks are input errors the page can explain.
  await assert.rejects(agent.revertHunks(job.id, [{ file: "tests/extra.test.mjs", hunk: 5 }]), (e: unknown) => e instanceof InputError && e.code === "no-such-hunk");
  await assert.rejects(agent.revertHunks(job.id, [{ file: 1, hunk: 0 }]), (e: unknown) => e instanceof InputError && e.code === "invalid");
  const after = await agent.revertHunks(job.id, [{ file: "tests/extra.test.mjs", hunk: 0 }]);
  assert.deepEqual(after.files.map((file) => file.path), ["tests/ai.test.mjs"]);
  assert.equal(await stat(join(done.worktree!, "tests", "extra.test.mjs")).then(() => true, () => false), false);

  // While a verification run uses the worktree nothing may change it, a second verification included.
  const verifying = agent.verify(job.id);
  await assert.rejects(agent.verify(job.id), (e: unknown) => e instanceof InputError && e.code === "wrong-state");
  await assert.rejects(agent.requestChanges(job.id, "Wait"), (e: unknown) => e instanceof InputError && e.code === "wrong-state");
  const run = await verifying;
  await assert.rejects(agent.requestChanges(job.id, "Wait"), (e: unknown) => e instanceof InputError && e.code === "verify-running");
  await assert.rejects(agent.verify(job.id), (e: unknown) => e instanceof InputError && e.code === "verify-running");
  await assert.rejects(agent.reject(job.id), (e: unknown) => e instanceof InputError && e.code === "verify-running");
  await runs.whenIdle();
  assert.equal(getRun(db, run.id).status, "passed");
  // Output a secret-bearing run could leave behind, and a tracked file it changed: in the run's own folder (TB-037b).
  await mkdir(join(run.worktree!, "test-results"), { recursive: true });
  await writeFile(join(run.worktree!, "test-results", "storage-state.json"), "{\"token\":\"secret\"}");
  await writeFile(join(run.worktree!, "package.json"), "{}");

  // The same gates as a new job; an empty note is refused before anything changes.
  await assert.rejects(agent.requestChanges(job.id, "", [{ file: "tests/ai.test.mjs", hunk: 0 }]), (e: unknown) => e instanceof InputError && e.code === "required");
  assert.ok(await stat(join(done.worktree!, "tests", "ai.test.mjs")).then(() => true, () => false), "no hunk reverted on a refused request");
  setAiEnabled(db, false);
  await assert.rejects(agent.requestChanges(job.id, "Add more"), (e: unknown) => e instanceof InputError && e.code === "ai-disabled");
  setAiEnabled(db, true);
  updateJob(db, job.id, { costUsd: 1 });
  await assert.rejects(agent.requestChanges(job.id, "Add more"), (e: unknown) => e instanceof InputError && e.code === "agent-budget-exceeded");
  updateJob(db, job.id, { costUsd: 0 });

  const again = await agent.requestChanges(job.id, "Also add a fixed test.");
  assert.equal(again.status, "running");
  assert.equal(again.verifyRunId, null, "a run of the old change no longer counts");
  assert.equal(await stat(run.worktree!).then(() => true, () => false), false, "its folder, which holds the run's output, is gone before the agent starts");
  await assert.rejects(agent.requestChanges(job.id, "Twice"), (e: unknown) => e instanceof InputError && e.code === "wrong-state");
  const reviewed = await settled(job.id);
  assert.equal(reviewed.status, "review");
  assert.equal(reviewed.worktree, done.worktree);
  // The stand-in agent follows its original prompt (TWO-FILES) again and adds the fix.
  assert.deepEqual((await agent.diff(job.id)).files.map((file) => file.path).sort(), ["tests/ai.test.mjs", "tests/extra.test.mjs", "tests/fixed.test.mjs"]);
  // The agent's second pass saw neither the run output, the changed tracked file nor the node_modules link.
  assert.equal(String(reviewed.output!.summary).split("\n")[0], "seen test-results=false node_modules=false package-changed=false");
  // They are also gone after it.
  assert.equal(await stat(join(done.worktree!, "test-results")).then(() => true, () => false), false);
  assert.notEqual(await readFile(join(done.worktree!, "package.json"), "utf8"), "{}");
  assert.equal(await stat(join(done.worktree!, "node_modules")).then(() => true, () => false), false);
  assert.ok(await stat(join(SAMPLE, "node_modules", "vitest")).then(() => true, () => false));

  // A failed rework keeps the reviewed change, drops its half-done edits and returns to review: it can be verified.
  await agent.requestChanges(job.id, "FAIL-RERUN please");
  const kept = await settled(job.id);
  assert.equal(kept.status, "review");
  assert.ok(kept.errorCode);
  assert.deepEqual((await agent.diff(job.id)).files.map((file) => file.path).sort(), ["tests/ai.test.mjs", "tests/extra.test.mjs", "tests/fixed.test.mjs"]);
  const second = await agent.verify(job.id);
  await runs.whenIdle();
  // Rejecting a hunk after a run: the run's output and its edit to a tracked file stay out of the change.
  await mkdir(join(second.worktree!, "test-results"), { recursive: true });
  await writeFile(join(second.worktree!, "test-results", "storage-state.json"), "{\"token\":\"secret\"}");
  await writeFile(join(second.worktree!, "package.json"), "{}");
  const trimmed = await agent.revertHunks(job.id, [{ file: "tests/fixed.test.mjs", hunk: 0 }]);
  assert.deepEqual(trimmed.files.map((file) => file.path).sort(), ["tests/ai.test.mjs", "tests/extra.test.mjs"]);
  assert.equal(await stat(second.worktree!).then(() => true, () => false), false, "the run's folder is gone after the revert");
  assert.equal(await stat(join(done.worktree!, "test-results")).then(() => true, () => false), false);
  assert.notEqual(await readFile(join(done.worktree!, "package.json"), "utf8"), "{}");
  await agent.reject(job.id);
});

test("a job whose worktree .git pointer was changed fails; a base branch git would read as an option is refused", async () => {
  const [aiCase] = listCases(db, projectId);
  await assert.rejects(
    agent.start(projectId, { scenario: "automate-cases", title: "Dash", suiteId, caseIds: [aiCase!.id], baseBranch: "--orphan" }),
    (e: unknown) => e instanceof InputError && e.field === "baseBranch" && e.code === "invalid",
  );
  const job = await settled((await agent.start(projectId, { scenario: "automate-cases", title: "Tampered", suiteId, caseIds: [aiCase!.id] })).id);
  // TB-037b: an edit after the review (a process the agent left behind) is not refused; verify runs T, which does not hold it.
  const reviewed = await readFile(join(job.worktree!, "tests", "ai.test.mjs"), "utf8");
  await writeFile(join(job.worktree!, "tests", "ai.test.mjs"), reviewed + "// added after the review\n");
  const first = await agent.verify(job.id);
  // autocrlf may write CRLF in the checkout; the late edit is what must be missing.
  assert.equal((await readFile(join(first.worktree!, "tests", "ai.test.mjs"), "utf8")).replace(/\r\n/g, "\n"), reviewed, "verify runs T, not the edited file");
  await runs.whenIdle();
  await writeFile(join(job.worktree!, "tests", "ai.test.mjs"), reviewed);
  // Verifying again: the first run's folder, with what it left behind, is replaced; the reviewed change stays.
  await writeFile(join(first.worktree!, "run-output.json"), "{}");
  const run = await agent.verify(job.id);
  assert.notEqual(run.id, first.id);
  assert.equal(await stat(first.worktree!).then(() => true, () => false), false);
  assert.equal(await stat(join(run.worktree!, "run-output.json")).then(() => true, () => false), false);
  await runs.whenIdle();
  assert.equal(getRun(db, run.id).status, "passed");
  // A run verified before trees were recorded is verified again.
  db.prepare("UPDATE agent_events SET detail = ? WHERE job_id = ? AND code = 'verify-started'").run(JSON.stringify({ runId: run.id }), job.id);
  db.prepare(
    "INSERT OR REPLACE INTO repo_remotes (repository_id, provider, base_url, project_path, remote_name, token_secret, commit_author, branch_prefix) VALUES (?, 'gitlab', 'https://gitlab.example.test', 'g/p', 'origin', 'GITLAB_TOKEN', 'Test Bench <bench@example.test>', 'test/ai-')",
  ).run(repositoryId);
  await assert.rejects(agent.commit(job.id, "test: x"), (e: unknown) => e instanceof InputError && e.code === "verify-first");

  await rm(join(job.worktree!, ".git"));
  await writeFile(join(job.worktree!, ".git"), "gitdir: evil\n");
  // The diff of the reviewed tree reads git objects only (TB-037b), so a call that opens the worktree is what finds the tampering.
  await assert.rejects(agent.revertHunks(job.id, [{ file: "tests/ai.test.mjs", hunk: 0 }]), (e: unknown) => e instanceof InputError && e.code === "worktree-tampered");
  const failed = getJob(db, job.id);
  assert.deepEqual([failed.status, failed.errorCode, failed.verifyRunId], ["failed", "worktree-tampered", null]);
  await agent.reject(job.id);
  assert.equal(await stat(job.worktree!).then(() => true, () => false), false);
});

test("parallel starts cannot exceed the active limit", async () => {
  const results = await Promise.allSettled([1, 2, 3].map(() => agent.start(projectId, { scenario: "coverage-gaps" })));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
  const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
  assert.equal((refused.reason as InputError).code, "agent-busy");
  for (const result of results) if (result.status === "fulfilled") await settled(result.value.id);
});

test("a restart returns a cut-off rework to review and fails a first pass, which reject then cleans up", async () => {
  const [aiCase] = listCases(db, projectId);
  const rework = await settled((await agent.start(projectId, { scenario: "automate-cases", title: "Rework", suiteId, caseIds: [aiCase!.id] })).id);
  const first = await settled((await agent.start(projectId, { scenario: "automate-cases", title: "First", suiteId, caseIds: [aiCase!.id] })).id);
  db.prepare("UPDATE agent_jobs SET status = 'running' WHERE id = ?").run(rework.id);
  db.prepare("UPDATE agent_jobs SET status = 'running', output = NULL WHERE id = ?").run(first.id);
  new AgentManager(db, (agent as unknown as { vault: Vault }).vault, runs, join(base, "data"));
  assert.equal(getJob(db, rework.id).status, "review");
  assert.equal(getJob(db, first.id).status, "failed");
  await agent.reject(first.id);
  assert.equal(getJob(db, first.id).status, "rejected");
  assert.equal(await stat(first.worktree!).then(() => true, () => false), false);
  await agent.reject(rework.id);
});

test("stop cancels every running agent", async () => {
  const slow = await script("slow-agent", `process.stdin.resume(); setTimeout(() => {}, 600_000);`);
  const original = agent.providerSource;
  agent.providerSource = async () => [{ ...(await original()).find((item) => item.id === "script-text")!, command: [process.execPath, slow] }];
  await agent.providers(true);
  try {
    const job = await agent.start(projectId, { scenario: "coverage-gaps" });
    // Let the agent process start, so stop has a process tree to end.
    await new Promise((done) => setTimeout(done, 1000));
    await agent.stop();
    assert.equal(getJob(db, job.id).status, "cancelled");
  } finally {
    agent.providerSource = original;
    await agent.providers(true);
  }
});

test("TB-044 B4: a write job is refused 409 repository-busy while a clone or an update of its repository runs, before any job row or worktree; text jobs and a free repository are not affected", async () => {
  const [aiCase] = listCases(db, projectId);
  const worktrees = join(base, "data", "worktrees");
  const existing = await readdir(worktrees).catch(() => []);
  const rows = () => (db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n;
  const busy = (e: unknown) => e instanceof HttpError && e.status === 409 && e.message === "repository-busy";
  const refused = async () => {
    const before = rows();
    for (const scenario of ["automate-cases", "fix-tests"]) await assert.rejects(agent.start(projectId, { scenario, suiteId, caseIds: [aiCase!.id] }), busy, scenario);
    assert.equal(rows(), before, "no job row is left");
    assert.deepEqual(await readdir(worktrees).catch(() => []), existing, "no worktree was added");
  };

  // A local clone of the repository runs.
  let endClone!: () => void;
  runs.startClone(repositoryId, () => new Promise<void>((done) => (endClone = done)));
  try {
    assert.equal(runs.repositoryBusy(repositoryId), true);
    await refused();
    const text = await agent.start(projectId, { scenario: "coverage-gaps" });
    assert.equal((await settled(text.id)).status, "review", "a text job writes nothing in the folder");
  } finally {
    endClone();
    await runs.whenIdle();
  }

  // The update of a local clone runs (a start-up update or a run's).
  const original = runs.localUpdate;
  let endUpdate!: () => void;
  runs.localUpdate = () => new Promise<void>((done) => (endUpdate = done));
  const update = runs.updateClone(repositoryId);
  try {
    assert.equal(runs.repositoryBusy(repositoryId), true);
    await refused();
  } finally {
    endUpdate();
    await update;
    runs.localUpdate = original;
    await runs.whenIdle();
  }

  // Free again: the same request starts a job.
  assert.equal(runs.repositoryBusy(repositoryId), false);
  const job = await agent.start(projectId, { scenario: "automate-cases", title: "After the clone", suiteId, caseIds: [aiCase!.id] });
  assert.equal((await settled(job.id)).status, "review");
  await agent.reject(job.id);
});

test("AC10: triage history counts the later of two tied oldest runs", async () => {
  const project = createProject(db, { name: "Tie history" });
  const suite = createSuite(db, project.id, { name: "Tie", kind: "vitest" });
  const finish = (createdAt: string, status: "passed" | "failed") => {
    const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "Tie", createdAt });
    updateRunStatus(db, run.id, "running");
    saveResults(db, run.id, [{ caseId: "X", title: "X", file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: status === "failed" ? "assertion-failed" : null, message: null }]);
    updateRunStatus(db, run.id, status);
    return run;
  };
  const tied = "2026-03-01T10:00:00.000Z";
  finish(tied, "failed"); // A, oldest, tied with B
  finish(tied, "passed"); // B
  for (let minute = 1; minute <= 18; minute++) finish(new Date(Date.parse(tied) + minute * 60_000).toISOString(), "passed");
  const newest = finish(new Date(Date.parse(tied) + 19 * 60_000).toISOString(), "failed"); // 21 runs in all
  const prompt = (agent as unknown as { prompt(job: { scenario: string; projectId: string; input: Record<string, unknown> }): string }).prompt({
    scenario: "triage-failures",
    projectId: project.id,
    input: { runId: newest.id },
  });
  const block = /<(data-[0-9a-f]{12}) name="history-last-20-runs">\n([\s\S]*?)\n<\/\1>/.exec(prompt);
  assert.ok(block, "the prompt holds the history block");
  const history = JSON.parse(block[2]!) as Array<{ caseId: string; passed: number; failed: number }>;
  const x = history.find((row) => row.caseId === "X")!;
  assert.deepEqual([x.failed, x.passed], [1, 19], "window holds newest, 18 between, and B; A is outside");
});

test("TB-079 criterion 31: triage history of a suite-less run counts only its own project's runs", async () => {
  const finish = (projectId: string) => {
    const run = createRun(db, { projectId, suiteId: null, label: "Imported" });
    updateRunStatus(db, run.id, "running");
    saveResults(db, run.id, [{ caseId: "X", title: "X", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: null }]);
    updateRunStatus(db, run.id, "failed");
    return run;
  };
  const mine = createProject(db, { name: "Imported A" });
  const run = finish(mine.id);
  finish(createProject(db, { name: "Imported B" }).id); // newer, other project, also suite-less
  const prompt = (agent as unknown as { prompt(job: { scenario: string; projectId: string; input: Record<string, unknown> }): string }).prompt({
    scenario: "triage-failures",
    projectId: mine.id,
    input: { runId: run.id },
  });
  const block = /<(data-[0-9a-f]{12}) name="history-last-20-runs">\n([\s\S]*?)\n<\/\1>/.exec(prompt);
  assert.ok(block, "the prompt holds the history block");
  const history = JSON.parse(block[2]!) as Array<{ caseId: string; passed: number; failed: number }>;
  assert.equal(history.find((row) => row.caseId === "X")!.failed, 1, "the other project's run is not counted");
});

type PromptJob = { scenario: string; projectId: string; suiteId?: string | null; input: Record<string, unknown> };
const buildPrompt = (job: PromptJob) => (agent as unknown as { prompt(job: PromptJob): string }).prompt(job);

test("TB-079a: a case of another project, or no case, is refused on caseIds before any job; the prompt refuses it too", async () => {
  const other = createProject(db, { name: "Foreign cases" });
  const foreign = createCase(db, other.id, { key: "FOREIGN-1", title: "Foreign case", steps: [{ action: "Read B's secret flow", expected: "Seen" }] });
  const jobs = () => (db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n;
  const count = jobs();
  const [own] = listCases(db, projectId);
  for (const caseIds of [[foreign.id], [own!.id, foreign.id], ["00000000-0000-4000-8000-000000000000"]])
    await assert.rejects(
      agent.start(projectId, { scenario: "automate-cases", title: "Foreign", suiteId, caseIds }),
      (e: unknown) => e instanceof InputError && e.code === "invalid" && e.field === "caseIds",
      JSON.stringify(caseIds),
    );
  assert.equal(jobs(), count, "no job row is left");
  // A job stored before this check: building its prompt refuses the foreign case.
  assert.throws(
    () => buildPrompt({ scenario: "automate-cases", projectId, suiteId, input: { caseIds: [foreign.id] } }),
    (e: unknown) => e instanceof InputError && e.code === "invalid" && e.field === "caseIds",
  );
  assert.match(buildPrompt({ scenario: "automate-cases", projectId, suiteId, input: { caseIds: [own!.id] } }), new RegExp(own!.key));
});

test("TB-079a: project and run-environment secret values in failure titles and messages never reach the triage or fix prompt", () => {
  const project = createProject(db, { name: "Redacted triage" });
  const environment = createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
  const suite = createSuite(db, project.id, { name: "Imported", kind: "vitest" });
  vault.set({ projectId: project.id, name: "API_TOKEN", value: "project-token-4f9a" });
  vault.set({ projectId: project.id, environmentId: environment.id, name: "API_TOKEN", value: "staging-token-77c1" });
  const run = createRun(db, { projectId: project.id, suiteId: null, label: "CI upload", environmentId: environment.id });
  updateRunStatus(db, run.id, "running");
  saveResults(db, run.id, [
    { caseId: "S1", title: "login with project-token-4f9a", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: "401 for Bearer project-token-4f9a and staging-token-77c1" },
  ]);
  updateRunStatus(db, run.id, "failed");
  for (const job of [
    { scenario: "triage-failures", projectId: project.id, input: { runId: run.id } },
    { scenario: "fix-tests", projectId: project.id, suiteId: suite.id, input: { runId: run.id } },
  ]) {
    const prompt = buildPrompt(job);
    assert.ok(!prompt.includes("project-token-4f9a") && !prompt.includes("staging-token-77c1"), job.scenario + ": no secret value");
    assert.match(prompt, /401 for Bearer \[redacted\] and \[redacted\]/, job.scenario + ": the message stays readable");
  }
});

test("TB-052 ADR 0034: verify on a production environment is refused 409 before the worktree is touched and no run is queued", async () => {
  const [aiCase] = listCases(db, projectId);
  const job = await settled((await agent.start(projectId, { scenario: "automate-cases", title: "Prod guard", suiteId, caseIds: [aiCase!.id] })).id);
  await agent.verify(job.id);
  await runs.whenIdle();
  // The earlier run's folder: a refused verify makes no new one and does not replace it.
  const folders = async () => (await readdir(join(base, "data", "worktrees"))).sort();
  const existing = await folders();
  await writeFile(join(job.worktree!, "run-output.json"), "{}");
  const environment = createEnvironment(db, projectId, { name: "Prod guard", baseUrl: "https://shop.example.test", production: true });
  db.prepare("UPDATE suites SET environment_id = ? WHERE id = ?").run(environment.id, suiteId);
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  const before = count();
  try {
    await assert.rejects(agent.verify(job.id), (e: unknown) => e instanceof HttpError && e.status === 409 && e.message === "production-blocked-for-ai");
    assert.equal(count(), before);
    assert.deepEqual(await folders(), existing, "no folder was made and the earlier one stays");
    assert.ok(await stat(join(job.worktree!, "run-output.json")).then(() => true, () => false), "the worktree is untouched");
  } finally {
    db.prepare("UPDATE suites SET environment_id = NULL WHERE id = ?").run(suiteId);
  }
  await agent.reject(job.id);
});
