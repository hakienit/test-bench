import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";
// TB-080b (ADR 0071), local mode, in a real browser: a person pins WCAG 2.2 level AA (55 criteria, all Not evaluated), records
// Partially supports with a note on one criterion (the row shows value, note and time; the details show the history), attaches
// a PNG (opened through its link, inline), deletes it, filters by value ("No criteria match" for an empty one), changes the
// target to WCAG 2.1 (50 criteria, all empty) and back (the earlier result is shown again), exports the report as HTML, and
// does the details of a row by keyboard alone with the focus coming back to the row's button. An accessibility sweep runs on the
// empty page, the matrix and the open details, and the page text, with the fixed statement and the official criterion titles
// removed, holds none of the words the page must not say. Rules and refusals are proven at the API in
// apps/server/src/tb080b-accessibility-matrix.test.ts and the page logic in tb080b-accessibility.test.tsx. Own project and
// names per test; the app remembers its project in localStorage, so it is written and the page reloaded.
const unique = () => Math.random().toString(36).slice(2, 8);
// Every wait is bounded well under the test's own timeout, so a wrong role or label names itself instead of hanging for minutes.
test.use({ actionTimeout: 15_000 });
const STATEMENT =
  "This report lists the results the team recorded against each criterion of the target. 'Supports' describes the team's own evaluation of the product. It is not a legal statement of conformance or compliance.";
// The official title of 3.3.4 quotes the standard: exempt from the word scan with the statement (EM decision).
const OFFICIAL = "Error Prevention (Legal, Financial, Data)";
const FORBIDDEN = /\b(compliant|compliance|certified|certification|legal)\b/i;
const VERDICT = /\b(verdict|recommendation|overall|score|sign-off)\b|\d\s?%/i;
// A valid PNG signature with padding: the server sniffs the first bytes.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120)]);
const WCAG22 = "WCAG 2.2 level AA, version 2.2";
const WCAG21 = "WCAG 2.1 level AA, version 2.1";

/** A project the page will show, and a decoy that sorts first (a wrong default would be noticed). */
async function setup(page: Page) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<{ id: string }>;
  await call("POST", "/projects", { name: "000 decoy " + unique() });
  const project = await call("POST", "/projects", { name: "Matrix " + unique() });
  const open = async (hash = "accessibility") => {
    await page.goto(`/#/${hash}`);
    await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project.id);
    await page.reload();
  };
  return { call, project, open };
}
const table = (page: Page) => page.getByRole("table");
const rowsOf = (page: Page) => table(page).locator("tbody tr");
const chip = (page: Page, name: string) => page.getByRole("radiogroup", { name: "Show criteria by result" }).getByRole("radio", { name, exact: true });
const detailsOf = (page: Page, criterion: string) => page.getByRole("button", { name: `Details of criterion ${criterion}` });
const pageText = async (page: Page) => (await page.locator("main").innerText()).replace(/\s+/g, " ");
const elseText = (text: string) => text.replace(STATEMENT, " ").replaceAll(OFFICIAL, " ");
// The verdict scan also ignores the phrase "W3C Recommendation": the document status in the credit line.
const noStatus = (text: string) => text.replaceAll("W3C Recommendation", " ");
async function pin(page: Page, name: string, change = false) {
  if (change) {
    await page.getByRole("button", { name: "Change target" }).click();
    const dialog = page.getByRole("dialog", { name: "Change target" });
    await dialog.getByRole("button", { name: /New target/ }).click();
    await page.getByRole("option", { name }).click();
    await dialog.getByRole("button", { name: "Pin target" }).click();
    await expect(dialog).toHaveCount(0);
  } else {
    await page.getByRole("button", { name: /Target/ }).click();
    await page.getByRole("option", { name }).click();
    await page.getByRole("button", { name: "Pin" }).click();
  }
}
/** Saves a result in an open details dialog. */
async function saveIn(page: Page, dialog: Locator, value: string, note: string) {
  await dialog.getByRole("button", { name: /Result/ }).click();
  await page.getByRole("option", { name: value, exact: true }).click();
  await dialog.getByRole("textbox", { name: /Note/ }).fill(note);
  await dialog.getByRole("button", { name: "Save result" }).click();
}
async function openDetails(page: Page, criterion: string) {
  await detailsOf(page, criterion).click();
  const dialog = page.getByRole("dialog", { name: new RegExp(`^Criterion ${criterion.replaceAll(".", "\\.")}:`) });
  await expect(dialog.getByRole("heading", { name: "History" })).toBeVisible();
  return dialog;
}
const historyOf = (dialog: Locator) => dialog.getByRole("heading", { name: "History" }).locator("xpath=..").getByRole("listitem");

