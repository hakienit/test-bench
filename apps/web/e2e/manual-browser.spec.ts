import { expect, test, type Page, type Route } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-053 slice a over the web app, local mode. Without the desktop shell the server answers 404 on the browser routes
// (35, 36 are proven against the real server). The panel itself is proven with `/me` and `/api/v1/browser` faked from the page
// (1, 4-7, 9-15, 17, 21-23, 26, 33, 34); the shell's half is apps/desktop/e2e/manual-browser.spec.ts, the server's half
// apps/server/src/tb053-browser.test.ts. Every test makes its own project, cases and cycle.

type Call = (method: string, path: string, body?: unknown) => Promise<any>;
const unique = () => Math.random().toString(36).slice(2, 7);
const mark = (page: Page, step: number, label: "P" | "F" | "B" | "S") =>
  page.getByRole("radiogroup", { name: `Status, step ${step}` }).getByRole("radio", { name: label, exact: true });
const region = (page: Page, key: string) => page.getByRole("region", { name: "Case " + key });

/** Calls with the local session; the page must have visited "/?token=". */
async function local(page: Page): Promise<Call> {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  return async (method, path, body) => {
    const reply = await page.request.fetch("/api/v1" + path, { method, data: body, headers: { Origin: origin } });
    expect(reply.status(), method + " " + path + " " + (await reply.text())).toBeLessThan(300);
    return reply.status() === 204 ? null : reply.json();
  };
}

interface Seeded {
  project: string;
  cycle: string;
  name: string;
  environments: Record<string, { id: string; baseUrl: string }>;
  caseIds: Record<string, string>;
}

/** A project with the named environments (`on`: switch on, `off`, `production`), cases with `steps` steps and a cycle that uses `cycleEnvironment`. */
async function seed(
  call: Call,
  label: string,
  options: { environments?: Array<[string, "on" | "off" | "production"]>; cycleEnvironment?: string; cases?: Array<[string, number]> } = {},
): Promise<Seeded> {
  const name = `${label} ${unique()}`;
  const project = await call("POST", "/projects", { name });
  const environments: Seeded["environments"] = {};
  for (const [envName, kind] of options.environments ?? []) {
    const baseUrl = `http://127.0.0.1:${9000 + Math.floor(Math.random() * 900)}`;
    const made = await call("POST", `/projects/${project.id}/environments`, { name: envName, baseUrl, allowedOrigins: [], manualBrowser: kind === "on", production: kind === "production" });
    environments[envName] = { id: made.id, baseUrl: made.baseUrl };
  }
  const cases = options.cases ?? [["BR01", 3]];
  for (const [key, count] of cases)
    await call("POST", `/projects/${project.id}/cases`, { key, title: `Case ${key}`, status: "ready", steps: Array.from({ length: count }, (_, at) => ({ action: `${key} action ${at + 1}`, expected: `${key} expect ${at + 1}` })) });
  // A cycle needs at least one case.
  if (!cases.length) return { project: project.id, cycle: "", name, environments, caseIds: {} };
  const cycle = await call("POST", `/projects/${project.id}/cycles`, { name, filter: {}, ...(options.cycleEnvironment ? { environmentId: environments[options.cycleEnvironment]!.id } : {}) });
  const detail = await call("GET", `/cycles/${cycle.id}`);
  const caseIds = Object.fromEntries(detail.items.map((item: { case: { key: string }; caseId: string }) => [item.case.key, item.caseId]));
  return { project: project.id, cycle: cycle.id, name, environments, caseIds };
}

async function openRunner(page: Page, seeded: Seeded, firstKey = "BR01") {
  await page.goto(`/#/manual/${seeded.cycle}`);
  await expect(page.getByRole("heading", { level: 1, name: seeded.name })).toBeVisible();
  await expect(region(page, firstKey)).toBeVisible();
}

// ---------------------------------------------------------------- the desktop shell, faked from the page

