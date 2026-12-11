import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-067 slice c in a real browser (local mode): the requirement picker, the Requirements tab with its drawer and "Link cases",
// the checklist line and the steps editor at 1366 px. Each test makes its own project, so none relies on another's data.

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  // A unique name: a second run of the test on one server must not meet the project of the first (TB-090).
  const project = (await call("POST", "/projects", { name: name + " " + Math.random().toString(36).slice(2, 7) })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, project: project.id };
}

/** The check box input is visually hidden: click its label, as a person does. */
const tick = (editor: Locator, list: string, text: string | RegExp) => editor.getByRole("list", { name: list }).locator("label").filter({ hasText: text }).click();

test("AC37 AC39: the picker lists requirements and filters, an unknown key cannot be entered, and a requirement deleted after it was picked is reported with the other picks kept", async ({ page }) => {
  test.setTimeout(90_000);
  const { call, project } = await start(page, "Picker");
  const ids: Record<string, string> = {};
  for (const [key, title] of [["FR-1", "Sign in"], ["FR-2", "Checkout"], ["FR-3", "Coupons"], ["OTHER-1", "Misc"]] as const)
    ids[key] = ((await call("POST", `/projects/${project}/requirements`, { key, title })) as { id: string }).id;
  await page.goto("/#/cases");
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });
  const list = editor.getByRole("list", { name: "requirements" });
  await expect(list.getByRole("listitem")).toHaveCount(4);
  await expect(list).toContainText("FR-1");
  await expect(list).toContainText("Sign in");
  await editor.getByRole("textbox", { name: "Filter requirements" }).fill("FR");
  await expect(list.getByRole("listitem")).toHaveCount(3);
  await expect(list).not.toContainText("OTHER-1");
  await editor.getByRole("textbox", { name: "Filter requirements" }).fill("ZZ-9");
  await expect(list.getByRole("checkbox")).toHaveCount(0);
  await axe(page);
  await editor.getByRole("textbox", { name: "Filter requirements" }).fill("");
  await editor.getByRole("textbox", { name: "Key", exact: true }).fill("PCK-1");
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Picked case");
  await tick(editor, "requirements", "FR-2");
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(editor).toBeHidden();
  const saved = (await call("GET", `/projects/${project}/cases`)) as Array<{ key: string; requirementKeys: string[] }>;
  expect(saved.find((item) => item.key === "PCK-1")!.requirementKeys).toEqual(["FR-2"]);

  // AC39: FR-3 is deleted after it was picked.
  await page.getByRole("button", { name: "New case" }).first().click();
  const again = page.getByRole("dialog", { name: "New case" });
  await again.getByRole("textbox", { name: "Key", exact: true }).fill("PCK-2");
  await again.getByRole("textbox", { name: "Title", exact: true }).fill("Kept title");
  await tick(again, "requirements", "FR-1");
  await tick(again, "requirements", "FR-3");
  await call("DELETE", `/requirements/${ids["FR-3"]}`);
  await again.getByRole("button", { name: "Create case" }).click();
  await expect(again.getByText("A requirement you chose no longer exists. Choose again from the list.")).toBeVisible();
  await expect(again.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Kept title");
  await expect(again.getByRole("checkbox", { name: /^FR-1 / })).toBeChecked();
  expect(((await call("GET", `/projects/${project}/cases`)) as Array<{ key: string }>).some((item) => item.key === "PCK-2")).toBe(false);
});

