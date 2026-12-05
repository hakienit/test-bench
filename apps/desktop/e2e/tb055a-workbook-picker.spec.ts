import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { api, cleanup, dashboard, launch, newScratch } from "./fixtures/launch";

// TB-055a criteria 5 and 6 (desktop): the native open-file dialog of the Workbook tab. The dialog is replaced through the module
// object in the main process (`dialog.showOpenDialog`, as local-clone.spec.ts does), so no native window opens. The files are real
// workbooks because the server accepts a picked path only for a regular file and the "Use this workbook" call reads it. The
// workbook builder is the one of apps/web/e2e/tb055a-workbook.spec.ts. Reading, mapping and refusals are proven over HTTP in
// apps/server (tb055a-workbook.test.ts) and the page in apps/web. Opt-in suite, run by `pnpm test:e2e:desktop` and the CI job desktop-e2e.

// Texts the page shows, collected here so a wording change is one edit.
const UI = { tab: "Workbook", pathField: /workbook path|path/i, choose: "Choose workbook", use: "Use this workbook" };

let scratch = "";
test.beforeEach(async () => {
  scratch = await newScratch();
});
test.afterEach(async () => {
  await cleanup(scratch);
});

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

/** Three workbooks in one folder beside (never inside) the data directory; the real paths, as the server stores them. */
function folderWithThree(): { folder: string; files: string[] } {
  const folder = join(scratch, "team-sheets");
  mkdirSync(folder);
  const files = ["alpha.xlsx", "beta.xlsx", "gamma.xlsx"].map((name, index) => {
    const path = join(folder, name);
    writeFileSync(path, workbook({ Cases: [["Key", "Title"], ["W" + index, "Row of " + name]] }));
    return realpathSync(path);
  });
  return { folder: realpathSync(folder), files };
}

/** Replaces `dialog.showOpenDialog`: records its options and answers `result` (changeable with `answerPicker`). */
async function stubPicker(app: ElectronApplication, result: { canceled: boolean; filePaths: string[] }) {
  await app.evaluate(({ dialog }, result) => {
    const g = globalThis as any;
    g.__pickerOptions = [];
    g.__pickerResult = result;
    (dialog as any).showOpenDialog = async (...args: any[]) => {
      g.__pickerOptions.push(args[args.length - 1]);
      return g.__pickerResult;
    };
  }, result);
}
const answerPicker = (app: ElectronApplication, result: { canceled: boolean; filePaths: string[] }) =>
  app.evaluate((_, result) => void ((globalThis as any).__pickerResult = result), result);
const pickerCalls = (app: ElectronApplication): Promise<Array<Record<string, any>>> => app.evaluate(() => (globalThis as any).__pickerOptions ?? []);

/** A new project with its Workbook tab open; the page's own `PUT /workbook` calls are counted. */
async function openTab(page: Page) {
  const project = await api(page, "POST", "/projects", { name: "Workbook desktop " + Date.now().toString(36) });
  expect(project.status).toBe(201);
  const puts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && /\/workbook$/.test(request.url())) puts.push(request.url());
  });
  await page.evaluate((hash) => (location.hash = hash), `#/projects/${project.body.id}?tab=workbook`);
  await expect(page.getByRole("tab", { name: UI.tab, selected: true })).toBeVisible();
  return { id: project.body.id as string, puts, field: page.getByRole("textbox", { name: UI.pathField }) };
}

test("AC5: the desktop app offers Choose workbook and the typed path field; the server reports the picker", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const { id, field } = await openTab(page);
  await expect(page.getByRole("button", { name: UI.choose })).toBeVisible();
  await expect(field).toBeVisible();
  const state = await api(page, "GET", `/projects/${id}/workbook`);
  expect(state.status).toBe(200);
  expect(state.body.filePicker).toBe(true);
  expect(state.body.source).toBeNull();
});

