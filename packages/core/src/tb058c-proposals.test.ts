// TB-058 slice c, acceptance tests of the decision logic in core (criteria 63, 65-69, 71-75, 78-80, 83), no HTTP.
// Proposals are written with `insertProposals`, as the generation does; no model is involved. The routes, roles and
// downloads are in apps/server/src/tb058c-review.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acceptClean,
  acceptProposal,
  caseBigrams,
  CASE_KEY,
  ConflictError,
  createCase,
  createDocument,
  createJob,
  createProject,
  deleteCase,
  documentCoverage,
  type Db,
  generationReport,
  getCase,
  getJob,
  insertProposals,
  InputError,
  listAudit,
  listCases,
  listJobEvents,
  listProposals,
  MAPPING_29119,
  openDb,
  prepareDataDir,
  rejectedTitles,
  rejectProposal,
  settleJob,
  similarity,
  updateJob,
} from "./index.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const SHA = "a".repeat(64);

async function withDb(work: (db: Db) => void | Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-058c-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    await work(db);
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
  assumptions: [],
  ...over,
});

interface World {
  db: Db;
  pid: string;
  documentId: string;
  documentName: string;
  req: Record<string, string>;
  jobId: string;
}

/** A project with one document (requirements R-1, R-2, R-3) and one job in `review`. */
function world(db: Db, options: { prefix?: string; name?: string } = {}): World {
  const pid = createProject(db, { name: unique("P") }).id;
  const documentName = options.name ?? `doc${++counter}.md`;
  const document = createDocument(db, pid, {
    name: documentName,
    format: "md",
    sha256: SHA,
    size: 10,
    prefix: options.prefix ?? "T",
    rows: ["R-1", "R-2", "R-3"].map((key, index) => ({ key, title: "Title " + key, anchor: "§" + (index + 1), text: "The system shall do " + key + "." })),
  });
  const req = Object.fromEntries((db.prepare("SELECT id, key FROM requirements WHERE document_id = ?").all(document.id) as Array<{ id: string; key: string }>).map((row) => [row.key, row.id]));
  return { db, pid, documentId: document.id, documentName, req, jobId: job(db, pid, document.id) };
}

function job(db: Db, pid: string, documentId: string, status: string = "review", scenario: string = "cases-from-documents"): string {
  const made = createJob(db, { projectId: pid, scenario: scenario as never, title: "Cases from doc", provider: "claude-text", agent: "claude", input: { documentId } });
  updateJob(db, made.id, { status: status as never, output: { calls: [], kept: 0, dropped: { notSelected: 0, cut: 0, invalid: 0 }, stopReason: null } });
  return made.id;
}

type Item = { req?: string; technique?: string; flags?: string[]; content?: Json };
/** Writes proposals for a job (default job of the world) and returns their ids in write order. */
function add(w: World, items: Item[], jobId = w.jobId): string[] {
  const before = new Set((w.db.prepare("SELECT id FROM case_proposals").all() as Array<{ id: string }>).map((row) => row.id));
  insertProposals(w.db, w.pid, jobId, items.map((item) => ({ requirementId: w.req[item.req ?? "R-1"]!, technique: item.technique ?? "equivalence-partitioning", flags: item.flags ?? [], content: item.content ?? content(unique("c")) })));
  return (w.db.prepare("SELECT id FROM case_proposals ORDER BY created_at, rowid").all() as Array<{ id: string }>).map((row) => row.id).filter((id) => !before.has(id));
}

const list = (w: World, jobId = w.jobId, status?: string): Json[] => listProposals(w.db, w.pid, { jobId, ...(status ? { status } : {}) }) as Json[];
const find = (w: World, id: string): Json => (listProposals(w.db, w.pid, {}) as Json[]).find((row) => row.id === id);
const caseCount = (db: Db) => (db.prepare("SELECT COUNT(*) AS n FROM cases").get() as { n: number }).n;
const row = (db: Db, id: string): Json => db.prepare("SELECT * FROM case_proposals WHERE id = ?").get(id);
const statusOf = (db: Db, id: string) => getJob(db, id).status;

// ---------------------------------------------------------------- 63, 65: nothing saved, then the key and the case fields

test("AC63: writing and reading proposals creates no case; only an accept does", async () => {
  await withDb((db) => {
    const w = world(db);
    add(w, [{}, {}, {}]);
    list(w);
    list(w);
    assert.equal(caseCount(db), 0);
  });
});

test("AC65: the case made on accept has the next free key <prefix>-TC-<nn>, draft, source ai, manual, its requirement, the technique tag, the document name as folder", async () => {
  await withDb((db) => {
    const w = world(db, { prefix: "T", name: "my-frd.md" });
    const [a, b] = add(w, [{ req: "R-2", technique: "boundary-values" }, { req: "R-1" }]);
    const first = acceptProposal(db, a!, {}) as Json;
    const second = acceptProposal(db, b!, undefined) as Json;
    assert.equal(first.key, "T-TC-01");
    assert.equal(second.key, "T-TC-02");
    const made = getCase(db, first.id) as Json;
    assert.deepEqual([made.status, made.source, made.executionType, made.automation, made.owner, made.riskKeys], ["draft", "ai", "manual", null, "", []]);
    assert.deepEqual(made.requirementKeys, ["R-2"]);
    assert.deepEqual(made.tags, ["technique:boundary-values"]);
    assert.equal(made.folder, "my-frd");
    assert.equal(made.version, 1);
    assert.ok(CASE_KEY.test(made.key));
    const audits = listAudit(db, 50).filter((entry) => entry.action === "case.create");
    assert.deepEqual(audits.map((entry) => [entry.detail.key, entry.detail.source, entry.detail.projectId]).reverse(), [["T-TC-01", "ai", w.pid], ["T-TC-02", "ai", w.pid]]);
  });
});

