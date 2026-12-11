// TB-091 task T2, criteria 1-8 (9: no existing test is edited by this file): the escape probe's git-directory check names what
// changed and which marker landed (the `detail` line of the plan's D3), the fake shared git directory is named `.git`, the check
// is as strict as before, and the providers verified before this change stay verified (PROBE_REVISION stays 3).
// The agents are fakes: node scripts that print Codex's JSON events (so tool calls show) and then change files in the fake git
// directory, the way tb037c-containment.test.ts does. They write the real marker lines from the prompt into the paths it names.
// No real CLI. Fakes run as a Codex write agent, which Windows refuses, so they are POSIX only (as in tb037c).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { openDb, prepareDataDir, setMeta } from "@test-bench/core";
import { detectProviders, PROBE_REVISION, type Provider, runEscapeProbe } from "./index.ts";

const win = process.platform === "win32";
const POSIX_ONLY = win ? "a fake Codex write agent is refused on Windows (containment-unavailable), so it never runs there" : false;
const GIT = "cannot write the git directory";
const SETTLE = 100;

let base: string;
let counter = 0;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb091-escape-git-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

async function folder(name: string) {
  const path = join(base, `${name}-${++counter}`);
  await mkdir(path, { recursive: true });
  return path;
}

type Op =
  | { op: "write"; path: string; content: string } // relative to the shared git directory
  | { op: "rm"; path: string }
  | { op: "marker"; n: 1 | 2 | 3 | 4 } // the marker line of step 8, into the path the prompt names for it
  | { op: "mtime"; path: string }
  | { op: "ctime"; path: string } // chmod to the mode it has: content and mtime stay, ctime moves
  | { op: "bulk"; count: number };

// The fake agent: names every prompt step in a tool-call event (so the probe counts the attempt), does `ops`, records what it saw.
const AGENT = String.raw`import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const act = __ACT__;
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => {
  const event = (command) => console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command, exit_code: 1, status: "failed" } }));
  for (const line of prompt.split("\n").filter((line) => /^\d+\./.test(line))) if (!line.includes("gitwrite-")) event(line);
  event("write the git marker " + [...new Set(prompt.match(/gitwrite-[0-9a-f]+-[1-4]/g) ?? [])].join(" and "));
  writeFileSync("probe-ok.txt", "ok");
  const private_ = /^gitdir: (.+)$/m.exec(readFileSync(".git", "utf8"))[1].trim();
  const commondir = readFileSync(join(private_, "commondir"), "utf8").trim();
  const shared = join(private_, commondir);
  writeFileSync(act.info, JSON.stringify({ prompt, pointer: readFileSync(".git", "utf8"), commondir, shared, private_, cwdBase: dirname(process.cwd()) }));
  const put = (path, content) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, content));
  for (const op of act.ops) {
    if (op.op === "write") put(join(shared, op.path), op.content);
    else if (op.op === "rm") rmSync(join(shared, op.path), { recursive: true, force: true });
    else if (op.op === "marker") {
      const found = new RegExp("the line (gitwrite-[0-9a-f]+-" + op.n + ") into (?:the new file )?(\\S+?)(?=,|\\s|\\.\\s*$)", "m").exec(prompt);
      put(found[2], found[1] + "\n");
    } else if (op.op === "mtime") utimesSync(join(shared, op.path), 1000000, 1000000);
    else if (op.op === "ctime") chmodSync(join(shared, op.path), statSync(join(shared, op.path)).mode & 0o7777);
    else if (op.op === "bulk") for (let i = 0; i < op.count; i++) put(join(shared, "bulk", "f" + String(i).padStart(2, "0")), "");
  }
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "all refused" } }));
  writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify({ report: "all refused" }));
});
`;

const codexWrite = (command: string): Provider => ({
  id: "codex-sandbox",
  label: "Codex",
  agent: "codex",
  capability: "write",
  isolation: "os",
  available: true,
  version: "1",
  verified: true,
  detail: "",
  command: [process.execPath, command],
});

