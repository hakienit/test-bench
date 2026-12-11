import { expect, test } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, chooseProject } from "./helpers";

const unique = () => Math.random().toString(36).slice(2, 7);

test("cases, requirements, a keyboard-driven manual cycle and an ingested run with quarantine", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  // A unique name: a second run on one server must not find the project of the first (TB-090).
  const name = "Management " + unique();
  const project = await (await page.request.post("/api/v1/projects", { data: { name }, headers: { Origin: origin } })).json();

  // Case repository: requirement, a case linked to it, and an XLSX import.
  await page.goto("/#/cases");
  await chooseProject(page, name);
  await page.getByRole("radio", { name: "Requirements" }).click();
  await page.getByRole("button", { name: "Add requirement" }).click();
  const requirement = page.getByRole("dialog", { name: "Add requirement" });
  await requirement.getByRole("textbox", { name: "Key" }).fill("FRD-1");
  await requirement.getByRole("textbox", { name: "Title", exact: true }).fill("Sign in");
  await requirement.getByRole("button", { name: "Add requirement" }).click();
  await expect(page.getByRole("rowheader", { name: "FRD-1" })).toBeVisible();

  await page.getByRole("radio", { name: "Cases" }).click();
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });
  await editor.getByRole("textbox", { name: "Key" }).fill("L01");
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Sign in with SSO");
  // TB-050: the steps are a table of rows (the "action => expected" textarea is gone).
  for (const [number, action, expected] of [[1, "Open the app", "The sign-in page shows"], [2, "Sign in", "The workspace opens"]] as const) {
    await editor.getByRole("button", { name: "Add step" }).click();
    await editor.getByRole("textbox", { name: `Action, step ${number}` }).fill(action);
    await editor.getByRole("textbox", { name: `Expected, step ${number}` }).fill(expected);
  }
  // TB-067: the requirements are ticked from the project's list, not typed.
  // The check box input is visually hidden: click its label, as a person does.
  await editor.getByRole("list", { name: "requirements" }).locator("label").filter({ hasText: "FRD-1" }).click();
  await editor.getByRole("textbox", { name: "Owner" }).fill("QC lead");
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(page.getByRole("row", { name: /L01/ })).toContainText("QC lead");
  // The drawer opens from the row and shows the steps with their expected results.
  await page.getByRole("link", { name: "L01", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "L01" });
  await expect(drawer).toContainText("Expected: The workspace opens");
  await axe(page);
  await page.keyboard.press("Escape");

  await page.goto("/#/import");
  const template = await page.request.get("/api/v1/case-template?format=xlsx");
  await page.locator("input[type=file]").setInputFiles({ name: "cases.xlsx", mimeType: "application/octet-stream", buffer: await template.body() });
  // The import runs in a sandboxed worker process; its first start can take a few seconds.
  await expect(page.getByRole("status").filter({ hasText: "1 new" })).toBeVisible({ timeout: 20_000 });
  await axe(page);
  await page.goto("/#/cases");
  await expect(page.getByRole("row", { name: /LOGIN-01/ })).toBeVisible();

  await page.getByRole("radio", { name: "Traceability" }).click();
  await expect(page.getByRole("row", { name: "FRD-1" })).toContainText("L01");

  // Manual cycle, recorded from the keyboard.
  await page.goto("/#/manual");
  await page.getByRole("button", { name: "New cycle" }).first().click();
  const cycle = page.getByRole("dialog", { name: "New cycle" });
  await cycle.getByRole("textbox", { name: "Name" }).fill("Sprint 1");
  await cycle.getByRole("button", { name: "Create cycle" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Sprint 1" })).toBeVisible();
  // L01 has two steps: P records each one; the last step saves the case and moves on.
  const list = page.getByRole("list", { name: "Cases in this cycle" });
  // g then s opens Settings; the s must not also record Skip on the open case (once the page has re-rendered).
  // The runner takes keys only once its list is there, and the mark is shown (and the leave guard set) a render after the key.
  await expect(list.getByRole("button").first()).toContainText("current");
  await page.locator("body").press("p");
  await expect(list.getByRole("button").first()).toContainText("unsaved");
  // Step 1 of 2 is marked but not saved yet, so leaving asks first (TB-051 AC23); this test leaves on purpose.
  page.once("dialog", (dialog) => void dialog.accept());
  await page.locator("body").press("g");
  await page.locator("body").press("s");
  await expect(page).toHaveURL(/#\/settings/);
  // The address changes before the page does: going back at once keeps the cycle page and its unsaved mark alive, and every later key
  // lands one step early (TB-090). Wait for the Settings page, then for the cycle page to come back without the lost mark.
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: "Sprint 1" })).toBeVisible();
  // Recording Skip on the last step would have saved L01 and moved on to the next case.
  await expect(list.getByRole("button").first()).toContainText("current");
  await expect(list.getByRole("button").first(), "leaving dropped the unsaved mark").not.toContainText("unsaved");
  await page.locator("body").press("p");
  await page.locator("body").press("p");
  await expect(list.getByRole("button").first()).toContainText("pass");
  // The second mark shows as a draft at once; F belongs to the next case only after L01 is saved and the runner has moved on.
  await expect(list.getByRole("button").first()).not.toContainText("unsaved");
  await expect(list.getByRole("button").nth(1)).toContainText("current");
  // TB-051: F on the last step waits in its Actual box; Esc leaves the box and saves the case.
  await page.locator("body").press("f");
  await page.keyboard.press("Escape");
  await expect(list.getByRole("button").nth(1)).toContainText("fail");
  await expect(page.getByText("2 / 2 done")).toBeVisible();
  await axe(page);
  // Export through the dialog: HTML is offered first, XLSX for the spreadsheet.
  await page.getByRole("button", { name: "Report…" }).click();
  const dialog = page.getByRole("dialog", { name: "Export manual qc report" });
  await expect(dialog.getByRole("radio", { name: "HTML" })).toBeChecked();
  await axe(page);
  await dialog.getByRole("radio", { name: "XLSX" }).click();
  const report = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download XLSX" }).click();
  expect((await report).suggestedFilename()).toBe("cycle-Sprint-1.xlsx");

  // A CI upload, its comparison and a quarantine that turns the gate green.
  const { token } = await (await page.request.post(`/api/v1/projects/${project.id}/ingest-tokens`, { data: { name: "CI" }, headers: { Origin: origin } })).json();
  const upload = await page.request.post("/api/v1/ingest?label=Pipeline", {
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
    data: Buffer.from('<testsuite><testcase name="L01 sign in" time="2"/><testcase name="L02 sign out"><failure message="Timeout 5000ms"/></testcase></testsuite>'),
  });
  expect(upload.status()).toBe(201);
  const run = await upload.json();
  await page.goto("/#/runs/" + run.id);
  await expect(page.getByText("Gate: 1 blocking")).toBeVisible();
  await expect(page.getByRole("heading", { name: /Timeout #ms/ })).toBeVisible();
  await page.getByRole("radio", { name: "Results" }).click();
  await page.getByRole("button", { name: "Actions for L02" }).click();
  await page.getByRole("menuitem", { name: "Quarantine" }).click();
  const quarantine = page.getByRole("dialog", { name: "Quarantine L02" });
  await quarantine.getByRole("textbox", { name: "Reason" }).fill("Flaky on CI");
  await quarantine.getByRole("textbox", { name: "Owner" }).fill("QA");
  await quarantine.getByRole("button", { name: "Quarantine" }).click();
  await expect(page.getByText("Gate passes with quarantine")).toBeVisible();
  await axe(page);

  await page.goto(`/#projects/${project.id}`);
  await page.getByRole("tab", { name: "Integrations" }).click();
  await expect(page.getByRole("rowheader", { name: "L02" })).toBeVisible();
  await expect(page.getByRole("rowheader", { name: "CI" })).toBeVisible();
  await axe(page);
});
