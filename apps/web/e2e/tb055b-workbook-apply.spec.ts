import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-055b (ADR 0073), local mode, in a real browser: a person checks a workbook, presses Apply, confirms, and the new rows are cases
// (criterion 33, 34 author is covered over HTTP). A second check shows nothing new or changed (35). A case edited in the case editor
// stays "Edited here" while its row changes (36, and the apply leaves its version). A case saved between the check and the apply is
// reported skipped, the rest applies (41). The id used up by an apply answers 404 `preview-missing` and the page says so (43). A
// possible conflict copy next to the file is named in a note with the file's time, and a lock file, a csv, a file of another name are
// not (55, 56). The Apply step also runs on the keyboard alone, with the dialog's focus given back, and passes the accessibility sweep
// with the preview, the dialog and the result shown (62). Server rules are proved over HTTP in apps/server/src/tb055b-workbook-apply.test.ts,
// the page states in apps/web/src/pages/tb055b-workbook.test.tsx. The mapping UI is walked in tb055a-workbook.spec.ts: here the source and
// the mapping are saved through the API, so these tests start at the check. Own project and files per test, outside the data directory.
const unique = () => Math.random().toString(36).slice(2, 8);
// Reading a workbook starts the sandboxed worker: bounded well under the test's own timeout, so a wrong role or label names itself.
test.use({ actionTimeout: 15_000 });
// Alone every test runs in 0.8 to 2.6 s on the default 30 s of a test.
const READ = { timeout: 30_000 } as const;

/** A zip written by hand (a few lines of OOXML): enough for the reader, no library needed. */
function zip(files: Array<[string, string]>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const raw = Buffer.from(data);
    const packed = deflateRawSync(raw);
    const label = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(label.length, 26);
    parts.push(local, label, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(raw), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, label);
    offset += 30 + label.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const letter = (index: number) => String.fromCharCode(65 + index);
/** A one-sheet workbook of text cells (inline strings). */
function workbook(sheet: string, rows: string[][]): Buffer {
  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    rows
      .map((cells, r) => `<row r="${r + 1}">` + cells.map((text, c) => (text === "" ? "" : `<c r="${letter(c)}${r + 1}" t="inlineStr"><is><t xml:space="preserve">${esc(text)}</t></is></c>`)).join("") + "</row>")
      .join("") +
    "</sheetData></worksheet>";
  return zip([
    ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ["xl/worksheets/sheet1.xml", sheetXml],
  ]);
}

// Outside the data directory (the server refuses a path inside it); the real path, as the server stores it.
const root = realpathSync(mkdtempSync(join(tmpdir(), "tb-workbook-apply-e2e-")));
let counter = 0;
const HEADER = ["ID", "Name", "Steps", "Expected"];
/** Rows of the sheet below the header: [key, title]; every case has one step. */
const sheetOf = (cases: Array<[string, string]>) => [HEADER, ...cases.map(([key, title]) => [key, title, "Open " + key, "Shows " + key])];
/** Writes (or rewrites) a workbook `team.xlsx` in a folder of its own. */
function put(cases: Array<[string, string]>, file?: string): string {
  if (!file) {
    const folder = join(root, "f" + counter++);
    mkdirSync(folder);
    file = join(folder, "team.xlsx");
  }
  writeFileSync(file, workbook("Cases", sheetOf(cases)));
  return realpathSync(file);
}

const UI = { tab: "Workbook", check: "Check workbook", apply: "Apply" };
type Case = { id: string; key: string; title: string; version: number; source: string; updatedBy: string | null };

/** A project with the workbook saved as its source (header row 1, ID, Name, Steps, Expected), the tab open and Check enabled. */
async function setup(page: Page, cases: Array<[string, string]>) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  const project = await call("POST", "/projects", { name: "Sheet run " + unique() });
  const P = `/projects/${project.id}`;
  const file = put(cases);
  await call("PUT", P + "/workbook", { path: file });
  await call("PUT", P + "/workbook/mapping", { sheet: "Cases", headerRow: 1, layout: "one-cell", mapping: { key: "ID", title: "Name", stepAction: "Steps", stepExpected: "Expected" }, values: {} });
  // The case editor works on the project the app remembers.
  await setProject(page, project.id);
  await page.reload();
  await page.goto(`/#/projects/${project.id}?tab=workbook`);
  await expect(page.getByRole("tab", { name: UI.tab, selected: true })).toBeVisible();
  await expect(page.getByRole("button", { name: UI.check })).toBeEnabled();
  const list = async () => (await call("GET", P + "/cases")) as Case[];
  const byKey = async (key: string) => (await list()).find((item) => item.key === key)!;
  return { call, id: project.id as string, P, file, list, byKey };
}

