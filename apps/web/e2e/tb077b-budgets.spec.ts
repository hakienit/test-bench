import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";

// TB-077b (ADR 0061), local mode, in a real browser: a lead sets, clears and leaves empty the performance budgets in the rules
// form by keyboard (empty = off, the version list names the budgets that are on, a refused value stores nothing, a 409 keeps what
// was typed), and a Lighthouse run made through the real pipeline (a stand-in for @lhci/cli, as in tb077a-performance.spec.ts) shows
// its budget checks in the run page gate table, with labels, units and Not met, and passes axe. The rules are proven at the API in
// apps/server/src/tb077b-budgets.test.ts. Own project and names per run. The app remembers its project in localStorage: it is
// written and the page reloaded, and a decoy project that sorts first stands where a wrong default would be picked (TB-075).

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

/** Tab forward to the next field of the form: a field's help button may sit between, so at most 3 presses (bounded). */
async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 3; step++) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((node) => node === document.activeElement)) return;
  }
  await expect(target, "Tab reached the next field within 3 presses").toBeFocused();
}

type Call = (method: string, path: string, body?: unknown) => Promise<any>;
/** A project the app will show: a decoy that sorts first, then the project, remembered in localStorage after a reload. */
async function openProject(page: Page, hash: (projectId: string) => string, name: string) {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as Call;
  const decoy = await call("POST", "/projects", { name: "000 decoy " + unique() });
  const project = await call("POST", "/projects", { name: name + " " + unique() });
  expect(decoy.id).not.toBe(project.id);
  return { origin, call, project, go: async () => {
    await page.goto(`${origin}/#/${hash(project.id)}`);
    await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project.id);
    await page.reload();
  } };
}

