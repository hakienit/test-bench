import { expect, test, type Download, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-075c (ADR 0060), local mode, in a real browser: the plan page's decision section and the Record decision dialog pass axe (78a), focus
// returns to the opener and moves to the decision once it is recorded (78b), a keyboard-only user edits a plan, freezes it and records a
// decision (78d), the dialog names the rules version the plan is judged by, and the Release readiness report carries the chosen plan (77c).
// The rules are proven at the API in apps/server/src/tb075c-decision.test.ts and the texts in apps/web/src/pages/tb075c-decision.test.tsx.
// Every test makes its own project and does not rely on the app's project choice.

type Call = (method: string, path: string, body?: unknown) => Promise<any>;
const unique = () => Math.random().toString(36).slice(2, 8);
const STEPS = [{ action: "a", expected: "b" }];
const JUNIT_FAILED = '<testsuite><testcase name="D01 sign in" time="1"/><testcase name="D02 sign out"><failure message="Timeout 5000ms"/></testcase></testsuite>';

/** Calls with the local session; also visits "/?token=" so the page may navigate afterwards. */
async function local(page: Page): Promise<{ call: Call; origin: string }> {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call: Call = async (method, path, body) => {
    const reply = await page.request.fetch("/api/v1" + path, { method, data: body, headers: { Origin: origin } });
    expect(reply.status(), method + " " + path + " " + (await reply.text())).toBeLessThan(300);
    return reply.status() === 204 ? null : reply.json();
  };
  return { call, origin };
}

/** The app remembers its project in this key and reads it at start, so the page is reloaded to start again (an init script would miss a hash-only navigation). */
async function remember(page: Page, project: string) {
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project);
  await page.reload();
}

/** A project of its own, plus one that sorts before every project of these tests (the app opens the first project by name when none is remembered). */
async function seed(call: Call, label: string) {
  await call("POST", "/projects", { name: `Aaa decoy ${unique()}` });
  const project = await call("POST", "/projects", { name: `Decision ${label} ${unique()}` });
  return project.id as string;
}

/** A project with two ready cases, an environment, a suite with a failed run in it, a suite with no run, and a plan (frozen unless told otherwise). */
async function fixture(page: Page, label: string, options: { freeze?: boolean; plan?: Record<string, unknown> } = {}) {
  const { call, origin } = await local(page);
  const project = await seed(call, label);
  for (const key of ["B-1", "B-2"]) await call("POST", `/projects/${project}/cases`, { key, title: "Case " + key, steps: STEPS });
  const env = await call("POST", `/projects/${project}/environments`, { name: "Staging " + unique(), baseUrl: "http://localhost:3000" });
  const failing = await call("POST", `/projects/${project}/suites`, { name: "Checkout " + unique(), kind: "playwright" });
  const idle = await call("POST", `/projects/${project}/suites`, { name: "Visual " + unique(), kind: "playwright" });
  const { token } = await call("POST", `/projects/${project}/ingest-tokens`, { name: "CI" });
  const upload = await fetch(`${origin}/api/v1/ingest?label=${encodeURIComponent("Gate " + unique())}&suiteId=${failing.id}&environment=${encodeURIComponent(env.name)}`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
    body: JUNIT_FAILED,
  });
  expect(upload.status).toBe(201);
  const plan = await call("POST", `/projects/${project}/plans`, { name: `Release ${label} ${unique()}`, scope: { caseKeys: ["B-1", "B-2"], folders: [] }, environmentId: env.id, ...options.plan });
  if (options.freeze !== false) await call("POST", `/plans/${plan.id}/baseline`, {});
  await remember(page, project);
  return { call, origin, project, env, failing, idle, plan };
}