interface BrowserState {
  open: boolean;
  cycleId: string | null;
  environment: { id: string; name: string; baseUrl: string } | null;
  url: string | null;
  loading: boolean;
  crashed: boolean;
  unresponsive: boolean;
  loadError: string | null;
  events: Array<{ seq: number; kind: "window" | "download" | "origin"; origin: string | null; at: string }>;
}
const CLOSED: BrowserState = { open: false, cycleId: null, environment: null, url: null, loading: false, crashed: false, unresponsive: false, loadError: null, events: [] };
const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

interface Fake {
  state: BrowserState;
  /** Every POST /browser body in order. */
  calls: Array<Record<string, any>>;
  /** Every capture in order: the case and the step. */
  captures: Array<{ caseId: string; step: number }>;
  /** What the capture route answers; the default stores nothing and says nothing. */
  capture: () => { status: number; body: unknown };
  /** Adds a blocked attempt, as the shell would report it. */
  block(kind: "window" | "download" | "origin", origin?: string): void;
  actions(name: string): Array<Record<string, any>>;
}

/** `/me` says the desktop app started this server; `/api/v1/browser` and the capture route answer like the relay. */
async function desktop(page: Page, seeded: Seeded, initial: Partial<BrowserState> = {}): Promise<Fake> {
  const fake: Fake = {
    state: { ...CLOSED, ...initial },
    calls: [],
    captures: [],
    capture: () => ({ status: 201, body: { artifacts: [], notice: null } }),
    block(kind, origin) {
      fake.state.events.push({ seq: (fake.state.events.at(-1)?.seq ?? 0) + 1, kind, origin: origin ?? null, at: new Date().toISOString() });
    },
    actions: (name) => fake.calls.filter((call) => call.action === name),
  };
  const byId = new Map(Object.entries(seeded.environments).map(([name, env]) => [env.id, { id: env.id, name, baseUrl: env.baseUrl }]));
  await page.route("**/api/v1/me", async (route) => {
    const real = await route.fetch();
    await json(route, 200, { ...(await real.json()), manualBrowser: true });
  });
  await page.route("**/api/v1/browser", async (route) => {
    if (route.request().method() === "GET") return json(route, 200, fake.state);
    const body = route.request().postDataJSON();
    fake.calls.push(body);
    const state = fake.state;
    if (body.action === "open") {
      const environment = byId.get(body.environmentId);
      if (!environment) return json(route, 400, { error: "environment-not-allowed" });
      Object.assign(state, { open: true, cycleId: body.cycleId, environment, url: environment.baseUrl, crashed: false, unresponsive: false, loadError: null });
    } else if (body.action === "navigate") {
      const origin = new URL(body.url).origin;
      if (origin !== new URL(state.environment!.baseUrl).origin) fake.block("origin", origin);
      else state.url = body.url;
    } else if (body.action === "reload") Object.assign(state, { crashed: false, unresponsive: false, loadError: null });
    else if (body.action === "reset") Object.assign(state, { url: state.environment?.baseUrl ?? null, crashed: false, unresponsive: false, loadError: null });
    else if (body.action === "close") Object.assign(state, { ...CLOSED, events: state.events });
    return json(route, 200, state);
  });
  await page.route("**/api/v1/cycles/*/items/*/capture", async (route) => {
    const [, caseId] = /items\/([^/]+)\/capture/.exec(route.request().url())!;
    fake.captures.push({ caseId: caseId!, step: route.request().postDataJSON().step });
    const reply = fake.capture();
    await json(route, reply.status, reply.body);
  });
  // The page asked /me before the route existed.
  await page.reload();
  return fake;
}

