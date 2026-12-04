import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";

// TB-080a (ADR 0070), local mode, in a real browser: a person imports an accessibility result into a finished run with the keyboard
// and a file, the Accessibility panel shows each page as a labelled table with a row header and "First scan, no comparison" for
// the first scan, a later run of the same group shows what is new in words (never colour alone) and a sparkline whose text names
// first, last, lowest and highest, another project's scans never show, the page URL is text and not a link, refused files are
// named and an oversized one is not sent. The rules form turns "New serious accessibility violations at most" on at 0 by keyboard
// (0 is on, empty is off), and the release gate of a later run shows the check with its label, "at most 0", the number and the
// word, never the raw key. The rules are proven at the API in apps/server/src/tb080a-accessibility.test.ts. Own project and
// names per run; the app remembers its project in localStorage, so it is written and the page reloaded, and a decoy project that
// sorts first stands where a wrong default would be picked (TB-075).

const unique = () => Math.random().toString(36).slice(2, 8);
const JUNIT = '<testsuite><testcase name="A01 checkout" time="1"/></testsuite>';
const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
const LABEL = "New serious accessibility violations";
const PAGE = "https://shop.example.test/checkout";
const nodes = (n: number) => Array.from({ length: n }, () => ({}));
const scan = (url: string, ...violations: Array<[string, string | null, number]>) =>
  Buffer.from(JSON.stringify({ url, violations: violations.map(([id, impact, count]) => ({ id, impact, nodes: nodes(count) })) }));

type Call = (method: string, path: string, body?: unknown) => Promise<any>;

/** A project the app will show, a decoy that sorts first, and an upload token for each. */
async function setup(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as Call;
  const decoy = await call("POST", "/projects", { name: "000 decoy " + unique() });
  const project = await call("POST", "/projects", { name: name + " " + unique() });
  const tokenOf = async (id: string) => (await call("POST", `/projects/${id}/ingest-tokens`, { name: "CI" })).token as string;
  const tokens = { project: await tokenOf(project.id), decoy: await tokenOf(decoy.id) };
  const finishedRun = async (token: string) => {
    const reply = await fetch(`${origin}/api/v1/ingest?label=${encodeURIComponent("TB080a " + unique())}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: JUNIT });
    expect(reply.status, await reply.clone().text()).toBe(201);
    return ((await reply.json()) as { id: string }).id;
  };
  const importWithToken = async (token: string, run: string, body: Buffer) => {
    const reply = await fetch(`${origin}/api/v1/ingest/accessibility?runId=${run}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: new Uint8Array(body) });
    expect(reply.status, await reply.clone().text()).toBe(201);
    expect(await reply.json()).toEqual({ id: run, urls: 1 });
  };
  const open = async (hash: string) => {
    await page.goto(`${origin}/#/${hash}`);
    await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project.id);
    await page.reload();
  };
  return { call, project, decoy, tokens, finishedRun, importWithToken, open };
}

const file = (buffer: Buffer, name = "accessibility.json") => ({ name, mimeType: "application/json", buffer });
const panelOf = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "Accessibility", exact: true }) });
const gateRow = (page: Page) => page.getByRole("grid", { name: "Gate checks" }).getByRole("row").filter({ hasText: LABEL });
const cellsOf = async (row: ReturnType<typeof gateRow>) => [...(await row.getByRole("rowheader").allInnerTexts()), ...(await row.getByRole("gridcell").allInnerTexts())];