const grid = (page: Page) => page.getByRole("grid", { name: "Workbook rows" });
const chip = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const rowOf = (page: Page, key: string) => grid(page).getByRole("row").filter({ has: page.getByRole("rowheader", { name: key, exact: true }) });
const status = (page: Page, text: RegExp) => page.getByRole("status").filter({ hasText: text });
const dialog = (page: Page) => page.getByRole("dialog");

/** Presses Check workbook and waits for its notice (the notice names the counts). */
async function check(page: Page, notice: RegExp) {
  await page.getByRole("button", { name: UI.check }).click();
  await expect(status(page, notice)).toBeVisible(READ);
}
/** Presses Apply, reads the confirmation and confirms; resolves when the result is announced. */
async function apply(page: Page, confirmText: string, result: RegExp) {
  await page.getByRole("button", { name: UI.apply, exact: true }).click();
  await expect(dialog(page)).toContainText(confirmText);
  await dialog(page).getByRole("button", { name: UI.apply, exact: true }).click();
  await expect(status(page, result)).toBeVisible(READ);
  await expect(dialog(page)).toHaveCount(0);
}

test("TB-055b AC33 AC35: apply creates the new rows and gives the changed rows a next version; a second check shows nothing new or changed", async ({ page }) => {
  const { call, P, file, list, byKey } = await setup(page, [["N01", "Login works"], ["N02", "Logout"], ["X01", "Title in the file"], ["U01", "Same as the project"]]);
  // X01 exists with another title (key exists); U01 equals its row on every mapped field (unchanged).
  await call("POST", P + "/cases", { key: "X01", title: "Existing, edited here", steps: [{ action: "Open X01", expected: "Shows X01" }] });
  await call("POST", P + "/cases", { key: "U01", title: "Same as the project", steps: [{ action: "Open U01", expected: "Shows U01" }] });
  const untouched = await byKey("X01");

  await check(page, /Checked Cases: 2 new, 1 unchanged, 1 key exists\. Nothing was changed\./);
  expect((await list()).map((item) => item.key).sort(), "a check writes nothing").toEqual(["U01", "X01"]);
  await expect(page.getByRole("button", { name: UI.apply, exact: true })).toBeEnabled();

  // The confirmation says what will be written and that the file is not changed; Apply writes the two new rows and links U01.
  await apply(page, 'Create 2 cases and update 0 cases from "team.xlsx"?', /^Applied: 2 created, 0 updated, 1 linked, 0 skipped\.$/);
  const after = await list();
  expect(after.map((item) => item.key).sort()).toEqual(["N01", "N02", "U01", "X01"]);
  for (const key of ["N01", "N02"]) expect(after.find((item) => item.key === key), key).toMatchObject({ version: 1, source: "import" });
  // The key-exists case is never overwritten, and no other case moves.
  expect(await byKey("X01")).toEqual(untouched);
  expect((await byKey("U01")).version).toBe(1);
  // The result replaces the preview, and Apply is gone until the next check.
  await expect(grid(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: UI.apply, exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: UI.check })).toBeEnabled();

  // Criterion 35: the check again has no new and no changed row.
  await check(page, /Checked Cases: 3 unchanged, 1 key exists\. Nothing was changed\./);
  for (const [label, n] of [["New", 0], ["Changed", 0], ["Unchanged", 3], ["Key exists", 1]] as const) await expect(chip(page, `${label} ${n}`), label).toBeVisible();
  await expect(rowOf(page, "N01")).toContainText("Unchanged");
  await apply(page, 'Create 0 cases and update 0 cases from "team.xlsx"?', /^Applied: 0 created, 0 updated, 0 linked, 0 skipped\.$/);
  expect((await list()).map((item) => [item.key, item.version]).sort()).toEqual(after.map((item) => [item.key, item.version]).sort());

  // The workbook changes: N02 gets a new title, N03 is added. One new, one changed.
  put([["N01", "Login works"], ["N02", "Logout, renamed in the workbook"], ["N03", "Reset"], ["X01", "Title in the file"], ["U01", "Same as the project"]], file);
  await check(page, /Checked Cases: 1 new, 1 changed, 2 unchanged, 1 key exists\. Nothing was changed\./);
  await expect(rowOf(page, "N02")).toContainText("Changed");
  await expect(rowOf(page, "N02")).toContainText("Title");
  await expect(rowOf(page, "N03")).toContainText("New");
  await apply(page, 'Create 1 cases and update 1 cases from "team.xlsx"?', /^Applied: 1 created, 1 updated, 0 linked, 0 skipped\.$/);
  expect(await byKey("N02")).toMatchObject({ title: "Logout, renamed in the workbook", version: 2 });
  expect(await byKey("N01")).toMatchObject({ version: 1 });
  expect(await byKey("N03")).toMatchObject({ version: 1, source: "import" });

  // And again nothing is new or changed; the cases list of the app shows the new keys.
  await check(page, /Checked Cases: 4 unchanged, 1 key exists\. Nothing was changed\./);
  await page.goto("/#/cases");
  for (const key of ["N01", "N02", "N03"]) await expect(page.getByRole("link", { name: key, exact: true })).toBeVisible();
});