test("AC65: the content of the case is the stored proposal text (title, objective, priority, category, conditions, data, steps)", async () => {
  await withDb((db) => {
    const w = world(db);
    const body = content("zz", { priority: "high", category: "security", steps: [{ action: "Do one", data: "d1", expected: "See one" }, { action: "Do two", data: "", expected: "See two" }] });
    const [id] = add(w, [{ content: body }]);
    const made = acceptProposal(db, id!, {}) as Json;
    assert.deepEqual(
      [made.title, made.objective, made.priority, made.category, made.preconditions, made.testData, made.postconditions],
      [body.title, body.objective, "high", "security", body.preconditions, body.testData, body.postconditions],
    );
    assert.deepEqual(made.steps.map((step: Json) => [step.action, step.data, step.expected]), [["Do one", "d1", "See one"], ["Do two", "", "See two"]]);
  });
});

test("AC65: the key stem is the document prefix in capitals; no usable prefix gives TC-<nn>", async () => {
  const stems: Array<[string, string]> = [
    ["frd", "FRD-TC-01"],
    ["ABCDEFGHIJ", "ABCDEFGHIJ-TC-01"], // 10 characters, the longest
    ["ABCDEFGHIJK", "TC-01"], // 11 characters
    ["", "TC-01"],
    ["1AB", "TC-01"], // does not start with a letter
  ];
  for (const [prefix, expected] of stems)
    await withDb((db) => {
      const w = world(db, { prefix });
      const [id] = add(w, [{}]);
      const key = (acceptProposal(db, id!, {}) as Json).key as string;
      assert.equal(key, expected, JSON.stringify(prefix));
      assert.ok(CASE_KEY.test(key), key);
    });
});

test("AC65: the next number is the highest used with that stem plus one, two digits at least, past 99 too; other stems do not count", async () => {
  await withDb((db) => {
    const w = world(db, { prefix: "T" });
    createCase(db, w.pid, { key: "T-TC-05", title: "Existing five", requirementKeys: ["R-1"] });
    createCase(db, w.pid, { key: "OTHER-TC-40", title: "Another stem", requirementKeys: ["R-1"] });
    createCase(db, w.pid, { key: "T-TC-02", title: "Gap below", requirementKeys: ["R-1"] });
    const [a, b] = add(w, [{}, {}]);
    assert.equal((acceptProposal(db, a!, {}) as Json).key, "T-TC-06");
    assert.equal((acceptProposal(db, b!, {}) as Json).key, "T-TC-07");
    createCase(db, w.pid, { key: "T-TC-99", title: "Ninety nine", requirementKeys: ["R-1"] });
    const [c] = add(w, [{}]);
    const key = (acceptProposal(db, c!, {}) as Json).key as string;
    assert.equal(key, "T-TC-100");
    assert.ok(CASE_KEY.test(key));
  });
});

test("AC65: the folder is the document name without its extension, cut to 120 characters", async () => {
  await withDb((db) => {
    const w = world(db, { name: "x".repeat(150) + ".md" });
    const [id] = add(w, [{}]);
    assert.equal((acceptProposal(db, id!, {}) as Json).folder, "x".repeat(120));
  });
});

test("AC65: the proposal row after accept is decided: accepted, no content, the case id, a decision time, and it lists with the case key", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{}]);
    const made = acceptProposal(db, id!, {}) as Json;
    const stored = row(db, id!);
    assert.deepEqual([stored.status, stored.data, stored.case_id], ["accepted", null, made.id]);
    assert.ok(stored.decided_at);
    const [shown] = list(w, w.jobId, "accepted");
    assert.deepEqual([shown.id, shown.status, shown.caseKey, shown.title, shown.checks, shown.duplicateOf, shown.clean], [id, "accepted", made.key, undefined, [], null, false]);
  });
});

// ---------------------------------------------------------------- 66: edits

test("AC66: edits to the nine allowed fields are what the case holds; every other key in edits is ignored", async () => {
  await withDb((db) => {
    const w = world(db);
    const [next] = add(w, [{ req: "R-1", technique: "negative" }]);
    const edited = acceptProposal(db, next!, {
      title: "Edited title for the case",
      objective: "Edited objective",
      priority: "high",
      category: "security",
      folder: "Edited folder",
      preconditions: ["Edited pre"],
      testData: ["edited: data"],
      steps: [{ action: "Edited action", data: "x", expected: "Edited result" }],
      postconditions: ["Edited post"],
      // Not allowed: all of these are set by the server.
      key: "ZZ-99",
      status: "ready",
      source: "manual",
      executionType: "automated",
      automation: { specFile: "a.spec.ts" },
      owner: "mallory",
      riskKeys: ["RISK-1"],
      requirementKeys: ["R-3"],
      tags: ["mine"],
    }) as Json;
    assert.deepEqual(
      [edited.title, edited.objective, edited.priority, edited.category, edited.folder, edited.preconditions, edited.testData, edited.postconditions],
      ["Edited title for the case", "Edited objective", "high", "security", "Edited folder", ["Edited pre"], ["edited: data"], ["Edited post"]],
    );
    assert.deepEqual(edited.steps.map((step: Json) => [step.action, step.data, step.expected]), [["Edited action", "x", "Edited result"]]);
    assert.deepEqual([edited.key, edited.status, edited.source, edited.executionType, edited.automation, edited.owner, edited.riskKeys, edited.requirementKeys, edited.tags], ["T-TC-01", "draft", "ai", "manual", null, "", [], ["R-1"], ["technique:negative"]]);
  });
});

test("AC66: an invalid edit throws the field's error, the proposal stays pending with its content and no case is made", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{}]);
    const before = list(w)[0];
    const refused = (edits: Json, field: string) => {
      assert.throws(() => acceptProposal(db, id!, edits), (error: unknown) => error instanceof InputError && error.field === field, field);
      assert.equal(caseCount(db), 0, field);
      assert.equal(row(db, id!).status, "pending", field);
      assert.deepEqual(list(w)[0], before, field);
    };
    refused({ steps: [{ action: "", data: "", expected: "x" }] }, "steps");
    refused({ steps: [{ action: "a", data: "", expected: "" }] }, "steps");
    refused({ title: "" }, "title");
    refused({ title: "t".repeat(301) }, "title");
    refused({ priority: "urgent" }, "priority");
    refused({ category: "nonsense" }, "category");
    // Edits that are not an object name the field `edits`.
    for (const edits of ["text", 5, [1], true]) refused(edits, "edits");
    // The job stays in review, nothing was closed by the failures.
    assert.equal(statusOf(db, w.jobId), "review");
  });
});

// ---------------------------------------------------------------- 67, 68: reject and double decisions