test("TB-080a: a finished run takes an accessibility result by keyboard; the panel shows the first scan, a later run shows what is new in words with a labelled sparkline, and the release gate shows the check", async ({ page }) => {
  test.setTimeout(180_000);
  const { project, decoy, tokens, finishedRun, importWithToken, open } = await setup(page, "A11y e2e");
  void decoy;

  // Another project's scan of the same page never shows here.
  await importWithToken(tokens.decoy, await finishedRun(tokens.decoy), scan(PAGE, ["decoy-rule", "critical", 9]));

  // First run, by keyboard.
  const first = await finishedRun(tokens.project);
  await open("runs/" + first);
  const panel = panelOf(page);
  await expect(panel.getByText("No accessibility scan was imported for this run")).toBeVisible();
  await expect(page.getByRole("grid", { name: "Gate checks" })).toBeVisible();
  await expect(gateRow(page), "no scan, no check").toHaveCount(0);
  await axe(page);

  const button = panel.getByRole("button", { name: "Import accessibility result" });
  await button.focus();
  await expect(button).toBeFocused();
  const chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await chooser).setFiles(file(scan(PAGE, ["color-contrast", "serious", 2], ["image-alt", "minor", 1])));
  await expect(panel.getByRole("status")).toHaveText("Accessibility result imported");

  const table = panel.getByRole("grid", { name: PAGE });
  await expect(table).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(2);
  const only = table.getByRole("row").nth(1);
  await expect(only.getByRole("rowheader")).toHaveCount(1);
  expect(await only.getByRole("gridcell").allInnerTexts()).toEqual(["—", "0", "1", "0", "1", "0", "3", "First scan, no comparison"]);
  // The URL is a heading with text, never a link, and one scan has no sparkline.
  await expect(panel.getByRole("heading", { name: PAGE })).toBeVisible();
  await expect(panel.getByRole("link")).toHaveCount(0);
  await expect(panel.getByRole("img")).toHaveCount(0);
  await axe(page);

  // The rule is turned on at 0 in Integrations, by keyboard (the form is also tested in the next test).
  await open(`projects/${project.id}?tab=integrations`);
  const gate = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  await expect(gate).toContainText(`${LABEL} at most: not checked`);
  const edit = gate.getByRole("button", { name: "Edit rules" });
  await edit.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit release gate rules" });
  const limit = dialog.getByRole("textbox", { name: `${LABEL} at most` });
  await limit.focus();
  await page.keyboard.type("0");
  await dialog.getByRole("button", { name: "Save rules" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(gate).toContainText(`${LABEL} at most: 0`);

  // The first run is a baseline now: the check is there, with 0 new.
  await open("runs/" + first);
  await expect(gateRow(page)).toHaveCount(1);
  expect(await cellsOf(gateRow(page))).toEqual([LABEL, "at most 0", "0", "Met"]);

  // A second run of the same group: one new serious rule, one rule that was there, one minor.
  const second = await finishedRun(tokens.project);
  await open("runs/" + second);
  await expect(panelOf(page).getByText("No accessibility scan was imported for this run")).toBeVisible();
  // The gate table is loaded (a known row is there) before "no check" is asserted.
  await expect(page.getByRole("grid", { name: "Gate checks" }).getByRole("row").filter({ hasText: "Blocking failures" })).toHaveCount(1);
  await expect(gateRow(page), "no scan on this run, no check").toHaveCount(0);
  await page.getByLabel("Accessibility result file").setInputFiles(file(scan(PAGE, ["color-contrast", "serious", 2], ["link-name", "critical", 1])));
  await expect(panelOf(page).getByRole("status")).toHaveText("Accessibility result imported");
  const trend = panelOf(page).getByRole("grid", { name: PAGE });
  await expect(trend.getByRole("row")).toHaveCount(3);
  await expect(trend).not.toContainText("decoy");
  const newest = trend.getByRole("row").nth(1);
  await expect(newest.getByRole("rowheader")).toHaveCount(1);
  expect(await newest.getByRole("gridcell").allInnerTexts()).toEqual(["—", "1", "1", "0", "0", "0", "3", "New: 1"]);
  expect(await trend.getByRole("row").nth(2).getByRole("gridcell").allInnerTexts()).toEqual(["—", "0", "1", "0", "1", "0", "3", "First scan, no comparison"]);
  await expect(panelOf(page).getByRole("img", { name: "Serious and critical over 2 scans: first 1, last 2, lowest 1, highest 2" })).toBeVisible();

  // The gate was read again: the check is there with its label, the limit, the number and the word.
  await expect(gateRow(page)).toHaveCount(1);
  expect(await cellsOf(gateRow(page))).toEqual([LABEL, "at most 0", "1", "Not met"]);
  await expect(page.locator("main")).not.toContainText("maxNewSerious");
  await axe(page);
});

test("TB-080a: a refused file is named and stores nothing, a file over 10 MB is not sent, and a good file then goes in; a later import of the same page replaces its row", async ({ page }) => {
  test.setTimeout(180_000);
  const { tokens, finishedRun, open } = await setup(page, "A11y refusals");
  const run = await finishedRun(tokens.project);
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/accessibility")) posts.push(request.url());
  });
  await open("runs/" + run);
  const panel = panelOf(page);
  await expect(panel.getByText("No accessibility scan was imported for this run")).toBeVisible();
  const input = page.getByLabel("Accessibility result file");

  const refusals: Array<[string, Buffer, string]> = [
    ["not JSON", Buffer.from("not a result"), "Not a valid accessibility result"],
    ["a result without violations", Buffer.from(JSON.stringify({ url: PAGE })), "Not a valid accessibility result"],
    ["no page URL", Buffer.from(JSON.stringify({ violations: [] })), "The file names no page URL"],
    ["an address that is not http", scan("ftp://shop.example.test/", ["a-rule", "minor", 1]), "A page URL is not a valid http or https address"],
    ["one page twice", Buffer.from(JSON.stringify([{ url: PAGE, violations: [] }, { url: PAGE, violations: [] }])), "The file lists one page twice"],
  ];
  for (const [index, [why, body, text]] of refusals.entries()) {
    await input.setInputFiles(file(body));
    await expect(panel.getByRole("status"), why).toHaveText(text);
    expect(posts, why).toHaveLength(index + 1);
  }
  await expect(panel.getByText("No accessibility scan was imported for this run")).toBeVisible();

  await input.setInputFiles(file(Buffer.alloc(10 * 1024 * 1024 + 1, 0x20)));
  await expect(panel.getByRole("status")).toHaveText("The file is larger than 10 MB");
  expect(posts, "the large file was not sent").toHaveLength(refusals.length);
  await expect(panel.getByText("No accessibility scan was imported for this run")).toBeVisible();

  // Nothing was stored, so a good file still goes in; a second file of the same page replaces its row.
  await input.setInputFiles(file(scan(PAGE, ["color-contrast", "serious", 1])));
  await expect(panel.getByRole("status")).toHaveText("Accessibility result imported");
  const table = panel.getByRole("grid", { name: PAGE });
  await expect(table.getByRole("row")).toHaveCount(2);
  await input.setInputFiles(file(scan(PAGE, ["image-alt", "moderate", 4])));
  await expect(panel.getByRole("status")).toHaveText("Accessibility result imported");
  await expect(table.getByRole("row")).toHaveCount(2);
  expect(await table.getByRole("row").nth(1).getByRole("gridcell").allInnerTexts()).toEqual(["—", "0", "0", "1", "0", "0", "4", "First scan, no comparison"]);
  await axe(page);
});