test("TB-055b AC36: a case edited in the case editor stays Edited here when its row changes; apply leaves it, on every later check", async ({ page }) => {
  const { id, file, list, byKey } = await setup(page, [["E01", "First case"], ["E02", "Second case"]]);
  await check(page, /Checked Cases: 2 new\./);
  await apply(page, 'Create 2 cases and update 0 cases from "team.xlsx"?', /^Applied: 2 created, 0 updated, 0 linked, 0 skipped\.$/);

  // The tester edits E01 in the case editor: version 2.
  await page.goto("/#/cases");
  await page.getByRole("link", { name: "E01", exact: true }).click();
  await page.getByRole("dialog", { name: "E01" }).getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: /E01 · v1/ });
  await edit.getByRole("textbox", { name: "Title", exact: true }).fill("Edited in Test Bench");
  await edit.getByRole("button", { name: "Save new version" }).click();
  await expect(edit).toBeHidden();
  expect(await byKey("E01")).toMatchObject({ title: "Edited in Test Bench", version: 2 });

  // The row of E01 changes in the file too (and E02 does not): Edited here, listed again on the next check.
  put([["E01", "Changed in the workbook"], ["E02", "Second case"]], file);
  await page.goto(`/#/projects/${id}?tab=workbook`);
  await expect(page.getByRole("button", { name: UI.check })).toBeEnabled();
  await check(page, /Checked Cases: 1 unchanged, 1 edited here\. Nothing was changed\./);
  await expect(chip(page, "Edited here 1")).toBeVisible();
  await expect(chip(page, "Changed 0")).toBeVisible();
  await expect(rowOf(page, "E01")).toContainText("Edited here");
  await expect(rowOf(page, "E01")).toContainText("Title");
  await expect(rowOf(page, "E02")).toContainText("Unchanged");

  // Apply leaves the case and its version as they are; the row is still Edited here afterwards.
  await apply(page, 'Create 0 cases and update 0 cases from "team.xlsx"?', /^Applied: 0 created, 0 updated, 0 linked, 0 skipped\.$/);
  expect(await byKey("E01")).toMatchObject({ title: "Edited in Test Bench", version: 2 });
  expect((await byKey("E02")).version).toBe(1);
  await check(page, /Checked Cases: 1 unchanged, 1 edited here\./);
  await expect(rowOf(page, "E01")).toContainText("Edited here");
  expect((await list()).length).toBe(2);
});

