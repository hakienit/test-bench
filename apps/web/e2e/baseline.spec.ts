import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type Page, type Request } from "@playwright/test";

// TB-001, the record of today's behaviour (criterion 16). Two modes:
//   TB_CAPTURE_BASELINE=1  writes baseline/requests.json and baseline/controls.json from the current tree;
//   otherwise              measures again and fails on any difference.
// requests.json: per route, the set of `METHOD /api/v1/path` requested from a fresh page load until the
//   network is idle, local mode, with no project and with a fixture project (IDs shown as :id).
// controls.json: hosted mode, per role and route, the nav links, tabs, radios, and the buttons and links in main.
// Both run on their own servers next to the one the other specs share, so the data is the same every time.
const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE = join(HERE, "baseline");
const CAPTURE = process.env.TB_CAPTURE_BASELINE === "1";
const SAMPLE = resolve(HERE, "../../../examples/sample-project");
const AGENTS = join(HERE, "agents");
const LOCAL = "http://127.0.0.1:4397";
const HOSTED = "http://127.0.0.1:4398";
const TOKEN = "baseline-token-0123456789abcdef";

/**
 * Control names a change of TB-001 may add on purpose (Retry, empty-state actions, the Reports names of
 * criterion 44). Listed here by Q2, never in capture mode; a listed name is ignored only where the baseline lacks it.
 */
const ALLOWED_ADDITIONS: string[] = [
  "Retry", // every error block with a reload offers Retry
  "Show history", // TB-051 criterion 29: the runner lists an item's earlier results on request
  "Choose files…", // TB-051 criterion 47: the runner's evidence panel (accounts with manual.execute only; manual-evidence.spec.ts checks who sees it)
  "Step 1", // TB-051 criterion 47: the evidence target "Step N" / "Whole case" of that panel
  "Whole case",
  "Add cases", // TB-051 criteria 68, 70: the open cycle's "Add cases" dialog (accounts with manual.execute)
  "Remove from cycle", // criteria 71, 72: removing an untested case
  "Mine", // criterion 75: the hosted list filter "All / Mine / Unassigned" ("All" repeats the name of the Left/All filter, see withoutAllowed)
  "Unassigned",
  "All",
  "Choose a member…", // criterion 75: the assignee picker of a Lead or Member
  "Assign this case",
  "Requirement documents", // TB-058 criterion 1 (renamed by TB-067 80): the Library nav item to load a document (accounts with cases.write)
  "Load from document", // TB-058: the same entry as a link on the Requirements tab
  "Generate from a document", // TB-058b: the AI workbench page links to the Generate screen
  "All projects", // TB-072: Settings, Audit log (admins): the Project filter's select
  "Apply filters", // TB-072: the same filter form
  "Clear filters",
  "Download CSV", // TB-072: the log's two downloads
  "Download JSON Lines",
  "Edit rules", // TB-073: the Integrations tab's Release gate panel (accounts with settings.manage)
  "Evidence", // TB-059b: the Insights nav item (internal accounts); the run page tab of the same name is in the baseline, so only the added occurrence is ignored
  "Flows", // TB-061b: the Library nav item (internal accounts) to the business flows page
  "Actions for L02", // TB-079a: the History flaky row menu (accounts with defects.write or quarantine.manage)
  "Import load summary", // TB-082: the run page's Load test panel on a finished run (accounts with runs.start)
  "Import accessibility result", // TB-080a: run page's Accessibility panel on a finished run (accounts with runs.start)
  "Security findings", // TB-081a: the Insights nav item (internal accounts) to the findings register
  "Accessibility", // TB-080b: the Insights nav item (internal accounts) to the criterion matrix
  "HTML", // TB-080b: the Reports page's Accessibility conformance report panel, three buttons for every account (external included)
  "PDF",
  "DOCX",
  "Save ceiling", // TB-054a: the Integrations tab's AI budget ceiling panel (accounts with settings.manage)
];

