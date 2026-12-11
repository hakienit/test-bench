import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type CheckCase, type CheckContext, caseScore, indexRequirement, caseVerdict, CHECKS, checkCase, groupScores, GROUPS, NO_CONTEXT, normaliseText, secretLike } from "./case-checks.ts";
import { type Db, transaction, caseChecks, createCase, createProject, createRequirement, getCase, listAudit, NotFoundError, openDb, prepareDataDir, projectChecks } from "./index.ts";
import { bigrams, caseBigrams, couldMatch, DUPLICATE_AT, similarity, similarityText } from "./case-similarity.ts";

// Process CPU time in ms: timing bounds measure the work done, not how busy the machine is.
const cpuMs = () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };

const good: CheckCase = {
  key: "TC-1",
  status: "ready",
  version: 1,
  executionType: "manual",
  title: "Locked account shows a message",
  objective: "An account locks after repeated failures",
  preconditions: ["A registered user"],
  postconditions: ["Unlock the account"],
  testData: ["user alice"],
  steps: [{ action: "Sign in with a wrong password", expected: 'The message "Account locked" is shown' }],
  requirementKeys: ["FR-1"],
  riskKeys: [],
};
const run = (patch: Partial<CheckCase>, ctx: Partial<CheckContext> = {}) => {
  const results = checkCase({ ...good, ...patch }, { ...NO_CONTEXT, ...ctx });
  return Object.fromEntries(results.map((item) => [item.id, item]));
};

test("the catalogue has 16 case checks in five groups, in order, and checkCase returns each once", () => {
  assert.equal(CHECKS.length, 16);
  assert.deepEqual([...new Set(CHECKS.map((item) => item.group))], [...GROUPS]);
  assert.deepEqual(checkCase(good).map((item) => item.id), CHECKS.map((item) => item.id));
});

test("a complete case meets every structure and business 1 check; a met hint is the title", () => {
  const result = run({}, { requirementTexts: [normaliseText('The message "Account locked" is shown')] });
  for (const id of ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "B1", "B3"]) assert.equal(result[id]!.outcome, "met", id);
  assert.equal(result.S2!.hint, result.S2!.title);
  assert.equal(result.F1!.outcome, "not-applicable");
  assert.equal(result.F1!.hint, "no flow linked");
});

test("S1: empty title or objective is not met; short title and a joining 'and' are flags; 'and' inside a word is not", () => {
  assert.equal(run({ objective: "" }).S1!.outcome, "not-met");
  assert.equal(run({ title: "" }).S1!.hint, "title or objective is empty");
  assert.equal(run({ title: "Login" }).S1!.outcome, "flag");
  assert.equal(run({ title: "Login" }).S1!.hint, "title is under 10 characters");
  assert.equal(run({ title: "Check login and logout" }).S1!.hint, 'title joins two objectives with "and"');
  assert.equal(run({ title: "Check login and logout" }).S1!.heuristic, true);
  assert.equal(run({ title: "Sandbox opens in a new tab" }).S1!.outcome, "met");
  assert.equal(run({ title: "Standard users land on the board" }).S1!.outcome, "met");
});

test("S2: no steps and empty parts are not met and name the steps", () => {
  assert.equal(run({ steps: [] }).S2!.hint, "no steps");
  const result = run({ steps: [{ action: "a", expected: "b" }, { action: "", expected: "b" }, { action: "a", expected: " " }] });
  assert.equal(result.S2!.outcome, "not-met");
  assert.equal(result.S2!.hint, "steps 2, 3: action or expected result empty");
  assert.deepEqual(result.S2!.steps, [2, 3]);
});

