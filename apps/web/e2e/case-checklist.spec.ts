import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-050 slice c (criteria 31-34 in a real browser, local mode): the authoring checklist in the case form.
// Each test makes its own project, so none relies on another's data.

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, project: project.id };
}

/** The row of rule `id` in the checklist of the open dialog. */
const rule = (page: Page, id: number) => page.getByRole("dialog").getByRole("list", { name: "Case rules" }).getByRole("listitem").nth(id - 1);

test("AC31 AC32 AC33 AC34: the form lists the 11 rules, computed ones flip as it is filled, ticks are not stored and unmet rules still save as Ready", async ({ page }) => {
  test.setTimeout(90_000);
  const { call, project } = await start(page, "Checklist form");
  await page.goto("/#/cases");
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });

  // AC31: 11 rules with a mark each and a legend.
  await expect(editor.getByRole("list", { name: "Case rules" }).getByRole("listitem")).toHaveCount(11);
  for (const id of [1, 2, 4, 5, 7]) await expect(rule(page, id)).toContainText("Not met");
  for (const id of [3, 6, 8, 9, 10, 11]) await expect(rule(page, id).getByRole("checkbox")).not.toBeChecked();
  await expect(editor).toContainText("S Standard or official documentation");
  await expect(editor).toContainText("C Community convention");

  // AC32: the verdicts follow the fields at once.
  await editor.getByRole("textbox", { name: "Key", exact: true }).fill("CHK-F1");
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Verify that a locked user cannot sign in");
  await expect(rule(page, 1)).toContainText("Not met");
  await editor.getByRole("textbox", { name: /^Objective/ }).fill("A locked user is refused.");
  await expect(rule(page, 1)).toContainText("Met");
  await expect(rule(page, 1)).not.toContainText("Not met");
  await editor.getByRole("button", { name: "Add step" }).click();
  await editor.getByRole("textbox", { name: "Action, step 1" }).fill("Sign in as the locked user");
  await expect(rule(page, 2)).toContainText("Not met");
  await editor.getByRole("textbox", { name: "Expected, step 1" }).fill("A refusal shows");
  await expect(rule(page, 2)).not.toContainText("Not met");
  await editor.getByRole("textbox", { name: "Test data, step 1" }).fill("locked.user");
  await expect(rule(page, 4)).not.toContainText("Not met");
  await editor.getByRole("textbox", { name: /^Risks/ }).fill("RISK-7");
  await expect(rule(page, 7)).not.toContainText("Not met");
  await axe(page);

  // AC34: tick boxes take a tick; rules 5 stays unmet (no preconditions or postconditions).
  // The input is visually hidden: click its label, as a person does.
  await rule(page, 3).locator("label").click();
  await rule(page, 6).locator("label").click();
  await expect(rule(page, 3).getByRole("checkbox")).toBeChecked();
  await expect(rule(page, 5)).toContainText("Not met");

  // AC33: saved as Ready with rule 5 unmet and ticks present.
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(editor).toBeHidden();
  const saved = (await call("GET", `/projects/${project}/cases`)) as Array<Record<string, unknown>>;
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ key: "CHK-F1", status: "ready", objective: "A locked user is refused.", riskKeys: ["RISK-7"] });
  // AC34: nothing of the ticks is stored.
  expect(Object.keys(saved[0]!).filter((name) => /tick|checklist|rule|checked/i.test(name))).toEqual([]);

  // Editing the saved case shows its rules from the saved fields and the ticks gone.
  await page.goto("/#/cases");
  await page.getByRole("link", { name: "CHK-F1", exact: true }).click();
  await page.getByRole("dialog", { name: "CHK-F1" }).getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: /CHK-F1 · v1/ });
  await expect(rule(page, 1)).toContainText("Met");
  await expect(rule(page, 5)).toContainText("Not met");
  await expect(rule(page, 3).getByRole("checkbox")).not.toBeChecked();
  await expect(rule(page, 6).getByRole("checkbox")).not.toBeChecked();
  await expect(edit.getByRole("button", { name: "Save new version" })).toBeEnabled();
});

test("AC52: 'Copy agent brief' in the case view carries objective, test data, numbered steps with data and postconditions", async ({ page }) => {
  test.setTimeout(60_000);
  const { call, project } = await start(page, "Checklist brief");
  await call("POST", `/projects/${project}/cases`, {
    key: "BRF-01",
    title: "Verify that a locked user cannot sign in",
    objective: "A locked user is refused.",
    preconditions: ["The account is locked"],
    testData: ["user: locked.user"],
    steps: [
      { action: "Open the sign-in page", expected: "The form shows" },
      { action: "Sign in", expected: "A refusal shows", data: "locked.user" },
    ],
    postconditions: ["The account stays locked"],
  });
  // The browser may refuse the clipboard without a gesture permission: record what the page writes instead.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => ((window as unknown as { copied: string }).copied = text) } });
  });
  await page.goto("/#/cases");
  await page.reload();
  await page.getByRole("link", { name: "BRF-01", exact: true }).click();
  await page.getByRole("dialog", { name: "BRF-01" }).getByRole("button", { name: "Copy agent brief", exact: true }).click();
  await expect(page.getByText("Copied the agent brief.")).toBeVisible();
  const copied = await page.evaluate(() => (window as unknown as { copied: string }).copied);
  expect(copied).toContain("Objective: A locked user is refused.");
  expect(copied).toContain("Test data:\n- user: locked.user");
  expect(copied).toContain("Steps:\n1. Open the sign-in page — expected: The form shows\n2. Sign in (data: locked.user) — expected: A refusal shows");
  expect(copied).toContain("Postconditions:\n- The account stays locked");
});