/** Criterion 44: each "Export…" button now names its report; the old name stands in the baseline. */
const ALLOWED_RENAMES: Record<string, string> = Object.fromEntries(
  ["Export Test summary report", "Export Release readiness report", "Export Test run report", "Export Manual QC report", "Export Test specification"].map((name) => [name, "Export…"]),
);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const RUN = /RUN-[0-9TZ]+-[A-F0-9]{8}/g;
const NO_UUID = "00000000-0000-4000-8000-000000000000";
const NO_RUN = "RUN-20000101T000000Z-00000000";

interface Ids {
  project: string;
  run: string;
  cycle: string;
  job: string;
}
type Call = (method: string, path: string, body?: unknown) => Promise<unknown>;

const servers: ChildProcess[] = [];
test.afterAll(() => servers.forEach((server) => server.kill()));

async function start(port: number, args: string[]) {
  // A server left by an earlier, interrupted run would answer instead of ours, with old accounts and data: fail at once, not after minutes.
  expect(await fetch(`http://127.0.0.1:${port}/healthz`).then(() => "held", () => "free"), `port ${port} is held by a leftover test server`).toBe("free");
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-baseline-"));
  const server = spawn(
    process.execPath,
    ["../server/src/main.ts", "--port", String(port), "--data-dir", join(scratch, "data"), "--insecure-memory-key", "--insecure-agent-scripts", AGENTS, ...args],
    { stdio: "ignore" },
  );
  servers.push(server);
  await expect.poll(() => fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.status, () => 0), { timeout: 20_000 }).toBe(200);
  return scratch;
}

/** A call from the page itself, with its session cookie; fails the test on a refusal. */
const caller =
  (page: Page): Call =>
  async (method, path, body) => {
    const result = await page.evaluate(
      async ([method, path, body]) => {
        const response = await fetch("/api/v1" + path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
        return { status: response.status, data: await response.json().catch(() => null) };
      },
      [method, path, body] as const,
    );
    expect(result.status, method + " " + path).toBeLessThan(300);
    return result.data;
  };

/** Everything the pages read: repository, environment, secret, suite, finished runs by ingest, requirement, cases, a cycle, an AI job. */
async function seed(call: Call, origin: string, projectId: string): Promise<Ids> {
  const P = `/projects/${projectId}`;
  // A hosted instance only takes /data/repos/<name> (TB-003); this one has no runner service, so the folder reads "cannot check now".
  const repo = (await call("POST", P + "/repositories", { name: "sample", location: origin === HOSTED ? "/data/repos/sample" : SAMPLE })) as { id: string };
  await call("POST", P + "/environments", { name: "staging", baseUrl: "https://staging.example.test", allowedOrigins: [] });
  await call("PUT", P + "/secrets", { name: "API_TOKEN", value: "baseline" });
  const suite = (await call("POST", P + "/suites", { name: "Unit", kind: "vitest", repositoryId: repo.id })) as { id: string };
  const { token } = (await call("POST", P + "/ingest-tokens", { name: "CI" })) as { token: string };
  let run = "";
  for (const failing of [true, false]) {
    const upload = await fetch(`${origin}/api/v1/ingest?label=Pipeline&suiteId=${suite.id}`, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
      body: `<testsuite><testcase name="L01 sign in" time="2"/><testcase name="L02 sign out">${failing ? '<failure message="Timeout 5000ms"/>' : ""}</testcase></testsuite>`,
    });
    expect(upload.status).toBe(201);
    run = ((await upload.json()) as { id: string }).id;
  }
  await call("POST", P + "/requirements", { key: "FRD-1", title: "Sign in" });
  for (const [key, title] of [["L01", "Sign in with SSO"], ["L02", "Sign out"]])
    await call("POST", P + "/cases", { key, title, folder: "Auth", steps: [{ action: "Open the app", expected: "The page shows" }], requirementKeys: ["FRD-1"] });
  const cycle = (await call("POST", P + "/cycles", { name: "Sprint 1", filter: {} })) as { id: string };
  const job = (await call("POST", P + "/jobs", {
    scenario: "cases-from-requirements",
    title: "Checkout cases",
    budgetUsd: 2,
    requirement: "The checkout shows the order total and refuses an empty cart.",
    requirementKeys: [],
  })) as { id: string };
  await expect.poll(async () => ((await call("GET", "/jobs/" + job.id)) as { status: string }).status, { timeout: 30_000 }).toBe("review");
  return { project: projectId, run, cycle: cycle.id, job: job.id };
}

