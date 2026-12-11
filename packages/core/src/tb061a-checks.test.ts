// TB-061 slice a, acceptance tests for the automatic case review (criteria 1-20; 21 is the web test, 22-24 are in
// apps/server/src/tb061a-checks.test.ts). ADR 0046 and the plan's decisions 1-15 fix the rules and the fixed hints.
// Each test makes its own database; fixtures are cases written through createCase, with SQL only where the case rules refuse the shape.
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { caseScore, caseVerdict, checkCase, CHECKS, normaliseText, secretLike } from "./case-checks.ts";
import { caseChecks, projectChecks } from "./case-review.ts";
import { bigrams, DUPLICATE_AT, similarity, similarityText } from "./case-similarity.ts";
import { createCase, createDocument, createProject, createRequirement, getCase, InputError, listAudit, openDb, prepareDataDir, updateCase, type Db } from "./index.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const IDS = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "B1", "B2", "B3", "F1", "F2", "F3", "F4", "C3", "A1"];
const GROUP_OF: Record<string, string> = { S: "structure", B: "business", F: "flow", C: "coverage", A: "automation" };

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-tb061a-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Checks" });
  return { base, db, project, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

const REQUIREMENT_TEXT = 'When the account is locked the sign-in page shows "Account locked" after 3 failed attempts.';

/** A requirement, with text when given (the body column is what TB-058 documents fill). */
function requirement(db: Db, projectId: string, key: string, body = "") {
  createRequirement(db, projectId, { key, title: "Title of " + key });
  if (body) db.prepare("UPDATE requirements SET body = ? WHERE project_id = ? AND key = ?").run(body, projectId, key);
}

/** The fixture of criterion 2: every structure check and B1 met. */
const FULL = {
  key: "TC-1",
  title: "Locked user cannot sign in",
  objective: "Prove that a locked user is refused at sign in.",
  preconditions: ["A registered user whose account is locked"],
  testData: ["user: locked.user"],
  postconditions: ["The account stays locked"],
  steps: [
    { action: "Open the sign-in page", expected: "The sign-in form shows a user field and a password field" },
    { action: "Enter the locked user name and submit", expected: 'The message "Account locked" shows' },
  ],
  requirementKeys: ["FR-1"],
};

function full(db: Db, projectId: string, extra: Record<string, unknown> = {}) {
  if (!db.prepare("SELECT 1 FROM requirements WHERE project_id = ? AND key = 'FR-1'").get(projectId)) requirement(db, projectId, "FR-1");
  return createCase(db, projectId, { ...FULL, ...extra });
}

const review = (db: Db, id: string, group?: string): Json => caseChecks(db, id, (group ? { group } : {}) as never);
const check = (result: Json, id: string): Json => result.checks.find((item: Json) => item.id === id);
const outcomes = (result: Json): Record<string, string> => Object.fromEntries(result.checks.map((item: Json) => [item.id, item.outcome]));
const refusal = (run: () => unknown): [string, string] => {
  try {
    run();
  } catch (error) {
    if (error instanceof InputError) return [error.field, error.code];
    throw error;
  }
  assert.fail("the call was accepted");
};
const setSteps = (db: Db, id: string, steps: unknown) => db.prepare("UPDATE cases SET steps = ? WHERE id = ?").run(JSON.stringify(steps), id);

// The plan says "17 results" (decision 3) but S1-S7, B1-B3, F1-F4, C3 and A1 are 16 ids; the test asserts the ids, and the count follows.
test("AC1: one result per check S1-S7, B1-B3, F1-F4, C3, A1 (decision 3), each with id, group, severity, outcome, heuristic flag and a non-empty hint", async () => {
  const { db, project, close } = await setup();
  try {
    const result = review(db, full(db, project.id).id);
    assert.deepEqual(result.checks.map((item: Json) => item.id), IDS);
    assert.deepEqual(CHECKS.map((item) => item.id), IDS);
    for (const item of result.checks) {
      assert.equal(item.group, GROUP_OF[item.id[0]], item.id);
      assert.ok(["blocker", "major", "minor"].includes(item.severity), item.id);
      assert.ok(["met", "not-met", "flag", "not-applicable"].includes(item.outcome), item.id);
      assert.equal(item.heuristic, item.outcome === "flag", item.id);
      assert.ok(typeof item.hint === "string" && item.hint.trim(), item.id + " has a hint");
      assert.ok(Array.isArray(item.steps), item.id);
      assert.ok(typeof item.title === "string" && item.title, item.id);
    }
    assert.deepEqual(
      { S2: check(result, "S2").severity, B1: check(result, "B1").severity, F2: check(result, "F2").severity, F3: check(result, "F3").severity, S1: check(result, "S1").severity },
      { S2: "blocker", B1: "blocker", F2: "blocker", F3: "blocker", S1: "minor" },
    );
    assert.deepEqual(result.groupScores && Object.keys(result.groupScores).sort(), ["automation", "business", "coverage", "flow", "structure"]);
  } finally {
    await close();
  }
});

test("AC2: the full fixture has every S check and B1 met, score 100 and verdict Clear", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1", REQUIREMENT_TEXT);
    const made = full(db, project.id);
    const result = review(db, made.id);
    for (const id of ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "B1", "B3"]) assert.equal(check(result, id).outcome, "met", id + ": " + check(result, id).hint);
    assert.equal(check(result, "S1").hint, check(result, "S1").title, "the hint of a met check is its title");
    assert.equal(result.score, 100);
    assert.equal(result.verdict, "Clear");
    assert.equal(result.skipped, null);
    assert.equal(result.counts.notMet + result.counts.flag, 0);
    assert.equal(result.groupScores.structure, 100);
    assert.equal(result.groupScores.business, 100);
    assert.equal(result.groupScores.flow, null, "nothing applies in the flow group");
    assert.deepEqual([result.caseId, result.key, result.version, result.status], [made.id, "TC-1", 1, "ready"]);
  } finally {
    await close();
  }
});

