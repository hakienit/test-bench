import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";

// TB-081b (ADR 0069), local mode, in a real browser: a person links a finding to requirements and risks by keyboard in the dialog
// (an unknown requirement key is refused at its field), narrows the register by requirement and by risk, turns "No open high
// findings" on in the Integrations rules form, reads the run page gate table with the check (label, limit, actual, Not met, no
// raw key), and after the finding is fixed and the page reloaded reads 0 and Met. The rules are proven at the API in
// apps/server/src/tb081b-findings.test.ts. Own project and names per test; the app remembers its project in localStorage, so it is
// written and the page reloaded, with a decoy project that sorts first where a wrong default would be picked.

type Call = (method: string, path: string, body?: unknown) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const unique = () => Math.random().toString(36).slice(2, 8);
const JUNIT = '<testsuite><testcase name="F01 checkout" time="1"/></testsuite>';
const result = (rule: string, message: string, level = "error") => ({
  ruleId: rule,
  message: { text: message },
  level,
  partialFingerprints: { "stable/v1": "fp-" + rule },
  locations: [{ physicalLocation: { artifactLocation: { uri: "src/app.ts" }, region: { startLine: 10 } } }],
});
const sarif = (results: unknown[]) => Buffer.from(JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "scanner-a" } }, results }] }));

/** A project the app will show, a decoy that sorts first, and an upload token for the project. */
async function setup(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as Call;
  await call("POST", "/projects", { name: "000 decoy " + unique() });
  const project = await call("POST", "/projects", { name: name + " " + unique() });
  const token = (await call("POST", `/projects/${project.id}/ingest-tokens`, { name: "CI" })).token as string;
  const upload = async (results: unknown[]) => {
    const reply = await fetch(`${origin}/api/v1/ingest/findings`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: new Uint8Array(sarif(results)) });
    expect(reply.status, await reply.clone().text()).toBe(201);
  };
  const finishedRun = async () => {
    const reply = await fetch(`${origin}/api/v1/ingest?label=${encodeURIComponent("TB081b " + unique())}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: JUNIT });
    expect(reply.status, await reply.clone().text()).toBe(201);
    return ((await reply.json()) as { id: string }).id;
  };
  const open = async (hash: string) => {
    await page.goto(`${origin}/#/${hash}`);
    await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project.id);
    await page.reload();
  };
  const idOf = async (rule: string) => ((await call("GET", `/projects/${project.id}/findings`)).items as Array<{ id: string; ruleId: string }>).find((item) => item.ruleId === rule)!.id;
  return { call, project, upload, finishedRun, open, idOf };
}