test("S3: a vague phrase alone is a flag; with four more words it is not", () => {
  assert.equal(run({ steps: [{ action: "a", expected: "Works correctly" }] }).S3!.outcome, "flag");
  assert.equal(run({ steps: [{ action: "a", expected: "Upload rejected improperly" }] }).S3!.outcome, "met");
  const result = run({ steps: [{ action: "a", expected: "ok" }, { action: "b", expected: "The page loads successfully" }] });
  assert.equal(result.S3!.outcome, "flag");
  assert.equal(result.S3!.hint, "steps 2: expected result is not observable");
  assert.equal(run({ steps: [{ action: "a", expected: "The dashboard shows 3 open items as expected" }] }).S3!.outcome, "met");
  assert.equal(run({ steps: [{ action: "a", expected: "PROPERLY" }] }).S3!.outcome, "flag");
});

test("S4: no data is not met; a credential is a secret-like flag that never echoes the value", () => {
  assert.equal(run({ testData: [] }).S4!.outcome, "not-met");
  assert.equal(run({ testData: [], steps: [{ action: "a", expected: "b", data: "x" }] }).S4!.outcome, "met");
  const result = run({ testData: ["user alice", "password=Hunter2!x"], steps: [{ action: "a", expected: "b", data: "glpat-abcdef1234567890" }] });
  assert.equal(result.S4!.outcome, "flag");
  assert.equal(result.S4!.label, "secret-like");
  assert.equal(result.S4!.hint, "test data line 2 looks like a credential; step 1 data looks like a credential");
  assert.deepEqual(result.S4!.steps, [1]);
  assert.doesNotMatch(JSON.stringify(result), /Hunter2|glpat-abcdef/);
});

test("S5: names which side is empty", () => {
  assert.equal(run({ preconditions: [] }).S5!.hint, "preconditions empty");
  assert.equal(run({ postconditions: [""] }).S5!.hint, "postconditions empty");
  assert.equal(run({ preconditions: [], postconditions: [] }).S5!.hint, "preconditions and postconditions empty");
});

test("S6: a whole-word key of another case is a flag; own key, requirement keys and key look-alikes are not", () => {
  const ctx = { otherCaseKeys: new Set(["TC-1", "TC-12", "LOGIN01"]) };
  const flagged = run({ preconditions: ["Run after TC-12."] }, ctx).S6!;
  assert.equal(flagged.outcome, "flag");
  assert.equal(flagged.hint, "names case TC-12");
  assert.equal(run({ steps: [{ action: "Do LOGIN01 first", expected: "ok" }] }, ctx).S6!.outcome, "flag");
  assert.equal(run({ preconditions: ["TC-123 and ETC-12"] }, ctx).S6!.outcome, "met");
  assert.equal(run({ preconditions: ["See FR-012 and TC-1"] }, ctx).S6!.outcome, "met");
});

test("S7: more than one sentence, selectors and coordinates are flags; '1.5', URLs and plain labels are not", () => {
  const flagged = (action: string, expected = "ok") => run({ steps: [{ action, expected }] }).S7!;
  assert.equal(flagged("Click Save. Then close the dialog").outcome, "flag");
  assert.equal(flagged("Click Save. Then close the dialog").hint, "steps 1: more than one sentence");
  assert.equal(flagged("Set the rate to 1.5 and press Save").outcome, "met");
  assert.equal(flagged("Open https://example.com/login").outcome, "met");
  assert.equal(flagged("Click //div[@id='x']").hint, "steps 1: selector or coordinate text");
  assert.equal(flagged("Click css=.btn").outcome, "flag");
  assert.equal(flagged("Click #save > span").outcome, "flag");
  assert.equal(flagged("Click at x=10, y=20").outcome, "flag");
  assert.equal(flagged("Click at (120, 340)").outcome, "flag");
  assert.equal(flagged("Click Save", "Element [@role] is shown").outcome, "flag");
  assert.equal(flagged("Click the Save button").outcome, "met");
});

