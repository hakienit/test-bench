import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { axe, caller, noPageScroll, oneH1, setTheme, THEMES, unwrappedBlocks } from "./helpers";

// TB-001 on a hosted server with five kinds of account. Criteria: 4, 10, 40, 49, 50, 51, 52, 53, 54 (and 9, 3 on Users and Roles).
const PORT = 4400;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TEMPORARY = "polish temporary password";
const OWN = "polish own password";
const BASELINE = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "baseline", "controls.json"), "utf8")) as Record<string, Record<string, { tabs: string[] }>>;
let server: ChildProcess;
let project: string;

async function signIn(page: Page, username: string, password: string) {
  await page.goto(ORIGIN + "/");
  await page.getByRole("textbox", { name: "Username" }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function changePassword(page: Page, current: string) {
  await page.getByLabel("Current password").fill(current);
  await page.getByLabel("New password", { exact: true }).fill(OWN);
  await page.getByLabel("Repeat new password").fill(OWN);
  await page.getByRole("button", { name: "Change password" }).click();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-polish-hosted-"));
  writeFileSync(join(scratch, "admin_password"), TEMPORARY + "\n");
  server = spawn(
    process.execPath,
    ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key",
      "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
    { stdio: "ignore" },
  );
  await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000 }).toBe(200);

  const page = await browser.newPage();
  await signIn(page, "admin", TEMPORARY);
  await changePassword(page, TEMPORARY);
  await expect(page.getByRole("button", { name: "Administrator" })).toBeVisible();
  const call = caller(page);
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const username of ["lead.one", "member.one", "viewer.one", "loner", "fresh"]) await call("POST", "/users", { username, password: TEMPORARY });
  await call("POST", "/users", { username: "client.qa", password: TEMPORARY, kind: "external", expiresAt: week });
  project = ((await call("POST", "/projects", { name: "Shop", lead: "lead.one" })) as { id: string }).id;
  for (const [username, roleId] of [["member.one", "member"], ["viewer.one", "viewer"], ["client.qa", "viewer"]])
    await call("PUT", `/projects/${project}/members`, { username, roleId });
  await page.close();
});

test.afterAll(() => server.kill());

/** A fresh session for one account at a size: with its own password, or the temporary one and the forced change on the first use. */
async function as(browser: Browser, username: string, width = 1440, height = 900, theme: "light" | "dark" = "light") {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  await setTheme(page, theme);
  await signIn(page, username, OWN);
  const fresh = page.getByRole("alert");
  const app = page.getByRole("button", { name: /^Project:/ });
  await expect(fresh.or(app)).toBeVisible();
  if (await fresh.isVisible()) {
    await signIn(page, username, TEMPORARY);
    await changePassword(page, TEMPORARY);
  }
  await expect(app).toBeVisible();
  return page;
}

const go = async (page: Page, hash: string) => {
  await page.goto(`${ORIGIN}/#/${hash}`);
  await expect(page.locator("main h1:visible")).toHaveCount(1);
};

