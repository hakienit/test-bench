import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-075b (ADR 0060), local mode, in a real browser: the plan page's baseline, freeze and revision dialogs pass axe (78a), a keyboard-only
// user freezes a plan and makes a revision (78d), focus returns to the opener (78b), a second person's freeze is reported (74), the
// baseline table and the cycle page carry their marks (75). The rules are proven at the API in apps/server/src/tb075b-baseline.test.ts and the
// texts in apps/web/src/pages/tb075b-baseline.test.tsx. Every test makes its own project and does not rely on the app's project choice.

type Call = (method: string, path: string, body?: unknown) => Promise<any>;
const unique = () => Math.random().toString(36).slice(2, 8);
const STEPS = [{ action: "a", expected: "b" }];

/** Calls with the local session; also visits "/?token=" so the page may navigate afterwards. */
async function local(page: Page): Promise<Call> {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  return async (method, path, body) => {
    const reply = await page.request.fetch("/api/v1" + path, { method, data: body, headers: { Origin: origin } });
    expect(reply.status(), method + " " + path).toBeLessThan(300);
    return reply.status() === 204 ? null : reply.json();
  };
}

/** The app remembers its project in this key and reads it at start, so the page is reloaded to start again (an init script would miss a hash-only navigation). */
async function remember(page: Page, project: string) {
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project);
  await page.reload();
}

/** A project of its own, plus one that sorts before every project of these tests (the app opens the first project by name when none is remembered). */
async function seed(call: Call, label: string) {
  await call("POST", "/projects", { name: `Aaa decoy ${unique()}` });
  const project = await call("POST", "/projects", { name: `Baseline ${label} ${unique()}` });
  return project.id as string;
}

/** A project with two ready cases in a folder and an unfrozen plan whose scope names both. */
async function fixture(page: Page, label: string) {
  const call = await local(page);
  const project = await seed(call, label);
  const cases: any[] = [];
  for (const key of ["B-1", "B-2"]) cases.push(await call("POST", `/projects/${project}/cases`, { key, title: "Case " + key, folder: "Cart", steps: STEPS }));
  const plan = await call("POST", `/projects/${project}/plans`, { name: `Release ${label} ${unique()}`, scope: { caseKeys: ["B-1", "B-2"], folders: [] } });
  await remember(page, project);
  return { call, project, cases, plan };
}

const baselinePanel = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: "Baseline", exact: true }) });

/** Presses Tab until the target has the focus; a help button may come first. Bounded, so a missing stop fails. */
async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 5; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target, "reached with Tab within five presses").toBeFocused();
}

test("TB-075 AC73, AC75a, AC78a: the plan page passes axe unfrozen, with the freeze dialog open, and frozen with a changed case in the table", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, cases, plan } = await fixture(page, "axe");
  await page.goto(`/#/plans/${plan.id}`);
  await expect(page.getByRole("heading", { level: 1, name: plan.name })).toBeVisible();
  await expect(baselinePanel(page).getByText("Not frozen")).toBeVisible();
  await expect(baselinePanel(page).getByText(/2 cases would be frozen/)).toBeVisible();
  await axe(page);

  await baselinePanel(page).getByRole("button", { name: "Freeze baseline" }).click();
  const dialog = page.getByRole("dialog", { name: "Freeze baseline?" });
  await expect(dialog.getByText("Freeze 2 cases? This cannot be undone.")).toBeVisible();
  await axe(page);
  await dialog.getByRole("button", { name: "Freeze baseline" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Baseline frozen: 2 cases" })).toBeVisible();
  const table = page.getByRole("table", { name: "Baseline" });
  await expect(table.getByRole("columnheader")).toHaveText(["Case", "Frozen version", "Current version", "State"]);
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(table.getByRole("row", { name: /B-1/ })).toContainText("Unchanged");
  await axe(page);

  // A case edited after the freeze reads "Changed after freeze" with both versions.
  await call("PATCH", `/cases/${cases[0].id}`, { title: "Case B-1 edited" });
  await page.reload();
  const changed = page.getByRole("table", { name: "Baseline" }).getByRole("row", { name: /B-1/ });
  await expect(changed).toContainText("Changed after freeze");
  await expect(changed.getByRole("cell").nth(1)).toHaveText("1");
  await expect(changed.getByRole("cell").nth(2)).toHaveText("2");
  await expect(changed).toContainText("Case B-1", { useInnerText: true });
  await expect(page.getByRole("table", { name: "Baseline" }).getByRole("row", { name: /B-2/ })).toContainText("Unchanged");
  await axe(page);

  // The revision dialog passes axe as well.
  await page.getByRole("button", { name: "Create revision" }).click();
  await expect(page.getByRole("dialog", { name: "Create revision?" })).toBeVisible();
  await axe(page);
});

