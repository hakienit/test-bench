import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-075a (ADR 0060), local mode, in a real browser: the Plans panel in its loading, empty, error and populated states and the plan
// page pass axe (68 to 70, 78a), and a keyboard-only user edits and saves a plan (78d). The rules are proven at the API in
// apps/server/src/tb075a-plans.test.ts and the texts in apps/web/src/pages/tb075a-plans.test.tsx. Every test makes its own project.

type Call = (method: string, path: string, body?: unknown) => Promise<any>;
const unique = () => Math.random().toString(36).slice(2, 8);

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
  const project = await call("POST", "/projects", { name: `Plans ${label} ${unique()}` });
  return project.id as string;
}

test("TB-075 AC68, AC69, AC70, AC78a: the Plans panel passes axe while loading, when empty and when its request failed, and 'Try again' recovers", async ({ page }) => {
  test.setTimeout(120_000);
  const call = await local(page);
  const project = await seed(call, "panel");
  await remember(page, project);

  // Loading: the plans request is held until the test lets it go.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route(`**/api/v1/projects/${project}/plans`, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/#/manual");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Plans", exact: true }) });
  await expect(panel.getByText("Loading plans")).toBeVisible();
  await axe(page);
  release();
  await expect(panel.getByText("No plans yet. A plan ties cases, an environment and dates to one release.")).toBeVisible();
  await expect(page.getByRole("button", { name: "New plan" })).toHaveCount(1);
  await axe(page);
  await page.unroute(`**/api/v1/projects/${project}/plans`);

  // Error, then Try again.
  let failing = true;
  await page.route(`**/api/v1/projects/${project}/plans`, async (route) => {
    if (failing) await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) });
    else await route.continue();
  });
  await page.reload();
  await expect(panel.getByRole("alert")).toBeVisible();
  await axe(page);
  failing = false;
  await panel.getByRole("button", { name: "Try again" }).click();
  await expect(panel.getByText("No plans yet. A plan ties cases, an environment and dates to one release.")).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("TB-075 AC71, AC78a: the populated panel and the plan page pass axe; the row opens the plan", async ({ page }) => {
  test.setTimeout(120_000);
  const call = await local(page);
  const project = await seed(call, "page");
  for (const key of ["P-1", "P-2"]) await call("POST", `/projects/${project}/cases`, { key, title: "Case " + key, folder: "Checkout", steps: [{ action: "a", expected: "b" }] });
  const env = await call("POST", `/projects/${project}/environments`, { name: "Staging", baseUrl: "http://localhost:3000" });
  const plan = await call("POST", `/projects/${project}/plans`, {
    name: "Release " + unique(),
    description: "Spring release",
    scope: { caseKeys: ["P-1"], folders: ["Checkout"] },
    environmentId: env.id,
    startDate: "2026-12-01",
    endDate: "2026-12-15",
  });
  await remember(page, project);
  await page.goto("/#/manual");
  const table = page.getByRole("table", { name: "Plans" });
  const row = table.getByRole("row", { name: new RegExp(plan.name) });
  await expect(row).toContainText("Staging");
  await expect(row).toContainText("2026-12-01 to 2026-12-15");
  await expect(row).toContainText("Not frozen");
  await expect(row).toContainText("No decision");
  await axe(page);

  await table.getByRole("link", { name: plan.name }).click();
  await expect(page).toHaveURL(new RegExp(`#/plans/${plan.id}$`));
  await expect(page.getByRole("heading", { level: 1, name: plan.name })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Start date" })).toHaveValue("2026-12-01");
  await expect(page.getByRole("checkbox", { name: "Checkout" })).toBeChecked();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Manual QC");
  await axe(page);

  // The error state of the form passes axe too.
  await page.getByRole("textbox", { name: "End date" }).fill("2026-11-30");
  await page.getByRole("button", { name: "Save plan" }).click();
  await expect(page.getByText("End date must not be before the start date")).toBeVisible();
  await axe(page);
});

/** Presses Tab until the target has the focus; a help button of a label may come first. Bounded, so a missing stop fails. */
async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 4; step += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  await expect(target, "reached with Tab within four presses").toBeFocused();
}

test("TB-075 AC78d: a keyboard-only user edits a plan and saves it", async ({ page }) => {
  test.setTimeout(120_000);
  const call = await local(page);
  const project = await seed(call, "keys");
  await call("POST", `/projects/${project}/cases`, { key: "K-1", title: "Case K-1", folder: "Cart", steps: [{ action: "a", expected: "b" }] });
  const name = "Keys " + unique();
  const plan = await call("POST", `/projects/${project}/plans`, { name });
  await remember(page, project);
  await page.goto(`/#/plans/${plan.id}`);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Cart" })).toBeVisible();

  // Start at the first field and move only with Tab, typing and Space; each stop is asserted before the next key.
  await page.getByRole("textbox", { name: "Name" }).focus();
  await expect(page.getByRole("textbox", { name: "Name" })).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.type(" renamed");
  await tabTo(page, page.getByRole("textbox", { name: "Description" }));
  await page.keyboard.type("Typed without a mouse");
  await tabTo(page, page.getByRole("textbox", { name: /Case keys/ }));
  await page.keyboard.type("K-1");
  await tabTo(page, page.getByRole("checkbox", { name: "Cart" }));
  await page.keyboard.press("Space");
  await expect(page.getByRole("checkbox", { name: "Cart" })).toBeChecked();
  // The environment select: its button is reached, and the list opens and closes with the keyboard.
  await tabTo(page, page.getByRole("button", { name: /Environment/ }).first());
  await tabTo(page, page.getByRole("textbox", { name: "Start date" }));
  await page.keyboard.type("2026-12-01");
  await tabTo(page, page.getByRole("textbox", { name: "End date" }));
  await page.keyboard.type("2026-12-20");
  await tabTo(page, page.getByRole("button", { name: /Exit criteria/ }).first());
  await tabTo(page, page.getByRole("button", { name: "Save plan" }));
  await page.keyboard.press("Enter");

  await expect(page.getByRole("status").filter({ hasText: "Plan saved" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: name + " renamed" })).toBeVisible();
  const stored = await call("GET", `/plans/${plan.id}`);
  expect([stored.name, stored.description, stored.scope, stored.startDate, stored.endDate, stored.editCount]).toEqual([
    name + " renamed", "Typed without a mouse", { caseKeys: ["K-1"], folders: ["Cart"] }, "2026-12-01", "2026-12-20", 1,
  ]);
});