test("TB-080b: pin 2.2 (55 rows, all not evaluated), record Partially supports with a note, read the history, attach a PNG, open it, delete it, filter, change target to 2.1 and back, export HTML", async ({ page }) => {
  // About 3 s on a quiet machine; bounded well under a minute.
  test.setTimeout(60_000);
  const { open } = await setup(page);
  await open();

  // B1: no target.
  await expect(page.getByText("No target set")).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
  await axe(page);

  // B2: pin; every criterion, all not evaluated.
  await pin(page, WCAG22);
  await expect(table(page)).toBeVisible();
  await expect(table(page).locator("caption")).toHaveText(/WCAG 2\.2 level AA, version 2\.2/);
  await expect(rowsOf(page)).toHaveCount(55);
  await expect(chip(page, "Not evaluated 55")).toBeVisible();
  await expect(chip(page, "All 55")).toBeVisible();
  expect((await rowsOf(page).locator("td:nth-child(4)").allInnerTexts()).every((text) => text === "Not evaluated")).toBe(true);
  await expect(page.getByText(STATEMENT)).toHaveCount(1);
  await axe(page);

  // B6: record Partially supports with a note on the first criterion; the details show it in the history, the row shows value, note and time.
  const first = await rowsOf(page).first().getByRole("rowheader").innerText();
  const dialog = await openDetails(page, first);
  await saveIn(page, dialog, "Partially supports", "Seen on the first page");
  await expect(historyOf(dialog)).toHaveCount(1);
  await expect(historyOf(dialog).first()).toContainText("Partially supports");
  await expect(historyOf(dialog).first()).toContainText("Seen on the first page");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const row = rowsOf(page).first();
  await expect(row.locator("td").nth(2)).toHaveText("Partially supports");
  await expect(row.locator("td").nth(3)).toHaveText("Seen on the first page");
  await expect(row.locator("td").nth(4)).toHaveText(/\d{4}/);
  await expect(chip(page, "Partially supports 1")).toBeVisible();
  await expect(chip(page, "Not evaluated 54")).toBeVisible();

  // B7: a second save is a new record; the latest is current and both are in the history, newest first.
  const again = await openDetails(page, first);
  await saveIn(page, again, "Does not support", "Broken after the second page");
  await expect(historyOf(again)).toHaveCount(2);
  await expect(historyOf(again).first()).toContainText("Does not support");
  await expect(historyOf(again).last()).toContainText("Partially supports");
  await expect(historyOf(again).last()).toContainText("Seen on the first page");

  // B11: attach a PNG by keyboard (the button opens the file chooser), see it listed, open it through its link, then delete it (B14).
  const attach = again.getByRole("button", { name: /Attach a file/ });
  await attach.focus();
  const chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await chooser).setFiles({ name: "first page.png", mimeType: "image/png", buffer: PNG });
  const link = again.getByRole("link", { name: "first page.png" });
  await expect(link).toBeVisible();
  const href = (await link.getAttribute("href"))!;
  const served = await page.request.get(href);
  expect(served.status()).toBe(200);
  expect(served.headers()["content-type"]).toBe("image/png");
  expect(served.headers()["content-disposition"]).toMatch(/^inline/);
  expect(served.headers()["x-content-type-options"]).toBe("nosniff");
  expect(Buffer.compare(await served.body(), PNG)).toBe(0);
  await expect(again.getByText("1 of 20 files")).toBeVisible();
  await again.getByRole("button", { name: "Delete first page.png" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete first page.png?" });
  await confirm.getByRole("button", { name: "Delete file" }).click();
  await expect(link).toHaveCount(0);
  await expect(again.getByText("No evidence is attached to this criterion.")).toBeVisible();
  expect((await page.request.get(href)).status(), "the file is no longer served").toBe(404);
  await again.getByRole("button", { name: "Close" }).click();
  await expect(again).toHaveCount(0);

  // B16: filter by value; an empty one reads No criteria match; All brings every row back.
  await chip(page, "Does not support 1").click();
  await expect(rowsOf(page)).toHaveCount(1);
  await expect(rowsOf(page).first().getByRole("rowheader")).toHaveText(first);
  await chip(page, "Supports 0").click();
  await expect(page.getByText("No criteria match")).toBeVisible();
  await expect(table(page)).toHaveCount(0);
  await chip(page, "All 55").click();
  await expect(rowsOf(page)).toHaveCount(55);

  // B5: change to 2.1: everything empty; change back: the earlier result is shown again.
  await pin(page, WCAG21, true);
  await expect(table(page).locator("caption")).toHaveText(/WCAG 2\.1 level AA, version 2\.1/);
  await expect(rowsOf(page)).toHaveCount(50);
  await expect(chip(page, "Not evaluated 50")).toBeVisible();
  await pin(page, WCAG22, true);
  await expect(rowsOf(page)).toHaveCount(55);
  await expect(chip(page, "Does not support 1")).toBeVisible();
  await expect(rowsOf(page).first().locator("td").nth(2)).toHaveText("Does not support");
  await expect(rowsOf(page).first().locator("td").nth(3)).toHaveText("Broken after the second page");

  // B21: export the HTML report; the file is built on request and carries the target, the statement and the row.
  const download = page.waitForEvent("download");
  await page.getByRole("group", { name: "Export the report" }).getByRole("button", { name: "HTML" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/accessibility-wcag-2\.2-aa-\d{4}-\d{2}-\d{2}\.html$/);
  const html = await readFile((await file.path())!, "utf8");
  expect(html).toContain("Accessibility conformance report");
  expect(html).toContain("WCAG 2.2 level AA");
  expect(html).toContain("Broken after the second page");
  expect(html).not.toMatch(/<script/i);
});

test("TB-080b: a keyboard-only walk through a row's details: Tab reaches the button, Enter opens it, Tab reaches the form and Save, Escape closes it and the focus is back on the row's button", async ({ page }) => {
  const { open, call, project } = await setup(page);
  await call("PUT", `/projects/${project.id}/accessibility/target`, { target: "wcag-2.2-aa" });
  await open();
  await expect(rowsOf(page)).toHaveCount(55);
  const buttons = page.getByRole("button", { name: /^Details of criterion / });
  const label = (await buttons.first().getAttribute("aria-label"))!;
  // From the filter chips, Tab reaches the first row's button without any pointer.
  await chip(page, "All 55").focus();
  for (let step = 0; step < 12 && !(await buttons.first().evaluate((node) => node === document.activeElement)); step++) await page.keyboard.press("Tab");
  await expect(buttons.first(), "the first details button is reached by Tab").toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: new RegExp("^" + label.replace("Details of criterion ", "Criterion ").replaceAll(".", "\\.")) });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "History" })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Evidence" })).toBeVisible();
  // The form is reached by Tab: result select, note, save.
  const save = dialog.getByRole("button", { name: "Save result" });
  const reached: string[] = [];
  for (let step = 0; step < 12 && !(await save.evaluate((node) => node === document.activeElement)); step++) {
    await page.keyboard.press("Tab");
    reached.push(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName ?? ""));
  }
  await expect(save, "Save result is reached by Tab (" + reached.join(" > ") + ")").toBeFocused();
  // The focus stays inside the dialog while it is open.
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest("[role=dialog]")))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(buttons.first()).toBeFocused();
});