/** `[route, hash, tab strategy]`: the spec's "every route" list. */
function routes(ids: Ids): Array<[string, string, "radio" | "tab" | undefined]> {
  return [
    ["overview", "overview", undefined],
    ["run", "run", undefined],
    ["runs", "runs", undefined],
    ["runs/:id", "runs/" + ids.run, undefined],
    ["manual", "manual", undefined],
    ["manual/:id", "manual/" + ids.cycle, undefined],
    ["cases", "cases", "radio"],
    ["import", "import", undefined],
    ["ai/new", "ai/new", undefined],
    ["ai/drafts", "ai/drafts", undefined],
    ["ai/jobs/:id", "ai/jobs/" + ids.job, undefined],
    ["history", "history", undefined],
    ["reports", "reports", undefined],
    ["projects", "projects", undefined],
    ["projects/:id", "projects/" + ids.project, "tab"],
    ["settings", "settings", undefined],
  ];
}

/** A wait bounded well under the test's own timeout, so a hang under load names what it waited for. */
async function within(what: string, wait: Promise<unknown>) {
  await wait.catch((error: Error) => {
    throw new Error(`settle: timed out waiting for ${what}: ${error.message}`);
  });
}

async function settle(page: Page) {
  // A click returns before React renders and starts the tab's requests; give them time to begin.
  await page.waitForTimeout(400);
  await within("the network to go idle", page.waitForLoadState("networkidle", { timeout: 30_000 }));
  await page.locator("h1").first().waitFor({ timeout: 3000 }).catch(() => {});
  await within("the network to go idle after the heading", page.waitForLoadState("networkidle", { timeout: 30_000 }));
  // Members: the roles load apart from the rows, and a row shows its role as plain text until they arrive;
  // wait until every row that can be removed has its role select.
  await within(
    "every Members row to show its role select",
    page.waitForFunction(
      () => {
        const table = document.querySelector('[aria-label="Members"]');
        return !table || table.querySelectorAll('button[aria-label^="Remove "]').length === table.querySelectorAll("button[aria-haspopup]").length;
      },
      undefined,
      { timeout: 30_000 },
    ),
  );
}

/** Loads each route fresh (so the app start counts), then each further tab of it; `measure` sees every step. */
async function survey<T>(page: Page, origin: string, ids: Ids, measure: (page: Page, action: () => Promise<unknown>) => Promise<T>) {
  const result: Record<string, T> = {};
  for (const [route, hash, tabs] of routes(ids)) {
    await page.goto("about:blank");
    result[route] = await measure(page, () => page.goto(`${origin}/#/${hash}`));
    if (tabs === "radio") {
      for (const name of ["Requirements", "Traceability"])
        if (await page.getByRole("radio", { name, exact: true }).count()) result[`${route}#${name}`] = await measure(page, () => page.getByRole("radio", { name, exact: true }).click());
    } else if (tabs === "tab") {
      const names = await page.getByRole("tab").allInnerTexts();
      for (const name of names.slice(1)) result[`${route}#${name}`] = await measure(page, () => page.getByRole("tab", { name, exact: true }).click());
    }
  }
  return result;
}