test("AC67: reject keeps no content and no case, remembers the title hash, audits proposal.reject without text", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{ req: "R-2", technique: "decision-table", content: content("rj", { title: "Rejected title text" }) }, {}]);
    rejectProposal(db, id!);
    const stored = row(db, id!);
    assert.deepEqual([stored.status, stored.data, stored.case_id], ["rejected", null, null]);
    assert.ok(stored.decided_at);
    assert.ok(stored.title_hash);
    assert.equal(caseCount(db), 0);
    const entry = listAudit(db, 20).find((item) => item.action === "proposal.reject")!;
    assert.deepEqual(entry.detail, { projectId: w.pid, jobId: w.jobId, requirementKey: "R-2", technique: "decision-table" });
    assert.ok(!JSON.stringify(entry).includes("Rejected title text"));
    // The tombstone is per requirement and normalised title.
    assert.equal(rejectedTitles(db, [w.req["R-2"]!]).size, 1);
    assert.equal(rejectedTitles(db, [w.req["R-1"]!]).size, 0);
    assert.equal(rejectedTitles(db, [w.req["R-2"]!, w.req["R-1"]!]).size, 1);
  });
});

test("AC68: a decided proposal is ConflictError already-decided on every second decision and nothing changes", async () => {
  await withDb((db) => {
    const w = world(db);
    const [accepted, rejected, spare] = add(w, [{}, {}, {}]);
    acceptProposal(db, accepted!, {});
    rejectProposal(db, rejected!);
    const cases = caseCount(db);
    const errors: Array<[string, () => unknown]> = [
      ["accept after accept", () => acceptProposal(db, accepted!, {})],
      ["reject after accept", () => rejectProposal(db, accepted!)],
      ["accept after reject", () => acceptProposal(db, rejected!, {})],
      ["reject after reject", () => rejectProposal(db, rejected!)],
    ];
    for (const [label, call] of errors) assert.throws(call, (error: unknown) => error instanceof ConflictError && error.message === "already-decided", label);
    assert.equal(caseCount(db), cases);
    assert.equal(row(db, accepted!).status, "accepted");
    assert.equal(row(db, rejected!).status, "rejected");
    assert.equal(row(db, spare!).status, "pending");
  });
});

test("AC68: an invalid edit on an already decided proposal answers already-decided, not the field error (the order of checks)", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{}, {}]);
    rejectProposal(db, id!);
    assert.throws(() => acceptProposal(db, id!, { steps: [{ action: "", expected: "" }] }), (error: unknown) => error instanceof ConflictError && error.message === "already-decided");
  });
});

// ---------------------------------------------------------------- job leaves review

test("AC63 job: the job stays in review while a proposal is pending and becomes accepted at the last decision when one was accepted", async () => {
  await withDb((db) => {
    const w = world(db);
    const [a, b, c] = add(w, [{}, {}, {}]);
    rejectProposal(db, a!);
    assert.equal(statusOf(db, w.jobId), "review");
    acceptProposal(db, b!, {});
    assert.equal(statusOf(db, w.jobId), "review");
    rejectProposal(db, c!);
    assert.equal(statusOf(db, w.jobId), "accepted");
    assert.ok(listJobEvents(db, w.jobId).some((event) => event.code === "queue-done"));
  });
});

test("job: all rejected closes the job as rejected; a single accepted proposal closes it as accepted", async () => {
  await withDb((db) => {
    const w = world(db);
    const [a, b] = add(w, [{}, {}]);
    rejectProposal(db, a!);
    rejectProposal(db, b!);
    assert.equal(statusOf(db, w.jobId), "rejected");
    const other = job(db, w.pid, w.documentId);
    const [only] = add(w, [{}], other);
    acceptProposal(db, only!, {});
    assert.equal(statusOf(db, other), "accepted");
  });
});

test("job: settleJob never closes a job with a pending proposal, leaves running, cancelled and failed jobs as they are, and only touches its own job", async () => {
  await withDb((db) => {
    const w = world(db);
    add(w, [{}]);
    settleJob(db, w.jobId);
    assert.equal(statusOf(db, w.jobId), "review");
    for (const status of ["running", "cancelled", "failed"]) {
      const own = job(db, w.pid, w.documentId, status);
      const [a, b] = add(w, [{}, {}], own);
      rejectProposal(db, a!);
      acceptProposal(db, b!, {});
      settleJob(db, own);
      assert.equal(statusOf(db, own), status, status + " keeps its status");
    }
    assert.equal(statusOf(db, w.jobId), "review", "another job was not touched");
  });
});

test("job: a job that ended cancelled keeps its pending proposals readable and decidable", async () => {
  await withDb((db) => {
    const w = world(db);
    const cancelled = job(db, w.pid, w.documentId, "cancelled");
    const [a] = add(w, [{}], cancelled);
    assert.equal(list(w, cancelled, "pending").length, 1);
    acceptProposal(db, a!, {});
    assert.equal(statusOf(db, cancelled), "cancelled");
    assert.equal(caseCount(db), 1);
  });
});

// ---------------------------------------------------------------- 73: the checks on a proposal

const outcomes = (item: Json) => Object.fromEntries(item.checks.map((check: Json) => [check.id, check.outcome]));

test("AC73: a proposal carries S1 to S7 and B1 in catalogue order, each with its rule; the 061a checks without requirement or flow context", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{}]);
    const [shown] = list(w);
    assert.equal(shown.id, id);
    assert.deepEqual(shown.checks.map((check: Json) => check.id), ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "B1"]);
    assert.deepEqual(shown.checks.map((check: Json) => check.rule), [1, 2, 3, 4, 5, 6, 10, 7]);
    assert.deepEqual(Object.values(outcomes(shown)), ["met", "met", "met", "met", "met", "met", "met", "met"]);
    for (const check of shown.checks) assert.ok(check.hint, check.id);
  });
});