test("TB-077b: the rules form sets, clears and leaves empty the budgets by keyboard; a refused value stores nothing; a 409 keeps what was typed; the version list names the budgets that are on", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, project, go } = await openProject(page, (id) => `projects/${id}?tab=integrations`, "Budgets e2e");
  await go();
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  await expect(panel.getByText("Default rules (none saved yet)")).toBeVisible();
  for (const line of ["LCP at most: not checked", "TBT at most: not checked", "CLS at most: not checked", "Performance score at least: not checked"]) await expect(panel).toContainText(line);

  // Open the form with the keyboard: focus the button, press Enter.
  await panel.getByRole("button", { name: "Edit rules" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit release gate rules" });
  await expect(dialog).toBeVisible();
  const lcp = dialog.getByRole("textbox", { name: "LCP at most (ms)" });
  const tbt = dialog.getByRole("textbox", { name: "TBT at most (ms)" });
  const cls = dialog.getByRole("textbox", { name: "CLS at most" });
  const score = dialog.getByRole("textbox", { name: "Performance score at least" });
  for (const field of [lcp, tbt, cls, score]) await expect(field).toHaveValue("");
  for (const field of [lcp, tbt, cls, score]) await expect(field).toHaveAccessibleDescription(/Leave empty to skip this check./);

  // A value out of range is refused in the form, nothing is saved, and the version stays 0.
  await lcp.focus();
  await page.keyboard.type("0");
  await tabTo(page, tbt);
  await dialog.getByRole("button", { name: "Save rules" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Leave empty, or enter a whole number of milliseconds from 1 to 600,000.")).toBeVisible();
  expect((await call("GET", `/projects/${project.id}/gate-rules`)).version).toBe(0);

  // Set all four with the keyboard: Tab moves in the order of the form.
  await lcp.fill("");
  await lcp.focus();
  await page.keyboard.type("2500");
  await tabTo(page, tbt);
  await page.keyboard.type("200");
  await tabTo(page, cls);
  await page.keyboard.type("0.1");
  await tabTo(page, score);
  await page.keyboard.type("90");
  await dialog.getByRole("textbox", { name: /Note/ }).fill("Budgets for the beta");
  await axe(page);
  await dialog.getByRole("button", { name: "Save rules" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(panel.getByText("Rules version 1")).toBeVisible();
  for (const line of ["LCP at most: 2500 ms", "TBT at most: 200 ms", "CLS at most: 0.1", "Performance score at least: 90"]) await expect(panel).toContainText(line);
  const versions = panel.getByRole("grid", { name: "Gate rule versions" });
  const first = versions.getByRole("row").filter({ hasText: "Budgets for the beta" });
  await expect(first).toContainText("LCP at most 2500 ms");
  await expect(first).toContainText("TBT at most 200 ms");
  await expect(first).toContainText("CLS at most 0.1");
  await expect(first).toContainText("Performance score at least 90");
  expect(await call("GET", `/projects/${project.id}/gate-rules`)).toMatchObject({ version: 1, rules: { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false, maxLcpMs: 2500, maxTbtMs: 200, maxCls: 0.1, minPerformanceScore: 90 } });
  await axe(page);

  // Clear one by keyboard and leave the others: the next version has no maxLcpMs; the form started from version 1.
  await panel.getByRole("button", { name: "Edit rules" }).focus();
  await page.keyboard.press("Enter");
  await expect(lcp).toHaveValue("2500");
  await expect(score).toHaveValue("90");
  await lcp.focus();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Delete");
  await expect(lcp).toHaveValue("");
  await dialog.getByRole("button", { name: "Save rules" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(panel.getByText("Rules version 2")).toBeVisible();
  await expect(panel).toContainText("LCP at most: not checked");
  await expect(panel).toContainText("TBT at most: 200 ms");
  const second = await call("GET", `/projects/${project.id}/gate-rules`);
  expect(second.version).toBe(2);
  expect(Object.keys(second.rules)).toEqual(["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "maxTbtMs", "maxCls", "minPerformanceScore"]);

  // 409: someone else saves while the form is open; the person's typed budgets stay on screen and nothing is stored over theirs.
  await panel.getByRole("button", { name: "Edit rules" }).focus();
  await page.keyboard.press("Enter");
  await tbt.fill("300");
  await cls.fill("0.25");
  await dialog.getByRole("textbox", { name: /Note/ }).fill("Typed before the conflict");
  await call("PUT", `/projects/${project.id}/gate-rules`, { baseVersion: 2, rules: { maxFailed: 4, minPassRate: null, maxFlaky: null, requireEnvironment: false }, note: "Saved by someone else" });
  await dialog.getByRole("button", { name: "Save rules" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("Someone saved the rules meanwhile");
  await expect(dialog).toBeVisible();
  await expect(tbt).toHaveValue("300");
  await expect(cls).toHaveValue("0.25");
  await expect(dialog.getByRole("textbox", { name: /Note/ })).toHaveValue("Typed before the conflict");
  expect((await call("GET", `/projects/${project.id}/gate-rules`)).version).toBe(3);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  // Version 3 has no budgets: everything reads not checked again.
  await expect(panel.getByText("Rules version 3")).toBeVisible();
  await expect(panel).toContainText("TBT at most: not checked");
  await page.reload();
  await expect(panel.getByText("Rules version 3")).toBeVisible();
});

test("TB-077b: a Lighthouse run made through the pipeline shows its budget checks in the run page gate table; a looser limit lets it pass", async ({ page }) => {
  test.setTimeout(120_000);
  const { origin, call, project } = await openProject(page, () => "", "Budget run e2e");
  const P = `/projects/${project.id}`;
  const dir = join(await realpath(await mkdtemp(join(tmpdir(), "tbq077b-e2e-"))), "repo");
  await put(join(dir, "node_modules", "@lhci", "cli", "src", "cli.js"), TOOL);
  const repository = await call("POST", P + "/repositories", { name: "repo", location: dir });
  const environment = await call("POST", P + "/environments", { name: "Staging", baseUrl: "https://staging.example.test/", allowedOrigins: [] });
  const suite = await call("POST", P + "/suites", { name: "Lighthouse " + unique(), kind: "lighthouse", repositoryId: repository.id });
  // URL A is slow and scores 72; URL B is fast: the worst value decides.
  await put(join(dir, "fixture", "manifest.json"), [entry(URL_A, "lhr-a.json"), entry(URL_B, "lhr-b.json")]);
  await put(join(dir, "fixture", "lhr-a.json"), report(3100, 0.72));
  await put(join(dir, "fixture", "lhr-b.json"), report(1200, 0.95));
  expect((await call("PUT", P + "/gate-rules", { baseVersion: 0, rules: { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false, maxLcpMs: 2500, maxTbtMs: 200, minPerformanceScore: 90 } })).version).toBe(1);
  const started = await call("POST", `/suites/${suite.id}/runs`, { environmentId: environment.id });
  await expect.poll(async () => (await call("GET", `/runs/${started.id}`)).status, { timeout: 90_000, message: "the Lighthouse run ends" }).toBe("passed");

  await page.goto(`${origin}/#/runs/${started.id}`);
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project.id);
  await page.reload();
  const gate = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  const checks = gate.getByRole("grid", { name: "Gate checks" });
  await expect(checks).toBeVisible();
  await expect(gate.getByText("Decision: failed")).toBeVisible();
  await expect(checks.getByRole("row", { name: /^LCP/ })).toContainText("at most 2500 ms");
  await expect(checks.getByRole("row", { name: /^LCP/ })).toContainText("3100 ms");
  await expect(checks.getByRole("row", { name: /^LCP/ })).toContainText("Not met");
  await expect(checks.getByRole("row", { name: /^TBT/ })).toContainText("at most 200 ms");
  await expect(checks.getByRole("row", { name: /^TBT/ })).toContainText("100 ms");
  await expect(checks.getByRole("row", { name: /^TBT/ })).toContainText("Met");
  await expect(checks.getByRole("row", { name: /^Performance score/ })).toContainText("at least 90");
  await expect(checks.getByRole("row", { name: /^Performance score/ })).toContainText("72");
  await expect(checks.getByRole("row", { name: /^Performance score/ })).toContainText("Not met");
  await expect(checks.getByRole("row", { name: /^CLS/ })).toHaveCount(0); // off: no check
  for (const key of ["maxLcpMs", "maxTbtMs", "maxCls", "minPerformanceScore"]) await expect(gate).not.toContainText(key);
  // The API and the page agree on the checks.
  const stored = await call("GET", `/runs/${started.id}/gate`);
  expect(stored.checks.filter((c: { rule: string }) => ["maxLcpMs", "maxTbtMs", "maxCls", "minPerformanceScore"].includes(c.rule)).map((c: { rule: string; actual: number; met: boolean }) => [c.rule, c.actual, c.met])).toEqual([["maxLcpMs", 3100, false], ["maxTbtMs", 100, true], ["minPerformanceScore", 72, false]]);
  await axe(page);

  // A looser limit: the live gate passes, the page follows after a reload.
  await call("PUT", P + "/gate-rules", { baseVersion: 1, rules: { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false, maxLcpMs: 4000, maxTbtMs: 200, minPerformanceScore: 70 } });
  await page.reload();
  await expect(gate.getByText("Decision: passed")).toBeVisible();
  await expect(checks.getByRole("row", { name: /^LCP/ })).toContainText("Met");
  await expect(checks.getByRole("row", { name: /^Performance score/ })).toContainText("at least 70");
});