test("AC5: Choose workbook opens an open-file dialog filtered to .xlsx, the picked path fills the field and nothing is stored until Use this workbook", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const { folder, files } = folderWithThree();
  await stubPicker(app, { canceled: false, filePaths: [files[1]!] });
  const { id, puts, field } = await openTab(page);
  await page.getByRole("button", { name: UI.choose }).click();
  await expect(field).toHaveValue(files[1]!);
  const calls = await pickerCalls(app);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.title).toBe("Choose the workbook");
  expect(calls[0]!.properties).toEqual(["openFile"]);
  expect(calls[0]!.filters).toHaveLength(1);
  expect(calls[0]!.filters[0].extensions).toEqual(["xlsx"]);
  expect(calls[0]!.defaultPath, "no workbook is stored yet, so the dialog has no start folder").toBeUndefined();
  // Choosing changes no setting: the page then sends the path with "Use this workbook".
  expect(puts).toEqual([]);
  expect((await api(page, "GET", `/projects/${id}/workbook`)).body.source).toBeNull();

  // AC6: with three workbooks in the folder, only the picked file is stored.
  await page.getByRole("button", { name: UI.use }).click();
  await expect.poll(async () => (await api(page, "GET", `/projects/${id}/workbook`)).body.source?.path ?? null, { message: "the picked workbook was stored", timeout: 30_000 }).toBe(files[1]!);
  const state = (await api(page, "GET", `/projects/${id}/workbook`)).body;
  expect(state.source.fileName).toBe("beta.xlsx");
  expect(state.source.path).not.toBe(folder);
  expect(puts).toHaveLength(1);
  expect(JSON.stringify(state)).not.toContain("alpha.xlsx");
  expect(JSON.stringify(state)).not.toContain("gamma.xlsx");
});

test("AC5: a second pick starts in the stored workbook's folder and a new pick replaces the field", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const { files } = folderWithThree();
  await stubPicker(app, { canceled: false, filePaths: [files[0]!] });
  const { id, field } = await openTab(page);
  await page.getByRole("button", { name: UI.choose }).click();
  await expect(field).toHaveValue(files[0]!);
  await page.getByRole("button", { name: UI.use }).click();
  await expect.poll(async () => (await api(page, "GET", `/projects/${id}/workbook`)).body.source?.path ?? null, { message: "the first workbook was stored", timeout: 30_000 }).toBe(files[0]!);
  await answerPicker(app, { canceled: false, filePaths: [files[2]!] });
  await page.getByRole("button", { name: UI.choose }).click();
  await expect(field).toHaveValue(files[2]!);
  const calls = await pickerCalls(app);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.defaultPath).toBe(dirname(files[0]!));
  // The stored source is still the first file until the page sends the new one.
  expect((await api(page, "GET", `/projects/${id}/workbook`)).body.source.path).toBe(files[0]!);
});

test("AC5: cancelling the dialog, and an empty answer, keep the field and send no PUT", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubPicker(app, { canceled: true, filePaths: [] });
  const { id, puts, field } = await openTab(page);
  await field.fill("/typed/before/the/dialog.xlsx");
  await page.getByRole("button", { name: UI.choose }).click();
  await expect.poll(async () => (await pickerCalls(app)).length, { message: "the dialog opened", timeout: 30_000 }).toBe(1);
  await expect(field).toHaveValue("/typed/before/the/dialog.xlsx");
  // The same when the dialog answers an empty list without the cancelled flag.
  await answerPicker(app, { canceled: false, filePaths: [] });
  await page.getByRole("button", { name: UI.choose }).click();
  await expect.poll(async () => (await pickerCalls(app)).length, { message: "the dialog opened again", timeout: 30_000 }).toBe(2);
  await expect(field).toHaveValue("/typed/before/the/dialog.xlsx");
  expect(puts).toEqual([]);
  expect((await api(page, "GET", `/projects/${id}/workbook`)).body.source).toBeNull();
  await expect(page.getByRole("button", { name: UI.choose })).toBeEnabled();
});

test("AC5: the picker route answers the picked path, or null when cancelled, and changes no setting", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const { files } = folderWithThree();
  const project = await api(page, "POST", "/projects", { name: "Workbook picker route " + Date.now().toString(36) });
  await stubPicker(app, { canceled: false, filePaths: [files[2]!] });
  const picked = await api(page, "POST", `/projects/${project.body.id}/workbook/picker`);
  expect(picked).toEqual({ status: 200, body: { path: files[2]! } });
  await answerPicker(app, { canceled: true, filePaths: [] });
  expect(await api(page, "POST", `/projects/${project.body.id}/workbook/picker`)).toEqual({ status: 200, body: { path: null } });
  // A folder answered where a file is expected is refused by the server side (not a regular file): null.
  await answerPicker(app, { canceled: false, filePaths: [dirname(files[0]!)] });
  expect(await api(page, "POST", `/projects/${project.body.id}/workbook/picker`)).toEqual({ status: 200, body: { path: null } });
  expect((await api(page, "GET", `/projects/${project.body.id}/workbook`)).body.source).toBeNull();
  expect((await api(page, "POST", "/projects/00000000-0000-4000-8000-000000000000/workbook/picker")).status).toBe(404);
});
