import { existsSync, readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-054 slice 054a-1, local mode, in a real browser: the environment test account dialog (criteria 54, 60, 73 as a person reaches
// them) and the AI budget ceiling panel on the Integrations tab (criteria 54, 55). What the server refuses, and every refusal code,
// is proved over HTTP in apps/server/src/tb054a-environment.test.ts; here only what a person sees, with the keyboard alone and the
// accessibility sweep. The sign-in check (slice 054a-2: criteria 71, 19, 20) is proved over HTTP with a real browser in
// apps/server/src/tb054a-sign-in.test.ts; its button and result text, as a person reaches them, are at the end of this file against a
// fake app. The shared local server is used; every test makes a project of its own.
test.use({ actionTimeout: 15_000 });
const unique = () => Math.random().toString(36).slice(2, 8);
const CONFIRM = "This environment holds no real personal data";
const SAVED = "Test account saved.";

interface Seed {
  project: string;
  environment: string;
  name: string;
  call: (method: string, path: string, body?: unknown) => Promise<any>;
}

/** Opens a tab of the project; the app remembers its chosen project by id, so a reload follows the navigation. */
async function open(page: Page, project: string, tab: string) {
  await setProject(page, project);
  await page.goto(`/#/projects/${project}?tab=${tab}`);
  await page.reload();
}

/** A project with one environment and, unless `secrets` is false, two `env` secrets scoped to it (A_USER, B_PASS). */
async function setup(page: Page, options: { secrets?: boolean; production?: boolean } = {}): Promise<Seed> {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page) as Seed["call"];
  const project = (await call("POST", "/projects", { name: "Account " + unique() })).id as string;
  const name = "stage" + unique();
  const environment = (await call("POST", `/projects/${project}/environments`, { name, baseUrl: "https://staging.example.test", production: options.production ?? false })).id as string;
  if (options.secrets !== false)
    for (const secret of ["A_USER", "B_PASS"]) await call("PUT", `/projects/${project}/secrets`, { environmentId: environment, name: secret, kind: "env", value: "value-of-" + secret });
  await open(page, project, "environments");
  await expect(page.getByRole("grid", { name: "Environments" })).toBeVisible();
  return { project, environment, name, call };
}

const openDialog = async (page: Page, name: string) => {
  await page.getByRole("button", { name: "Test account for " + name }).click();
  const dialog = page.getByRole("dialog", { name: "Test account for " + name });
  await expect(dialog.getByRole("textbox", { name: "Sign-in path", exact: true })).toBeVisible();
  return dialog;
};

/** The native box is hidden behind its label, so a click goes to the label (as manual-browser.spec does for its switch). */
const tick = (dialog: Locator) => dialog.locator("label", { hasText: CONFIRM }).click();
const text = (dialog: Locator, label: string) => dialog.getByRole("textbox", { name: label, exact: true });
const secretSelect = (dialog: Locator, label: string) => dialog.locator('button[aria-haspopup="listbox"]').filter({ hasText: /./ }).and(dialog.getByRole("button", { name: new RegExp(label + "$") }));

async function fillRecipe(dialog: Locator) {
  await text(dialog, "Sign-in path").fill("/login");
  await text(dialog, "Username field").fill("#user");
  await text(dialog, "Password field").fill("#pass");
  await text(dialog, "Sign-in button").fill("button[type=submit]");
  await text(dialog, "Signed-in marker").fill("#signed-in");
}

/** Picks a secret in one of the two Selects with the mouse. */
async function pick(page: Page, dialog: Locator, label: string, secret: string) {
  await secretSelect(dialog, label).click();
  await page.getByRole("option", { name: secret, exact: true }).click();
  await expect(secretSelect(dialog, label)).toContainText(secret);
}

/** Presses Tab (nothing else) until the control has the focus; fails naming the control when it is never reached. */
async function tabTo(page: Page, control: Locator, what: string, max = 60) {
  for (let step = 0; step < max; step++) {
    if (await control.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`${what} was not reached by Tab in ${max} presses`);
}

test("AC60, AC73: fill the recipe, pick the two secrets, tick the box and save; the names stay in the dialog, the server holds the confirmed account and a reload shows it again", async ({ page }) => {
  const seed = await setup(page);
  const dialog = await openDialog(page, seed.name);
  await fillRecipe(dialog);
  await pick(page, dialog, "Username secret", "A_USER");
  await pick(page, dialog, "Password secret", "B_PASS");
  await tick(dialog);
  await dialog.getByRole("button", { name: "Save test account" }).click();
  await expect(dialog.getByRole("status")).toHaveText(SAVED);
  // The two chosen secret names stay visible after saving (the names, never the values).
  await expect(secretSelect(dialog, "Username secret")).toContainText("A_USER");
  await expect(secretSelect(dialog, "Password secret")).toContainText("B_PASS");
  await expect(dialog.getByRole("button", { name: "Remove test account" })).toBeVisible();
  const stored = (await seed.call("GET", `/environments/${seed.environment}/test-account`)).testAccount;
  expect(stored).toMatchObject({ signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "A_USER", passwordSecret: "B_PASS" });
  expect(stored.confirmedAt, "the save confirmed the environment").toBeTruthy();
  // No value of either secret is anywhere on the page.
  await expect(page.locator("body")).not.toContainText("value-of-");
  await page.reload();
  const again = await openDialog(page, seed.name);
  await expect(text(again, "Sign-in path")).toHaveValue("/login");
  await expect(secretSelect(again, "Username secret")).toContainText("A_USER");
  await expect(again.getByRole("checkbox", { name: CONFIRM })).toBeChecked();
});

test("AC60: without the personal-data box Save stays disabled, and ticking it enables Save (the server refuses a save without it too, see the API tests)", async ({ page }) => {
  const seed = await setup(page);
  const dialog = await openDialog(page, seed.name);
  await fillRecipe(dialog);
  await pick(page, dialog, "Username secret", "A_USER");
  await pick(page, dialog, "Password secret", "B_PASS");
  const save = dialog.getByRole("button", { name: "Save test account" });
  await expect(dialog.getByRole("checkbox", { name: CONFIRM })).not.toBeChecked();
  await expect(save).toBeDisabled();
  await tick(dialog);
  await expect(save).toBeEnabled();
  await tick(dialog);
  await expect(save).toBeDisabled();
  expect((await seed.call("GET", `/environments/${seed.environment}/test-account`)).testAccount, "nothing was saved").toBeNull();
});

test("AC60: an environment with fewer than two of its own env secrets says to add them first and cannot be saved", async ({ page }) => {
  const seed = await setup(page, { secrets: false });
  // A project-wide secret does not belong to the environment, so it is not offered.
  await seed.call("PUT", `/projects/${seed.project}/secrets`, { name: "WIDE_ONE", kind: "env", value: "value-of-wide" });
  const dialog = await openDialog(page, seed.name);
  await expect(dialog.getByText(`Add the two secrets for ${seed.name} on the Secrets tab first.`)).toBeVisible();
  await fillRecipe(dialog);
  await tick(dialog);
  await expect(dialog.getByRole("button", { name: "Save test account" })).toBeDisabled();
  await secretSelect(dialog, "Username secret").click();
  await expect(page.getByRole("option", { name: "WIDE_ONE" })).toHaveCount(0);
});

test("AC60: a production environment has no test-account button", async ({ page }) => {
  const seed = await setup(page, { production: true });
  await expect(page.getByRole("row", { name: new RegExp(seed.name) })).toBeVisible();
  await expect(page.getByRole("button", { name: "Test account for " + seed.name })).toHaveCount(0);
});

test("AC60: after a change of base URL the dialog asks to confirm again, and its box starts empty", async ({ page }) => {
  const seed = await setup(page);
  await seed.call("PUT", `/environments/${seed.environment}/test-account`, {
    signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button", signedInMarker: "#in", usernameSecret: "A_USER", passwordSecret: "B_PASS", noPersonalData: true,
  });
  await seed.call("PATCH", `/environments/${seed.environment}`, { baseUrl: "https://moved.example.test" });
  await page.reload();
  const dialog = await openDialog(page, seed.name);
  await expect(dialog.getByText(/^Confirm again:/)).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: CONFIRM })).not.toBeChecked();
  await expect(dialog.getByRole("button", { name: "Save test account" })).toBeDisabled();
  await tick(dialog);
  await dialog.getByRole("button", { name: "Save test account" }).click();
  await expect(dialog.getByRole("status")).toHaveText(SAVED);
  await expect(dialog.getByText(/^Confirm again:/)).toHaveCount(0);
  expect((await seed.call("GET", `/environments/${seed.environment}/test-account`)).testAccount.confirmedAt).toBeTruthy();
});

