import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import {
  axe,
  caller,
  focusWalk,
  headerActionHeights,
  noPageScroll,
  oneH1,
  primaries,
  routes,
  seedProject,
  setProject,
  setTheme,
  targets,
  THEMES,
  titleFocused,
  unwrappedBlocks,
  VIEWPORTS,
  type Fixture,
} from "./helpers";

// TB-001 polish sweep on the shared local server: a project "Polish" with data, every route at three widths in
// both themes. The app opens on Settings, so every route in a test is reached by a hash change.
// Criteria: 1, 2, 3, 4, 13, 14, 15, 17, 18, 20, 21, 24, 26, 28, 30, 31, 34, 35, 36, 37, 39 (no scroll), 41, 42, 44, 45, 47, 50.
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");

let fx: Fixture;
let job: string;
let origin: string;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  await page.goto("/?token=" + TOKEN);
  await page.goto("/");
  origin = new URL(page.url()).origin;
  const call = caller(page);
  fx = await seedProject(call, origin, "Polish " + Math.random().toString(36).slice(2, 6), SAMPLE);
  job = ((await call("POST", `/projects/${fx.project}/jobs`, {
    scenario: "cases-from-requirements",
    title: "Checkout cases",
    budgetUsd: 2,
    requirement: "The checkout shows the order total and refuses an empty cart.",
    requirementKeys: [],
  })) as { id: string }).id;
  await expect.poll(async () => ((await call("GET", "/jobs/" + job)) as { status: string }).status, { timeout: 30_000 }).toBe("review");
  await page.close();
});

/** Opens the app on the Polish project at a size and theme, ready for hash navigation. */
async function open(page: Page, width: number, height: number, theme: "light" | "dark", id = fx.project) {
  await page.setViewportSize({ width, height });
  await setTheme(page, theme);
  await setProject(page, id);
  await page.goto("/?token=" + TOKEN);
  await page.goto("/#/settings");
  await expect(page.getByRole("button", { name: /^Project:/ })).toBeVisible();
}

/** A hash navigation inside the loaded app; waits for the page's own loading indicator to go. */
async function go(page: Page, hash: string) {
  await page.evaluate((value) => (location.hash = "/" + value), hash);
  await expect(page.locator("main h1:visible")).toHaveCount(1);
  // A status with text is a loading state still showing; an empty one is a live region kept mounted for later announcements
  // (TB-082: the Load test panel's import message on the run page).
  await expect(page.locator("main").getByRole("status").filter({ hasText: /\S/ })).toHaveCount(0, { timeout: 15_000 });
}

const STATIC_TITLES = ["overview", "run", "runs", "manual", "cases", "import", "ai/new", "ai/drafts", "history", "reports", "projects", "settings"];

for (const vp of VIEWPORTS)
  for (const theme of THEMES)
    test(`every route at ${vp.name} px, ${theme}: one title, no page scroll, scrolling blocks reachable, one primary, 32 px header actions, axe`, async ({ page }) => {
      test.setTimeout(240_000);
      await open(page, vp.width, vp.height, theme);
      const problems: string[] = [];
      for (const [name, hash] of [...routes(fx), ["AI job", "ai/jobs/" + job] as [string, string]]) {
        await go(page, hash);
        await oneH1(page);
        if (STATIC_TITLES.includes(hash)) await titleFocused(page);
        await noPageScroll(page);
        const unwrapped = await unwrappedBlocks(page);
        if (unwrapped.length) problems.push(`${name}: not in a focusable scroll region: ${unwrapped.join(", ")}`);
        const prim = await primaries(page);
        if (prim.length > 1) problems.push(`${name}: ${prim.length} primary controls: ${prim.join(" | ")}`);
        const heights = await headerActionHeights(page);
        if (heights.some((h) => h !== 32)) problems.push(`${name}: header action heights ${heights.join(",")}`);
        if (vp.width === 375) {
          const small = await targets(page);
          if (small.length) problems.push(`${name}: targets too small: ${small.join("; ")}`);
        }
        if (vp.width !== 768) {
          try {
            await axe(page);
          } catch (error) {
            problems.push(`${name}: axe ${String((error as Error).message).split("\n").slice(0, 6).join(" ")}`);
          }
        }
      }
      expect(problems).toEqual([]);
    });

