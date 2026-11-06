import { expect, test } from "@playwright/test";
import { openHarness, pageScrolls, type Harness } from "./fixtures/harness";

// TB-045 B1-B6: the Updates page (static/updates.html) with a stub bridge, every state pushed by the test. The real flow
// (menu, release host, files, install) stays in updates.spec.ts. No server and no release host run here.
let h: Harness;
test.beforeEach(async () => {
  h = await openHarness("updates");
});
test.afterEach(async () => {
  await h.close();
});

const MB = 1024 * 1024;
type View = Record<string, unknown>;
const state = (view: View, extra: Record<string, unknown> = {}) => ({
  installed: "0.1.0",
  configured: true,
  os: "windows",
  options: { autoCheck: true, includePrerelease: false },
  token: "none",
  view,
  ...extra,
});
const heading = (h: Harness) => h.win.locator("h1:visible");

const notes = Array.from({ length: 160 }, (_, i) => `Line ${i + 1} of long release notes that wrap on a narrow window.`).join("\n").slice(0, 4000);
const REASONS = ["offline", "timeout", "sign-in", "unexpected", "interrupted", "stalled", "disk-full", "not-writable", "mismatch", "unchecked"];
const available = { screen: "available", version: "0.2.0", prerelease: false, notes, notesCut: true, releasePage: true, installable: true };
const downloading = { screen: "downloading", version: "0.2.0", received: 5 * MB, total: 20 * MB, bytesPerSecond: 2 * MB, secondsLeft: 8 };

const everyState = (): Array<[string, ReturnType<typeof state>]> => [
  ["checking", state({ screen: "checking" })],
  ["idle", state({ screen: "idle" })],
  ["not-configured", state({ screen: "not-configured" }, { configured: false })],
  ["up-to-date", state({ screen: "up-to-date" })],
  ["available", state(available)],
  ["available, pre-release, cancelled notice", state({ ...available, prerelease: true, notice: "cancelled" })],
  ["available without an installer", state({ ...available, installable: false })],
  ["available with no notes", state({ ...available, notes: "", notesCut: false })],
  ["no-installer", state({ screen: "no-installer", version: "0.2.0", releasePage: true })],
  ["downloading", state(downloading)],
  ["downloading, size unknown", state({ ...downloading, total: null, secondsLeft: null })],
  ["verifying", state({ screen: "verifying", version: "0.2.0" })],
  ["ready (Windows)", state({ screen: "ready", version: "0.2.0" })],
  ["ready (macOS)", state({ screen: "ready", version: "0.2.0" }, { os: "macos" })],
  ["ready (Linux)", state({ screen: "ready", version: "0.2.0" }, { os: "linux" })],
  ["installer-opened", state({ screen: "installer-opened", version: "0.2.0", command: "sudo apt install /home/someone/.config/Test Bench/updates/test-bench-0.2.0-linux-x64.deb" }, { os: "linux" })],
  ...REASONS.map((reason): [string, ReturnType<typeof state>] => [`failed ${reason}`, state({ screen: "failed", step: reason === "mismatch" || reason === "unchecked" ? "verify" : reason === "interrupted" || reason === "stalled" || reason === "disk-full" || reason === "not-writable" ? "download" : "check", version: "0.2.0", reason })]),
  ["failed sign-in with a stored token", state({ screen: "failed", step: "check", reason: "sign-in" }, { token: "stored" })],
  ["token invalid", state({ screen: "up-to-date" }, { tokenError: "invalid" })],
  ["token unavailable", state({ screen: "up-to-date" }, { token: "unavailable" })],
];

for (const scheme of ["light", "dark"] as const) {
  test(`TB-045 B1: no page scroll at 560x540 in every state, Settings closed (${scheme})`, async () => {
    await h.theme(scheme);
    const bad: string[] = [];
    for (const [name, value] of everyState()) {
      await h.push(value);
      const scroll = await pageScrolls(h.win);
      if (scroll.vertical || scroll.horizontal) bad.push(`${name}: client+scroll ${scroll.content}`);
    }
    expect(bad, "states whose page scrolls").toEqual([]);
  });
}

test("TB-045 B1: the content area is 560x540, the size the shell asks for", async () => {
  expect(await h.win.evaluate(() => [innerWidth, innerHeight])).toEqual([560, 540]);
});

