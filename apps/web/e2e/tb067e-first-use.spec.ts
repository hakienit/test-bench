import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller, setProject } from "./helpers";

// TB-067 slice e in a real browser (local mode): criteria 73 (Settings in view at 1366x768), 77 and 78 (the manual runner
// keeps its step and the typed note across a save), 85 (Page not found) and 86 (F-29: the Generate page does not shift).
// Criterion 89 is the first test of projects.spec.ts (a visit with no sign-in link, no cookie). The words, the search and the
// CLI are in src/pages/tb067e-words.test.tsx, apps/server/src/tb067e-search.test.ts and packages/cli/src/tb067e-cli.test.ts.
// Every test makes its own project, cases and cycle.

const unique = () => Math.random().toString(36).slice(2, 7);

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name: name + " " + unique() })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, P: `/projects/${project.id}` };
}

test("AC73: at 1366x768 the Settings link is in view with no sidebar scroll, on several pages", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const { call, P } = await start(page, "Sidebar");
  await call("POST", P + "/cases", { key: "SB01", title: "Sidebar case", steps: [{ action: "Open", expected: "Opens" }] });
  for (const hash of ["overview", "run", "cases", "ai/new", "projects", "settings"]) {
    await page.goto("/#/" + hash);
    const nav = page.getByRole("navigation", { name: "Primary", exact: true });
    const settings = nav.getByRole("link", { name: "Settings", exact: true });
    await expect(settings, hash).toBeVisible();
    await expect(settings, hash).toBeInViewport({ ratio: 1 });
    const where = await nav.evaluate((element) => {
      const link = [...element.querySelectorAll("a")].find((item) => item.textContent?.trim() === "Settings")!.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      const scrolled = [element, ...element.querySelectorAll("*")].some((child) => child.scrollTop > 0);
      return { bottom: link.bottom, navBottom: box.bottom, scrolled };
    });
    expect(where.scrolled, hash + ": nothing in the sidebar was scrolled").toBe(false);
    expect(where.bottom, hash + ": Settings ends inside the sidebar").toBeLessThanOrEqual(where.navBottom);
    expect(where.bottom, hash + ": Settings ends inside the window").toBeLessThanOrEqual(768);
  }
});

