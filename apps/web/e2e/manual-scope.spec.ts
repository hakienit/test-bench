import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { setProject } from "./helpers";

// TB-051 slice d, local mode (criteria 66-68, 70-73, 84): drafts in a new cycle, adding cases with the added and skipped counts,
// removing an untested case and the refusal once a result exists, no assignee control. Every test makes its own project.

type Call = (method: string, path: string, body?: unknown) => Promise<any>;

const unique = () => Math.random().toString(36).slice(2, 7);
const list = (page: Page) => page.getByRole("list", { name: "Cases in this cycle" });
const row = (page: Page, key: string) => list(page).getByRole("button", { name: new RegExp(key) });

/** Calls with the local session; the page must have visited "/?token=". */
async function local(page: Page): Promise<Call> {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  return async (method, path, body) => {
    const reply = await page.request.fetch("/api/v1" + path, { method, data: body, headers: { Origin: origin } });
    expect(reply.status(), method + " " + path).toBeLessThan(300);
    return reply.status() === 204 ? null : reply.json();
  };
}

/** A project with cases `[key, status]`, each with one step. */
async function seedProject(call: Call, name: string, cases: Array<[string, string]>) {
  const project = await call("POST", "/projects", { name: name + " " + unique() });
  const ids: Record<string, string> = {};
  for (const [key, status] of cases) ids[key] = (await call("POST", `/projects/${project.id}/cases`, { key, title: `Case ${key}`, status, steps: [{ action: `${key} act`, expected: `${key} ok` }] })).id;
  return { project: project.id as string, ids };
}

const cycleOf = (call: Call, project: string, name: string, caseIds: string[]) => call("POST", `/projects/${project}/cycles`, { name, caseIds });

async function openRunner(page: Page, cycle: { id: string; name: string }, first: string) {
  await page.goto(`/#/manual/${cycle.id}`);
  await expect(page.getByRole("heading", { level: 1, name: cycle.name })).toBeVisible();
  await expect(page.getByRole("region", { name: "Case " + first })).toBeVisible();
}

test("AC66, AC67: a new cycle leaves drafts out; ticking Include drafts takes them in; deprecated cases never come", async ({ page }) => {
  const call = await local(page);
  const seeded = await seedProject(call, "Drafts", [["DR-READY", "ready"], ["DR-DRAFT", "draft"], ["DR-OLD", "deprecated"]]);
  await setProject(page, seeded.project);
  await page.reload(); // the init script runs on a load, not on the hash changes that follow
  const create = async (name: string, includeDrafts: boolean) => {
    await page.goto("/#/manual");
    await page.getByRole("button", { name: "New cycle" }).first().click();
    const dialog = page.getByRole("dialog", { name: "New cycle" });
    await dialog.getByRole("textbox", { name: "Name" }).fill(name);
    const box = dialog.getByRole("checkbox", { name: "Include drafts" });
    await expect(box).not.toBeChecked();
    if (includeDrafts) await box.check({ force: true });
    await dialog.getByRole("button", { name: "Create cycle" }).click();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  };

  await create("Default " + unique(), false);
  await expect(row(page, "DR-READY")).toBeVisible();
  await expect(list(page).getByRole("listitem")).toHaveCount(1);

  await create("With drafts " + unique(), true);
  await expect(row(page, "DR-READY")).toBeVisible();
  await expect(row(page, "DR-DRAFT")).toBeVisible();
  await expect(list(page).getByRole("listitem")).toHaveCount(2);
});

test("AC68, AC70: Add cases offers only cases not in the cycle and not deprecated; the answer says how many were added and how many were already there", async ({ page }) => {
  const call = await local(page);
  const seeded = await seedProject(call, "Add", [["AD-1", "ready"], ["AD-2", "ready"], ["AD-3", "ready"], ["AD-4", "draft"], ["AD-OLD", "deprecated"]]);
  const cycle = await cycleOf(call, seeded.project, "Add " + unique(), [seeded.ids["AD-1"]!]);
  await openRunner(page, cycle, "AD-1");

  await page.getByRole("button", { name: "Add cases" }).click();
  const dialog = page.getByRole("dialog", { name: "Add cases" });
  const options = dialog.getByRole("list", { name: "Cases to add" });
  await expect(options.getByRole("checkbox", { name: /AD-2/ })).toBeVisible();
  await expect(options.getByRole("checkbox")).toHaveCount(3);
  await expect(options.getByRole("checkbox", { name: /AD-1/ })).toHaveCount(0);
  await expect(options.getByRole("checkbox", { name: /AD-OLD/ })).toHaveCount(0);

  // The search narrows the list.
  await dialog.getByRole("textbox", { name: "Search" }).fill("AD-3");
  await expect(options.getByRole("checkbox")).toHaveCount(1);
  await dialog.getByRole("textbox", { name: "Search" }).fill("");

  // Someone adds AD-2 meanwhile: picking it too is counted as skipped.
  await call("POST", `/cycles/${cycle.id}/items`, { caseIds: [seeded.ids["AD-2"]] });
  await options.getByRole("checkbox", { name: /AD-2/ }).check({ force: true });
  await options.getByRole("checkbox", { name: /AD-3/ }).check({ force: true });
  await dialog.getByRole("button", { name: "Add 2 cases" }).click();
  await expect(dialog.getByRole("status")).toHaveText("1 added, 1 already in the cycle.");
  await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(row(page, "AD-3")).toBeVisible();
  await expect(row(page, "AD-2")).toBeVisible();
  expect((await call("GET", `/cycles/${cycle.id}`)).items.map((item: { case: { key: string } }) => item.case.key).sort()).toEqual(["AD-1", "AD-2", "AD-3"]);

  // A draft is offered (the tester may want it) and is added untested.
  await page.getByRole("button", { name: "Add cases" }).click();
  await dialog.getByRole("checkbox", { name: /AD-4/ }).check({ force: true });
  await dialog.getByRole("button", { name: "Add 1 case" }).click();
  await expect(dialog.getByRole("status")).toHaveText("1 added, 0 already in the cycle.");
});