test("TB-055b AC41 AC43: a case saved between the check and the apply is skipped and listed, the rest applies; a used-up id is refused 404 preview-missing", async ({ page }) => {
  const { call, P, file, byKey } = await setup(page, [["S01", "First"], ["S02", "Second"]]);
  await check(page, /Checked Cases: 2 new\./);
  await apply(page, 'Create 2 cases and update 0 cases from "team.xlsx"?', /^Applied: 2 created, 0 updated, 0 linked, 0 skipped\./);

  // Both rows change in the file (S02 is on sheet row 3), then S02 is saved in Test Bench before the apply.
  put([["S01", "First, renamed"], ["S02", "Second, renamed"], ["S03", "Third"]], file);
  const previewed = page.waitForResponse((response) => response.url().endsWith("/workbook/preview") && response.request().method() === "POST", READ);
  await check(page, /Checked Cases: 1 new, 2 changed\./);
  const { previewId } = (await (await previewed).json()) as { previewId: string };
  await call("PATCH", `/cases/${(await byKey("S02")).id}`, { title: "Saved in Test Bench in between" });
  await apply(page, 'Create 1 cases and update 2 cases from "team.xlsx"?', /^Applied: 1 created, 1 updated, 0 linked, 1 skipped\.$/);

  // The skipped row is a list item with its row, key and reason; the other rows were written.
  const skipped = page.getByRole("listitem").filter({ hasText: /^Row 3, S02:/ });
  await expect(skipped).toHaveText("Row 3, S02: Saved in Test Bench after the check. Left as it is.");
  await expect(page.getByRole("listitem").filter({ hasText: /^Row \d+, / })).toHaveCount(1);
  expect(await byKey("S01")).toMatchObject({ title: "First, renamed", version: 2 });
  expect(await byKey("S02")).toMatchObject({ title: "Saved in Test Bench in between", version: 2 });
  expect(await byKey("S03")).toMatchObject({ version: 1, source: "import" });
  await axe(page);

  // Criterion 43: the id of the apply is used up. The same request again answers 404 preview-missing and writes no version.
  const again = await page.evaluate(async ([path, id]) => {
    const response = await fetch("/api/v1" + path + "/workbook/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ previewId: id }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, [P, previewId] as const);
  expect(again).toEqual({ status: 404, body: { error: "preview-missing" } });
  expect([(await byKey("S01")).version, (await byKey("S02")).version, (await byKey("S03")).version]).toEqual([2, 2, 1]);
});

test("TB-055b AC43: an apply refused because the check is no longer current clears the preview and says so next to Check workbook", async ({ page }) => {
  const { call, P } = await setup(page, [["P01", "First"]]);
  await check(page, /Checked Cases: 1 new\./);
  // The mapping is saved again behind the page's back: the shown check is dropped by the server.
  const source = (await call("GET", P + "/workbook")).source;
  await call("PUT", P + "/workbook/mapping", { sheet: source.sheet, headerRow: source.headerRow, layout: source.layout, mapping: source.mapping, values: source.values });
  await page.getByRole("button", { name: UI.apply, exact: true }).click();
  await dialog(page).getByRole("button", { name: UI.apply, exact: true }).click();
  const message = "This check is no longer current. It expired, the mapping changed or it was already applied. Press Check workbook again.";
  await expect(page.getByRole("region", { name: UI.check }).getByText(message)).toBeVisible(READ);
  await expect(grid(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: UI.apply, exact: true })).toHaveCount(0);
  expect((await call("GET", P + "/cases")).length, "nothing was written").toBe(0);
  // A new check works again.
  await check(page, /Checked Cases: 1 new\./);
  await expect(page.getByText(message)).toHaveCount(0);
});

test("TB-055b AC55 AC56: a possible conflict copy next to the file is named with its time and the file's own time is shown; a lock file, a csv and another name are not", async ({ page }) => {
  const { file } = await setup(page, [["C01", "First"]]);
  const folder = dirname(file);
  // Files that are never opened: their content is not a workbook. A conflict copy by two sync clients' habits, and four that are not.
  for (const name of ["team-DESKTOP-ABC.xlsx", "team (1).xlsx", "~$team.xlsx", "team.csv", "other.xlsx"]) writeFileSync(join(folder, name), "not a workbook");
  mkdirSync(join(folder, "team (2).xlsx"));
  await check(page, /Checked Cases: 1 new\./);

  const sentence = page.getByText(/These may be conflict copies made by a sync client\. Make sure you chose the current file\. Test Bench does not read them\./);
  await expect(sentence).toBeVisible();
  const note = page.locator("div, section, aside").filter({ has: sentence }).filter({ hasText: "team-DESKTOP-ABC.xlsx" }).last();
  await expect(note).toContainText("team-DESKTOP-ABC.xlsx");
  await expect(note).toContainText("team (1).xlsx");
  for (const name of ["~$team.xlsx", "team.csv", "other.xlsx", "team (2).xlsx"]) await expect(note, name).not.toContainText(name);
  // A note, not an error: it is not in an alert, and each name carries a time (the year).
  await expect(page.getByRole("alert").filter({ hasText: /conflict copies/ })).toHaveCount(0);
  await expect(page.getByText(/File last saved/)).toBeVisible();
  await expect(page.getByText(/File last saved/)).toContainText(String(new Date().getFullYear()));
  await expect(note.getByText(/team-DESKTOP-ABC\.xlsx/)).toContainText(String(new Date().getFullYear()));
  // The conflict copies do not change the check, and Apply is still offered.
  await expect(rowOf(page, "C01")).toContainText("New");
  await expect(page.getByRole("button", { name: UI.apply, exact: true })).toBeEnabled();
  await axe(page);
});

test("TB-055b AC55: a folder with no possible conflict copy shows no note", async ({ page }) => {
  await setup(page, [["C01", "First"]]);
  await check(page, /Checked Cases: 1 new\./);
  await expect(page.getByText(/File last saved/)).toBeVisible();
  await expect(page.getByText(/conflict cop/i)).toHaveCount(0);
});

/** Presses Tab (nothing else) until the control has the focus; fails naming the control when it is never reached. */
async function tabTo(page: Page, control: Locator, what: string, max = 150) {
  for (let step = 0; step < max; step++) {
    if (await control.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`${what} was not reached by Tab in ${max} presses`);
}

test("TB-055b AC62: Check, Apply, the dialog and the result work with the keyboard alone; the focus returns to Apply after Escape; the result is announced", async ({ page }) => {
  const { list } = await setup(page, [["K01", "First"], ["K02", "Second"]]);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  await tabTo(page, page.getByRole("button", { name: UI.check }), "Check workbook");
  await page.keyboard.press("Enter");
  await expect(status(page, /Checked Cases: 2 new\. Nothing was changed\./)).toBeVisible(READ);
  const applyButton = page.getByRole("button", { name: UI.apply, exact: true });
  await tabTo(page, applyButton, "Apply");
  await page.keyboard.press("Enter");

  // The dialog takes the focus; Escape closes it, writes nothing and the focus is back on Apply.
  await expect(dialog(page)).toBeVisible();
  await expect.poll(() => dialog(page).evaluate((element) => element.contains(document.activeElement)), { message: "the focus is in the dialog", timeout: 5_000 }).toBe(true);
  await axe(page);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect(applyButton).toBeFocused();
  expect(await list(), "Escape wrote nothing").toHaveLength(0);

  // Open it again and confirm with the keyboard.
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  await tabTo(page, dialog(page).getByRole("button", { name: UI.apply, exact: true }), "the confirm button");
  await page.keyboard.press("Enter");
  await expect(status(page, /^Applied: 2 created, 0 updated, 0 linked, 0 skipped\.$/)).toBeVisible(READ);
  expect((await list()).map((item) => item.key).sort()).toEqual(["K01", "K02"]);
  // The focus is not lost to the page body when Apply goes away, and Check workbook is reached again by Tab.
  await expect.poll(() => page.evaluate(() => document.activeElement !== null && document.activeElement !== document.body), { message: "the focus is on an element after the result", timeout: 5_000 }).toBe(true);
  await tabTo(page, page.getByRole("button", { name: UI.check }), "Check workbook after the result", 300);
  await expect(page.getByRole("button", { name: UI.check })).toBeFocused();
});

test("TB-055b AC62: the accessibility sweep passes with the classes of a three-way preview and with the result shown", async ({ page }) => {
  const { file, call, byKey } = await setup(page, [["A01", "First"], ["A02", "Second"], ["A03", "Third"]]);
  await check(page, /Checked Cases: 3 new\./);
  await apply(page, 'Create 3 cases and update 0 cases from "team.xlsx"?', /^Applied: 3 created/);
  // A02 changes in the workbook (changed), A03 is edited here and changes in the workbook (edited here), A01 leaves the sheet (not in workbook), A04 is new.
  await call("PATCH", `/cases/${(await byKey("A03")).id}`, { title: "Third, edited here" });
  put([["A02", "Second, renamed"], ["A03", "Third, renamed"], ["A04", "Fourth"]], file);
  await check(page, /Checked Cases: 1 new, 1 changed, 1 edited here, 1 not in workbook\./);
  for (const [label, n] of [["New", 1], ["Changed", 1], ["Edited here", 1], ["Not in workbook", 1]] as const) await expect(chip(page, `${label} ${n}`), label).toBeVisible();
  await expect(rowOf(page, "A01")).toContainText("Not in workbook");
  await expect(rowOf(page, "A02")).toContainText("Changed");
  await expect(rowOf(page, "A03")).toContainText("Edited here");
  await axe(page);

  // The result with a skipped row: A02 is saved in Test Bench after the check.
  await call("PATCH", `/cases/${(await byKey("A02")).id}`, { title: "Second, saved in between" });
  await apply(page, 'Create 1 cases and update 1 cases from "team.xlsx"?', /^Applied: 1 created, 0 updated, 0 linked, 1 skipped\.$/);
  await expect(page.getByRole("listitem").filter({ hasText: /^Row 2, A02:/ })).toBeVisible();
  // A01 was never deleted (criterion 39).
  expect(await byKey("A01")).toBeTruthy();
  await axe(page);
});