test("TB-075 AC78b: Escape and Cancel return the focus to the button that opened the freeze and revision dialogs", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, plan } = await fixture(page, "focus");
  await page.goto(`/#/plans/${plan.id}`);
  const freeze = baselinePanel(page).getByRole("button", { name: "Freeze baseline" });
  await expect(freeze).toBeVisible();
  await freeze.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Freeze baseline?" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(freeze).toBeFocused();
  await freeze.click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(freeze).toBeFocused();
  expect((await call("GET", `/plans/${plan.id}/baseline`)).frozen, "nothing was frozen").toBe(false);

  await call("POST", `/plans/${plan.id}/baseline`, {});
  await page.reload();
  const revise = baselinePanel(page).getByRole("button", { name: "Create revision" });
  await expect(revise).toBeVisible();
  await revise.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Create revision?" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(revise).toBeFocused();
  await revise.click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(revise).toBeFocused();
  expect((await call("GET", `/projects/${plan.projectId}/plans`)).length, "no revision was made").toBe(1);
});

test("TB-075 AC73, AC77b, AC78d: a keyboard-only user freezes a plan, hears the result and creates a revision that opens unfrozen", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, plan } = await fixture(page, "keys");
  await page.goto(`/#/plans/${plan.id}`);
  await expect(page.getByRole("heading", { level: 1, name: plan.name })).toBeVisible();

  // Start at the form's Save button (the last control before the baseline panel) and move only with Tab and Enter.
  await page.getByRole("button", { name: "Save plan" }).focus();
  await tabTo(page, page.getByRole("button", { name: "Freeze baseline" }));
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Freeze baseline?" });
  await expect(dialog.getByText("Freeze 2 cases? This cannot be undone.")).toBeVisible();
  await tabTo(page, dialog.getByRole("button", { name: "Freeze baseline" }));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Baseline frozen: 2 cases" })).toBeVisible();
  await expect(page.getByRole("table", { name: "Baseline" })).toBeVisible();
  expect((await call("GET", `/plans/${plan.id}/baseline`)).count).toBe(2);

  // The focus is somewhere in the baseline panel, not lost on the page; Create revision is reached with Tab, if it does not hold it already.
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName), { message: "focus is on a control, not the body", timeout: 5_000 }).not.toBe("BODY");
  const revise = baselinePanel(page).getByRole("button", { name: "Create revision" });
  await tabTo(page, revise);
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("dialog", { name: "Create revision?" });
  await expect(confirm).toBeVisible();
  await tabTo(page, confirm.getByRole("button", { name: "Create revision" }));
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/#\/plans\//);
  await expect(page).not.toHaveURL(new RegExp(`#/plans/${plan.id}$`));
  await expect(page.getByRole("heading", { level: 1, name: `${plan.name} (revision 1)` })).toBeVisible();
  await expect(baselinePanel(page).getByText("Not frozen")).toBeVisible();
  await expect(page.getByRole("link", { name: plan.name, exact: true })).toBeVisible();
  const plans = await call("GET", `/projects/${plan.projectId}/plans`);
  expect(plans.map((entry: any) => entry.name).sort()).toEqual([plan.name, `${plan.name} (revision 1)`].sort());
  expect(plans.find((entry: any) => entry.name.endsWith("(revision 1)")).revisionOf.id).toBe(plan.id);
  await axe(page);
});