test("B1 and B2: unlinked is not met and B2 not applicable; linked without recorded changes is not applicable", () => {
  const unlinked = run({ requirementKeys: [], riskKeys: [] });
  assert.equal(unlinked.B1!.outcome, "not-met");
  assert.equal(unlinked.B1!.hint, "no requirement or risk linked");
  assert.equal(unlinked.B2!.hint, "no requirement linked");
  assert.equal(run({ riskKeys: ["R-1"], requirementKeys: [] }).B1!.outcome, "met");
  assert.equal(run({}).B2!.hint, "requirement changes not recorded");
  assert.equal(run({}, { requirementChanged: true }).B2!.outcome, "not-met");
  assert.equal(run({}, { requirementChanged: false }).B2!.outcome, "met");
  // TB-058d: a removed requirement is not met with its own hint, the changed hint stays for a flag.
  assert.deepEqual([run({}, { requirementChanged: "removed" }).B2!.outcome, run({}, { requirementChanged: "removed" }).B2!.hint], ["not-met", "requirement removed from its document"]);
  assert.equal(run({}, { requirementChanged: true }).B2!.hint, "requirement changed since the case's last version");
});

test("B3: a value missing from the text is a flag naming value and step; '5' is not found in '15'", () => {
  const text = [normaliseText("The   account locks after 3 failed attempts and shows 15 minutes")];
  const lock = { action: "a", expected: "Account locks after 5 attempts" };
  const result = run({ steps: [{ action: "a", expected: "ok" }, { action: "a", expected: "ok" }, lock] }, { requirementTexts: text });
  assert.equal(result.B3!.outcome, "flag");
  assert.equal(result.B3!.hint, 'not in the requirement text: "5" (step 3)');
  assert.deepEqual(result.B3!.steps, [3]);
  assert.equal(run({ steps: [{ action: "a", expected: "Locks after 3 attempts" }] }, { requirementTexts: text }).B3!.outcome, "met");
  assert.equal(run({ steps: [{ action: "a", expected: "Waits 1 minute" }] }, { requirementTexts: [normaliseText("wait 15 minutes, rate 1.5")] }).B3!.outcome, "flag");
  assert.equal(run({ steps: [{ action: "a", expected: "Rate is 1.5" }] }, { requirementTexts: [normaliseText("rate 1.5.")] }).B3!.outcome, "met");
  assert.equal(run({ steps: [{ action: "a", expected: "Rate is 5" }] }, { requirementTexts: [normaliseText("rate 1.5")] }).B3!.outcome, "flag");
});

test("B3: quoted strings match case- and whitespace-insensitively; apostrophes are not quotes; no values is met", () => {
  const texts = [normaliseText("Shows ACCOUNT\n locked")];
  const one = (expected: string, requirementTexts = texts) => run({ steps: [{ action: "a", expected }] }, { requirementTexts }).B3!;
  assert.equal(one('Shows "account locked"').outcome, "met");
  assert.equal(one("Shows “Account unlocked”").hint, 'not in the requirement text: "Account unlocked" (step 1)');
  assert.equal(one("The user's name isn't shown").outcome, "met");
  assert.equal(one("Shows 'Locked out'").outcome, "flag");
  assert.equal(one("Nothing to compare").outcome, "met");
});

test("B3: at most 5 values, a secret-like value is masked, n/a without a requirement or without text", () => {
  const steps = [{ action: "a", expected: "Values 11 12 13 14 15 16 17" }];
  const many = run({ steps }, { requirementTexts: ["nothing"] }).B3!;
  assert.equal((many.hint.match(/\(step 1\)/g) ?? []).length, 5);
  const masked = run({ steps: [{ action: "a", expected: 'Shows "password=Hunter2!x"' }] }, { requirementTexts: ["nothing"] }).B3!;
  assert.equal(masked.hint, "not in the requirement text: [secret-like value] (step 1)");
  assert.doesNotMatch(JSON.stringify(masked), /Hunter2/);
  assert.equal(run({}, { requirementTexts: null }).B3!.hint, "no requirement linked");
  assert.equal(run({}, { requirementTexts: [] }).B3!.hint, "requirement has no text");
});