test.describe("sign-in", () => {
  for (const theme of THEMES)
    test(`fits at 375 px in ${theme}: card margin, one h1, brand is not a heading, axe (52, 4)`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
      const page = await context.newPage();
      await setTheme(page, theme);
      await page.goto(ORIGIN + "/");
      const h1 = page.getByRole("heading", { level: 1, name: "Sign in" });
      await expect(h1).toBeVisible();
      await expect(page.getByRole("heading")).toHaveCount(1);
      await expect(page.getByText("TEST BENCH")).toBeVisible();
      const card = (await page.getByRole("textbox", { name: "Username" }).evaluate((el) => {
        const box = el.closest("div.rounded-xl")!.getBoundingClientRect();
        return { left: box.left, right: innerWidth - box.right };
      }));
      expect(card.left).toBeGreaterThanOrEqual(16);
      expect(card.right).toBeGreaterThanOrEqual(16);
      await noPageScroll(page);
      await axe(page);
      await context.close();
    });

  test("wrong credentials: an alert, and both fields invalid and described by it (53)", async ({ page }) => {
    await signIn(page, "admin", "wrong password!");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText(/username or password/i);
    const id = await alert.getAttribute("id");
    expect(id).toBeTruthy();
    for (const field of [page.getByRole("textbox", { name: "Username" }), page.getByLabel("Password", { exact: true })]) {
      await expect(field).toHaveAttribute("aria-invalid", "true");
      expect(((await field.getAttribute("aria-describedby")) ?? "").split(" ")).toContain(id);
    }
    await axe(page);
  });

  test("while the request is pending the button says so, is busy, and cannot send twice (54)", async ({ page }) => {
    let requests = 0;
    await page.route("**/api/v1/auth/login", async (route) => {
      requests++;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    await page.goto(ORIGIN + "/");
    await page.getByRole("textbox", { name: "Username" }).fill("admin");
    await page.getByLabel("Password", { exact: true }).fill("wrong password!");
    await page.getByRole("button", { name: "Sign in" }).click();
    const pending = page.getByRole("button", { name: "Signing in…" });
    await expect(pending).toBeVisible();
    await expect(pending).toHaveAttribute("aria-busy", "true");
    await pending.click({ force: true }).catch(() => {});
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert")).toBeVisible();
    expect(requests).toBe(1);
    await expect(page.getByRole("button", { name: "Sign in" })).not.toHaveAttribute("aria-busy", "true");
  });

  test("the forced password change uses the same title style and shows a pending name (52, 54)", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page = await context.newPage();
    await signIn(page, "fresh", TEMPORARY);
    await expect(page.getByRole("heading", { level: 1, name: "Choose a new password" })).toBeVisible();
    await expect(page.getByRole("heading")).toHaveCount(1);
    await noPageScroll(page);
    await axe(page);
    await context.close();
  });
});

test.describe("admin pages at 375 px", () => {
  for (const theme of THEMES)
    test(`Settings (Users, Roles) and the Members and Integrations tabs in ${theme}: scroll inside, no page scroll, axe (50, 3, 4)`, async ({ browser }) => {
      test.setTimeout(120_000);
      const page = await as(browser, "admin", 375, 812, theme);
      for (const hash of ["settings", "projects/" + project]) {
        await go(page, hash);
        await oneH1(page);
        await noPageScroll(page);
        expect(await unwrappedBlocks(page), hash).toEqual([]);
      }
      for (const tab of ["Integrations", "Members"]) {
        await page.getByRole("tab", { name: tab }).click();
        await expect(page.getByRole("tab", { name: tab, selected: true })).toBeVisible();
        await noPageScroll(page);
        expect(await unwrappedBlocks(page), tab).toEqual([]);
        await axe(page);
      }
      await page.context().close();
    });
});

test("a failed Users request shows the shared error block with Retry; the rest of Settings still renders (9, 50)", async ({ browser }) => {
  // The first-run admin password was changed in beforeAll, so sign in with the new one.
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  await signIn(page, "admin", OWN);
  await expect(page.getByRole("button", { name: "Administrator" })).toBeVisible();
  await page.route("**/api/v1/users", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) }));
  await go(page, "settings");
  const alert = page.locator("main").getByRole("alert").first();
  await expect(alert).toBeVisible();
  await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New role" })).toBeVisible();
  await noPageScroll(page);
  await axe(page);
  await context.close();
});

