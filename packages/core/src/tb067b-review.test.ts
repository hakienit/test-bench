// TB-067 slice b, acceptance tests of the review queue and draft quality in core (criteria 19, 24, 25, 27-31, 34, 53, 54), no HTTP.
// Proposals are written with `insertProposals`, as the generation does; the duplicate fixtures are the pairs of the first real-AI
// run (a fictional shop document), each with its test data and step data as the model wrote them. New helpers are read through
// namespace imports, so a missing export fails its own test and not the whole file. The routes are in
// apps/server/src/tb067b-review.test.ts, the prompt, the flag scan and the key prefix in packages/agent and packages/cases.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acceptClean,
  acceptProposal,
  bigrams,
  caseChecks,
  checkCase,
  connectShareFolder,
  createCase,
  createDocument,
  createJob,
  createProject,
  type Db,
  DUPLICATE_AT,
  getCase,
  insertProposals,
  isClean,
  listProposals,
  openDb,
  prepareDataDir,
  setTesterName,
  similarity,
  similarityText,
  syncCase,
  updateJob,
} from "./index.ts";
import * as checks from "./case-checks.ts";
import * as rules from "./case-rules.ts";
import * as similar from "./case-similarity.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const SHA = "a".repeat(64);

async function withDb(work: (db: Db, dataDir: string, base: string) => void | Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-067b-core-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  try {
    await work(db, dataDir, base);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

let counter = 0;
const unique = (label: string) => `${label}${++counter}`;

/** A proposal body every computed rule accepts; every text carries `tag`, so two tags are never near-duplicates. */
const content = (tag: string, over: Json = {}) => ({
  title: `Scenario ${tag} verifies behaviour ${tag}`,
  objective: `Show that rule ${tag} holds`,
  priority: "medium",
  category: "functional",
  preconditions: [`A registered user for ${tag}`],
  testData: [`user: user-${tag}`],
  steps: [{ action: `Open screen ${tag} now`, data: "", expected: `The screen ${tag} shows a form` }],
  postconditions: [`The session of ${tag} is closed`],
  basis: "quote",
  assumptions: [] as string[],
  ...over,
});

interface World {
  db: Db;
  pid: string;
  documentId: string;
  req: Record<string, string>;
  jobId: string;
}

/** A project with one document (requirements R-1, R-2, R-3) and one job in `review`. */
function world(db: Db, options: { name?: string } = {}): World {
  const pid = createProject(db, { name: unique("P") }).id;
  const document = createDocument(db, pid, {
    name: options.name ?? `doc${++counter}.md`,
    format: "md",
    sha256: SHA,
    size: 10,
    prefix: "T",
    rows: ["R-1", "R-2", "R-3"].map((key, index) => ({ key, title: "Title " + key, anchor: "§" + (index + 1), text: "The system shall do " + key + "." })),
  });
  const req = Object.fromEntries((db.prepare("SELECT id, key FROM requirements WHERE document_id = ?").all(document.id) as Array<{ id: string; key: string }>).map((row) => [row.key, row.id]));
  const made = createJob(db, { projectId: pid, scenario: "cases-from-documents" as never, title: "Cases from doc", provider: "claude-text", agent: "claude", input: { documentId: document.id } });
  updateJob(db, made.id, { status: "review" as never, output: { calls: [], kept: 0, dropped: { notSelected: 0, cut: 0, invalid: 0 }, stopReason: null } });
  return { db, pid, documentId: document.id, req, jobId: made.id };
}

type Item = { req?: string; flags?: string[]; content?: Json };
/** Writes proposals for the job of the world and returns their ids in write order. */
function add(w: World, items: Item[]): string[] {
  const before = new Set((w.db.prepare("SELECT id FROM case_proposals").all() as Array<{ id: string }>).map((row) => row.id));
  insertProposals(w.db, w.pid, w.jobId, items.map((item) => ({ requirementId: w.req[item.req ?? "R-1"]!, technique: "equivalence-partitioning", flags: item.flags ?? [], content: item.content ?? content(unique("c")) })));
  return (w.db.prepare("SELECT id FROM case_proposals ORDER BY created_at, rowid").all() as Array<{ id: string }>).map((row) => row.id).filter((id) => !before.has(id));
}
const list = (w: World, status?: string): Json[] => listProposals(w.db, w.pid, { jobId: w.jobId, ...(status ? { status } : {}) }) as Json[];
const find = (w: World, id: string): Json => list(w).find((row) => row.id === id);
const rowsOf = (db: Db, id: string): string[] => (db.prepare("SELECT data FROM case_versions WHERE case_id = ?").all(id) as Array<{ data: string }>).map((row) => row.data);

// ---------------------------------------------------------------- 19: assumption alone does not block clean

test("AC19: a draft whose only flag is assumption is clean on read; the flag stays", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{ flags: ["assumption"], content: content("a", { assumptions: ["Expiry day is inclusive"] }) }]);
    const shown = find(w, id!);
    assert.deepEqual([shown.clean, shown.flags], [true, ["assumption"]]);
  });
});