test("AC73: rule 1 not met on an empty title or objective; heuristic flag on 'and' or a title under 10 characters", async () => {
  await withDb((db) => {
    const w = world(db);
    const [emptyObjective, emptyTitle, joined, short] = add(w, [
      { content: content("a", { objective: "" }) },
      { content: content("b", { title: "" }) },
      { content: content("c", { title: "Sign in and sign out of the app" }) },
      { content: content("d", { title: "Short" }) },
    ]);
    assert.equal(outcomes(find(w, emptyObjective!)).S1, "not-met");
    assert.equal(outcomes(find(w, emptyTitle!)).S1, "not-met");
    for (const id of [joined!, short!]) {
      const s1 = find(w, id).checks.find((check: Json) => check.id === "S1");
      assert.deepEqual([s1.outcome, s1.heuristic], ["flag", true], id);
    }
  });
});

test("AC73: rules 2, 4, 5, 7 are met or not met by computation (S2, S4, S5, B1)", async () => {
  await withDb((db) => {
    const w = world(db);
    const [noExpected, noSteps, noData, noPre, noPost] = add(w, [
      { content: content("a", { steps: [{ action: "Do it", data: "", expected: "" }] }) },
      { content: content("b", { steps: [] }) },
      { content: content("c", { testData: [] }) },
      { content: content("d", { preconditions: [] }) },
      { content: content("e", { postconditions: [] }) },
    ]);
    assert.equal(outcomes(find(w, noExpected!)).S2, "not-met");
    assert.equal(outcomes(find(w, noSteps!)).S2, "not-met");
    assert.equal(outcomes(find(w, noData!)).S4, "not-met");
    assert.equal(outcomes(find(w, noPre!)).S5, "not-met");
    assert.equal(outcomes(find(w, noPost!)).S5, "not-met");
    // Step data alone satisfies rule 4.
    const [stepData] = add(w, [{ content: content("f", { testData: [], steps: [{ action: "Type the name", data: "name: Ada", expected: "The name is shown" }] }) }]);
    assert.equal(outcomes(find(w, stepData!)).S4, "met");
  });
});

test("AC73: heuristic flags S3 (vague expected result), S6 (another case key), S7 (several sentences, selector text) are labelled heuristic and are flags, never not-met", async () => {
  await withDb((db) => {
    const w = world(db);
    createCase(db, w.pid, { key: "TC-14", title: "An existing case to be named", requirementKeys: ["R-1"] });
    const [vague, named, sentences, xpath] = add(w, [
      { content: content("a", { steps: [{ action: "Open the page", data: "", expected: "It works correctly" }] }) },
      { content: content("b", { preconditions: ["Case TC-14 has run before"] }) },
      { content: content("c", { steps: [{ action: "Click Save. Then wait for the banner", data: "", expected: "The banner is shown" }] }) },
      { content: content("d", { steps: [{ action: "Click //div[@id='save']", data: "", expected: "The banner is shown" }] }) },
    ]);
    for (const [id, check] of [[vague, "S3"], [named, "S6"], [sentences, "S7"], [xpath, "S7"]] as const) {
      const found = find(w, id!).checks.find((item: Json) => item.id === check);
      assert.deepEqual([found.outcome, found.heuristic], ["flag", true], check);
    }
  });
});

test("AC73: rule 4 also flags secret-like test data with the label secret-like, and the hint never holds the value", async () => {
  await withDb((db) => {
    const w = world(db);
    const [id] = add(w, [{ content: content("s", { testData: ["password=Hunter2!planted"], steps: [{ action: "Call the API", data: "glpat-planted0123456789", expected: "The call is accepted" }] }) }]);
    const s4 = find(w, id!).checks.find((check: Json) => check.id === "S4");
    assert.deepEqual([s4.outcome, s4.label, s4.heuristic], ["flag", "secret-like", true]);
    for (const hint of find(w, id!).checks.map((check: Json) => check.hint)) assert.ok(!/Hunter2|glpat-/.test(hint), hint);
  });
});

// ---------------------------------------------------------------- 71, 72: duplicates

// 21 words in title + action + expected: 20 bigrams. Replacing two words far apart loses 4 bigrams: 16 shared, Dice 0.8.
const WORDS = Array.from({ length: 19 }, (_, index) => `t${index + 1}`);
const twin = (replace: number[], suffix: string) => ({
  title: WORDS.map((word, index) => (replace.includes(index + 1) ? `${word}${suffix}` : word)).join(" "),
  steps: [{ action: "act", data: "", expected: "exp" }],
});
// The measure with equal data on both sides (TB-067): the data prefix is the same, so only the words decide.
const dice = (a: Json, b: Json) => similarity(caseBigrams({ ...a, testData: ["d"] }), caseBigrams({ ...b, testData: ["d"] }));

test("AC71: similarity of 0.8 is a duplicate and 0.7 is not (the fixture is checked against core's own measure)", async () => {
  const base = twin([], "");
  const atLimit = twin([5, 12], "x");
  const below = twin([5, 10, 15], "y");
  assert.equal(dice(base, atLimit), 0.8);
  assert.ok(Math.abs(dice(base, below) - 0.7) < 1e-9);
  await withDb((db) => {
    const w = world(db);
    createCase(db, w.pid, { key: "TC-14", ...base, preconditions: ["p"], postconditions: ["q"], testData: ["d"], objective: "o", requirementKeys: ["R-1"] });
    // Equal data on both sides (TB-067): different data is never a duplicate.
    const [limit, under] = add(w, [{ content: content("l", { ...atLimit, testData: ["d"] }) }, { content: content("u", { ...below, testData: ["d"] }) }]);
    const limitRow = find(w, limit!);
    assert.ok(limitRow.flags.includes("duplicate"));
    assert.deepEqual(limitRow.duplicateOf, { caseKey: "TC-14", proposalId: null, similarity: 80 });
    const underRow = find(w, under!);
    assert.ok(!underRow.flags.includes("duplicate"));
    assert.equal(underRow.duplicateOf, null);
  });
});

test("AC71: a case of the same requirement is compared; a case of another requirement and a deprecated one are not", async () => {
  await withDb((db) => {
    const w = world(db);
    const same = content("same");
    const shared = { steps: same.steps.map((step: Json) => ({ ...step })), title: same.title, preconditions: ["p"], postconditions: ["q"], testData: same.testData, objective: "o" };
    createCase(db, w.pid, { key: "TC-20", ...shared, requirementKeys: ["R-2"] });
    createCase(db, w.pid, { key: "TC-21", ...shared, status: "deprecated", requirementKeys: ["R-1"] });
    const [id] = add(w, [{ req: "R-1", content: same }]);
    assert.ok(!find(w, id!).flags.includes("duplicate"), "TC-20 links R-2 and TC-21 is deprecated");
    createCase(db, w.pid, { key: "TC-22", ...shared, requirementKeys: ["R-1"] });
    const shown = find(w, id!);
    assert.ok(shown.flags.includes("duplicate"));
    assert.deepEqual(shown.duplicateOf, { caseKey: "TC-22", proposalId: null, similarity: 100 });
  });
});