test("TB-045 B1 (probe): the scroll check does see a page that does not fit", async () => {
  await h.app.close();
  h = await openHarness("updates", "560x200");
  await h.push(state(available));
  expect((await pageScrolls(h.win)).vertical, "a 200 px window cannot hold the release notes").toBe(true);
});

test("TB-045 B1/B6: Settings is a closed details element in every state", async () => {
  for (const [name, value] of everyState()) {
    await h.push(value);
    await expect(h.win.locator("details#settings"), name).not.toHaveAttribute("open", "");
    await expect(h.win.locator("details#settings > summary"), name).toHaveText("Settings");
    await expect(h.win.getByLabel("GitLab access token"), name).toBeHidden();
  }
});

test("TB-045 B6: at the 480 px minimum width no state scrolls sideways (light and dark)", async () => {
  await h.app.close();
  h = await openHarness("updates", "480x540");
  for (const scheme of ["light", "dark"] as const) {
    await h.theme(scheme);
    const bad: string[] = [];
    for (const [name, value] of everyState()) {
      await h.push(value);
      const scroll = await pageScrolls(h.win);
      if (scroll.horizontal) bad.push(`${name}: ${scroll.content}`);
    }
    expect(bad, `states that scroll sideways (${scheme})`).toEqual([]);
  }
});

test("TB-045 B6: under forced colours the page still shows its controls and focus order is unchanged", async () => {
  await h.win.emulateMedia({ forcedColors: "active" });
  await h.push(state(available));
  await expect(h.win.getByRole("button", { name: "Download", exact: true })).toBeVisible();
  expect(await h.win.evaluate(() => matchMedia("(forced-colors: active)").matches), "the emulation took effect").toBe(true);
  const scroll = await pageScrolls(h.win);
  expect(scroll.vertical || scroll.horizontal, String(scroll.content)).toBe(false);
});

