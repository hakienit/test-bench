import { cpus, platform, release, totalmem } from "node:os";
import { expect, test, type Page, type Route } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-058 slice c in a real browser (local mode). There is no real Claude: the job and its drafts are served by `page.route`
// mocks so the queue, the edit dialog, accept all clean and the downloads can be driven end to end (criteria 41, 49, 64, 66,
// 69, 74). The matrix test is real: a Markdown file of 500 headings is loaded through the Documents page, the matrix is opened
// and timed in the browser (criterion 81), then reached by keyboard. The server side of all of this is in
// apps/server/src/tb058c-review.test.ts. Each test makes its own project.

const JOB = "job-e2e-0001";
const DOCUMENT = "33333333-3333-4333-8333-333333333333";
const SCRIPT = "<script>alert(1)</script>";

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, P: `/projects/${project.id}`, id: project.id };
}

const TITLES: Array<[string, number, string]> = [
  ["S1", 1, "Title states one objective"],
  ["S2", 2, "Every step has an action and an expected result"],
  ["S3", 3, "Expected results are observable"],
  ["S4", 4, "Test data is explicit"],
  ["S5", 5, "Preconditions and postconditions are stated"],
  ["S6", 6, "Case is independent of other cases"],
  ["S7", 10, "One action per step, in UI wording"],
  ["B1", 7, "Linked to at least one requirement or risk"],
];
const checks = () => TITLES.map(([id, rule, title]) => ({ id, group: "structure", severity: "major", rule, title, outcome: "met", heuristic: false, label: null, hint: title, steps: [] }));

interface Draft {
  id: string;
  status: "pending" | "accepted" | "rejected";
  caseKey: string | null;
  title: string;
  clean: boolean;
  flags: string[];
  requirementKey: string;
  anchor: string;
}
const content = (draft: Draft) =>
  draft.status === "pending"
    ? {
        title: draft.title, objective: "Objective of " + draft.title, priority: "high", category: "functional", preconditions: ["A user"], testData: ["user: one"],
        steps: [{ action: "Do " + draft.id, data: "", expected: "See " + draft.id }], postconditions: ["Clean up"], basis: "", assumptions: [], checks: checks(),
      }
    : { checks: [] };