test("AC71: an untested case without evidence leaves the cycle after a confirmation and the counts follow", async ({ page }) => {
  const call = await local(page);
  const seeded = await seedProject(call, "Remove", [["RM-1", "ready"], ["RM-2", "ready"]]);
  const cycle = await cycleOf(call, seeded.project, "Remove " + unique(), Object.values(seeded.ids));
  await openRunner(page, cycle, "RM-1");

  await page.getByRole("button", { name: "Remove from cycle", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /^Remove RM-1 from the cycle/ });
  await dialog.getByRole("button", { name: "Remove from cycle", exact: true }).click();
  await expect(row(page, "RM-1")).toHaveCount(0);
  await expect(list(page).getByRole("listitem")).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Case RM-2" })).toBeVisible();
  expect((await call("GET", `/cycles/${cycle.id}`)).items).toHaveLength(1);
});

test("AC72: a case with a result cannot be removed: the button is disabled with the reason, and a stale page gets 409 has-result and the case stays", async ({ page }) => {
  const call = await local(page);
  const seeded = await seedProject(call, "Keep", [["KP-1", "ready"], ["KP-2", "ready"]]);
  const cycle = await cycleOf(call, seeded.project, "Keep " + unique(), Object.values(seeded.ids));
  await call("POST", `/cycles/${cycle.id}/results`, { results: [{ caseId: seeded.ids["KP-1"], status: "passed" }] });
  // The runner opens on the first untested case; KP-1 is done, so open it to see the reason.
  await openRunner(page, cycle, "KP-2");
  await row(page, "KP-1").click();
  await expect(page.getByRole("region", { name: "Case KP-1" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove from cycle", exact: true })).toBeDisabled();
  await expect(page.getByText("Has a result, history or evidence, so it cannot be removed.")).toBeVisible();

  // KP-2 looks untested to this page; a result lands before the click.
  await row(page, "KP-2").click();
  await expect(page.getByRole("region", { name: "Case KP-2" })).toBeVisible();
  await call("POST", `/cycles/${cycle.id}/results`, { results: [{ caseId: seeded.ids["KP-2"], status: "failed" }] });
  await page.getByRole("button", { name: "Remove from cycle", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /^Remove KP-2 from the cycle/ });
  await dialog.getByRole("button", { name: "Remove from cycle", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("already has a result, history or evidence");
  expect((await call("GET", `/cycles/${cycle.id}`)).items).toHaveLength(2);
});

test("AC73: a closed cycle offers neither Add cases nor Remove from cycle, and the server refuses both with cycle-closed", async ({ page }) => {
  const call = await local(page);
  const seeded = await seedProject(call, "Closed", [["CL-1", "ready"], ["CL-2", "ready"]]);
  const cycle = await cycleOf(call, seeded.project, "Closed " + unique(), [seeded.ids["CL-1"]!]);
  await call("POST", `/cycles/${cycle.id}/close`, {});
  await openRunner(page, cycle, "CL-1");
  await expect(page.getByRole("button", { name: "Add cases" })).toHaveCount(0);
  const refused = async (method: string, path: string, body?: unknown) => {
    const reply = await page.request.fetch("/api/v1" + path, { method, data: body, headers: { Origin: new URL(page.url()).origin } });
    return [reply.status(), await reply.json()];
  };
  expect(await refused("POST", `/cycles/${cycle.id}/items`, { caseIds: [seeded.ids["CL-2"]] })).toEqual([400, { error: "cycle-closed", field: "cycle" }]);
  expect(await refused("DELETE", `/cycles/${cycle.id}/items/${seeded.ids["CL-1"]}`)).toEqual([400, { error: "cycle-closed", field: "cycle" }]);
});

test("AC84: in local mode the runner shows no assignee control, no filter and no assignee on rows", async ({ page }) => {
  const call = await local(page);
  const seeded = await seedProject(call, "Solo", [["SO-1", "ready"], ["SO-2", "ready"]]);
  const cycle = await cycleOf(call, seeded.project, "Solo " + unique(), Object.values(seeded.ids));
  await openRunner(page, cycle, "SO-1");
  // The page has waited for /me (the runner knows it is local) before these absences mean anything.
  await expect(page.getByRole("button", { name: "Add cases" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Mine" })).toHaveCount(0);
  await expect(page.getByRole("radio", { name: "Unassigned" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Assign to|Assign this case/ })).toHaveCount(0);
  await expect(page.getByText(/Assigned to/)).toHaveCount(0);
  // The route is hosted only.
  const reply = await page.request.fetch(`/api/v1/cycles/${cycle.id}/assignee`, { method: "PUT", data: { caseIds: [seeded.ids["SO-1"]], assignee: "x" }, headers: { Origin: new URL(page.url()).origin } });
  expect(reply.status()).toBe(404);
});