test("TB-080a: the rules form sets 0, a number and an empty field by keyboard (0 is on, empty is off); the list and the versions table say so; a bad value is refused with its message and keeps what was typed", async ({ page }) => {
  test.setTimeout(120_000);
  const { project, open } = await setup(page, "A11y rules");
  await open(`projects/${project.id}?tab=integrations`);
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  await expect(panel.getByText("Default rules (none saved yet)")).toBeVisible();
  await expect(panel).toContainText(`${LABEL} at most: not checked`);

  const edit = panel.getByRole("button", { name: "Edit rules" });
  const dialog = page.getByRole("dialog", { name: "Edit release gate rules" });
  const limit = dialog.getByRole("textbox", { name: `${LABEL} at most` });
  const save = dialog.getByRole("button", { name: "Save rules" });
  const openForm = async () => {
    await edit.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
  };

  // A bad value is refused in the form; the dialog stays and the text stays.
  await openForm();
  await expect(limit).toHaveValue("");
  await limit.focus();
  await page.keyboard.type("-1");
  await save.click();
  await expect(dialog.getByText("Leave empty, or enter a whole number from 0 to 100,000.")).toBeVisible();
  await expect(limit).toHaveValue("-1");
  await axe(page);
  await limit.fill("");
  await limit.focus();
  await page.keyboard.type("0");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).toContainText(`${LABEL} at most: 0`);
  await expect(panel.getByRole("grid", { name: "Gate rule versions" })).toContainText(`${LABEL} at most 0`);
  await expect(panel).not.toContainText("maxNewSerious");

  // 0 is kept when the form opens again; a number replaces it.
  await openForm();
  await expect(limit).toHaveValue("0");
  await limit.fill("7");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).toContainText(`${LABEL} at most: 7`);

  // Empty switches it off: a new version without the key.
  await openForm();
  await expect(limit).toHaveValue("7");
  await limit.fill("");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).toContainText(`${LABEL} at most: not checked`);
  await expect(panel).toContainText("Rules version 3");
  await expect(panel.getByRole("grid", { name: "Gate rule versions" })).toContainText(`${LABEL} at most 7`);

  // The CI command is there, after the findings one, with no tool name.
  const command = page.getByLabel("Accessibility upload command");
  await expect(command).toContainText("--data-binary @accessibility.json");
  await expect(command).toContainText("/api/v1/ingest/accessibility?runId=$RUN_ID");
  await command.focus();
  await expect(command).toBeFocused();
  await axe(page);
});