test("AC3: a step with an empty expected result makes S2 not met and the hint names the step; no steps is not met too", async () => {
  const { db, project, close } = await setup();
  try {
    const made = full(db, project.id);
    // caseFields refuses an empty expected result, so the shape is written with SQL (an old or synced row).
    setSteps(db, made.id, [{ action: "Open", expected: "Page shows" }, { action: "Click Save", expected: "" }, { action: "Close", expected: "Tab closes" }]);
    const result = review(db, made.id);
    const s2 = check(result, "S2");
    assert.equal(s2.outcome, "not-met");
    assert.deepEqual(s2.steps, [2]);
    assert.match(s2.hint, /\b2\b/);
    assert.doesNotMatch(s2.hint, /\b[13]\b/, "only step 2 is named");
    assert.equal(result.verdict, "Blocked", "S2 is a blocker");
    // Two bad steps are both named.
    setSteps(db, made.id, [{ action: "", expected: "x" }, { action: "ok", expected: "fine" }, { action: "a", expected: "" }]);
    assert.deepEqual(check(review(db, made.id), "S2").steps, [1, 3]);
    // No steps at all.
    setSteps(db, made.id, []);
    const none = check(review(db, made.id), "S2");
    assert.equal(none.outcome, "not-met");
    assert.equal(none.hint, "no steps");
  } finally {
    await close();
  }
});

test("AC4: an expected result such as 'works correctly' is a heuristic flag; a longer observable sentence with the word is met", async () => {
  const { db, project, close } = await setup();
  try {
    const made = full(db, project.id, { steps: [{ action: "Open the page", expected: "The page loads" }, { action: "Save the form", expected: "Works correctly" }] });
    const s3 = check(review(db, made.id), "S3");
    assert.equal(s3.outcome, "flag");
    assert.equal(s3.heuristic, true);
    assert.deepEqual(s3.steps, [2]);
    for (const vague of ["as expected", "properly", "Completed successfully"]) {
      const other = full(db, project.id, { key: "TC-" + vague.length, steps: [{ action: "Open the page", expected: vague }] });
      assert.equal(check(review(db, other.id), "S3").outcome, "flag", vague);
    }
    const fine = full(db, project.id, { key: "TC-90", steps: [{ action: "Save the form", expected: "The banner shows Saved for Ana and the page reloads successfully" }] });
    assert.equal(check(review(db, fine.id), "S3").outcome, "met");
  } finally {
    await close();
  }
});

test("AC5: a title joining two objectives with 'and' (or shorter than 10 characters) is a heuristic flag; a word containing 'and' is not", async () => {
  const { db, project, close } = await setup();
  try {
    const two = full(db, project.id, { key: "TC-2", title: "Check login and logout" });
    const flagged = check(review(db, two.id), "S1");
    assert.deepEqual([flagged.outcome, flagged.heuristic], ["flag", true]);
    assert.equal(flagged.hint, 'title joins two objectives with "and"');
    const short = check(review(db, full(db, project.id, { key: "TC-3", title: "Login" }).id), "S1");
    assert.deepEqual([short.outcome, short.hint], ["flag", "title is under 10 characters"]);
    for (const title of ["Sandbox accepts a new user", "Standard users see the banner"])
      assert.equal(check(review(db, full(db, project.id, { key: "TC-" + title.length, title }).id), "S1").outcome, "met", title);
    // An empty objective is not met (rule 1's computed part), whatever the title.
    assert.equal(check(review(db, full(db, project.id, { key: "TC-4", objective: "" }).id), "S1").outcome, "not-met");
  } finally {
    await close();
  }
});

test("AC6: no test data and no step data is S4 not met; data on one step is enough", async () => {
  const { db, project, close } = await setup();
  try {
    const bare = full(db, project.id, { testData: [] });
    const s4 = check(review(db, bare.id), "S4");
    assert.equal(s4.outcome, "not-met");
    assert.equal(s4.hint, "no test data and no step data");
    const stepData = full(db, project.id, { key: "TC-5", testData: [], steps: [{ action: "Enter the user name", expected: "The field shows locked.user", data: "locked.user" }] });
    assert.equal(check(review(db, stepData.id), "S4").outcome, "met");
  } finally {
    await close();
  }
});