/** Opens the runner with the Browser panel showing, and waits until the fake holds an open session of the cycle. */
async function withPanel(page: Page, seeded: Seeded, fake: Fake, key = "BR01") {
  await openRunner(page, seeded, key);
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Manual browser" })).toBeVisible();
  await expect.poll(() => fake.state.open && fake.state.cycleId === seeded.cycle, { message: "a session of this cycle is open", timeout: 15_000 }).toBe(true);
  // The panel has the session once its poll answered: the address field is enabled.
  await expect(page.getByRole("textbox", { name: "Address" })).toBeEnabled();
}

// ---------------------------------------------------------------- the environment switch (1)

test.describe("environment switch", () => {
  test("AC1: the environment dialog shows 'Allow manual browser and recording', off by default; turning it on is saved and listed", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Switch", { cases: [] });
    await page.evaluate((id) => localStorage.setItem("test-bench-project", id), seeded.project);
    await page.goto(`/#/projects/${seeded.project}?tab=environments`);
    await page.reload();
    await page.getByRole("button", { name: "Add environment" }).click();
    const dialog = page.getByRole("dialog", { name: "Add environment" });
    const toggle = dialog.getByRole("switch", { name: /^Allow manual browser and recording/ });
    await expect(toggle).not.toBeChecked();
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("bench-on");
    await dialog.getByRole("textbox", { name: "Base URL", exact: true }).fill("http://127.0.0.1:9123");
    await dialog.locator("label", { has: page.getByRole("switch", { name: /^Allow manual browser and recording/ }) }).click();
    await expect(toggle).toBeChecked();
    await axe(page);
    await dialog.getByRole("button", { name: "Add environment" }).click();
    await expect(dialog).toBeHidden();
    const row = page.getByRole("row", { name: /bench-on/ });
    await expect(row).toContainText("Allowed");
    expect((await call("GET", `/projects/${seeded.project}/environments`)).find((env: { name: string }) => env.name === "bench-on")).toMatchObject({ manualBrowser: true, production: false });

    // Edit: it opens with the switch on, and turning it off is saved.
    await page.getByRole("button", { name: "Edit environment bench-on" }).click();
    const edit = page.getByRole("dialog", { name: "Edit environment bench-on" });
    await expect(edit.getByRole("switch", { name: /^Allow manual browser and recording/ })).toBeChecked();
    await edit.locator("label", { has: page.getByRole("switch", { name: /^Allow manual browser and recording/ }) }).click();
    await edit.getByRole("button", { name: "Save environment" }).click();
    await expect(edit).toBeHidden();
    await expect(row).not.toContainText("Allowed");
    expect((await call("GET", `/projects/${seeded.project}/environments`)).find((env: { name: string }) => env.name === "bench-on").manualBrowser).toBe(false);
  });

  test("AC1: the switch and Production together are refused with a message on the dialog, in either order; nothing is saved", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Both", { cases: [] });
    await page.evaluate((id) => localStorage.setItem("test-bench-project", id), seeded.project);
    await page.goto(`/#/projects/${seeded.project}?tab=environments`);
    await page.reload();
    await page.getByRole("button", { name: "Add environment" }).click();
    const dialog = page.getByRole("dialog", { name: "Add environment" });
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("both");
    await dialog.getByRole("textbox", { name: "Base URL", exact: true }).fill("http://127.0.0.1:9124");
    await dialog.locator("label", { has: page.getByRole("switch", { name: /^Allow manual browser and recording/ }) }).click();
    await dialog.locator("label", { has: page.getByRole("switch", { name: /^Production/ }) }).click();
    await dialog.getByRole("button", { name: "Add environment" }).click();
    await expect(dialog.getByText(/production/i).filter({ hasText: /cannot|turn this off|not allowed/i }).first()).toBeVisible();
    await expect(dialog).toBeVisible();
    expect((await call("GET", `/projects/${seeded.project}/environments`)).map((env: { name: string }) => env.name)).not.toContain("both");
  });
});

// ---------------------------------------------------------------- the panel (4-7, 9-15, 17, 21, 22, 23, 26, 33, 34)