test("AC42 AC44 AC45 AC48: a requirement row opens with Enter, shows its text and cases, and Link cases links two cases with a new version each", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, project } = await start(page, "Requirement drawer");
  const origin = new URL(page.url()).origin;
  const name = "frd-c2.md";
  const text = "The system shall let users sign in with a password.";
  const post = (path: string, data: Buffer | object, type: string) => page.request.post("/api/v1" + path, { data, headers: { Origin: origin, "Content-Type": type } });
  const extract = await post(`/projects/${project}/documents/extract?name=${name}`, Buffer.from(`# Login\n\n${text}\n`), "application/octet-stream");
  expect(extract.status(), await extract.text()).toBe(200);
  const confirmed = await post(`/projects/${project}/documents/previews/${(await extract.json()).previewId}/confirm`, {}, "application/json");
  expect(confirmed.status(), await confirmed.text()).toBe(200);
  const [requirement] = (await call("GET", `/projects/${project}/requirements`)) as Array<{ key: string }>;
  const key = requirement!.key;
  for (const caseKey of ["LNK-1", "LNK-2"]) await call("POST", `/projects/${project}/cases`, { key: caseKey, title: "Case " + caseKey, steps: [{ action: "Open", expected: "Opens" }] });

  await page.goto("/#/cases?tab=requirements");
  await expect(page.getByText("1 requirement", { exact: true })).toBeVisible();
  await page.getByRole("row", { name: new RegExp(key) }).focus();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog", { name: key });
  await expect(drawer).toContainText(text);
  await expect(drawer).toContainText(name);
  await expect(drawer.getByText("No case yet.")).toBeVisible();
  await expect(page).toHaveURL(new RegExp("requirement=" + key));

  await drawer.getByRole("button", { name: "Link cases" }).click();
  const link = page.getByRole("dialog", { name: "Link cases to " + key });
  await tick(link, "cases", "LNK-1");
  await tick(link, "cases", "LNK-2");
  await link.getByRole("button", { name: "Link 2 cases" }).click();
  await expect(link).toBeHidden();
  await expect(drawer.getByRole("link", { name: "LNK-1" })).toHaveAttribute("href", "#/cases?case=LNK-1");
  await expect(drawer.getByRole("link", { name: "LNK-2" })).toBeVisible();
  await expect(drawer.getByText("No case yet.")).toHaveCount(0);
  const cases = (await call("GET", `/projects/${project}/cases`)) as Array<{ key: string; version: number; requirementKeys: string[] }>;
  for (const caseKey of ["LNK-1", "LNK-2"]) {
    const item = cases.find((entry) => entry.key === caseKey)!;
    expect(item.requirementKeys).toEqual([key]);
    expect(item.version, caseKey + " has a new version").toBe(2);
  }
});

test("AC49 AC50 AC55 AC56 AC57: at 1366 px the checklist line follows the form, Add step focuses the new Action box, the boxes grow and the step table has no sideways scroll", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1366, height: 768 });
  await start(page, "Steps editor");
  await page.goto("/#/cases");
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });
  const line = (met: number) => `Case checklist: ${met} of 5 checked rules met. Fill in the case, then read the list below.`;
  await expect(editor.getByText(line(0))).toBeVisible();
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Verify that a locked user cannot sign in");
  await editor.getByRole("textbox", { name: /^Objective/ }).fill("A locked user is refused.");
  await expect(editor.getByText(line(1))).toBeVisible();
  await editor.getByRole("button", { name: "Go to checklist" }).click();
  await expect(editor.locator("summary").filter({ hasText: /^Case checklist/ })).toBeFocused();

  for (const n of [1, 2, 3]) {
    await editor.getByRole("button", { name: "Add step" }).click();
    await expect(editor.getByRole("textbox", { name: `Action, step ${n}` })).toBeFocused();
  }
  // AC55: a multi-line box grows with its text.
  const action = editor.getByRole("textbox", { name: "Action, step 1" });
  await action.scrollIntoViewIfNeeded();
  const small = (await action.boundingBox())!.height;
  await action.fill("Open the sign-in page, enter the locked user name and the password, press Sign in and read the message. ".repeat(4));
  await expect.poll(async () => (await action.boundingBox())!.height, { timeout: 10_000, message: "the Action box grows with long text" }).toBeGreaterThan(small + 20);
  const expected = editor.getByRole("textbox", { name: "Expected, step 1" });
  const smallExpected = (await expected.boundingBox())!.height;
  await expected.fill("A refusal shows, the form stays, no session starts and the attempt is logged. ".repeat(4));
  await expect.poll(async () => (await expected.boundingBox())!.height, { timeout: 10_000, message: "the Expected box grows with long text" }).toBeGreaterThan(smallExpected + 15);

  // AC56: no sideways scroll in the dialog or around the table, and the three row buttons share one line.
  const overflow = await editor.getByRole("table", { name: "Steps" }).evaluate((table) => {
    const bad: string[] = [];
    for (let node: HTMLElement | null = table as HTMLElement; node && node.getAttribute("role") !== "dialog"; node = node.parentElement)
      if (node.scrollWidth > node.clientWidth + 1) bad.push(`${node.tagName}.${node.className.toString().slice(0, 40)} ${node.scrollWidth}>${node.clientWidth}`);
    return bad;
  });
  expect(overflow, "no ancestor of the step table scrolls sideways").toEqual([]);
  for (const n of [1, 2, 3]) {
    const ys = await Promise.all([`Move step ${n} up`, `Move step ${n} down`, `Remove step ${n}`].map(async (name) => (await editor.getByRole("button", { name }).boundingBox())!.y));
    expect(Math.max(...ys) - Math.min(...ys), `step ${n}: the buttons sit in one row`).toBeLessThan(2);
  }
  const box = (await editor.getByRole("table", { name: "Steps" }).boundingBox())!;
  const dialogBox = (await editor.boundingBox())!;
  expect(box.x + box.width, "the table ends inside the dialog").toBeLessThanOrEqual(dialogBox.x + dialogBox.width + 1);
});