test("TB-075 AC74: when someone froze the baseline while the dialog was open, the confirmation says so and the plan shows their baseline", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, plan } = await fixture(page, "race");
  await page.goto(`/#/plans/${plan.id}`);
  await baselinePanel(page).getByRole("button", { name: "Freeze baseline" }).click();
  const dialog = page.getByRole("dialog", { name: "Freeze baseline?" });
  await expect(dialog.getByText("Freeze 2 cases? This cannot be undone.")).toBeVisible();
  // Another person freezes it first (the request goes straight to the server).
  await call("POST", `/plans/${plan.id}/baseline`, {});
  await dialog.getByRole("button", { name: "Freeze baseline" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Someone froze this baseline first");
  await expect(dialog, "the dialog stays open").toBeVisible();
  await axe(page);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("table", { name: "Baseline" })).toBeVisible();
  await expect(baselinePanel(page).getByText("Frozen", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Freeze baseline" })).toHaveCount(0);
  expect((await call("GET", `/plans/${plan.id}/baseline`)).count, "the baseline is the one the other person made").toBe(2);
});

test("TB-075 AC75b, AC27: a cycle for a frozen plan holds the frozen versions; an item at another version is marked on the cycle page; the plan lists its cycles", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, project, cases, plan } = await fixture(page, "cycle");
  // A cycle made before the freeze pins version 1; the case then moves to version 2 and the freeze records version 2.
  const early = await call("POST", `/projects/${project}/cycles`, { name: "Early " + unique(), planId: plan.id, caseIds: [cases[0].id] });
  await call("PATCH", `/cases/${cases[0].id}`, { title: "Case B-1 second version" });
  await call("POST", `/plans/${plan.id}/baseline`, {});
  await call("PATCH", `/cases/${cases[0].id}`, { title: "Case B-1 third version" });
  const frozenCycle = await call("POST", `/projects/${project}/cycles`, { name: "Frozen " + unique(), planId: plan.id });

  await page.goto(`/#/plans/${plan.id}`);
  const cycles = page.getByRole("table", { name: "Cycles of this plan" });
  await expect(cycles.getByRole("row")).toHaveCount(3);
  await expect(cycles.getByRole("link", { name: early.name })).toBeVisible();
  await expect(cycles.getByRole("link", { name: frozenCycle.name })).toBeVisible();
  await axe(page);

  // The early cycle: its item is at version 1 and the baseline holds 2.
  await cycles.getByRole("link", { name: early.name }).click();
  await expect(page).toHaveURL(new RegExp(`#/manual/${early.id}$`));
  await expect(page.getByText("Not the baseline version")).toBeVisible();
  await expect(page.getByText("This item is at version 1; the plan's frozen baseline holds version 2.")).toBeVisible();
  await axe(page);

  // The cycle made after the freeze is pinned to version 2 (the third version is current): no mark.
  await page.goto(`/#/manual/${frozenCycle.id}`);
  await expect(page.getByRole("region", { name: /Case B-/ })).toBeVisible();
  await expect(page.getByText("Not the baseline version")).toHaveCount(0);
  const items = (await call("GET", `/cycles/${frozenCycle.id}`)).items as any[];
  expect(items.map((item) => [item.case.key, item.caseVersion, item.baselineVersion, item.differsFromBaseline]).sort()).toEqual([["B-1", 2, 2, false], ["B-2", 1, 1, false]]);
});

test("TB-075 AC73: a plan with an empty scope cannot be confirmed for a freeze: the button is off, the dialog says why, and nothing is frozen", async ({ page }) => {
  test.setTimeout(120_000);
  const call = await local(page);
  const project = await seed(call, "empty");
  const plan = await call("POST", `/projects/${project}/plans`, { name: "Empty " + unique() });
  await remember(page, project);
  await page.goto(`/#/plans/${plan.id}`);
  await baselinePanel(page).getByRole("button", { name: "Freeze baseline" }).click();
  const dialog = page.getByRole("dialog", { name: "Freeze baseline?" });
  await expect(dialog.getByText("Freeze 0 cases? This cannot be undone.")).toBeVisible();
  // With no case to freeze the confirm button is off, and the dialog says why.
  await expect(dialog.getByRole("button", { name: "Freeze baseline" })).toBeDisabled();
  await expect(dialog.getByText(/no ready case|no cases|nothing to freeze|empty/i)).toBeVisible();
  await axe(page);
  expect((await call("GET", `/plans/${plan.id}/baseline`)).frozen).toBe(false);
});