test("AC19: assumption never hides another reason: unsupported, secret-like (stored), duplicate, an unmet check or a secret-like check each keep the draft out of clean", async () => {
  await withDb((db) => {
    const w = world(db);
    const same = content("twin");
    const [unsupported, stored, secretData, unmet, first, second] = add(w, [
      { flags: ["assumption", "unsupported"], content: content("u") },
      { flags: ["assumption", "secret-like"], content: content("s") },
      { flags: ["assumption"], content: content("d", { testData: ["password: hunter2"] }) },
      { flags: ["assumption"], content: content("n", { steps: [{ action: "Do it", data: "", expected: "" }] }) },
      { flags: ["assumption"], content: same },
      { flags: ["assumption"], content: { ...same } },
    ]);
    for (const id of [unsupported, stored, secretData, unmet, second]) assert.equal(find(w, id!).clean, false, id);
    assert.equal(find(w, first!).clean, true, "the earlier twin is clean");
    assert.ok(find(w, second!).flags.includes("duplicate"));
  });
});

test("AC19: isClean treats assumption as no flag and every other flag as a block", () => {
  assert.equal(isClean(["assumption"], []), true);
  assert.equal(isClean([], []), true);
  for (const flag of ["unsupported", "secret-like", "duplicate"]) assert.equal(isClean(["assumption", flag], []), false, flag);
});

test("AC25: Accept all clean takes a draft with assumptions (it was skipped before) and creates the same case as Accept", async () => {
  await withDb((db) => {
    const w = world(db);
    const assumptions = ["The coupon is case-insensitive", "Expiry day is inclusive"];
    const [one, two] = add(w, [
      { flags: ["assumption"], content: content("one", { assumptions }) },
      { flags: ["assumption"], content: content("two", { assumptions }) },
    ]);
    const kept = acceptProposal(db, two!);
    const done = acceptClean(db, w.pid, w.jobId);
    assert.deepEqual([done.failed, done.created.length, done.skipped], [[], 1, 0]);
    const viaClean = getCase(db, (db.prepare("SELECT case_id FROM case_proposals WHERE id = ?").get(one!) as Json).case_id);
    assert.deepEqual(viaClean.preconditions, ["A registered user for one", "Assumption: The coupon is case-insensitive", "Assumption: Expiry day is inclusive"]);
    assert.deepEqual(kept.preconditions, ["A registered user for two", ...assumptions.map((item) => "Assumption: " + item)]);
  });
});

// ---------------------------------------------------------------- 24, 27: what the case gets

test("AC24: Accept stores the preconditions followed by one 'Assumption: ' line per assumption, whitespace collapsed, empty ones skipped", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{ flags: ["assumption"], content: content("a", { preconditions: ["P one", "P two"], assumptions: ["  The coupon\n is   case-insensitive ", "Expiry day is inclusive", "   "] }) }]);
    const made = acceptProposal(db, id!);
    assert.deepEqual(made.preconditions, ["P one", "P two", "Assumption: The coupon is case-insensitive", "Assumption: Expiry day is inclusive"]);
    assert.deepEqual(getCase(db, made.id).preconditions, made.preconditions);
  });
});

test("AC24: a draft with no assumptions keeps its preconditions exactly; edits that do not name preconditions still add the assumption lines", async () => {
  await withDb((db) => {
    const w = world(db);
    const [plain, other] = add(w, [{ content: content("plain") }, { flags: ["assumption"], content: content("other", { assumptions: ["A1"] }) }]);
    assert.deepEqual(acceptProposal(db, plain!).preconditions, ["A registered user for plain"]);
    assert.deepEqual(acceptProposal(db, other!, { title: "Edited title for the case" }).preconditions, ["A registered user for other", "Assumption: A1"]);
  });
});

