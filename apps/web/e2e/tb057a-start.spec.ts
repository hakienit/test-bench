import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { axe, caller, primaries, setProject, setTheme, type Call } from "./helpers";

// TB-057 slice 057a in a real browser, local mode, on its own server with a fresh data directory (no project at first).
// Criteria: 55 and 30 (the first screen to the sample Overview), 32 (the sample's failed run has no dead end), 34 (the notice and
// the delete), 8 (every link of the panel), 3 and 9 to 11 (with a reload), 59 (axe and no horizontal scroll at 320 px).
// The tests run in order: the first needs the untouched data directory; the rest make their own projects, and the sample
// route is idempotent, so the tests that need the sample ask for it again. Hosted criteria are in onboarding-hosted.spec.ts.
test.describe.configure({ mode: "serial" });

const PORT = 4406;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TOKEN = "tb057a-start-token-0123456789abcdef";
const HIDDEN_LINE = "Getting started is hidden. Show it again from the Help menu (?) in the top bar.";
const FAILURE = "AssertionError: expected total 36.00 after coupon SAVE10, received 40.00";
const JUNIT = '<testsuite><testcase name="L01 sign in" time="2"/><testcase name="L02 sign out"/></testsuite>';

let server: ChildProcess;

test.beforeAll(async () => {
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-tb057a-"));
  server = spawn(process.execPath, ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key", "--insecure-token", TOKEN], { stdio: "ignore" });
  await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000, message: "the server on port " + PORT + " answers /healthz" }).toBe(200);
});

test.afterAll(() => server?.kill());

const unique = () => Math.random().toString(36).slice(2, 7);
const main = (page: Page) => page.locator("main");
const h1 = (page: Page) => page.locator("main h1:visible");
const panel = (page: Page) => main(page).locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Getting started" }) });
const panelHeading = (page: Page) => page.getByRole("heading", { level: 2, name: "Getting started" });

/** The first load of a page: the token gives the session, an init script (if asked) sets the project, then the hash route. */
async function open(page: Page, hash: string, options: { project?: string; theme?: "light" | "dark"; width?: number; height?: number } = {}) {
  if (options.width) await page.setViewportSize({ width: options.width, height: options.height ?? 900 });
  if (options.theme) await setTheme(page, options.theme);
  if (options.project) await setProject(page, options.project);
  await page.goto(`${ORIGIN}/?token=${TOKEN}`);
  await page.goto(`${ORIGIN}/#/${hash}`);
  await expect(h1(page)).toHaveCount(1);
}

async function session(page: Page): Promise<Call> {
  await page.goto(`${ORIGIN}/?token=${TOKEN}`);
  return caller(page);
}

/** A project of this test's own; the page is loaded on it. */
async function own(page: Page, name: string) {
  const call = await session(page);
  const project = (await call("POST", "/projects", { name: `${name} ${unique()}` })) as { id: string };
  await setProject(page, project.id);
  await page.reload();
  return { call, id: project.id, P: `/projects/${project.id}` };
}

async function ingestRun(call: Call, P: string) {
  const { token } = (await call("POST", P + "/ingest-tokens", { name: "CI" })) as { token: string };
  const upload = await fetch(`${ORIGIN}/api/v1/ingest?label=Pipeline`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: JUNIT });
  expect(upload.status).toBe(201);
}

/** Starts counting real (user) clicks before the page's own scripts run. */
const countClicks = (page: Page) =>
  page.addInitScript(() => {
    (window as unknown as { __clicks: number }).__clicks = 0;
    addEventListener("click", (event) => event.isTrusted && (window as unknown as { __clicks: number }).__clicks++, true);
  });

// ---------------------------------------------------------------- 55, 30: first screen to the sample, on the untouched data directory

test("AC55, AC30: a fresh data directory goes from the first screen to the sample project's Overview in at most 3 clicks, with a 201 and no error shown", async ({ page }) => {
  await countClicks(page);
  await page.goto(`${ORIGIN}/?token=${TOKEN}`);
  await expect(h1(page)).toHaveText("Overview");
  await expect(panelHeading(page)).toBeVisible();
  await expect(main(page).getByText("No project yet. Create one on Projects to start testing.")).toBeVisible();
  const button = page.getByRole("button", { name: "Try the sample project", exact: true });
  await expect(button).toHaveCount(1);
  const created = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/v1/sample-project");
  await button.click();
  const response = await created;
  expect(response.status()).toBe(201);
  expect(((await response.json()) as { id: string }).id).toMatch(/^[0-9a-f-]{36}$/);

  // The project is selected and Overview shows its data: the failed run, the gap in the requirements, the open manual round.
  await expect(page.getByRole("button", { name: "Project: Sample project" })).toBeVisible();
  await expect(page.getByText("Sample data", { exact: true })).toBeVisible();
  await expect(panelHeading(page)).toHaveCount(0);
  const recent = page.getByRole("table", { name: "Recent runs" });
  await expect(recent).toContainText("Sample run");
  await expect(recent).toContainText("5/6");
  await expect(main(page).getByRole("link", { name: "Requirements covered: 2 of 3" })).toBeVisible();
  await expect(main(page)).toContainText("First manual round");
  await expect(main(page)).toContainText("2 untested");

  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await main(page).innerText()).not.toMatch(/could not|went wrong|not available|failed to load|server error|unexpected/i);
  const clicks = await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks);
  expect(clicks, "real clicks from the first screen to the sample Overview").toBeLessThanOrEqual(3);
});