test("AC55: pasted multi-line text in a step becomes one line and the case saves with no line break and no error", async ({ page }) => {
  test.setTimeout(90_000);
  const { call, project } = await start(page, "Pasted steps");
  await page.goto("/#/cases");
  await page.getByRole("button", { name: "New case" }).first().click();
  const editor = page.getByRole("dialog", { name: "New case" });
  await editor.getByRole("textbox", { name: "Key", exact: true }).fill("PST-1");
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Pasted steps");
  await editor.getByRole("button", { name: "Add step" }).click();
  const action = editor.getByRole("textbox", { name: "Action, step 1" });
  const expected = editor.getByRole("textbox", { name: "Expected, step 1" });
  await action.fill("Open the page\nPress sign in");
  await expected.fill("The form shows\r\nA refusal shows");
  await expect(action).toHaveValue("Open the page Press sign in");
  await expect(expected).toHaveValue("The form shows A refusal shows");
  await action.press("Enter");
  await action.press("Shift+Enter");
  await expect(action).toHaveValue("Open the page Press sign in");
  await editor.getByRole("button", { name: "Create case" }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByText("Not valid.")).toHaveCount(0);
  const cases = (await call("GET", `/projects/${project}/cases`)) as Array<{ key: string; steps: Array<{ action: string; expected: string }> }>;
  const saved = cases.find((item) => item.key === "PST-1")!;
  expect(saved.steps).toMatchObject([{ action: "Open the page Press sign in", expected: "The form shows A refusal shows" }]);
  expect(JSON.stringify(saved.steps)).not.toContain("\n");
});

test("AC45: after Link cases, editing the case from the catalog keeps the new link (version 3)", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, project } = await start(page, "Link then edit");
  await call("POST", `/projects/${project}/requirements`, { key: "FR-3", title: "Coupons" });
  await call("POST", `/projects/${project}/cases`, { key: "LOGIN-01", title: "Locked user cannot sign in", steps: [{ action: "Open", expected: "Opens" }] });
  await page.goto("/#/cases");
  await expect(page.getByRole("link", { name: "LOGIN-01", exact: true })).toBeVisible(); // the catalog is loaded before the link is made
  await page.getByRole("radio", { name: "Requirements" }).click();
  await page.getByRole("row", { name: /FR-3/ }).click();
  const drawer = page.getByRole("dialog", { name: "FR-3" });
  await drawer.getByRole("button", { name: "Link cases" }).click();
  const link = page.getByRole("dialog", { name: "Link cases to FR-3" });
  await tick(link, "cases", "LOGIN-01");
  await link.getByRole("button", { name: "Link 1 case" }).click();
  await expect(link).toBeHidden();
  await expect(drawer.getByRole("link", { name: "LOGIN-01" })).toBeVisible();
  // The drawer never left, so "visible" is no proof: an Escape sent before the focus is back on "Link cases" goes to the body and is lost (TB-090).
  await expect(drawer.getByRole("button", { name: "Link cases" }), "the focus is back in the drawer").toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();

  await page.getByRole("radio", { name: "Cases" }).click();
  await page.getByRole("link", { name: "LOGIN-01", exact: true }).click();
  await page.getByRole("dialog", { name: "LOGIN-01" }).getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: /LOGIN-01 · v2/ });
  await expect(edit.getByRole("checkbox", { name: /^FR-3 / })).toBeChecked();
  await edit.getByRole("textbox", { name: "Title", exact: true }).fill("Locked user is refused");
  await edit.getByRole("button", { name: "Save new version" }).click();
  await expect(edit).toBeHidden();
  const cases = (await call("GET", `/projects/${project}/cases`)) as Array<{ key: string; title: string; version: number; requirementKeys: string[] }>;
  expect(cases.find((item) => item.key === "LOGIN-01")).toMatchObject({ title: "Locked user is refused", version: 3, requirementKeys: ["FR-3"] });
});
