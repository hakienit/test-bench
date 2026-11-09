import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, chooseProject } from "./helpers";


test("AI workbench: proposals need acceptance; a code job goes through diff, verify, commit and push", async ({ page }) => {
  test.setTimeout(150_000);
  const repoPath = process.env.TB_GIT_SAMPLE!;
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const post = (path: string, data: object) => page.request.post("/api/v1" + path, { data, headers: { Origin: origin } }).then((r) => r.json());
  const project = await post("/projects", { name: "Checkout" });
  const repo = await post(`/projects/${project.id}/repositories`, { name: "shop", location: repoPath, defaultBranch: "main" });
  await post(`/projects/${project.id}/suites`, { name: "Unit", kind: "vitest", repositoryId: repo.id });

  // Providers and the AI switch.
  await page.goto("/#/ai/new");
  await chooseProject(page, "Checkout");
  await expect(page.getByRole("listitem").filter({ hasText: "Test script (write)" })).toContainText("Verified");
  await axe(page);

  // A text job: nothing is created until a person accepts.
  await page.getByRole("textbox", { name: "Idea or requirement" }).fill("The checkout shows the order total and refuses an empty cart.");
  await page.getByRole("button", { name: "Start agent" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Drafted cases · 2" })).toBeVisible();
  await expect(page.getByText("3 · Review GATE")).toBeVisible();
  await page.getByRole("button", { name: /CHK-02/ }).click();
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await axe(page);
  await page.getByRole("button", { name: "Create 1 accepted" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Created 1 case(s)" })).toBeVisible();
  await axe(page);

  // A code job: diff, then verification before commit, then push. Code jobs are off by default (TB-036): this test switches them on itself.
  const settings = await page.request.put("/api/v1/agent/settings", { data: { codeJobs: true }, headers: { Origin: origin } });
  expect(settings.status()).toBe(200);
  await page.goto("/#/ai/new");
  await page.getByRole("radio", { name: /Automate approved cases/ }).check();
  await page.locator("label", { has: page.getByRole("checkbox", { name: /CHK-01/ }) }).click();
  await page.getByRole("button", { name: "Start agent" }).click();
  await expect(page.getByRole("button", { name: "tests/checkout.test.mjs" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("CHK-01 checkout shows the total").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Commit" })).toBeDisabled();
  // The review gate: nothing runs until every hunk is approved.
  await expect(page.getByRole("button", { name: "Run tests" })).toBeDisabled();
  await axe(page);
  // Reject the hunk and send it back: the agent works again in the same worktree.
  await page.getByRole("button", { name: "Reject hunk" }).click();
  await page.getByRole("button", { name: "Send back with a note" }).click();
  const changes = page.getByRole("dialog", { name: "Request changes" });
  await expect(changes.getByRole("textbox", { name: "What should change?" })).toHaveValue(/I removed these hunks/);
  await changes.getByRole("button", { name: "Send to the agent" }).click();
  await expect(page.getByText("3 · Review code GATE")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "tests/checkout.test.mjs" })).toBeVisible();
  await expect(page.getByRole("log", { name: "Agent log" })).toContainText("changes-requested");
  await page.getByRole("button", { name: "Approve file" }).click();
  await page.getByRole("button", { name: "Run tests" }).click();
  await page.getByRole("button", { name: "I read the diff, run it" }).click();
  await expect(page.getByRole("link", { name: "Passed" })).toBeVisible({ timeout: 60_000 });
  const jobUrl = page.url();

  // Delivery settings are needed to commit.
  await page.goto(`/#projects/${project.id}`);
  await page.getByRole("tab", { name: "Repositories" }).click();
  await page.getByRole("button", { name: "Delivery" }).click();
  const delivery = page.getByRole("dialog", { name: "Delivery for shop" });
  await delivery.getByRole("textbox", { name: "Host URL" }).fill("https://gitlab.example.test");
  await delivery.getByRole("textbox", { name: "Project path" }).fill("shop/web");
  await delivery.getByRole("textbox", { name: "Secret holding the API token" }).fill("GITLAB_TOKEN");
  await delivery.getByRole("textbox", { name: "Commit author" }).fill("QA Bot <qa@example.test>");
  await expect(delivery.getByRole("textbox", { name: "Agent branch prefix" })).toHaveValue("test/ai-");
  await delivery.getByRole("button", { name: "Save" }).click();
  await expect(delivery).toBeHidden();

  await page.goto(jobUrl);
  await page.getByRole("button", { name: "Commit" }).click();
  await page.getByRole("dialog", { name: "Commit" }).getByRole("button", { name: "Commit" }).click();
  await expect(page.getByRole("button", { name: "Push", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Push", exact: true }).click();
  // A push spawns git several times; on a loaded machine it takes about 5 s, the default wait.
  await expect(page.getByRole("button", { name: "Open merge request" })).toBeVisible({ timeout: 30_000 });
  const branches = execFileSync("git", ["branch"], { cwd: join(repoPath, "..", "remote.git"), encoding: "utf8" });
  expect(branches).toMatch(/test\/ai-automate-approved-cases-/);
  await axe(page);
});

test("TB-036: with code jobs off the code scenarios are unavailable; the switch and its confirm turn them on", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const put = (data: object) => page.request.put("/api/v1/agent/settings", { data, headers: { Origin: origin } });
  const post = (path: string, data: object) => page.request.post("/api/v1" + path, { data, headers: { Origin: origin } }).then((r) => r.json());
  await post("/projects", { name: "Code gate" });
  expect((await put({ codeJobs: false })).status()).toBe(200);
  expect(((await (await page.request.get("/api/v1/agent/settings")).json()) as { codeJobs: boolean }).codeJobs).toBe(false);

  await page.goto("/#/ai/new");
  await chooseProject(page, "Code gate");
  const automate = page.getByRole("radio", { name: /Automate approved cases/ });
  const fix = page.getByRole("radio", { name: /Fix failing or flaky tests/ });
  await expect(automate).toBeDisabled({ timeout: 15_000 });
  await expect(fix).toBeDisabled();
  await expect(page.getByRole("radio", { name: /Write cases from a requirement/ })).toBeEnabled();
  await expect(page.locator("label", { has: automate })).toContainText("Unavailable. Code jobs are off. An admin can turn them on in AI settings.");
  const code = page.getByRole("switch", { name: "Allow AI code jobs" });
  await expect(code).not.toBeChecked();
  // The input is visually hidden under its track: click the label, as a person clicks the switch.
  const toggle = page.locator("label", { has: code });
  await axe(page);

  // Cancel in the confirm dialog changes nothing.
  await toggle.click();
  const confirm = page.getByRole("dialog", { name: "Allow AI code jobs?" });
  await expect(confirm).toContainText("known isolation risks");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  await expect(code).not.toBeChecked();
  await expect(automate).toBeDisabled();

  // Confirm turns it on.
  await toggle.click();
  await confirm.getByRole("button", { name: "Allow code jobs" }).click();
  await expect(confirm).toBeHidden();
  await expect(code).toBeChecked({ timeout: 15_000 });
  await expect(automate).toBeEnabled();
  await automate.check();
  await expect(page.getByRole("button", { name: "Start agent" })).toBeEnabled();
  await axe(page);

  // Switching off again with a code scenario chosen: Start is disabled and the reason shows.
  await toggle.click();
  await expect(code).not.toBeChecked({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Start agent" })).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: "Code jobs are off" })).toBeVisible();
  expect(((await (await page.request.get("/api/v1/agent/settings")).json()) as { codeJobs: boolean }).codeJobs).toBe(false);
});

test("TB-050: a drafted case shows the computed rules, can still be accepted, and is created from the job's keys with manual type and no automation link", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const post = (path: string, data: object) => page.request.post("/api/v1" + path, { data, headers: { Origin: origin } }).then((r) => r.json());
  const project = await post("/projects", { name: "Rules review" });
  await post(`/projects/${project.id}/requirements`, { key: "REQ-9", title: "Checkout total" });

  await page.goto("/#/ai/new");
  await chooseProject(page, "Rules review");
  await page.getByRole("textbox", { name: "Idea or requirement" }).fill("The checkout shows the order total and refuses an empty cart.");
  await page.getByRole("textbox", { name: "Requirement keys" }).fill("REQ-9");
  await page.getByRole("button", { name: "Start agent" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Drafted cases · 2" })).toBeVisible();

  // The first draft has every computed field; the requirement is the job's, not the draft's own key.
  const rules = page.getByRole("list", { name: "Case rules" });
  const rule = (id: number) => rules.getByRole("listitem").nth(id - 1);
  await expect(rules.getByRole("listitem")).toHaveCount(11);
  await expect(page.getByText("The order total matches the cart")).toBeVisible();
  await expect(page.getByText("Data: cart: 1 x blue mug")).toBeVisible();
  await expect(page.getByText("Requirements: REQ-9")).toBeVisible();
  for (const id of [1, 2, 4, 5, 7]) await expect(rule(id), `rule ${id} of CHK-01`).toContainText("Met");
  for (const id of [1, 2, 4, 5, 7]) await expect(rule(id), `rule ${id} of CHK-01`).not.toContainText("Not met");

  // The second is bare: its steps are complete, the rest is not. It can still be accepted.
  await page.getByRole("button", { name: /CHK-02/ }).click();
  await expect(rule(1)).toContainText("Not met");
  await expect(rule(2)).not.toContainText("Not met");
  await expect(rule(4)).toContainText("Not met");
  await expect(rule(5)).toContainText("Not met");
  await axe(page);
  const create = page.getByRole("button", { name: "Create 2 accepted" });
  await expect(create).toBeEnabled();
  await create.click();
  await expect(page.getByRole("status").filter({ hasText: "Created 2 case(s)" })).toBeVisible();

  const cases = (await (await page.request.get(`/api/v1/projects/${project.id}/cases`)).json()) as Array<Record<string, any>>;
  const first = cases.find((item) => item.key === "CHK-01")!;
  const bare = cases.find((item) => item.key === "CHK-02")!;
  // The draft also carried executionType "automated", an automation link and a key of its own: none of it applies.
  expect(first).toMatchObject({
    source: "ai",
    status: "ready",
    version: 1,
    executionType: "manual",
    automation: null,
    requirementKeys: ["REQ-9"],
    objective: "The order total matches the cart",
    testData: ["item: blue mug, price 12.00"],
    postconditions: ["The cart is emptied"],
  });
  expect(first.steps).toMatchObject([{ number: 1, action: "Open the checkout", expected: "The total shows 12.00", data: "cart: 1 x blue mug" }]);
  expect(bare).toMatchObject({ source: "ai", executionType: "manual", automation: null, requirementKeys: ["REQ-9"], objective: "", testData: [], postconditions: [] });
});
