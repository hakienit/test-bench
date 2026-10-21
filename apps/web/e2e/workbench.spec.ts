import { execFileSync } from "node:child_process";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { chooseProject } from "./helpers";

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target).join(", "))).toEqual([]);
}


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
  await expect(page.getByText("3 · Review ◉ GATE")).toBeVisible();
  await page.getByRole("button", { name: /CHK-02/ }).click();
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await axe(page);
  await page.getByRole("button", { name: "Create 1 accepted" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Created 1 case(s)" })).toBeVisible();
  await axe(page);

  // A code job: diff, then verification before commit, then push.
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
  await expect(page.getByText("3 · Review code ◉ GATE")).toBeVisible({ timeout: 30_000 });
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
  await expect(page.getByRole("button", { name: "Open merge request" })).toBeVisible();
  const branches = execFileSync("git", ["branch"], { cwd: join(repoPath, "..", "remote.git"), encoding: "utf8" });
  expect(branches).toMatch(/test\/ai-automate-approved-cases-/);
  await axe(page);
});