/** The text of a downloaded file. */
async function readDownload(download: Download) {
  const chunks: Buffer[] = [];
  for await (const chunk of (await download.createReadStream()) as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const decisionPanel = (page: Page) => page.getByRole("group", { name: "Release decision" });

/** Presses Tab until the target has the focus. Bounded, so a missing stop fails with a message. */
async function tabTo(page: Page, target: Locator, presses = 12) {
  for (let step = 0; step < presses; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target, `reached with Tab within ${presses} presses`).toBeFocused({ timeout: 5_000 });
}

test("TB-075 AC76, AC78a: the plan page passes axe undecided, with the Record decision dialog open (loaded, and with Go chosen on a failed gate) and decided", async ({ page }) => {
  test.setTimeout(120_000);
  const { plan, failing, idle } = await fixture(page, "axe");
  await page.goto(`/#/plans/${plan.id}`);
  await expect(page.getByRole("heading", { level: 1, name: plan.name })).toBeVisible();
  await expect(decisionPanel(page).getByText("No decision recorded.")).toBeVisible();
  await axe(page);

  await page.getByRole("button", { name: "Record decision" }).click();
  const dialog = page.getByRole("dialog", { name: "Record decision" });
  const gate = dialog.getByRole("table", { name: "Gate per suite" });
  await expect(gate.getByRole("row", { name: new RegExp(failing.name) })).toContainText("Failed");
  await expect(gate.getByRole("row", { name: new RegExp(idle.name) })).toContainText("No run");
  await expect(dialog.getByRole("table", { name: "Cycle counts to be frozen" }).or(dialog.getByText("No cycles belong to this plan."))).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "No-go" })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Record", exact: true })).toBeDisabled();
  await axe(page);

  await dialog.getByRole("radio", { name: "Go", exact: true }).check();
  await expect(dialog.getByText("Go despite a failed gate: the record says so.")).toBeVisible();
  await dialog.getByRole("textbox", { name: /Reason/ }).fill("Accepted by the product owner for the beta");
  await axe(page);
  await dialog.getByRole("button", { name: "Record", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Decision recorded: Go" })).toBeVisible();
  await expect(dialog).toBeHidden();
  const decided = decisionPanel(page);
  await expect(decided.getByText("Go despite a failed gate")).toBeVisible();
  await expect(decided.getByText("Accepted by the product owner for the beta")).toBeVisible();
  await expect(decided.getByRole("table", { name: "Gate when decided" })).toBeVisible();
  // Which run was judged: the failing suite's run was a CI upload of two results; the other suite had none.
  const frozenGate = decided.getByRole("table", { name: "Gate when decided" });
  await expect(frozenGate.getByRole("row", { name: new RegExp(failing.name) })).toContainText("CI upload · 2 results");
  await expect(frozenGate.getByRole("row", { name: new RegExp(idle.name) })).toContainText("No run");
  // A decided plan is read-only: the note says why and there is no Save.
  await expect(page.getByText("This plan has a recorded decision, so it can no longer be edited. Create a revision for further work.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save plan" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Record decision" })).toHaveCount(0);
  await axe(page);
  // The record is the one the server holds.
  await page.reload();
  await expect(decisionPanel(page).getByText("Go despite a failed gate")).toBeVisible();
});

test("TB-075 AC78b: Escape and Cancel return the focus to Record decision; recording moves it to the decision box", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, plan } = await fixture(page, "focus");
  await page.goto(`/#/plans/${plan.id}`);
  const open = page.getByRole("button", { name: "Record decision" });
  await expect(open).toBeVisible();
  await open.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Record decision" });
  await expect(dialog.getByRole("table", { name: "Gate per suite" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(open).toBeFocused();
  await open.click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(open).toBeFocused();
  expect((await call("GET", `/plans/${plan.id}`)).decision, "nothing was recorded").toBeNull();

  await open.click();
  await page.getByRole("textbox", { name: /Reason/ }).fill("Not ready: the checkout suite fails");
  await page.getByRole("dialog").getByRole("button", { name: "Record", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(decisionPanel(page)).toBeFocused();
  expect((await call("GET", `/plans/${plan.id}`)).decision.decision).toBe("no-go");
});

test("TB-075 AC78d: a keyboard-only user edits a plan, freezes it and records a decision", async ({ page }) => {
  test.setTimeout(150_000);
  const { call, plan } = await fixture(page, "keys", { freeze: false });
  await page.goto(`/#/plans/${plan.id}`);
  await expect(page.getByRole("heading", { level: 1, name: plan.name })).toBeVisible();

  // Edit: focus the name, add a word, walk to Save plan with Tab and press Enter.
  await page.getByRole("textbox", { name: "Name" }).focus();
  await page.keyboard.press("End");
  await page.keyboard.type(" edited");
  await tabTo(page, page.getByRole("button", { name: "Save plan" }), 40);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Plan saved" })).toBeVisible();
  expect((await call("GET", `/plans/${plan.id}`)).name).toBe(plan.name + " edited");

  // Freeze: Tab to the button, confirm in the dialog.
  await tabTo(page, page.getByRole("button", { name: "Freeze baseline" }), 20);
  await page.keyboard.press("Enter");
  const freeze = page.getByRole("dialog", { name: "Freeze baseline?" });
  await expect(freeze.getByText("Freeze 2 cases? This cannot be undone.")).toBeVisible();
  await tabTo(page, freeze.getByRole("button", { name: "Freeze baseline" }), 12);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Baseline frozen: 2 cases" })).toBeVisible();

  // Record: Tab to Record decision, choose Go with the arrow key, write the reason, Tab to Record and press Enter.
  const record = page.getByRole("button", { name: "Record decision" });
  await tabTo(page, record, 40);
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Record decision" });
  await expect(dialog.getByRole("table", { name: "Gate per suite" })).toBeVisible();
  await tabTo(page, dialog.getByRole("radio", { name: "No-go" }), 20);
  await page.keyboard.press("ArrowLeft");
  await expect(dialog.getByRole("radio", { name: "Go", exact: true })).toBeChecked();
  await tabTo(page, dialog.getByRole("textbox", { name: /Reason/ }), 6);
  await page.keyboard.type("Keyboard decision, signed off by the owner");
  await tabTo(page, dialog.getByRole("button", { name: "Record", exact: true }), 6);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Decision recorded: Go" })).toBeVisible();
  await expect(decisionPanel(page)).toBeFocused();
  const stored = (await call("GET", `/plans/${plan.id}`)).decision;
  expect([stored.decision, stored.reason, stored.gatePassed]).toEqual(["go", "Keyboard decision, signed off by the owner", false]);
  await axe(page);
});

test("TB-075 AC76: a plan pinned to an older rules version shows 'rules v0 (project is at v2)' in the dialog and on the decision; an unpinned plan shows only its version", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, project, plan, env } = await fixture(page, "rules", { plan: { exitRuleVersion: 0 } });
  await call("PUT", `/projects/${project}/gate-rules`, { baseVersion: 0, rules: { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false }, note: "one" });
  await call("PUT", `/projects/${project}/gate-rules`, { baseVersion: 1, rules: { maxFailed: 0, minPassRate: 50, maxFlaky: null, requireEnvironment: false }, note: "two" });
  const unpinned = await call("POST", `/projects/${project}/plans`, { name: "Unpinned " + unique(), scope: { caseKeys: ["B-1"], folders: [] }, environmentId: env.id });
  await call("POST", `/plans/${unpinned.id}/baseline`, {});

  await page.goto(`/#/plans/${plan.id}`);
  await page.getByRole("button", { name: "Record decision" }).click();
  const dialog = page.getByRole("dialog", { name: "Record decision" });
  await expect(dialog.getByText("Exit criteria: rules v0 (project is at v2)")).toBeVisible();
  await dialog.getByRole("textbox", { name: /Reason/ }).fill("Pinned plan, recorded under the old rules");
  await dialog.getByRole("button", { name: "Record", exact: true }).click();
  await expect(decisionPanel(page).getByText("Exit criteria: rules v0 (project is at v2)")).toBeVisible();
  expect((await call("GET", `/plans/${plan.id}`)).decision).toMatchObject({ ruleVersion: 0, currentRuleVersion: 2 });

  await page.goto(`/#/plans/${unpinned.id}`);
  await page.getByRole("button", { name: "Record decision" }).click();
  const second = page.getByRole("dialog", { name: "Record decision" });
  await expect(second.getByText("Exit criteria: rules v2")).toBeVisible();
  await expect(second.getByText(/project is at/)).toHaveCount(0);
});

test("TB-075 AC77c: the Release readiness report offers 'No plan' by default and the export carries the plan that was chosen; the report holds the plan and its decision", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, plan } = await fixture(page, "report");
  await call("POST", `/plans/${plan.id}/decision`, { decision: "go", reason: "Reported with a failed gate on purpose" });
  await page.goto("/#/reports");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Release readiness report" }) });
  const choice = panel.getByRole("button", { name: /Plan/ });
  await expect(choice).toContainText("No plan");

  // No plan: the request has no planId.
  await panel.getByRole("button", { name: "Export Release readiness report" }).click();
  let dialog = page.getByRole("dialog");
  const plain = page.waitForResponse((response) => response.url().includes("/reports/gate?") && response.request().method() === "GET");
  const downloaded = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download HTML" }).click();
  const without = await plain;
  expect(without.status()).toBe(200);
  expect(new URL(without.url()).searchParams.has("planId")).toBe(false);
  expect(await readDownload(await downloaded)).not.toContain("No decision recorded");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The plan chosen: planId is sent and the report holds the frozen record.
  await choice.click();
  await page.getByRole("option", { name: plan.name }).click();
  await expect(choice).toContainText(plan.name);
  await panel.getByRole("button", { name: "Export Release readiness report" }).click();
  dialog = page.getByRole("dialog");
  const chosen = page.waitForResponse((response) => response.url().includes("/reports/gate?") && response.request().method() === "GET");
  const chosenFile = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download HTML" }).click();
  const withPlan = await chosen;
  expect(withPlan.status()).toBe(200);
  expect(new URL(withPlan.url()).searchParams.get("planId")).toBe(plan.id);
  const html = await readDownload(await chosenFile);
  expect(html).toContain(plan.name);
  expect(html).toContain("Go despite a failed gate");
  expect(html).toContain("Reported with a failed gate on purpose");
});