/** Serves the job, its drafts, the decisions and the report from memory; returns what the page sent. */
async function mockReview(page: Page, projectId: string, drafts: Draft[], input: Record<string, unknown> = {}) {
  const sent: Array<{ method: string; path: string; body: any }> = [];
  const state = { status: "review" };
  const settle = () => {
    if (state.status === "review" && !drafts.some((draft) => draft.status === "pending")) state.status = drafts.some((draft) => draft.status === "accepted") ? "accepted" : "rejected";
  };
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/v1/jobs/" + JOB, (route) =>
    json(route, {
      id: JOB, projectId, scenario: "cases-from-documents", title: "Cases from frd.md", status: state.status, provider: "claude-text", agent: "claude", model: "", costUsd: 0.1,
      input: { documentId: DOCUMENT, requirements: [{ key: "FR-1", sha256: "a" }], techniques: ["negative"], redaction: true, budgetUsd: 2, ...input },
      output: { calls: [{ index: 0, requirements: 1, status: "done", kept: drafts.length, costUsd: 0.1 }], kept: drafts.length, dropped: { notSelected: 0, cut: 0, invalid: 0, rejected: 0 }, stopReason: null },
      errorCode: null, branch: null, baseBranch: null, verifyRunId: null, commitSha: null, mergeRequestUrl: null, createdAt: "2026-05-01T09:00:00Z", events: [],
    }),
  );
  await page.route(`**/api/v1/projects/${projectId}/proposals?*`, (route) =>
    json(
      route,
      drafts.map((draft) => ({
        id: draft.id, jobId: JOB, requirementId: "r1", requirementKey: draft.requirementKey, anchor: draft.anchor, technique: "negative", status: draft.status,
        flags: draft.status === "pending" ? draft.flags : [], duplicateOf: null, clean: draft.status === "pending" && draft.clean, caseKey: draft.caseKey, createdAt: "2026-05-01T09:00:00Z", ...content(draft),
      })),
    ),
  );
  await page.route("**/api/v1/proposals/*/accept", async (route) => {
    const id = route.request().url().split("/").at(-2)!;
    sent.push({ method: "POST", path: "accept:" + id, body: route.request().postDataJSON() });
    const draft = drafts.find((item) => item.id === id)!;
    draft.status = "accepted";
    draft.caseKey = "T-TC-0" + (drafts.filter((item) => item.status === "accepted").length + 0);
    settle();
    await json(route, { id: "c-" + id, key: draft.caseKey, title: draft.title }, 201);
  });
  await page.route("**/api/v1/proposals/*/reject", async (route) => {
    const id = route.request().url().split("/").at(-2)!;
    sent.push({ method: "POST", path: "reject:" + id, body: null });
    drafts.find((item) => item.id === id)!.status = "rejected";
    settle();
    await route.fulfill({ status: 204 });
  });
  await page.route(`**/api/v1/projects/${projectId}/proposals/accept-clean`, async (route) => {
    sent.push({ method: "POST", path: "accept-clean", body: route.request().postDataJSON() });
    const created: string[] = [];
    for (const draft of drafts.filter((item) => item.status === "pending" && item.clean)) {
      draft.status = "accepted";
      draft.caseKey = "T-TC-1" + created.length;
      created.push(draft.caseKey);
    }
    settle();
    await json(route, { created, failed: [], skipped: drafts.filter((item) => item.status === "pending").length });
  });
  await page.route("**/api/v1/jobs/" + JOB + "/report*", (route) =>
    json(route, {
      schemaVersion: 1, jobId: JOB, documentId: DOCUMENT, document: "frd.md", generatedAt: "2026-05-02T09:00:00Z",
      summary: { meetEveryComputedRule: 1, cases: 1, pending: 1, accepted: 0, rejected: 0, text: "1 of 1 cases meet every computed rule" },
      rules: Array.from({ length: 11 }, (_, index) => ({ rule: index + 1, text: "Rule text " + (index + 1), kind: "computed" })),
      rows: [{ proposalId: "x", status: "pending", caseKey: null, requirementKey: "FR-1", anchor: "§1", technique: "negative", title: SCRIPT, results: Array.from({ length: 11 }, (_, index) => ({ rule: index + 1, checks: [], outcome: "met", heuristic: false, label: null, hint: "ok" })) }],
      mapping: [{ item: "identifier", field: "Key" }, { item: "actual results", field: "not recorded" }],
      mappingNote: "Test Bench fields mapped to the test case specification information items of ISO/IEC/IEEE 29119-3. The mapping is an aid, not an audit result.",
    }),
  );
  return sent;
}

const draftOf = (id: string, title: string, over: Partial<Draft> = {}): Draft => ({ id, status: "pending", caseKey: null, title, clean: true, flags: [], requirementKey: "FR-1", anchor: "§3.2.1", ...over });