for (const vp of [VIEWPORTS[0], VIEWPORTS[2]])
  for (const theme of THEMES)
    test(`keyboard walk at ${vp.name} px, ${theme}: every stop is on screen with a focus ring`, async ({ page }) => {
      test.setTimeout(240_000);
      await open(page, vp.width, vp.height, theme);
      const problems: string[] = [];
      for (const hash of ["overview", "run", "runs", "cases", "history", "reports", "projects/" + fx.project, "settings"]) {
        await go(page, hash);
        // Start from the title, as a user does after navigating.
        await page.locator("main h1").focus();
        problems.push(...(await focusWalk(page)).map((p) => hash + ": " + p));
      }
      expect(problems).toEqual([]);
    });

test("Overview shows 2, 3 and 6 suite cards per row and truncates long names", async ({ page }) => {
  for (const [width, perRow] of [[375, 2], [768, 3], [1440, 6]] as const) {
    await open(page, width, 900, "light");
    await go(page, "overview");
    const rows = await page.getByRole("list", { name: "Last finished run per suite" }).locator("> li").evaluateAll((items) => {
      const top = items[0]?.getBoundingClientRect().top;
      return { total: items.length, first: items.filter((item) => item.getBoundingClientRect().top === top).length, widest: Math.max(...items.map((item) => item.scrollWidth - item.clientWidth)) };
    });
    expect(rows.total, "six suites and the Manual QC card").toBe(7);
    expect(rows.first, `cards per row at ${width}`).toBe(perRow);
    expect(rows.widest, "card content stays inside its card").toBeLessThanOrEqual(0);
    await noPageScroll(page);
  }
});

test("shell at 375: top bar fits, one primary navigation at each width, Menu dialog returns focus", async ({ page }) => {
  const long = "A very long project name that has to truncate in the top bar";
  const call = caller(page);
  await page.goto("/?token=" + TOKEN);
  await page.goto("/");
  const created = (await call("POST", "/projects", { name: long })) as { id: string };

  await open(page, 375, 812, "light", created.id);
  const bar = page.locator("header");
  for (const name of ["Menu", "Search", /^Use (dark|light) theme$/, /^Project:/]) {
    const box = await bar.getByRole("button", { name }).boundingBox();
    expect(box, String(name)).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, String(name) + " inside the bar").toBeLessThanOrEqual(375);
  }
  const switcher = bar.getByRole("button", { name: /^Project:/ });
  expect((await switcher.boundingBox())!.width, "long name is cut").toBeLessThanOrEqual(200);
  expect(await switcher.locator("span").first().evaluate((span) => span.scrollWidth > span.clientWidth)).toBe(true);
  await noPageScroll(page);

  // Menu items at least 44 px on phones: the project menu and the Menu dialog.
  await switcher.click();
  expect(await targets(page)).toEqual([]);
  await page.keyboard.press("Escape");
  for (const trigger of [bar.getByRole("button", { name: "Menu" }), page.getByRole("navigation", { name: "Primary (compact)" }).getByRole("button", { name: "More" })]) {
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Menu" });
    await expect(dialog).toBeVisible();
    expect(await targets(page)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  }

  // Exactly one primary navigation at every width: bottom tabs below 1024, the sidebar from 1024.
  for (const [width, label] of [[375, "Primary (compact)"], [768, "Primary (compact)"], [1440, "Primary"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator('nav[aria-label^="Primary"]:visible')).toHaveCount(1);
    await expect(page.getByRole("navigation", { name: label, exact: true })).toBeVisible();
  }
});

test("a live run at 375: the run bar fits and stays reachable; Live runs rows wrap", async ({ page }) => {
  test.setTimeout(180_000);
  const call = caller(page);
  await page.goto("/?token=" + TOKEN);
  await page.goto("/");
  const suite = (await call("POST", `/projects/${fx.project}/suites`, { name: "Slow UI", kind: "playwright", repositoryId: ((await call("GET", `/projects/${fx.project}/repositories`)) as Array<{ id: string }>)[0]!.id })) as { id: string };
  const runs = [(await call("POST", `/suites/${suite.id}/runs`, {})) as { id: string }, (await call("POST", `/suites/${suite.id}/runs`, {})) as { id: string }];
  try {
    await open(page, 375, 812, "light");
    const bar = page.getByRole("region", { name: "Run in progress" });
    await expect(bar).toBeVisible({ timeout: 30_000 });
    await noPageScroll(page);
    const box = (await bar.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    for (const control of [bar.getByRole("button", { name: "Cancel" }), bar.getByRole("link", { name: /Open run/ })]) {
      await expect(control).toBeVisible();
      const at = (await control.boundingBox())!;
      expect(at.x + at.width, "inside the screen").toBeLessThanOrEqual(375);
    }
    // The last row of the page is not hidden behind the bar.
    await go(page, "overview");
    const main = (await page.locator("main").boundingBox())!;
    expect(main.y + main.height).toBeLessThanOrEqual(box.y + 1);
    expect(await targets(page)).toEqual([]);

    await go(page, "runs");
    await noPageScroll(page);
    for (const name of ["Cancel", "Remove from queue"]) {
      const control = page.locator("main").getByRole("button", { name }).first();
      await expect(control, name).toBeVisible();
      const at = (await control.boundingBox())!;
      expect(at.x + at.width, name + " inside the screen").toBeLessThanOrEqual(375);
    }
    expect(await unwrappedBlocks(page)).toEqual([]);
    await axe(page);
  } finally {
    for (const run of runs.reverse()) await call("POST", `/runs/${run.id}/cancel`, {}).catch(() => {});
  }
});

test("Cases at 375: header actions wrap, New case is on the first screen, filters fit", async ({ page }) => {
  await open(page, 375, 812, "light");
  await go(page, "cases");
  const newCase = page.locator("main").getByRole("button", { name: "New case" }).first();
  const at = (await newCase.boundingBox())!;
  expect(at.y + at.height, "New case inside the first screen").toBeLessThanOrEqual(812);
  expect(at.x + at.width).toBeLessThanOrEqual(375);
  await noPageScroll(page);
  const widths = await page.locator("main").locator("input:visible, select:visible, button[aria-haspopup]:visible").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().right)));
  expect(Math.max(...widths)).toBeLessThanOrEqual(375);
});

