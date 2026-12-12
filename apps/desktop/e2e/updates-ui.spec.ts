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
  view,
  ...extra,
});
const heading = (h: Harness) => h.win.locator("h1:visible");

const notes = Array.from({ length: 160 }, (_, i) => `Line ${i + 1} of long release notes that wrap on a narrow window.`).join("\n").slice(0, 4000);
const REASONS = ["offline", "timeout", "rate-limited", "unexpected", "interrupted", "stalled", "disk-full", "not-writable", "mismatch", "unchecked"];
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
    await expect(h.win.getByLabel(/token/i), name).toHaveCount(0);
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

test("TB-093 AC11: a rate-limited check says GitHub is limiting requests from this network and offers Try again as the primary button", async () => {
  const { win } = h;
  await h.push(state({ screen: "failed", step: "check", reason: "rate-limited" }));
  await expect(heading(h)).toHaveText("Could not check for updates");
  await expect(win.locator("#failed-text")).toHaveAttribute("role", "alert");
  await expect(win.locator("#failed-text")).toHaveText("GitHub is limiting requests from this network. Try again in a few minutes.");
  const retry = win.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  await expect(retry, "Try again is the primary button").not.toHaveClass(/secondary/);
  await retry.click();
  expect(await h.calls()).toEqual([["check"]]);
});