test("TB-080b: an accessibility sweep of the matrix, of a criterion's details and of the Reports page panel finds nothing", async ({ page }) => {
  const { open, call, project } = await setup(page);
  await call("PUT", `/projects/${project.id}/accessibility/target`, { target: "wcag-2.2-aa" });
  await call("POST", `/projects/${project.id}/accessibility/results`, { target: "wcag-2.2-aa", criterion: "1.1.1", value: "does not support", note: "Icons carry no names" });
  await call("POST", `/projects/${project.id}/accessibility/results`, { target: "wcag-2.2-aa", criterion: "1.2.2", value: "supports", note: "" });
  await open();
  await expect(rowsOf(page)).toHaveCount(55);
  await axe(page);
  await chip(page, "Does not support 1").click();
  await expect(rowsOf(page)).toHaveCount(1);
  await axe(page);
  await detailsOf(page, "1.1.1").click();
  const dialog = page.getByRole("dialog", { name: /^Criterion 1\.1\.1:/ });
  await expect(dialog.getByText("Icons carry no names").first()).toBeVisible();
  await axe(page);
  await page.keyboard.press("Escape");
  await chip(page, "Partially supports 0").click();
  await expect(page.getByText("No criteria match")).toBeVisible();
  await axe(page);
  await open("reports");
  await expect(page.getByRole("group", { name: "Export the report" })).toBeVisible();
  await axe(page);
});