test("Import: Choose file shows a focus ring; the page fits at 375", async ({ page }) => {
  await open(page, 375, 812, "dark");
  await go(page, "import");
  await noPageScroll(page);
  await page.getByRole("button", { name: "Choose file" }).focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const ring = await page.getByRole("button", { name: "Choose file" }).evaluate((el) => {
    const probe = document.createElement("i");
    probe.style.color = "var(--tb-focus)";
    document.body.append(probe);
    const focus = getComputedStyle(probe).color;
    probe.remove();
    return { focused: el === document.activeElement, shadow: getComputedStyle(el).boxShadow.includes(focus) };
  });
  expect(ring).toEqual({ focused: true, shadow: true });
});

test("AI workbench at 375: every field has a visible label and Start agent is reachable", async ({ page }) => {
  await open(page, 375, 812, "light");
  await go(page, "ai/new");
  await noPageScroll(page);
  const unlabelled = await page.locator("main").locator("input:visible:not([type=checkbox]):not([type=radio]):not([type=file]), textarea:visible").evaluateAll((fields) =>
    fields.filter((field) => !(field as HTMLInputElement).labels?.length && !field.getAttribute("aria-labelledby")).map((field) => field.getAttribute("name") ?? field.id),
  );
  expect(unlabelled).toEqual([]);
  const start = (await page.getByRole("button", { name: "Start agent" }).boundingBox())!;
  expect(start.x + start.width).toBeLessThanOrEqual(375);
});

test("Manual cycle at 375: the case list is full width above the detail; result buttons fit", async ({ page }) => {
  await open(page, 375, 812, "light");
  await go(page, "manual/" + fx.cycle);
  await noPageScroll(page);
  const list = (await page.getByRole("list", { name: "Cases in this cycle" }).boundingBox())!;
  expect(list.width, "stacked, not side by side").toBeGreaterThanOrEqual(375 - 2 * 16 - 2);
  expect(await targets(page)).toEqual([]);

  // The steps table stacks at 375: nothing scrolls sideways inside its region, and the cells are still exposed.
  const steps = page.getByRole("region", { name: "Steps, expected and actual" });
  await expect(steps).toBeVisible();
  expect(await steps.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "no horizontal scroll in the steps region").toBe(true);
  const table = page.getByRole("table", { name: "Steps, expected and actual" });
  await expect(table).toBeVisible();
  await expect(table.getByRole("row")).not.toHaveCount(0);
  await expect(table.getByRole("cell").or(table.getByRole("gridcell")).first()).toBeVisible();
});