// ---------------------------------------------------------------- 32: the sample's failed run has no dead end

test("AC32: the sample's failed run opens on Errors with the message, offers no Rerun failed or Replay trace, and no tab, export or action ends in an error", async ({ page }) => {
  const call = await session(page);
  const { id } = (await call("POST", "/sample-project")) as { id: string };
  await open(page, "overview", { project: id });
  await page.reload();
  await expect(h1(page)).toHaveText("Overview");
  await main(page).getByRole("link", { name: "Open latest run" }).click();
  await expect(page).toHaveURL(/#\/runs\/RUN-/);

  const views = page.getByRole("radiogroup", { name: "Run views" });
  await expect(views.getByRole("radio", { name: /^Errors/ })).toBeChecked();
  await expect(main(page).getByText(FAILURE).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Rerun failed/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Replay trace/ })).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);

  // Every view of the run, then the export dialog and back.
  const labels = await views.getByRole("radio").allInnerTexts();
  expect(labels.length).toBeGreaterThanOrEqual(4);
  for (const label of labels) {
    await views.getByRole("radio", { name: label.trim() }).click();
    await expect(views.getByRole("radio", { name: label.trim() })).toBeChecked();
    await expect(page.getByRole("alert"), "after opening the " + label.trim() + " view").toHaveCount(0);
  }
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Export report…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("alert")).toHaveCount(0);

  // Q1: "Create issue from group" stays, as on every project, and names the next step when no tracker is set up.
  await views.getByRole("radio", { name: /^Errors/ }).click();
  await page.getByRole("button", { name: "Create issue from group" }).click();
  const defect = page.getByRole("dialog", { name: /^Defect for / });
  await expect(defect).toBeVisible();
  await defect.getByRole("button", { name: "Save defect" }).click();
  await expect(defect).toContainText("Set up the issue tracker on the project's Integrations tab.");
});

// ---------------------------------------------------------------- 34: the notice (the delete is the last test)

