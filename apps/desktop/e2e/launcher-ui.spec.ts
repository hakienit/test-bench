import { expect, test } from "@playwright/test";
import { openHarness, pageScrolls, type Harness } from "./fixtures/harness";

// TB-045 A1-A5: the launcher page (static/launcher.html) with a stub bridge, every state pushed by the test. The shell's side
// (error kind, retry, stopping screen, Copy details in the real window) is in desktop.spec.ts. No server runs here.
let h: Harness;
test.beforeEach(async () => {
  h = await openHarness("launcher");
});
test.afterEach(async () => {
  await h.close();
});

const generic = { screen: "error", kind: "generic", message: "Test Bench could not start. Close it and open it again.", detail: "Error: boom\n    at run (file:///a/main.ts:3:1)" };
const errors = {
  port: { screen: "error", kind: "port", message: "Test Bench found no free port between 4319 and 4338." },
  "data-dir": { screen: "error", kind: "data-dir", message: "Another Test Bench is using this data directory: C:\\x" },
  keystore: { screen: "error", kind: "keystore", message: "The key does not open the secrets." },
  stopped: { screen: "error", kind: "stopped", message: "Test Bench stopped unexpectedly.", detail: "The server ended with code 1." },
  generic,
} as const;

test("TB-045 A1: starting shows the brand, one h1, a status line and a moving bar; the heading has focus and no ring", async () => {
  const { win } = h;
  await h.push({ screen: "starting" });
  await expect(win.locator("h1:visible")).toHaveCount(1);
  await expect(win.getByRole("heading", { name: "Starting Test Bench…" })).toBeVisible();
  await expect(win.locator(".brand-name")).toHaveText("Test Bench");
  await expect(win.locator("#starting-status")).toHaveText(/Starting the local server/);
  await expect(win.locator("#starting-status")).toHaveAttribute("role", "status");
  await expect(win.locator("#starting .bar-fill")).toHaveCSS("animation-name", "slide");
  const heading = win.locator("#starting h1");
  await expect(heading).toBeFocused();
  await expect(heading).toHaveCSS("outline-style", "none");
  await expect(win).toHaveTitle("Starting Test Bench… - Test Bench");
});

test("TB-045 A1: under reduced motion the bar does not move", async () => {
  await h.win.emulateMedia({ reducedMotion: "reduce" });
  await h.push({ screen: "starting" });
  await expect(h.win.locator("#starting .bar-fill")).toHaveCSS("animation-name", "none");
});

test("TB-045 A2: the slow-start messages appear at 10 s and at 45 s, and Quit works at every moment", async () => {
  const { win } = h;
  await win.clock.install();
  await h.push({ screen: "starting" });
  const slow = win.locator("#starting-slow");
  await expect(slow).toHaveText("");
  await win.clock.fastForward(9_000);
  await expect(slow, "nothing before 10 s").toHaveText("");
  await win.clock.fastForward(2_000);
  await expect(slow).toHaveText(/taking longer than usual/);
  await win.clock.fastForward(30_000);
  await expect(slow, "still the first message before 45 s").toHaveText(/taking longer than usual/);
  await win.clock.fastForward(6_000);
  await expect(slow).toHaveText(/Still starting\. If this does not finish, quit and open Test Bench again/);
  await expect(slow).toHaveAttribute("role", "status");
  await win.getByRole("button", { name: "Quit" }).click();
  expect(await h.calls()).toEqual([["quit"]]);
});

test("TB-045 A2: leaving the starting screen clears the slow message and its timers", async () => {
  const { win } = h;
  await win.clock.install();
  await h.push({ screen: "starting" });
  await win.clock.fastForward(11_000);
  await expect(win.locator("#starting-slow")).toHaveText(/taking longer/);
  await h.push({ screen: "passphrase" });
  await h.push({ screen: "starting" });
  await expect(win.locator("#starting-slow"), "a new start begins at zero").toHaveText("");
  await win.clock.fastForward(5_000);
  await expect(win.locator("#starting-slow")).toHaveText("");
  // The timers of the first start were cleared: only the second start's 10 s are left.
  await win.clock.fastForward(6_000);
  await expect(win.locator("#starting-slow")).toHaveText(/taking longer/);
  await h.push({ screen: "error", kind: "generic", message: "x" });
  await win.clock.fastForward(60_000);
  await expect(win.locator("#starting-slow")).toHaveText("");
});

