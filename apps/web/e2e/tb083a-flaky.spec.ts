import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-083a in a real browser, local mode: the Flaky view ranks cases by their 30-day flaky rate and shows it in a column (criterion 16);
// a case's drawer shows the daily rate as a chart and as a table with the same numbers (17) and says so when there is no flaky result
// (18); the drawer's environment choice changes the table (7-10). The rules are proven at the API in apps/server/src/tb083a-flaky.test.ts.
// Data goes through the ingest route (CTRF with the retry flag), so every run is dated today: one point per case; days with no run
// are the chart's gaps, which the server test proves with older runs. A decoy project that sorts first holds flaky results of the
// same case key; the test's project must never show them.

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const dayOf = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

type Outcome = "passed" | "failed" | "flaky";
const ctrf = (tests: Array<[id: string, outcome: Outcome]>) =>
  JSON.stringify({
    reportFormat: "CTRF",
    results: { tests: tests.map(([id, outcome]) => ({ name: "test " + id, status: outcome === "failed" ? "failed" : "passed", duration: 5, ...(outcome === "flaky" ? { flaky: true, retries: 1 } : {}), extra: { caseId: id } })) },
  });

/** A decoy project (flaky FLA01 three times), the test's project with two environments and four uploads, and the page on it. */
async function start(page: Page) {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page);
  const id = unique();
  const upload = async (token: string, tests: Array<[string, Outcome]>, environment?: string) => {
    const query = `?label=${encodeURIComponent("TB083a " + id)}${environment ? "&environment=" + environment : ""}`;
    const reply = await fetch(`${origin}/api/v1/ingest${query}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: ctrf(tests) });
    expect(reply.status, await reply.clone().text()).toBe(201);
  };
  const decoy = (await call("POST", "/projects", { name: "A decoy " + id })) as { id: string };
  const decoyToken = ((await call("POST", `/projects/${decoy.id}/ingest-tokens`, { name: "CI" })) as { token: string }).token;
  for (let i = 0; i < 3; i++) await upload(decoyToken, [["FLA01", "flaky"], ["CLN01", "flaky"]]);
  const project = (await call("POST", "/projects", { name: "Flaky e2e " + id })) as { id: string };
  const P = `/projects/${project.id}`;
  await call("POST", P + "/environments", { name: "Staging", baseUrl: "https://staging.example.test" });
  await call("POST", P + "/environments", { name: "Production", baseUrl: "https://shop.example.test" });
  const token = ((await call("POST", P + "/ingest-tokens", { name: "CI" })) as { token: string }).token;
  // FLA01: 1 flaky of 2 (50%). FLB01 and FLC01: 1 flaky of 4 (25%, a tie, so by key). FLD01 and FLE01: passed, failed, passed, which the view
  // lists for its flips and which have no retry (None). CLN01: clean, not in the view.
  await upload(token, [["FLA01", "flaky"], ["FLB01", "flaky"], ["FLC01", "passed"], ["FLD01", "passed"], ["FLE01", "passed"], ["CLN01", "passed"]], "Staging");
  await upload(token, [["FLA01", "passed"], ["FLB01", "passed"], ["FLC01", "flaky"], ["FLD01", "failed"], ["FLE01", "failed"], ["CLN01", "passed"]]);
  await upload(token, [["FLB01", "passed"], ["FLC01", "passed"], ["FLD01", "passed"], ["FLE01", "passed"], ["CLN01", "passed"]]);
  await upload(token, [["FLB01", "passed"], ["FLC01", "passed"], ["CLN01", "passed"]]);
  // The uploads' run.failed notices are not under test; the 046 spec counts the bell and wants no unread entries from here.
  await call("POST", "/notifications/read-all");
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, project: project.id };
}

const keys = async (table: Locator) => table.locator("tbody tr").evaluateAll((rows) => rows.map((row) => row.querySelector("td")?.textContent?.trim() ?? ""));
const column = async (table: Locator, name: string) => {
  const index = (await table.getByRole("columnheader").allInnerTexts()).findIndex((text) => text.includes(name));
  expect(index, `the "${name}" column`).toBeGreaterThan(-1);
  return index;
};
/** The first match of the day text, waited for: the server's local day, accepted for yesterday too when the run crosses midnight. */
const today = () => new Set([dayOf(new Date()), dayOf(new Date(Date.now() - 60_000))]);

test("AC16: the Flaky view shows 'Flaky rate, 30 days', ranked highest rate first with ties by key, and the rows with no retry (None) after them by key; the other views have no column and ask nothing", async ({ page }) => {
  test.setTimeout(120_000);
  const asked: string[] = [];
  page.on("request", (request) => request.url().includes("/flaky-rates") && asked.push(request.url()));
  await start(page);

  // Not the Flaky view: no ranking request, no column.
  await page.goto("/#/cases");
  const table = page.getByRole("table", { name: "Test cases" });
  await expect(table.getByRole("row").filter({ hasText: "CLN01" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: /Flaky rate/ })).toHaveCount(0);
  expect(asked, "the all-cases view asks no ranking").toEqual([]);

  await page.goto("/#/cases?view=flaky");
  await expect(table.getByRole("columnheader", { name: /Flaky rate, 30 days/ })).toBeVisible();
  await expect.poll(() => keys(table), { timeout: 30_000, message: "the Flaky view's rows in ranking order" }).toEqual(["FLA01", "FLB01", "FLC01", "FLD01", "FLE01"]);
  expect(asked.length, "the Flaky view asks for the ranking").toBeGreaterThan(0);
  const at = await column(table, "Flaky rate, 30 days");
  const cells = await table.locator("tbody tr").evaluateAll((rows, index) => rows.map((row) => row.querySelectorAll("td")[index]?.textContent?.trim()), at);
  // The decoy's FLA01 (3 of 3) is not counted: the project's own is 1 of 2.
  expect(cells).toEqual(["50% (1 of 2)", "25% (1 of 4)", "25% (1 of 4)", "None", "None"]);
  await expect(table.getByRole("row").filter({ hasText: "CLN01" })).toHaveCount(0);
  await axe(page);

  // Back to all cases: the column goes.
  await page.goto("/#/cases");
  await expect(table.getByRole("row").filter({ hasText: "CLN01" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: /Flaky rate/ })).toHaveCount(0);
});

test("AC17: a case's drawer shows 'Flaky rate, last 30 days' as a chart and the same numbers as a table; it opens from the keyboard", async ({ page }) => {
  test.setTimeout(120_000);
  await start(page);
  await page.goto("/#/cases?view=flaky");
  const row = page.getByRole("table", { name: "Test cases" }).getByRole("row").filter({ hasText: "FLA01" });
  await expect(row).toBeVisible();
  // The key is a link: Enter on it opens the drawer, as a keyboard user does.
  await row.getByRole("link", { name: "FLA01" }).focus();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog", { name: "FLA01" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText("Flaky rate, last 30 days")).toBeVisible();

  const grid = drawer.getByRole("grid", { name: "Flaky rate per day" });
  await expect(grid.getByRole("row")).toHaveCount(2, { timeout: 30_000 }); // header and one day
  await expect(grid.getByRole("columnheader")).toHaveText(["Day", "Flaky", "Results", "Rate"]);
  // The Day column is the row header; the other three are cells.
  const day = await grid.getByRole("row").nth(1).getByRole("rowheader").innerText();
  const [flaky, results, rate] = await grid.getByRole("row").nth(1).getByRole("gridcell").allInnerTexts();
  expect(today().has(day), `day ${day}`).toBe(true);
  expect([flaky, results, rate]).toEqual(["1", "2", "50%"]);

  // The chart: a list with a slot per day of the window; the day with a result says it in words, the others say there is none.
  const chart = drawer.getByRole("list", { name: "Flaky rate per day" });
  const slots = chart.getByRole("listitem");
  const count = await slots.count();
  expect(count === 30 || count === 31, `${count} slots from the window start to today`).toBe(true);
  await expect(slots.filter({ hasText: `${day}: 50% flaky, 1 of 2 results` })).toHaveCount(1);
  await expect(slots.filter({ hasText: ": no results" })).toHaveCount(count - 1);
  await axe(page);

  // The same dialog is closed from the keyboard.
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
});

test("AC18: a case with no flaky result in the window says 'No flaky results in the last 30 days', with no chart or table: a clean case and one listed for its flips", async ({ page }) => {
  test.setTimeout(120_000);
  await start(page);
  for (const key of ["CLN01", "FLD01"]) {
    await page.goto("/#/cases?case=" + key);
    const drawer = page.getByRole("dialog", { name: key });
    await expect(drawer.getByText("No flaky results in the last 30 days")).toBeVisible({ timeout: 30_000 });
    await expect(drawer.getByRole("list", { name: "Flaky rate per day" })).toHaveCount(0);
    await expect(drawer.getByRole("grid", { name: "Flaky rate per day" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  }
});

test("AC7 AC9 AC10: the drawer's environment choice changes the table: Staging counts its run, No environment the others, All environments both", async ({ page }) => {
  test.setTimeout(120_000);
  await start(page);
  await page.goto("/#/cases?case=FLA01");
  const drawer = page.getByRole("dialog", { name: "FLA01" });
  const grid = drawer.getByRole("grid", { name: "Flaky rate per day" });
  const rowOf = async () => grid.getByRole("row").nth(1).getByRole("gridcell").allInnerTexts();
  await expect(grid).toBeVisible({ timeout: 30_000 });
  expect(await rowOf()).toEqual(["1", "2", "50%"]);

  const choose = async (name: string) => {
    await drawer.getByRole("button", { name: /Environment/ }).and(drawer.locator('[aria-haspopup="listbox"]')).click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  // Staging holds the upload where FLA01 retried: 1 flaky of 1.
  await choose("Staging");
  await expect.poll(rowOf, { timeout: 30_000, message: "the table for Staging" }).toEqual(["1", "1", "100%"]);
  // Production has no run: the empty text. The upload without an environment has FLA01 passing clean: no flaky result.
  await choose("Production");
  await expect(drawer.getByText("No flaky results in the last 30 days")).toBeVisible({ timeout: 30_000 });
  await expect(grid).toHaveCount(0);
  await choose("No environment");
  await expect(drawer.getByText("No flaky results in the last 30 days")).toBeVisible();
  await expect(grid).toHaveCount(0);
  await choose("All environments");
  await expect(grid).toBeVisible({ timeout: 30_000 });
  expect(await rowOf()).toEqual(["1", "2", "50%"]);
});
