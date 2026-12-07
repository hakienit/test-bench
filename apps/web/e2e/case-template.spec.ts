import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-050 slice a (criteria 16, 23-30 in a real browser, local mode): the case form with its step table, the case view,
// the Execution type filter and the runner. Each test makes its own project, so none relies on another's data.

/** A signed-in page, a fresh project and a case API caller; the app opens on that project. */
async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, project: project.id, P: `/projects/${project.id}` };
}

const step = (n: number) => ({ action: "Do " + n, expected: "Seen " + n });

test("AC23 AC24 AC27: a case is written with objective, test data, numbered steps that move and renumber, postconditions, risks, type and estimate", async ({ page }) => {
  test.setTimeout(90_000);
  await start(page, "Template form");
  await page.goto("/#/cases");
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });
  await editor.getByRole("textbox", { name: "Key", exact: true }).fill("TPL-01");
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Verify that a locked user cannot sign in");
  await editor.getByRole("textbox", { name: /^Objective/ }).fill("Prove that a locked user is refused.");
  const testData = editor.getByRole("textbox", { name: /^Test data/ });
  await testData.fill("user: locked.user\nlocale: en");
  // AC27: the warning is visible next to the field and describes it.
  await expect(editor.getByText("One per line. Do not type passwords or tokens.")).toBeVisible(); // the steps hint repeats the sentence
  await expect(testData).toHaveAccessibleDescription(/Do not type passwords or tokens/);

  // AC24: three rows; the numbers follow every add, move and remove.
  for (const n of [1, 2, 3]) {
    await editor.getByRole("button", { name: "Add step" }).click();
    await editor.getByRole("textbox", { name: `Action, step ${n}` }).fill("Do " + n);
    await editor.getByRole("textbox", { name: `Expected, step ${n}` }).fill("Seen " + n);
  }
  await editor.getByRole("textbox", { name: "Test data, step 2" }).fill("locked.user");
  await editor.getByRole("button", { name: "Move step 3 up" }).click();
  await expect(editor.getByRole("textbox", { name: "Action, step 2" })).toHaveValue("Do 3");
  await expect(editor.getByRole("textbox", { name: "Action, step 3" })).toHaveValue("Do 2");
  await expect(editor.getByRole("textbox", { name: "Test data, step 3" }), "the data moved with its step").toHaveValue("locked.user");
  await editor.getByRole("button", { name: "Move step 1 down" }).click();
  await expect(editor.getByRole("textbox", { name: "Action, step 1" })).toHaveValue("Do 3");
  await editor.getByRole("button", { name: "Remove step 1" }).click();
  await expect(editor.getByRole("button", { name: "Remove step 3" })).toHaveCount(0);
  await expect(editor.getByRole("textbox", { name: "Action, step 1" })).toHaveValue("Do 1");
  await expect(editor.getByRole("button", { name: "Move step 1 up" })).toBeDisabled();
  await expect(editor.getByRole("button", { name: "Move step 2 down" })).toBeDisabled();

  await editor.getByRole("textbox", { name: /^Postconditions/ }).fill("The account stays locked");
  await editor.getByRole("textbox", { name: /^Risks/ }).fill("RISK-7");
  await editor.getByRole("textbox", { name: /^Estimate in minutes/ }).fill("12");
  await editor.getByRole("button", { name: "Manual Execution type" }).click();
  await page.getByRole("option", { name: "Automation candidate" }).click();
  await axe(page);
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(page.getByRole("row", { name: /TPL-01/ })).toBeVisible();

  // The case view shows what was saved, steps numbered from their position.
  await page.getByRole("link", { name: "TPL-01", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "TPL-01" });
  await expect(drawer).toContainText("Prove that a locked user is refused.");
  await expect(drawer).toContainText("user: locked.user");
  await expect(drawer).toContainText("Test data: locked.user");
  await expect(drawer).toContainText("The account stays locked");
  await expect(drawer).toContainText("RISK-7");
  await expect(drawer).toContainText("Automation candidate");
  await expect(drawer).toContainText("12 min");
  await expect(drawer.getByRole("listitem").filter({ hasText: "Do 2" })).toContainText("Expected: Seen 2");
  await expect(drawer.getByRole("listitem").filter({ hasText: "Do 3" }), "the removed step is gone").toHaveCount(0);
  await axe(page);
});