test("C3: similarity of 0.8 or more with another case is not met and names the closest; below is met; no link is n/a", () => {
  const other = caseBigrams(good);
  const result = run({}, { similar: [{ key: "TC-1", bigrams: other }, { key: "TC-14", bigrams: other }] });
  assert.equal(result.C3!.outcome, "not-met");
  assert.equal(result.C3!.hint, "similar to TC-14 (100%)");
  assert.equal(run({}, { similar: [{ key: "TC-9", bigrams: bigrams("something else entirely here") }] }).C3!.outcome, "met");
  assert.equal(run({ requirementKeys: [] }, { similar: [{ key: "TC-14", bigrams: other }] }).C3!.hint, "no requirement linked");
});

test("A1: n/a for a manual case; for an automation case met only when S2 S3 S4 S6 S7 are met", () => {
  assert.equal(run({}).A1!.hint, "not an automation case");
  assert.equal(run({ executionType: "automated" }).A1!.outcome, "met");
  const result = run({ executionType: "automation_candidate", steps: [{ action: "Click Save. Then close", expected: "Works correctly" }] });
  assert.equal(result.A1!.outcome, "not-met");
  assert.equal(result.A1!.hint, "not met: S3, S7");
});

test("score is the whole percent of met over counted checks; a flag counts as not met; n/a is left out", () => {
  const results = checkCase(good);
  const counted = results.filter((item) => item.outcome !== "not-applicable");
  assert.equal(caseScore(results), Math.round((100 * counted.filter((item) => item.outcome === "met").length) / counted.length));
  const eight = results.slice(0, 8).map((item, index) => ({ ...item, outcome: index < 6 ? ("met" as const) : index === 6 ? ("flag" as const) : ("not-met" as const) }));
  assert.equal(caseScore(eight), 75);
  assert.equal(caseScore(results.map((item) => ({ ...item, outcome: "not-applicable" as const }))), null);
  assert.equal(groupScores(results).flow, null);
});

test("verdict is Blocked only when a blocker is not met", () => {
  assert.equal(caseVerdict(checkCase(good)), "Clear");
  assert.equal(caseVerdict(checkCase({ ...good, requirementKeys: [] })), "Blocked");
  assert.equal(caseVerdict(checkCase({ ...good, steps: [] })), "Blocked");
  assert.equal(caseVerdict(checkCase({ ...good, title: "x" })), "Clear");
});

test("a case from before TB-050 (all defaults) gives results, never an error", () => {
  const empty = checkCase({ ...good, title: "T", objective: "", preconditions: [], postconditions: [], testData: [], steps: [], requirementKeys: [], riskKeys: [] });
  assert.equal(empty.length, 16);
  assert.equal(empty.find((item) => item.id === "S5")!.outcome, "not-met");
  assert.ok(empty.every((item) => item.hint.length > 0 && item.heuristic === (item.outcome === "flag")));
});

test("secretLike: credentials and token shapes yes, plain data no", () => {
  for (const value of [
    "password=Hunter2!x",
    "API_KEY: abc123",
    "api-key = abc",
    "token: xyz",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij",
    ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_"),
    "github_pat_11ABCDEFG0abcdefgh",
    "glpat-abcdef1234567890",
    ["AKIA", "ABCDEFGHIJKLMNOP"].join(""),
    "xoxb-1234567890-abcdef",
    "sk-abcdefghijklmnopqrstuvwxyz",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
    ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "),
  ])
    assert.equal(secretLike(value), true, value);
  for (const value of ["user alice", "the password field is empty", "token expires in 5 minutes", "sk-short", "Bearer", "passport: valid", "spinner: visible", "bypass: yes", "Basic authentication", "tokens: 5", "Basic info"]) assert.equal(secretLike(value), false, value);
  for (const value of ["api key: abc", "passcode=1234", "pass: x", "PIN: 1234", "client_secret=abc", "private key: abc", "X-Api-Key: abc", "Authorization: Basic dXNlcjpwYXNzd29yZA==", "Authorization: Basic YWxhZGRpbjpvcGVuc2VzYW1l"]) assert.equal(secretLike(value), true, value);
});

