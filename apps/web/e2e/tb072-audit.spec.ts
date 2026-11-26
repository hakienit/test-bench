import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller } from "./helpers";

// TB-072 (ADR 0056), local mode, in a real browser: the Audit log names who acted (the tester name), filters, downloads a
// CSV, and the manual runner's item history shows each save's note and defect key. The rules are proven at the API in
// apps/server/src/tb072-audit.test.ts; this proves the screen and the server work together. Own project and names per run.

const unique = () => Math.random().toString(36).slice(2, 8);

test("TB-072: Settings, Audit log shows the tester as Who, filters by action and who, and downloads a CSV with the actor", async ({ page }) => {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  const tester = "Tess " + unique();
  await call("PUT", "/tester", { name: tester });
  const project = await call("POST", "/projects", { name: "Audit e2e " + unique() });
  const made = await call("POST", `/projects/${project.id}/cases`, { key: "AUD-" + unique().toUpperCase(), title: "Audited" });
  await call("PATCH", `/cases/${made.id}`, { title: "Audited, edited" });

  await page.goto(origin + "/#/settings");
  const grid = page.getByRole("grid", { name: "Audit log" });
  await expect(grid.getByRole("row").filter({ hasText: tester }).first()).toBeVisible();

  // Filter: action prefix and who; every shown row is a case row by the tester.
  await page.getByRole("textbox", { name: "Action starts with" }).fill("case.update");
  await page.getByRole("textbox", { name: "Who" }).fill(tester);
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(grid.getByRole("row").filter({ hasText: "case.update" }).first()).toBeVisible();
  await expect(grid.getByRole("row").filter({ hasText: "project.create" })).toHaveCount(0);
  await expect(grid.getByRole("row").filter({ hasText: tester }).first()).toBeVisible();
  await page.getByRole("textbox", { name: "Who" }).fill("Nobody " + unique());
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("No entries match these filters.")).toBeVisible();

  // Download: the CSV holds the header and a row with the actor.
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByRole("textbox", { name: "Who" }).fill(tester);
  await page.getByRole("button", { name: "Apply filters" }).click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download CSV" }).click()]);
  expect(download.suggestedFilename()).toMatch(/^audit-\d{8}\.csv$/);
  const text = readFileSync((await download.path())!, "utf8");
  expect(text.split("\n")[0]).toBe('"id","at","action","target","project_id","actor_kind","actor_name","detail"');
  expect(text).toContain('"local","' + tester + '"');
});

test("TB-072: the manual runner's item history shows each save's status, defect key and note", async ({ page }) => {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  await call("PUT", "/tester", { name: "Hanna" });
  const project = await call("POST", "/projects", { name: "History e2e " + unique() });
  const key = "HIS-" + unique().toUpperCase();
  const made = await call("POST", `/projects/${project.id}/cases`, { key, title: "History case", status: "ready", steps: [{ action: "Open it", expected: "It opens" }] });
  const other = await call("POST", `/projects/${project.id}/cases`, { key: key + "-B", title: "Second", status: "ready", steps: [{ action: "Open", expected: "Opens" }] });
  const cycle = await call("POST", `/projects/${project.id}/cycles`, { name: "History cycle " + unique(), caseIds: [made.id, other.id] });
  const note = "broken on save " + unique();
  await call("POST", `/cycles/${cycle.id}/results`, { results: [{ caseId: made.id, status: "failed", note, defectKey: "BUG-" + unique().toUpperCase() }] });
  await call("POST", `/cycles/${cycle.id}/results`, { results: [{ caseId: made.id, status: "passed", note: "", revision: 1 }] });

  await page.goto(`${origin}/#/manual/${cycle.id}`);
  await page.getByRole("list", { name: "Cases in this cycle" }).getByRole("button", { name: new RegExp(key + "(?!-B)") }).first().click();
  await page.getByRole("button", { name: "Show history" }).click();
  const history = page.getByRole("list", { name: "History of " + key }).getByRole("listitem");
  await expect(history).toHaveCount(2);
  await expect(history.nth(1)).toContainText(note);
  await expect(history.nth(1)).toContainText(/Defect BUG-/);
  await expect(history.nth(1)).toContainText("Hanna");
  await expect(history.nth(0)).not.toContainText(note);
});
