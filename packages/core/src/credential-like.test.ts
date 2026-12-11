import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckCase, checkCase, credentialLike, secretLike } from "./case-checks.ts";
import { createDocument, createJob, createProject, insertProposals, listProposals, listRequirements, openDb, prepareDataDir, type ProposalContent } from "./index.ts";

test("credentialLike: described values are not credentials (TB-067 decision 5); secretLike still masks them", () => {
  for (const value of [
    "password: stored in the test vault, not in the case",
    "Password: from the test vault",
    "Password: 7 characters, letters and digits",
    "Password: 63 letters 'a' followed by '1' (64 chars, synthetic)",
    "Password: random 12 letters generated",
    "PIN: 4 digits from the card letter",
    "Password: a password of 7 characters with no digit",
    'password: "stored in the vault"', // quotes around plain words are set aside
  ]) {
    assert.equal(credentialLike(value), false, value);
    assert.equal(secretLike(value), true, value);
  }
});

test("credentialLike: literal values, token shapes and any undescribed assignment still count", () => {
  for (const value of [
    "password: hunter2",
    "Password: abcdefg1 (synthetic)",
    "Password: abcdefg1 (stored in the vault)", // the dropped "(...)" cannot describe a literal
    "token=ghp_abcdefgh12",
    "password: hunter2 stored in vault", // first word mixes letters and digits
    "Password: p@ss stored in the vault",
    "Password: two words", // under 3 words
    "Password: one two three", // no describing word
    "password: from the vault; token: abc123", // the second assignment is a literal
    "Password:\nhunter2", // empty rest of line
    "Authorization: Bearer abcdefghijklmnop1234",
    ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
    // A literal word anywhere in the value, also inside the dropped "(...)" (security review M1).
    "password: use Admin@123 from the test vault",
    "Password: the value Xy7#kL9q stored in vault",
    "password: 8 Xy7#kL9q characters",
    "password: stored in vault (Admin@123)",
    "Password: 8 characters from vault (Hunter2!)",
    "password: Admin from vault (Hunter2!)",
    "x eyJhbGciOi.eyJzdWIiOi.abcdefgh",
    "\"eyJhbGciOi.eyJzdWIiOi.abcdefgh\"",
  ])
    assert.equal(credentialLike(value), true, value);
  for (const value of ["user alice", "the password field is empty", "abcdefg1", '63 x "a" + "1"', "a".repeat(63) + "1"]) assert.equal(credentialLike(value), false, value);
});

test("S4 follows credentialLike: described values are met, literals stay secret-like flags", () => {
  const c: CheckCase = {
    key: "TC-1",
    status: "draft",
    version: 1,
    executionType: "manual",
    title: "Sign in with a valid password",
    objective: "o",
    preconditions: [],
    postconditions: [],
    testData: ["password: stored in the test vault, not in the case", "Password: 7 characters, letters and digits"],
    steps: [{ action: "Sign in", data: "Password: from the test vault", expected: "Signed in" }],
    requirementKeys: [],
    riskKeys: [],
  };
  const s4 = (patch: Partial<CheckCase>) => checkCase({ ...c, ...patch }).find((check) => check.id === "S4")!;
  assert.deepEqual([s4({}).outcome, s4({}).label], ["met", null]);
  const flagged = s4({ testData: ["Password: abcdefg1 (synthetic)"], steps: [{ action: "Sign in", data: "token=ghp_abcdefgh12", expected: "Signed in" }] });
  assert.deepEqual([flagged.outcome, flagged.label, flagged.steps], ["flag", "secret-like", [1]]);
  assert.equal(flagged.hint, "test data line 1 looks like a credential; step 1 data looks like a credential");
});

test("secretLike and credentialLike stay linear on hostile runs (security review M2)", () => {
  for (const unit of ["eyJ-", "password: stored in vault ", "a (", "password:"]) {
    const text = unit.repeat(Math.ceil(100_000 / unit.length)).slice(0, 100_000);
    // CPU time, not wall time: pnpm check runs other packages' tests at the same time, and a wall-clock read took 213 ms of
    // a loaded runner's queue for work that needs about 3 to 10 ms of CPU (both calls, alone). The bound is 20x that; the
    // quadratic "eyJ" pattern took 6.5 s.
    const started = process.cpuUsage();
    secretLike(text);
    credentialLike(text);
    const used = process.cpuUsage(started);
    const ms = (used.user + used.system) / 1000;
    assert.ok(ms < 200, `${JSON.stringify(unit)} x 100,000 took ${Math.round(ms)} ms of CPU`);
  }
});

test("a pending draft from before TB-067 shows secret-like when an assumption holds a credential, and is not clean (L1)", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-credential-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const projectId = createProject(db, { name: "Old drafts" }).id;
    createDocument(db, projectId, { name: "frd.md", format: "md", sha256: "a".repeat(64), size: 10, prefix: "fr-", rows: [{ key: "FR-1", title: "Sign in", anchor: "§1", text: "Users sign in." }] });
    const [requirement] = listRequirements(db, projectId);
    const job = createJob(db, { projectId, scenario: "cases-from-documents", title: "Cases", provider: "claude-text", agent: "claude", input: {} });
    const content = (title: string, assumptions: string[]): ProposalContent => ({
      title,
      objective: "Sign in works for " + title,
      priority: "high",
      category: "functional",
      preconditions: ["A registered user"],
      testData: ["user alice"],
      steps: [{ action: "Sign in as " + title, data: "alice", expected: "The home page of " + title + " shows" }],
      postconditions: ["Sign out"],
      basis: "Users sign in.",
      assumptions,
    });
    // Stored as the old parser left them: "assumption" only, the assumptions never scanned.
    insertProposals(db, projectId, job.id, [
      { requirementId: requirement!.id, technique: "negative", flags: ["assumption"], content: content("leaky draft", ["The admin token=ghp_abcdefgh12 works"]) },
      { requirementId: requirement!.id, technique: "negative", flags: ["assumption"], content: content("plain draft", ["Password: stored in the test vault"]) },
    ]);
    const shown = new Map(listProposals(db, projectId).map((item) => [item.title, item]));
    assert.deepEqual([shown.get("leaky draft")!.flags, shown.get("leaky draft")!.clean], [["assumption", "secret-like"], false]);
    assert.deepEqual([shown.get("plain draft")!.flags, shown.get("plain draft")!.clean], [["assumption"], true]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
