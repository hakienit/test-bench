import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { HELP_TEXTS } from "../src/help-texts";
import { axe, setTheme } from "./helpers";

// TB-056: the (?) mechanism and the help switch in a real browser, on Settings (local mode).

const NAME_TEXT = HELP_TEXTS["settings.tester.name"];

/** Settings with the "Your name" form loaded. */
async function openSettings(page: Page) {
  await page.goto("/?token=" + TOKEN);
  await page.goto("/#settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Your name", exact: true })).toBeVisible();
}

/** The field's (?), not the panel's: both are named "Help: Your name". */
const fieldTip = (page: Page) => page.locator("form").getByRole("button", { name: "Help: Your name", exact: true });
const anyTip = (page: Page) => page.getByRole("button", { name: /^Help: / });
const tipDialog = (page: Page, name: string) => page.getByRole("dialog", { name: "Help: " + name, exact: true });
const helpMenuButton = (page: Page) => page.getByRole("button", { name: "Help", exact: true });
const helpSwitch = (page: Page) => page.getByRole("switch", { name: "Show help icons (?)" });
const stored = (page: Page) => page.evaluate(() => localStorage.getItem("test-bench-help"));
const frames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

test("AC1: the (?) is a 24 px button between the label and the control, in tab order", async ({ page }) => {
  await openSettings(page);
  const tip = fieldTip(page);
  await expect(tip).toBeVisible();
  const box = (await tip.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(24);
  expect(box.height).toBeGreaterThanOrEqual(24);
  // DOM order: label, (?), control; and the name of the control did not change.
  const order = await page.evaluate(() => {
    const field = document.querySelector('form input[name="name"]')!;
    const label = document.querySelector(`label[for="${field.id}"]`)!;
    const help = field.closest("form")!.querySelector('button[aria-label="Help: Your name"]')!;
    const before = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return { labelThenHelp: before(label, help), helpThenControl: before(help, field), inLabel: label.contains(help) };
  });
  expect(order).toEqual({ labelThenHelp: true, helpThenControl: true, inLabel: false });
  // Tab order: the (?) comes right before the input.
  await tip.focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("textbox", { name: "Your name", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(tip).toBeFocused();
});

test("AC2: a click opens the popover with the catalog text and sets aria-expanded", async ({ page }) => {
  await openSettings(page);
  const tip = fieldTip(page);
  await expect(tip).toHaveAttribute("aria-expanded", "false");
  await tip.click();
  await expect(tip).toHaveAttribute("aria-expanded", "true");
  await expect(tipDialog(page, "Your name")).toHaveText(NAME_TEXT);
  // Pressing it again closes it.
  await tip.click({ force: true }); // the open popover has an underlay: a real click lands on it, as on a user
  await expect(tipDialog(page, "Your name")).toBeHidden();
  await expect(tip).toHaveAttribute("aria-expanded", "false");
});

test("AC3: Enter and Space open the same popover", async ({ page }) => {
  await openSettings(page);
  const tip = fieldTip(page);
  for (const key of ["Enter", "Space"]) {
    await tip.focus();
    await page.keyboard.press(key);
    await expect(tipDialog(page, "Your name"), key).toHaveText(NAME_TEXT);
    await expect(tip).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(tipDialog(page, "Your name"), key).toBeHidden();
  }
});

test("AC4: Esc closes the popover and focus is on the (?)", async ({ page }) => {
  await openSettings(page);
  const tip = fieldTip(page);
  await tip.click();
  await expect(tipDialog(page, "Your name")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tipDialog(page, "Your name")).toBeHidden();
  await expect(tip).toBeFocused();
  await expect(tip).toHaveAttribute("aria-expanded", "false");
});

test("AC5: a click outside closes the popover", async ({ page }) => {
  await openSettings(page);
  await fieldTip(page).click();
  await expect(tipDialog(page, "Your name")).toBeVisible();
  await page.getByRole("heading", { level: 1, name: "Settings" }).click({ force: true });
  await expect(tipDialog(page, "Your name")).toBeHidden();
  await expect(fieldTip(page)).toHaveAttribute("aria-expanded", "false");
});

test("AC6: moving the pointer away without clicking leaves the popover open", async ({ page }) => {
  await openSettings(page);
  const tip = fieldTip(page);
  await tip.hover();
  await tip.click();
  await expect(tipDialog(page, "Your name")).toBeVisible();
  await page.mouse.move(2, 2, { steps: 12 });
  await frames(page);
  await expect(tipDialog(page, "Your name")).toBeVisible();
  // Over the popover and away again: still open.
  await tipDialog(page, "Your name").hover();
  await page.mouse.move(600, 500, { steps: 12 });
  await frames(page);
  await expect(tipDialog(page, "Your name")).toBeVisible();
});

test("AC7: hovering a closed (?) shows no tooltip and the button has no title", async ({ page }) => {
  await openSettings(page);
  const tip = fieldTip(page);
  await tip.hover();
  await frames(page);
  await expect(tip).not.toHaveAttribute("title", /.*/);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(tip).toHaveAttribute("aria-expanded", "false");
});

test("AC10: at 320 px wide the popover fits the viewport and scrolls inside when it is taller than the space", async ({ page }) => {
  // A short window forces the text to overflow: the popover then has to scroll, not leave the viewport.
  await page.setViewportSize({ width: 320, height: 150 });
  await openSettings(page);
  const tip = page.getByRole("button", { name: "Help: Audit log", exact: true });
  await tip.scrollIntoViewIfNeeded();
  await tip.click();
  const dialog = tipDialog(page, "Audit log");
  await expect(dialog).toBeVisible();
  const result = await dialog.evaluate((element) => {
    // The scroll container is the popover around the dialog (or the dialog itself).
    let box: Element | null = element;
    while (box && !["auto", "scroll"].includes(getComputedStyle(box).overflowY)) box = box.parentElement;
    const target = box ?? element;
    const rect = target.getBoundingClientRect();
    const overflowing = target.scrollHeight > target.clientHeight;
    target.scrollTop = target.scrollHeight;
    return {
      scrollable: box !== null,
      overflowing,
      scrolled: target.scrollTop > 0,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: innerWidth,
      height: innerHeight,
      pageScroll: document.documentElement.scrollWidth,
    };
  });
  expect(result.left).toBeGreaterThanOrEqual(0);
  expect(result.right).toBeLessThanOrEqual(result.width);
  expect(result.top).toBeGreaterThanOrEqual(0);
  expect(result.bottom).toBeLessThanOrEqual(result.height);
  expect(result.pageScroll).toBeLessThanOrEqual(result.width);
  expect(result.scrollable, "the popover has an overflow-auto box").toBe(true);
  // The text does not fit, so it scrolls inside the popover.
  expect(result.overflowing, "the text is taller than the 150 px window").toBe(true);
  expect(result.scrolled).toBe(true);
});

test("AC11: dark theme with an open popover has no axe violations", async ({ page }) => {
  await setTheme(page, "dark");
  await openSettings(page);
  await fieldTip(page).click();
  await expect(tipDialog(page, "Your name")).toBeVisible();
  await axe(page);
  await page.keyboard.press("Escape");
  await expect(tipDialog(page, "Your name")).toBeHidden();
  await axe(page);
});

test("AC13: the Settings switch removes every (?) at once and stores 'off'", async ({ page }) => {
  await openSettings(page);
  await expect(anyTip(page).first()).toBeVisible();
  await expect(helpSwitch(page)).toBeChecked();
  await helpSwitch(page).click({ force: true });
  await expect(anyTip(page)).toHaveCount(0);
  await expect(helpSwitch(page)).not.toBeChecked();
  expect(await stored(page)).toBe("off");
});

test("AC14: 'Hide help icons' in the header menu hides the (?) and the Settings switch reads off", async ({ page }) => {
  await openSettings(page);
  await expect(anyTip(page).first()).toBeVisible();
  await helpMenuButton(page).click();
  await page.getByRole("menuitem", { name: "Hide help icons" }).click();
  await expect(anyTip(page)).toHaveCount(0);
  await expect(helpSwitch(page)).not.toBeChecked();
  expect(await stored(page)).toBe("off");
});

test("AC15: with help off, 'Show help icons' brings the (?) back and the item reads 'Hide help icons'", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("test-bench-help", "off"));
  await openSettings(page);
  await expect(anyTip(page)).toHaveCount(0);
  await helpMenuButton(page).click();
  await page.getByRole("menuitem", { name: "Show help icons" }).click();
  await expect(anyTip(page).first()).toBeVisible();
  await expect(helpSwitch(page)).toBeChecked();
  await helpMenuButton(page).click();
  await expect(page.getByRole("menuitem", { name: "Hide help icons" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Show help icons" })).toHaveCount(0);
});

test("AC16: with help off, a reload still shows no (?)", async ({ page }) => {
  await openSettings(page);
  await helpSwitch(page).click({ force: true });
  await expect(anyTip(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Your name", exact: true })).toBeVisible();
  await expect(helpSwitch(page)).not.toBeChecked();
  await expect(anyTip(page)).toHaveCount(0);
});

test("AC19: the Help menu opens by keyboard, lists its items (TB-057: Help and getting started, Hide help icons, Keyboard shortcuts), opens the shortcut sheet and closes on Esc", async ({ page }) => {
  await openSettings(page);
  const button: Locator = helpMenuButton(page);
  await button.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Help" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveText(["Help and getting started", "Hide help icons", "Keyboard shortcuts"]);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.getByRole("menuitem", { name: "Keyboard shortcuts" }).click();
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
});
