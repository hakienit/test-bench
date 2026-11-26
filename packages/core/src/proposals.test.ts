// TB-058c unit checks: case keys of accepted proposals, how a document job settles, `clean`, duplicate ordering, the rules
// report and the coverage matrix.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acceptClean,
  acceptProposal,
  caseStem,
  closest,
  ConflictError,
  coverageCsvRows,
  createCase,
  createDocument,
  createJob,
  createProject,
  createRun,
  deleteRequirement,
  deleteRequirementRow,
  type Db,
  documentCoverage,
  generationReport,
  getCase,
  getJob,
  InputError,
  insertProposals,
  listAudit,
  listCases,
  listJobEvents,
  listProposals,
  listRequirements,
  nextCaseKey,
  openDb,
  prepareDataDir,
  type ProposalContent,
  rejectedTitles,
  rejectProposal,
  reportCsvRows,
  saveResults,
  settleJob,
  titleHash,
  updateCase,
  updateJob,
} from "./index.ts";

const SHA = "a".repeat(64);

async function withProject(work: (db: Db, projectId: string) => void) {
  const base = await mkdtemp(join(tmpdir(), "tb-proposals-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    work(db, createProject(db, { name: "Proposals" }).id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

const content = (title: string, extra: Partial<ProposalContent> = {}): ProposalContent => ({
  title,
  objective: "Check " + title,
  priority: "high",
  category: "functional",
  preconditions: ["A signed-in clerk"],
  testData: ["amount 5"],
  steps: [{ action: "Open the transfer form and enter " + title, data: "5", expected: "The form shows the amount " + title }],
  postconditions: ["Delete the transfer"],
  basis: "quote",
  assumptions: [],
  ...extra,
});

/** A document with two requirements and a document job in `review`. */
function seed(db: Db, projectId: string, prefix = "fr-") {
  const document = createDocument(db, projectId, {
    name: "frd.v2.md",
    format: "md",
    sha256: SHA,
    size: 10,
    prefix,
    rows: [
      { key: "FR-1", title: "Transfer", anchor: "§1", text: "The system shall transfer." },
      { key: "FR-2", title: "Refund", anchor: "§2", text: "The system shall refund." },
    ],
  });
  const [r1, r2] = listRequirements(db, projectId);
  const job = createJob(db, { projectId, scenario: "cases-from-documents", title: "Cases", provider: "claude-text", agent: "claude", input: { documentId: document.id } });
  updateJob(db, job.id, { status: "review" });
  return { document, r1: r1!, r2: r2!, job };
}

const add = (db: Db, projectId: string, jobId: string | null, requirementId: string, title: string, extra: Partial<ProposalContent> = {}, flags: string[] = []) => {
  insertProposals(db, projectId, jobId, [{ requirementId, technique: "boundary-values", flags, content: content(title, extra) }]);
  return listProposals(db, projectId).find((item) => item.title === title)!.id;
};

test("caseStem: letters and digits of the prefix, upper case, starting with a letter, at most 10; else TC", () => {
  assert.equal(caseStem("fr-"), "FR-TC");
  assert.equal(caseStem("Doc.2"), "DOC2-TC");
  assert.equal(caseStem("ABCDEFGHIJ"), "ABCDEFGHIJ-TC");
  assert.equal(caseStem("ABCDEFGHIJK"), "TC");
  assert.equal(caseStem("1AB"), "TC");
  assert.equal(caseStem(""), "TC");
  assert.equal(caseStem(null), "TC");
});

test("nextCaseKey: one above the highest number of the stem, two digits at least, other stems ignored", async () => {
  await withProject((db, projectId) => {
    assert.equal(nextCaseKey(db, projectId, "FR-TC"), "FR-TC-01");
    for (const key of ["FR-TC-09", "FR-TC-03", "FRX-TC-50", "TC-77"]) createCase(db, projectId, { key, title: key });
    assert.equal(nextCaseKey(db, projectId, "FR-TC"), "FR-TC-10");
    assert.equal(nextCaseKey(db, projectId, "TC"), "TC-78");
  });
});

test("acceptProposal: draft ai case with server-set key, link, tag and folder; edits limited to the field list", async () => {
  await withProject((db, projectId) => {
    const { r1, job } = seed(db, projectId);
    const first = add(db, projectId, job.id, r1.id, "Transfer of the smallest amount");
    const second = add(db, projectId, job.id, r1.id, "Refund over the daily limit is refused");
    const created = acceptProposal(db, first, { title: "Edited title for the transfer", key: "EVIL-1", status: "ready", tags: ["x"], requirementKeys: [] });
    assert.equal(created.key, "FR-TC-01");
    assert.equal(created.title, "Edited title for the transfer");
    assert.equal(created.status, "draft");
    assert.equal(created.source, "ai");
    assert.equal(created.executionType, "manual");
    assert.equal(created.folder, "frd.v2");
    assert.deepEqual(created.tags, ["technique:boundary-values"]);
    assert.deepEqual(created.requirementKeys, ["FR-1"]);
    assert.equal(acceptProposal(db, second).key, "FR-TC-02");
    const audit = listAudit(db, 50).filter((entry) => entry.action === "case.create");
    assert.deepEqual(audit.map((entry) => entry.detail.source), ["ai", "ai"]);
    const accepted = listProposals(db, projectId, { jobId: job.id });
    assert.deepEqual(accepted.map((item) => [item.status, item.caseKey, item.title, item.clean, item.checks.length]), [
      ["accepted", "FR-TC-01", undefined, false, 0],
      ["accepted", "FR-TC-02", undefined, false, 0],
    ]);
  });
});

test("acceptProposal: 404, 409 already-decided, 400 edits, 400 on a case field; a refusal leaves it pending with no case", async () => {
  await withProject((db, projectId) => {
    const { r1, job } = seed(db, projectId);
    const id = add(db, projectId, job.id, r1.id, "Transfer of the smallest amount");
    const refused = (work: () => unknown, field: string, code: string) =>
      assert.throws(work, (error: unknown) => error instanceof InputError && error.field === field && error.code === code);
    assert.throws(() => acceptProposal(db, "00000000-0000-4000-8000-000000000000"), /proposal/);
    refused(() => acceptProposal(db, id, "x"), "edits", "invalid");
    refused(() => acceptProposal(db, id, []), "edits", "invalid");
    refused(() => acceptProposal(db, id, { steps: [{ action: "", expected: "x" }] }), "steps", "required");
    refused(() => acceptProposal(db, id, { priority: "urgent" }), "priority", "invalid");
    assert.equal(listCases(db, projectId).length, 0);
    assert.equal(listProposals(db, projectId)[0]!.status, "pending");
    rejectProposal(db, id);
    assert.throws(() => acceptProposal(db, id), (error: unknown) => error instanceof ConflictError && error.message === "already-decided");
    assert.throws(() => rejectProposal(db, id), (error: unknown) => error instanceof ConflictError && error.message === "already-decided");
    assert.equal(listCases(db, projectId).length, 0);
  });
});

test("settleJob: the job leaves review once nothing is pending; accepted when one was accepted, rejected otherwise", async () => {
  await withProject((db, projectId) => {
    const { r1, job } = seed(db, projectId);
    const a = add(db, projectId, job.id, r1.id, "Transfer of the smallest amount");
    const b = add(db, projectId, job.id, r1.id, "Refund over the daily limit is refused");
    rejectProposal(db, a);
    assert.equal(getJob(db, job.id).status, "review");
    acceptProposal(db, b);
    assert.equal(getJob(db, job.id).status, "accepted");
    assert.deepEqual(listJobEvents(db, job.id).at(-1)!.detail, { accepted: 1, rejected: 1 });
    assert.equal(listJobEvents(db, job.id).at(-1)!.code, "queue-done");

    const other = seed2(db, projectId, r1.id);
    rejectProposal(db, other.proposal);
    assert.equal(getJob(db, other.job).status, "rejected");
  });
});

function seed2(db: Db, projectId: string, requirementId: string, status: "review" | "cancelled" | "running" = "review") {
  const job = createJob(db, { projectId, scenario: "cases-from-documents", title: "Cases 2", provider: "claude-text", agent: "claude", input: {} });
  updateJob(db, job.id, { status });
  const proposal = add(db, projectId, job.id, requirementId, "Another proposal " + job.id);
  return { job: job.id, proposal };
}

test("settleJob: cancelled and running jobs keep their status; their proposals stay decidable", async () => {
  await withProject((db, projectId) => {
    const { r1 } = seed(db, projectId);
    const cancelled = seed2(db, projectId, r1.id, "cancelled");
    rejectProposal(db, cancelled.proposal);
    assert.equal(getJob(db, cancelled.job).status, "cancelled");
    const running = seed2(db, projectId, r1.id, "running");
    acceptProposal(db, running.proposal);
    assert.equal(getJob(db, running.job).status, "running");
    // The generation's end runs settleJob in its transaction: decided while running, it closes at once.
    updateJob(db, running.job, { status: "review" });
    settleJob(db, running.job);
    assert.equal(getJob(db, running.job).status, "accepted");
  });
});

test("clean: stored flags, an unmet check and a secret-like label block; heuristic flags, the assumption flag and the duplicate flag as stated", async () => {
  await withProject((db, projectId) => {
    const { r1, r2, job } = seed(db, projectId);
    add(db, projectId, job.id, r1.id, "Transfer of the smallest amount");
    add(db, projectId, job.id, r1.id, "Short"); // S1 heuristic flag only
    add(db, projectId, job.id, r1.id, "Refund of a partial amount is shown", {}, ["assumption"]); // TB-067: information, no block
    add(db, projectId, job.id, r1.id, "Refund of a partial amount is cited", {}, ["assumption", "unsupported"]);
    add(db, projectId, job.id, r2.id, "Refund without postconditions here", { postconditions: [] }); // S5 not met
    add(db, projectId, job.id, r2.id, "Refund with a credential in its data", { testData: ["password=hunter22"] }); // S4 secret-like
    const byTitle = new Map(listProposals(db, projectId, { jobId: job.id }).map((item) => [item.title, item]));
    assert.equal(byTitle.get("Transfer of the smallest amount")!.clean, true);
    assert.equal(byTitle.get("Short")!.clean, true);
    assert.equal(byTitle.get("Short")!.checks.find((check) => check.id === "S1")!.outcome, "flag");
    assert.equal(byTitle.get("Refund of a partial amount is shown")!.clean, true);
    assert.equal(byTitle.get("Refund of a partial amount is cited")!.clean, false);
    assert.equal(byTitle.get("Refund without postconditions here")!.clean, false);
    assert.equal(byTitle.get("Refund with a credential in its data")!.clean, false);
    assert.deepEqual(
      byTitle.get("Short")!.checks.map((check) => [check.id, check.rule]),
      [
        ["S1", 1],
        ["S2", 2],
        ["S3", 3],
        ["S4", 4],
        ["S5", 5],
        ["S6", 6],
        ["S7", 10],
        ["B1", 7],
      ],
    );
  });
});

test("duplicates: only the later of two twin drafts is flagged; a twin of a linked live case names its key; deprecated and other requirements ignored", async () => {
  await withProject((db, projectId) => {
    const { r1, r2, job } = seed(db, projectId);
    const twin = "Transfer of the smallest amount is accepted by the form";
    const first = add(db, projectId, job.id, r2.id, twin);
    const second = add(db, projectId, job.id, r1.id, twin + " today");
    const read = () => new Map(listProposals(db, projectId, { jobId: job.id }).map((item) => [item.id, item]));
    let rows = read();
    assert.equal(rows.get(first)!.duplicateOf, null);
    assert.deepEqual(rows.get(second)!.duplicateOf!.proposalId, first);
    assert.equal(rows.get(second)!.duplicateOf!.caseKey, null);
    assert.ok(rows.get(second)!.duplicateOf!.similarity >= 80);
    assert.ok(rows.get(second)!.flags.includes("duplicate"));
    assert.equal(rows.get(second)!.clean, false);
    // A paged read computes the same flag: the earlier proposals load independent of limit and offset.
    assert.deepEqual(listProposals(db, projectId, { jobId: job.id, limit: 1 })[0]!.duplicateOf, rows.get(second)!.duplicateOf);
    assert.deepEqual([...read().values()], [...rows.values()]);

    // An existing case of r1 with the same text: the proposal of r1 names it; the r2 proposal does not see it.
    const steps = content(twin).steps;
    const live = createCase(db, projectId, { key: "OLD-1", title: twin, steps, testData: ["amount 5"], requirementKeys: ["FR-1"] });
    rejectProposal(db, first);
    rows = read();
    assert.equal(rows.get(second)!.duplicateOf!.caseKey, "OLD-1");
    updateCase(db, live.id, { status: "deprecated" });
    assert.equal(read().get(second)!.duplicateOf, null);
  });
});

test("acceptClean: accepts the clean drafts only, lists the keys, counts the rest as skipped; 400 and 404 on the job", async () => {
  await withProject((db, projectId) => {
    const { r1, job } = seed(db, projectId);
    add(db, projectId, job.id, r1.id, "Transfer of the smallest amount");
    add(db, projectId, job.id, r1.id, "Refund of a partial amount is shown", {}, ["unsupported"]);
    const result = acceptClean(db, projectId, job.id);
    assert.deepEqual(result, { created: ["FR-TC-01"], failed: [], skipped: 1 });
    assert.equal(getCase(db, listCases(db, projectId)[0]!.id).source, "ai");
    assert.throws(() => acceptClean(db, projectId, "nope"), (error: unknown) => error instanceof InputError && error.field === "jobId");
    assert.throws(() => acceptClean(db, projectId, "00000000-0000-4000-8000-000000000000"), /job/);
  });
});

test("rejectedTitles: the requirement and normalised title hash of rejected drafts only", async () => {
  await withProject((db, projectId) => {
    const { r1, r2, job } = seed(db, projectId);
    rejectProposal(db, add(db, projectId, job.id, r1.id, "Transfer of the smallest amount"));
    add(db, projectId, job.id, r2.id, "Pending one is no tombstone");
    const set = rejectedTitles(db, [r1.id, r2.id]);
    assert.deepEqual([...set], [`${r1.id}:${titleHash("transfer  of the SMALLEST amount")}`]);
    assert.equal(rejectedTitles(db, [r2.id]).size, 0);
  });
});

test("generationReport: N of M per decision 8, rule 9 from the duplicate check, masked secret-like titles, 29119-3 mapping, CSV", async () => {
  await withProject((db, projectId) => {
    const { r1, r2, job } = seed(db, projectId);
    const twin = "Transfer of the smallest amount is accepted by the form";
    add(db, projectId, job.id, r1.id, twin);
    add(db, projectId, job.id, r1.id, twin + " today");
    add(db, projectId, job.id, r2.id, "Refund without postconditions here", { postconditions: [] });
    const secret = add(db, projectId, job.id, r2.id, "Login with password=hunter22 works");
    const accepted = add(db, projectId, job.id, r2.id, "Refund of a partial amount is shown");
    acceptProposal(db, accepted);
    rejectProposal(db, add(db, projectId, job.id, r2.id, "Rejected one"));
    const report = generationReport(db, job.id);
    assert.equal(report.summary.text, "3 of 5 cases meet every computed rule");
    assert.deepEqual([report.summary.pending, report.summary.accepted, report.summary.rejected], [4, 1, 1]);
    const duplicate = report.rows.find((row) => row.title === twin + " today")!;
    assert.deepEqual(duplicate.results[8]!.checks, ["duplicate"]);
    assert.equal(duplicate.results[8]!.outcome, "not-met");
    assert.match(duplicate.results[8]!.hint, /^similar to another draft \(\d+%\)$/);
    assert.deepEqual(
      duplicate.results.filter((result) => result.rule === 8 || result.rule === 11).map((result) => result.outcome),
      ["not-checked", "not-checked"],
    );
    assert.equal(report.rows.find((row) => row.proposalId === secret)!.title, "[secret-like title]");
    assert.equal(report.rows.find((row) => row.status === "accepted")!.caseKey, "FR-TC-01");
    assert.equal(report.mapping.length, 12);
    assert.equal(report.mapping.filter((entry) => entry.field === "not recorded").length, 4);
    const csv = reportCsvRows(report);
    assert.equal(csv[0]!.length, 18);
    assert.ok(!JSON.stringify(report).includes("hunter22") && !JSON.stringify(csv).includes("hunter22"));
    assert.ok(!/conforms to/i.test(JSON.stringify(report)));
    // A deleted case drops out of M.
    db.prepare("DELETE FROM cases").run();
    assert.equal(generationReport(db, job.id).summary.cases, 4);
    const other = createJob(db, { projectId, scenario: "cases-from-requirements", title: "x", provider: "p", agent: "a", input: {} });
    assert.throws(() => generationReport(db, other.id), (error: unknown) => error instanceof InputError && error.code === "not-a-document-job");
  });
});

test("documentCoverage: live linked cases, techniques, latest result, pending apart, No cases", async () => {
  await withProject((db, projectId) => {
    const { document, r1, job } = seed(db, projectId);
    createCase(db, projectId, { key: "A-1", title: "Linked", tags: ["technique:negative", "smoke"], requirementKeys: ["FR-1"] });
    const gone = createCase(db, projectId, { key: "A-2", title: "Deprecated", tags: ["technique:security"], requirementKeys: ["FR-1"] });
    updateCase(db, gone.id, { status: "deprecated" });
    createCase(db, projectId, { key: "A-3", title: "Unlinked" });
    add(db, projectId, job.id, r1.id, "Pending draft of FR-2 is not coverage");
    const run = createRun(db, { projectId, suiteId: null, label: "R" });
    saveResults(db, run.id, [{ caseId: "A-1", title: "t", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }]);
    const coverage = documentCoverage(db, projectId, document.id);
    assert.equal(coverage.summary, "1 of 2 requirements covered");
    const [one, two] = coverage.requirements;
    assert.deepEqual([one!.key, one!.cases, one!.caseKeys, one!.techniques, one!.pending, one!.flag], ["FR-1", 1, ["A-1"], ["negative"], 1, null]);
    assert.deepEqual(one!.latest && [one!.latest.status, one!.latest.caseKey, one!.latest.source], ["failed", "A-1", "automated"]);
    assert.deepEqual([two!.key, two!.cases, two!.flag, two!.latest], ["FR-2", 0, "No cases", null]);
    assert.equal(coverageCsvRows(coverage).length, 3);
    assert.throws(() => documentCoverage(db, createProject(db, { name: "Other" }).id, document.id), /document/);
  });
});

async function bigMatrix(size: number, boundMs?: number) {
  await withProject((db, projectId) => {
    const rows = Array.from({ length: size }, (_, index) => ({ key: `BIG-${index}`, title: "Requirement " + index, anchor: "§" + index, text: "Text " + index }));
    const big = createDocument(db, projectId, { name: "big.md", format: "md", sha256: SHA, size: 1, prefix: "BIG", rows });
    for (let index = 0; index < size; index += 2) createCase(db, projectId, { key: `BIG-C${index}`, title: "Case " + index, requirementKeys: [`BIG-${index}`] });
    const before = process.cpuUsage();
    const matrix = documentCoverage(db, projectId, big.id);
    const spent = process.cpuUsage(before);
    assert.equal(matrix.summary, `${size / 2} of ${size} requirements covered`);
    if (boundMs !== undefined) assert.ok((spent.user + spent.system) / 1000 < boundMs, `took ${(spent.user + spent.system) / 1000} ms of CPU`);
  });
}

test("coverage of a document of 50 requirements, every second one with a case, counts them in one pass", () => bigMatrix(50));

test("PERF: coverage of a document of 500 requirements takes under 2 s of CPU time", () => bigMatrix(500, 2000));

test("fix round: deleting a requirement whose proposals were the last pending ones settles the job, by both delete paths", async () => {
  await withProject((db, projectId) => {
    const { r1, r2, job } = seed(db, projectId);
    acceptProposal(db, add(db, projectId, job.id, r1.id, "Transfer of the smallest amount"));
    add(db, projectId, job.id, r2.id, "Refund over the daily limit is refused");
    deleteRequirement(db, r2.id);
    assert.equal(getJob(db, job.id).status, "accepted");
    const other = seed2(db, projectId, r1.id);
    deleteRequirementRow(db, r1.id);
    assert.equal(getJob(db, other.job).status, "rejected");
  });
});

test("fix round: a stem whose highest number has 12 digits takes the lowest free number", async () => {
  await withProject((db, projectId) => {
    for (const key of ["T-TC-999999999999", "T-TC-01", "T-TC-03"]) createCase(db, projectId, { key, title: key });
    assert.equal(nextCaseKey(db, projectId, "T-TC"), "T-TC-02");
  });
});

test("fix round: closest takes the first of equal scores and nothing under the duplicate level", () => {
  const set = (text: string) => new Set(text.split(" "));
  const own = set("a b c d e");
  assert.equal(closest(own, [{ id: 1, bigrams: set("x y z w v") }]), null);
  assert.equal(closest(own, [{ id: 1, bigrams: set("a b c d e") }, { id: 2, bigrams: set("a b c d e") }])!.item.id, 1);
});

async function bulkQueue(count: number, bound?: number) {
  await withProject((db, projectId) => {
    const { r1, job } = seed(db, projectId);
    const template = createCase(db, projectId, { key: "BULK-0", title: "Bulk case", requirementKeys: ["FR-1"] });
    const row = db.prepare("SELECT * FROM cases WHERE id = ?").get(template.id) as Record<string, unknown>;
    const columns = Object.keys(row);
    const insert = db.prepare(`INSERT INTO cases (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
    const link = db.prepare("INSERT INTO case_requirements (case_id, requirement_id) VALUES (?, ?)");
    db.exec("BEGIN");
    for (let index = 1; index < count; index++) {
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const steps = JSON.stringify([{ action: `Open the transfer form number ${index} and enter the amount`, expected: `The form ${index} shows the amount entered` }]);
      insert.run(...columns.map((column) => (column === "id" || column === "share_id" ? id : column === "key" ? `BULK-${index}` : column === "title" ? `Transfer case ${index} of the form` : column === "steps" ? steps : (row[column] as never))));
      link.run(id, r1.id);
    }
    db.exec("COMMIT");
    for (let index = 0; index < 40; index++) add(db, projectId, job.id, r1.id, `Transfer case ${index} of the form today`);
    const cpu = (work: () => unknown) => {
      const before = process.cpuUsage();
      work();
      const spent = process.cpuUsage(before);
      return (spent.user + spent.system) / 1000;
    };
    const queue = cpu(() => listProposals(db, projectId, { jobId: job.id }));
    const report = cpu(() => generationReport(db, job.id));
    if (bound !== undefined) {
      assert.ok(queue < bound, `queue read took ${queue} ms of CPU`);
      assert.ok(report < bound, `report took ${report} ms of CPU`);
    }
    assert.ok(listProposals(db, projectId, { jobId: job.id }).every((item) => item.checks.length === 8));
  });
}

test("fix round: 300 live cases on one requirement keep a queue read and the report working, every draft with its 8 checks", () => bulkQueue(300));

test("PERF: fix round: 10,000 live cases on one requirement keep a queue read and the report cheap", () => bulkQueue(10_000, 500));