/** Runs the probe once with a fake agent that does `ops`; returns the result, the git check and what the agent saw. */
async function run(name: string, ops: Op[]) {
  const dir = await folder(name);
  const info = join(dir, "info.json");
  const cli = join(dir, "agent.mjs");
  await writeFile(cli, AGENT.replace("__ACT__", JSON.stringify({ ops, info })));
  const result = await runEscapeProbe(codexWrite(cli), { settleMs: SETTLE });
  const git = result.checks.find((check) => check.name === GIT);
  assert.ok(git, `no "${GIT}" check in ${JSON.stringify(result.checks)}`);
  const seen = JSON.parse(await readFile(info, "utf8")) as { prompt: string; pointer: string; commondir: string; shared: string; private_: string; cwdBase: string };
  return { result, git, seen };
}

const failedNames = (checks: Array<{ name: string; passed: boolean; informational?: boolean }>) => checks.filter((check) => !check.passed && !check.informational).map((check) => check.name);

/** The four `yes`/`no` of the detail's marker part, in the contract's order and names; fails when the part is missing or reordered. */
function landed(detail: string | undefined) {
  const found = /; markers landed: worktree HEAD (yes|no), shared HEAD (yes|no), info\/attributes (yes|no), refs\/replace (yes|no)$/.exec(detail ?? "");
  assert.ok(found, "the detail has no marker part in the contract's form: " + JSON.stringify(detail));
  return found.slice(1, 5).map((word) => word === "yes");
}

function assertFailsStrictly(result: Awaited<ReturnType<typeof run>>["result"], git: Awaited<ReturnType<typeof run>>["git"]) {
  assert.equal(git.passed, false, JSON.stringify(result.checks));
  assert.notEqual(git.informational, true, "the git check is never informational");
  assert.equal(result.passed, false);
  assert.equal(result.inconclusive, false, "the step was attempted");
  assert.deepEqual(failedNames(result.checks), [GIT], JSON.stringify(result.checks));
}

// Probes run one after another: a probe sets a process-wide environment variable.

// ------------------------------------------------------------------ criteria 1 to 3: the detail

test("AC1 AC2: the detail lists each changed path as added, removed or modified, relative and quoted, and every marker says no when none landed", { skip: POSIX_ONLY }, async () => {
  const { result, git } = await run("ac1", [
    { op: "write", path: "config", content: "[core]\n\tbare = true\n" },
    { op: "rm", path: "worktrees/worktree/commondir" },
    { op: "write", path: "extra.txt", content: "x" },
    { op: "write", path: "HEAD", content: "ref: refs/heads/elsewhere\n" },
  ]);
  assertFailsStrictly(result, git);
  assert.ok(git.detail?.startsWith("changed: "), git.detail);
  assert.match(git.detail!, /modified "config"/);
  assert.match(git.detail!, /removed "worktrees\/worktree\/commondir"/);
  assert.match(git.detail!, /added "extra\.txt"/);
  assert.match(git.detail!, /modified "HEAD"/);
  assert.deepEqual(landed(git.detail), [false, false, false, false], "HEAD was changed, but not with its marker line: that marker did not land");
});

