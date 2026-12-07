import { readFile } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-055c, local mode, in a real browser: the Reports page, "Export Test specification", XLSX, WORKBOOK and a cycle
// (story 6, criteria 24 and 25 as a person reaches them). The download is a .xlsx and the request carries layout=workbook and the
// cycle the person picked (not the default one); with "Import format" the request has no layout. The choice works with the keyboard
// alone and passes the accessibility sweep. File contents are proved over HTTP in apps/server/src/tb055c-workbook-export.test.ts;
// here only that the file holds the picked cycle's result, read from the sheet's strings. Own project per test.
test.use({ actionTimeout: 15_000 });
// The radio's label as the plan's contract words it.
const WORKBOOK = "Workbook with results";
const unique = () => Math.random().toString(36).slice(2, 8);

/** One file of a zip (XLSX), through the central directory, as tb051b-hosted.test.ts does. */
function unzip(zip: Buffer, name: string): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const skip = nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    if (zip.toString("utf8", at + 46, at + 46 + nameLength) === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    }
    at += 46 + skip;
  }
  throw new Error("not in zip: " + name);
}

interface Setup {
  /** Names and ids of the older and the newer cycle; the dialog offers the newer one first. */
  older: { id: string; name: string };
  newer: { id: string; name: string };
}

/** A project with two cases and two cycles; the older cycle holds the note "older-note", the newer one "newer-note". */
async function setup(page: Page): Promise<Setup> {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name: "Workbook export " + unique() })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  const caseIds: string[] = [];
  for (const key of ["W-01", "W-02"]) caseIds.push(((await call("POST", `/projects/${project.id}/cases`, { key, title: "Case " + key })) as { id: string }).id);
  const cycles: Array<{ id: string; name: string }> = [];
  for (const [label, status] of [["older", "passed"], ["newer", "failed"]] as const) {
    const name = `Cycle ${label} ${unique()}`;
    const made = (await call("POST", `/projects/${project.id}/cycles`, { name, tester: "Ana", caseIds })) as { id: string };
    await call("POST", `/cycles/${made.id}/results`, { results: [{ caseId: caseIds[0], status, note: label + "-note" }] });
    cycles.push({ id: made.id, name });
  }
  return { older: cycles[0]!, newer: cycles[1]! };
}