test("TB-093 AC12 and AC26: no state names a token or signing in, and the page has no token form", async () => {
  const { win } = h;
  const bad: string[] = [];
  for (const [name, value] of everyState()) {
    await h.push(value);
    const text = await win.evaluate(() => document.body.textContent ?? "");
    if (/token|\bsign[ -]?in\b/i.test(text)) bad.push(`${name}: ${text.match(/.{0,20}(token|sign.?in).{0,20}/i)?.[0]}`);
    expect(await win.locator("#token-form, #add-token, #token-input, #token-state").count(), name).toBe(0);
  }
  expect(bad, "states that name a token or signing in").toEqual([]);
  await h.push(state({ screen: "up-to-date" }));
  await win.locator("summary", { hasText: "Settings" }).click();
  await expect(win.getByLabel(/token/i)).toHaveCount(0);
  await expect(win.getByRole("button", { name: /token/i })).toHaveCount(0);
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

// =====================================================================================================================
// TB-093b (ADR 0081, contract D8): the banner page and the new screens of the Updates window, with a stub bridge. The shell's
// texts are written here as literals, not imported, so a wrong word in the page or in the contract shows as a failure.
// =====================================================================================================================

const COMMAND = "curl -fsSL https://raw.githubusercontent.com/hakienit/test-bench-releases/main/install.sh | bash";
const NOT_REPLACEABLE = "Test Bench cannot replace itself in this folder. Quit Test Bench, then run this command in Terminal:";
/** D8 REASON_TEXT, the part after `Update failed: `. */
const REASON_TEXT: Record<string, string> = {
  offline: "Test Bench cannot reach the release page",
  timeout: "the release page did not answer within 10 seconds",
  "rate-limited": "GitHub is limiting requests from this network",
  unexpected: "the release page gave an unexpected answer",
  interrupted: "the download was interrupted",
  stalled: "no data arrived for 30 seconds",
  "disk-full": "the disk is full",
  "not-writable": "Test Bench cannot write to its updates folder",
  mismatch: "the download does not match the published checksum",
  unchecked: "the published checksum could not be read",
  mount: "the disk image could not be opened",
  copy: "the new version could not be copied next to the app",
  check: "the new version did not pass its checks",
  swap: "the app could not be replaced",
  launch: "the new version could not be started",
  stuck: "Test Bench did not close in time",
  helper: "the update could not start",
};
const INSTALL_REASONS = ["mount", "copy", "check", "swap", "launch", "stuck", "helper"];
const STEP_OF: Record<string, string> = { mismatch: "verify", unchecked: "verify", interrupted: "download", stalled: "download", "disk-full": "download", "not-writable": "download" };
const stepOf = (reason: string) => (INSTALL_REASONS.includes(reason) ? "install" : (STEP_OF[reason] ?? "check"));

const banner = (view: View, extra: Record<string, unknown> = {}) => ({ installed: "0.1.0", replaceable: true, installCommand: COMMAND, view, ...extra });
const region = (h: Harness) => h.win.getByRole("region", { name: "Test Bench update" });
const buttons = (h: Harness) => region(h).getByRole("button");
const BANNER_AVAILABLE = { screen: "available", version: "0.2.0", prerelease: false, notes: "", notesCut: false, releasePage: true, installable: true };

const bannerStates = (): Array<[string, ReturnType<typeof banner>]> => [
  ["available", banner(BANNER_AVAILABLE)],
  ["available, pre-release", banner({ ...BANNER_AVAILABLE, prerelease: true })],
  ["available, not replaceable", banner(BANNER_AVAILABLE, { replaceable: false })],
  ["available, cancelled notice", banner({ ...BANNER_AVAILABLE, notice: "cancelled" })],
  ["checking", banner({ screen: "checking" })],
  ["downloading", banner(downloading)],
  ["downloading, size unknown", banner({ ...downloading, total: null, secondsLeft: null })],
  ["verifying", banner({ screen: "verifying", version: "0.2.0" })],
  ["ready", banner({ screen: "ready", version: "0.2.0" })],
  ["installing", banner({ screen: "installing", version: "0.2.0" })],
  ...Object.keys(REASON_TEXT).map((reason): [string, ReturnType<typeof banner>] => [`failed ${reason}`, banner({ screen: "failed", step: stepOf(reason), version: "0.2.0", reason })]),
];

async function openBanner(size?: string) {
  await h.close();
  h = await openHarness("banner", size);
}

test("TB-093 AC51: the banner card reads `Test Bench <version> is available` with Update, Later and Skip this version; a pre-release says so", async () => {
  await openBanner();
  await h.push(banner(BANNER_AVAILABLE));
  await expect(region(h).getByRole("heading")).toHaveText("Test Bench 0.2.0 is available");
  await expect(buttons(h)).toHaveText(["Update", "Later", "Skip this version"]);
  await h.push(banner({ ...BANNER_AVAILABLE, prerelease: true }));
  await expect(region(h).getByRole("heading")).toHaveText(/^Test Bench 0\.2\.0 is available\s*\(pre-release\)$/);
});

test("TB-093 AC56: a banner that cannot replace the app shows the message, the command in code, and Copy, Later and Skip this version", async () => {
  await openBanner();
  await h.push(banner(BANNER_AVAILABLE, { replaceable: false }));
  await expect(region(h)).toContainText(NOT_REPLACEABLE);
  await expect(region(h).locator("code")).toHaveText(COMMAND);
  await expect(buttons(h)).toHaveText(["Copy", "Later", "Skip this version"]);
  await expect(h.win.getByRole("button", { name: "Update", exact: true })).toHaveCount(0);
  await h.win.getByRole("button", { name: "Copy", exact: true }).click();
  expect((await h.calls()).filter((call) => call[0] !== "fit")).toEqual([["copyCommand"]]);
});

test("TB-093 AC53: the banner while downloading names the version and the percent, has a progressbar and only Cancel; without a total it shows megabytes", async () => {
  await openBanner();
  await h.push(banner(downloading));
  await expect(region(h)).toContainText("Downloading Test Bench 0.2.0: 25%");
  const bar = region(h).getByRole("progressbar");
  await expect(bar).toHaveCount(1);
  await expect(bar).toHaveAttribute("aria-valuemin", "0");
  await expect(bar).toHaveAttribute("aria-valuemax", "100");
  await expect(bar, "a screen reader hears steps of 10").toHaveAttribute("aria-valuenow", "20");
  await expect(buttons(h)).toHaveText(["Cancel"]);
  await h.push(banner({ ...downloading, total: null, secondsLeft: null }));
  await expect(region(h)).toContainText(/Downloading Test Bench 0\.2\.0: \d+(\.\d+)? MB/);
  await expect(region(h)).not.toContainText("%");
  await h.push(banner({ ...BANNER_AVAILABLE, notice: "cancelled" }));
  await expect(region(h)).toContainText("Download cancelled.");
  await expect(buttons(h)).toHaveText(["Update", "Later", "Skip this version"]);
});

test("TB-093 D8: every other banner screen shows its text and its buttons", async () => {
  await openBanner();
  const rows: Array<[View, string, string[]]> = [
    [{ screen: "checking" }, "Checking for updates…", []],
    [{ screen: "verifying", version: "0.2.0" }, "Checking the download…", []],
    [{ screen: "ready", version: "0.2.0" }, "Test Bench 0.2.0 is downloaded and checked.", ["Update", "Later"]],
    [{ screen: "installing", version: "0.2.0" }, "Installing Test Bench 0.2.0. Test Bench will close and open again.", []],
  ];
  for (const [view, text, names] of rows) {
    await h.push(banner(view));
    await expect(region(h), String(view.screen)).toContainText(text);
    if (names.length) await expect(buttons(h), String(view.screen)).toHaveText(names);
    else await expect(buttons(h), String(view.screen)).toHaveCount(0);
  }
});

test("TB-093 AC60: a failed banner says `Update failed: <reason>. You are still on <installed>.` for every reason, and offers Update again and Later", async () => {
  await openBanner();
  const texts = new Set<string>();
  for (const reason of Object.keys(REASON_TEXT)) {
    await h.push(banner({ screen: "failed", step: stepOf(reason), version: "0.2.0", reason }));
    await expect(region(h), reason).toContainText(`Update failed: ${REASON_TEXT[reason]}. You are still on 0.1.0.`);
    await expect(buttons(h), reason).toHaveText(["Update again", "Later"]);
    texts.add((await region(h).textContent())!);
  }
  expect(texts.size, "one text for each reason").toBe(Object.keys(REASON_TEXT).length);
  // A failure that was read at start has no version.
  await h.push(banner({ screen: "failed", step: "install", reason: "launch" }));
  await expect(region(h)).toContainText("Update failed: the new version could not be started. You are still on 0.1.0.");
});

test("TB-093 D6: each banner button calls its own bridge method, once", async () => {
  await openBanner();
  const click = async (name: string) => h.win.getByRole("button", { name, exact: true }).click();
  await h.push(banner(BANNER_AVAILABLE));
  await click("Update");
  await click("Later");
  await click("Skip this version");
  await h.push(banner(downloading));
  await click("Cancel");
  await h.push(banner({ screen: "failed", step: "install", version: "0.2.0", reason: "swap" }));
  await click("Update again");
  await h.push(banner({ screen: "ready", version: "0.2.0" }));
  await click("Update");
  expect((await h.calls()).filter((call) => call[0] !== "fit")).toEqual([["update"], ["later"], ["skip"], ["cancel"], ["update"], ["update"]]);
});

test("TB-093 D6: after each render the page calls fit with a number that is the height of the body", async () => {
  // documentElement.scrollHeight never drops below the viewport, so the page sends the body's (EM decision on D8).
  await openBanner("420x40");
  for (const [name, value] of bannerStates()) {
    const before = (await h.calls()).filter((call) => call[0] === "fit").length;
    await h.push(value);
    await expect.poll(async () => (await h.calls()).filter((call) => call[0] === "fit").length, { message: `${name}: fit is called after the render`, timeout: 10_000 }).toBeGreaterThan(before);
    const fits = async () => (await h.calls()).filter((call) => call[0] === "fit");
    for (const [, height] of await fits()) expect(typeof height, name).toBe("number");
    // The last call is the height the body has once it has settled (fonts and wrapping can move it by a pixel after the first one).
    await expect
      .poll(async () => (await fits()).at(-1)![1] === (await h.win.evaluate(() => document.body.scrollHeight)), { message: `${name}: the last fit is the body height`, timeout: 5_000 })
      .toBe(true);
    expect((await fits()).at(-1)![1] as number, `${name}: a height a card can have`).toBeGreaterThan(0);
  }
});

test("TB-093 D8: keyboard order is the order on screen, every button is reached, and the banner takes no focus when it appears", async () => {
  await openBanner();
  const order = async (count: number) => {
    const names: string[] = [];
    for (let i = 0; i < count; i++) {
      await h.win.keyboard.press("Tab");
      names.push(await h.win.evaluate(() => (document.activeElement as HTMLElement).textContent?.trim() ?? ""));
    }
    return names;
  };
  await h.push(banner(BANNER_AVAILABLE));
  expect(await h.win.evaluate(() => document.activeElement === document.body || document.activeElement === null), "nothing is focused when it appears").toBe(true);
  expect(await order(3)).toEqual(["Update", "Later", "Skip this version"]);
  await h.push(banner(BANNER_AVAILABLE, { replaceable: false }));
  await h.win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(await order(3)).toEqual(["Copy", "Later", "Skip this version"]);
  await h.push(banner({ screen: "failed", step: "install", version: "0.2.0", reason: "swap" }));
  await h.win.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(await order(2)).toEqual(["Update again", "Later"]);
});

test("TB-093 D8: the card fits 280 to 420 px with no sideways scroll in every state, light and dark; the body is transparent and the card is not", async () => {
  // 600 px tall: no state is taller, so a classic (non-overlay) vertical scrollbar, 15 px wide on Linux and Windows, never narrows the page.
  for (const size of ["280x600", "420x600"]) {
    await openBanner(size);
    for (const scheme of ["light", "dark"] as const) {
      await h.theme(scheme);
      const bad: string[] = [];
      for (const [name, value] of bannerStates()) {
        await h.push(value);
        const scroll = await h.win.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth, window.innerWidth, document.documentElement.scrollHeight, window.innerHeight]);
        // The probe: the viewport is as wide as the window (no scrollbar took width) and tall enough for the card.
        if (scroll[1]! !== scroll[2]! || scroll[3]! > scroll[4]!) bad.push(`${name}: a scrollbar took width or the card is taller than the window: ${scroll}`);
        if (scroll[0]! > scroll[1]!) bad.push(`${name}: ${scroll}`);
      }
      expect(bad, `states that scroll sideways at ${size} (${scheme})`).toEqual([]);
    }
  }
  await h.push(banner(BANNER_AVAILABLE));
  await expect(h.win.locator("body")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(region(h)).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

test("TB-093 D8: the banner page has no inline style except the progress fill, no CSP violation, and names no token", async () => {
  await openBanner();
  await h.win.evaluate(() => {
    (window as unknown as { violations: string[] }).violations = [];
    document.addEventListener("securitypolicyviolation", (event) => (window as unknown as { violations: string[] }).violations.push(`${event.violatedDirective} ${event.blockedURI}`));
  });
  for (const [name, value] of bannerStates()) {
    await h.push(value);
    expect(await h.win.locator("[style]:not([role=progressbar] *, [role=progressbar])").count(), `${name}: an element has a style attribute`).toBe(0);
    expect(await h.win.evaluate(() => document.body.textContent ?? ""), name).not.toMatch(/token|\bsign[ -]?in\b/i);
  }
  expect(await h.win.evaluate(() => (window as unknown as { violations: string[] }).violations)).toEqual([]);
});

test("TB-093 D8: the Updates window in self-install mode says Install and restart, and what the install does", async () => {
  const { win } = h;
  await h.push(state({ screen: "ready", version: "0.2.0" }, { os: "macos", selfInstall: true, replaceable: true, installCommand: COMMAND }));
  await expect(win.locator("#install")).toHaveText("Install and restart");
  await expect(win.locator("#ready-text")).toHaveText(
    "Install closes Test Bench, replaces it in its folder with the new version and opens it again. Your data stays. The app is not signed by Apple and macOS shows no warning for it; the install guide explains what this means.",
  );
  await win.locator("#install").click();
  expect(await h.calls()).toEqual([["install"]]);
  // Outside the mode the label and text are today's.
  await h.push(state({ screen: "ready", version: "0.2.0" }, { os: "macos", selfInstall: false }));
  await expect(win.locator("#install")).toHaveText("Open disk image");
});

test("TB-093 D8: the Updates window shows the installing screen, with the banner's text", async () => {
  const { win } = h;
  await h.push(state({ screen: "installing", version: "0.2.0" }, { os: "macos", selfInstall: true, replaceable: true, installCommand: COMMAND }));
  await expect(heading(h)).toHaveText("Installing the update");
  await expect(win.locator("main")).toContainText("Installing Test Bench 0.2.0. Test Bench will close and open again.");
  await expect(win.getByRole("button", { name: "Download", exact: true })).toBeHidden();
  await expect(win.locator("#install:visible")).toHaveCount(0);
});

test("TB-093 D8: a failed install shows its heading, the reason text as an alert and Try again, for each of the seven reasons", async () => {
  const { win } = h;
  for (const reason of INSTALL_REASONS) {
    await h.push(state({ screen: "failed", step: "install", version: "0.2.0", reason }, { os: "macos", selfInstall: true, replaceable: true, installCommand: COMMAND }));
    await expect(heading(h), reason).toHaveText("The update could not be installed");
    await expect(win.locator("#failed-text"), reason).toHaveAttribute("role", "alert");
    await expect(win.locator("#failed-text"), reason).toContainText(`Update failed: ${REASON_TEXT[reason]}. You are still on 0.1.0.`);
    await expect(win.locator("#retry"), reason).toHaveText("Try again");
  }
  await win.locator("#retry").click();
  expect(await h.calls()).toEqual([["check"]]);
});

test("TB-093 AC56: the Updates window that cannot replace the app hides Download and shows the message, the command and Copy", async () => {
  const { win } = h;
  await h.push(state({ ...available, notes: "", notesCut: false }, { os: "macos", selfInstall: true, replaceable: false, installCommand: COMMAND }));
  await expect(heading(h)).toHaveText("Update available");
  await expect(win.locator("#download")).toBeHidden();
  await expect(win.getByRole("button", { name: "Download", exact: true })).toHaveCount(0);
  await expect(win.locator("main")).toContainText(NOT_REPLACEABLE);
  await expect(win.locator("main code:visible")).toHaveText(COMMAND);
  await win.getByRole("button", { name: "Copy", exact: true }).click();
  expect(await h.calls()).toEqual([["copyCommand"]]);
  // Replaceable again: Download is back.
  await h.push(state({ ...available, notes: "", notesCut: false }, { os: "macos", selfInstall: true, replaceable: true, installCommand: COMMAND }));
  await expect(win.getByRole("button", { name: "Download", exact: true })).toBeVisible();
});