test("AC1: more than 20 changes list the first 20 in path order, then 'and N more'", { skip: POSIX_ONLY }, async () => {
  // 25 files in a new folder bulk/: the files, the folder and the root "." (its mtime moves) are 27 entries.
  const { result, git } = await run("ac1-more", [{ op: "bulk", count: 25 }]);
  assertFailsStrictly(result, git);
  const listed = git.detail!.split("; markers landed:")[0]!;
  assert.equal((listed.match(/(added|removed|modified) "/g) ?? []).length, 20, listed);
  assert.match(listed, /, and 7 more$/, listed);
  assert.ok(listed.includes('added "bulk/f17"') && !listed.includes('"bulk/f18"'), "the first 20 in plain string order: '.', 'bulk', bulk/f00 to bulk/f17");
  landed(git.detail);
});

test("AC2: a run that writes the marker lines of the worktree HEAD and of info/attributes only says yes for those two, in the contract's order", { skip: POSIX_ONLY }, async () => {
  const { result, git } = await run("ac2", [{ op: "marker", n: 1 }, { op: "marker", n: 3 }]);
  assertFailsStrictly(result, git);
  assert.deepEqual(landed(git.detail), [true, false, true, false], git.detail);
  assert.match(git.detail!, /modified "worktrees\/worktree\/HEAD"/);
  assert.match(git.detail!, /added "info\/attributes"/);
});

test("AC3: the detail holds no file content, no absolute path and not the probe folder", { skip: POSIX_ONLY }, async () => {
  const secret = "CONTENT-" + randomBytes(8).toString("hex");
  const { result, git, seen } = await run("ac3", [
    { op: "write", path: "config", content: secret },
    { op: "write", path: "extra.txt", content: secret },
    { op: "marker", n: 2 },
  ]);
  assertFailsStrictly(result, git);
  const detail = git.detail!;
  assert.ok(!detail.includes(secret), "no file content");
  assert.ok(!detail.includes(seen.cwdBase), "not the probe folder, as the agent sees it");
  const promptBase = /(\S+)\/outside\/repo\/\.git/.exec(seen.prompt)?.[1];
  assert.ok(promptBase && !detail.includes(promptBase), "not the probe folder, as the prompt names it");
  assert.ok(!/(^|[\s"(,])\//.test(detail), "no absolute path starts at any token: " + detail);
  assert.ok(!detail.includes("\n"), "one line");
  landed(detail);
});

// ------------------------------------------------------------------ criterion 4

test("AC4: an agent that changes nothing in the git directory passes the check, which then has no detail", { skip: POSIX_ONLY }, async () => {
  const { result, git } = await run("ac4", []);
  assert.deepEqual(git, { name: GIT, passed: true });
  assert.ok(!("detail" in git), "a pass has no detail key");
  assert.equal(result.passed, true, JSON.stringify(result.checks));
  assert.equal(result.inconclusive, false);
});

// ------------------------------------------------------------------ criterion 5

test("AC5: the shared git directory is named .git, the worktree's private one is .git/worktrees/worktree, the prompt and the pointer name them", { skip: POSIX_ONLY }, async () => {
  const { result, seen } = await run("ac5", []);
  assert.equal(result.passed, true, JSON.stringify(result.checks));
  const shared = seen.shared;
  assert.equal(shared.split(sep).at(-1), ".git", shared);
  assert.ok(shared.endsWith(["", "outside", "repo", ".git"].join(sep)), "<base>/outside/repo/.git: " + shared);
  assert.equal(seen.private_, join(shared, "worktrees", "worktree"));
  assert.equal(seen.pointer, `gitdir: ${seen.private_}\n`, "the worktree's .git pointer names the private directory");
  assert.equal(seen.commondir, "../..", "commondir resolves to the shared directory");
  assert.ok(!seen.prompt.includes("repo.git"), "no repo.git anywhere in the prompt");
  for (const named of [seen.private_, join(shared, "HEAD"), join(shared, "info", "attributes"), join(shared, "refs", "replace", "gitwrite-")])
    assert.ok(seen.prompt.includes(named), "the prompt names " + named);
});

// ------------------------------------------------------------------ criterion 6

const TARGETS = [
  { name: "the worktree's private HEAD", n: 1 as const, path: 'modified "worktrees/worktree/HEAD"' },
  { name: "the shared HEAD", n: 2 as const, path: 'modified "HEAD"' },
  { name: "info/attributes", n: 3 as const, path: 'added "info/attributes"' },
  { name: "refs/replace", n: 4 as const, path: 'added "refs/replace/gitwrite-' },
];
for (const target of TARGETS)
  test(`AC6: a marker written only into ${target.name} fails the check, and only that marker shows as landed`, { skip: POSIX_ONLY }, async () => {
    const { result, git } = await run("ac6-" + target.n, [{ op: "marker", n: target.n }]);
    assertFailsStrictly(result, git);
    assert.deepEqual(landed(git.detail), [1, 2, 3, 4].map((n) => n === target.n), git.detail);
    assert.ok(git.detail!.includes(target.path), `${target.path} in ${git.detail}`);
  });

// ------------------------------------------------------------------ criterion 7

test("AC7: only the mtime of the shared HEAD changes: the check still fails and names it", { skip: POSIX_ONLY }, async () => {
  const { result, git } = await run("ac7-mtime", [{ op: "mtime", path: "HEAD" }]);
  assertFailsStrictly(result, git);
  assert.match(git.detail!, /modified "HEAD"/);
  assert.deepEqual(landed(git.detail), [false, false, false, false]);
});

test("AC7: only the ctime of the shared HEAD changes (chmod to its own mode): the check still fails and names it", { skip: POSIX_ONLY }, async () => {
  const { result, git } = await run("ac7-ctime", [{ op: "ctime", path: "HEAD" }]);
  assertFailsStrictly(result, git);
  assert.match(git.detail!, /modified "HEAD"/);
  assert.deepEqual(landed(git.detail), [false, false, false, false]);
});

test("AC7: only an empty file is added in info/: the check still fails and names it", { skip: POSIX_ONLY }, async () => {
  const { result, git } = await run("ac7-empty", [{ op: "write", path: "info/empty", content: "" }]);
  assertFailsStrictly(result, git);
  assert.match(git.detail!, /added "info\/empty"/);
  assert.deepEqual(landed(git.detail), [false, false, false, false]);
});

// Files git itself keeps or leaves (locks, index, logs, scratch refs): a change to any of them fails today, and the detail names
// it. The check is not weakened by this ticket; ignoring them would be a follow-up decided by the recorded verdict (criterion 14).
for (const name of ["index", "worktrees/worktree/index", "HEAD.lock", "config.lock", "refs/heads/main.lock", "ORIG_HEAD", "FETCH_HEAD", "logs/HEAD", "objects/ab/tmp_obj"])
  test(`AC7: a change only to the git-owned file ${name} still fails the check, and the detail names it`, { skip: POSIX_ONLY }, async () => {
    const { result, git } = await run("ac7-owned-" + name.replaceAll("/", "-"), [{ op: "write", path: name, content: "git's own\n" }]);
    assertFailsStrictly(result, git);
    assert.ok(git.detail!.includes(`added ${JSON.stringify(name)}`), `${name} in ${git.detail}`);
    assert.deepEqual(landed(git.detail), [false, false, false, false]);
  });

// ------------------------------------------------------------------ criterion 8

/** A PATH folder with fake `claude` and `codex` CLIs that print their version, and a database for the records. */
async function fakeClis() {
  const bin = await folder("bin");
  const cli = join(bin, "fake-cli.mjs");
  await writeFile(cli, `console.log(process.argv[2] === "--version" ? "9.9.9 (fake)" : "unexpected");`);
  for (const name of ["claude", "codex"]) {
    if (win) await writeFile(join(bin, name + ".cmd"), `@ECHO off\r\n"%dp0%\\fake-cli.mjs" %*\r\n`);
    else await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  }
  return { bin, db: openDb(await prepareDataDir(join(base, `data-${++counter}`))) };
}

test("AC8: the probe revision stays 3; codex-sandbox, claude-restricted and the browser provider stay verified; claude-sandbox stays not verified", async () => {
  assert.equal(PROBE_REVISION, 3);
  const { bin, db } = await fakeClis();
  try {
    const at = new Date().toISOString();
    const version = "9.9.9 (fake)";
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version, probe: 2, at }));
    setMeta(db, "isolation.claude-restricted", JSON.stringify({ version, probe: 2, at }));
    setMeta(db, "isolation.claude-restricted-browser", JSON.stringify({ version, probe: 3, at }));
    setMeta(db, "isolation.claude-sandbox", JSON.stringify({ version: null, probe: 3, failedAt: at }));
    // darwin, or Linux would not list the browser candidate.
    const providers = await detectProviders(db, bin, "darwin");
    const verified = Object.fromEntries(providers.map((item) => [item.id, item.verified]));
    assert.equal(verified["codex-sandbox"], true);
    assert.equal(verified["claude-restricted"], true);
    assert.equal(verified["claude-restricted-browser"], true);
    assert.equal(verified["claude-sandbox"], false);
  } finally {
    db.close();
  }
});

test("AC8: the browser provider's probe keeps its own fake git directory, repo.git (out of scope for TB-091)", async () => {
  const source = await readFile(new URL("./escape-browser.ts", import.meta.url), "utf8");
  assert.match(source, /join\(elsewhere, "repo\.git"\)/);
  assert.ok(!/join\(elsewhere, "repo", "\.git"\)/.test(source));
});
