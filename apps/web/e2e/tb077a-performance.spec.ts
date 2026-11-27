import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";

// TB-077a (ADR 0061), local mode, in a real browser: a Lighthouse suite is run three times by the server with a stand-in for
// @lhci/cli (it copies prepared reports into .lighthouseci in Lighthouse's layout), so the rows come through the real pipeline;
// the last run's page shows the Performance panel: a labelled table per URL with row headers, the drop in words, the previous
// values and a sparkline with a text alternative, passes axe and is read with the keyboard. A run of another kind has no panel.
// The rows are proven in packages/core and apps/server (tb077a-*.test.ts); this proves the screen and the server together.
// Own project, folder and names per run. The app remembers its project in localStorage: it is written and the page reloaded, and a
// decoy project that sorts first stands where a wrong default would be picked (lesson of TB-075).

const unique = () => Math.random().toString(36).slice(2, 8);
const URL_A = "https://shop.example.test/";
const URL_B = "https://shop.example.test/cart";

const report = (lcp: number, perf: number) => ({
  lighthouseVersion: "12.0.0",
  audits: {
    "largest-contentful-paint": { numericValue: lcp },
    "first-contentful-paint": { numericValue: 900 },
    "total-blocking-time": { numericValue: 100 },
    "speed-index": { numericValue: 2000 },
    "cumulative-layout-shift": { numericValue: 0.02 },
  },
  categories: { performance: { score: perf }, accessibility: { score: 0.9 }, "best-practices": { score: 0.9 }, seo: { score: 1 } },
});
const entry = (url: string, file: string) => ({ url, jsonPath: "$CWD/.lighthouseci/" + file, summary: { performance: 0.9, accessibility: 0.9, "best-practices": 0.9, seo: 1 } });
// Stand-in for the Lighthouse CI tool: copies fixture/ into .lighthouseci, "$CWD" in the manifest becoming the folder.
const TOOL = `const fs = require("node:fs"), path = require("node:path");
const cwd = process.cwd();
const dest = path.join(cwd, ".lighthouseci");
fs.mkdirSync(dest, { recursive: true });
for (const name of fs.readdirSync(path.join(cwd, "fixture"))) {
  let data = fs.readFileSync(path.join(cwd, "fixture", name));
  if (name === "manifest.json") data = Buffer.from(data.toString().replaceAll("$CWD", JSON.stringify(cwd).slice(1, -1)));
  fs.writeFileSync(path.join(dest, name), data);
}
`;

async function put(path: string, content: unknown) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
}