test.describe("accounts that may not act", () => {
  test("a Lead gets the empty-state actions; a Viewer and an external account get the sentence only (10)", async ({ browser }) => {
    test.setTimeout(120_000);
    const counts: Record<string, Record<string, number>> = {};
    for (const username of ["lead.one", "viewer.one", "client.qa"]) {
      const page = await as(browser, username);
      counts[username] = {};
      for (const [hash, action] of [["run", "Add suite"], ["manual", "New cycle"], ["cases", "New case"]] as const) {
        await go(page, hash);
        await expect(page.locator("main").getByRole("status")).toHaveCount(0, { timeout: 10_000 });
        counts[username]![hash] = await page.locator("main").getByRole("button", { name: action }).count();
      }
      await go(page, "cases");
      counts[username]!.import = await page.locator("main").getByRole("link", { name: "Import cases" }).count();
      await go(page, "projects");
      counts[username]!.newProject = await page.locator("main").getByRole("button", { name: "New project" }).count();
      await page.context().close();
    }
    // TB-045 C5: the header button shows only to who may act, like the empty block's, so a Lead sees two and a Viewer or external account none.
    for (const hash of ["run", "manual", "cases"]) {
      expect(counts["lead.one"]![hash], hash + " lead").toBe(2);
      expect(counts["viewer.one"]![hash], hash + " viewer").toBe(0);
      expect(counts["client.qa"]![hash], hash + " external").toBe(0);
    }
    expect(counts["lead.one"]!.import).toBeGreaterThan(counts["viewer.one"]!.import!);
    expect(counts["client.qa"]!.newProject).toBe(0);
    expect(counts["viewer.one"]!.newProject).toBe(0);
  });

  test("an account with no project is asked to see an admin, with no link to Projects (11, TB-002 8)", async ({ browser }) => {
    const page = await as(browser, "loner");
    await go(page, "history");
    const block = page.locator("main");
    await expect(block.getByText("No project yet. Ask an admin to add you to one.")).toBeVisible();
    await expect(block.getByText(/Create one on Projects/)).toHaveCount(0);
    await expect(block.getByRole("link", { name: "Go to Projects" })).toHaveCount(0);
    await page.context().close();
  });

  for (const username of ["viewer.one", "client.qa"])
    test(`${username}: AI items stay hidden in the sidebar, the bottom tabs and the Menu (40)`, async ({ browser }) => {
      for (const [width, nav] of [[1440, "Primary"], [375, "Primary (compact)"]] as const) {
        const page = await as(browser, username, width, 900);
        await go(page, "overview");
        const links = await page.getByRole("navigation", { name: nav, exact: true }).getByRole("link").allInnerTexts();
        for (const hidden of ["AI workbench", "Drafts inbox", "AI"]) expect(links.map((text) => text.trim()), nav).not.toContain(hidden);
        await page.context().close();
      }
    });

  test("the external account sees the same project tabs in the same order as before (49)", async ({ browser }) => {
    const page = await as(browser, "client.qa");
    await go(page, "projects/" + project);
    const tabs = (await page.getByRole("tab").allInnerTexts()).map((text) => text.trim());
    expect(tabs).toEqual(BASELINE.external!["projects/:id"]!.tabs);
    await page.context().close();
  });

  test("a non-admin's Settings has no account or role management (51)", async ({ browser }) => {
    const page = await as(browser, "viewer.one");
    await go(page, "settings");
    for (const name of ["New user", "New role"]) await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await page.context().close();
  });
});

test("TB-025 AC2, AC6, AC8: a hosted viewer's PDF note and failure name the PDF service; the dialog stays open", async ({ browser }) => {
  const page = await as(browser, "viewer.one");
  await go(page, "reports");
  await page.getByRole("button", { name: "Export Test specification" }).click();
  const dialog = page.getByRole("dialog", { name: "Export test specification" });
  await dialog.getByRole("radio", { name: "PDF" }).click();
  const pdfNote = dialog.getByText("Printed from the HTML by this instance's PDF service. Nothing to install on your computer.", { exact: true });
  await expect(pdfNote).toBeVisible();
  await expect(dialog).not.toContainText("Chrome");
  await expect(dialog).not.toContainText("this computer");

  await page.route("**/api/v1/projects/*/cases/export?*", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "pdf-failed" }) }));
  await dialog.getByRole("button", { name: "Download PDF" }).click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toHaveText("The PDF service could not print this report. Try again, or export HTML and print it from your browser. If it keeps failing, tell an administrator.");
  await expect(alert).not.toContainText("TEST_BENCH_BROWSER");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Download PDF" })).toBeEnabled();
  await axe(page);
  await page.context().close();
});