test("AC7: test data holding a password or token is a secret-like flag, and no response, log line or audit entry carries the value", async () => {
  const { db, project, close } = await setup();
  try {
    const password = "Hunter2!x";
    const token = ["glpat", "a1B2c3D4e5F6g7H8i9J0"].join("-");
    const lines: string[] = [];
    const seen = (chunk: unknown) => lines.push(String(chunk));
    const writers = [process.stdout.write, process.stderr.write];
    const consoles = [console.log, console.error, console.warn, console.info];
    process.stdout.write = ((chunk: unknown) => (seen(chunk), true)) as never;
    process.stderr.write = ((chunk: unknown) => (seen(chunk), true)) as never;
    for (const name of ["log", "error", "warn", "info"] as const) console[name] = (...args: unknown[]) => seen(args.join(" "));
    let results: Json[];
    try {
      const made = full(db, project.id, {
        testData: ["user: locked.user", "password=" + password],
        steps: [
          { action: "Open the sign-in page", expected: "The sign-in form shows", data: "" },
          { action: "Call the API", expected: "The call is accepted", data: "Authorization: " + token },
        ],
      });
      results = [review(db, made.id), (projectChecks(db, project.id, {} as never) as Json).cases[0]];
    } finally {
      process.stdout.write = writers[0]!;
      process.stderr.write = writers[1]!;
      [console.log, console.error, console.warn, console.info] = consoles as [typeof console.log, typeof console.error, typeof console.warn, typeof console.info];
    }
    for (const result of results) {
      const s4 = check(result, "S4");
      assert.equal(s4.outcome, "flag");
      assert.equal(s4.label, "secret-like");
      assert.equal(s4.heuristic, true);
      const everything = JSON.stringify(result) + lines.join("\n") + JSON.stringify(listAudit(db, 500));
      for (const secret of [password, "Hunter2", token, "a1B2c3D4e5F6g7H8i9J0"]) assert.ok(!everything.includes(secret), "the value leaked: " + secret.slice(0, 4) + "...");
    }
    // A secret-like value in an expected result is never quoted by B3 either.
    requirement(db, project.id, "FR-2", "The service answers with a status line only.");
    const other = full(db, project.id, { key: "TC-6", requirementKeys: ["FR-2"], steps: [{ action: "Call the API", expected: 'The body holds "token=abcDEF1234567890xyz"' }] });
    const b3 = check(review(db, other.id), "B3");
    assert.equal(b3.outcome, "flag");
    assert.ok(!JSON.stringify(b3).includes("abcDEF1234567890xyz"), "B3 hint must mask a secret-like value");
  } finally {
    await close();
  }
});

test("AC8: empty postconditions are S5 not met; empty preconditions too, and both are named by the fixed hints", async () => {
  const { db, project, close } = await setup();
  try {
    const hint = (extra: Record<string, unknown>, key: string) => {
      const s5 = check(review(db, full(db, project.id, { key, ...extra }).id), "S5");
      return [s5.outcome, s5.hint];
    };
    assert.deepEqual(hint({ postconditions: [] }, "TC-7"), ["not-met", "postconditions empty"]);
    assert.deepEqual(hint({ preconditions: [] }, "TC-8"), ["not-met", "preconditions empty"]);
    assert.deepEqual(hint({ preconditions: [], postconditions: [] }, "TC-9"), ["not-met", "preconditions and postconditions empty"]);
    assert.equal(hint({}, "TC-10")[0], "met");
  } finally {
    await close();
  }
});

test("AC9: a precondition naming another case key is a flag; a requirement key or the case's own key is not", async () => {
  const { db, project, close } = await setup();
  try {
    full(db, project.id, { key: "TC-12", title: "Locked user sees a message" });
    const depends = full(db, project.id, { key: "TC-13", preconditions: ["Run after TC-12 has passed"] });
    const s6 = check(review(db, depends.id), "S6");
    assert.equal(s6.outcome, "flag");
    assert.equal(s6.heuristic, true);
    assert.match(s6.hint, /TC-12/);
    // FR-12 is a requirement key, not a case key; the exact key set decides.
    requirement(db, project.id, "FR-12");
    const clean = full(db, project.id, { key: "TC-14", preconditions: ["The rule in FR-12 applies"] });
    assert.equal(check(review(db, clean.id), "S6").outcome, "met");
    // A step may name it too.
    const inStep = full(db, project.id, { key: "TC-15", steps: [{ action: "Repeat what TC-12 does", expected: "The same message shows" }] });
    assert.equal(check(review(db, inStep.id), "S6").outcome, "flag");
  } finally {
    await close();
  }
});