test("TB-045 A3: the passphrase screen has a label, a show toggle and aria-invalid for both refusals; the heading stays", async () => {
  const { win } = h;
  await h.push({ screen: "passphrase" });
  const input = win.getByLabel("Passphrase", { exact: true });
  await expect(win.getByRole("heading", { name: "Enter your passphrase" })).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute("type", "password");
  await expect(input).not.toHaveAttribute("aria-invalid", "true");

  const toggle = win.locator("#passphrase-toggle");
  await expect(toggle).toHaveText("Show");
  await expect(toggle).toHaveAttribute("aria-controls", "passphrase-input");
  await toggle.click();
  await expect(input).toHaveAttribute("type", "text");
  await expect(toggle).toHaveText("Hide");
  await expect(input, "the field keeps the focus").toBeFocused();
  await toggle.click();
  await expect(input).toHaveAttribute("type", "password");

  await h.push({ screen: "passphrase", error: "too-short" });
  await expect(win.getByRole("alert")).toHaveText("The passphrase must have at least 12 characters.");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(win.getByRole("heading", { name: "Enter your passphrase" })).toBeVisible();
  await h.push({ screen: "passphrase", error: "mismatch" });
  await expect(win.getByRole("alert")).toHaveText("This passphrase does not match this data directory. Try again.");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(input).toBeFocused();
  await expect(win.getByRole("heading", { name: "Enter your passphrase" })).toBeVisible();
  await input.fill("x");
  await expect(input, "typing clears the refusal").toHaveAttribute("aria-invalid", "false");
  await expect(win.locator("#passphrase-error")).toHaveText("");
});

test("TB-045 A3: a short passphrase is refused by the page without a call; a valid one is sent once, the field is cleared and hidden again", async () => {
  const { win } = h;
  await h.push({ screen: "passphrase" });
  const input = win.getByLabel("Passphrase", { exact: true });
  await input.fill("too short");
  await win.getByRole("button", { name: "Continue" }).click();
  await expect(win.getByRole("alert")).toHaveText("The passphrase must have at least 12 characters.");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  expect(await h.calls(), "nothing is sent").toEqual([]);

  await win.locator("#passphrase-toggle").click();
  await input.fill("exactly12chr");
  await win.getByRole("button", { name: "Continue" }).click();
  await expect.poll(() => h.calls(), { message: "the passphrase reaches the bridge" }).toEqual([["submitPassphrase", "exactly12chr"]]);
  await expect(input).toHaveValue("");
  await expect(input).toHaveAttribute("type", "password");
  await expect(win.locator("#passphrase-toggle")).toHaveText("Show");
  await expect(input).toHaveAttribute("aria-invalid", "false");
});

test("TB-045 A3: 11 characters are refused and 12 are sent (boundary)", async () => {
  const { win } = h;
  await h.push({ screen: "passphrase" });
  const input = win.getByLabel("Passphrase", { exact: true });
  await input.fill("a".repeat(11));
  await win.getByRole("button", { name: "Continue" }).click();
  await expect(win.getByRole("alert")).toContainText("at least 12 characters");
  await input.fill("a".repeat(12));
  await win.getByRole("button", { name: "Continue" }).click();
  await expect.poll(() => h.calls()).toEqual([["submitPassphrase", "a".repeat(12)]]);
});

for (const [kind, advice] of [
  ["port", /Close the programs that use these ports/],
  ["data-dir", /Check that the data folder exists/],
  ["keystore", /same computer account as before/],
  ["stopped", /Restart Test Bench to continue/],
  ["generic", /Try again\. If this keeps happening, copy the details/],
] as const) {
  test(`TB-045 A4: an error of kind ${kind} has an unchanged h1, #error-message with the cause only, its own advice, Copy details and Quit`, async () => {
    const { win } = h;
    const state = errors[kind];
    await h.push(state);
    await expect(win.getByRole("heading", { name: "Test Bench could not start" })).toBeVisible();
    await expect(win.locator("#error-message")).toHaveText(state.message);
    await expect(win.locator("#error-message")).toHaveAttribute("role", "alert");
    await expect(win.locator("#error-advice")).toHaveText(advice);
    await expect(win.locator("#error-advice"), "the advice is not inside the cause").not.toHaveText(new RegExp(state.message.slice(0, 20)));
    await expect(win.locator("#error-retry")).toHaveText(kind === "stopped" ? "Restart" : "Try again");
    await expect(win.locator("#error-copy")).toHaveText("Copy details");
    await expect(win.getByRole("button", { name: "Quit" })).toBeVisible();
    if ("detail" in state) {
      await expect(win.locator("#error-detail")).toBeVisible();
      await expect(win.locator("#error-detail")).not.toHaveAttribute("open", "");
      await expect(win.locator("#error-detail-text")).toHaveText(state.detail);
    } else await expect(win.locator("#error-detail"), "no details, no Details").toBeHidden();
  });
}