test("AC27: edited preconditions are stored as sent: a deleted assumption line stays deleted, [] stays empty, and nothing is added", async () => {
  await withDb((db) => {
    const w = world(db);
    const assumptions = ["A1", "A2"];
    const [kept, cleared, replaced] = add(w, [0, 1, 2].map((n) => ({ flags: ["assumption"], content: content("e" + n, { preconditions: ["P"], assumptions }) })));
    assert.deepEqual(acceptProposal(db, kept!, { preconditions: ["P", "Assumption: A1"] }).preconditions, ["P", "Assumption: A1"]);
    assert.deepEqual(acceptProposal(db, cleared!, { preconditions: [] }).preconditions, []);
    assert.deepEqual(acceptProposal(db, replaced!, { preconditions: ["Only mine"] }).preconditions, ["Only mine"]);
  });
});

test("AC24 AC27: the helpers: the prefix is 'Assumption: ', withAssumptions appends, statedPreconditions drops only prefixed lines", () => {
  assert.equal(rules.ASSUMPTION_PREFIX, "Assumption: ");
  assert.deepEqual(rules.withAssumptions(["P"], ["A  b\n c", "", "  "]), ["P", "Assumption: A b c"]);
  assert.deepEqual(rules.withAssumptions([], []), []);
  assert.deepEqual(rules.statedPreconditions(["P", "Assumption: A", "Assumptions apply here", "Assumption:no space", "", "  "]), ["P", "Assumptions apply here", "Assumption:no space"]);
});

// ---------------------------------------------------------------- 28: S5 and rule 5 do not count assumption lines

const base = (over: Json = {}) => ({
  key: "TC-1",
  status: "draft",
  version: 1,
  executionType: "manual",
  title: "Locked account is refused at sign in",
  objective: "Show the refusal",
  preconditions: ["An active account"],
  postconditions: ["The session is closed"],
  testData: ["user: locked.one"],
  steps: [{ action: "Enter the locked user", data: "", expected: "The message Account locked shows" }],
  requirementKeys: ["R-1"],
  riskKeys: [],
  ...over,
});
const outcome = (c: Json, id: string) => checkCase(c).find((check) => check.id === id)!;

test("AC28: when the only precondition lines start with 'Assumption: ', S5 is not met with the hint 'preconditions empty' and rule 5 is not met", () => {
  const c = base({ preconditions: ["Assumption: The coupon is case-insensitive", "Assumption: Expiry day is inclusive"] });
  const s5 = outcome(c, "S5");
  assert.deepEqual([s5.outcome, s5.hint], ["not-met", "preconditions empty"]);
  assert.equal(rules.ruleResults(c).find((item) => item.id === 5)!.met, false);
});

test("AC28: with a stated precondition beside the assumption lines S5 and rule 5 are met; a typed 'Assumption: ' line is treated the same way", () => {
  const c = base({ preconditions: ["Assumption: Expiry day is inclusive", "An active account"] });
  assert.equal(outcome(c, "S5").outcome, "met");
  assert.equal(rules.ruleResults(c).find((item) => item.id === 5)!.met, true);
  // "Assumptions apply here" is not the prefix: it counts as a stated precondition.
  assert.equal(outcome(base({ preconditions: ["Assumptions apply here"] }), "S5").outcome, "met");
});

test("AC28: with nothing but assumption lines and no postconditions the hint names both", () => {
  const s5 = outcome(base({ preconditions: ["Assumption: A"], postconditions: [] }), "S5");
  assert.deepEqual([s5.outcome, s5.hint], ["not-met", "preconditions and postconditions empty"]);
});

test("AC28: a draft with assumptions but no stated precondition fails S5 on the queue; its assumptions are not preconditions there", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{ flags: ["assumption"], content: content("n", { preconditions: [], assumptions: ["A1"] }) }]);
    const s5 = find(w, id!).checks.find((check: Json) => check.id === "S5");
    assert.deepEqual([s5.outcome, s5.hint], ["not-met", "preconditions empty"]);
    assert.equal(find(w, id!).clean, false);
  });
});

// ---------------------------------------------------------------- 29: the basis quote never leaves the queue

const BASIS = "The minimum order value for a coupon is 20.00.";