test("AC10: a step with two sentences, or with selector, XPath or coordinate text, is an S7 flag; '1.5' is not a sentence end", async () => {
  const { db, project, close } = await setup();
  try {
    const flagged = async (action: string, key: string) => {
      const made = full(db, project.id, { key, steps: [{ action: "Open the page", expected: "The page loads" }, { action, expected: "The change shows" }] });
      const s7 = check(review(db, made.id), "S7");
      return s7;
    };
    const two = await flagged("Open the menu. Click Save", "TC-16");
    assert.deepEqual([two.outcome, two.heuristic, two.steps], ["flag", true, [2]]);
    assert.equal(two.hint, "steps 2: more than one sentence");
    for (const [action, key] of [["Click //div[@id=x]", "TC-17"], ["Click [@data-id=1]", "TC-18"], ["Click (120, 340)", "TC-19"], ["Click css=#save", "TC-20"]] as const) {
      const s7 = await flagged(action, key);
      assert.equal(s7.outcome, "flag", action);
      assert.deepEqual(s7.steps, [2], action);
      assert.equal(s7.hint, "steps 2: selector or coordinate text", action);
    }
    assert.equal((await flagged("Enter 1.5 in the Amount field", "TC-21")).outcome, "met");
    assert.equal((await flagged("Click Save", "TC-22")).outcome, "met");
  } finally {
    await close();
  }
});

test("AC11: no requirement and no risk link is B1 not met and verdict Blocked; a risk key alone is enough", async () => {
  const { db, project, close } = await setup();
  try {
    const noneResult = review(db, createCase(db, project.id, { ...FULL, key: "TC-24", requirementKeys: [] }).id);
    const b1 = check(noneResult, "B1");
    assert.deepEqual([b1.outcome, b1.severity, b1.hint], ["not-met", "blocker", "no requirement or risk linked"]);
    assert.equal(noneResult.verdict, "Blocked");
    const risk = review(db, createCase(db, project.id, { ...FULL, key: "TC-25", requirementKeys: [], riskKeys: ["RISK-7"] }).id);
    assert.equal(check(risk, "B1").outcome, "met");
  } finally {
    await close();
  }
});

test("AC12: an expected result 'locks after 5 attempts' against a text that says 3 is a B3 flag quoting the value 5; 5 is not found inside 15", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1", "The account locks after 3 failed attempts.");
    const steps = [{ action: "Open the page", expected: "The page loads" }, { action: "Fail to sign in 3 times", expected: "The account locks after 5 attempts" }];
    const made = full(db, project.id, { steps });
    const b3 = check(review(db, made.id), "B3");
    assert.equal(b3.outcome, "flag");
    assert.equal(b3.heuristic, true);
    assert.match(b3.hint, /"5"/, "the hint quotes the value");
    assert.ok(!/"3"/.test(b3.hint), "3 is in the text, so it is not reported");
    // The expected 3 matches the text: met.
    const same = full(db, project.id, { key: "TC-26", steps: [{ action: "Open the page", expected: "The page loads" }, { action: "Fail to sign in", expected: "The account locks after 3 attempts" }] });
    assert.equal(check(review(db, same.id), "B3").outcome, "met");
    // "5" is a whole token: a text with 15 does not contain it.
    requirement(db, project.id, "FR-15", "The account locks after 15 failed attempts.");
    const fifteen = full(db, project.id, { key: "TC-27", requirementKeys: ["FR-15"], steps });
    assert.equal(check(review(db, fifteen.id), "B3").outcome, "flag");
    // A quoted message missing from the text is reported; whitespace differences are ignored.
    requirement(db, project.id, "FR-16", 'The page  shows\n"Account   locked" at once.');
    const quote = (text: string, key: string) => check(review(db, full(db, project.id, { key, requirementKeys: ["FR-16"], steps: [{ action: "Submit", expected: text }] }).id), "B3");
    assert.equal(quote('The message "Account locked" shows', "TC-28").outcome, "met");
    assert.equal(quote('The message "Try later" shows', "TC-29").outcome, "flag");
    // No value in any expected result: met.
    const plain = full(db, project.id, { key: "TC-30", requirementKeys: ["FR-16"], steps: [{ action: "Open the page", expected: "The page loads" }] });
    assert.equal(check(review(db, plain.id), "B3").outcome, "met");
  } finally {
    await close();
  }
});

test("AC13: a linked requirement without text is B3 not applicable 'requirement has no text'; no link says 'no requirement linked'", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1"); // body '' as before TB-058
    const made = createCase(db, project.id, { ...FULL, steps: [{ action: "Open", expected: "The account locks after 5 attempts" }] });
    const b3 = check(review(db, made.id), "B3");
    assert.deepEqual([b3.outcome, b3.hint], ["not-applicable", "requirement has no text"]);
    const unlinked = createCase(db, project.id, { ...FULL, key: "TC-31", requirementKeys: [] });
    const none = check(review(db, unlinked.id), "B3");
    assert.deepEqual([none.outcome, none.hint], ["not-applicable", "no requirement linked"]);
    // A requirement without text is ignored when another linked one has text (decision 10).
    requirement(db, project.id, "FR-2", "The account locks after 5 failed attempts.");
    const both = createCase(db, project.id, { ...FULL, key: "TC-32", requirementKeys: ["FR-1", "FR-2"], steps: [{ action: "Open", expected: "The account locks after 5 attempts" }] });
    assert.equal(check(review(db, both.id), "B3").outcome, "met");
  } finally {
    await close();
  }
});