test("similarity: Dice of word bigrams; identical 1, disjoint 0, one-word text uses the word, empty 0", () => {
  const a = bigrams(similarityText({ title: "Login with a valid user", steps: [{ action: "Open the page", expected: "Form is shown" }] }));
  assert.equal(similarity(a, a), 1);
  assert.equal(similarity(a, bigrams("completely different words here now")), 0);
  assert.deepEqual([...bigrams("login")], ["login"]);
  assert.equal(similarity(bigrams("login"), bigrams("login")), 1);
  assert.equal(similarity(bigrams(""), bigrams("")), 0);
  assert.equal(similarityText({ title: "A-B, C!", steps: [{ action: "X  Y", expected: "Z" }] }), "a b c x y z");
  // a b c d vs a b c e: bigrams {ab, bc, cd} vs {ab, bc, ce}: 2 * 2 / 6
  assert.ok(Math.abs(similarity(bigrams("a b c d"), bigrams("a b c e")) - 2 / 3) < 1e-9);
  assert.equal(DUPLICATE_AT, 0.8);
});

// The loader: one pass over the scope, reads only.
async function withDb(work: (db: Db, projectId: string) => void) {
  const base = await mkdtemp(join(tmpdir(), "tb-case-review-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    work(db, createProject(db, { name: "Review" }).id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}
const input = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  title: "Locked account shows a message " + key,
  objective: "An account locks",
  preconditions: ["A user"],
  postconditions: ["Unlock"],
  testData: ["user alice"],
  steps: [{ action: "Sign in with a wrong password", expected: "Account locks after 5 attempts" }],
  requirementKeys: ["FR-1"],
  ...extra,
});

test("caseChecks loads requirement text, keys and duplicates; deprecated is skipped; it writes nothing", async () => {
  await withDb((db, projectId) => {
    createRequirement(db, projectId, { key: "FR-1", title: "Lock" });
    db.prepare("UPDATE requirements SET body = ? WHERE key = 'FR-1'").run("The account locks after 3 attempts.");
    const one = createCase(db, projectId, input("TC-1", { preconditions: ["After TC-2"] }));
    createCase(db, projectId, input("TC-2"));
    const old = createCase(db, projectId, input("TC-3", { status: "deprecated" }));
    const before = JSON.stringify([listAudit(db, 100), getCase(db, one.id), db.prepare("SELECT count(*) AS n FROM case_versions").get()]);

    const result = caseChecks(db, one.id);
    const by = Object.fromEntries(result.checks.map((item) => [item.id, item]));
    assert.equal(result.checks.length, 16);
    assert.equal(by.B3!.hint, 'not in the requirement text: "5" (step 1)');
    assert.equal(by.S6!.hint, "names case TC-2");
    assert.match(by.C3!.hint, /^similar to TC-2 \(\d+%\)$/);
    assert.deepEqual(caseChecks(db, one.id), result);
    assert.deepEqual(caseChecks(db, one.id, { group: "business" }).checks.map((item) => item.group), ["business", "business", "business"]);
    assert.equal(caseChecks(db, one.id, { group: "business" }).score, result.score);
    assert.throws(() => caseChecks(db, one.id, { group: "nope" }), { field: "group", code: "invalid" });

    const skipped = caseChecks(db, old.id);
    assert.deepEqual([skipped.skipped, skipped.score, skipped.verdict, skipped.checks], ["deprecated", null, null, []]);
    assert.throws(() => caseChecks(db, "0".repeat(36)), NotFoundError);
    assert.equal(JSON.stringify([listAudit(db, 100), getCase(db, one.id), db.prepare("SELECT count(*) AS n FROM case_versions").get()]), before);
  });
});

test("a requirement without text is not applicable; projectChecks filters by folder and requirement", async () => {
  await withDb((db, projectId) => {
    createRequirement(db, projectId, { key: "FR-1", title: "Lock" });
    createRequirement(db, projectId, { key: "FR-2", title: "Other" });
    createCase(db, projectId, input("TC-1", { folder: "a" }));
    createCase(db, projectId, input("TC-2", { folder: "b", requirementKeys: ["FR-2"] }));
    createCase(db, projectId, input("TC-3", { folder: "b", requirementKeys: [] }));
    const keys = (options: Parameters<typeof projectChecks>[2]) => projectChecks(db, projectId, options).cases.map((item) => item.key);
    assert.deepEqual(keys({}), ["TC-1", "TC-2", "TC-3"]);
    assert.deepEqual(keys({ folder: "b" }), ["TC-2", "TC-3"]);
    assert.deepEqual(keys({ requirement: "FR-2" }), ["TC-2"]);
    assert.deepEqual(keys({ folder: "a", requirement: "FR-2" }), []);
    const [first] = projectChecks(db, projectId, { folder: "a" }).cases;
    assert.equal(first!.checks.find((item) => item.id === "B3")!.hint, "requirement has no text");
    assert.throws(() => projectChecks(db, projectId, { group: "x" }), { field: "group" });
    assert.throws(() => projectChecks(db, "0".repeat(36)), NotFoundError);
  });
});

async function reviewLongRequirements(count: number, boundMs?: number) {
  await withDb((db, projectId) => {
    for (const key of ["FR-1", "FR-2", "FR-3"]) {
      createRequirement(db, projectId, { key, title: key });
      db.prepare("UPDATE requirements SET body = ? WHERE key = ?").run(("The account locks after 3 attempts and shows 15 minutes. " + key + " ").repeat(350), key);
    }
    for (let index = 0; index < count; index++) createCase(db, projectId, input("TC-" + index, { folder: "big", title: "Case number " + index + " locks the account", requirementKeys: ["FR-1", "FR-2", "FR-3"] }));
    const start = cpuMs();
    const { cases } = projectChecks(db, projectId, { folder: "big" });
    const took = cpuMs() - start;
    assert.equal(cases.length, count);
    if (boundMs !== undefined) assert.ok(took < boundMs, `took ${Math.round(took)} ms`);
  });
}

test("20 cases with 3 requirements of 20,000 characters review and return one result per case", () => reviewLongRequirements(20));

test("PERF: 500 cases with 3 requirements of 20,000 characters review in under 2 seconds", () => reviewLongRequirements(500, 2000));

test("B3 masks a quoted value that follows a secret's name, not only a value that looks secret on its own", () => {
  const hint = (expected: string) => run({ steps: [{ action: "a", expected }] }, { requirementTexts: ["nothing"] }).B3!.hint;
  for (const expected of ['Login with password "Hunter2!"', 'The PIN is "Hunter2!"', "The token “Hunter2!” is shown", 'Shows api key: "Hunter2!"', "Enter PIN 7731 now"]) {
    assert.doesNotMatch(hint(expected), /Hunter2|7731/, expected);
    assert.match(hint(expected), /\[secret-like value\]/, expected);
  }
  assert.equal(hint('Shows "Hunter2!" after the password page'), 'not in the requirement text: "Hunter2!" (step 1)');
  assert.equal(hint('Shows the passport "Visa" page'), 'not in the requirement text: "Visa" (step 1)');
});

test("B3 stays fast on a 100,000-digit requirement and 100 steps of numbers; the hint still names five values", () => {
  const digits = [normaliseText("7".repeat(100_000))];
  const steps = Array.from({ length: 100 }, (_, index) => ({ action: "a", expected: Array.from({ length: 20 }, () => "1").join(" ") + ` ${index}` }));
  const start = cpuMs();
  const result = run({ steps }, { requirementTexts: digits }).B3!;
  const took = cpuMs() - start;
  assert.equal(result.outcome, "flag");
  assert.equal((result.hint.match(/\(step /g) ?? []).length, 5);
  assert.ok(took < 500, `took ${Math.round(took)} ms`);
  // All values found: still bounded, and the lookups are per distinct value.
  const found = run({ steps: steps.map((step) => ({ ...step, expected: "7 7 7 7 7" })) }, { requirementTexts: ["7 7 7"] }).B3!;
  assert.equal(found.outcome, "met");
});

function c3LongCases(count: number, loops: number, boundMs?: number) {
  const long = (seed: number) => {
    const words = Array.from({ length: 400 }, (_, index) => "w" + ((index * 7 + seed) % 97) + (index % 13));
    return caseBigrams({ title: words.join(" "), testData: good.testData, steps: [] });
  };
  const candidates = Array.from({ length: count }, (_, index) => ({ key: "TC-" + index, bigrams: long(index % 5) }));
  const start = cpuMs();
  for (const own of candidates.slice(0, loops)) {
    const results = checkCase({ ...good, key: own.key, title: "x", steps: [{ action: "a", expected: "b" }] }, { ...NO_CONTEXT, similar: candidates });
    assert.ok(results.length === 16);
  }
  // A case equal to the candidates' text: the cap leaves it flagged, naming one of them.
  const flagged = checkCase({ ...good, key: "NEW", title: Array.from({ length: 400 }, (_, index) => "w" + ((index * 7) % 97) + (index % 13)).join(" "), steps: [] }, { ...NO_CONTEXT, similar: candidates }).find((item) => item.id === "C3")!;
  const took = cpuMs() - start;
  assert.equal(flagged.outcome, "not-met");
  assert.match(flagged.hint, /^similar to TC-\d+ \(100%\)$/);
  if (boundMs !== undefined) assert.ok(took < boundMs, `took ${Math.round(took)} ms`);
}

test("C3 keeps results for normal cases and flags a twin among 100 long cases under one requirement", () => c3LongCases(100, 20));

test("PERF: C3 stays fast for 500 long cases under one requirement and keeps results for normal cases", () => c3LongCases(500, 100, 1000));

test("similarity with a floor equals the plain Dice from the floor upward, and sizes under two thirds are skipped", () => {
  const a = bigrams("a b c d e f g h i j k");
  const close = bigrams("a b c d e f g h i j z");
  assert.equal(similarity(a, close, 0.8), similarity(a, close));
  assert.equal(similarity(a, bigrams("q r s t u v w x y z"), 0.8), 0);
  assert.equal(couldMatch(bigrams("a b c d e f"), bigrams("a b")), false);
  assert.equal(couldMatch(bigrams("a b c d"), bigrams("a b c d e")), true);
});

// Bulk fixtures by SQL: createCase writes a version and an audit row per case, which 5,000 cases cannot afford.
function bulk(db: Db, projectId: string, requirements: Array<{ key: string; body: string }>, cases: Array<{ key: string; title: string; steps: unknown[]; keys: string[] }>) {
  const now = new Date().toISOString();
  transaction(db, () => {
    const ids = new Map<string, string>();
    requirements.forEach(({ key, body }, index) => {
      ids.set(key, "r" + index);
      db.prepare("INSERT INTO requirements (id, project_id, key, title, created_at, body) VALUES (?, ?, ?, ?, ?, ?)").run("r" + index, projectId, key, key, now, body);
    });
    cases.forEach((item, index) => {
      const id = "c" + index;
      db.prepare(
        "INSERT INTO cases (id, share_id, project_id, key, title, folder, steps, preconditions, postconditions, test_data, objective, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'adv', ?, '[\"p\"]', '[\"q\"]', '[\"d\"]', 'o', ?, ?)",
      ).run(id, id, projectId, item.key, item.title, JSON.stringify(item.steps), now, now);
      for (const key of item.keys) db.prepare("INSERT INTO case_requirements (case_id, requirement_id) VALUES (?, ?)").run(id, ids.get(key)!);
    });
  });
}

async function reviewAdversarial(caseCount: number, boundMs?: number) {
  await withDb((db, projectId) => {
    const keys = Array.from({ length: 51 }, (_, index) => "FR-" + index);
    const body = (index: number) => Array.from({ length: 12_000 }, (_, word) => "w" + ((word * 17 + index) % 9973)).join(" ").slice(0, 100_000);
    const cases = Array.from({ length: caseCount }, (_, index) => ({
      key: "TC-" + index,
      title: "Adversarial case number " + index,
      keys: keys.filter((_key, position) => position !== index % 51),
      steps: Array.from({ length: 6 }, (_s, step) => ({
        action: "Do step " + step,
        expected: `Shows ${index * 10 + step} items and "message ${index} number ${step}" and "other ${index}-${step}" and ${index + 100000} and "text ${step} ${index}"`,
      })),
    }));
    bulk(db, projectId, keys.map((key, index) => ({ key, body: body(index) })), cases);
    const start = cpuMs();
    const { cases: reviewed } = projectChecks(db, projectId, { folder: "adv" });
    const took = cpuMs() - start;
    assert.equal(reviewed.length, caseCount);
    if (boundMs !== undefined) assert.ok(took < boundMs, `took ${Math.round(took)} ms`);
    const b3 = reviewed[0]!.checks.find((item) => item.id === "B3")!;
    assert.ok(b3.outcome === "flag" || b3.outcome === "not-applicable", b3.outcome);
  });
}

test("B3: 51 requirements of 100,000 characters, every case linking a different 50 of them, review without a size error (20 cases)", () => reviewAdversarial(20));

test("PERF: B3: 51 requirements of 100,000 characters, every case linking a different 50 of them, review in under 2 seconds", () => reviewAdversarial(240, 2000));

test("B3: quoted values need the text scanned; over the per-case budget the check says so instead of guessing", () => {
  const big = [indexRequirement("alpha beta ".repeat(200_000))];
  const quoted = run({ steps: [{ action: "a", expected: 'Shows "gamma"' }] }, { requirementTexts: big.map((item) => item.text), requirementIndexes: big }).B3!;
  assert.equal(quoted.outcome, "not-applicable");
  assert.equal(quoted.hint, "requirement text too long to check");
  // Numbers need no scan, so a missing number is still reported; a found one still meets.
  const number = run({ steps: [{ action: "a", expected: 'Shows "gamma" and 7' }] }, { requirementTexts: big.map((item) => item.text), requirementIndexes: big }).B3!;
  assert.equal(number.hint, 'not in the requirement text: "7" (step 1)');
  const small = [indexRequirement("alpha beta gamma 7")];
  assert.equal(run({ steps: [{ action: "a", expected: 'Shows "gamma" and 7' }] }, { requirementTexts: small.map((item) => item.text), requirementIndexes: small }).B3!.outcome, "met");
});

test("B3 masking also covers 'password for alice is \"x\"'", () => {
  const hint = run({ steps: [{ action: "a", expected: 'The password for alice is "Hunter2!"' }] }, { requirementTexts: ["nothing"] }).B3!.hint;
  assert.doesNotMatch(hint, /Hunter2/);
});

async function reviewNearSameSize(count: number, boundMs?: number) {
  await withDb((db, projectId) => {
    const words = (seed: number, count: number) => Array.from({ length: count }, (_, index) => "w" + ((index * 31 + seed * 7) % 300)).join(" ");
    const cases = Array.from({ length: count }, (_, index) => ({
      key: "TC-" + index,
      title: "Case " + index,
      keys: ["FR-1"],
      steps: [{ action: words(index % 40, 60 + (index % 9)), expected: words(index % 40 + 1, 60) }],
    }));
    bulk(db, projectId, [{ key: "FR-1", body: "text" }], cases);
    const start = cpuMs();
    const { cases: reviewed } = projectChecks(db, projectId, { folder: "adv" });
    const took = cpuMs() - start;
    assert.equal(reviewed.length, count);
    // About 1.3 s of CPU time on a quiet laptop, 5 s with an emulator running beside it; pairwise comparison took 10 s quiet.
    if (boundMs !== undefined) assert.ok(took < boundMs, `took ${Math.round(took)} ms`);
    // The first case has a twin: same text as TC-40 (same seeds).
    assert.equal(reviewed[0]!.checks.find((item) => item.id === "C3")!.outcome, "not-met");
  });
}

test("C3: 500 near-same-size cases under one requirement review and the first case is flagged against its twin", () => reviewNearSameSize(500));

test("PERF: C3: 5,000 near-same-size cases under one requirement review through the size window, not pairwise", () => reviewNearSameSize(5000, 8000));