test("AC71: of two near-identical drafts of one job (any requirement) only the later is flagged, naming the earlier draft; another job's drafts are not compared", async () => {
  await withDb((db) => {
    const w = world(db);
    const same = content("dup");
    const [first, second, third] = add(w, [{ req: "R-1", content: same }, { req: "R-3", content: { ...same } }, { req: "R-2", content: { ...same } }]);
    const other = job(db, w.pid, w.documentId);
    const [elsewhere] = add(w, [{ content: { ...same } }], other);
    const one = find(w, first!);
    assert.ok(!one.flags.includes("duplicate"));
    assert.equal(one.duplicateOf, null);
    for (const id of [second!, third!]) {
      const shown = find(w, id);
      assert.ok(shown.flags.includes("duplicate"), id);
      assert.equal(shown.duplicateOf.caseKey, null);
      assert.ok([first, second].includes(shown.duplicateOf.proposalId), id);
      assert.equal(shown.duplicateOf.similarity, 100);
    }
    assert.equal(find(w, second!).duplicateOf.proposalId, first);
    // The twin of another job is a draft of its own queue: its first twin is the one queued earlier, in the same project but another job.
    assert.ok(!find(w, elsewhere!).flags.includes("duplicate"));
  });
});

test("AC71: a decided draft is no longer a candidate for the drafts after it", async () => {
  await withDb((db) => {
    const w = world(db);
    const same = content("gone");
    const [first, second] = add(w, [{ content: same }, { content: { ...same } }]);
    assert.ok(find(w, second!).flags.includes("duplicate"));
    rejectProposal(db, first!);
    assert.ok(!find(w, second!).flags.includes("duplicate"), "the earlier draft left the queue");
  });
});

test("AC71: the check is deterministic and never stored: two reads are equal and the stored flags hold no 'duplicate'", async () => {
  await withDb((db) => {
    const w = world(db);
    const same = content("det");
    const ids = add(w, [{ content: same, flags: ["assumption"] }, { content: { ...same }, flags: ["unsupported"] }, { content: content("other") }]);
    const one = list(w);
    const two = list(w);
    assert.deepEqual(one, two);
    for (const id of ids) assert.ok(!JSON.parse(row(db, id).flags).includes("duplicate"), id);
    assert.deepEqual(JSON.parse(row(db, ids[1]!).flags), ["unsupported"]);
    assert.deepEqual(find(w, ids[1]!).flags.sort(), ["duplicate", "unsupported"]);
  });
});

test("AC72: a duplicate-flagged draft can be accepted and is created; it is never skipped or merged", async () => {
  await withDb((db) => {
    const w = world(db);
    const same = content("keep");
    const [first, second] = add(w, [{ content: same }, { content: { ...same } }]);
    acceptProposal(db, first!, {});
    assert.ok(find(w, second!).flags.includes("duplicate"), "the first twin became a case of the same requirement");
    const made = acceptProposal(db, second!, {}) as Json;
    assert.equal(made.key, "T-TC-02");
    assert.equal(caseCount(db), 2);
    assert.equal(row(db, second!).status, "accepted");
  });
});

// ---------------------------------------------------------------- 69: accept all clean

test("AC69: accept all clean accepts only clean drafts: no flag, no unmet computed rule, nothing secret-like; each is one case; the response lists keys, failures and skipped", async () => {
  await withDb((db) => {
    const w = world(db);
    createCase(db, w.pid, { key: "TC-14", title: "Existing for a key to name", requirementKeys: ["R-1"] });
    const same = content("twin");
    const [clean1, clean2, heuristic, unsupported, assumption, secretFlag, secretData, noExpected, twinA, twinB] = add(w, [
      { content: content("c1") },
      { req: "R-2", content: content("c2") },
      // A heuristic flag of a check (S6, S3) never blocks: still clean.
      { content: content("h", { preconditions: ["Case TC-14 has run before"], steps: [{ action: "Open", data: "", expected: "It works correctly" }] }) },
      { flags: ["unsupported"], content: content("u") },
      // TB-067: the assumption flag is information; the draft stays clean and is taken.
      { flags: ["assumption"], content: content("a") },
      { flags: ["secret-like"], content: content("s1") },
      { content: content("s2", { testData: ["password=Hunter2!planted"] }) },
      { content: content("n", { steps: [{ action: "Do it", data: "", expected: "" }] }) },
      { content: same },
      { content: { ...same } },
    ]);
    const before = list(w);
    assert.deepEqual(before.filter((item) => item.clean).map((item) => item.id).sort(), [clean1, clean2, heuristic, assumption, twinA].sort());
    const result = acceptClean(db, w.pid, w.jobId) as Json;
    assert.deepEqual(result.failed, []);
    assert.equal(result.created.length, 5);
    assert.equal(result.skipped, 5);
    assert.equal(new Set(result.created).size, 5);
    for (const key of result.created) assert.ok(CASE_KEY.test(key), key);
    assert.deepEqual(
      (listCases(db, w.pid) as Json[]).filter((made) => made.source === "ai").map((made) => made.key).sort(),
      [...result.created].sort(),
    );
    for (const id of [clean1, clean2, heuristic, assumption, twinA]) assert.equal(row(db, id!).status, "accepted", id);
    for (const id of [unsupported, secretFlag, secretData, noExpected, twinB]) assert.equal(row(db, id!).status, "pending", id);
    assert.equal(statusOf(db, w.jobId), "review", "undecided drafts keep the job open");
  });
});