// TB-058d (ADR 0051, decision 11) rewrote this: changes are recorded only for document requirements, so the n/a half stays for
// projects and requirements without documents and the not-met half is added for the document ones.
test("AC14: B2 is not applicable 'requirement changes not recorded' for a requirement without a document, even after a raw text change; the pure check marks changed or removed not met", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1", "Version one of the text.");
    const made = full(db, project.id);
    const first = check(review(db, made.id), "B2");
    assert.deepEqual([first.outcome, first.hint], ["not-applicable", "requirement changes not recorded"]);
    db.prepare("UPDATE requirements SET body = 'Version two of the text.' WHERE key = 'FR-1'").run();
    assert.equal(check(review(db, made.id), "B2").outcome, "not-applicable");
    // The pure check takes the loader's answer: true, "removed", false or null.
    const c = { ...getCase(db, made.id), steps: getCase(db, made.id).steps };
    const ctx = (changed: boolean | "removed" | null) => ({ requirementTexts: [normaliseText("Version two of the text.")], otherCaseKeys: new Set<string>(), similar: [], requirementChanged: changed, flow: null });
    const b2 = (changed: boolean | "removed" | null) => checkCase(c as never, ctx(changed) as never).find((item: Json) => item.id === "B2")!;
    assert.deepEqual([b2(true).outcome, b2(true).hint], ["not-met", "requirement changed since the case's last version"]);
    assert.deepEqual([b2("removed").outcome, b2("removed").hint], ["not-met", "requirement removed from its document"]);
    assert.equal(b2(false).outcome, "met");
    assert.equal(b2(null).outcome, "not-applicable");
  } finally {
    await close();
  }
});

test("AC14 (058d): for a document requirement B2 is met, then not met once the case is flagged, then not met 'removed' once the requirement is removed; the case review and the project review agree", async () => {
  const { db, project, close } = await setup();
  try {
    createDocument(db, project.id, { name: "frd.md", format: "md", sha256: "a".repeat(64), size: 10, prefix: "FRD", rows: [{ key: "FR-D", title: "Locked sign in", anchor: "§1", text: REQUIREMENT_TEXT }] });
    const row = db.prepare("SELECT id FROM requirements WHERE project_id = ? AND key = 'FR-D'").get(project.id) as { id: string };
    const made = full(db, project.id, { key: "TC-D", requirementKeys: ["FR-D"] });
    const both = (): Json[] => [check(review(db, made.id), "B2"), check(projectChecks(db, project.id).cases.find((item: Json) => item.key === "TC-D") as Json, "B2")];
    const seen = (outcome: string, hint?: string) => {
      for (const item of both()) {
        assert.equal(item.outcome, outcome, JSON.stringify(item));
        if (hint) assert.equal(item.hint, hint);
      }
    };
    seen("met");
    db.prepare("INSERT INTO case_review_flags (case_id, requirement_id, document_version, created_at) VALUES (?, ?, 2, ?)").run(made.id, row.id, new Date().toISOString());
    seen("not-met", "requirement changed since the case's last version");
    // Removal wins over a flag, and stays after the flag is cleared.
    db.prepare("UPDATE requirements SET removed_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
    seen("not-met", "requirement removed from its document");
    db.prepare("DELETE FROM case_review_flags WHERE case_id = ?").run(made.id);
    seen("not-met", "requirement removed from its document");
    // Restored and clear: current again.
    db.prepare("UPDATE requirements SET removed_at = NULL WHERE id = ?").run(row.id);
    seen("met");
  } finally {
    await close();
  }
});

test("AC14 (058d): a case linked only to requirements without a document keeps B2 not applicable in a project that has documents; one linked to both kinds follows the document one", async () => {
  const { db, project, close } = await setup();
  try {
    createDocument(db, project.id, { name: "frd.md", format: "md", sha256: "b".repeat(64), size: 10, prefix: "FRD", rows: [{ key: "FR-D", title: "Locked sign in", anchor: "§1", text: REQUIREMENT_TEXT }] });
    const row = db.prepare("SELECT id FROM requirements WHERE project_id = ? AND key = 'FR-D'").get(project.id) as { id: string };
    requirement(db, project.id, "FR-X", "A requirement typed in by hand.");
    const plain = full(db, project.id, { key: "TC-X", requirementKeys: ["FR-X"] });
    const mixed = full(db, project.id, { key: "TC-M", requirementKeys: ["FR-X", "FR-D"] });
    db.prepare("INSERT INTO case_review_flags (case_id, requirement_id, document_version, created_at) VALUES (?, ?, 2, ?)").run(mixed.id, row.id, new Date().toISOString());
    const x = check(review(db, plain.id), "B2");
    assert.deepEqual([x.outcome, x.hint], ["not-applicable", "requirement changes not recorded"]);
    assert.equal(check(review(db, mixed.id), "B2").outcome, "not-met");
    assert.equal(check(projectChecks(db, project.id).cases.find((item: Json) => item.key === "TC-X") as Json, "B2").outcome, "not-applicable");
  } finally {
    await close();
  }
});

test("AC15: 8 applicable checks of which 6 are met score 75; a flag counts as not met; not applicable is left out; nothing applicable is null", () => {
  const make = (outcomes: string[]) => CHECKS.slice(0, outcomes.length).map((entry, index) => ({ ...entry, outcome: outcomes[index], heuristic: outcomes[index] === "flag", label: null, hint: "x", steps: [] }));
  const met6of8 = make(["met", "met", "met", "met", "met", "met", "not-met", "not-met"]);
  assert.equal(caseScore(met6of8 as never), 75);
  assert.equal(caseScore(make(["met", "met", "met", "met", "met", "met", "flag", "not-met", "not-applicable", "not-applicable", "not-applicable"]) as never), 75);
  assert.equal(caseScore(make(["met", "met", "met", "met", "met", "not-met", "not-applicable"]) as never), 83, "5 of 6 rounds to 83");
  assert.equal(caseScore(make(["met", "not-applicable"]) as never), 100);
  assert.equal(caseScore(make(["flag", "not-met"]) as never), 0);
  assert.equal(caseScore(make(["not-applicable", "not-applicable"]) as never), null);
  assert.equal(caseVerdict(make(["met", "not-met"]) as never), "Blocked", "S2, the second check, is a blocker");
  assert.equal(caseVerdict(make(["not-met", "met"]) as never), "Clear", "S1 is a minor check");
});

test("AC15: the score of a reviewed case is met over met + not met + flag, whole percent, on the result", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1", REQUIREMENT_TEXT);
    const made = full(db, project.id, { postconditions: [], testData: [] }); // S4 and S5 not met
    const result = review(db, made.id);
    const { met, notMet, flag } = result.counts;
    assert.equal(result.score, Math.round((100 * met) / (met + notMet + flag)));
    assert.equal(notMet, 2);
    assert.equal(result.counts.notApplicable, result.checks.filter((item: Json) => item.outcome === "not-applicable").length);
    assert.equal(met + notMet + flag + result.counts.notApplicable, result.checks.length);
  } finally {
    await close();
  }
});