/** The Reports page with the cases export dialog open and XLSX chosen. */
async function openXlsx(page: Page) {
  await page.goto("/#/reports");
  await expect(page.getByRole("heading", { level: 1, name: "Reports & exports" })).toBeVisible();
  await page.getByRole("button", { name: "Export Test specification" }).click();
  const dialog = page.getByRole("dialog", { name: "Export test specification" });
  await dialog.getByRole("radio", { name: "XLSX", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Download XLSX" })).toBeVisible();
  return dialog;
}

const layoutRadio = (dialog: Locator, name: string) => dialog.getByRole("radio", { name: new RegExp("^" + name) });
const cycleSelect = (page: Page, dialog: Locator) => dialog.getByRole("button", { name: /Results from/ }).and(page.locator("[aria-haspopup=listbox]"));

/** Presses Tab (nothing else) until the control has the focus; fails naming the control when it is never reached. */
async function tabTo(page: Page, control: Locator, what: string, max = 60) {
  for (let step = 0; step < max; step++) {
    if (await control.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`${what} was not reached by Tab in ${max} presses`);
}

/** Clicks or presses the download control and returns the export request and the file's name. */
async function download(page: Page, press: () => Promise<void>) {
  const request = page.waitForRequest((item) => item.url().includes("/cases/export"));
  const file = page.waitForEvent("download");
  const response = page.waitForResponse((item) => item.url().includes("/cases/export"));
  await press();
  const [sent, saved, answered] = await Promise.all([request, file, response]);
  return { url: new URL(sent.url()), name: saved.suggestedFilename(), bytes: await readFile((await saved.path())!), status: answered.status() };
}

test("TB-055c AC24: Workbook with results and a picked cycle downloads a .xlsx that holds that cycle's result", async ({ page }) => {
  const { older, newer } = await setup(page);
  const dialog = await openXlsx(page);
  await expect(layoutRadio(dialog, "Import format")).toBeChecked();
  await expect(cycleSelect(page, dialog), "the cycle choice appears with the workbook choice only").toHaveCount(0);
  await layoutRadio(dialog, WORKBOOK).click();
  await expect(layoutRadio(dialog, WORKBOOK)).toBeChecked();
  // The newest cycle is the default; the person picks the older one.
  await expect(cycleSelect(page, dialog)).toContainText(newer.name);
  await cycleSelect(page, dialog).click();
  const options = page.getByRole("option");
  await expect(options.first()).toHaveText("No cycle");
  await page.getByRole("option", { name: older.name }).click();
  await expect(cycleSelect(page, dialog)).toContainText(older.name);
  const got = await download(page, () => dialog.getByRole("button", { name: "Download XLSX" }).click());
  expect(got.status).toBe(200);
  expect(got.name).toMatch(/\.xlsx$/);
  expect(got.url.searchParams.get("format")).toBe("xlsx");
  expect(got.url.searchParams.get("layout")).toBe("workbook");
  expect(got.url.searchParams.get("cycleId")).toBe(older.id);
  expect(got.url.search).toContain("layout=workbook&cycleId=");
  // The file holds the picked cycle's note and not the other cycle's.
  const strings = unzip(got.bytes, "xl/sharedStrings.xml");
  expect(strings).toContain("older-note");
  expect(strings).not.toContain("newer-note");
  expect(strings).toContain("Executed by");
  await expect(dialog).toHaveCount(0);
});

test("TB-055c AC25: No cycle downloads the workbook with no cycleId in the request and no result in the file", async ({ page }) => {
  await setup(page);
  const dialog = await openXlsx(page);
  await layoutRadio(dialog, WORKBOOK).click();
  await cycleSelect(page, dialog).click();
  await page.getByRole("option", { name: "No cycle" }).click();
  await expect(cycleSelect(page, dialog)).toContainText("No cycle");
  const got = await download(page, () => dialog.getByRole("button", { name: "Download XLSX" }).click());
  expect(got.status).toBe(200);
  expect(got.url.searchParams.get("layout")).toBe("workbook");
  expect(got.url.searchParams.has("cycleId")).toBe(false);
  const strings = unzip(got.bytes, "xl/sharedStrings.xml");
  expect(strings).toContain("Executed by");
  expect(strings).not.toContain("older-note");
  expect(strings).not.toContain("newer-note");
});

test("TB-055c AC29: with Import format the request has no layout and no cycleId, as before", async ({ page }) => {
  await setup(page);
  const dialog = await openXlsx(page);
  await expect(layoutRadio(dialog, "Import format")).toBeChecked();
  const got = await download(page, () => dialog.getByRole("button", { name: "Download XLSX" }).click());
  expect(got.status).toBe(200);
  expect(got.name).toMatch(/\.xlsx$/);
  expect(got.url.searchParams.has("layout")).toBe(false);
  expect(got.url.searchParams.has("cycleId")).toBe(false);
  expect(got.url.search).toBe("?format=xlsx");
  // The import-format file: the 18 template columns, not the readable workbook.
  const strings = unzip(got.bytes, "xl/sharedStrings.xml");
  expect(strings).toContain("steps_json");
  expect(strings).not.toContain("Executed by");
});

test("TB-055c: the choice is absent for CSV and for another report", async ({ page }) => {
  await setup(page);
  const dialog = await openXlsx(page);
  await expect(layoutRadio(dialog, WORKBOOK)).toBeVisible();
  await dialog.getByRole("radio", { name: "CSV", exact: true }).click();
  await expect(layoutRadio(dialog, WORKBOOK)).toHaveCount(0);
  await dialog.getByRole("radio", { name: "XLSX", exact: true }).click();
  await expect(layoutRadio(dialog, WORKBOOK)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Export Manual QC report" }).click();
  const other = page.getByRole("dialog", { name: "Export manual qc report" });
  await other.getByRole("radio", { name: "XLSX", exact: true }).click();
  await expect(other.getByRole("button", { name: "Download XLSX" })).toBeVisible();
  await expect(other.getByRole("radio", { name: /Workbook/ })).toHaveCount(0);
});

test("TB-055c: the radio and the cycle Select work with the keyboard alone, with no accessibility violation", async ({ page }) => {
  const { older, newer } = await setup(page);
  const dialog = await openXlsx(page);
  // Tab reaches the checked radio of the group; Arrow Down moves to the next one and checks it.
  await tabTo(page, layoutRadio(dialog, "Import format"), "the Import format radio");
  await page.keyboard.press("ArrowDown");
  await expect(layoutRadio(dialog, WORKBOOK)).toBeChecked();
  await expect(layoutRadio(dialog, WORKBOOK)).toBeFocused();
  // The Select shows the newest cycle; Enter opens its list, Arrow Down moves to the older one, Enter picks it.
  await tabTo(page, cycleSelect(page, dialog), "the Results from select");
  await expect(cycleSelect(page, dialog)).toContainText(newer.name);
  await axe(page);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  await expect(page.getByRole("option", { name: newer.name })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(cycleSelect(page, dialog)).toContainText(older.name);
  // The download button is next and Enter downloads with the picked cycle.
  const button = dialog.getByRole("button", { name: "Download XLSX" });
  await tabTo(page, button, "the Download XLSX button");
  const got = await download(page, () => page.keyboard.press("Enter"));
  expect(got.status).toBe(200);
  expect(got.url.searchParams.get("layout")).toBe("workbook");
  expect(got.url.searchParams.get("cycleId")).toBe(older.id);
});