test("AC25: a row with an empty Action or Expected shows an inline error on that row and nothing is sent", async ({ page }) => {
  const { P, call } = await start(page, "Template rows");
  await page.goto("/#/cases");
  const sent: string[] = [];
  page.on("request", (request) => {
    if (["POST", "PATCH"].includes(request.method()) && request.url().includes("/cases")) sent.push(request.method() + " " + request.url());
  });
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });
  await editor.getByRole("textbox", { name: "Key", exact: true }).fill("ROW-01");
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Rows");
  await editor.getByRole("button", { name: "Add step" }).click();
  await editor.getByRole("textbox", { name: "Action, step 1" }).fill("Only an action");
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(editor.getByText("Enter what should be observed.")).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Expected, step 1" })).toHaveAttribute("aria-invalid", "true");
  await expect(editor.getByRole("textbox", { name: "Expected, step 1" }), "the cursor goes to the first field to fix").toBeFocused();
  expect(sent, "nothing was sent").toEqual([]);
  expect(await call("GET", P + "/cases?search=ROW-01")).toEqual([]);
  await editor.getByRole("textbox", { name: "Expected, step 1" }).fill("Something observable");
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(page.getByRole("row", { name: /ROW-01/ })).toBeVisible();
});

test("AC26: Automated with an empty spec file or test title shows an inline error and sends nothing; filled, it saves", async ({ page }) => {
  const { P, call } = await start(page, "Template automated");
  await page.goto("/#/cases");
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });
  await editor.getByRole("textbox", { name: "Key", exact: true }).fill("AUT-01");
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Automated case");
  await editor.getByRole("button", { name: "Manual Execution type" }).click();
  await page.getByRole("option", { name: "Automated", exact: true }).click();
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(editor.getByText("Enter the spec file of the automated test.")).toBeVisible();
  await expect(editor.getByText("Enter the title of the automated test.")).toBeVisible();
  expect(await call("GET", P + "/cases?search=AUT-01")).toEqual([]);
  await editor.getByRole("textbox", { name: /^Spec file/ }).fill("e2e/aut.spec.ts");
  await editor.getByRole("textbox", { name: /^Test title/ }).fill("AUT-01 works");
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(page.getByRole("row", { name: /AUT-01/ })).toBeVisible();
  const [saved] = (await call("GET", P + "/cases?search=AUT-01")) as Array<{ executionType: string; automation: { specFile: string; forVersion: number } }>;
  expect(saved!.executionType).toBe("automated");
  expect(saved!.automation).toMatchObject({ specFile: "e2e/aut.spec.ts", forVersion: 1 });
});

test("AC16 AC18: an automation written for an older version is flagged in the case view, and saving an untouched case makes no version", async ({ page }) => {
  const { P, call } = await start(page, "Template stale");
  const made = (await call("POST", P + "/cases", {
    key: "OLD-01", title: "Old", steps: [step(1)], executionType: "automated", automation: { specFile: "e2e/old.spec.ts", testTitle: "OLD-01 old", forVersion: 1 },
  })) as { id: string };
  await call("PATCH", `/cases/${made.id}`, { title: "Old, edited" });
  await call("PATCH", `/cases/${made.id}`, { title: "Old, edited twice" });
  await page.goto("/#/cases");
  await page.getByRole("link", { name: "OLD-01", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "OLD-01" });
  await expect(drawer).toContainText("Test written for v1; the case is v3");
  await expect(drawer).not.toContainText("Automation written for v1, case is v3");
  // AC18: open the form from the case view and save without touching a field.
  await drawer.getByRole("button", { name: "Edit" }).click();
  const editor = page.getByRole("dialog", { name: /OLD-01 · v3/ });
  await expect(editor.getByRole("textbox", { name: /^Written for version/ })).toHaveValue("1");
  await editor.getByRole("button", { name: "Save new version" }).click();
  await expect(editor).toBeHidden();
  expect(((await call("GET", `/cases/${made.id}`)) as { version: number }).version, "no new version").toBe(3);
});