test("AC64 AC66 AC69 AC41 AC49: review a document job with the keyboard: accept, edit and accept, accept all clean, reject, until every draft is decided; a <script> title stays text", async ({ page }) => {
  test.setTimeout(120_000);
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  const { call, P, id } = await start(page, "Review queue flow");
  const drafts = [
    draftOf("p1", "First clean draft"),
    draftOf("p2", SCRIPT + " <img src=x onerror=alert(2)>", { flags: ["unsupported"], clean: false, requirementKey: "FR-2", anchor: "§4.1" }),
    draftOf("p3", "Third draft to edit"),
    draftOf("p4", "Fourth clean draft"),
  ];
  const sent = await mockReview(page, id, drafts, { instructionLike: true });
  await page.goto(`/#/ai/jobs/${JOB}`);

  // Criterion 41: the warning; generation was allowed, the drafts are still there to read.
  await expect(page.getByText("This document contains text that looks like instructions to an AI")).toBeVisible();
  // Criterion 64: grouped by requirement, with the anchor.
  const fr1 = page.getByRole("region", { name: "Requirement FR-1" });
  const fr2 = page.getByRole("region", { name: "Requirement FR-2" });
  await expect(fr1.getByRole("heading", { name: /FR-1.*§3\.2\.1/ })).toBeVisible();
  await expect(fr2.getByRole("heading", { name: /FR-2.*§4\.1/ })).toBeVisible();
  await expect(fr1.getByText("First clean draft", { exact: true })).toBeVisible();
  await expect(fr1.getByText("Negative testing").first()).toBeVisible();
  await expect(fr2.getByText("basis not found in the document")).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept all clean (3)" })).toBeVisible();

  // Criterion 49: the title is text; nothing ran, no element was made from it.
  await expect(fr2.getByText(SCRIPT, { exact: false }).first()).toBeVisible();
  expect(await page.locator("main script, main img[src='x']").count()).toBe(0);

  // Keyboard: focus the first Accept and press Enter.
  await fr1.getByRole("button", { name: "Accept", exact: true }).first().focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Accepted as T-TC-/)).toBeVisible();
  expect(sent.filter((item) => item.path.startsWith("accept:"))).toEqual([{ method: "POST", path: "accept:p1", body: {} }]);
  await expect(fr1.getByText("First clean draft", { exact: true })).toHaveCount(0); // decided drafts show one line, no content

  // Criterion 66: Edit and accept sends the edited fields only, never a key, status or source.
  await fr1.getByRole("button", { name: "Edit and accept" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue("Third draft to edit");
  await expect(dialog.getByRole("textbox", { name: "Key" })).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Third draft, edited");
  await dialog.getByRole("button", { name: "Accept with edits" }).click();
  await expect(dialog).toBeHidden();
  const edited = sent.find((item) => item.path === "accept:p3")!;
  expect(edited.body.edits.title).toBe("Third draft, edited");
  for (const forbidden of ["key", "status", "source", "tags", "requirementKeys", "executionType"]) expect(Object.keys(edited.body.edits), forbidden).not.toContain(forbidden);

  // Criterion 69: only the clean draft is taken, the answer lists the keys.
  await page.getByRole("button", { name: "Accept all clean (1)" }).click();
  await expect(page.getByText(/Created 1 case: T-TC-10/)).toBeVisible();
  expect(sent.find((item) => item.path === "accept-clean")!.body).toEqual({ jobId: JOB });

  // Reject the last one: every draft is decided and the job says so.
  await fr2.getByRole("button", { name: "Reject" }).click();
  await expect(page.getByText("Every draft is decided.")).toBeVisible();
  expect(sent.at(-1)!.path).toBe("reject:p2");
  // Criterion 74: the report is on the page with both downloads.
  await expect(page.getByText("1 of 1 cases meet every computed rule")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download CSV" })).toHaveAttribute("href", `/api/v1/jobs/${JOB}/report?format=csv`);
  await expect(page.getByRole("link", { name: "Download JSON" })).toHaveAttribute("href", `/api/v1/jobs/${JOB}/report?format=json`);
  expect(dialogs, "no script of the model's text ran").toEqual([]);
  expect(await call("GET", P + "/cases"), "the mocked decisions made no real case").toEqual([]);
  await axe(page);
});

test("AC49 AC74: the report table shows a <script> title as text and the mapping says 'mapped to'", async ({ page }) => {
  test.setTimeout(120_000);
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  const { id } = await start(page, "Review report text");
  await mockReview(page, id, [draftOf("p1", "Waiting draft")]);
  await page.goto(`/#/ai/jobs/${JOB}`);
  const table = page.getByRole("table", { name: "Rules report" });
  await expect(table).toBeVisible();
  await expect(table.getByText(SCRIPT, { exact: false })).toBeVisible();
  expect(await page.locator("main script").count()).toBe(0);
  await page.getByText("Mapping to ISO/IEC/IEEE 29119-3").click();
  await expect(page.getByText(/mapped to the test case specification information items/)).toBeVisible();
  expect(await page.locator("main").innerText()).not.toMatch(/conforms to/i);
  expect(dialogs).toEqual([]);
});

// ---------------------------------------------------------------- 81: the matrix of 500 requirements

const MD = Array.from({ length: 500 }, (_, index) => `# Requirement ${index + 1}\n\nThe system shall keep value ${index + 1} unchanged.\n`).join("\n");

test("AC81 AC78 AC79: the matrix of a document with 500 requirements opens within 2 s (measured in the browser) and is operable by keyboard", async ({ page, browserName }) => {
  test.setTimeout(240_000);
  const { call, P } = await start(page, "Coverage 500");
  await page.goto("/#/documents");
  await expect(page.getByRole("heading", { level: 1, name: "Requirement documents", exact: true })).toBeVisible();
  await page.getByLabel("Document to load", { exact: true }).setInputFiles({ name: "big.md", mimeType: "application/octet-stream", buffer: Buffer.from(MD) });
  await expect(page.getByText("Preview: big.md")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Loaded big.md: 500 requirements created." })).toBeVisible({ timeout: 60_000 });

  const documents = (await call("GET", P + "/documents")) as Array<{ id: string; name: string }>;
  const documentId = documents.find((item) => item.name === "big.md")!.id;
  const requirements = (await call("GET", P + "/requirements")) as Array<{ id: string; key: string; documentId: string | null }>;
  const mine = requirements.filter((item) => item.documentId === documentId);
  expect(mine).toHaveLength(500);
  // Two cases, so that rows hold something to tab to; the other 498 are flagged "No cases".
  for (const [index, requirement] of [mine[0]!, mine[1]!].entries())
    await call("POST", P + "/cases", { key: "COV-" + (index + 1), title: "Case for " + requirement.key, requirementKeys: [requirement.key], status: "draft" });

  // Opening the matrix: from the hash change to the 500th row on screen, in the browser's own clock.
  await page.goto("/");
  const ms = await page.evaluate(async (target) => {
    const started = performance.now();
    location.hash = target;
    await new Promise<void>((done, fail) => {
      const limit = performance.now() + 30_000;
      const check = () => {
        if (document.querySelectorAll('table[aria-label="Requirement coverage"] tbody tr').length >= 500) done();
        else if (performance.now() > limit) fail(new Error("the 500 rows did not appear within 30 s"));
        else requestAnimationFrame(check);
      };
      check();
    });
    return performance.now() - started;
  }, `#/documents/${documentId}/coverage`);
  const machine = `${cpus()[0]?.model.trim()} x${cpus().length}, ${Math.round(totalmem() / 2 ** 30)} GiB, ${platform()} ${release()}, ${browserName}`;
  console.log(`TB-058c AC81: the 500-requirement matrix rendered in ${Math.round(ms)} ms on ${machine}`);
  test.info().annotations.push({ type: "AC81 time", description: `${Math.round(ms)} ms on ${machine}` });
  expect(ms, `the matrix took ${Math.round(ms)} ms on ${machine}`).toBeLessThan(2000);

  await expect(page.getByText("2 of 500 requirements covered")).toBeVisible();
  const rows = page.locator('table[aria-label="Requirement coverage"] tbody tr');
  await expect(rows).toHaveCount(500);
  await expect(rows.filter({ hasText: "No cases" })).toHaveCount(498);

  // Keyboard: Tab reaches the CSV link, then the case links of the rows; Enter on a case link opens that case.
  await page.locator("main h1").first().focus();
  const csv = page.getByRole("link", { name: /Download CSV/ });
  for (let step = 0; step < 40 && !(await csv.evaluate((element) => element === document.activeElement)); step++) await page.keyboard.press("Tab");
  await expect(csv).toBeFocused();
  const link = page.locator('table[aria-label="Requirement coverage"] a', { hasText: "COV-1" });
  for (let step = 0; step < 15 && !(await link.evaluate((element) => element === document.activeElement)); step++) await page.keyboard.press("Tab");
  await expect(link).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/cases\?.*case=COV-1/);

  // The drawer link of a case lands on its row, focused.
  await page.goto(`/#/documents/${documentId}/coverage?requirement=${mine[249]!.key}`);
  await expect(rows).toHaveCount(500, { timeout: 15_000 });
  await expect(page.locator(":focus")).toHaveAttribute("id", "requirement-" + mine[249]!.id);
  await axe(page);
});