test("AC69: a clean draft whose content the case rules refuse is listed in failed with its field, stays pending, and the others are still accepted", async () => {
  await withDb((db) => {
    const w = world(db);
    const [good, bad] = add(w, [{ content: content("good") }, { content: content("bad", { title: "T".repeat(301) }) }]);
    const result = acceptClean(db, w.pid, w.jobId) as Json;
    assert.equal(result.created.length, 1);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].id, bad);
    assert.equal(result.failed[0].field, "title");
    assert.ok(result.failed[0].error);
    assert.equal(row(db, good!).status, "accepted");
    assert.equal(row(db, bad!).status, "pending");
    assert.equal(caseCount(db), 1);
  });
});

test("AC69: with nothing clean it creates nothing and counts every pending draft as skipped; run again it creates nothing more", async () => {
  await withDb((db) => {
    const w = world(db);
    add(w, [{ flags: ["unsupported"] }, { flags: ["secret-like"] }]);
    assert.deepEqual(acceptClean(db, w.pid, w.jobId), { created: [], failed: [], skipped: 2 });
    const clean = world(db);
    add(clean, [{}]);
    assert.equal((acceptClean(db, clean.pid, clean.jobId) as Json).created.length, 1);
    assert.deepEqual(acceptClean(db, clean.pid, clean.jobId), { created: [], failed: [], skipped: 0 });
    assert.equal(statusOf(db, clean.jobId), "accepted");
  });
});

// ---------------------------------------------------------------- 74, 76: the rules report

test("AC74: 'N of M cases meet every computed rule': M is pending plus accepted drafts whose case exists, rejected are counted apart, N follows rules 1 (not not-met), 2, 4, 5, 7 and 9", async () => {
  await withDb((db) => {
    const w = world(db);
    const same = content("p1");
    const [p1, p2, p3, p4, p5, p6, p7, p8] = add(w, [
      { req: "R-1", content: same }, // meets everything
      { req: "R-2", content: content("p2", { steps: [{ action: "Do it", data: "", expected: "" }] }) }, // rule 2 not met
      { req: "R-3", content: { ...same } }, // duplicate of p1 (rule 9)
      { req: "R-1", content: content("p4") }, // rejected
      { req: "R-2", content: content("p5") }, // accepted, case kept
      { req: "R-3", content: content("p6", { testData: ["token=abc123planted"] }) }, // rule 4 flag secret-like
      { req: "R-1", content: content("p7", { title: "Sign in and sign out p7 flow" }) }, // rule 1 heuristic flag only: still counts
      { req: "R-2", content: content("p8") }, // accepted, case deleted
    ]);
    rejectProposal(db, p4!);
    acceptProposal(db, p5!, {});
    const deleted = acceptProposal(db, p8!, {}) as Json;
    deleteCase(db, deleted.id);
    const report = generationReport(db, w.jobId) as Json;
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.jobId, w.jobId);
    assert.equal(report.documentId, w.documentId);
    assert.equal(report.document, w.documentName);
    assert.deepEqual(report.summary, { meetEveryComputedRule: 3, cases: 6, pending: 5, accepted: 1, rejected: 1, text: "3 of 6 cases meet every computed rule" });
    assert.deepEqual(report.rows.map((item: Json) => item.status).sort(), ["accepted", "pending", "pending", "pending", "pending", "pending"]);
    assert.deepEqual(report.rows.map((item: Json) => item.proposalId).sort(), [p1, p2, p3, p5, p6, p7].sort());
    // The accepted row names its case.
    assert.match(report.rows.find((item: Json) => item.proposalId === p5).caseKey, /^T-TC-\d\d$/);
    assert.equal(report.rows.find((item: Json) => item.proposalId === p1).caseKey, null);
  });
});