test("AC29: after Accept no field of the case, none of its versions and no shared-folder file holds the basis quote; the requirement link stays", async () => {
  await withDb(async (db, dataDir, dir) => {
    const w = world(db);
    setTesterName(db, "Qa Tester");
    const folder = join(dir, "shared");
    await mkdir(folder);
    await connectShareFolder(db, dataDir, w.pid, folder);
    const [one, two] = add(w, [
      { flags: ["assumption"], content: content("one", { basis: BASIS, assumptions: ["Orders below 20.00 get no coupon"] }) },
      { flags: ["assumption"], content: content("two", { basis: BASIS, assumptions: ["Orders below 20.00 get no coupon"] }) },
    ]);
    const viaAccept = acceptProposal(db, one!);
    acceptClean(db, w.pid, w.jobId);
    const viaClean = getCase(db, (db.prepare("SELECT case_id FROM case_proposals WHERE id = ?").get(two!) as Json).case_id);
    const everything: string[] = [];
    for (const made of [viaAccept, viaClean]) {
      await syncCase(db, made.id);
      assert.deepEqual(made.requirementKeys, ["R-1"]);
      everything.push(JSON.stringify(getCase(db, made.id)), ...rowsOf(db, made.id));
    }
    const files = await readdir(join(folder, "cases"));
    assert.equal(files.length, 2, "one shared file per case");
    for (const name of files) everything.push(await readFile(join(folder, "cases", name), "utf8"));
    for (const text of everything) assert.ok(!text.includes("minimum order value"), "the quote is in a field, a version or a file");
    assert.ok(everything.slice(-2).every((text) => text.includes("Assumption: Orders below 20.00 get no coupon")), "the assumption travels in the shared files");
  });
});

// ---------------------------------------------------------------- 30, 31: duplicates compare steps and data

interface Fx {
  title: string;
  testData: string;
  action: string;
  data: string;
  expected: string;
}
const coupon = (title: string, code: string): Fx => ({ title, testData: `Code: ${code}`, action: "Enter the code and apply", data: code, expected: "Code is rejected and total stays 50.00" });
const WRONG = coupon("Code with wrong prefix is rejected", "SALE10");
const ONE = coupon("Code with one digit is rejected", "SAVE1");
const THREE = coupon("Code with three digits is rejected", "SAVE100");
const SUFFIX = coupon("Code with non-digit suffix is rejected", "SAVEAB");
const cancel = (title: string, state: string, action: string, expected: string): Fx => ({ title, testData: `Order state: ${state}`, action, data: "", expected });
const PLACED = cancel("Cancel order in Placed state", "Placed", "Open the order and choose cancel", "Order state becomes Cancelled");
const PAID = cancel("Cancel order in Paid state", "Paid", "Open the order and choose cancel", "Order state becomes Cancelled");
const PACKED = cancel("Cancel order in Packed state is refused", "Packed", "Try to cancel the order", "Cancel is refused or unavailable; state remains Packed");
const SHIPPED = cancel("Cancel order in Shipped state is refused", "Shipped", "Try to cancel the order", "Cancel is refused or unavailable; state remains Shipped");
const password = (title: string, line: string, data: string, expected: string): Fx => ({ title, testData: line, action: "Enter the password and submit", data, expected });
const P8 = password("Password of 8 characters with a digit is accepted", "Password: abcdefg1 (synthetic)", "abcdefg1", "Password is accepted");
const P64 = password("Password of 64 characters with a digit is accepted", "Password: 63 letters 'a' followed by '1' (64 chars, synthetic)", "a".repeat(63) + "1", "Password is accepted");
const P7 = password("Password of 7 characters is rejected", "Password: abcdef1 (synthetic)", "abcdef1", "Password is rejected");
const P65 = password("Password of 65 characters is rejected", "Password: 64 letters 'a' followed by '1' (65 chars, synthetic)", "a".repeat(64) + "1", "Password is rejected");
/** The pairs of the real run that must not reach the duplicate level, with their requirement. */
const PAIRS: Array<[string, Fx, Fx]> = [
  ["R-1", WRONG, ONE],
  ["R-1", WRONG, THREE],
  ["R-1", SUFFIX, ONE],
  ["R-2", PLACED, PAID],
  ["R-2", PACKED, SHIPPED],
  ["R-3", P8, P64],
  ["R-3", P7, P65],
];

