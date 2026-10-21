import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { chooseProject } from "./helpers";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target).join(", "))).toEqual([]);
}

/** Starts the chosen suites from the launcher and opens the run it reports. */
async function runOnly(page: Page, suite: string, workers?: string) {
  await page.goto("/#/run");
  // Click the visible box (its label), as a person does; uncheck every other suite first.
  for (const box of await page.getByRole("checkbox", { name: /^Select (?!all)/ }).all())
    if (await box.isChecked()) await page.locator("label", { has: box }).click();
  await page.locator("label", { has: page.getByRole("checkbox", { name: "Select " + suite, exact: true }) }).click();
  if (workers) await page.getByRole("radiogroup", { name: "Workers" }).getByRole("radio", { name: workers, exact: true }).click();
  await page.getByRole("button", { name: "▶ Run 1 suite" }).click();
  await page.getByRole("status").getByRole("link", { name: new RegExp("^" + suite + " #") }).click();
}

test("add suites, run them, read results, rerun failed cases and see screenshots", async ({ page }) => {
  test.setTimeout(180_000);
  // The CSP allows one fixed React Aria <style> by hash; a library update that changes it shows up here.
  const blocked: string[] = [];
  page.on("console", (message) => message.text().includes("Content Security Policy") && blocked.push(message.text()));
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const project = await (await page.request.post("/api/v1/projects", { data: { name: "Runs demo" }, headers: { Origin: origin } })).json();
  await page.request.post(`/api/v1/projects/${project.id}/repositories`, {
    data: { name: "sample", location: SAMPLE },
    headers: { Origin: origin },
  });

  await page.goto("/#/run");
  await chooseProject(page, "Runs demo");
  await expect(page.getByText("No suites.")).toBeVisible();

  // A Vitest suite with a deliberate failure, added through the form.
  await page.getByRole("button", { name: "Add suite" }).click();
  const form = page.getByRole("dialog", { name: "Add suite" });
  await form.getByRole("textbox", { name: "Name" }).fill("Unit");
  await form.getByRole("textbox", { name: "Variables" }).fill("SAMPLE_FAIL=1");
  await form.getByRole("button", { name: "Add suite" }).click();
  await expect(page.getByRole("row", { name: /Unit/ })).toBeVisible();
  await axe(page);

  // Ctrl+Enter inside a dialog stays in the dialog: it does not start the suites selected behind it.
  await page.locator("label", { has: page.getByRole("checkbox", { name: "Select Unit", exact: true }) }).click();
  await page.getByRole("button", { name: "Add suite" }).click();
  await page.getByRole("dialog", { name: "Add suite" }).getByRole("textbox", { name: "Name" }).press("Control+Enter");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(1000);
  await expect(page.getByRole("status").getByRole("link", { name: /^Unit #/ })).toHaveCount(0);

  await runOnly(page, "Unit", "1");
  await expect(page.getByRole("heading", { level: 1, name: /^Unit · #/ })).toBeVisible();
  await expect(page.getByText(/· 1 worker/)).toBeVisible();
  await expect(page.getByText(/^Finished · /)).toBeVisible({ timeout: 60_000 });
  await page.getByRole("radio", { name: "Results" }).click();
  await expect(page.getByRole("row", { name: /SUM02/ }).getByRole("img", { name: "failed" })).toBeVisible();
  await page.getByRole("button", { name: /^Passed/ }).click();
  await expect(page.getByRole("row", { name: /SUM02/ })).toHaveCount(0);
  await axe(page);

  // The run report as HTML in the formal layout: one offline file, no script.
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Export report…" }).click();
  const exportDialog = page.getByRole("dialog", { name: "Export test run report" });
  await exportDialog.getByRole("radio", { name: /Formal document/ }).check();
  await exportDialog.getByRole("textbox", { name: "Release or build" }).fill("1.0.0-rc.1");
  const download = page.waitForEvent("download");
  await exportDialog.getByRole("button", { name: "Download HTML" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^RUN-.+-report\.html$/);
  const html = await readFile((await file.path())!, "utf8");
  expect(html).toContain("Test run report");
  expect(html).toContain("1.0.0-rc.1");
  expect(html).toContain("SUM02");
  expect(html).not.toMatch(/<script/i);

  // A Playwright suite: failed cases rerun on their own and screenshots show by index.
  await page.goto("/#/run");
  await page.getByRole("button", { name: "Add suite" }).click();
  const pw = page.getByRole("dialog", { name: "Add suite" });
  await pw.getByRole("textbox", { name: "Name" }).fill("UI");
  await pw.getByRole("button", { name: "Tool" }).click();
  await page.getByRole("option", { name: "Playwright" }).click();
  await pw.getByRole("textbox", { name: "Variables" }).fill("SAMPLE_FAIL=1");
  await pw.getByRole("button", { name: "Add suite" }).click();
  await runOnly(page, "UI");
  await expect(page.getByRole("button", { name: "Rerun failed (1)" }).first()).toBeVisible({ timeout: 90_000 });
  await page.getByRole("radio", { name: "Screenshots" }).click();
  await expect(page.getByRole("img", { name: /page\.png/ })).toBeVisible();
  await axe(page);
  await page.getByRole("button", { name: "Rerun failed (1)" }).first().click();
  await expect(page.getByRole("heading", { level: 1, name: /^UI · rerun · #/ })).toBeVisible();
  await expect(page.getByText(/^Finished · /)).toBeVisible({ timeout: 90_000 });
  await page.getByRole("radio", { name: "Results" }).click();
  await expect(page.getByRole("row", { name: /UI02/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /UI01/ })).toHaveCount(0);

  await page.goto("/#/history");
  await expect(page.getByRole("row", { name: /UI · rerun/ })).toBeVisible();
  await axe(page);
  await page.goto("/#/overview");
  await expect(page.getByRole("link", { name: /Failed/ }).first()).toBeVisible();
  await axe(page);
  expect(blocked).toEqual([]);
});