test("TB-045 A4: Try again sends retry once, Quit sends quit, and a new error screen is not focused again", async () => {
  const { win } = h;
  await h.push(errors["data-dir"]);
  await expect(win.locator("#error h1")).toBeFocused();
  await win.locator("#error-retry").click();
  expect(await h.calls()).toEqual([["retry"]]);
  // The retry that fails again shows the same screen with a new message: the focus stays on the button just used.
  await win.locator("#error-retry").focus();
  await h.push({ ...errors["data-dir"], message: "Another Test Bench is using this data directory: D:\\y" });
  await expect(win.locator("#error-message")).toHaveText(/D:\\y/);
  await expect(win.locator("#error-retry")).toBeFocused();
  await win.getByRole("button", { name: "Quit" }).click();
  expect(await h.calls()).toEqual([["retry"], ["quit"]]);
});

test("TB-045 A4: Copy details with no clipboard shows the text selected and says so", async () => {
  const { win } = h;
  await win.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("denied")) } }));
  await h.push(generic);
  await win.locator("#error-copy").click();
  await expect(win.locator("#error-copied")).toContainText("Could not copy");
  await expect(win.locator("#error-detail")).toHaveAttribute("open", "");
  expect(await win.evaluate(() => getSelection()?.toString())).toContain("Error: boom");
});

test("TB-045 A4: Copy details writes the cause and the details to the clipboard", async () => {
  const { win } = h;
  await win.evaluate(() => {
    (window as unknown as { copied: string[] }).copied = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: (text: string) => ((window as unknown as { copied: string[] }).copied.push(text), Promise.resolve()) } });
  });
  await h.push(generic);
  await win.locator("#error-copy").click();
  await expect(win.locator("#error-copied")).toHaveText("Details copied.");
  expect(await win.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([`${generic.message}\n\n${generic.detail}`]);
});

test("TB-045 A4: the stopping screen has its own heading, a status line and a bar, and no button", async () => {
  const { win } = h;
  await h.push({ screen: "stopping" });
  await expect(win.getByRole("heading", { name: "Stopping Test Bench…" })).toBeVisible();
  await expect(win.locator("#stopping [role=status]")).toHaveText(/Finishing active work/);
  await expect(win.locator("#stopping .bar-fill")).toHaveCSS("animation-name", "slide");
  await expect(win.locator("button:visible"), "nothing to press while it stops").toHaveCount(0);
  for (const id of ["starting", "passphrase", "error"]) await expect(win.locator("#" + id)).toBeHidden();
});

for (const scheme of ["light", "dark"] as const) {
  test(`TB-045 A5: every launcher state fits 520x420 without scrolling (${scheme})`, async () => {
    const { win } = h;
    await h.theme(scheme);
    await expect(win.locator("body")).toHaveCSS("background-color", scheme === "dark" ? "rgb(13, 21, 32)" : "rgb(243, 247, 250)");
    const longDetail = "Error: " + "a long line of server output that wraps ".repeat(60);
    const states: Array<[string, unknown]> = [
      ["starting", { screen: "starting" }],
      ["stopping", { screen: "stopping" }],
      ["passphrase", { screen: "passphrase" }],
      ["passphrase too-short", { screen: "passphrase", error: "too-short" }],
      ["passphrase mismatch", { screen: "passphrase", error: "mismatch" }],
      ...Object.entries(errors).map(([kind, state]) => [`error ${kind}`, state] as [string, unknown]),
      ["error with a long cause and details", { screen: "error", kind: "generic", message: "Cause ".repeat(40), detail: longDetail }],
    ];
    for (const [name, state] of states) {
      await h.push(state);
      const scroll = await pageScrolls(win);
      expect(scroll.vertical || scroll.horizontal, `${name} scrolls: ${scroll.content}`).toBe(false);
    }
    // Details opened: the page still does not scroll (the details box scrolls inside).
    await h.push({ screen: "error", kind: "generic", message: "Test Bench could not start.", detail: longDetail });
    await win.locator("#error-detail summary").click();
    const open = await pageScrolls(win);
    expect(open.vertical || open.horizontal, `details open scrolls: ${open.content}`).toBe(false);
  });
}

test("TB-045 A5 (probe): the scroll check does see a page that does not fit", async () => {
  await h.app.close();
  h = await openHarness("launcher", "520x150");
  await h.push({ screen: "passphrase", error: "mismatch" });
  expect((await pageScrolls(h.win)).vertical, "a 150 px window cannot hold the passphrase screen").toBe(true);
});

test("TB-045 A5: the content area is 520x420, the size the shell asks for", async () => {
  expect(await h.win.evaluate(() => [innerWidth, innerHeight])).toEqual([520, 420]);
});

test("TB-045 A1/A4: Tab reaches every visible control in the error screen in reading order", async () => {
  const { win } = h;
  await h.push(generic);
  const order: string[] = [];
  for (let i = 0; i < 5; i++) {
    await win.keyboard.press("Tab");
    order.push(await win.evaluate(() => (document.activeElement as HTMLElement).id || (document.activeElement as HTMLElement).textContent!.trim()));
  }
  expect(order.slice(0, 4)).toEqual(["Details", "error-retry", "error-copy", "Quit"]);
});
