import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";

// TB-055a (ADR 0072), local mode, in a real browser: a person types the path of a workbook, sees its visible sheets (a hidden one is not
// offered), chooses the sheet and header row, reads the headers, maps fields with a value map, saves, runs "Check workbook" and reads
// the classes (New, Unchanged, Key exists, Invalid, the three that need 055b at 0) and the invalid rows with row, key, field and message.
// The same flow runs on the keyboard alone. A refused path, a renamed header and a removed sheet show their message next to the field.
// The project's cases are the same after every check (criterion 31). The accessibility sweep runs on the empty tab, the mapped form and
// the preview with invalid rows. Hosted absence is proved in apps/web/src/pages/tb055a-workbook.test.tsx and apps/server; the desktop
// dialog in apps/desktop/e2e/tb055a-workbook-picker.spec.ts. Server rules and refusals are proved over HTTP in
// apps/server/src/tb055a-workbook.test.ts. Own project and files per test, outside the data directory.
const unique = () => Math.random().toString(36).slice(2, 8);
// Reading a workbook starts the sandboxed worker: bounded well under the test's own timeout, so a wrong role or label names itself.
test.use({ actionTimeout: 15_000 });
const READ = { timeout: 30_000 } as const;

// Texts the page shows, collected here so a wording change is one edit.
const UI = {
  tab: "Workbook",
  pathField: "Workbook path",
  use: "Use this workbook",
  remove: "Remove workbook",
  choose: "Choose workbook",
  readHeaders: "Read headers",
  save: "Save mapping",
  check: "Check workbook",
  headerRow: "Header row",
  mappingSection: "Sheet and columns",
  layout: "Steps layout",
  grid: "Workbook rows",
};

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
/** A workbook of text cells (inline strings): `sheets` maps a sheet name to its rows; `hidden` names the sheets that are hidden. */
function workbook(sheets: Record<string, string[][]>, hidden: string[] = []): Buffer {
  const names = Object.keys(sheets);
  const sheetXml = (rows: string[][]) =>
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    rows
      .map((cells, r) => `<row r="${r + 1}">` + cells.map((text, c) => (text === "" ? "" : `<c r="${letter(c)}${r + 1}" t="inlineStr"><is><t xml:space="preserve">${esc(text)}</t></is></c>`)).join("") + "</row>")
      .join("") +
    "</sheetData></worksheet>";
  return zip([
    [
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") +
        "</Types>",
    ],
    ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    [
      "xl/workbook.xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
        names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}"${hidden.includes(n) ? ' state="hidden"' : ""} r:id="rId${i + 1}"/>`).join("") +
        "</sheets></workbook>",
    ],
    [
      "xl/_rels/workbook.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
        "</Relationships>",
    ],
    ...names.map((n, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sheets[n]!)]),
  ]);
}

// Outside the data directory (the server refuses a path inside it); the real path, as the server stores it.
const root = realpathSync(mkdtempSync(join(tmpdir(), "tb-workbook-e2e-")));
let counter = 0;
function write(name: string, content: Buffer): string {
  const folder = join(root, "f" + counter++);
  mkdirSync(folder);
  const path = join(folder, name);
  writeFileSync(path, content);
  return realpathSync(path);
}

// The team's sheet: a title line, the header on row 2, a hidden sheet and a notes sheet. Priority and status use the team's words.
const HEADER = ["ID", "Name", "Prio", "State", "Steps", "Expected", "Tags"];
const TEAM_ROWS = [
  ["Team cases"],
  HEADER,
  ["N01", "Login works", "P1", "Live", "1. Open the app\n2. Type the name", "1. The page shows\n2. The name is accepted", "auth, smoke"],
  ["N02", "Logout", "P2", "Live", "Click sign out", "The page shows the sign-in", ""],
  ["X01", "Existing case with another title", "P1", "Live", "Open", "Shows", ""],
  ["U01", "Same as the project", "P1", "Live", "Open the page", "The page shows", ""],
  ["B01", "Bad priority word", "P9", "Live", "Do", "Done", ""],
  ["", "", "", "", "", "", ""],
  ["", "Row without a key", "P1", "Live", "Do", "Done", ""],
];
const teamBook = (rows = TEAM_ROWS, sheet = "Cases") => workbook({ Notes: [["Read me"]], [sheet]: rows, Secret: [["hidden"]] }, ["Secret"]);