const asContent = (x: Fx): Json => content("fx", { title: x.title, testData: [x.testData], steps: [{ action: x.action, data: x.data, expected: x.expected }], preconditions: ["Customer at checkout with cart total 50.00"], postconditions: ["State is unchanged"] });
const asCase = (x: Fx, key: string, requirement: string): Json => ({ key, ...asContent(x), requirementKeys: [requirement] });
/** The case as the similarity helpers see it. */
const shape = (x: Fx) => ({ title: x.title, testData: [x.testData], steps: [{ action: x.action, data: x.data, expected: x.expected }] });
const old = (a: Fx, b: Fx) => similarity(bigrams(similarityText(shape(a))), bigrams(similarityText(shape(b))));

test("AC30: each real pair was at the duplicate level under the title-and-steps text alone and is below it under the measure with data", () => {
  for (const [, a, b] of PAIRS) {
    assert.ok(old(a, b) >= DUPLICATE_AT, `${a.title} / ${b.title}: the fixture must have been a duplicate before (${old(a, b).toFixed(2)})`);
    const score = similarity(similar.caseBigrams(shape(a)), similar.caseBigrams(shape(b)));
    assert.ok(score < DUPLICATE_AT, `${a.title} / ${b.title}: ${score.toFixed(2)}`);
  }
});

test("AC30: the draft queue flags none of the twelve real drafts as duplicate, in one job and against saved cases", async () => {
  await withDb((db) => {
    const w = world(db);
    const all: Array<[string, Fx]> = [["R-1", WRONG], ["R-1", ONE], ["R-1", THREE], ["R-1", SUFFIX], ["R-2", PLACED], ["R-2", PAID], ["R-2", PACKED], ["R-2", SHIPPED], ["R-3", P8], ["R-3", P64], ["R-3", P7], ["R-3", P65]];
    add(w, all.map(([req, x]) => ({ req, content: asContent(x) })));
    for (const row of list(w)) assert.deepEqual([row.title, row.flags.includes("duplicate"), row.duplicateOf], [row.title, false, null]);
  });
});

test("AC30: drafts against saved cases of the same requirement: the other member of each pair is not a duplicate", async () => {
  await withDb((db) => {
    const w = world(db);
    for (const [req, x] of [["R-1", WRONG], ["R-1", SUFFIX], ["R-2", PLACED], ["R-2", PACKED], ["R-3", P8], ["R-3", P7]] as Array<[string, Fx]>) createCase(db, w.pid, asCase(x, unique("TC-"), req));
    const ids = add(w, [["R-1", ONE], ["R-1", THREE], ["R-2", PAID], ["R-2", SHIPPED], ["R-3", P64], ["R-3", P65]].map(([req, x]) => ({ req: req as string, content: asContent(x as Fx) })));
    for (const id of ids) assert.deepEqual([find(w, id).title, find(w, id).flags.includes("duplicate"), find(w, id).duplicateOf], [find(w, id).title, false, null]);
  });
});

test("AC30: the Review tab (C3) finds none of the twelve cases similar; a clone of one is still found, so the check is not vacuous", async () => {
  await withDb((db) => {
    const w = world(db);
    const all: Array<[string, Fx]> = [["R-1", WRONG], ["R-1", ONE], ["R-1", THREE], ["R-1", SUFFIX], ["R-2", PLACED], ["R-2", PAID], ["R-2", PACKED], ["R-2", SHIPPED], ["R-3", P8], ["R-3", P64], ["R-3", P7], ["R-3", P65]];
    const made = all.map(([req, x], index) => createCase(db, w.pid, asCase(x, index === 0 ? "TC-WRONG" : `TC-${index}`, req)));
    for (const item of made) {
      const c3 = caseChecks(db, item.id).checks.find((check) => check.id === "C3")!;
      assert.deepEqual([item.title, c3.outcome], [item.title, "met"]);
    }
    const clone = createCase(db, w.pid, asCase(WRONG, "TC-CLONE", "R-1"));
    const c3 = caseChecks(db, clone.id).checks.find((check) => check.id === "C3")!;
    assert.equal(c3.outcome, "not-met");
    assert.match(c3.hint, /^similar to TC-WRONG \(100%\)$/);
  });
});