test("AC16: the same case version and requirement text give identical results, and no network connection or model call is made", async () => {
  const { db, project, close } = await setup();
  const originals = { fetch: globalThis.fetch, connect: net.Socket.prototype.connect, request: http.request, get: http.get };
  const attempts: string[] = [];
  const guard = (name: string) => () => {
    attempts.push(name);
    throw new Error("network guard: " + name);
  };
  try {
    requirement(db, project.id, "FR-1", REQUIREMENT_TEXT);
    const made = full(db, project.id);
    full(db, project.id, { key: "TC-40", title: "Another case on the same requirement" });
    globalThis.fetch = guard("fetch") as never;
    net.Socket.prototype.connect = guard("net.connect") as never;
    http.request = guard("http.request") as never;
    http.get = guard("http.get") as never;
    const one = [review(db, made.id), projectChecks(db, project.id, {} as never)];
    const two = [review(db, made.id), projectChecks(db, project.id, {} as never)];
    assert.deepEqual(one, two);
    assert.deepEqual(attempts, []);
  } finally {
    Object.assign(globalThis, { fetch: originals.fetch });
    net.Socket.prototype.connect = originals.connect;
    http.request = originals.request;
    http.get = originals.get;
    await close();
  }
});

test("AC17: a review leaves version, updatedAt, versions, audit entries and every row untouched", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1", REQUIREMENT_TEXT);
    const made = full(db, project.id);
    updateCase(db, made.id, { title: "Locked user cannot sign in at all" });
    const before = {
      kase: getCase(db, made.id),
      versions: db.prepare("SELECT COUNT(*) AS n FROM case_versions").get() as Json,
      audits: db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as Json,
      changes: (db.prepare("SELECT total_changes() AS n").get() as Json).n,
    };
    review(db, made.id);
    review(db, made.id, "business");
    projectChecks(db, project.id, {} as never);
    projectChecks(db, project.id, { folder: "", requirement: "FR-1" } as never);
    const kase = getCase(db, made.id);
    assert.deepEqual([kase.version, kase.updatedAt], [before.kase.version, before.kase.updatedAt]);
    assert.equal(kase.version, 2);
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM case_versions").get(), before.versions);
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get(), before.audits);
    // Nothing at all was written: the connection counts no extra row change.
    assert.equal((db.prepare("SELECT total_changes() AS n").get() as Json).n, before.changes);
  } finally {
    await close();
  }
});