test("TB-080b: the page text, with the fixed statement and the official criterion titles removed, holds none of the five words and no verdict; the same on the empty page, in the details and on the Reports page", async ({ page }) => {
  const { open, call, project } = await setup(page);
  await open();
  await expect(page.getByText("No target set")).toBeVisible();
  const scan = (text: string, where: string) => {
    expect(elseText(text), where + ": a listed word").not.toMatch(FORBIDDEN);
    expect(noStatus(elseText(text)), where + ": a verdict").not.toMatch(VERDICT);
  };
  scan(await pageText(page), "empty page");
  // Every target of the catalogue, with a result and a note on one criterion.
  for (const [target, criterion] of [["wcag-2.1-aa", "1.1.1"], ["wcag-2.2-aa", "1.1.1"], ["en-301-549-3.2.1", "9.1.1.1"], ["en-301-549-4.1.1", "9.1.1.1"]] as const) {
    await call("PUT", `/projects/${project.id}/accessibility/target`, { target });
    await call("POST", `/projects/${project.id}/accessibility/results`, { target, criterion, value: "partially supports", note: "Seen on one page" });
    await page.reload();
    await expect(rowsOf(page).first()).toBeVisible();
    const text = await pageText(page);
    expect(text.split(STATEMENT).length - 1, target + ": the statement is shown once").toBe(1);
    expect(text, target + ": control, the official title of 3.3.4 is on the page").toContain(OFFICIAL);
    scan(text, target);
    await detailsOf(page, criterion).click();
    const dialog = page.getByRole("dialog", { name: /^Criterion / });
    await expect(dialog.getByRole("heading", { name: "History" })).toBeVisible();
    scan((await dialog.innerText()).replace(/\s+/g, " "), target + " details");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
  // The Reports page holds the other reports' own words (a release report has a recommendation): only the new panel is scanned.
  await open("reports");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Accessibility conformance report" }) });
  await expect(panel.getByRole("group", { name: "Export the report" })).toBeVisible();
  scan((await panel.innerText()).replace(/\s+/g, " "), "Reports page panel");
});

test("TB-080b: deleting an evidence file by keyboard leaves the focus inside the details, so the next key (Escape) still closes them", async ({ page }) => {
  const { open, call, project } = await setup(page);
  await call("PUT", `/projects/${project.id}/accessibility/target`, { target: "wcag-2.2-aa" });
  const sent = await page.evaluate(
    async ([id, bytes]) => {
      const reply = await fetch(`/api/v1/projects/${id}/accessibility/evidence?target=wcag-2.2-aa&criterion=1.1.1&name=${encodeURIComponent("kept.png")}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(bytes as number[]) });
      return reply.status;
    },
    [project.id, [...PNG]] as const,
  );
  expect(sent).toBe(201);
  await open();
  const dialog = await openDetails(page, "1.1.1");
  const remove = dialog.getByRole("button", { name: "Delete kept.png" });
  await remove.focus();
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("dialog", { name: "Delete kept.png?" });
  await expect(confirm).toBeVisible();
  const yes = confirm.getByRole("button", { name: "Delete file" });
  await yes.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("No evidence is attached to this criterion.")).toBeVisible();
  await expect(confirm).toHaveCount(0);
  // The list is read again and the confirmation has given the focus back: look only when the page is quiet.
  await page.waitForLoadState("networkidle");
  // The button that was pressed is gone: the focus must land somewhere in the details, not on the page behind them.
  const focus = await page.evaluate(() => ({ inDialog: Boolean(document.activeElement?.closest("[role=dialog]")), where: document.activeElement?.tagName + " " + (document.activeElement?.getAttribute("aria-label") ?? "") }));
  expect(focus.inDialog, "after the delete the focus is on " + focus.where).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