test("Run history with 31 days at 375: bars are at least 24 px and the chart scrolls inside itself", async ({ page }) => {
  const day = (offset: number) => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
  };
  await open(page, 375, 812, "light");
  await go(page, `history?from=${day(-30)}&to=${day(0)}`);
  const bars = await page.getByRole("list", { name: "Pass rate per day" }).locator("> *").evaluateAll((items) => items.map((item) => item.getBoundingClientRect().width));
  expect(bars).toHaveLength(31);
  expect(Math.min(...bars)).toBeGreaterThanOrEqual(24);
  await noPageScroll(page);
  const region = page.getByRole("region", { name: "Pass rate per day" });
  expect(await region.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await region.getAttribute("tabindex")).toBe("0");
  // The chart opens on the latest day, which is at the right end.
  expect(await region.evaluate((el) => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1), "scrolled to the latest day").toBe(true);
  await expect(page.getByRole("region", { name: "Finished runs" })).toBeVisible();
  expect(await targets(page)).toEqual([]);
});

test("Run history with 90 days at 1440: the chart does not scroll sideways", async ({ page }) => {
  const day = (offset: number) => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
  };
  await open(page, 1440, 900, "light");
  await go(page, `history?from=${day(-89)}&to=${day(0)}`);
  const region = page.getByRole("region", { name: "Pass rate per day" });
  await expect(region).toBeVisible();
  expect(await region.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "chart fits the panel").toBe(true);
  await noPageScroll(page);
});

test("Reports: each Export button names its report; panels stack at 375", async ({ page }) => {
  await open(page, 375, 812, "light");
  await go(page, "reports");
  for (const report of ["Test summary report", "Release readiness report", "Test run report", "Manual QC report", "Test specification"])
    await expect(page.getByRole("button", { name: "Export " + report })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Export…", exact: true })).toHaveCount(0);
  const lefts = await page.locator("main section").evaluateAll((panels) => [...new Set(panels.map((panel) => Math.round(panel.getBoundingClientRect().left)))]);
  expect(lefts, "one column").toHaveLength(1);
  await noPageScroll(page);
});

test("Project at 375: the tab list scrolls inside itself and the selected tab is visible", async ({ page }) => {
  await open(page, 375, 812, "light");
  await go(page, "projects/" + fx.project);
  const tabs = page.getByRole("tablist");
  const tabNames = await page.getByRole("tab").allInnerTexts();
  await page.getByRole("tab", { name: tabNames.at(-1)!.trim() }).click();
  await noPageScroll(page);
  // Poll: the list may still be scrolling to the tab.
  await expect
    .poll(async () => {
      const list = (await tabs.boundingBox())!;
      const selected = (await page.getByRole("tab", { selected: true }).boundingBox())!;
      return selected.x >= list.x - 1 && selected.x + selected.width <= list.x + list.width + 1;
    })
    .toBe(true);
  expect(await unwrappedBlocks(page)).toEqual([]);
});

test("Settings at 375: the data directory wraps inside its panel; the audit log scrolls inside itself", async ({ page }) => {
  await open(page, 375, 812, "light");
  await go(page, "settings");
  const dir = page.locator("dt", { hasText: "Data directory" }).locator("xpath=following-sibling::dd[1]");
  const inside = await dir.evaluate((el) => ({
    withinPanel: el.getBoundingClientRect().right <= el.closest("section")!.getBoundingClientRect().right + 0.5,
    breakAll: getComputedStyle(el).wordBreak === "break-all",
  }));
  expect(inside.withinPanel).toBe(true);
  expect(inside.breakAll, "wraps on word boundaries, not mid-word").toBe(false);
  await expect(page.getByRole("region", { name: "Audit log" })).toBeVisible();
  await noPageScroll(page);
});

for (const theme of THEMES)
  test(`Project tabs at 375 in ${theme}: each tab, Secrets included, has no page scroll and no loose block; targets and axe pass`, async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, 375, 812, theme);
    await go(page, "projects/" + fx.project);
    const names = (await page.getByRole("tab").allInnerTexts()).map((name) => name.trim());
    expect(names).toContain("Secrets");
    for (const name of names) {
      await page.getByRole("tab", { name, exact: true }).click();
      await expect(page.getByRole("tab", { name, exact: true, selected: true })).toBeVisible();
      await noPageScroll(page);
      expect(await unwrappedBlocks(page), name).toEqual([]);
      expect(await targets(page), name).toEqual([]);
      await axe(page);
    }
  });