test("AC85: an unknown first part shows Page not found with a Go to Overview link; known routes are unchanged", async ({ page }) => {
  await start(page, "Not found");
  await page.goto("/#/live");
  await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toHaveCount(0);
  await page.getByRole("link", { name: "Go to Overview" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  expect(page.url()).toContain("#/overview");
  for (const [hash, heading] of [["", "Overview"], ["overview", "Overview"], ["runs", "Live runs"], ["history", "Run history"], ["settings", "Settings"]] as const) {
    await page.goto("/#/" + hash);
    await expect(page.getByRole("heading", { level: 1, name: heading, exact: true }), hash || "(empty)").toBeVisible();
    await expect(page.getByRole("heading", { name: "Page not found" })).toHaveCount(0);
  }
});

// ---------------------------------------------------------------- 77, 78 the manual runner

async function seedCycle(page: Page, name: string, cases: Array<[string, number]>) {
  const { call, P } = await start(page, name);
  for (const [key, count] of cases)
    await call("POST", P + "/cases", { key, title: `Case ${key}`, status: "ready", steps: Array.from({ length: count }, (_, at) => ({ action: `${key} action ${at + 1}`, expected: `${key} expect ${at + 1}` })) });
  const cycle = (await call("POST", P + "/cycles", { name, filter: {} })) as { id: string };
  await page.goto("/#/manual/" + cycle.id);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect(page.getByRole("region", { name: "Case " + cases[0]![0] })).toBeVisible();
  return { call, cycle: cycle.id };
}
const mark = (page: Page, step: number, label: "P" | "F") => page.getByRole("radiogroup", { name: `Status, step ${step}` }).getByRole("radio", { name: label, exact: true });
const note = (page: Page) => page.getByRole("textbox", { name: "Note", exact: true });
const row = (page: Page, key: string) => page.getByRole("list", { name: "Cases in this cycle" }).getByRole("button", { name: new RegExp(key) });

test("AC77: a case whose step 2 failed and was saved with Esc shows step 2 as the current step and the evidence switch reads Step 2", async ({ page }) => {
  const { call, cycle } = await seedCycle(page, "Keep step", [["KS01", 2]]);
  await page.keyboard.press("p");
  await expect(mark(page, 1, "P")).toBeChecked();
  await page.keyboard.press("f");
  await expect(page.getByRole("textbox", { name: "Actual result, step 2" })).toBeFocused();
  await page.keyboard.type("the page stayed blank");
  await page.keyboard.press("Escape");
  // The case was saved (the only case, so the runner stays on it).
  await expect.poll(async () => ((await call("GET", `/cycles/${cycle}`)) as { items: Array<{ status: string }> }).items[0]!.status, { timeout: 10_000, message: "KS01 saved as failed" }).toBe("failed");
  await expect(row(page, "KS01")).toContainText("fail");
  const evidence = page.getByRole("region", { name: "Case KS01" }).locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Evidence" }) });
  await expect(evidence.getByRole("radio", { name: "Step 2" }), "the current step is step 2").toBeChecked();
  await expect(evidence.getByRole("radio", { name: "Step 1" })).toHaveCount(0);
});

test("AC78: a Note typed while the save is in flight is still in the box, and still unsaved, once the save returns", async ({ page }) => {
  const { call, cycle } = await seedCycle(page, "Keep note", [["KN01", 2]]);
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route(/\/api\/v1\/cycles\/[^/]+\/results$/, async (route) => {
    await held;
    await route.continue();
  });
  try {
    await page.keyboard.press("p");
    await page.keyboard.press("f");
    await expect(page.getByRole("textbox", { name: "Actual result, step 2" })).toBeFocused();
    await page.keyboard.type("broken");
    const saving = page.waitForRequest((request) => request.method() === "POST" && /\/results$/.test(request.url()));
    await page.keyboard.press("Escape");
    await saving; // the save is on its way and held
    await note(page).fill("typed during the save");
  } finally {
    release();
  }
  await expect.poll(async () => ((await call("GET", `/cycles/${cycle}`)) as { items: Array<{ status: string }> }).items[0]!.status, { timeout: 10_000, message: "KN01 saved as failed" }).toBe("failed");
  await expect(row(page, "KN01")).toContainText("fail");
  await expect(note(page)).toHaveValue("typed during the save");
  await expect(row(page, "KN01"), "the note is not saved yet").toContainText("unsaved");
  const item = ((await call("GET", `/cycles/${cycle}`)) as { items: Array<{ note: string }> }).items[0]!;
  expect(item.note, "the server holds the older note, not the one typed during the save").not.toBe("typed during the save");
});

// ---------------------------------------------------------------- 86 F-29

const VERIFIED_CLAUDE = { id: "claude-text", label: "Claude Code, no tools", agent: "claude", capability: "text", isolation: "tool", available: true, version: "2.1.0", verified: true, detail: "" };
const MD = "# Sign in\n\nThe user signs in with a password.\n\n# Lockout\n\nThe account locks after five failed attempts.\n";

test("AC86 (F-29): at 1366x768 a refused start puts a red message on the Generate page and the page does not shift", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1366, height: 768 });
  // Start is disabled with no verified provider now, so the provider list says one is verified; the server still refuses the start.
  await page.route("**/api/v1/agent/providers", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [VERIFIED_CLAUDE] }) : route.continue()));
  const { call, P } = await start(page, "Shift");
  await page.goto("/#/documents");
  await expect(page.getByRole("heading", { level: 1, name: "Requirement documents", exact: true })).toBeVisible();
  await page.getByLabel("Document to load", { exact: true }).setInputFiles({ name: "shift.md", mimeType: "application/octet-stream", buffer: Buffer.from(MD) });
  await expect(page.getByText("Preview: shift.md")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Loaded shift.md: 2 requirements created." })).toBeVisible();
  await page.getByRole("link", { name: "Generate cases", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Generate cases" })).toBeVisible();
  await page.getByRole("button", { name: "Choose all" }).click({ timeout: 30_000 });
  await page.getByText("I confirm the text goes to Claude", { exact: true }).click();
  const startButton = page.getByRole("button", { name: "Start generating" });
  await expect(startButton).toBeEnabled();
  // The page scroller is main#main, not the document. The earlier clicks scrolled it into view and the browser delivers that scroll
  // event a frame later: let three frames pass so only the events of the refused start are counted (TB-090).
  await page.evaluate(() => new Promise<void>((resolve) => {
    let frames = 3;
    const tick = () => (--frames ? requestAnimationFrame(tick) : resolve());
    requestAnimationFrame(tick);
  }));
  const mainTop = () => page.evaluate(() => document.querySelector("main")!.scrollTop);
  const mainTopBefore = await mainTop();
  // Count every scroll event of the document and of any element from now on.
  await page.evaluate(() => {
    (window as unknown as { __scrolls: number }).__scrolls = 0;
    addEventListener("scroll", () => (window as unknown as { __scrolls: number }).__scrolls++, true);
  });
  await startButton.click();
  await expect(page.getByRole("alert")).toContainText("Claude Code is not verified yet.");
  const after = await page.evaluate(() => ({
    scrollY: window.scrollY,
    root: document.scrollingElement!.scrollTop,
    top: document.querySelector("header")!.getBoundingClientRect().y,
    scrolls: (window as unknown as { __scrolls: number }).__scrolls,
    overflow: document.documentElement.scrollHeight - innerHeight,
  }));
  expect({ scrollY: after.scrollY, root: after.root, top: after.top }, "the document did not scroll and the top bar kept y = 0").toEqual({ scrollY: 0, root: 0, top: 0 });
  expect(await mainTop(), "the page scroller kept its position").toBe(mainTopBefore);
  expect(after.scrolls, "no scroll event fired").toBe(0);
  expect(await call("GET", P + "/jobs"), "a refused start leaves no job").toEqual([]);
});