test("AC30: caseBigrams: equal data gives the same grams, different data gives others, and a case without data keeps its plain grams", () => {
  const a = shape(ONE);
  assert.deepEqual([...similar.caseBigrams(a)].sort(), [...similar.caseBigrams({ ...a })].sort());
  assert.notDeepEqual([...similar.caseBigrams(a)].sort(), [...similar.caseBigrams(shape(THREE))].sort());
  // No data at all: the same text as before, no prefix.
  const bare = { title: "Open the page now", testData: [], steps: [{ action: "Open", data: "", expected: "Page shows" }] };
  assert.deepEqual([...similar.caseBigrams(bare)].sort(), [...bigrams(similarityText(bare))].sort());
  assert.equal(similar.dataText(bare), "");
});

const TWO = {
  title: "Locked account is refused at sign in after five wrong tries",
  action: "Enter the wrong password five times in a row",
  expected: "The account is locked and a notice is shown to the user",
  testData: ["user: locked.user", "attempts: 5"],
  data: "wrong-pass",
};
const twoContent = (over: Json = {}): Json =>
  content("two", { title: TWO.title, testData: TWO.testData, steps: [{ action: TWO.action, data: TWO.data, expected: TWO.expected }], ...over });

test("AC31: same steps and same data, titles one word apart: the later draft is a duplicate of the earlier draft", async () => {
  const wordApart = twoContent({ title: TWO.title.replace("refused", "blocked") });
  const score = similarity(bigrams(similarityText(twoContent())), bigrams(similarityText(wordApart)));
  assert.ok(score >= DUPLICATE_AT && score < 1, "the fixture is a near twin: " + score);
  await withDb((db) => {
    const w = world(db);
    const [first, second] = add(w, [{ content: twoContent() }, { content: wordApart }]);
    assert.equal(find(w, first!).duplicateOf, null);
    const shown = find(w, second!);
    assert.ok(shown.flags.includes("duplicate"));
    assert.deepEqual([shown.duplicateOf.proposalId, shown.duplicateOf.caseKey], [first, null]);
    assert.ok(shown.duplicateOf.similarity >= 80 && shown.duplicateOf.similarity < 100);
  });
});

test("AC31: a draft identical to a saved case of its requirement is 'duplicate of <key>'", async () => {
  await withDb((db) => {
    const w = world(db);
    createCase(db, w.pid, { key: "TC-14", ...twoContent(), requirementKeys: ["R-1"] });
    const [id] = add(w, [{ content: twoContent() }]);
    const shown = find(w, id!);
    assert.ok(shown.flags.includes("duplicate"));
    assert.deepEqual([shown.duplicateOf.caseKey, shown.duplicateOf.similarity], ["TC-14", 100]);
  });
});

test("AC31: the Review tab agrees: two saved cases with the same steps and data and one word apart in the title are similar", async () => {
  await withDb((db) => {
    const w = world(db);
    const a = createCase(db, w.pid, { key: "TC-1", ...twoContent(), requirementKeys: ["R-1"] });
    const b = createCase(db, w.pid, { key: "TC-2", ...twoContent({ title: TWO.title.replace("refused", "blocked") }), requirementKeys: ["R-1"] });
    for (const [item, other] of [[a, "TC-2"], [b, "TC-1"]] as const) {
      const c3 = caseChecks(db, item.id).checks.find((check) => check.id === "C3")!;
      assert.equal(c3.outcome, "not-met");
      assert.match(c3.hint, new RegExp(`^similar to ${other} \\(\\d+%\\)$`));
    }
  });
});

test("AC31: data is what separates cases: the same steps with one different data value are no duplicate, wherever the value sits", async () => {
  await withDb((db) => {
    const w = world(db);
    createCase(db, w.pid, { key: "TC-1", ...twoContent(), requirementKeys: ["R-1"] });
    const variants = [
      twoContent({ testData: ["user: locked.user", "attempts: 6"] }),
      twoContent({ steps: [{ action: TWO.action, data: "other-pass", expected: TWO.expected }] }),
      twoContent({ testData: [] }),
    ];
    const ids = add(w, variants.map((item) => ({ content: item })));
    for (const id of ids) assert.deepEqual([find(w, id).flags.includes("duplicate"), find(w, id).duplicateOf], [false, null], JSON.stringify(find(w, id).testData));
  });
});

// ---------------------------------------------------------------- 34: the Module a draft gets