/** Presses Tab until `target` has the focus; fails after `max` presses, naming the target. */
async function tabTo(page: Page, target: Locator, what: string, max = 60) {
  for (let step = 0; step <= max; step++) {
    if (await target.evaluate((element) => element === document.activeElement).catch(() => false)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab never reached ${what} in ${max} presses`);
}

const register = (page: Page) => page.getByRole("grid", { name: "Security findings" });
const rowOf = (page: Page, title: string) => register(page).getByRole("row").filter({ has: page.getByRole("rowheader", { name: title }) });
const showing = (page: Page, shown: number, total: number) => expect(page.getByText(`Showing ${shown} of ${total}`)).toBeVisible();

test("TB-081b: a finding is linked to requirements and risks by keyboard; an unknown requirement is refused at its field; the register narrows by requirement and by risk", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, project, upload, open, idOf } = await setup(page, "Links e2e");
  await call("POST", `/projects/${project.id}/requirements`, { key: "REQ-1", title: "First requirement" });
  await call("POST", `/projects/${project.id}/requirements`, { key: "REQ-2", title: "Second requirement" });
  await upload([result("R-one", "Links one"), result("R-two", "Links two")]);
  await open("findings");
  await expect(page.getByRole("heading", { name: "Security findings", level: 1 })).toBeVisible();
  await showing(page, 2, 2);

  const row = rowOf(page, "R-one");
  await row.focus();
  await page.keyboard.press("Enter");
  const box = page.getByRole("dialog", { name: "Security finding" });
  await expect(box).toBeVisible();
  const form = box.getByRole("form", { name: "Requirement and risk links" });
  await expect(form).toBeVisible();
  await expect(box.getByRole("form")).toHaveCount(4);
  await expect(box.getByText("Requirements").first()).toBeVisible();

  // An unknown requirement key is refused at its field and nothing is saved.
  await tabTo(page, form.getByRole("textbox", { name: /^Requirement keys/ }), "the requirement keys field");
  await page.keyboard.type("REQ-1, NOPE-9");
  await tabTo(page, form.getByRole("button", { name: "Save links" }), "the Save links button");
  await page.keyboard.press("Enter");
  await expect(form.getByText("A key is not a requirement of this project.")).toBeVisible();
  await expect(form.getByRole("textbox", { name: /^Requirement keys/ })).toHaveAttribute("aria-invalid", "true");
  await axe(page);

  // Corrected, with a risk key, by keyboard alone.
  await tabTo(page, form.getByRole("textbox", { name: /^Requirement keys/ }), "the requirement keys field again");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("REQ-2, REQ-1");
  await tabTo(page, form.getByRole("textbox", { name: /^Risk keys/ }), "the risk keys field");
  await page.keyboard.type("payments, data-leak");
  await tabTo(page, box.getByRole("form", { name: "Requirement and risk links" }).getByRole("button", { name: "Save links" }), "the Save links button again");
  await page.keyboard.press("Enter");
  await expect(box.getByText("Links saved.")).toBeVisible();
  // The facts show the keys as text: requirements sorted, risks as typed.
  await expect(box.getByText("REQ-1, REQ-2").first()).toBeVisible();
  await expect(box.getByText("payments, data-leak").first()).toBeVisible();
  await expect(box.getByRole("link")).toHaveCount(0);
  await axe(page);
  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);

  // The server has it, and the other finding has none.
  const saved = await call("GET", `/findings/${await idOf("R-one")}`);
  expect([saved.requirementKeys, saved.riskKeys, saved.version]).toEqual([["REQ-1", "REQ-2"], ["payments", "data-leak"], 2]);
  expect((await call("GET", `/findings/${await idOf("R-two")}`)).requirementKeys).toEqual([]);

  // Filters: from the address, then through the controls; both go to the address.
  await open("findings?requirement=REQ-2");
  await showing(page, 1, 1);
  await expect(rowOf(page, "R-one")).toBeVisible();
  await expect(rowOf(page, "R-two")).toHaveCount(0);
  await open("findings?risk=nope");
  await expect(page.getByText("No findings match these filters. Change or clear them.")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await showing(page, 2, 2);
  await page.getByRole("button", { name: /\bRisk\b/ }).click();
  await page.getByRole("option", { name: "payments" }).click();
  await expect(page).toHaveURL(/risk=payments/);
  await showing(page, 1, 1);
  await expect(rowOf(page, "R-one")).toBeVisible();
  // The controls offer the project's keys; "Clear filters" shows only on an empty answer, so the address is cleared instead.
  await open("findings");
  await showing(page, 2, 2);
  await page.getByRole("button", { name: /\bRequirement\b/ }).click();
  await page.getByRole("option", { name: "REQ-1" }).click();
  await expect(page).toHaveURL(/requirement=REQ-1/);
  await showing(page, 1, 1);
  await axe(page);
});

test("TB-081b: the rule is turned on in Integrations; the run page gate table shows No open high findings, 0, 1, Not met and no raw key; after the finding is fixed and a reload it shows 0 and Met", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, project, upload, finishedRun, open, idOf } = await setup(page, "Gate e2e");
  await upload([result("R-gate", "Gate finding")]);
  const run = await finishedRun();

  await open(`projects/${project.id}?tab=integrations`);
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release gate" }) });
  await expect(panel).toContainText("No open high findings: not checked");
  const edit = panel.getByRole("button", { name: "Edit rules" });
  await edit.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit release gate rules" });
  const checkbox = dialog.getByRole("checkbox", { name: "No open high findings" });
  await expect(checkbox).not.toBeChecked();
  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(checkbox).toBeChecked();
  await axe(page);
  await dialog.getByRole("button", { name: "Save rules" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel).toContainText("No open high findings: checked");
  await expect(panel).not.toContainText("noOpenHighFindings");

  const gateRow = () => page.getByRole("grid", { name: "Gate checks" }).getByRole("row").filter({ hasText: "No open high findings" });
  const cells = async () => [...(await gateRow().getByRole("rowheader").allInnerTexts()), ...(await gateRow().getByRole("gridcell").allInnerTexts())];
  await open("runs/" + run);
  await expect(page.getByRole("grid", { name: "Gate checks" })).toBeVisible();
  await expect(gateRow()).toHaveCount(1);
  expect(await cells()).toEqual(["No open high findings", "0", "1", "Not met"]);
  await expect(page.locator("main")).not.toContainText("noOpenHighFindings");
  await axe(page);

  await call("POST", `/findings/${await idOf("R-gate")}/status`, { status: "fixed", reason: "Patched in the last release", version: 1 });
  await page.reload();
  await expect(gateRow()).toHaveCount(1);
  expect(await cells()).toEqual(["No open high findings", "0", "0", "Met"]);
  await axe(page);
});