test("AC18: a deprecated case answers skipped 'deprecated' with no score, no verdict and no checks", async () => {
  const { db, project, close } = await setup();
  try {
    const made = full(db, project.id, { status: "deprecated" });
    const result = review(db, made.id);
    assert.deepEqual([result.skipped, result.score, result.verdict, result.checks], ["deprecated", null, null, []]);
    assert.equal(result.status, "deprecated");
  } finally {
    await close();
  }
});

test("AC19: a case created before TB-050 (defaults only) is reviewed without error; empty fields count as not met", async () => {
  const { db, project, close } = await setup();
  try {
    // A row as the migrations before template v2 wrote it: only the legacy columns, the rest take their defaults.
    db.prepare("INSERT INTO cases (id, project_id, key, title, steps, created_at, updated_at) VALUES ('legacy-1', ?, 'OLD-1', 'Old case', '[{\"action\":\"Open\",\"expected\":\"It loads\"}]', ?, ?)").run(project.id, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    const result = review(db, "legacy-1");
    assert.equal(result.skipped, null);
    const state = outcomes(result);
    assert.equal(state.S1, "not-met", "title is short and the objective is empty");
    assert.equal(state.S4, "not-met");
    assert.equal(state.S5, "not-met");
    assert.equal(state.B1, "not-met");
    assert.equal(state.S2, "met");
    assert.equal(result.verdict, "Blocked");
    assert.ok(Number.isInteger(result.score));
    // Same through createCase with only today's fields.
    const made = createCase(db, project.id, { key: "OLD-2", title: "Old case two", steps: [{ action: "Open", expected: "It loads" }] });
    assert.equal(check(review(db, made.id), "S5").outcome, "not-met");
  } finally {
    await close();
  }
});

test("AC20: group=business returns only B checks; score, verdict and group scores still cover every check; an unknown group is 400 invalid on group", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1", REQUIREMENT_TEXT);
    const made = full(db, project.id, { postconditions: [] });
    const all = review(db, made.id);
    const sizes: Record<string, number> = { structure: 7, business: 3, flow: 4, coverage: 1, automation: 1 };
    for (const [group, size] of Object.entries(sizes)) {
      const filtered = review(db, made.id, group);
      assert.equal(filtered.checks.length, size, group);
      assert.ok(filtered.checks.every((item: Json) => item.group === group), group);
      assert.deepEqual([filtered.score, filtered.verdict, filtered.groupScores], [all.score, all.verdict, all.groupScores], group);
    }
    assert.deepEqual(review(db, made.id, "business").checks.map((item: Json) => item.id), ["B1", "B2", "B3"]);
    assert.deepEqual(refusal(() => review(db, made.id, "nonsense")), ["group", "invalid"]);
    assert.deepEqual(refusal(() => projectChecks(db, project.id, { group: "nonsense" } as never)), ["group", "invalid"]);
    for (const reply of (projectChecks(db, project.id, { group: "flow" } as never) as Json).cases) assert.ok(reply.checks.every((item: Json) => item.group === "flow"));
  } finally {
    await close();
  }
});

test("F1-F4 are not applicable 'no flow linked' for a case without a flow link; the score ignores them", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1", REQUIREMENT_TEXT);
    const result = review(db, full(db, project.id).id);
    for (const id of ["F1", "F2", "F3", "F4"]) assert.deepEqual([check(result, id).outcome, check(result, id).hint], ["not-applicable", "no flow linked"], id);
    assert.equal(result.groupScores.flow, null);
    assert.equal(result.score, 100);
  } finally {
    await close();
  }
});

test("A1: n/a 'not an automation case' for a manual case; for an automation candidate met when S2, S3, S4, S6, S7 are met, else not met listing the failing ids", async () => {
  const { db, project, close } = await setup();
  try {
    const manual = review(db, full(db, project.id).id);
    assert.deepEqual([check(manual, "A1").outcome, check(manual, "A1").hint], ["not-applicable", "not an automation case"]);
    const good = full(db, project.id, { key: "TC-50", executionType: "automation_candidate" });
    assert.equal(check(review(db, good.id), "A1").outcome, "met");
    const bad = full(db, project.id, {
      key: "TC-51",
      executionType: "automation_candidate",
      steps: [{ action: "Open the menu. Click Save", expected: "Works correctly" }],
    });
    const a1 = check(review(db, bad.id), "A1");
    assert.equal(a1.outcome, "not-met");
    assert.equal(a1.hint, "not met: S3, S7");
    assert.equal(check(review(db, full(db, project.id, { key: "TC-52", executionType: "automation_candidate", testData: [] }).id), "A1").hint, "not met: S4");
  } finally {
    await close();
  }
});