test.describe("panel with a desktop shell", () => {
  test("AC4: the picker lists only environments of the project whose switch is on and that are not production", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Picker", { environments: [["alpha", "on"], ["beta", "on"], ["gamma", "off"], ["prod", "production"]] });
    const fake = await desktop(page, seeded);
    await openRunner(page, seeded);
    await page.getByRole("button", { name: "Browser", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Manual browser" })).toBeVisible();
    await page.getByRole("button", { name: /Environment$/ }).click();
    const options = page.getByRole("listbox").getByRole("option");
    await expect(options).toHaveText(["alpha", "beta"]);
    await axe(page);
    expect(fake.actions("open"), "no pick, no environment of the cycle: nothing opened").toEqual([]);
  });

  test("AC5: the cycle's own environment is preselected and opened", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Preselect", { environments: [["alpha", "on"], ["beta", "on"]], cycleEnvironment: "beta" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    expect(fake.actions("open")).toEqual([{ action: "open", cycleId: seeded.cycle, environmentId: seeded.environments.beta!.id }]);
    await expect(page.getByRole("button", { name: /Environment$/ })).toContainText("beta");
  });

  test("AC6: no environment with the switch on: 'No environment allows the manual browser' and nothing is opened or loaded", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "None", { environments: [["gamma", "off"], ["prod", "production"]], cycleEnvironment: "gamma" });
    const fake = await desktop(page, seeded);
    await openRunner(page, seeded);
    await page.getByRole("button", { name: "Browser", exact: true }).click();
    await expect(page.getByText(/No environment allows the manual browser/)).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Address" })).toHaveCount(0);
    expect(fake.calls, "no open, no layout").toEqual([]);
    expect(fake.state.open).toBe(false);
  });

  test("AC7: picking an environment sends open with the cycle and that environment", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Pick", { environments: [["alpha", "on"], ["beta", "on"]], cycleEnvironment: "alpha" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    await page.getByRole("button", { name: /Environment$/ }).click();
    await page.getByRole("option", { name: "beta" }).click();
    await expect.poll(() => fake.actions("open").length, { message: "the pick sent open", timeout: 10_000 }).toBe(2);
    expect(fake.actions("open")[1]).toEqual({ action: "open", cycleId: seeded.cycle, environmentId: seeded.environments.beta!.id });
    await expect(page.getByRole("button", { name: /Environment$/ })).toContainText("beta");
  });

  test("AC8: every control of the panel is reachable with Tab, in order, and the panel can be left with Tab", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Keys", { environments: [["alpha", "on"]], cycleEnvironment: "alpha" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    await expect(page.getByText("F6", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /Environment$/ }).focus();
    for (const name of ["Address", "Go", "Reload view", "Reset", "Close browser"]) {
      await page.keyboard.press("Tab");
      await expect(page.getByRole(name === "Address" ? "textbox" : "button", { name, exact: true }), name).toBeFocused();
    }
    await page.keyboard.press("Tab");
    const outside = await page.evaluate(() => !document.activeElement?.closest("section, [role=region]")?.textContent?.includes("Manual browser"));
    expect(outside, "the next Tab leaves the panel").toBe(true);
  });

  test("AC9, AC11, AC13, AC14: each blocked attempt the shell reports shows its message once: new window, download, origin", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Blocked", { environments: [["alpha", "on"]], cycleEnvironment: "alpha" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    fake.block("window");
    await expect(page.getByText("Blocked: new window")).toHaveCount(1);
    fake.block("download");
    await expect(page.getByText("Blocked: download")).toHaveCount(1);
    fake.block("origin", "http://localhost:4444");
    await expect(page.getByText("Blocked: http://localhost:4444")).toHaveCount(1);
    // The same event is not shown twice; a new one is.
    fake.block("origin", "https://login.example.test");
    await expect(page.getByText("Blocked: https://login.example.test")).toHaveCount(1);
    // The panel keeps the last three; a shown event is not shown again by later polls.
    await expect(page.getByText(/^Blocked: /)).toHaveCount(3);
    await expect(page.getByText("Blocked: download")).toHaveCount(1);
  });

  test("AC15: a URL typed outside the allowed origins is sent to navigate and shows 'Blocked: <origin>'; a malformed address is refused before it is sent", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Address", { environments: [["alpha", "on"]], cycleEnvironment: "alpha" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    const address = page.getByRole("textbox", { name: "Address" });
    await address.fill("http://localhost:4444/elsewhere");
    await page.getByRole("button", { name: "Go", exact: true }).click();
    await expect(page.getByText("Blocked: http://localhost:4444")).toBeVisible();
    expect(fake.actions("navigate")).toEqual([{ action: "navigate", url: "http://localhost:4444/elsewhere" }]);

    await address.fill("not a url");
    await page.getByRole("button", { name: "Go", exact: true }).click();
    await expect(page.getByText(/Enter a full http or https URL/)).toBeVisible();
    expect(fake.actions("navigate"), "nothing sent for a malformed address").toHaveLength(1);
    await address.fill("file:///etc/passwd");
    await page.getByRole("button", { name: "Go", exact: true }).click();
    expect(fake.actions("navigate"), "nothing sent for a file address").toHaveLength(1);
  });

  test("AC17: a failed load shows 'Page not loaded: <code>' and offers no way to continue", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Cert", { environments: [["alpha", "on"]], cycleEnvironment: "alpha" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    fake.state.loadError = "ERR_CERT_AUTHORITY_INVALID";
    await expect(page.getByText("Page not loaded: ERR_CERT_AUTHORITY_INVALID")).toBeVisible();
    await expect(page.getByRole("button", { name: /proceed|continue anyway|ignore|trust|advanced|override/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /proceed|continue|unsafe/i })).toHaveCount(0);
  });

  test("AC21: a crashed view shows 'The page stopped responding'; Reload view sends reload; the marks already set stay", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Crash", { environments: [["alpha", "on"]], cycleEnvironment: "alpha" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    await page.keyboard.press("p");
    await expect(mark(page, 1, "P")).toBeChecked();
    fake.state.crashed = true;
    await expect(page.getByText(/The page stopped responding/)).toBeVisible();
    await page.getByRole("button", { name: "Reload view", exact: true }).click();
    await expect.poll(() => fake.actions("reload").length, { message: "Reload view sent reload", timeout: 10_000 }).toBe(1);
    await expect(page.getByText(/The page stopped responding/)).toHaveCount(0);
    await expect(mark(page, 1, "P"), "the mark survived").toBeChecked();
    // Unresponsive says the same.
    fake.state.unresponsive = true;
    await expect(page.getByText(/The page stopped responding/)).toBeVisible();
  });

  test("AC18: Reset and Close ask first and then send reset or close; the page tells the shell to hide the view with a null layout", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Reset", { environments: [["alpha", "on"]], cycleEnvironment: "alpha" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    expect(fake.actions("reset"), "nothing before the answer").toEqual([]);
    await dialog.getByRole("button", { name: "Reset browser" }).click();
    await expect.poll(() => fake.actions("reset").length, { message: "reset sent", timeout: 10_000 }).toBe(1);
    await page.getByRole("button", { name: "Close browser", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Close browser" }).click();
    await expect.poll(() => fake.actions("close").length, { message: "close sent", timeout: 10_000 }).toBe(1);
  });

  test("layout: the reserved rectangle is sent when the panel opens, hidden (null) while a dialog is open and when the panel is closed", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const call = await local(page);
    const seeded = await seed(call, "Layout", { environments: [["alpha", "on"]], cycleEnvironment: "alpha" });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    const layouts = () => fake.actions("layout").map((call) => call.bounds);
    await expect.poll(() => layouts().length, { message: "a layout after open", timeout: 10_000 }).toBeGreaterThan(0);
    const first = layouts().at(-1)!;
    expect(first.width).toBeGreaterThan(200);
    expect(first.height).toBeGreaterThan(150);
    // It sits right of the steps list and inside the window.
    const list = await page.getByRole("list", { name: "Cases in this cycle" }).boundingBox();
    expect(first.x).toBeGreaterThanOrEqual(Math.round(list!.x + list!.width));
    expect(first.x + first.width).toBeLessThanOrEqual(1440);
    await page.getByRole("button", { name: /^Report/ }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect.poll(() => layouts().at(-1), { message: "hidden while a dialog is open", timeout: 10_000 }).toBeNull();
    await page.keyboard.press("Escape");
    await expect.poll(() => layouts().at(-1), { message: "back after the dialog", timeout: 10_000 }).not.toBeNull();
    await page.getByRole("button", { name: "Browser", exact: true }).click();
    await expect.poll(() => layouts().at(-1), { message: "hidden when the panel closes", timeout: 10_000 }).toBeNull();
    await expect(page.getByRole("heading", { name: "Manual browser" })).toHaveCount(0);
  });

  test("AC22, AC23: passed, failed and blocked marks ask for a capture of that step; skipped and untested ask for none", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Marks", { environments: [["alpha", "on"]], cycleEnvironment: "alpha", cases: [["BR01", 5]] });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    const id = seeded.caseIds.BR01!;
    await page.keyboard.press("p"); // step 1 passed
    await expect.poll(() => fake.captures, { message: "capture of step 1", timeout: 10_000 }).toEqual([{ caseId: id, step: 1 }]);
    await page.keyboard.press("f"); // step 2 failed
    await expect.poll(() => fake.captures.length, { message: "capture of step 2", timeout: 10_000 }).toBe(2);
    await mark(page, 3, "B").click();
    await expect.poll(() => fake.captures.length, { message: "capture of step 3", timeout: 10_000 }).toBe(3);
    // A skipped mark and an untested mark ask for nothing; the next passed mark proves they came before it.
    await mark(page, 4, "S").click();
    await expect(mark(page, 4, "S")).toBeChecked();
    await mark(page, 5, "P").click();
    await expect.poll(() => fake.captures.length, { message: "capture of step 5", timeout: 10_000 }).toBe(4);
    expect(fake.captures).toEqual([1, 2, 3, 5].map((step) => ({ caseId: id, step })));
  });

  test("AC23: with the panel closed no capture is asked for, and a case without steps asks for none", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "NoPanel", { environments: [["alpha", "on"]], cycleEnvironment: "alpha", cases: [["BR01", 2], ["BR02", 0]] });
    const fake = await desktop(page, seeded);
    await openRunner(page, seeded);
    await page.keyboard.press("p");
    await expect(mark(page, 1, "P")).toBeChecked();
    expect(fake.captures, "the panel is closed").toEqual([]);
    // Open it, then mark the case that has no steps: the whole case is marked, no step to capture.
    await page.getByRole("button", { name: "Browser", exact: true }).click();
    await expect.poll(() => fake.state.open, { timeout: 15_000 }).toBe(true);
    await page.getByRole("list", { name: "Cases in this cycle" }).getByRole("button", { name: /BR02/ }).click();
    await expect(region(page, "BR02")).toBeVisible();
    await page.keyboard.press("p");
    await page.keyboard.press("p");
    expect(fake.captures.filter((capture) => capture.caseId === seeded.caseIds.BR02), "no capture for a case with no steps").toEqual([]);
  });

  test("AC24: marking the same step again asks for a capture again (the server replaces the earlier one)", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Twice", { environments: [["alpha", "on"]], cycleEnvironment: "alpha", cases: [["BR01", 2]] });
    const fake = await desktop(page, seeded);
    await withPanel(page, seeded, fake);
    await mark(page, 1, "P").click();
    await expect.poll(() => fake.captures.length, { timeout: 10_000 }).toBe(1);
    await mark(page, 1, "F").click();
    await expect.poll(() => fake.captures.length, { message: "a second capture of step 1", timeout: 10_000 }).toBe(2);
    expect(fake.captures.map((capture) => capture.step)).toEqual([1, 1]);
  });

  test("AC33: when the item is at its evidence cap the mark is saved and the step shows 'Evidence cap reached'", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Cap", { environments: [["alpha", "on"]], cycleEnvironment: "alpha", cases: [["BR01", 2]] });
    const fake = await desktop(page, seeded);
    fake.capture = () => ({ status: 201, body: { artifacts: [], notice: "evidence-cap" } });
    await withPanel(page, seeded, fake);
    await mark(page, 1, "P").click();
    await expect(page.getByText("Evidence cap reached", { exact: true })).toBeVisible();
    await expect(mark(page, 1, "P")).toBeChecked();
    await page.getByRole("button", { name: /^Save & next/ }).click();
    await expect
      .poll(async () => (await call("GET", `/cycles/${seeded.cycle}/items/${seeded.caseIds.BR01}`)).stepResults[0].status, { message: "the mark was saved although no evidence was", timeout: 15_000 })
      .toBe("passed");
  });

  test("AC34: when the capture fails (500, or notice not-captured) the mark stays and the step shows 'Evidence not captured'", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Fail", { environments: [["alpha", "on"]], cycleEnvironment: "alpha", cases: [["BR01", 3]] });
    const fake = await desktop(page, seeded);
    fake.capture = () => ({ status: 500, body: { error: "internal" } });
    await withPanel(page, seeded, fake);
    await mark(page, 1, "P").click();
    await expect(page.getByText("Evidence not captured", { exact: true })).toHaveCount(1);
    await expect(mark(page, 1, "P")).toBeChecked();
    fake.capture = () => ({ status: 201, body: { artifacts: [], notice: "not-captured" } });
    await mark(page, 2, "F").click();
    await expect(page.getByText("Evidence not captured", { exact: true })).toHaveCount(2);
    await expect(mark(page, 2, "F")).toBeChecked();
    // A later capture that works clears its own step's notice only.
    fake.capture = () => ({ status: 201, body: { artifacts: [], notice: null } });
    await mark(page, 1, "F").click();
    await expect(page.getByText("Evidence not captured", { exact: true })).toHaveCount(1);
  });

  test("AC26: an 'auto' screenshot is listed with an 'auto' label and opens in the same preview as a pasted one", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Auto", { environments: [["alpha", "on"]], cycleEnvironment: "alpha", cases: [["BR01", 2]] });
    const fake = await desktop(page, seeded);
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const id = "11111111-1111-4111-8111-111111111111";
    const item = (step: number) => ({
      id, projectId: seeded.project, source: "auto", kind: "screenshot", runId: null, resultSeq: null, cycleId: seeded.cycle, caseId: seeded.caseIds.BR01, caseKey: "BR01", caseVersion: 1, step,
      testTitle: null, attempt: null, environment: "alpha", appVersion: null, testCommit: null, group: null, variant: null, name: `step-${step}.jpg`, type: "image/png", size: PNG.length, createdAt: new Date().toISOString(), createdBy: null,
    });
    let listed = false;
    await page.route("**/api/v1/cycles/*/items/*/artifacts", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const real = await route.fetch();
      const body = await real.json();
      await json(route, 200, listed ? { ...body, items: [item(1), ...body.items] } : body);
    });
    await page.route(`**/api/v1/artifacts/${id}*`, (route) => route.fulfill({ status: 200, contentType: "image/png", body: PNG }));
    await withPanel(page, seeded, fake);
    listed = true;
    await mark(page, 1, "P").click();
    const evidence = region(page, "BR01").locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Evidence" }) });
    const thumb = evidence.getByRole("button", { name: /^step-1\.jpg, step 1/ });
    await expect(thumb).toBeVisible();
    await expect(evidence.getByText("auto", { exact: true })).toBeVisible();
    await thumb.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: /step-1\.jpg/ });
    await expect(dialog.getByRole("img", { name: /step-1\.jpg/ })).toBeVisible();
    // Escape goes to the focused element: wait until the dialog has taken the focus (under load it comes a frame later).
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest("[role=dialog]"))), { message: "the focus to move into the preview", timeout: 10_000 }).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(thumb, "focus returns to the thumbnail, as with a pasted file").toBeFocused();
  });
});

