import { expect, test } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller } from "./helpers";

// TB-073 (ADR 0057), local mode, in a real browser: a CI run with one failure shows its gate with each check; an override with a
// reason is recorded, shown with the checks it overrode and kept when the rules later let the run pass; the Integrations tab
// edits the four rules and lists the versions. The rules are proven at the API in apps/server/src/tb073-gate.test.ts; this proves
// the screen and the server work together. Own project and names per run.

const unique = () => Math.random().toString(36).slice(2, 8);
const JUNIT = '<testsuite><testcase name="G01 sign in" time="1"/><testcase name="G02 sign out"><failure message="Timeout 5000ms"/></testcase></testsuite>';

test("TB-073: a failed gate shows its checks, is overridden with a reason that is kept with the checks it saw, and later rules change the live answer only", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  const project = await call("POST", "/projects", { name: "Gate e2e " + unique() });
  const { token } = await call("POST", `/projects/${project.id}/ingest-tokens`, { name: "CI" });
  const upload = await fetch(`${origin}/api/v1/ingest?label=${encodeURIComponent("Gate " + unique())}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: JUNIT });
  expect(upload.status).toBe(201);
  const run = (await upload.json()) as { id: string };

  await page.goto(`${origin}/#/runs/${run.id}`);
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  await expect(page.getByText("Gate: 1 blocking")).toBeVisible();
  await expect(panel.getByText("Decision: failed")).toBeVisible();
  await expect(panel.getByText("Default rules (none saved yet)")).toBeVisible();
  const checks = panel.getByRole("grid", { name: "Gate checks" });
  await expect(checks.getByRole("row", { name: /Blocking failures/ })).toContainText("Not met");
  await expect(checks.getByRole("row", { name: /Environment recorded/ })).toContainText("Met");

  // The dialog refuses a short reason before any request.
  await panel.getByRole("button", { name: "Override…" }).click();
  const dialog = page.getByRole("dialog", { name: "Override the gate" });
  await dialog.getByRole("textbox", { name: /Reason/ }).fill("too short");
  await dialog.getByRole("button", { name: "Record override" }).click();
  await expect(dialog.getByText("Write 10 to 500 characters.")).toBeVisible();
  expect(((await call("GET", `/runs/${run.id}/gate`)) as { override: unknown }).override).toBeNull();

  const reason = "Accepted for the beta: <b>owner</b> signed off " + unique();
  await dialog.getByRole("textbox", { name: /Reason/ }).fill(reason);
  await dialog.getByRole("button", { name: "Record override" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Gate overridden")).toBeVisible();
  await expect(panel.getByText("Decision: overridden")).toBeVisible();
  await expect(panel.getByText(/Overridden( by [^·]+)? · /)).toBeVisible();
  await expect(panel.getByText(reason, { exact: true })).toBeVisible();
  await expect(panel.locator("b")).toHaveCount(0);
  await expect(panel.getByRole("heading", { level: 3, name: /Checks when it was overridden · rules version 0/ })).toBeVisible();
  await expect(panel.getByRole("grid", { name: "Checks when overridden" }).getByRole("row", { name: /Blocking failures/ })).toContainText("Not met");
  await expect(panel.getByRole("button", { name: "Override…" })).toHaveCount(0);
  // It is kept: a reload shows it again, and the API says the same.
  await page.reload();
  await expect(page.getByText("Gate overridden")).toBeVisible();
  await expect(panel.getByText("Decision: overridden")).toBeVisible();
  const stored = (await call("GET", `/runs/${run.id}/gate`)) as { decision: string; override: { reason: string; evaluation: { ruleVersion: number } } };
  expect([stored.decision, stored.override.reason, stored.override.evaluation.ruleVersion]).toEqual(["overridden", reason, 0]);

  // Rules that let the run pass: the live answer passes, the override stays listed with what it saw.
  await call("PUT", `/projects/${project.id}/gate-rules`, { baseVersion: 0, rules: { maxFailed: 5, minPassRate: null, maxFlaky: null, requireEnvironment: false }, note: "Beta" });
  await page.reload();
  await expect(page.getByText("Gate passed", { exact: true })).toBeVisible();
  await expect(panel.getByText("Decision: passed")).toBeVisible();
  await expect(panel.getByText("The gate passes now; the override stays on record.")).toBeVisible();
  await expect(panel.getByText("Rules version 1")).toBeVisible();
  await expect(panel.getByRole("heading", { level: 3, name: /Checks when it was overridden · rules version 0/ })).toBeVisible();
  await expect(panel.getByRole("grid", { name: "Checks when overridden" }).getByRole("row", { name: /Blocking failures/ })).toContainText("Not met");
});

test("TB-073: the Integrations tab edits the four rules, refuses a bad value, and lists each saved version with its note", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  const project = await call("POST", "/projects", { name: "Rules e2e " + unique() });
  await page.goto(`${origin}/#/projects/${project.id}?tab=integrations`);
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  await expect(panel.getByText("Default rules (none saved yet)")).toBeVisible();
  await expect(panel.getByText("No version saved yet. Every run uses the default rules until you save one.")).toBeVisible();

  await panel.getByRole("button", { name: "Edit rules" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit release gate rules" });
  await dialog.getByRole("textbox", { name: /Blocking failures allowed/ }).fill("abc");
  await dialog.getByRole("button", { name: "Save rules" }).click();
  await expect(dialog.getByText("Enter a whole number from 0 to 100,000.")).toBeVisible();
  expect(((await call("GET", `/projects/${project.id}/gate-rules`)) as { version: number }).version).toBe(0);

  const note = "Tighter before the release " + unique();
  await dialog.getByRole("textbox", { name: /Blocking failures allowed/ }).fill("2");
  await dialog.getByRole("textbox", { name: /Lowest pass rate/ }).fill("95");
  await dialog.getByRole("textbox", { name: /Flaky passes allowed/ }).fill("0");
  await dialog.getByText("Require a recorded environment").click();
  await dialog.getByRole("textbox", { name: /Note/ }).fill(note);
  await dialog.getByRole("button", { name: "Save rules" }).click();
  await expect(dialog).toBeHidden();
  await expect(panel.getByText("Rules version 1")).toBeVisible();
  await expect(panel).toContainText("Blocking failures allowed: 2");
  await expect(panel).toContainText("Lowest pass rate: 95%");
  await expect(panel).toContainText("Flaky passes allowed: 0");
  await expect(panel).toContainText("Environment must be recorded: yes");
  const versions = panel.getByRole("grid", { name: "Gate rule versions" });
  await expect(versions.getByRole("row").filter({ hasText: note })).toBeVisible();
  expect(await call("GET", `/projects/${project.id}/gate-rules`)).toMatchObject({ version: 1, rules: { maxFailed: 2, minPassRate: 95, maxFlaky: 0, requireEnvironment: true }, note });

  // A second save lists on top of the first.
  await panel.getByRole("button", { name: "Edit rules" }).click();
  await dialog.getByRole("textbox", { name: /Flaky passes allowed/ }).fill("");
  await dialog.getByRole("button", { name: "Save rules" }).click();
  await expect(dialog).toBeHidden();
  await expect(panel.getByText("Rules version 2")).toBeVisible();
  await expect(versions.getByRole("row")).toHaveCount(3);
  await expect(versions.getByRole("row").nth(1)).toContainText("2");
});