test("AC29: the Execution type filter lists only the chosen type, and the derived Type filter is still there", async ({ page }) => {
  const { P, call } = await start(page, "Template filter");
  await call("POST", P + "/cases", { key: "FIL-01", title: "Manual filter case", steps: [step(1)] });
  await call("POST", P + "/cases", { key: "FIL-02", title: "Candidate filter case", steps: [step(1)], executionType: "automation_candidate" });
  expect(((await call("GET", P + "/cases?executionType=automation_candidate")) as Array<{ key: string }>).map((item) => item.key)).toEqual(["FIL-02"]);
  await page.goto("/#/cases");
  await expect(page.getByRole("link", { name: "FIL-01", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "FIL-02", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Execution/ }).first().click();
  await page.getByRole("option", { name: "Execution: Automation candidate" }).click();
  await expect(page.getByRole("link", { name: "FIL-02", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "FIL-01", exact: true })).toHaveCount(0);
  // The derived Type filter still has its own choices.
  await page.getByRole("button", { name: /Type/ }).first().click();
  for (const label of ["Type: Any", "Type: Auto", "Type: Manual", "Type: Auto + QC"]) await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
});

test("AC30: the cycle runner shows objective, test data, step data and postconditions read-only", async ({ page }) => {
  const { P, call } = await start(page, "Template runner");
  const made = (await call("POST", P + "/cases", {
    key: "RUN-01", title: "Runner case", objective: "Prove the runner shows it.", testData: ["account: runner.user"], postconditions: ["Sign out again"],
    steps: [{ ...step(1), data: "token field: empty" }, step(2)],
  })) as { id: string };
  const cycle = (await call("POST", P + "/cycles", { name: "Runner cycle", caseIds: [made.id] })) as { id: string };
  await page.goto("/#/manual/" + cycle.id);
  await expect(page.getByRole("heading", { level: 1, name: "Runner cycle" })).toBeVisible();
  await expect(page.getByText("Prove the runner shows it.")).toBeVisible();
  await expect(page.getByText("account: runner.user")).toBeVisible();
  await expect(page.getByText("Test data: token field: empty")).toBeVisible();
  await expect(page.getByText("Sign out again")).toBeVisible();
  const table = page.getByRole("table", { name: "Steps, expected and actual" });
  await expect(table.getByRole("row").nth(1).getByRole("cell").first()).toHaveText("1");
  await expect(table.getByRole("row").nth(2).getByRole("cell").first()).toHaveText("2");
  // Read-only: the case's own text is not in a text box.
  await expect(page.getByRole("textbox", { name: /Objective|Test data|Postconditions/ })).toHaveCount(0);
  await axe(page);
});

test("AC28: the form is operated with the keyboard only: Tab reaches the step controls and Enter adds and moves rows", async ({ page }) => {
  await start(page, "Template keyboard");
  await page.goto("/#/cases");
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });
  await editor.getByRole("button", { name: "Add step" }).focus();
  await page.keyboard.press("Enter");
  // TB-067: Add step puts the cursor in the new row's Action box (a multi-line box: Enter there is a new line), so go back to the button.
  await expect(editor.getByRole("textbox", { name: "Action, step 1" })).toBeFocused();
  await editor.getByRole("button", { name: "Add step" }).focus();
  await page.keyboard.press("Enter");
  await expect(editor.getByRole("textbox", { name: "Action, step 2" })).toBeVisible();
  await editor.getByRole("textbox", { name: "Action, step 1" }).focus();
  await page.keyboard.type("First");
  await page.keyboard.press("Tab");
  await expect(editor.getByRole("textbox", { name: "Test data, step 1" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(editor.getByRole("textbox", { name: "Expected, step 1" })).toBeFocused();
  await editor.getByRole("button", { name: "Move step 1 down" }).focus();
  await page.keyboard.press("Enter");
  await expect(editor.getByRole("textbox", { name: "Action, step 2" })).toHaveValue("First");
  // Every named control in the dialog is reachable: none has a negative tab index.
  const unreachable = await editor.locator("input:visible, textarea:visible, button:visible").evaluateAll((els) =>
    els.filter((el) => (el as HTMLElement).tabIndex < 0 && !(el as HTMLButtonElement).disabled).map((el) => el.getAttribute("aria-label") ?? el.textContent ?? el.tagName),
  );
  expect(unreachable).toEqual([]);
});
