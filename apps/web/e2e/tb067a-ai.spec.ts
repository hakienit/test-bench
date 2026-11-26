import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-067 slice a in a real browser (local mode). The e2e server has only script providers, no verified Claude Code, so the
// Generate page must say so, disable Start and send the person to the AI workbench; estimates still work and say that no
// cost estimate exists yet. The wording and the hosted variants are in src/pages/tb067a-ai.test.tsx; the API in
// apps/server/src/tb067a-ai.test.ts. Verify is not pressed here: it would unverify the script providers other specs use.

const MD = "# Sign in\n\nThe user signs in with a password.\n\n# Lockout\n\nThe account locks after five failed attempts.\n";

async function openGenerate(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const project = (await caller(page)("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  await page.goto("/#/documents");
  await expect(page.getByRole("heading", { level: 1, name: "Requirement documents", exact: true })).toBeVisible();
  const file = name.toLowerCase().replaceAll(" ", "-") + ".md";
  await page.getByLabel("Document to load", { exact: true }).setInputFiles({ name: file, mimeType: "application/octet-stream", buffer: Buffer.from(MD) });
  await expect(page.getByText("Preview: " + file)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByRole("status").filter({ hasText: `Loaded ${file}: 2 requirements created.` })).toBeVisible();
  await page.getByRole("link", { name: "Generate cases", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Generate cases" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose all" })).toBeVisible({ timeout: 30_000 });
}

test("AC2 AC3 AC16 AC7 AC13 AC80: no verified Claude Code: the notice links the AI workbench, Start is disabled, Estimate works with no cost estimate yet, and the workbench panel is AI providers", async ({ page }) => {
  test.setTimeout(120_000);
  await openGenerate(page, "AI start notice");

  const notice = page.getByRole("status").filter({ hasText: "Claude Code is not verified yet." });
  await expect(notice).toHaveText("Claude Code is not verified yet. Verify it in the AI workbench before you generate.");
  const start = page.getByRole("button", { name: "Start generating" });
  await expect(start).toBeDisabled();
  await expect(start).toHaveAccessibleDescription(/Claude Code is not verified yet/);

  // Estimate stays available, and with no finished generation says there is no cost estimate yet.
  await page.getByRole("button", { name: "Choose all" }).click();
  await page.getByRole("button", { name: "Estimate what will be sent" }).click();
  await expect(page.getByText("Estimated tokens (estimate)")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/^Cost estimate:/)).toHaveText("Cost estimate: not available yet. The generation stops at your budget of 2 USD.");
  await expect(start).toBeDisabled();
  await axe(page);

  // The link goes to the AI workbench, whose panel is AI providers.
  await notice.getByRole("link", { name: "AI workbench" }).click();
  await expect(page).toHaveURL(/#\/ai\/new$/);
  await expect(page.getByRole("heading", { level: 1, name: "AI workbench" })).toBeVisible();
  const panel = page.getByRole("complementary", { name: "AI providers" });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("AI providers", { exact: true })).toBeVisible();
  await expect(page.getByText("Agent CLIs on this computer")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Primary", exact: true }).getByRole("link", { name: "AI workbench" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Primary", exact: true }).getByRole("link", { name: "Feed idea" })).toHaveCount(0);

  // The (?) tips of a provider row open with their text.
  const row = panel.getByRole("listitem").filter({ hasText: "Test script (text)" });
  await expect(row).toContainText("Verified");
  await row.getByRole("button", { name: "Help: OS sandbox" }).click();
  await expect(page.getByRole("dialog", { name: "Help: OS sandbox" })).toHaveText("The operating system itself keeps the agent inside its folder.");
  await page.keyboard.press("Escape");
  await row.getByRole("button", { name: "Help: Verify" }).click();
  await expect(page.getByRole("dialog", { name: "Help: Verify" })).toContainText("Runs one short test call to check the agent cannot write outside its folder");
  await page.keyboard.press("Escape");
  await axe(page);
});