test("C3: a case with title and step text at least 0.8 similar to another case of a shared requirement is not met naming the other; other requirements and deprecated cases are ignored", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1");
    requirement(db, project.id, "FR-2");
    const first = full(db, project.id, { key: "TC-60" });
    const twin = full(db, project.id, { key: "TC-61" });
    const c3 = check(review(db, twin.id), "C3");
    assert.equal(c3.outcome, "not-met");
    assert.match(c3.hint, /^similar to TC-60 \(\d+%\)$/);
    assert.equal(check(review(db, first.id), "C3").outcome, "not-met");
    // Another requirement: not compared.
    const apart = full(db, project.id, { key: "TC-62", requirementKeys: ["FR-2"] });
    assert.equal(check(review(db, apart.id), "C3").outcome, "met");
    // A different case on the same requirement is not a duplicate.
    const other = full(db, project.id, { key: "TC-63", title: "Report export lists every closed cycle", steps: [{ action: "Open the report", expected: "Every closed cycle is listed" }] });
    assert.equal(check(review(db, other.id), "C3").outcome, "met");
    // A deprecated twin does not count.
    full(db, project.id, { key: "TC-64", requirementKeys: ["FR-2"], status: "deprecated" });
    assert.equal(check(review(db, apart.id), "C3").outcome, "met");
    const none = createCase(db, project.id, { ...FULL, key: "TC-65", requirementKeys: [] });
    assert.deepEqual([check(review(db, none.id), "C3").outcome, check(review(db, none.id), "C3").hint], ["not-applicable", "no requirement linked"]);
  } finally {
    await close();
  }
});

test("similarity: identical text 1, disjoint text 0, one-word text uses the word, the threshold is 0.8; similarityText normalises case and punctuation", () => {
  assert.equal(DUPLICATE_AT, 0.8);
  assert.deepEqual([...bigrams("a b c")].sort(), ["a b", "b c"]);
  assert.deepEqual([...bigrams("word")], ["word"]);
  assert.equal(similarity(bigrams("open the page now"), bigrams("open the page now")), 1);
  assert.equal(similarity(bigrams("open the page"), bigrams("close that tab")), 0);
  const some = similarity(bigrams("open the page and click save"), bigrams("open the page and click cancel"));
  assert.ok(some > 0 && some < 1, String(some));
  const text = similarityText({ title: "Sign-In, OK!", steps: [{ action: "Open  the PAGE", expected: "It loads." }] });
  assert.equal(text, text.toLowerCase());
  assert.ok(!/[^\p{L}\p{N} ]/u.test(text), JSON.stringify(text));
  assert.ok(!/ {2}/.test(text), "whitespace collapsed");
  assert.ok(text.includes("sign in") && text.includes("open the page") && text.includes("it loads"));
});

test("secretLike: credential assignments and token formats are recognised; ordinary words are not", () => {
  for (const value of [
    "password=Hunter2!x",
    "api_key: abcdef123456",
    "token = abc123def456",
    "ghp_" + "a1B2c3D4e5".repeat(4).slice(0, 36),
    ["glpat", "a1B2c3D4e5F6g7H8i9J0"].join("-"),
    "AKIA" + "ABCDEFGHIJKLMNOP",
    "xoxb-12345678-abcdefgh",
    "sk-" + "a1B2c3D4e5F6g7H8i9J0",
    "Bearer abcdefghijklmnop1234",
    ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlMTIzNDU",
  ])
    assert.equal(secretLike(value), true, value);
  for (const value of ["locked.user", "The password field is masked", "Sign in with a valid user name", "user: locked.user", "Open the sign-in page"])
    assert.equal(secretLike(value), false, value);
});

test("projectChecks: filters by folder and requirement, orders by folder then key, and marks deprecated cases skipped", async () => {
  const { db, project, close } = await setup();
  try {
    requirement(db, project.id, "FR-1");
    requirement(db, project.id, "FR-3");
    full(db, project.id, { key: "TC-72", folder: "B" });
    full(db, project.id, { key: "TC-71", folder: "B", title: "Locked user sees a refusal message" });
    full(db, project.id, { key: "TC-73", folder: "A", requirementKeys: ["FR-3"], title: "Unlock by an administrator works" });
    full(db, project.id, { key: "TC-74", folder: "B", status: "deprecated" });
    const keys = (filters: Json) => (projectChecks(db, project.id, filters) as Json).cases.map((item: Json) => item.key);
    assert.deepEqual(keys({}), ["TC-73", "TC-71", "TC-72", "TC-74"]);
    assert.deepEqual(keys({ folder: "B" }), ["TC-71", "TC-72", "TC-74"]);
    assert.deepEqual(keys({ requirement: "FR-3" }), ["TC-73"]);
    const list = (projectChecks(db, project.id, { folder: "B" } as never) as Json).cases;
    const dead = list.find((item: Json) => item.key === "TC-74");
    assert.deepEqual([dead.skipped, dead.score, dead.checks], ["deprecated", null, []]);
    assert.deepEqual(keys({ folder: "Nowhere" }), []);
  } finally {
    await close();
  }
});