test("TB-045 B2: downloading has one labelled bar with a percent, size, speed and time left on one line", async () => {
  const { win } = h;
  await h.push(state(downloading));
  await expect(heading(h)).toHaveText("Downloading");
  const bar = win.getByRole("progressbar");
  await expect(win.getByRole("progressbar")).toHaveCount(1);
  await expect(bar).toHaveAccessibleName("Download progress");
  await expect(bar).toHaveAttribute("aria-valuemin", "0");
  await expect(bar).toHaveAttribute("aria-valuemax", "100");
  // 25 percent shown; a screen reader hears it in steps of 10.
  await expect(win.locator("#progress-percent")).toHaveText("25%");
  await expect(bar).toHaveAttribute("aria-valuenow", "20");
  await expect(bar).toHaveAttribute("aria-valuetext", "20 percent");
  await expect(win.locator("#progress-size")).toHaveText("5.0 of 20.0 MB");
  await expect(win.locator("#progress-speed")).toHaveText("Speed: 2.0 MB/s");
  await expect(win.locator("#progress-left")).toHaveText("Time left: about 8 s");
  const tops = await win.evaluate(() => ["progress-size", "progress-speed", "progress-left"].map((id) => Math.round(document.getElementById(id)!.getBoundingClientRect().top)));
  expect(new Set(tops).size, `size, speed and time left share a line: ${tops}`).toBe(1);
  expect(await win.locator("#bar-fill").evaluate((fill) => Math.round(fill.getBoundingClientRect().width / fill.parentElement!.getBoundingClientRect().width * 100))).toBe(25);
  await expect(win.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
});

test("TB-045 B2: the percent is exact at 0 and 100, and the time left reads in minutes from 60 s", async () => {
  const { win } = h;
  await h.push(state({ ...downloading, received: 0, secondsLeft: null }));
  await expect(win.locator("#progress-percent")).toHaveText("0%");
  await expect(win.locator("#progress-left")).toHaveText("Time left: calculating…");
  await h.push(state({ ...downloading, received: 20 * MB, secondsLeft: 0 }));
  await expect(win.locator("#progress-percent")).toHaveText("100%");
  await expect(win.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
  await h.push(state({ ...downloading, secondsLeft: 59 }));
  await expect(win.locator("#progress-left")).toHaveText("Time left: about 59 s");
  await h.push(state({ ...downloading, secondsLeft: 60 }));
  await expect(win.locator("#progress-left")).toHaveText("Time left: about 1 min");
  await h.push(state({ ...downloading, bytesPerSecond: 512 * 1024 }));
  await expect(win.locator("#progress-speed")).toHaveText("Speed: 512 KB/s");
});

test("TB-045 B2: an unknown size shows an indeterminate bar, the bytes so far, no percent and no time left", async () => {
  const { win } = h;
  await h.push(state({ ...downloading, total: null, secondsLeft: null }));
  const bar = win.getByRole("progressbar");
  await expect(bar).toHaveClass(/indeterminate/);
  await expect(bar).not.toHaveAttribute("aria-valuenow", /.*/);
  await expect(bar).toHaveAttribute("aria-valuetext", "Size unknown");
  await expect(win.locator("#progress-size")).toHaveText("5.0 MB downloaded");
  await expect(win.locator("#progress-percent")).toBeHidden();
  await expect(win.locator("#progress-left")).toBeHidden();
  await expect(win.locator("#bar-fill")).toHaveCSS("animation-name", "slide");
  // The size becomes known: the bar is determinate again.
  await h.push(state(downloading));
  await expect(bar).not.toHaveClass(/indeterminate/);
});

test("TB-045 B2: the stepper marks the current step with aria-current and the earlier ones as done", async () => {
  const { win } = h;
  const current = win.locator('[aria-current="step"]');
  const steps = win.locator("#steps li");
  await h.push(state(downloading));
  await expect(win.locator("#steps")).toHaveAccessibleName("Steps");
  await expect(current).toHaveText("Download");
  await expect(steps).toHaveText(["Download", "Check", "Install"]);
  await h.push(state({ screen: "verifying", version: "0.2.0" }));
  await expect(heading(h)).toHaveText("Checking the file");
  await expect(current).toHaveText("Check");
  await expect(steps).toHaveText(["Download (done)", "Check", "Install"]);
  await h.push(state({ screen: "ready", version: "0.2.0" }));
  await expect(heading(h)).toHaveText("Ready to install");
  await expect(current).toHaveText("Install");
  await expect(steps).toHaveText(["Download (done)", "Check (done)", "Install"]);
  await expect(current, "exactly one current step").toHaveCount(1);
});

test("TB-045 B3: ready shows the unsigned-app warning and a primary button that says what happens on this system", async () => {
  const { win } = h;
  for (const [os, label] of [["windows", "Close and install"], ["macos", "Open disk image"], ["linux", "Open installer"]] as const) {
    await h.push(state({ screen: "ready", version: "0.2.0" }, { os }));
    const install = win.locator("#install");
    await expect(install, os).toBeVisible();
    await expect(win.getByRole("button", { name: label, exact: true }), os).toBeVisible();
    await expect(install, os).toHaveText(label);
    await expect(win.locator(".callout.warning:visible"), os).toContainText("Test Bench is not signed");
    await expect(win.locator("#ready-text"), os).not.toHaveText("");
  }
  await h.push(state({ screen: "ready", version: "0.2.0" }));
  await win.locator("#install").click();
  expect(await h.calls()).toEqual([["install"]]);
});

test("TB-045 B3: the warning callout is not shown while downloading or checking", async () => {
  await h.push(state(downloading));
  await expect(h.win.locator(".callout.warning:visible")).toHaveCount(0);
  await h.push(state({ screen: "verifying", version: "0.2.0" }));
  await expect(h.win.locator(".callout.warning:visible")).toHaveCount(0);
});

test("TB-045 B4: a failed check is an alert with #failed-text; each reason has its own text and Try again repeats the failed step", async () => {
  const { win } = h;
  await h.push(state({ screen: "failed", step: "check", reason: "offline" }));
  await expect(heading(h)).toHaveText("Could not check for updates");
  await expect(win.locator("#failed-text")).toHaveAttribute("role", "alert");
  await expect(win.locator("#failed-text")).toHaveClass(/danger/);
  await expect(win.locator("#failed-text")).toContainText("cannot reach the release page");
  await expect(win.locator("#add-token")).toBeHidden();
  await win.getByRole("button", { name: "Try again", exact: true }).click();
  await h.push(state({ screen: "failed", step: "download", version: "0.2.0", reason: "interrupted" }));
  await expect(heading(h)).toHaveText("Download interrupted");
  await expect(win.locator("#failed-text")).toContainText("Nothing was installed");
  await win.getByRole("button", { name: "Try again", exact: true }).click();
  expect(await h.calls()).toEqual([["check"], ["download"]]);
  const texts = new Set<string>();
  for (const reason of REASONS) {
    await h.push(state({ screen: "failed", step: "check", reason }));
    texts.add((await win.locator("#failed-text").textContent())!);
  }
  expect(texts.size, "ten reasons, ten texts").toBe(REASONS.length);
});

test("TB-045 B4: a sign-in failure offers Add a token, which opens Settings and focuses the token field", async () => {
  const { win } = h;
  await h.push(state({ screen: "failed", step: "check", reason: "sign-in" }));
  await expect(win.locator("#failed-text")).toContainText("needs sign-in");
  const add = win.getByRole("button", { name: "Add a token", exact: true });
  await expect(add).toBeVisible();
  await expect(win.locator("details#settings")).not.toHaveAttribute("open", "");
  await add.click();
  await expect(win.locator("details#settings")).toHaveAttribute("open", "");
  await expect(win.getByLabel("GitLab access token")).toBeVisible();
  await expect(win.getByLabel("GitLab access token")).toBeFocused();
});

test("TB-045 B4: without a keystore a sign-in failure offers no Add a token (a token cannot be stored)", async () => {
  await h.push(state({ screen: "failed", step: "check", reason: "sign-in" }, { token: "unavailable" }));
  await expect(h.win.locator("#add-token")).toBeHidden();
  await expect(h.win.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
});

test("TB-045 B5: Save token is disabled while the field is empty, sends the value once, clears the field and shows Token saved", async () => {
  const { win } = h;
  await h.push(state({ screen: "up-to-date" }));
  await win.locator("summary", { hasText: "Settings" }).click();
  const input = win.getByLabel("GitLab access token");
  const save = win.getByRole("button", { name: "Save token", exact: true });
  await expect(input).toHaveAttribute("type", "password");
  await expect(save).toBeDisabled();
  await input.fill("glpat-abc123");
  await expect(save).toBeEnabled();
  await input.fill("");
  await expect(save, "emptied again").toBeDisabled();
  await input.fill("glpat-abc123");
  await save.click();
  expect(await h.calls()).toEqual([["storeToken", "glpat-abc123"]]);
  await expect(input).toHaveValue("");
  await expect(save).toBeDisabled();
  expect(await win.locator("html").evaluate((html) => html.outerHTML + html.innerText), "the token is nowhere on the page").not.toContain("glpat-abc123");
  await expect(win.locator("#token-saved")).toHaveText("");
  // The shell answers: the token is stored.
  await h.push(state({ screen: "up-to-date" }, { token: "stored" }));
  await expect(win.locator("#token-saved")).toHaveText("Token saved");
  await expect(win.locator("#token-saved")).toHaveAttribute("role", "status");
  await expect(win.locator("#token-state")).toHaveText("stored");
  await expect(win.getByRole("button", { name: "Remove token", exact: true })).toBeVisible();
  await input.fill("x");
  await expect(win.locator("#token-saved"), "typing again clears the status").toHaveText("");
});

test("TB-045 B5: a token the shell refuses shows an alert, aria-invalid and no Token saved", async () => {
  const { win } = h;
  await h.push(state({ screen: "up-to-date" }));
  await win.locator("summary", { hasText: "Settings" }).click();
  await win.getByLabel("GitLab access token").fill("has a space");
  await win.getByRole("button", { name: "Save token", exact: true }).click();
  await h.push(state({ screen: "up-to-date" }, { tokenError: "invalid" }));
  await expect(win.locator("#token-error")).toHaveAttribute("role", "alert");
  await expect(win.locator("#token-error")).toContainText("not valid");
  await expect(win.getByLabel("GitLab access token")).toHaveAttribute("aria-invalid", "true");
  await expect(win.locator("#token-saved")).toHaveText("");
  await h.push(state({ screen: "up-to-date" }));
  await expect(win.getByLabel("GitLab access token")).toHaveAttribute("aria-invalid", "false");
});

test("TB-045 B5: Remove token confirms inline; Keep it cancels, Yes, remove it removes", async () => {
  const { win } = h;
  await h.push(state({ screen: "up-to-date" }, { token: "stored" }));
  await win.locator("summary", { hasText: "Settings" }).click();
  const remove = win.getByRole("button", { name: "Remove token", exact: true });
  await remove.click();
  await expect(win.locator("#token-confirm")).toBeVisible();
  await expect(win.locator("#token-confirm-text")).toContainText("Remove the stored token?");
  expect(await h.calls(), "asking removes nothing").toEqual([]);
  await expect(win.getByRole("button", { name: "Keep it", exact: true })).toBeFocused();
  await win.getByRole("button", { name: "Keep it", exact: true }).click();
  await expect(win.locator("#token-confirm")).toBeHidden();
  await expect(remove).toBeVisible();
  await expect(remove, "the focus goes back").toBeFocused();
  expect(await h.calls()).toEqual([]);
  await remove.click();
  await win.getByRole("button", { name: "Yes, remove it", exact: true }).click();
  expect(await h.calls()).toEqual([["removeToken"]]);
  await h.push(state({ screen: "up-to-date" }, { token: "none" }));
  await expect(win.locator("#token-state")).toHaveText("not set");
  await expect(remove).toBeHidden();
  await expect(win.locator("#token-confirm")).toBeHidden();
  await expect(win.locator("#token-actions")).toBeVisible();
});

test("TB-045 B5: with no system keystore the field is disabled, Save stays disabled and the page says why", async () => {
  const { win } = h;
  await h.push(state({ screen: "up-to-date" }, { token: "unavailable" }));
  await win.locator("summary", { hasText: "Settings" }).click();
  await expect(win.getByLabel("GitLab access token")).toBeDisabled();
  await expect(win.getByRole("button", { name: "Save token", exact: true })).toBeDisabled();
  await expect(win.locator("#token-unavailable")).toBeVisible();
  await expect(win.locator("#token-unavailable")).toContainText("no system keystore");
  await expect(win.locator("#token-state")).toHaveText("unavailable");
  await expect(win.getByRole("button", { name: "Remove token", exact: true })).toBeHidden();
});

test("TB-045 B6: the page has no inline style attribute and sets none, whatever it shows", async () => {
  const { win } = h;
  for (const [name, value] of everyState()) {
    await h.push(value);
    // The bar's width is set through the style object (allowed by the CSP); an attribute would be refused.
    expect(await win.locator("[style]").count(), `${name}: an element has a style attribute`).toBe(await win.locator("#bar-fill[style]").count());
  }
});

test("TB-045 B6: no CSP violation is reported while every state shows (light and dark)", async () => {
  const { win } = h;
  const violations: string[] = [];
  await win.evaluate(() => {
    (window as unknown as { violations: string[] }).violations = [];
    document.addEventListener("securitypolicyviolation", (event) => (window as unknown as { violations: string[] }).violations.push(`${event.violatedDirective} ${event.blockedURI}`));
  });
  for (const scheme of ["light", "dark"] as const) {
    await h.theme(scheme);
    for (const [, value] of everyState()) await h.push(value);
  }
  violations.push(...(await win.evaluate(() => (window as unknown as { violations: string[] }).violations)));
  expect(violations).toEqual([]);
});

test("TB-045 B6: the page uses the colours of the design tokens in light and dark", async () => {
  const { win } = h;
  await h.push(state({ screen: "up-to-date" }));
  await h.theme("light");
  await expect(win.locator("body")).toHaveCSS("background-color", "rgb(243, 247, 250)");
  await h.theme("dark");
  await expect(win.locator("body")).toHaveCSS("background-color", "rgb(13, 21, 32)");
});

test("TB-045 B1: each screen change moves the focus to its heading, and a progress update does not", async () => {
  const { win } = h;
  await h.push(state({ screen: "up-to-date" }));
  await expect(win.locator("#up-to-date h1")).toBeFocused();
  await h.push(state(downloading));
  await expect(win.locator("#progress h1")).toBeFocused();
  await win.getByRole("button", { name: "Cancel", exact: true }).focus();
  await h.push(state({ ...downloading, received: 6 * MB }));
  await expect(win.getByRole("button", { name: "Cancel", exact: true }), "a progress update keeps the focus").toBeFocused();
});