test("AC60: Remove test account asks first, then clears the account and the dialog", async ({ page }) => {
  const seed = await setup(page);
  await seed.call("PUT", `/environments/${seed.environment}/test-account`, {
    signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button", signedInMarker: "#in", usernameSecret: "A_USER", passwordSecret: "B_PASS", noPersonalData: true,
  });
  const dialog = await openDialog(page, seed.name);
  await dialog.getByRole("button", { name: "Remove test account" }).click();
  const confirm = page.getByRole("dialog", { name: "Remove test account", exact: true });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Remove test account" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Test account removed.");
  await expect(dialog.getByRole("button", { name: "Remove test account" })).toHaveCount(0);
  expect((await seed.call("GET", `/environments/${seed.environment}/test-account`)).testAccount).toBeNull();
});

test("AC60: the whole dialog works with the keyboard alone and has no accessibility violation, empty and saved", async ({ page }) => {
  const seed = await setup(page);
  // Open it from the row button with the keyboard.
  const trigger = page.getByRole("button", { name: "Test account for " + seed.name });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Test account for " + seed.name });
  await expect(text(dialog, "Sign-in path")).toBeVisible();
  await axe(page);
  for (const [label, value] of [["Sign-in path", "/login"], ["Username field", "#user"], ["Password field", "#pass"], ["Sign-in button", "button[type=submit]"], ["Signed-in marker", "#signed-in"]] as const) {
    await tabTo(page, text(dialog, label), label);
    await page.keyboard.type(value);
    await expect(text(dialog, label)).toHaveValue(value);
  }
  // Enter opens a Select's list and picks the focused option; Arrow Down moves to the next one (the secrets list in name order).
  await tabTo(page, secretSelect(dialog, "Username secret"), "the Username secret select");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  await expect(page.getByRole("option", { name: "A_USER", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await tabTo(page, secretSelect(dialog, "Password secret"), "the Password secret select");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("option", { name: "A_USER", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(secretSelect(dialog, "Password secret")).toContainText("B_PASS");
  const box = dialog.getByRole("checkbox", { name: CONFIRM });
  await tabTo(page, box, "the personal-data box");
  await page.keyboard.press("Space");
  await expect(box).toBeChecked();
  const save = dialog.getByRole("button", { name: "Save test account" });
  await tabTo(page, save, "the Save test account button");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText(SAVED);
  expect((await seed.call("GET", `/environments/${seed.environment}/test-account`)).testAccount).toMatchObject({ usernameSecret: "A_USER", passwordSecret: "B_PASS", signInPath: "/login" });
  // The focus stays inside the dialog after a keyboard save, so Escape and Tab still reach it.
  expect(await page.evaluate(() => document.activeElement?.tagName), "the focus after the save").not.toBe("BODY");
  await axe(page);
  // Escape closes the dialog and the focus goes back to the row button.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

// ---------------------------------------------------------------- the AI budget ceiling panel

const projectOnIntegrations = async (page: Page) => {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page) as Seed["call"];
  const project = (await call("POST", "/projects", { name: "Ceiling " + unique() })).id as string;
  await open(page, project, "integrations");
  await expect(page.getByRole("button", { name: "Save ceiling" })).toBeVisible();
  return { project, call };
};

test("AC54: the AI budget ceiling panel shows 50 first, saves 5 (and 2,5 with a comma) and the server holds the value", async ({ page }) => {
  const { project, call } = await projectOnIntegrations(page);
  const field = page.getByRole("textbox", { name: "Ceiling (USD)" });
  await expect(field).toHaveValue("50");
  await field.fill("5");
  await page.getByRole("button", { name: "Save ceiling" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Ceiling saved." })).toBeVisible();
  expect(await call("GET", `/projects/${project}/ai-budget`)).toEqual({ ceiling: 5 });
  await field.fill("2,5");
  await page.getByRole("button", { name: "Save ceiling" }).click();
  await expect.poll(async () => (await call("GET", `/projects/${project}/ai-budget`)).ceiling, { timeout: 15_000, message: "the server holds 2.5" }).toBe(2.5);
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Ceiling (USD)" })).toHaveValue("2.5");
});

test("AC55: 60, 0.4 and a word show the range message at the field, nothing is saved and the stored ceiling stays", async ({ page }) => {
  const { project, call } = await projectOnIntegrations(page);
  const field = page.getByRole("textbox", { name: "Ceiling (USD)" });
  await field.fill("5");
  await page.getByRole("button", { name: "Save ceiling" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Ceiling saved." })).toBeVisible();
  for (const value of ["60", "0.4", "lots"]) {
    await field.fill(value);
    await page.getByRole("button", { name: "Save ceiling" }).click();
    await expect(page.getByText("Enter an amount in US dollars from 0.5 to 50, like 2.5.")).toBeVisible();
    await expect(field).toHaveAttribute("aria-invalid", "true");
    expect(await call("GET", `/projects/${project}/ai-budget`), value).toEqual({ ceiling: 5 });
  }
  await axe(page);
});

// ---------------------------------------------------------------- 054a-2: Check sign-in, against a fake app on this computer

/** A sign-in form (#user, #pass, button) and a home page whose #signed-in marker shows only with the session cookie and the page's own token. */
async function fakeApp(user: string, pass: string): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://app.test").pathname;
    const html = (body: string, headers: Record<string, string> = {}) => {
      response.writeHead(200, { "Content-Type": "text/html", ...headers });
      response.end(`<!doctype html><meta charset="utf-8">${body}`);
    };
    if (path === "/login" && request.method === "GET")
      return html('<title>Sign in</title><form method="post" action="/login"><input id="user" name="user"><input id="pass" name="pass" type="password"><button type="submit">Sign in</button></form>');
    if (path === "/login" && request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      return void request.on("end", () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (form.get("user") !== user || form.get("pass") !== pass) return html("<title>Sign in</title><p>Wrong user name or password.</p>");
        html('<script>localStorage.setItem("tok", "1"); location.replace("/home")</script>', { "Set-Cookie": "sid=ok; HttpOnly; Path=/; SameSite=Lax" });
      });
    }
    if (path === "/home") {
      const signedIn = /(?:^|; )sid=ok/.test(String(request.headers.cookie ?? ""));
      return html(`<title>Home</title>${signedIn ? '<p id="signed-in" hidden>Signed in</p>' : "<p>Signed out</p>"}<script>if (localStorage.getItem("tok")) { const m = document.getElementById("signed-in"); if (m) m.hidden = false }</script>`);
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

/** A project whose environment sits on the fake app, with the two secrets and a saved, confirmed recipe made through the API (no "saved" message in the dialog). */
async function checkSetup(page: Page, options: { password?: string; passwordField?: string } = {}) {
  const user = "e2e-user-" + unique();
  const pass = "e2e-pass-" + unique();
  const app = await fakeApp(user, pass);
  await page.goto("/?token=" + TOKEN);
  const call = caller(page) as Seed["call"];
  const project = (await call("POST", "/projects", { name: "Check " + unique() })).id as string;
  const name = "stage" + unique();
  const environment = (await call("POST", `/projects/${project}/environments`, { name, baseUrl: app.origin })).id as string;
  await call("PUT", `/projects/${project}/secrets`, { environmentId: environment, name: "A_USER", kind: "env", value: user });
  await call("PUT", `/projects/${project}/secrets`, { environmentId: environment, name: "B_PASS", kind: "env", value: options.password ?? pass });
  await call("PUT", `/environments/${environment}/test-account`, {
    signInPath: "/login", usernameField: "#user", passwordField: options.passwordField ?? "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "A_USER", passwordSecret: "B_PASS", noPersonalData: true,
  });
  await open(page, project, "environments");
  await expect(page.getByRole("grid", { name: "Environments" })).toBeVisible();
  return { app, name, project, environment, user, pass, call };
}

const CHECKING = "Checking sign-in…";
/** The result region's text; while a check runs it holds "Checking sign-in…", which is no answer. */
const statusText = async (dialog: Locator) => (await dialog.getByRole("status").innerText()).trim();
const answered = async (dialog: Locator) => {
  const text = await statusText(dialog);
  return text !== "" && text !== CHECKING;
};

/** The answer text of a check (the account was saved through the API, so no "saved" message is in the region first). A named skip when the computer has no browser. */
async function result(dialog: Locator): Promise<string> {
  await expect.poll(() => answered(dialog), { timeout: 120_000, message: "the check answered with text in the status region" }).toBe(true);
  const text = await statusText(dialog);
  test.skip(/Install Google Chrome or Microsoft Edge/.test(text), "no Chromium-family browser is found on this computer (the product's own discovery): " + text);
  return text;
}

test("AC71: an account with the dialog's Check sign-in button is signed in by keyboard alone: the status says so, the button is back, no value is on the page and no run folder is left", async ({ page }) => {
  test.setTimeout(180_000);
  const seed = await checkSetup(page);
  try {
    const dialog = await openDialog(page, seed.name);
    const button = dialog.getByRole("button", { name: "Check sign-in", exact: true });
    await tabTo(page, button, "the Check sign-in button");
    await page.keyboard.press("Enter");
    const text = await result(dialog);
    expect(text).toBe("Signed in. A new browser was also signed in from the saved session.");
    await expect(button).toBeEnabled();
    await expect(page.locator("body")).not.toContainText(seed.pass);
    await expect(page.locator("body")).not.toContainText(seed.user);
    await axe(page);
    // The server's run folder of the check is gone (the data directory is the one the config made).
    expect((existsSync(join(process.env.TB_E2E_SCRATCH!, "data", "sign-in")) ? readdirSync(join(process.env.TB_E2E_SCRATCH!, "data", "sign-in")) : []), "no run folder is left").toEqual([]);
  } finally {
    await new Promise((done) => seed.app.server.close(done));
  }
});

test("AC71: the Check sign-in button is only there once an account is saved, and while the check runs it reads Checking sign-in… and is disabled", async ({ page }) => {
  test.setTimeout(180_000);
  const seed = await checkSetup(page);
  try {
    // An environment without a saved account has the dialog but no Check sign-in button. It is made now, so the page loads again to list it.
    const other = (await seed.call("POST", `/projects/${seed.project}/environments`, { name: "bare" + unique(), baseUrl: seed.app.origin })).name as string;
    await open(page, seed.project, "environments");
    await expect(page.getByRole("row", { name: new RegExp(other) })).toBeVisible();
    const bare = await openDialog(page, other);
    await expect(bare.getByRole("button", { name: "Check sign-in" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(bare).toBeHidden();
    const dialog = await openDialog(page, seed.name);
    await dialog.getByRole("button", { name: "Check sign-in", exact: true }).click();
    // The two runs of the browser take seconds; the pending state is visible meanwhile, or the answer came first (a browser-less computer answers at once).
    const pending = dialog.getByRole("button", { name: CHECKING });
    await expect.poll(async () => ((await pending.count()) > 0 ? "pending" : (await answered(dialog)) ? "answered" : "none"), { timeout: 30_000, message: "the button went pending, or the check answered" }).not.toBe("none");
    if ((await pending.count()) > 0) await expect(pending).toBeDisabled();
    await result(dialog);
    await expect(dialog.getByRole("button", { name: "Check sign-in", exact: true })).toBeEnabled();
  } finally {
    await new Promise((done) => seed.app.server.close(done));
  }
});

test("AC20: a wrong password and a missing password field each end in a sentence in the status region that is not the success text, and the button works again", async ({ page }) => {
  test.setTimeout(240_000);
  for (const options of [{ password: "not the password" }, { passwordField: "#no-such-field" }]) {
    const seed = await checkSetup(page, options);
    try {
      const dialog = await openDialog(page, seed.name);
      await dialog.getByRole("button", { name: "Check sign-in", exact: true }).click();
      const text = await result(dialog);
      expect(text).not.toContain("Signed in.");
      if ("passwordField" in options) expect(text, "field-not-found names the field").toBe("The password field was not found on the sign-in page. Check its selector, then check again.");
      else expect(text, "a wrong password ends at the marker").toBe("The browser did not show the signed-in marker after signing in. Check the two secrets and the marker selector, then check again.");
      for (const secret of [seed.pass, seed.user, "not the password"]) expect(text).not.toContain(secret);
      await expect(dialog.getByRole("button", { name: "Check sign-in", exact: true })).toBeEnabled();
    } finally {
      await new Promise((done) => seed.app.server.close(done));
    }
  }
});