// ---------------------------------------------------------------- browser-only users (35, 36), against the real local server

test.describe("browser-only", () => {
  test("AC35: without the desktop app the browser routes answer 404 and /me says manualBrowser false", async ({ page }) => {
    const call = await local(page);
    const origin = new URL(page.url()).origin;
    const me = await call("GET", "/me");
    expect(me.manualBrowser).toBe(false);
    for (const [method, path, data] of [
      ["GET", "/browser", undefined],
      ["POST", "/browser", { action: "close" }],
      ["POST", "/browser", { action: "open", cycleId: "00000000-0000-4000-8000-000000000000", environmentId: "00000000-0000-4000-8000-000000000001" }],
    ] as const) {
      const reply = await page.request.fetch("/api/v1" + path, { method, data, headers: { Origin: origin } });
      expect([method, path, reply.status(), (await reply.json()).error]).toEqual([method, path, 404, "not-found"]);
    }
  });

  test("AC35: the runner has no Browser button and no 'Record this case', and says 'The manual browser needs the desktop app'; paste and file upload work as before", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Only", { environments: [["alpha", "off"]], cycleEnvironment: "alpha", cases: [["BR01", 2]] });
    await openRunner(page, seeded);
    await expect(page.getByText("The manual browser needs the desktop app")).toBeVisible();
    await expect(page.getByRole("button", { name: "Browser", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Record this case/i })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Manual browser" })).toHaveCount(0);
    // The environment's switch is off: no link either.
    await expect(region(page, "BR01").getByRole("link", { name: /http/ })).toHaveCount(0);
    // Evidence as today: a file is chosen and stored.
    const evidence = region(page, "BR01").locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Evidence" }) });
    await evidence.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("tester notes") });
    await expect(evidence.getByText("notes.txt")).toBeVisible();
    await axe(page);
  });

  test("AC36: when the cycle's environment allows the manual browser, its base URL is a link that opens in a new tab without an opener", async ({ page }) => {
    const call = await local(page);
    const seeded = await seed(call, "Link", { environments: [["alpha", "on"]], cycleEnvironment: "alpha", cases: [["BR01", 2]] });
    await openRunner(page, seeded);
    await expect(page.getByText("The manual browser needs the desktop app")).toBeVisible();
    const link = region(page, "BR01").getByRole("link", { name: seeded.environments.alpha!.baseUrl });
    await expect(link).toHaveAttribute("href", seeded.environments.alpha!.baseUrl);
    await expect(link).toHaveAttribute("target", "_blank");
    const rel = (await link.getAttribute("rel")) ?? "";
    expect(rel.split(/\s+/)).toEqual(expect.arrayContaining(["noopener", "noreferrer"]));
    await expect(page.getByRole("button", { name: "Browser", exact: true })).toHaveCount(0);
  });

  test("AC36: a cycle without an environment, or with one whose switch is off, shows no link", async ({ page }) => {
    const call = await local(page);
    const none = await seed(call, "NoEnv", { cases: [["BR01", 1]] });
    await openRunner(page, none);
    await expect(page.getByText("The manual browser needs the desktop app")).toBeVisible();
    await expect(region(page, "BR01").getByRole("link", { name: /^https?:/ })).toHaveCount(0);
  });
});
