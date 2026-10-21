import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";

const CANARY = "canary-e2e-9d2f-do-not-leak";

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target).join(", "))).toEqual([]);
}

test("without the sign-in link the API refuses and the page says how to sign in", async ({ page }) => {
  await page.goto("/#/projects");
  await expect(page.getByRole("alert")).toContainText("Open the link printed by test-bench start");
});

test("configure a project end to end; the secret value never comes back", async ({ page }) => {
  const responses: string[] = [];
  page.on("response", async (response) => {
    if (response.url().includes("/api/")) responses.push(await response.text().catch(() => ""));
  });

  await page.goto("/?token=" + TOKEN);
  await page.goto("/#projects");
  await expect(page.getByRole("heading", { level: 1, name: "Projects" })).toBeVisible();
  await axe(page);

  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Shop");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Shop" })).toBeVisible();

  // Environment: credentials in the URL are refused with a field message.
  await page.getByRole("button", { name: "Add environment" }).click();
  const dialog = page.getByRole("dialog", { name: "Add environment" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("staging");
  await dialog.getByRole("textbox", { name: "Base URL" }).fill("https://user:pw@staging.example.test");
  await dialog.getByRole("button", { name: "Add environment" }).click();
  await expect(dialog.getByText("Remove the user name and password")).toBeVisible();
  await dialog.getByRole("textbox", { name: "Base URL" }).fill("https://staging.example.test");
  await dialog.getByRole("button", { name: "Add environment" }).click();
  await expect(page.getByRole("rowheader", { name: "staging" })).toBeVisible();
  await axe(page);

  await page.getByRole("tab", { name: "Repositories" }).click();
  await page.getByRole("button", { name: "Add repository" }).click();
  const repo = page.getByRole("dialog", { name: "Add repository" });
  await repo.getByRole("textbox", { name: "Name" }).fill("web");
  await repo.getByRole("textbox", { name: "Location" }).fill("git@gitlab.example.test:team/web.git");
  await repo.getByRole("button", { name: "Add repository" }).click();
  await expect(page.getByRole("rowheader", { name: "web" })).toBeVisible();

  await page.getByRole("tab", { name: "Secrets" }).click();
  await page.getByRole("button", { name: "Add secret" }).click();
  const secret = page.getByRole("dialog", { name: "Add secret" });
  await secret.getByRole("textbox", { name: "Name" }).fill("API_TOKEN");
  await expect(secret.getByLabel("Value")).toHaveAttribute("type", "password");
  await secret.getByLabel("Value").fill(CANARY);
  await secret.getByRole("button", { name: "Save secret" }).click();
  await expect(page.getByRole("rowheader", { name: "API_TOKEN" })).toBeVisible();
  await expect(page.getByRole("row", { name: /API_TOKEN/ })).toContainText("All environments");
  await axe(page);

  await page.getByRole("button", { name: "Replace" }).click();
  const replace = page.getByRole("dialog", { name: "Replace API_TOKEN" });
  await replace.getByLabel("Value").fill(CANARY + "-2");
  await replace.getByRole("button", { name: "Replace value" }).click();
  await expect(page.getByRole("row", { name: /API_TOKEN/ }).getByRole("gridcell").nth(2)).toHaveText("2");

  await page.goto("/#settings");
  await expect(page.getByRole("gridcell", { name: "secret.rotate" })).toBeVisible();
  await axe(page);

  expect(await page.content()).not.toContain(CANARY);
  for (const body of responses) expect(body).not.toContain(CANARY);
});

test("dark theme and narrow screens stay accessible", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.addInitScript(() => localStorage.setItem("test-bench-theme", "dark"));
  await page.goto("/?token=" + TOKEN);
  await page.goto("/#projects");
  await expect(page.getByRole("heading", { level: 1, name: "Projects" })).toBeVisible();
  await axe(page);
});