/** The project the tab belongs to, with the two cases the preview compares against, and the tab open. */
async function setup(page: Page) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  const project = await call("POST", "/projects", { name: "Workbook " + unique() });
  const P = `/projects/${project.id}`;
  // X01 exists with another title (key exists); U01 equals its row on every mapped field (unchanged).
  await call("POST", P + "/cases", { key: "X01", title: "Existing, edited here", steps: [{ action: "Open", expected: "Shows" }], priority: "high" });
  await call("POST", P + "/cases", { key: "U01", title: "Same as the project", steps: [{ action: "Open the page", expected: "The page shows" }], priority: "high", tags: [] });
  await page.goto(`/#/projects/${project.id}?tab=workbook`);
  await expect(page.getByRole("tab", { name: UI.tab, selected: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: UI.pathField })).toBeVisible();
  const snapshot = async () => JSON.stringify(await call("GET", P + "/cases"));
  return { call, id: project.id as string, P, snapshot };
}

const form = (page: Page) => page.getByRole("region", { name: UI.mappingSection });
const nameOf = (label: string) => {
  const safe = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${safe}( |$)|(^| )${safe}$`);
};
/** The listbox select of the mapping form that a label names (its help button has the same words in its name). */
const selectOf = (page: Page, label: string) => form(page).getByRole("button", { name: nameOf(label) }).and(page.locator('[aria-haspopup="listbox"]'));
/** A listbox select of the mapping form: open it, choose the option. */
async function pick(page: Page, label: string, option: string) {
  await selectOf(page, label).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}
async function useWorkbook(page: Page, path: string) {
  await page.getByRole("textbox", { name: UI.pathField }).fill(path);
  await page.getByRole("button", { name: UI.use }).click();
}
/** Chooses the sheet and header row, reads the headers and maps the team's columns, with the value map; stops before saving. */
async function mapTeam(page: Page, { values = true, headerRow = "2" } = {}) {
  await pick(page, "Sheet", "Cases");
  await form(page).getByRole("textbox", { name: UI.headerRow }).fill(headerRow);
  await form(page).getByRole("button", { name: UI.readHeaders }).click();
  await expect(page.getByText(/Read 7 headers from row 2 of Cases/)).toBeVisible(READ);
  await pick(page, "Key", "ID");
  await pick(page, "Title", "Name");
  await pick(page, "Priority", "Prio");
  await pick(page, "Status", "State");
  await pick(page, "Steps", "Steps");
  await pick(page, "Expected results", "Expected");
  await pick(page, "Tags", "Tags");
  if (values) {
    for (const [field, word, target] of [["priority", "P1", "high"], ["priority", "P2", "medium"], ["status", "Live", "ready"]] as const) {
      await form(page).getByRole("button", { name: `Add ${field} word` }).click();
      const index = field === "priority" ? (word === "P1" ? 1 : 2) : 1;
      await form(page).getByRole("textbox", { name: `${field[0]!.toUpperCase()}${field.slice(1)} word ${index} in the workbook` }).fill(word);
      await form(page).getByRole("button", { name: new RegExp(`Test Bench ${field} for word ${index}`) }).click();
      await page.getByRole("option", { name: target, exact: true }).click();
    }
  }
}
const grid = (page: Page) => page.getByRole("grid", { name: UI.grid });
const chip = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const rowOf = (page: Page, key: string) => grid(page).getByRole("row").filter({ has: page.getByRole("rowheader", { name: key, exact: true }) });

test("TB-055a: type a path, see the visible sheets, map with a value map, save, check: the classes, the invalid rows and an unchanged project", async ({ page }) => {
  // Alone: 3.7 s (four reads of the file, each a worker start); 40 s for a loaded machine. The other tests run alone in 0.5 to 2.3 s on the default 30 s.
  test.setTimeout(40_000);
  const { call, id, P, snapshot } = await setup(page);
  const file = write("team.xlsx", teamBook());

  // Criterion 7: the browser has no dialog, only the path field. Criterion 62: the empty tab passes the sweep.
  await expect(page.getByRole("button", { name: UI.choose })).toHaveCount(0);
  expect((await call("GET", P + "/workbook")).filePicker).toBe(false);
  expect((await call("GET", P + "/workbook")).source).toBeNull();
  await axe(page);

  // Criterion 1 and 9: the source is saved, the file name and path are shown, the visible sheets are offered and the hidden one is not.
  await useWorkbook(page, file);
  await expect(page.getByText("team.xlsx", { exact: true })).toBeVisible(READ);
  await expect(page.getByText(file, { exact: true })).toBeVisible();
  await expect(page.getByText(/Workbook set\. 2 visible sheets\./)).toBeVisible();
  await selectOf(page, "Sheet").click();
  expect(await page.getByRole("option").allInnerTexts()).toEqual(["Notes", "Cases"]);
  await page.keyboard.press("Escape");
  expect((await call("GET", P + "/workbook")).source.path).toBe(file);
  // Check workbook cannot run before a mapping is saved.
  await expect(page.getByRole("button", { name: UI.check })).toBeDisabled();

  // Criteria 8, 10, 13: sheet, header row, read headers, mapping and value map.
  await mapTeam(page);
  await expect(form(page).getByRole("radio", { name: "Steps in one cell" })).toHaveAttribute("aria-checked", "true");
  await axe(page);
  await form(page).getByRole("button", { name: UI.save }).click();
  await expect(page.getByText("Mapping saved.")).toBeVisible(READ);
  const stored = (await call("GET", P + "/workbook")).source;
  expect(stored.sheet).toBe("Cases");
  expect(stored.headerRow).toBe(2);
  expect(stored.layout).toBe("one-cell");
  // The columns are stored by header text, not by letter.
  expect(stored.mapping).toEqual({ key: "ID", title: "Name", priority: "Prio", status: "State", stepAction: "Steps", stepExpected: "Expected", tags: "Tags" });
  expect(stored.values).toEqual({ priority: { P1: "high", P2: "medium" }, status: { Live: "ready" } });

  // Criteria 30, 31, 32: check, and the project is as it was.
  const before = await snapshot();
  await page.getByRole("button", { name: UI.check }).click();
  await expect(page.getByText(/Checked Cases: 2 new, 1 unchanged, 2 invalid, 1 key exists\. Nothing was changed\./)).toBeVisible(READ);
  const expectedCounts: Array<[string, number]> = [["New", 2], ["Changed", 0], ["Unchanged", 1], ["Invalid", 2], ["Edited here", 0], ["Key exists", 1], ["Not in workbook", 0]];
  for (const [label, n] of expectedCounts) await expect(chip(page, `${label} ${n}`), label).toBeVisible();
  await expect(grid(page).getByRole("row")).toHaveCount(1 + 6);

  // The class of each row is text in its row; an invalid row says row, key, field and the message with the value.
  await expect(rowOf(page, "N01")).toContainText("New");
  await expect(rowOf(page, "N02")).toContainText("New");
  await expect(rowOf(page, "U01")).toContainText("Unchanged");
  await expect(rowOf(page, "X01")).toContainText("Key exists");
  await expect(rowOf(page, "X01")).toContainText("Title");
  await expect(rowOf(page, "B01")).toContainText("Invalid");
  await expect(rowOf(page, "B01")).toContainText("Priority");
  await expect(rowOf(page, "B01")).toContainText('"P9"');
  await expect(rowOf(page, "B01")).toContainText("Prio");
  // The sheet row numbers (header on 2, so the first case is row 3; B01 is row 7).
  await expect(rowOf(page, "N01").getByRole("gridcell").first()).toHaveText("3");
  await expect(rowOf(page, "B01").getByRole("gridcell").first()).toHaveText("7");
  // The blank key row: row 9, no key, Key issue. The all-blank row 8 is skipped silently.
  const orphan = grid(page).getByRole("row").filter({ hasText: "Row without a key" });
  await expect(orphan).toContainText("(no key)");
  await expect(orphan).toContainText("Key");
  await expect(orphan.getByRole("gridcell").first()).toHaveText("9");
  await expect(grid(page).getByRole("row").filter({ hasText: /^8\s/ })).toHaveCount(0);
  await axe(page);

  // Filtering by class lists that class only.
  await chip(page, "Invalid 2").click();
  await expect(grid(page).getByRole("row")).toHaveCount(1 + 2);
  await expect(chip(page, "Invalid 2")).toHaveAttribute("aria-pressed", "true");
  await chip(page, "Invalid 2").click();
  await expect(grid(page).getByRole("row")).toHaveCount(1 + 6);

  // A check writes nothing: Apply is offered but not pressed, and the cases, versions and links are as before.
  await expect(page.getByRole("button", { name: /apply/i })).toHaveCount(1);
  expect(await snapshot()).toBe(before);
  expect((await call("GET", P + "/cases")).length).toBe(2);
  expect(id).toBeTruthy();
});

test("TB-055a: a path that does not exist, a .xlsm path and a directory show their message next to the path field; the typed text stays", async ({ page }) => {
  await setup(page);
  const field = page.getByRole("textbox", { name: UI.pathField });
  const message = async (text: RegExp) => {
    await expect(page.getByText(text)).toBeVisible(READ);
    // The message is the field's description (announced with it), and the field is marked invalid.
    const described = (await field.getAttribute("aria-describedby")) ?? "";
    const texts = await page.evaluate((ids) => ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? ""), described);
    expect(texts.join(" ")).toMatch(text);
    await expect(field).toHaveAttribute("aria-invalid", "true");
  };
  const missing = join(root, "nope", "missing.xlsx");
  await useWorkbook(page, missing);
  await message(/could not be read/);
  await expect(field).toHaveValue(missing);
  await axe(page);
  // A directory (the folder of a real file) and a file with another extension.
  const real = write("plain.xlsx", teamBook());
  const folder = join(root, "folder.xlsx");
  mkdirSync(folder);
  await useWorkbook(page, folder);
  await message(/could not be read/);
  const macro = write("macro.xlsm", teamBook());
  await useWorkbook(page, macro);
  await message(/Choose an \.xlsx workbook/);
  // Typing again clears the message.
  await field.fill(real);
  await expect(page.getByText(/Choose an \.xlsx workbook/)).toHaveCount(0);
  await page.getByRole("button", { name: UI.use }).click();
  await expect(page.getByText("plain.xlsx", { exact: true })).toBeVisible(READ);
});

test("TB-055a: a file that is not a workbook, and a workbook with a macro project, are refused with their message; nothing is stored", async ({ page }) => {
  const { call, P } = await setup(page);
  const text = write("notes.xlsx", Buffer.from("this is not a zip archive"));
  await useWorkbook(page, text);
  await expect(page.getByText(/Choose an \.xlsx workbook/)).toBeVisible(READ);
  const macro = write(
    "macro.xlsx",
    zip([
      ["[Content_Types].xml", "<Types/>"],
      ["xl/vbaProject.bin", "x"],
      ["xl/workbook.xml", "<workbook/>"],
    ]),
  );
  await useWorkbook(page, macro);
  await expect(page.getByText(/macros, links to other files or data connections/)).toBeVisible(READ);
  expect((await call("GET", P + "/workbook")).source).toBeNull();
});

test("TB-055a: a renamed header and a removed sheet fail the check with their message, and the saved settings stay", async ({ page }) => {
  const { call, P } = await setup(page);
  const file = write("team.xlsx", teamBook());
  await useWorkbook(page, file);
  await expect(page.getByText("team.xlsx", { exact: true })).toBeVisible(READ);
  await mapTeam(page, { values: false });
  await form(page).getByRole("button", { name: UI.save }).click();
  await expect(page.getByText("Mapping saved.")).toBeVisible(READ);
  const saved = (await call("GET", P + "/workbook")).source;

  // Criterion 11: the file's header "Prio" is renamed.
  writeFileSync(file, teamBook(TEAM_ROWS.map((cells, index) => (index === 1 ? cells.map((header) => (header === "Prio" ? "Priority level" : header)) : cells))));
  await page.getByRole("button", { name: UI.check }).click();
  const missing = page.getByText(/The column "Prio" is not in the header row/);
  await expect(missing.first()).toBeVisible(READ);
  // Next to the Priority control (its description), and announced.
  const describedBy = (await selectOf(page, "Priority").getAttribute("aria-describedby")) ?? "";
  expect(await page.evaluate((ids) => ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "), describedBy)).toContain('"Prio"');
  await expect(page.locator('[role="alert"], [role="status"], [aria-live]').filter({ hasText: '"Prio"' }).first()).toBeVisible();
  await axe(page);
  expect((await call("GET", P + "/workbook")).source).toEqual(saved);

  // Criterion 9: the stored sheet is gone from the file.
  writeFileSync(file, teamBook(TEAM_ROWS, "Renamed"));
  await page.getByRole("button", { name: UI.check }).click();
  await expect(page.getByText(/saved sheet is no longer in the workbook/).first()).toBeVisible(READ);
  expect((await call("GET", P + "/workbook")).source).toEqual(saved);
});

/** A saved mapping on "Cases", then the file loses that sheet (it is renamed) and the check answers `sheet-missing`. */
async function sheetRemoved(page: Page) {
  const { call, P } = await setup(page);
  const book = (sheet: string) => workbook({ Notes: [["Read me"]], [sheet]: [["Key", "Title"], ["K01", "First"]] });
  const file = write("moved.xlsx", book("Cases"));
  await useWorkbook(page, file);
  await expect(page.getByText("moved.xlsx", { exact: true })).toBeVisible(READ);
  await pick(page, "Sheet", "Cases");
  await form(page).getByRole("button", { name: UI.readHeaders }).click();
  await expect(page.getByText(/Read 2 headers from row 1 of Cases/)).toBeVisible(READ);
  await pick(page, "Key", "Key");
  await pick(page, "Title", "Title");
  await form(page).getByRole("button", { name: UI.save }).click();
  await expect(page.getByText("Mapping saved.")).toBeVisible(READ);
  writeFileSync(file, book("Renamed"));
  await page.getByRole("button", { name: UI.check }).click();
  await expect(page.getByText(/saved sheet is no longer in the workbook/).first()).toBeVisible(READ);
  expect((await call("GET", P + "/workbook")).source.sheet, "the saved settings are kept").toBe("Cases");
}
const offered = async (page: Page) => {
  await selectOf(page, "Sheet").click();
  const names = await page.getByRole("option").allInnerTexts();
  await page.keyboard.press("Escape");
  return names;
};

test("TB-055a criterion 9: after the stored sheet left the file, the Sheet select offers the sheets that are in the file now", async ({ page }) => {
  await sheetRemoved(page);
  expect(await offered(page)).toContain("Renamed");
});

test("TB-055a criterion 9: the same after the page is opened again", async ({ page }) => {
  await sheetRemoved(page);
  await page.reload();
  await expect(page.getByRole("tab", { name: UI.tab, selected: true })).toBeVisible();
  await selectOf(page, "Sheet").waitFor();
  // The tester presses Read headers, as the page invites, to see the sheets of the file.
  await form(page).getByRole("button", { name: UI.readHeaders }).click();
  expect(await offered(page)).toContain("Renamed");
});

test("TB-055a: layout One row per step reads rows with the same key, or a blank key below a key, as one case", async ({ page }) => {
  const { call, P } = await setup(page);
  const rows = [
    ["Key", "Title", "Step", "Result"],
    ["S01", "Two step case", "Open the app", "The page shows"],
    ["", "", "Sign in", "The home page shows"],
    ["S02", "One step case", "Sign out", "The sign-in page shows"],
  ];
  await useWorkbook(page, write("steps.xlsx", workbook({ Cases: rows })));
  await expect(page.getByText("steps.xlsx", { exact: true })).toBeVisible(READ);
  await pick(page, "Sheet", "Cases");
  await form(page).getByRole("button", { name: UI.readHeaders }).click();
  await expect(page.getByText(/Read 4 headers from row 1 of Cases/)).toBeVisible(READ);
  await pick(page, "Key", "Key");
  await pick(page, "Title", "Title");
  await pick(page, "Steps", "Step");
  await pick(page, "Expected results", "Result");
  await form(page).getByRole("radio", { name: "One row per step" }).click();
  await form(page).getByRole("button", { name: UI.save }).click();
  await expect(page.getByText("Mapping saved.")).toBeVisible(READ);
  expect((await call("GET", P + "/workbook")).source.layout).toBe("row-per-step");
  await page.getByRole("button", { name: UI.check }).click();
  // Two cases from three rows.
  await expect(page.getByText(/Checked Cases: 2 new\./)).toBeVisible(READ);
  await expect(chip(page, "New 2")).toBeVisible();
  await expect(grid(page).getByRole("row")).toHaveCount(1 + 2);
  await expect(rowOf(page, "S01")).toContainText("New");
  await expect(rowOf(page, "S02")).toContainText("New");
});

test("TB-055a: Remove workbook asks first, then the source and its mapping are gone and Check workbook is not offered", async ({ page }) => {
  const { call, P } = await setup(page);
  const file = write("team.xlsx", teamBook());
  await useWorkbook(page, file);
  await expect(page.getByText("team.xlsx", { exact: true })).toBeVisible(READ);
  await page.getByRole("button", { name: UI.remove }).click();
  const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog")).first();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /cancel/i }).click();
  await expect(dialog).toHaveCount(0);
  expect((await call("GET", P + "/workbook")).source.path).toBe(file);
  await page.getByRole("button", { name: UI.remove }).click();
  await page.getByRole("alertdialog").or(page.getByRole("dialog")).first().getByRole("button", { name: UI.remove }).click();
  await expect(page.getByText("Workbook removed.")).toBeVisible(READ);
  expect((await call("GET", P + "/workbook")).source).toBeNull();
  await expect(page.getByRole("button", { name: UI.check })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: UI.pathField })).toBeVisible();
});

/** Presses Tab (nothing else) until the control has the focus; fails naming the control when it is never reached. */
async function tabTo(page: Page, control: Locator, what: string, max = 150) {
  for (let step = 0; step < max; step++) {
    if (await control.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`${what} was not reached by Tab in ${max} presses`);
}
/** Opens a listbox select that has the focus with Enter, types the option's name and chooses it with Enter. */
async function keyPick(page: Page, option: string) {
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.type(option);
  await expect(page.getByRole("option", { name: option, exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toHaveCount(0);
}

test("TB-055a criterion 62: choose, sheet, header row, key, mapping and check, with the keyboard alone; the result is announced", async ({ page }) => {
  const { call, P } = await setup(page);
  const file = write("keys.xlsx", workbook({ Cases: [["Key", "Title", "Steps", "Expected"], ["K01", "First", "Open", "Shows"], ["K02", "Second", "Close", "Gone"]] }));
  // Leave the page's own controls out of the way: the walk starts from the top of the document.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  // The path field, typed on the keyboard, and Enter submits the form.
  await tabTo(page, page.getByRole("textbox", { name: UI.pathField }), "the path field");
  await page.keyboard.type(file);
  await page.keyboard.press("Enter");
  await expect(page.getByText("keys.xlsx", { exact: true })).toBeVisible(READ);
  await expect(page.getByText(/Workbook set\. 1 visible sheet\./)).toBeVisible();

  // Sheet, then the header row (a whole number, 1 to 50).
  const sheet = selectOf(page, "Sheet");
  await tabTo(page, sheet, "the Sheet select");
  await keyPick(page, "Cases");
  const row = form(page).getByRole("textbox", { name: UI.headerRow });
  await tabTo(page, row, "the Header row field");
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("1");
  await tabTo(page, form(page).getByRole("button", { name: UI.readHeaders }), "Read headers");
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Read 4 headers from row 1 of Cases/)).toBeVisible(READ);

  // The layout radio group is reached and changed with the arrows, then back.
  const oneCell = form(page).getByRole("radio", { name: "Steps in one cell" });
  await tabTo(page, oneCell, "the layout group");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Space");
  await expect(form(page).getByRole("radio", { name: "One row per step" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Space");
  await expect(oneCell).toHaveAttribute("aria-checked", "true");

  // Key, Title, Steps and Expected results, each a select reached by Tab.
  for (const [label, header] of [["Key", "Key"], ["Title", "Title"], ["Steps", "Steps"], ["Expected results", "Expected"]] as const) {
    const select = selectOf(page, label);
    await tabTo(page, select, `the ${label} select`);
    await keyPick(page, header);
    await expect(select).toContainText(header);
  }

  // Save, then check; the result is announced in a live region.
  await tabTo(page, form(page).getByRole("button", { name: UI.save }), "Save mapping");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Mapping saved.")).toBeVisible(READ);
  expect((await call("GET", P + "/workbook")).source.mapping).toEqual({ key: "Key", title: "Title", stepAction: "Steps", stepExpected: "Expected" });
  await tabTo(page, page.getByRole("button", { name: UI.check }), "Check workbook");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: /Checked Cases: 2 new\. Nothing was changed\./ })).toBeVisible(READ);

  // The class filter is a group of toggle buttons reached and pressed with the keyboard; the class names are text.
  const invalid = chip(page, "Invalid 0");
  await tabTo(page, chip(page, "New 2"), "the New filter");
  await page.keyboard.press("Space");
  await expect(chip(page, "New 2")).toHaveAttribute("aria-pressed", "true");
  await expect(grid(page).getByRole("row")).toHaveCount(1 + 2);
  await expect(invalid).toBeVisible();
  await expect(rowOf(page, "K01")).toContainText("New");
  await axe(page);
});

test("TB-055a criterion 62: a header row outside 1 to 50 is refused next to its field and announced with it", async ({ page }) => {
  await setup(page);
  await useWorkbook(page, write("rows.xlsx", workbook({ Cases: [["Key", "Title"], ["K01", "First"]] })));
  await expect(page.getByText("rows.xlsx", { exact: true })).toBeVisible(READ);
  await pick(page, "Sheet", "Cases");
  const row = form(page).getByRole("textbox", { name: UI.headerRow });
  for (const bad of ["0", "51", "1.5", "x"]) {
    await row.fill(bad);
    await form(page).getByRole("button", { name: UI.readHeaders }).click();
    await expect(form(page).getByText("Enter a whole number from 1 to 50."), bad).toBeVisible();
    await expect(row, bad).toHaveAttribute("aria-invalid", "true");
    // The message is the field's description, so it is read with the field.
    const described = (await row.getAttribute("aria-describedby")) ?? "";
    expect(await page.evaluate((ids) => ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "), described), bad).toContain("whole number from 1 to 50");
  }
  // A valid number clears it and reads the headers.
  await row.fill("1");
  await expect(row).not.toHaveAttribute("aria-invalid", "true");
  await form(page).getByRole("button", { name: UI.readHeaders }).click();
  await expect(page.getByText(/Read 2 headers from row 1 of Cases/)).toBeVisible(READ);
});

test("TB-055a defect: after a refused header row the keyboard focus is on the Header row field, not on its help button", async ({ page }) => {
  await setup(page);
  await useWorkbook(page, write("focus.xlsx", workbook({ Cases: [["Key", "Title"], ["K01", "First"]] })));
  await expect(page.getByText("focus.xlsx", { exact: true })).toBeVisible(READ);
  await pick(page, "Sheet", "Cases");
  const row = form(page).getByRole("textbox", { name: UI.headerRow });
  await row.fill("51");
  await tabTo(page, form(page).getByRole("button", { name: UI.readHeaders }), "Read headers");
  await page.keyboard.press("Enter");
  await expect(form(page).getByText("Enter a whole number from 1 to 50.")).toBeVisible();
  await expect(row, "the focus moves to the field that is wrong").toBeFocused();
});