test("AC74: each row has eleven results in rule order with checks, outcome, heuristic flag, label and hint; rules 8 and 11 are not checked; rule 9 is the duplicate check", async () => {
  await withDb((db) => {
    const w = world(db);
    createCase(db, w.pid, { key: "TC-14", ...twin([], ""), preconditions: ["p"], postconditions: ["q"], testData: ["d"], objective: "o", requirementKeys: ["R-1"] });
    const same = content("rp");
    const [clean, dupCase, first, second] = add(w, [
      { req: "R-2", content: content("clean") },
      { req: "R-1", content: { ...twin([5, 12], "x"), preconditions: ["p"], postconditions: ["q"], testData: ["d"], objective: "o", priority: "medium", category: "functional", basis: "", assumptions: [] } },
      { req: "R-3", content: same },
      { req: "R-3", content: { ...same } },
    ]);
    const report = generationReport(db, w.jobId) as Json;
    const of = (id: string) => report.rows.find((item: Json) => item.proposalId === id);
    for (const item of report.rows) {
      assert.deepEqual(item.results.map((result: Json) => result.rule), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      for (const result of item.results) assert.deepEqual(Object.keys(result).sort(), ["checks", "heuristic", "hint", "label", "outcome", "rule"], String(result.rule));
      for (const rule of [8, 11]) {
        const result = item.results.find((entry: Json) => entry.rule === rule);
        assert.deepEqual([result.checks, result.outcome, result.heuristic], [[], "not-checked", false], "rule " + rule);
      }
    }
    const rule = (id: string, number: number) => of(id).results.find((result: Json) => result.rule === number);
    assert.deepEqual([rule(clean!, 9).checks, rule(clean!, 9).outcome], [["duplicate"], "met"]);
    assert.deepEqual([rule(clean!, 1).checks, rule(clean!, 2).checks, rule(clean!, 7).checks, rule(clean!, 10).checks], [["S1"], ["S2"], ["B1"], ["S7"]]);
    assert.equal(rule(dupCase!, 9).outcome, "not-met");
    assert.match(rule(dupCase!, 9).hint, /^similar to TC-14 \(80%\)$/);
    assert.equal(rule(first!, 9).outcome, "met");
    assert.equal(rule(second!, 9).outcome, "not-met");
    assert.match(rule(second!, 9).hint, /^similar to another draft \(100%\)$/);
  });
});

test("AC74: the rule list carries the rule text and kind (1, 4 computed-and-heuristic; 2, 5, 7, 9 computed; 3, 6, 10 heuristic; 8, 11 person)", async () => {
  await withDb((db) => {
    const w = world(db);
    add(w, [{}]);
    const report = generationReport(db, w.jobId) as Json;
    assert.deepEqual(report.rules.map((item: Json) => item.rule), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const kinds = Object.fromEntries(report.rules.map((item: Json) => [item.rule, item.kind]));
    assert.deepEqual(kinds, { 1: "computed-and-heuristic", 2: "computed", 3: "heuristic", 4: "computed-and-heuristic", 5: "computed", 6: "heuristic", 7: "computed", 8: "person", 9: "computed", 10: "heuristic", 11: "person" });
    for (const item of report.rules) assert.ok(item.text.length > 10, String(item.rule));
  });
});

test("AC74: a secret-like title is masked, and no planted test data, step data, precondition, requirement text or secret appears in the report", async () => {
  await withDb((db) => {
    const w = world(db);
    db.prepare("UPDATE requirements SET body = ? WHERE id = ?").run("Requirement body with Planted-Requirement-Text.", w.req["R-1"]!);
    add(w, [
      { content: content("m", { title: "Login with password=Hunter2planted works", testData: ["password=Hunter2planted"], preconditions: ["Precondition Planted-Pre"], steps: [{ action: "Call", data: "glpat-plantedtoken0123", expected: "Accepted" }] }) },
    ]);
    const report = generationReport(db, w.jobId) as Json;
    const text = JSON.stringify(report);
    for (const planted of ["Hunter2planted", "glpat-planted", "Planted-Pre", "Planted-Requirement-Text"]) assert.ok(!text.includes(planted), planted);
    assert.equal(report.rows[0].title, "[secret-like title]");
  });
});

test("AC76: the 29119-3 mapping lists the twelve information items in order, 'not recorded' for four, and never says 'conforms to'", () => {
  const items = (MAPPING_29119 as Json[]).map((entry) => [String(entry.item).toLowerCase(), String(entry.field).toLowerCase()]);
  assert.deepEqual(items, [
    ["identifier", "key"],
    ["objective", "title and objective"],
    ["priority", "priority"],
    ["traceability", "requirements with section anchor, and risks"],
    ["preconditions", "preconditions"],
    ["inputs", "test data and step data"],
    ["expected results", "expected result per step"],
    ["actual results", "not recorded"],
    ["environmental needs", "not recorded"],
    ["special procedural requirements", "not recorded"],
    ["intercase dependencies", "not recorded"],
    ["postconditions", "postconditions"],
  ]);
  assert.doesNotMatch(JSON.stringify(MAPPING_29119), /conforms to/i);
});

test("AC76: the report holds the mapping and the note with 'mapped to' and 'an aid, not an audit result'", async () => {
  await withDb((db) => {
    const w = world(db);
    add(w, [{}]);
    const report = generationReport(db, w.jobId) as Json;
    assert.equal(report.mapping.length, 12);
    assert.equal(report.mappingNote, "Test Bench fields mapped to the test case specification information items of ISO/IEC/IEEE 29119-3. The mapping is an aid, not an audit result.");
    assert.doesNotMatch(JSON.stringify(report), /conforms to/i);
  });
});

// ---------------------------------------------------------------- 78, 79, 83: coverage

const run = (db: Db, pid: string, caseKey: string, status: string, at: string) => {
  const id = `RUN-${at.replace(/[-:.]/g, "")}-${String(++counter).padStart(8, "0")}`;
  db.prepare("INSERT INTO runs (id, project_id, label, status, source, created_at) VALUES (?, ?, 'r', 'finished', 'native', ?)").run(id, pid, at);
  db.prepare("INSERT INTO results (run_id, seq, case_id, title, status) VALUES (?, 0, ?, 't', ?)").run(id, caseKey, status);
};
const manual = (db: Db, pid: string, caseId: string, status: string, at: string) => {
  const cycle = `cy-${++counter}`;
  db.prepare("INSERT INTO cycles (id, project_id, name, created_at) VALUES (?, ?, ?, ?)").run(cycle, pid, cycle, at);
  db.prepare("INSERT INTO cycle_items (cycle_id, case_id, seq, case_version, status, executed_at) VALUES (?, ?, 0, 1, ?, ?)").run(cycle, caseId, status, at);
};

test("AC78 AC79: each requirement of the document shows its cases, techniques, latest result and pending drafts; zero cases is 'No cases'; the summary counts covered requirements", async () => {
  await withDb((db) => {
    const w = world(db);
    createCase(db, w.pid, { key: "TC-01", title: "First", tags: ["technique:negative", "other"], requirementKeys: ["R-1"] });
    const b = createCase(db, w.pid, { key: "TC-02", title: "Second", tags: ["technique:boundary-values"], requirementKeys: ["R-1", "R-2"] });
    createCase(db, w.pid, { key: "TC-03", title: "Gone", status: "deprecated", tags: ["technique:security"], requirementKeys: ["R-3"] });
    run(db, w.pid, "TC-01", "passed", "2026-03-01T10:00:00.000Z");
    manual(db, w.pid, b.id, "failed", "2026-03-02T10:00:00.000Z");
    add(w, [{ req: "R-3" }, { req: "R-3" }, { req: "R-1" }]);
    const coverage = documentCoverage(db, w.pid, w.documentId) as Json;
    assert.equal(coverage.schemaVersion, 1);
    assert.deepEqual(coverage.document, { id: w.documentId, name: w.documentName });
    assert.deepEqual([coverage.covered, coverage.total, coverage.summary], [2, 3, "2 of 3 requirements covered"]);
    assert.deepEqual(coverage.requirements.map((item: Json) => item.key), ["R-1", "R-2", "R-3"]);
    const [r1, r2, r3] = coverage.requirements;
    assert.deepEqual([r1.title, r1.anchor, r1.cases, r1.caseKeys.sort(), r1.techniques.sort(), r1.pending, r1.flag], ["Title R-1", "§1", 2, ["TC-01", "TC-02"], ["boundary-values", "negative"], 1, null]);
    // The newest of the automated and the manual result of the linked cases.
    assert.deepEqual(r1.latest, { status: "failed", at: "2026-03-02T10:00:00.000Z", caseKey: "TC-02", source: "manual" });
    assert.deepEqual([r2.cases, r2.caseKeys, r2.techniques, r2.pending, r2.flag], [1, ["TC-02"], ["boundary-values"], 0, null]);
    assert.deepEqual(r2.latest, { status: "failed", at: "2026-03-02T10:00:00.000Z", caseKey: "TC-02", source: "manual" });
    // Only a deprecated case and two pending drafts: not covered, and the drafts do not count as cases.
    assert.deepEqual([r3.cases, r3.caseKeys, r3.techniques, r3.latest, r3.pending, r3.flag], [0, [], [], null, 2, "No cases"]);
  });
});

test("AC78: the newer of an automated and a manual result wins, either way round", async () => {
  await withDb((db) => {
    const w = world(db);
    const a = createCase(db, w.pid, { key: "TC-01", title: "First", requirementKeys: ["R-1"] });
    const b = createCase(db, w.pid, { key: "TC-02", title: "Second", requirementKeys: ["R-2"] });
    manual(db, w.pid, a.id, "failed", "2026-03-01T10:00:00.000Z");
    run(db, w.pid, "TC-01", "passed", "2026-03-05T10:00:00.000Z");
    run(db, w.pid, "TC-02", "failed", "2026-03-01T10:00:00.000Z");
    manual(db, w.pid, b.id, "passed", "2026-03-05T10:00:00.000Z");
    const [r1, r2] = (documentCoverage(db, w.pid, w.documentId) as Json).requirements;
    assert.deepEqual(r1.latest, { status: "passed", at: "2026-03-05T10:00:00.000Z", caseKey: "TC-01", source: "automated" });
    assert.deepEqual(r2.latest, { status: "passed", at: "2026-03-05T10:00:00.000Z", caseKey: "TC-02", source: "manual" });
  });
});

test("AC79: a document with no case at all is 0 of Y and every row says No cases", async () => {
  await withDb((db) => {
    const w = world(db);
    const coverage = documentCoverage(db, w.pid, w.documentId) as Json;
    assert.deepEqual([coverage.covered, coverage.total, coverage.summary], [0, 3, "0 of 3 requirements covered"]);
    assert.deepEqual(coverage.requirements.map((item: Json) => item.flag), ["No cases", "No cases", "No cases"]);
  });
});

test("AC78: only requirements of the document are listed, even when a case links a requirement of another document", async () => {
  await withDb((db) => {
    const w = world(db);
    const other = createDocument(db, w.pid, { name: "other.md", format: "md", sha256: SHA, size: 1, prefix: "O", rows: [{ key: "O-1", title: "Other", anchor: "§9", text: "x" }] });
    createCase(db, w.pid, { key: "TC-01", title: "Links both", requirementKeys: ["R-1", "O-1"] });
    const coverage = documentCoverage(db, w.pid, w.documentId) as Json;
    assert.deepEqual(coverage.requirements.map((item: Json) => item.key), ["R-1", "R-2", "R-3"]);
    assert.deepEqual((documentCoverage(db, w.pid, other.id) as Json).requirements.map((item: Json) => [item.key, item.cases]), [["O-1", 1]]);
  });
});

test("AC83: a case without a requirement link is not in the matrix and a read changes nothing of it", async () => {
  await withDb((db) => {
    const w = world(db);
    const loose = createCase(db, w.pid, { key: "TC-77", title: "Not linked", tags: ["technique:negative"] });
    createCase(db, w.pid, { key: "TC-01", title: "Linked", requirementKeys: ["R-1"] });
    const before = JSON.stringify(getCase(db, loose.id));
    const coverage = documentCoverage(db, w.pid, w.documentId) as Json;
    assert.ok(!JSON.stringify(coverage).includes("TC-77"));
    assert.equal(JSON.stringify(getCase(db, loose.id)), before);
  });
});

async function coverageOf(size: number, boundMs?: number) {
  await withDb((db) => {
    const pid = createProject(db, { name: unique("Big") }).id;
    createDocument(db, pid, {
      name: "big.md",
      format: "md",
      sha256: SHA,
      size: 10,
      prefix: "B",
      rows: Array.from({ length: size }, (_, index) => ({ key: `B-${index + 1}`, title: "Title " + (index + 1), anchor: "§" + (index + 1), text: "The system shall do " + (index + 1) + "." })),
    });
    const documentId = (db.prepare("SELECT id FROM documents WHERE project_id = ?").get(pid) as { id: string }).id;
    for (let index = 1; index <= size; index++) {
      const made = createCase(db, pid, { key: `K-${index}`, title: "Case " + index, tags: ["technique:negative"], requirementKeys: [`B-${index}`] });
      if (index % 2) run(db, pid, `K-${index}`, "passed", "2026-03-01T10:00:00.000Z");
      else manual(db, pid, made.id, "failed", "2026-03-02T10:00:00.000Z");
    }
    const started = process.cpuUsage();
    const coverage = documentCoverage(db, pid, documentId) as Json;
    const spent = process.cpuUsage(started);
    const ms = (spent.user + spent.system) / 1000;
    assert.equal(coverage.requirements.length, size);
    assert.equal(coverage.covered, size);
    if (boundMs !== undefined) assert.ok(ms < boundMs, `coverage took ${Math.round(ms)} ms of CPU`);
  });
}

test("AC81: coverage of 50 requirements with cases, results and drafts lists every row as covered", () => coverageOf(50));

test("PERF: AC81: coverage of 500 requirements with cases, results and drafts takes under 2 s of CPU time (no per-row queries)", () => coverageOf(500, 2000));

async function listDrafts(count: number, boundMs?: number) {
  await withDb((db) => {
    const w = world(db);
    const same = content("many");
    add(w, Array.from({ length: count }, (_, index) => ({ req: ["R-1", "R-2", "R-3"][index % 3], content: { ...same, title: same.title + " v" + (index % 4) } })));
    const started = process.cpuUsage();
    const shown = list(w);
    const spent = process.cpuUsage(started);
    const ms = (spent.user + spent.system) / 1000;
    assert.equal(shown.length, count);
    if (boundMs !== undefined) assert.ok(ms < boundMs, `listing took ${Math.round(ms)} ms of CPU`);
  });
}

test("AC71 AC81: reading 30 drafts of one job, all alike, returns every one (duplicates are capped per draft)", () => listDrafts(30));

test("PERF: AC71 AC81: reading 300 drafts of one job, all alike, stays under 2 s of CPU time (duplicates are capped per draft)", () => listDrafts(300, 2000));
