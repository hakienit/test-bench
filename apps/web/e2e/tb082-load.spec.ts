import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";

// TB-082 (ADR 0066), local mode, in a real browser: a person imports a load-test summary into a finished run with the keyboard and
// a file, the Load test panel shows the scenario against its earlier runs in the same environment (a drop is written in words, the
// p95 sparkline has a text label, another project's rows never show), the release gate reads again and shows the load check when
// the rule is on, a second import says "Already imported", an invalid file and a file over 1 MB are refused (the large one is not
// sent), and the rules form sets and clears "Load thresholds met" by keyboard. The rules are proven at the API in
// apps/server/src/tb082-load.test.ts. Own project and names per run. The app remembers its project in localStorage: it is written
// and the page reloaded, and a decoy project that sorts first stands where a wrong default would be picked (TB-075).

const unique = () => Math.random().toString(36).slice(2, 8);
const JUNIT = '<testsuite><testcase name="L01 checkout" time="1"/></testsuite>';
const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
const summary = (p95Ms: number, thresholds: Array<{ name: string; ok: boolean }> = [{ name: "p95 under 500 ms", ok: true }]) =>
  Buffer.from(JSON.stringify({ format: "test-bench-load-summary", version: 1, scenarios: [{ name: "checkout", requests: 12000, errorRate: 0.0123, avgMs: 210, p95Ms, p99Ms: 890, requestsPerSecond: 199.94, thresholds }] }));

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
    const reply = await fetch(`${origin}/api/v1/ingest?label=${encodeURIComponent("TB082 " + unique())}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: JUNIT });
    expect(reply.status, await reply.clone().text()).toBe(201);
    return ((await reply.json()) as { id: string }).id;
  };
  const importWithToken = async (token: string, run: string, body: Buffer) => {
    const reply = await fetch(`${origin}/api/v1/ingest/load?runId=${run}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: new Uint8Array(body) });
    expect(reply.status, await reply.clone().text()).toBe(201);
  };
  const open = async (hash: string) => {
    await page.goto(`${origin}/#/${hash}`);
    await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project.id);
    await page.reload();
  };
  return { call, project, decoy, tokens, finishedRun, importWithToken, open };
}

const file = (buffer: Buffer, name = "load.json") => ({ name, mimeType: "application/json", buffer });
const gateRow = (page: Page) => page.getByRole("grid", { name: "Gate checks" }).getByRole("row").filter({ hasText: "Load thresholds" });

test("TB-082: a finished run takes a load summary by keyboard; the panel shows the trend and a drop in words, the gate reads again, a second import is refused", async ({ page }) => {
  test.setTimeout(180_000);
  const { call, project, decoy, tokens, finishedRun, importWithToken, open } = await setup(page, "Load e2e");
  expect((await call("PUT", `/projects/${project.id}/gate-rules`, { baseVersion: 0, rules: { ...FOUR, loadThresholds: true } })).version).toBe(1);

  // An earlier run of the same scenario (imported by CI with the token), and another project's run of the same name.
  await importWithToken(tokens.project, await finishedRun(tokens.project), summary(100));
  await importWithToken(tokens.decoy, await finishedRun(tokens.decoy), summary(1));
  void decoy;
  const run = await finishedRun(tokens.project);
  await open("runs/" + run);

  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Load test" }) });
  await expect(panel.getByText("No load summary was imported for this run")).toBeVisible();
  await expect(page.getByRole("grid", { name: "Gate checks" })).toBeVisible();
  await expect(gateRow(page), "no summary, no load check").toHaveCount(0);
  await axe(page);

  // By keyboard: the button takes focus and is pressed with Enter (the file itself goes into the hidden input).
  const button = panel.getByRole("button", { name: "Import load summary" });
  await button.focus();
  await expect(button).toBeFocused();
  const chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await chooser).setFiles(file(summary(300, [{ name: "p95 under 500 ms", ok: true }, { name: "errors under 1%", ok: false }])));

  await expect(panel.getByRole("status")).toHaveText("Load summary imported");
  const table = panel.getByRole("grid", { name: "checkout" });
  await expect(table).toBeVisible();
  // This run and the earlier one only: the decoy project's p95 of 1 never shows.
  const rows = table.getByRole("row");
  await expect(rows).toHaveCount(3);
  const newest = rows.nth(1);
  await expect(newest.getByRole("rowheader")).toHaveCount(1);
  await expect(newest).toContainText("1.23%");
  await expect(newest).toContainText("1 of 2 breached");
  await expect(newest).toContainText("p95 100 ms");
  await expect(newest).toContainText("Drop: p95 +200%");
  await expect(rows.nth(2)).toContainText("0 of 1 breached");
  await expect(table).not.toContainText("p95 1 ms");
  await expect(panel.getByRole("list", { name: "Thresholds of checkout" }).getByRole("listitem")).toHaveText(["OKp95 under 500 ms", "Breachederrors under 1%"]);
  await expect(panel.getByRole("img", { name: "p95 over 2 runs: first 100 ms, last 300 ms, lowest 100 ms, highest 300 ms" })).toBeVisible();

  // The gate was read again: the load check is there, with its label and the word.
  await expect(gateRow(page)).toHaveCount(1);
  const cells = await gateRow(page).getByRole("gridcell").allInnerTexts();
  expect([...(await gateRow(page).getByRole("rowheader").allInnerTexts()), ...cells]).toEqual(["Load thresholds", "0 breached", "1", "Not met"]);
  await expect(page.locator("main")).not.toContainText("loadThresholds");
  await axe(page);

  // A second import, even of a good file, is refused and the panel stays.
  await page.getByLabel("Load summary file").setInputFiles(file(summary(120)));
  await expect(panel.getByRole("status")).toHaveText("Already imported");
  await expect(table).toBeVisible();
});