test("AC34: a pending row carries folder = the document name without its extension (cut to 120); decided rows have none; Accept gives the case that folder", async () => {
  await withDb((db) => {
    for (const [name, folder] of [["coupons-frd.md", "coupons-frd"], ["notes", "notes"], ["a.b.docx", "a.b"], ["x".repeat(130) + ".md", "x".repeat(120)]] as const) {
      const w = world(db, { name });
      const [id, other] = add(w, [{}, {}]);
      assert.equal(find(w, id!).folder, folder, name);
      const made = acceptProposal(db, id!);
      assert.equal(made.folder, folder, name);
      assert.equal("folder" in find(w, id!), false, "a decided row has no content");
      assert.equal(find(w, other!).folder, folder);
    }
  });
});

// ---------------------------------------------------------------- 53, 54: S4 and the credential shapes

const s4 = (over: Json) => outcome(base(over), "S4");
const inTestData = (line: string) => s4({ testData: [line] });
const inStepData = (data: string) => s4({ testData: [], steps: [{ action: "Enter it", data, expected: "It shows" }] });

test("AC53: described values are not flagged by S4, in test data or in step data", () => {
  for (const line of ["password: stored in the test vault, not in the case", "Password: from the test vault", "Password: 7 characters, letters and digits"])
    for (const result of [inTestData(line), inStepData(line)]) assert.deepEqual([line, result.outcome, result.label], [line, "met", null]);
});

test("AC54: literal values are still flagged secret-like by S4, in test data and in step data", () => {
  for (const line of ["password: hunter2", "Password: abcdefg1 (synthetic)", "token=ghp_abcdefgh12"])
    for (const result of [inTestData(line), inStepData(line)]) assert.deepEqual([line, result.outcome, result.label], [line, "flag", "secret-like"]);
});

test("AC54: a literal does not pass as a description: two words, a mixed first word, or no describing word stay flagged", () => {
  for (const line of ["password: abc def", "password: hunter2 from the vault", "password: ab cd ef", "Password: hunter2 (stored in the vault)", "token: abcdef"])
    assert.deepEqual([line, inTestData(line).outcome], [line, "flag"]);
});

test("AC53 AC54: the hint names the place, never the value", () => {
  const result = s4({ testData: ["password: hunter2"], steps: [{ action: "Enter it", data: "token=ghp_abcdefgh12", expected: "It shows" }] });
  assert.equal(result.outcome, "flag");
  assert.ok(!/hunter2|ghp_/.test(result.hint), result.hint);
});

test("AC53: a draft with described data is clean on the queue; a draft with a literal in its data is not", async () => {
  await withDb((db) => {
    const w = world(db);
    const [described, literal] = add(w, [
      { content: content("d", { testData: ["Password: from the test vault"], steps: [{ action: "Enter the password", data: "Password: 7 characters, letters and digits", expected: "The form accepts it" }] }) },
      { content: content("l", { testData: ["password: hunter2"] }) },
    ]);
    assert.deepEqual([find(w, described!).clean, find(w, described!).checks.find((check: Json) => check.id === "S4").outcome], [true, "met"]);
    assert.deepEqual([find(w, literal!).clean, find(w, literal!).checks.find((check: Json) => check.id === "S4").label], [false, "secret-like"]);
  });
});

test("PM answer: a draft stored with the secret-like flag keeps it and stays out of clean, even when the new rule would not flag its data", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{ flags: ["secret-like"], content: content("old", { testData: ["Password: from the test vault"] }) }]);
    const shown = find(w, id!);
    assert.deepEqual([shown.flags, shown.clean], [["secret-like"], false]);
  });
});

test("AC53: masking stays strict: secretLike still matches a described value, and B3 never quotes it back", () => {
  assert.equal(checks.secretLike("password: stored in the test vault, not in the case"), true);
  assert.equal(checks.secretLike("Password: from the test vault"), true);
  const c = base({ steps: [{ action: "Open the page", data: "", expected: 'The field shows "password: stored in the vault"' }] });
  const b3 = checkCase(c, { requirementTexts: ["an unrelated text"], otherCaseKeys: new Set(), similar: [], requirementChanged: null, flow: null }).find((check) => check.id === "B3")!;
  assert.equal(b3.outcome, "flag");
  assert.ok(b3.hint.includes("[secret-like value]") && !b3.hint.includes("stored in the vault"), b3.hint);
});
