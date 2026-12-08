import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Provider } from "@test-bench/agent";
import {
  ConflictError,
  createCase,
  createEnvironment,
  createJob,
  createProject,
  createRepository,
  createSuite,
  type Db,
  getJob,
  getRun,
  listJobEvents,
  openDb,
  prepareDataDir,
  setAiEnabled,
  setCodeJobsAllowed,
  setTestAccount,
  setToolIsolationAllowed,
  updateEnvironment,
  updateJob,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { redactor } from "@test-bench/runners";
import { accountChanged, authorPasses, authorStart, eligibleEnvironments, jobLog, jobViews, linkChange, treeLinkChange, verifyTarget } from "./authoring.ts";
import { HttpError } from "./http.ts";
import { RunManager } from "./runs.ts";
import { SIGN_IN_LIMITS } from "./sign-in.ts";

const POSIX = process.platform !== "win32";
let base: string;
let dataDir: string;
let db: Db;
let vault: Vault;
let runs: RunManager;
let agent: AgentManager;
let projectId: string;
let suiteId: string;
let environmentId: string;
const saved = { ...SIGN_IN_LIMITS };
const savedBrowser = process.env.TEST_BENCH_BROWSER;

const ready = (key: string) =>
  createCase(db, projectId, { key, title: key + " title", status: "ready", steps: [{ action: "Open", expected: "It opens" }] }).id;

/** An environment with a confirmed test account and both secrets, unless told otherwise. */
function environment(name: string, o: { account?: boolean; production?: boolean } = {}) {
  const id = createEnvironment(db, projectId, { name, baseUrl: "http://127.0.0.1:9", production: o.production ?? false }).id;
  if (o.account === false || o.production) return id;
  vault.set({ projectId, environmentId: id, name: "TB_USER", value: "canary-user-" + name });
  vault.set({ projectId, environmentId: id, name: "TB_PASS", value: "canary-pass-" + name });
  setTestAccount(db, id, {
    signInPath: "/login",
    usernameField: "#user",
    passwordField: "#pass",
    submitButton: "#go",
    signedInMarker: "#home",
    usernameSecret: "TB_USER",
    passwordSecret: "TB_PASS",
    noPersonalData: true,
  });
  return id;
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-authoring-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  setCodeJobsAllowed(db, true);
  setToolIsolationAllowed(db, true);
  vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  agent = new AgentManager(db, vault, runs, dataDir);
  const browserProvider: Provider = {
    id: "claude-restricted-browser",
    label: "browser",
    agent: "claude",
    capability: "write",
    isolation: "tool",
    available: true,
    version: "test",
    verified: true,
    detail: "",
    // Never reached: every job here ends in its browser step.
    command: [process.execPath, join(base, "no-agent.mjs")],
    commands: false,
    browserTool: true,
  };
  agent.providerSource = async () => [browserProvider];

  const repo = join(base, "repo");
  await mkdir(join(repo, "tests"), { recursive: true });
  await writeFile(join(repo, "tests", "a.spec.ts"), "// seed\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  projectId = createProject(db, { name: "Authoring" }).id;
  const repositoryId = createRepository(db, projectId, { name: "repo", location: repo }).id;
  suiteId = createSuite(db, projectId, { name: "E2E", kind: "playwright", repositoryId, workingDir: "tests" }).id;
  environmentId = environment("Staging");

  // A "browser" that never answers the pipe: the launch waits out its limit, so a started job holds its slot that long.
  const hang = join(base, "hang.mjs");
  await writeFile(hang, "setInterval(() => {}, 1000);\n");
  await writeFile(join(base, "browser"), `#!/bin/sh\nexec "${process.execPath}" "${hang}" "$@"\n`, { mode: 0o755 });
  process.env.TEST_BENCH_BROWSER = join(base, "browser");
  SIGN_IN_LIMITS.navigationMs = 1500;
});

after(async () => {
  Object.assign(SIGN_IN_LIMITS, saved);
  if (savedBrowser === undefined) delete process.env.TEST_BENCH_BROWSER;
  else process.env.TEST_BENCH_BROWSER = savedBrowser;
  await agent.stop();
  await runs.stop();
  db.close();
  await rm(base, { recursive: true, force: true });
});

const browserRunning = async () => execFileSync("ps", ["-A", "-ww", "-o", "args="], { encoding: "utf8" }).includes(join(base, "hang.mjs"));

/** Whether every fake browser of this file has exited (polled for 3 s: a SIGKILLed process takes a moment). */
async function browsersGone() {
  for (let i = 0; i < 30; i++) {
    if (!execFileSync("ps", ["-A", "-ww", "-o", "args="], { encoding: "utf8" }).split("\n").some((line) => line.includes(join(base, "hang.mjs")))) return true;
    await new Promise((done) => setTimeout(done, 100));
  }
  return false;
}

async function ended(id: string) {
  for (let i = 0; i < 300; i++) {
    const job = getJob(db, id);
    if (!["running", "queued"].includes(job.status)) return job;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("job did not end");
}

test("the queue: a second and third job of a project wait in order; cancel takes one out; the oldest starts when the first ends", { skip: !POSIX }, async () => {
  const start = (key: string) => agent.start(projectId, { scenario: "author-cases", suiteId, environmentId, caseIds: [ready(key)] });
  const first = await start("Q01");
  const second = await start("Q02");
  const third = await start("Q03");
  assert.deepEqual([first.status, second.status, third.status], ["running", "queued", "queued"]);
  const position = (id: string) => jobViews(db, [getJob(db, id)], (job) => agent.queuePosition(job))[0]!.queuePosition;
  assert.deepEqual([position(first.id), position(second.id), position(third.id)], [null, 1, 2]);

  agent.cancel(third.id);
  assert.deepEqual([getJob(db, third.id).status, getJob(db, third.id).errorCode], ["cancelled", "cancelled"]);
  assert.deepEqual(
    listJobEvents(db, third.id).map((event) => event.code),
    ["cancel-requested", "failed"],
    "a queued job never started",
  );
  assert.equal(position(second.id), 1);

  // The fake browser never answers, so each job ends browser-crashed once its launch limit passes; the second then runs.
  assert.equal((await ended(first.id)).errorCode, "browser-crashed");
  const next = await ended(second.id);
  assert.equal(next.errorCode, "browser-crashed");
  assert.ok(listJobEvents(db, second.id).some((event) => event.code === "agent-started"), "the second job had its turn");
  assert.equal(getJob(db, third.id).status, "cancelled", "a cancelled job is never started");
  // A launch that timed out leaves no browser behind: the run's token kill ends it (criterion 20).
  assert.equal(await browsersGone(), true, "no fake browser process is left");
});

test("a queued job's turn re-checks its gates: AI turned off meanwhile ends it failed ai-disabled with no worktree", { skip: !POSIX }, async () => {
  const first = await agent.start(projectId, { scenario: "author-cases", suiteId, environmentId, caseIds: [ready("T01")] });
  const queued = await agent.start(projectId, { scenario: "author-cases", suiteId, environmentId, caseIds: [ready("T02")] });
  assert.equal(queued.status, "queued");
  setAiEnabled(db, false);
  try {
    await ended(first.id);
    const job = await ended(queued.id);
    assert.deepEqual([job.status, job.errorCode, job.worktree], ["failed", "ai-disabled", null]);
    assert.deepEqual(listJobEvents(db, queued.id).map((event) => event.code), ["failed"]);
  } finally {
    setAiEnabled(db, true);
  }
});

test("a restart ends a queued job failed server-restarted", () => {
  const job = createJob(db, { projectId, scenario: "author-cases", title: "left queued", provider: "claude-restricted-browser", agent: "claude", input: {}, status: "queued" });
  new AgentManager(db, vault, runs, dataDir);
  assert.deepEqual([getJob(db, job.id).status, getJob(db, job.id).errorCode], ["failed", "server-restarted"]);
});

test("case-busy names the first busy case of the request, for running and queued authoring and automate jobs only", () => {
  const [a, b, c] = [ready("B01"), ready("B02"), ready("B03")];
  const held = createJob(db, { projectId, scenario: "automate-cases", title: "holds B02", provider: "p", agent: "script", input: { caseIds: [b] } });
  const queued = createJob(db, { projectId, scenario: "author-cases", title: "holds B03", provider: "p", agent: "claude", input: { caseIds: [c] }, status: "queued" });
  const busy = (ids: string[]) => {
    try {
      authorStart(db, projectId, { caseIds: ids, environmentId });
      return null;
    } catch (error) {
      assert.ok(error instanceof ConflictError);
      return [error.message, error.field];
    }
  };
  assert.deepEqual(busy([a, c, b]), ["case-busy", "B03"]);
  assert.deepEqual(busy([a, b]), ["case-busy", "B02"]);
  assert.equal(busy([a]), null);
  // Ended jobs and other scenarios hold nothing.
  updateJob(db, held.id, { status: "review" });
  updateJob(db, queued.id, { status: "cancelled" });
  createJob(db, { projectId, scenario: "fix-tests", title: "fix", provider: "p", agent: "script", input: { caseIds: [a] } });
  assert.equal(busy([a, b, c]), null);
});

test("authoring environments: production is left out; each not ready one says why, in name order", () => {
  const project = projectId;
  const ids = {
    noAccount: environment("A no account", { account: false }),
    unconfirmed: environment("B unconfirmed"),
    missing: environment("C secret missing"),
  };
  environment("D production", { production: true });
  // A change of origins clears the confirmation (ADR 0074 trigger).
  updateEnvironment(db, ids.unconfirmed, { allowedOrigins: ["http://127.0.0.1:9", "http://127.0.0.1:10"] });
  for (const secret of vault.list(project).filter((item) => item.environmentId === ids.missing && item.name === "TB_PASS")) vault.delete(secret.id);
  const listed = eligibleEnvironments(db, project).environments.map(({ name, ready, reason }) => [name, ready, reason]);
  assert.deepEqual(listed, [
    ["A no account", false, "test-account-missing"],
    ["B unconfirmed", false, "confirmation-required"],
    ["C secret missing", false, "secret-missing"],
    ["Staging", true, null],
  ]);
});

test("the guard: a deleted environment or a cleared confirmation is environment-changed, never a throw", () => {
  const id = environment("Guarded");
  assert.equal(accountChanged(db, id), null);
  updateEnvironment(db, id, { baseUrl: "http://127.0.0.1:11" });
  assert.equal(accountChanged(db, id), "environment-changed");
  assert.equal(accountChanged(db, "00000000-0000-4000-8000-000000000000"), "environment-changed");
});

test("the job log: route and fetch lines once per layer, host:port and hop, with closing counts; proxy lines pass; capped at 200 per job", () => {
  const job = createJob(db, { projectId, scenario: "author-cases", title: "log", provider: "p", agent: "claude", input: {} });
  const log = jobLog(db, job.id);
  for (let i = 0; i < 3; i++) log.block({ layer: "fetch", origin: "http://127.0.0.1:81", redirect: false });
  log.block({ layer: "route", origin: "https://other.test", redirect: false });
  log.block({ layer: "fetch", origin: "http://127.0.0.1:81", redirect: true });
  log.block({ layer: "route", origin: "null", redirect: false });
  log.block({ layer: "proxy", origin: "127.0.0.1:81", redirect: false });
  log.block({ layer: "proxy", origin: "127.0.0.1:81", redirect: false, count: 4 });
  log.tool({ event: "tool-refused", action: "evaluate", code: "action-refused" });
  log.totals();
  const lines = () => listJobEvents(db, job.id).map((event) => [event.code, event.detail]);
  assert.deepEqual(lines(), [
    ["request-blocked", { layer: "fetch", origin: "127.0.0.1:81", redirect: false }],
    ["request-blocked", { layer: "route", origin: "other.test:443", redirect: false }],
    ["request-blocked", { layer: "fetch", origin: "127.0.0.1:81", redirect: true }],
    ["request-blocked", { layer: "route", origin: "unknown", redirect: false }],
    ["request-blocked", { layer: "proxy", origin: "127.0.0.1:81", redirect: false }],
    ["request-blocked", { layer: "proxy", origin: "127.0.0.1:81", redirect: false, count: 4 }],
    ["tool-refused", { action: "evaluate", code: "action-refused" }],
    ["request-blocked", { layer: "fetch", origin: "127.0.0.1:81", redirect: false, count: 3 }],
  ]);

  // A second log of the same job (a rework) continues the count: 8 so far, 192 more, then one log-capped.
  const again = jobLog(db, job.id);
  for (let port = 0; port < 250; port++) again.block({ layer: "route", origin: `http://127.0.0.1:${1000 + port}`, redirect: false });
  again.tool({ event: "tool-refused", action: "cookies", code: "action-refused" });
  again.event("case-written", { key: "X" });
  const codes = listJobEvents(db, job.id).map((event) => event.code);
  assert.equal(codes.filter((code) => code === "request-blocked" || code === "tool-refused").length, 200);
  assert.equal(codes.filter((code) => code === "log-capped").length, 1);
  assert.equal(codes.at(-1), "case-written", "other events are not capped");
  assert.equal(jobLog(db, job.id).tool({ event: "tool-refused", action: "cookies", code: "action-refused" }), undefined);
  assert.equal(listJobEvents(db, job.id).filter((event) => event.code === "log-capped").length, 1, "log-capped is written once per job");
});

test("the job log never throws, even once the database is gone", async () => {
  const other = openDb(await prepareDataDir(join(base, "closed")));
  const id = createProject(other, { name: "Closed" }).id;
  const job = createJob(other, { projectId: id, scenario: "author-cases", title: "x", provider: "p", agent: "claude", input: {} });
  const log = jobLog(other, job.id);
  log.block({ layer: "fetch", origin: "http://127.0.0.1:81", redirect: false });
  log.block({ layer: "fetch", origin: "http://127.0.0.1:81", redirect: false });
  other.close();
  assert.doesNotThrow(() => {
    log.block({ layer: "proxy", origin: "127.0.0.1:81", redirect: false, count: 2 });
    log.totals();
    log.event("browser-launched");
  });
});

test("tokens are the sum of a job's pass-cost lines, null when no pass reported any", () => {
  const job = createJob(db, { projectId, scenario: "author-cases", title: "tokens", provider: "p", agent: "claude", input: {} });
  const none = createJob(db, { projectId, scenario: "author-cases", title: "none", provider: "p", agent: "claude", input: {} });
  const log = jobLog(db, job.id);
  log.event("pass-cost", { pass: 1, key: "A", costUsd: 0.1, tokensIn: 100, tokensOut: 10 });
  log.event("pass-cost", { pass: 2, key: "B", costUsd: 0.2, tokensIn: 50, tokensOut: 5 });
  jobLog(db, none.id).event("pass-cost", { pass: 1, key: "A", costUsd: 0.1, tokensIn: null, tokensOut: null });
  const [a, b] = jobViews(db, [getJob(db, job.id), getJob(db, none.id)], () => null);
  assert.deepEqual(a!.tokens, { in: 150, out: 15 });
  assert.equal(b!.tokens, null);
});

test("verify on E: E gone or production is refused 409, a missing account 409 test-account-missing; otherwise E and the account's two names", () => {
  const id = environment("Verify E");
  const job = createJob(db, { projectId, scenario: "author-cases", title: "v", provider: "p", agent: "claude", input: { environmentId: id } });
  assert.deepEqual(verifyTarget(db, job), { environmentId: id, secretNames: ["TB_USER", "TB_PASS"] });
  const code = (input: Record<string, unknown>) => {
    try {
      verifyTarget(db, { ...job, input });
      return null;
    } catch (error) {
      assert.ok(error instanceof ConflictError);
      return error.message;
    }
  };
  assert.equal(code({ environmentId: "00000000-0000-4000-8000-000000000000" }), "environment-changed");
  assert.equal(code({ environmentId: environment("Verify bare", { account: false }) }), "test-account-missing");
  assert.equal(code({ environmentId: environment("Verify production", { production: true }) }), "production-blocked-for-ai");
  const unconfirmed = environment("Verify unconfirmed");
  updateEnvironment(db, unconfirmed, { baseUrl: "http://127.0.0.1:12" });
  assert.equal(code({ environmentId: unconfirmed }), "confirmation-required");
});

test("a verify run's extra secret names must be env secrets of its own environment: a missing one, or a project-wide one, refuses the run secret-missing", async () => {
  vault.set({ projectId, name: "PROJECT_WIDE", value: "project-value-1" });
  const folder = join(dataDir, "worktrees", "0000beef-verify-00000000");
  await mkdir(join(folder, "tests"), { recursive: true });
  for (const names of [["TB_USER", "NOT_THERE"], ["PROJECT_WIDE"]]) {
    const run = runs.enqueue({ suiteId, worktree: folder, environmentId, secretNames: names, label: "verify" });
    let current = getRun(db, run.id);
    for (let i = 0; i < 100 && ["queued", "running"].includes(current.status); i++) {
      await new Promise((done) => setTimeout(done, 50));
      current = getRun(db, run.id);
    }
    assert.deepEqual([current.status, current.errorCode], ["error", "secret-missing"], names.join(","));
  }
});

test("a stop during a browser launch that never answers ends at once: the job is cancelled, no browser process or run folder is left", { skip: !POSIX }, async () => {
  // A launch limit far above the stop's time, so only the abort can end it.
  SIGN_IN_LIMITS.navigationMs = 60_000;
  const manager = new AgentManager(db, vault, runs, dataDir);
  manager.providerSource = agent.providerSource;
  try {
    const job = await manager.start(projectId, { scenario: "author-cases", suiteId, environmentId, caseIds: [ready("S01")] });
    for (let i = 0; i < 100 && !(await browserRunning()); i++) await new Promise((done) => setTimeout(done, 100));
    assert.equal(await browserRunning(), true, "the fake browser was launched");
    const began = Date.now();
    await manager.stop();
    const took = Date.now() - began;
    process.stdout.write(`# stop during a hanging launch took ${took} ms\n`);
    assert.ok(took < 10_000, `stop took ${took} ms`);
    assert.deepEqual([getJob(db, job.id).status, getJob(db, job.id).errorCode], ["cancelled", "cancelled"]);
    assert.equal(await browsersGone(), true, "no fake browser process is left");
    assert.deepEqual(await readdir(join(dataDir, "sign-in")).catch(() => []), [], "no run folder is left");
  } finally {
    SIGN_IN_LIMITS.navigationMs = 1500;
  }
});

test("block origins pass the redactor, and read-denied lines count toward the 200 cap", () => {
  const job = createJob(db, { projectId, scenario: "author-cases", title: "redact", provider: "p", agent: "claude", input: {} });
  const log = jobLog(db, job.id, redactor(["secret-host-value.test"], "[redacted]"));
  log.block({ layer: "route", origin: "https://secret-host-value.test", redirect: false });
  log.redactWith(redactor(["secret-host-value.test", "proxy-secret-host.test"], "[redacted]"));
  log.block({ layer: "proxy", origin: "proxy-secret-host.test:443", redirect: false });
  assert.deepEqual(
    listJobEvents(db, job.id).map((event) => event.detail.origin),
    ["[redacted]:443", "[redacted]:443"],
  );
  for (let i = 0; i < 250; i++) log.capped("read-denied", { tool: "Read" });
  const codes = listJobEvents(db, job.id).map((event) => event.code);
  assert.equal(codes.filter((code) => code === "read-denied").length, 198);
  assert.equal(codes.filter((code) => code === "log-capped").length, 1);
});

test("a changed symbolic link is found by name; files and deleted paths are not", { skip: !POSIX }, async () => {
  const tree = join(base, "links");
  await mkdir(join(tree, "tests"), { recursive: true });
  await writeFile(join(tree, "tests", "a.spec.ts"), "");
  await symlink("/etc/hosts", join(tree, "tests", "helper.ts"));
  assert.equal(await linkChange(tree, ["tests/a.spec.ts", "tests/gone.spec.ts", "tests/helper.ts"]), "tests/helper.ts");
  assert.equal(await linkChange(tree, ["tests/a.spec.ts", "tests/gone.spec.ts"]), null);
});

test("the redactor's vault values are read before any browser opens: a vault that fails ends the run with no launch", { skip: !POSIX }, async () => {
  const broken = Object.assign(Object.create(vault) as Vault, {
    list: () => {
      throw new Error("vault-broken");
    },
  });
  const job = createJob(db, { projectId, scenario: "author-cases", title: "vault", provider: "p", agent: "claude", input: { environmentId, caseIds: [ready("V01")] }, suiteId });
  const provider = (await agent.providers())[0]!;
  const began = Date.now();
  await assert.rejects(
    authorPasses({ db, vault: broken, dataDir, job, provider, cwd: base, budgetUsd: 1, signal: new AbortController().signal }),
    /vault-broken/,
  );
  assert.ok(Date.now() - began < 1000, "rejected before a launch");
  assert.equal(await browsersGone(), true);
  assert.deepEqual(listJobEvents(db, job.id).map((event) => event.code), [], "no browser-launched line");
});

test("after stop began, an authoring start and a rework are refused 503 server-stopping, and nothing is created", async () => {
  const manager = new AgentManager(db, vault, runs, dataDir);
  manager.providerSource = agent.providerSource;
  await manager.stop();
  const before = (db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n;
  const refused = (error: unknown) => error instanceof HttpError && error.status === 503 && error.message === "server-stopping";
  await assert.rejects(manager.start(projectId, { scenario: "author-cases", suiteId, environmentId, caseIds: [ready("X01")] }), refused);
  await assert.rejects(manager.requestChanges("00000000-0000-4000-8000-000000000000", "a note"), refused);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n, before);
});

test("a queued job stores the provider chosen at its turn", { skip: !POSIX }, async () => {
  const original = agent.providerSource;
  try {
    const first = await agent.start(projectId, { scenario: "author-cases", suiteId, environmentId, caseIds: [ready("P01")] });
    const queued = await agent.start(projectId, { scenario: "author-cases", suiteId, environmentId, caseIds: [ready("P02")] });
    assert.equal(queued.status, "queued");
    const renamed = { ...(await original())[0]!, id: "claude-restricted-browser-next" };
    agent.providerSource = async () => [renamed];
    await agent.providers(true);
    await ended(first.id);
    await ended(queued.id);
    assert.equal(getJob(db, first.id).provider, "claude-restricted-browser");
    assert.equal(getJob(db, queued.id).provider, "claude-restricted-browser-next");
  } finally {
    agent.providerSource = original;
    await agent.providers(true);
  }
});

test("a link in the staged tree is found even after the file on disk was swapped for a regular one; regular files pass", { skip: !POSIX }, async () => {
  const repo = join(base, "staged-link");
  await mkdir(join(repo, "tests"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(repo, "tests", "a b*.spec.ts"), "");
  await symlink("/etc/hosts", join(repo, "tests", "helper.ts"));
  git("add", ".");
  const tree = git("write-tree");
  // A process the agent left swaps the link for a regular file once it is staged.
  await rm(join(repo, "tests", "helper.ts"));
  await writeFile(join(repo, "tests", "helper.ts"), "export {};\n");
  const paths = ["tests/a b*.spec.ts", "tests/gone.ts", "tests/helper.ts"];
  assert.equal(await linkChange(repo, paths), null, "the disk alone no longer shows the link");
  assert.equal(await treeLinkChange(repo, tree, paths), "tests/helper.ts");
  assert.equal(await treeLinkChange(repo, tree, ["tests/a b*.spec.ts", "tests/gone.ts"]), null);
  assert.equal(await treeLinkChange(repo, tree, []), null);
});