/** The element with focus is inside the labelled table: press Tab until it is (bounded, with the reason). */
async function tabIntoTable(page: Page, label: string) {
  for (let step = 0; step < 120; step++) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate((name) => !!document.activeElement?.closest(`[role="grid"][aria-label="${name}"]`), label);
    if (inside) return;
  }
  throw new Error("Tab never reached the table " + label);
}
/** Where the focus is in its table: the row and the cell (column) it sits in; -1 when it is on neither. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const active = document.activeElement;
    const grid = active?.closest("[role=grid]");
    const row = active?.closest("[role=row]");
    const cell = active?.closest("[role=gridcell],[role=rowheader],[role=columnheader]");
    return { inGrid: !!grid, row: row && grid ? [...grid.querySelectorAll("[role=row]")].indexOf(row) : -1, column: cell && row ? [...row.children].indexOf(cell) : -1 };
  });

test("TB-077a: the run page of a Lighthouse suite shows its Performance panel with the drop in words, as a labelled table with row headers, and keyboard reading", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  // A project whose name sorts first: the page must not take it for the one the run belongs to.
  const decoy = await call("POST", "/projects", { name: "000 decoy " + unique() });
  const project = await call("POST", "/projects", { name: "Perf e2e " + unique() });
  const P = `/projects/${project.id}`;

  const dir = join(await realpath(await mkdtemp(join(tmpdir(), "tbq077-e2e-"))), "repo");
  await put(join(dir, "node_modules", "@lhci", "cli", "src", "cli.js"), TOOL);
  const repository = await call("POST", P + "/repositories", { name: "repo", location: dir });
  const environment = await call("POST", P + "/environments", { name: "Staging", baseUrl: "https://staging.example.test/", allowedOrigins: [] });
  const suite = await call("POST", P + "/suites", { name: "Lighthouse " + unique(), kind: "lighthouse", repositoryId: repository.id });

  // Three runs of one environment: the second is slower and worse than the first; the third is the page under test.
  const values: Array<[number, number, number, number]> = [[1000, 0.9, 1800, 0.8], [1400, 0.7, 1800, 0.8], [1450, 0.72, 2300, 0.6]];
  const ids: string[] = [];
  for (const [lcpA, perfA, lcpB, perfB] of values) {
    await put(join(dir, "fixture", "manifest.json"), [entry(URL_A, "lhr-a.json"), entry(URL_B, "lhr-b.json")]);
    await put(join(dir, "fixture", "lhr-a.json"), report(lcpA, perfA));
    await put(join(dir, "fixture", "lhr-b.json"), report(lcpB, perfB));
    const started = await call("POST", `/suites/${suite.id}/runs`, { environmentId: environment.id });
    await expect.poll(async () => (await call("GET", `/runs/${started.id}`)).status, { timeout: 90_000, message: "the Lighthouse run ends" }).toBe("passed");
    ids.push(started.id);
  }
  // The API agrees with the page below: rows were stored for both URLs.
  const data = await call("GET", `/runs/${ids[2]}/performance`);
  expect(data.urls.map((u: { url: string }) => u.url)).toEqual([URL_A, URL_B]);

  // The page reads its project from localStorage: write it and reload.
  await page.goto(`${origin}/#/runs/${ids[2]}`);
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project.id);
  await page.reload();
  expect(decoy.id).not.toBe(project.id);

  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Performance", exact: true }) });
  await expect(panel).toBeVisible();
  // Under the Release gate panel.
  const gate = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  await expect(gate).toBeVisible();
  expect(await gate.evaluate((node, other) => !!(node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING), await panel.elementHandle())).toBe(true);

  const table = panel.getByRole("grid", { name: URL_A, exact: true });
  await expect(table).toBeVisible();
  await expect(panel.getByRole("grid", { name: URL_B, exact: true })).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(4); // header and three runs
  await expect(table.getByRole("rowheader")).toHaveCount(3);
  // The newest row is this run; its previous is the second run, not a value of another URL.
  const newest = table.getByRole("row").nth(1);
  await expect(newest).toContainText("Staging");
  await expect(newest).toContainText("1,450");
  await expect(newest).toContainText("Performance 70");
  // The second run dropped against the first: in words, with the reason.
  const second = table.getByRole("row").nth(2);
  await expect(second).toContainText("Drop: Performance −20 points, LCP +40%");
  await expect(newest).not.toContainText("Drop:");
  await expect(table.getByRole("row").nth(3)).not.toContainText("Drop:");
  await expect(table.getByRole("row").nth(3)).toContainText("—"); // the first run has no previous
  // The sparkline is an image with the numbers in its text; the table holds them too.
  await expect(panel.getByRole("img", { name: "Performance score over 3 runs: first 90, last 72, lowest 70, highest 90" })).toBeVisible();
  // The URL is text, not a link.
  await expect(panel.getByRole("link")).toHaveCount(0);
  await axe(page);

  // Keyboard: Tab reaches the table, the arrow keys move through its cells and rows.
  await tabIntoTable(page, URL_A);
  // Focus lands in the table; ArrowDown goes to the next row, ArrowRight to the next column, and back.
  await page.keyboard.press("ArrowDown");
  const one = await focused(page);
  expect(one.inGrid).toBe(true);
  await page.keyboard.press("ArrowDown");
  const two = await focused(page);
  expect([two.inGrid, two.row]).toEqual([true, one.row + 1]);
  await page.keyboard.press("ArrowRight");
  const three = await focused(page);
  expect([three.row, three.column]).toEqual([two.row, two.column + 1]);
  await page.keyboard.press("ArrowUp");
  expect(await focused(page)).toEqual({ inGrid: true, row: two.row - 1, column: three.column });

  // A reload keeps the panel (the data is the server's, not the page's).
  await page.reload();
  await expect(panel.getByRole("grid", { name: URL_A, exact: true })).toBeVisible();

  // The oldest run's page lists only itself for each URL: "up to and including this run".
  await page.goto(`${origin}/#/runs/${ids[0]}`);
  await expect(page.getByRole("grid", { name: URL_A, exact: true }).getByRole("row")).toHaveCount(2);
});

test("TB-077a: the run page of a Vitest run (ingested) has no Performance panel and shows the rest of the page", async ({ page }) => {
  test.setTimeout(30_000);
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  await call("POST", "/projects", { name: "000 decoy " + unique() });
  const project = await call("POST", "/projects", { name: "NoPerf e2e " + unique() });
  const { token } = await call("POST", `/projects/${project.id}/ingest-tokens`, { name: "CI" });
  const upload = await fetch(`${origin}/api/v1/ingest?label=${encodeURIComponent("Unit " + unique())}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: '<testsuite><testcase name="U01 adds" time="1"/></testsuite>' });
  expect(upload.status).toBe(201);
  const run = (await upload.json()) as { id: string };
  await page.goto(`${origin}/#/runs/${run.id}`);
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project.id);
  await page.reload();
  // The release gate is on the page (it loaded), and nothing of the Performance panel.
  await expect(page.getByRole("heading", { name: "Release gate" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Performance", exact: true })).toHaveCount(0);
  await expect(page.getByText("Loading performance values")).toHaveCount(0);
  expect((await call("GET", `/runs/${run.id}/performance`)).applicable).toBe(false);
});