test("AC34: with the sample selected there is no Getting started panel, a Sample data notice names 'Create your own project', and it links to Projects", async ({ page }) => {
  const call = await session(page);
  const { id } = (await call("POST", "/sample-project")) as { id: string };
  await open(page, "overview", { project: id });
  await page.reload();
  await expect(page.getByText("Sample data", { exact: true })).toBeVisible();
  await expect(panelHeading(page)).toHaveCount(0);
  await expect(main(page)).toContainText("This project holds demo data to look around in. Nothing in it ran on this computer. Delete it on \"Projects\" when you are done.");
  await main(page).getByRole("link", { name: "Create your own project" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/#/projects`);
  await expect(h1(page)).toHaveText("Projects");
});

// ---------------------------------------------------------------- 8, 3, 9 to 11: the panel on a project of its own

const LINKS: Array<[string, RegExp | string, string | null]> = [
  ["Open Projects", "Projects", null],
  ["Open Environments", "", "Environments"],
  ["Open Repositories", "", "Repositories"],
  ["Open Run suites", "Run suites", null],
  ["Start a run", "Run suites", null],
  ["Open Test cases", "Test cases", null],
  ["Open Requirement documents", "Requirement documents", null],
  ["Open Manual QC", "Manual QC", null],
  ["Open AI workbench", /^AI workbench$/, null],
];

test("AC8: every link of the panel lands on a page with its own heading, and a tab link on that tab; none falls back to Overview", async ({ page }) => {
  const { id } = await own(page, "Links");
  for (const [name, heading, tab] of LINKS) {
    await page.goto(`${ORIGIN}/#/overview`);
    await expect(panelHeading(page)).toBeVisible();
    await panel(page).getByRole("link", { name, exact: true }).click();
    if (tab) {
      await expect(page, name).toHaveURL(`${ORIGIN}/#/projects/${id}?tab=${tab.toLowerCase()}`);
      await expect(page.getByRole("tab", { name: tab, selected: true }), name).toBeVisible();
    } else await expect(h1(page), name).toHaveText(heading);
    await expect(h1(page), name + " is not the Overview").not.toHaveText("Overview");
    await expect(page.getByRole("heading", { name: "Page not found" }), name).toHaveCount(0);
  }
});

test("AC7: the Next badge marks the first undone item and the page keeps one primary control (the panel has none)", async ({ page }) => {
  await own(page, "Primary");
  await page.goto(`${ORIGIN}/#/overview`);
  await expect(panel(page).getByRole("listitem").filter({ hasText: "Add an environment" })).toContainText("Next");
  await expect(panel(page).getByText("Next", { exact: true })).toHaveCount(1);
  // The header action turns secondary once the data is in, through a colour transition: poll the end state.
  await expect.poll(() => primaries(page), { timeout: 10_000, message: "one primary control on Overview" }).toHaveLength(1);
});

test("AC3: an environment added on its tab reads Done when the user returns to Overview, without a reload", async ({ page }) => {
  const { id } = await own(page, "Environment");
  await page.goto(`${ORIGIN}/#/overview`);
  const step = () => panel(page).getByRole("listitem").filter({ hasText: "Add an environment" });
  await expect(step()).toContainText("To do");
  await page.evaluate(() => ((window as unknown as { __marker: number }).__marker = 1));
  await step().getByRole("link", { name: "Open Environments" }).click();
  await expect(page).toHaveURL(`${ORIGIN}/#/projects/${id}?tab=environments`);
  await page.getByRole("button", { name: "Add environment" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add environment" });
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("staging");
  await dialog.getByRole("textbox", { name: "Base URL", exact: true }).fill("https://staging.example.test");
  await dialog.getByRole("button", { name: "Add environment" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("navigation", { name: "Primary", exact: true }).getByRole("link", { name: "Overview", exact: true }).click();
  await expect(h1(page)).toHaveText("Overview");
  await expect(step()).toContainText("Done");
  expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker), "the page was not reloaded").toBe(1);
});

test("AC9, AC10, AC11: Hide leaves the panel, focuses the heading and says how to bring it back; a reload keeps it hidden; 'Show getting started' restores it", async ({ page }) => {
  await own(page, "Hide");
  await page.goto(`${ORIGIN}/#/overview`);
  await expect(panelHeading(page)).toBeVisible();
  await panel(page).getByRole("button", { name: "Hide", exact: true }).click();
  await expect(panelHeading(page)).toHaveCount(0);
  await expect(h1(page)).toBeFocused();
  const line = page.locator("[aria-live=polite]").filter({ hasText: HIDDEN_LINE });
  await expect(line).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("test-bench-start"))).toBe("hidden");

  await page.reload();
  await expect(main(page).getByRole("heading", { level: 2, name: "Needs attention" })).toBeVisible();
  await expect(panelHeading(page)).toHaveCount(0);

  await page.getByRole("button", { name: "Help", exact: true }).click();
  await page.getByRole("menuitem", { name: "Show getting started" }).click();
  await expect(panelHeading(page)).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("test-bench-start"))).toBeNull();
  await page.getByRole("button", { name: "Help", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Show getting started" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(panelHeading(page)).toBeVisible();
});

// ---------------------------------------------------------------- 59: 320 px, light and dark

for (const theme of ["light", "dark"] as const)
  for (const view of ["Overview expanded", "Overview collapsed", "Help"] as const)
    test(`AC59: ${view} at 320 px, ${theme}: axe reports nothing and the page has no horizontal scroll`, async ({ page }) => {
      const { call, id, P } = await own(page, "Narrow");
      if (view === "Overview collapsed") await ingestRun(call, P);
      await open(page, view === "Help" ? "help" : "overview", { project: id, theme, width: 320, height: 700 });
      if (view === "Overview expanded") await expect(panel(page).getByRole("listitem").first()).toBeVisible();
      if (view === "Overview collapsed") await expect(page.getByRole("button", { name: "Show steps" })).toBeVisible();
      if (view === "Help") await expect(page.getByRole("heading", { level: 2, name: "Order of work" })).toBeVisible();
      await expect(h1(page)).toHaveCount(1);
      const widths = await page.evaluate(() => [document.documentElement, document.body, document.querySelector("main")!].map((element) => [element.tagName, element.scrollWidth, element.clientWidth] as const));
      for (const [tag, scroll, client] of widths) expect(scroll, `${tag} scrollWidth ${scroll} > clientWidth ${client}`).toBeLessThanOrEqual(client);
      await axe(page);
    });

// ---------------------------------------------------------------- 34: the sample is removed by the normal delete

test("AC34: Projects offers the normal delete for the sample project, and the project is gone afterwards", async ({ page }) => {
  const call = await session(page);
  const { id } = (await call("POST", "/sample-project")) as { id: string };
  await open(page, "projects");
  await page.getByRole("row", { name: /Sample project/ }).first().click();
  await expect(page).toHaveURL(new RegExp(`#/?projects/${id}`));
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Delete project" }).click();
  await page.getByRole("alertdialog", { name: "Delete project?" }).or(page.getByRole("dialog", { name: "Delete project?" })).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(h1(page)).toHaveText("Projects");
  await expect(page.getByRole("row", { name: /Sample project/ })).toHaveCount(0);
  const projects = (await call("GET", "/projects")) as Array<{ id: string }>;
  expect(projects.map((project) => project.id)).not.toContain(id);
});
