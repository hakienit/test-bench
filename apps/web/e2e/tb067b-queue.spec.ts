import { expect, test, type Page, type Route } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller, setProject } from "./helpers";

// TB-067 slice b in a real browser (local mode), criterion 36: the rules report of a document job says so when its table is wider
// than the card. The job, its draft and its report are served by `page.route` mocks (no model runs). The cue follows what the
// browser measured: the tests wait on the measured state (`scrollWidth` against `clientWidth`) before they look at the text.

const JOB = "job-e2e-0067";
const DOCUMENT = "33333333-3333-4333-8333-333333333333";
const CUE = "The table is wider than the screen: scroll sideways to see the rest.";
const TITLES: Array<[string, number, string]> = [["S1", 1, "Title states one objective"], ["S2", 2, "Every step has an action and an expected result"], ["B1", 7, "Linked to at least one requirement or risk"]];

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const project = (await caller(page)("POST", "/projects", { name: `${name} ${Date.now().toString(36)}` })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return project.id;
}

/** One pending draft and a report with `rules` rule columns, each cell "Not applicable" so the columns have their widest badge. */
async function mock(page: Page, projectId: string, rules: number) {
  const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/v1/jobs/" + JOB, (route) =>
    json(route, {
      id: JOB, projectId, scenario: "cases-from-documents", title: "Cases from frd.md", status: "review", provider: "claude-text", agent: "claude", model: "", costUsd: 0.1,
      input: { documentId: DOCUMENT, requirements: [{ key: "FR-1", sha256: "a" }], techniques: ["negative"], redaction: true, budgetUsd: 2 },
      output: { calls: [{ index: 0, requirements: 1, status: "done", kept: 1, costUsd: 0.1 }], kept: 1, dropped: { notSelected: 0, cut: 0, invalid: 0, rejected: 0 }, stopReason: null },
      errorCode: null, branch: null, baseBranch: null, verifyRunId: null, commitSha: null, mergeRequestUrl: null, createdAt: "2026-05-01T09:00:00Z", events: [],
    }),
  );
  await page.route(`**/api/v1/projects/${projectId}/proposals?*`, (route) =>
    json(route, [
      {
        id: "p1", jobId: JOB, requirementId: "r1", requirementKey: "FR-1", anchor: "§1", technique: "negative", status: "pending", flags: [], duplicateOf: null, clean: true, caseKey: null,
        createdAt: "2026-05-01T09:00:00Z", title: "Waiting draft", objective: "Objective", priority: "high", category: "functional", folder: "frd", preconditions: ["A user"], testData: ["user: one"],
        steps: [{ action: "Do it", data: "", expected: "See it" }], postconditions: ["Clean up"], basis: "", assumptions: [],
        checks: TITLES.map(([id, rule, title]) => ({ id, group: "structure", severity: "major", rule, title, outcome: "met", heuristic: false, label: null, hint: title, steps: [] })),
      },
    ]),
  );
  await page.route("**/api/v1/jobs/" + JOB + "/report*", (route) =>
    json(route, {
      schemaVersion: 1, jobId: JOB, documentId: DOCUMENT, document: "frd.md", generatedAt: "2026-05-02T09:00:00Z",
      summary: { meetEveryComputedRule: 0, cases: 1, pending: 1, accepted: 0, rejected: 0, text: "0 of 1 cases meet every computed rule" },
      rules: Array.from({ length: rules }, (_, index) => ({ rule: index + 1, text: "Rule text " + (index + 1), kind: "computed" })),
      rows: [{ proposalId: "p1", status: "pending", caseKey: null, requirementKey: "FR-1", anchor: "§1", technique: "negative", title: "Waiting draft",
        results: Array.from({ length: rules }, (_, index) => ({ rule: index + 1, checks: [], outcome: "not-applicable", heuristic: false, label: null, hint: "" })) }],
      mapping: [{ item: "identifier", field: "Key" }],
      mappingNote: "Test Bench fields mapped to the test case specification information items of ISO/IEC/IEEE 29119-3. The mapping is an aid, not an audit result.",
    }),
  );
}

/** The scrolling box of the report: the parent of its table. */
const box = (page: Page) => page.getByRole("table", { name: "Rules report" }).locator("xpath=..");
const measure = (page: Page) => box(page).evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));

test("AC36: a rules report of 11 rule columns at 1366x768 shows the cue above the table; when the table fits again the cue goes", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1366, height: 768 });
  const id = await start(page, "Wide rules report");
  await mock(page, id, 11);
  await page.goto(`/#/ai/jobs/${JOB}`);
  await expect(page.getByRole("table", { name: "Rules report" })).toBeVisible();
  // The measured state first: the table really is wider than its box.
  await expect.poll(async () => (await measure(page)).scroll > (await measure(page)).client, { message: "the 11-column table is wider than its box at 1366", timeout: 15_000 }).toBe(true);
  const cue = page.getByText(CUE, { exact: true });
  await expect(cue).toBeVisible();
  // Above the table, not below it.
  const [cueBox, tableBox] = [await cue.boundingBox(), await page.getByRole("table", { name: "Rules report" }).boundingBox()];
  expect(cueBox!.y + cueBox!.height).toBeLessThanOrEqual(tableBox!.y);
  // Fits again on a wide screen: the observed state flips, then the cue goes.
  await page.setViewportSize({ width: 3000, height: 900 });
  await expect.poll(async () => (await measure(page)).scroll <= (await measure(page)).client, { message: "the table fits at 3000 px", timeout: 15_000 }).toBe(true);
  await expect(cue).toBeHidden({ timeout: 15_000 });
});

// The table is at least 56rem (896 px) wide and its box is 764 px at 1366, so a table that fits needs a wider screen.
test("AC36: a rules report that fits its box has no cue", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const id = await start(page, "Narrow rules report");
  await mock(page, id, 3);
  await page.goto(`/#/ai/jobs/${JOB}`);
  await expect(page.getByRole("table", { name: "Rules report" })).toBeVisible();
  await expect.poll(async () => (await measure(page)).scroll <= (await measure(page)).client, { message: "the 3-column table fits its box at 1920", timeout: 15_000 }).toBe(true);
  // Two frames: the observer has had its turn after the table was measured to fit.
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(page.getByText(CUE, { exact: true })).toHaveCount(0);
});