async function measureRequests(page: Page, action: () => Promise<unknown>) {
  const seen = new Set<string>();
  const on = (request: Request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) seen.add(request.method() + " " + url.pathname.replace(UUID, ":id").replace(RUN, ":id"));
  };
  page.on("request", on);
  await action();
  await settle(page);
  page.off("request", on);
  return [...seen].sort();
}

interface Controls {
  nav: string[];
  tabs: string[];
  radios: string[];
  buttons: string[];
  links: string[];
}

async function measureControls(page: Page, action: () => Promise<unknown>): Promise<Controls> {
  await action();
  await settle(page);
  return page.evaluate(() => {
    // Run tags, job IDs, dates and times change between runs; the names of the controls do not.
    const clean = (text: string) =>
      text
        .replace(/\s+/g, " ")
        .trim()
        .replace(/#[0-9A-Fa-f]{4}\b/g, "#TAG")
        .replace(/JOB-[0-9a-f]{8}/g, "JOB-ID")
        .replace(/\d{4}-\d{2}-\d{2}/g, "DATE")
        .replace(/\b(just now|\d+ ?(ms|s|m|h|d) ago|\d+(\.\d+)?(ms|s|m|h|d)\b)/g, "TIME");
    const name = (element: Element) => clean(element.getAttribute("aria-label") ?? element.textContent ?? element.getAttribute("title") ?? "");
    const visible = (selector: string, root: ParentNode = document) => [...root.querySelectorAll(selector)].filter((element) => element.checkVisibility());
    const main = document.querySelector("main") ?? document.body;
    return {
      nav: visible("nav a").map(name),
      tabs: visible('[role="tab"]', main).map(name),
      radios: [...visible('[role="radio"]', main).map(name), ...visible('input[type="radio"]', main).map((input) => clean(input.closest("label")?.textContent ?? ""))],
      buttons: visible('button, [role="button"]', main).filter((element) => !["tab", "radio"].includes(element.getAttribute("role") ?? "")).map(name),
      links: visible("a[href]", main).map(name),
    };
  });
}

function write(file: string, actual: unknown) {
  mkdirSync(BASELINE, { recursive: true });
  writeFileSync(join(BASELINE, file), JSON.stringify(actual, null, 2) + "\n");
}

const read = (file: string): unknown => JSON.parse(readFileSync(join(BASELINE, file), "utf8"));

/** Drops allowed names from the new measure, and maps allowed renames back, wherever the baseline does not have the new name. */
function withoutAllowed(actual: unknown, baseline: unknown): unknown {
  if (Array.isArray(actual)) {
    const had = (name: string) => Array.isArray(baseline) && baseline.includes(name);
    // An allowed name that the baseline already has once (the second "All") is kept only as often as the baseline has it.
    const seen = new Map<string, number>();
    const times = (name: string) => (Array.isArray(baseline) ? baseline.filter((other) => other === name).length : 0);
    return actual.filter((name) => !ALLOWED_ADDITIONS.includes(name) || (seen.set(name, (seen.get(name) ?? 0) + 1).get(name)! <= times(name))).map((name) => (ALLOWED_RENAMES[name] && !had(name) ? ALLOWED_RENAMES[name] : name));
  }
  return Object.fromEntries(Object.entries(actual as object).map(([key, value]) => [key, withoutAllowed(value, (baseline as Record<string, unknown> | undefined)?.[key])]));
}

test("baseline: API requests per page load in local mode, without and with a project", async ({ page }) => {
  test.setTimeout(240_000);
  await start(4397, ["--insecure-token", TOKEN]);
  await page.goto(`${LOCAL}/?token=${TOKEN}`);
  const none: Ids = { project: NO_UUID, run: NO_RUN, cycle: NO_UUID, job: NO_UUID };
  const empty = await survey(page, LOCAL, none, measureRequests);

  await page.goto(LOCAL + "/");
  const project = (await caller(page)("POST", "/projects", { name: "Shop" })) as { id: string };
  const ids = await seed(caller(page), LOCAL, project.id);
  const full = await survey(page, LOCAL, ids, measureRequests);

  const actual = { "no project": empty, "with project": full };
  if (CAPTURE) write("requests.json", actual);
  else expect(actual).toEqual(read("requests.json"));
});

test.describe("baseline: hosted controls per role", () => {
  const PASSWORD = "baseline own password";
  const TEMPORARY = "baseline temporary password";

  async function signIn(page: Page, username: string, password: string) {
    await page.goto(HOSTED + "/");
    await page.getByRole("textbox", { name: "Username" }).fill(username);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
  }

  async function changePassword(page: Page, current: string) {
    await page.getByLabel("Current password").fill(current);
    await page.getByLabel("New password", { exact: true }).fill(PASSWORD);
    await page.getByLabel("Repeat new password").fill(PASSWORD);
    await page.getByRole("button", { name: "Change password" }).click();
  }

  // TB-056: the survey compares the controls with the ones before the (?) buttons existed, so these sessions run with help off.
  const helpOff = () => localStorage.setItem("test-bench-help", "off");

  /** A new browser session for one account: first sign-in, forced password change, then the survey. */
  async function asAccount(browser: Browser, username: string, ids: Ids) {
    const context = await browser.newContext();
    await context.addInitScript(helpOff);
    const page = await context.newPage();
    await signIn(page, username, TEMPORARY);
    await changePassword(page, TEMPORARY);
    await expect(page.getByRole("button", { name: /Project:/ })).toBeVisible();
    const result = await survey(page, HOSTED, ids, measureControls);
    await context.close();
    return result;
  }

  test("admin, Lead, Member, Viewer and an external account see the same controls as before", async ({ browser, page }) => {
    test.setTimeout(420_000);
    const scratch = mkdtempSync(join(tmpdir(), "tb-web-baseline-admin-"));
    writeFileSync(join(scratch, "admin_password"), TEMPORARY + "\n");
    await start(4398, ["--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")]);

    // The signed-out and forced-change screens first, before the accounts exist.
    const anonymous = await browser.newContext();
    await anonymous.addInitScript(helpOff);
    const signedOut = await anonymous.newPage();
    await signedOut.goto(HOSTED + "/");
    const signInControls = await measureControls(signedOut, async () => {});
    await anonymous.close();

    await page.context().addInitScript(helpOff);
    await signIn(page, "admin", TEMPORARY);
    const forced = await measureControls(page, async () => {});
    await changePassword(page, TEMPORARY);
    await expect(page.getByRole("button", { name: "Administrator" })).toBeVisible();
    const call = caller(page);

    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const username of ["lead.one", "member.one", "viewer.one"]) await call("POST", "/users", { username, password: TEMPORARY });
    await call("POST", "/users", { username: "client.qa", password: TEMPORARY, kind: "external", expiresAt: week });
    const project = (await call("POST", "/projects", { name: "Shop", lead: "lead.one" })) as { id: string };
    for (const [username, roleId] of [["member.one", "member"], ["viewer.one", "viewer"], ["client.qa", "viewer"]])
      await call("PUT", `/projects/${project.id}/members`, { username, roleId });
    const ids = await seed(call, HOSTED, project.id);

    const controls: Record<string, unknown> = {
      "signed out": { "sign-in": signInControls },
      "new account": { "change-password": forced },
      admin: await survey(page, HOSTED, ids, measureControls),
    };
    controls.lead = await asAccount(browser, "lead.one", ids);
    controls.member = await asAccount(browser, "member.one", ids);
    controls.viewer = await asAccount(browser, "viewer.one", ids);
    controls.external = await asAccount(browser, "client.qa", ids);

    if (CAPTURE) write("controls.json", controls);
    else {
      const baseline = read("controls.json");
      expect(withoutAllowed(controls, baseline)).toEqual(baseline);
    }
  });
});