test("TB-082: an invalid file and a file over 1 MB are refused with their own text, and the large one is not sent", async ({ page }) => {
  test.setTimeout(120_000);
  const { project, tokens, finishedRun, open } = await setup(page, "Load refusals");
  void project;
  const run = await finishedRun(tokens.project);
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/load")) posts.push(request.url());
  });
  await open("runs/" + run);
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Load test" }) });
  await expect(panel.getByText("No load summary was imported for this run")).toBeVisible();
  const input = page.getByLabel("Load summary file");

  await input.setInputFiles(file(Buffer.from("not a summary")));
  await expect(panel.getByRole("status")).toHaveText("Not a valid load summary");
  expect(posts).toHaveLength(1);

  await input.setInputFiles(file(Buffer.alloc(1024 * 1024 + 1, 0x20)));
  await expect(panel.getByRole("status")).toHaveText("The file is larger than 1 MB");
  expect(posts, "the large file was not sent").toHaveLength(1);
  await expect(panel.getByText("No load summary was imported for this run")).toBeVisible();

  // Nothing was stored, so a good file still goes in.
  await input.setInputFiles(file(summary(200)));
  await expect(panel.getByRole("status")).toHaveText("Load summary imported");
  await expect(panel.getByRole("grid", { name: "checkout" })).toBeVisible();
  await axe(page);
});

test("TB-082: the rules form sets and clears Load thresholds met by keyboard; the list and the versions table say so", async ({ page }) => {
  test.setTimeout(120_000);
  const { project, open } = await setup(page, "Load rules");
  await open(`projects/${project.id}?tab=integrations`);
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  await expect(panel.getByText("Default rules (none saved yet)")).toBeVisible();
  await expect(panel).toContainText("Load thresholds: not checked");

  const edit = panel.getByRole("button", { name: "Edit rules" });
  await edit.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit release gate rules" });
  const box = dialog.getByRole("checkbox", { name: "Load thresholds met" });
  await expect(box).not.toBeChecked();
  await box.focus();
  await page.keyboard.press("Space");
  await expect(box).toBeChecked();
  await axe(page);
  await dialog.getByRole("button", { name: "Save rules" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).toContainText("Load thresholds: checked");
  await expect(panel.getByRole("grid", { name: "Gate rule versions" })).toContainText("Load thresholds met");

  // Clear it again: a new version without the key.
  await edit.focus();
  await page.keyboard.press("Enter");
  await expect(box).toBeChecked();
  await box.focus();
  await page.keyboard.press("Space");
  await expect(box).not.toBeChecked();
  await dialog.getByRole("button", { name: "Save rules" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).toContainText("Load thresholds: not checked");
  await expect(panel).toContainText("Rules version 2");
});
