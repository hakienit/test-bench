import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test, type Locator, type Page } from "@playwright/test";
import { axe } from "./helpers";

// TB-054 slice 054b step b-2, criterion 68 in a real browser (local mode): the start dialog of the "Write Playwright tests against an
// environment" job by keyboard alone with the accessibility sweep, the environment list (every environment not marked production, not-ready
// ones disabled with their reason), the errors of the start announced at their field, and the job page with its state and end code as text.
// What the server refuses, in which order and with which code is proved over HTTP in apps/server/src/tb054b-author-start.test.ts; the
// job run itself is in tb054b-author-job.test.ts.
//
// The shared e2e server (port 4395) lists only script providers, so every author-cases start would stop at no-write-provider there. This file
// runs a server of its own, like hosted.spec.ts, on a random port, with a FAKE `claude` on its PATH whose verification record is stored first
// (the browser provider is listed on macOS only, so every test here skips elsewhere, with that reason). The fake CLI prints a correct init event
// and waits; the job's real browser is Playwright's Chromium when it launches. The tests that need a held job skip with a named reason when
// no browser launches. Two start errors cannot be produced by the form (it preselects a ready environment and disables the 11th case), so
// those two answers are stubbed with the server's exact bodies: the test proves the page announces them, not that the server sends them.
test.skip(process.platform !== "darwin", "the browser provider is listed on macOS only (ADR 0075), so the author-cases job is not offered on this platform");
test.use({ actionTimeout: 15_000 });

const TOKEN = "e2e-054b-token-0123456789abcdef";
const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../server");
const NO_BROWSER = "no Chromium-family browser launches here (run `playwright install chromium`)";
let origin = "";
let child: ChildProcess;
let scratch = "";
let browserPath: string | null = null;
let appServer: Server;
let appOrigin = "";
const unique = () => Math.random().toString(36).slice(2, 8);

async function call(method: string, path: string, json?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(origin + "/api/v1" + path, {
    method,
    headers: { Cookie: `test_bench_session=${TOKEN}`, Origin: origin, ...(json !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function ok(method: string, path: string, json?: unknown) {
  const answer = await call(method, path, json);
  expect(answer.status, `${method} ${path} ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  scratch = mkdtempSync(join(tmpdir(), "tb-054b-e2e-"));
  const executable = chromium.executablePath();
  const probe = await chromium.launch({ executablePath: executable, headless: true, chromiumSandbox: true }).catch(() => null);
  if (probe) {
    await probe.close();
    browserPath = executable;
  }
  // A fake `claude`: --version, then (for a job) a correct init event and a wait.
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "fake-claude.mjs"),
    `if (process.argv[2] === "--version") { console.log("9.9.9 (fake)"); process.exit(0); }
process.stdin.resume();
process.stdin.on("end", () => {
  const out = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
  out({ type: "system", subtype: "init", tools: ["Edit", "Glob", "Grep", "Read", "Write", "mcp__testbench__browser"], mcp_servers: [{ name: "testbench", status: "connected" }], plugins: [{ name: "cc-plugin-verbs", path: "builtin", source: "cc-plugin-verbs@builtin" }] });
  setInterval(() => {}, 1000);
});
`,
  );
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "fake-claude.mjs")}" "$@"\n`, { mode: 0o755 });
  // The verification record and the two switches, stored before the server starts.
  const dataDir = join(scratch, "data");
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { openDb, prepareDataDir, setCodeJobsAllowed, setMeta, setToolIsolationAllowed } from "@test-bench/core";
const db = openDb(await prepareDataDir(process.argv[1]));
setMeta(db, "isolation.claude-restricted-browser", JSON.stringify({ version: "9.9.9 (fake)", probe: 3, at: new Date().toISOString() }));
setCodeJobsAllowed(db, true);
setToolIsolationAllowed(db, true);
db.close();`,
      dataDir,
    ],
    { cwd: SERVER_DIR },
  );
  // The fake application the jobs sign in to: a login page that accepts anything and shows the marker.
  appServer = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    response.writeHead(path === "/login" || path === "/home" ? 200 : 404, { "Content-Type": "text/html" });
    response.end(path === "/home" ? `<h1 id="signed-in">Welcome</h1>` : `<form method="post" action="/login"><input id="user" name="user"><input id="pass" name="pass" type="password"><button type="submit">Sign in</button></form>`);
  });
  await new Promise<void>((done) => appServer.listen(0, "127.0.0.1", done));
  appOrigin = `http://127.0.0.1:${(appServer.address() as { port: number }).port}`;
  // The server child, on a random port.
  const holder = createServer();
  const port = await new Promise<number>((done) => holder.listen(0, "127.0.0.1", () => done((holder.address() as { port: number }).port)));
  await new Promise((done) => holder.close(done));
  origin = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "src/main.ts"), "--port", String(port), "--data-dir", dataDir, "--insecure-memory-key", "--insecure-token", TOKEN], {
    env: { ...process.env, PATH: bin + ":" + (process.env.PATH ?? ""), ...(browserPath ? { TEST_BENCH_BROWSER: browserPath } : {}) },
    stdio: "ignore",
  });
  await expect.poll(() => fetch(origin + "/healthz").then((r) => r.status, () => 0), { timeout: 60_000, message: "the server child to answer /healthz" }).toBe(200);
  const providers = await ok("GET", "/agent/providers");
  expect(providers.find((item: { id: string }) => item.id === "claude-restricted-browser")?.verified, "the fake provider is listed as verified").toBe(true);
});

test.afterAll(async () => {
  child?.kill("SIGTERM");
  await new Promise<void>((done) => (appServer ? appServer.close(() => done()) : done()));
});

interface Seed {
  project: string;
  /** Names of the environments by role. */
  ready: string;
  bare: string;
  production: string;
  keys: string[];
}
/** A project with a repository and suite, ready cases, and three environments: one ready, one with no test account, one marked production. */
async function seed(o: { cases?: number; baseUrl?: string } = {}): Promise<Seed> {
  const project = (await ok("POST", "/projects", { name: "Author " + unique() })).id as string;
  const repo = join(scratch, "repo-" + unique());
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "tests", ".gitkeep"), "");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  const repository = (await ok("POST", `/projects/${project}/repositories`, { name: "repo", location: repo, defaultBranch: "main" })).id as string;
  await ok("POST", `/projects/${project}/suites`, { name: "E2E", kind: "playwright", repositoryId: repository });
  const names = { ready: "b-ready", bare: "c-no-account", production: "a-production" };
  const ready = (await ok("POST", `/projects/${project}/environments`, { name: names.ready, baseUrl: o.baseUrl ?? appOrigin })).id as string;
  await ok("POST", `/projects/${project}/environments`, { name: names.bare, baseUrl: appOrigin });
  await ok("POST", `/projects/${project}/environments`, { name: names.production, baseUrl: "https://production.example.test", production: true });
  for (const name of ["TB_USER", "TB_PASS"]) await ok("PUT", `/projects/${project}/secrets`, { environmentId: ready, name, kind: "env", value: "value-of-" + name });
  await ok("PUT", `/environments/${ready}/test-account`, {
    signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "TB_USER", passwordSecret: "TB_PASS", noPersonalData: true,
  });
  const keys: string[] = [];
  for (let at = 0; at < (o.cases ?? 2); at++) {
    const key = "AE-" + unique().toUpperCase().slice(0, 4) + at;
    await ok("POST", `/projects/${project}/cases`, { key, title: key + " case", steps: [{ action: "Open the page", expected: "It loads" }] });
    keys.push(key);
  }
  return { project, ...names, keys };
}

async function openWorkbench(page: Page, seeded: Seed) {
  await page.addInitScript((value) => localStorage.setItem("test-bench-project", value), seeded.project);
  await page.goto(origin + "/?token=" + TOKEN);
  await page.goto(origin + "/#/ai/new");
  await page.reload(); // the init script runs on a load, not on the hash change
  await expect(page.getByRole("heading", { level: 1, name: "AI workbench" })).toBeVisible();
}
const authorRadio = (page: Page) => page.getByRole("radio", { name: /Write Playwright tests against an environment/ });

/** Presses Tab (nothing else) until the control has the focus; fails naming the control when it is never reached. */
async function tabTo(page: Page, control: Locator, what: string, max = 80) {
  for (let step = 0; step < max; step++) {
    if (await control.evaluate((element) => element === document.activeElement || element.contains(document.activeElement)).catch(() => false)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`${what} was not reached by Tab in ${max} presses`);
}
// The select's button is named "<placeholder or value> Environment"; the help tip beside it is "Help: Environment".
const environmentSelect = (page: Page) => page.locator('button[aria-haspopup="listbox"]').and(page.getByRole("button", { name: /Environment$/ }));
/** The case's checkbox and its label: the native box sits behind a drawn one, so a mouse click goes to the label. */
const caseBox = (page: Page, key: string) => page.getByRole("checkbox", { name: new RegExp(key) });
const tickCase = async (page: Page, key: string) => {
  await page.locator("label").filter({ hasText: key }).click();
  await expect(caseBox(page, key)).toBeChecked();
};

/** The project's jobs, newest first, and the id of the one titled `title`'s newest. */
const jobsOf = async (project: string) => (await ok("GET", `/projects/${project}/jobs`)) as Array<{ id: string; status: string; errorCode: string | null }>;
async function cancelAll(project: string) {
  await expect
    .poll(
      async () => {
        const open = (await jobsOf(project)).filter((job) => ["running", "queued"].includes(job.status));
        for (const job of open) await call("POST", `/jobs/${job.id}/cancel`);
        return open.length;
      },
      { timeout: 60_000, message: "every job of the project to end" },
    )
    .toBe(0);
}

test("AC68 AC5 AC60: choosing the scenario loads the environments (never before); production is not listed, one with no test account is disabled with its reason, a ready one can be chosen; axe is clean", async ({ page }) => {
  const seeded = await seed();
  const requests: string[] = [];
  page.on("request", (request) => void requests.push(request.method() + " " + new URL(request.url()).pathname));
  await openWorkbench(page, seeded);
  expect(requests.filter((line) => line.endsWith("/authoring-environments")), "the list is not read on page load").toEqual([]);
  await authorRadio(page).check();
  await expect(environmentSelect(page)).toBeVisible();
  await expect.poll(() => requests.filter((line) => line.endsWith("/authoring-environments")).length, { message: "the environment list to be read once the scenario is chosen" }).toBe(1);
  // Nothing is preselected: the person chooses. The list shows the ready one and the one with no account (disabled), not the production one.
  await expect(environmentSelect(page)).toContainText("Choose an environment");
  await environmentSelect(page).click();
  const options = page.getByRole("option");
  await expect(options.filter({ hasText: seeded.ready })).toBeVisible();
  const bare = options.filter({ hasText: seeded.bare });
  await expect(bare).toHaveAttribute("aria-disabled", "true");
  await expect(bare).toContainText(/no test account/i);
  await expect(options.filter({ hasText: seeded.production })).toHaveCount(0);
  await axe(page);
  await options.filter({ hasText: seeded.ready }).click();
  await expect(environmentSelect(page)).toContainText(seeded.ready);
  await axe(page);
});

test("AC68: with no environment ready the form says so as text and Start is disabled", async ({ page }) => {
  const seeded = await seed();
  await ok("DELETE", `/environments/${(await ok("GET", `/projects/${seeded.project}/environments`)).find((item: { name: string }) => item.name === seeded.ready).id}`);
  await openWorkbench(page, seeded);
  await authorRadio(page).check();
  await expect(page.getByText(/No environment is ready: add and confirm a test account on the Environments tab\./)).toBeVisible();
  await expect(page.getByRole("button", { name: "Start agent" })).toBeDisabled();
  await axe(page);
});

test("AC68: the whole start by keyboard alone: pick the job, an environment, a case, press Start; the job page then shows the state as text", async ({ page }) => {
  const seeded = await seed();
  await openWorkbench(page, seeded);
  // The job: Tab into the radio group, arrow to the author-cases choice.
  await tabTo(page, page.getByRole("group", { name: "What should the agent do?" }), "the job choice");
  for (let step = 0; step < 8 && !(await authorRadio(page).isChecked()); step++) await page.keyboard.press("ArrowDown");
  await expect(authorRadio(page)).toBeChecked();
  // The environment select: open with Enter, choose with the arrows and Enter.
  await tabTo(page, environmentSelect(page), "the Environment select");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(environmentSelect(page)).toContainText(seeded.ready);
  // A case: Space on its checkbox.
  const first = caseBox(page, seeded.keys[0]!);
  await tabTo(page, first, "the first case checkbox");
  await page.keyboard.press("Space");
  await expect(first).toBeChecked();
  await expect(page.getByText(/1 chosen, up to 10/)).toBeVisible();
  await axe(page);
  // Start: Tab to the button, Enter.
  const start = page.getByRole("button", { name: "Start agent" });
  await tabTo(page, start, "the Start button");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/ai\/jobs\/[0-9a-f-]{36}/, { timeout: 30_000 });
  const job = (await jobsOf(seeded.project))[0]!;
  await expect(page.locator("main")).toContainText(/Queued|Running|Waiting for review|Failed|Cancelled/i, { timeout: 30_000 });
  await axe(page);
  await cancelAll(seeded.project);
  void job;
});

test("AC68: the 11th case cannot be chosen (its box is disabled, and the legend says up to 10), and a budget of 0 is announced at the Budget field by the server's answer", async ({ page }) => {
  const seeded = await seed({ cases: 11 });
  await openWorkbench(page, seeded);
  await authorRadio(page).check();
  const boxes = page.getByRole("checkbox", { name: /^AE-/ });
  await expect(boxes).toHaveCount(11);
  for (let at = 0; at < 10; at++) await tickCase(page, seeded.keys[at]!);
  await expect(page.getByText(/10 chosen, up to 10/)).toBeVisible();
  await expect(caseBox(page, seeded.keys[10]!)).toBeDisabled();
  // A real refusal: budget 0 is 400 invalid at budgetUsd, so the Budget field carries it.
  await page.getByRole("textbox", { name: "Budget (USD)" }).fill("0");
  await page.getByRole("button", { name: "Start agent" }).click();
  const budget = page.getByRole("textbox", { name: "Budget (USD)" });
  await expect(budget).toHaveAttribute("aria-invalid", "true");
  await expect(budget).toHaveAccessibleDescription(/.+/);
  await expect(budget).toBeFocused();
  await axe(page);
  expect((await jobsOf(seeded.project)).length, "a refusal starts no job").toBe(0);
});

test("AC68 AC4: Start with no environment chosen is refused by the server (environment-required) and the Environment field announces it and takes the focus", async ({ page }) => {
  const seeded = await seed();
  await openWorkbench(page, seeded);
  await authorRadio(page).check();
  await tickCase(page, seeded.keys[0]!);
  await expect(environmentSelect(page)).toContainText("Choose an environment");
  await page.getByRole("button", { name: "Start agent" }).click();
  await expect(environmentSelect(page)).toHaveAccessibleDescription(/environment/i);
  await expect(environmentSelect(page)).toBeFocused();
  await axe(page);
  expect((await jobsOf(seeded.project)).length, "a refusal starts no job").toBe(0);
});

test("AC68 AC9 (stubbed answer): too-many-cases is announced at the cases field, which takes the focus", async ({ page }) => {
  const seeded = await seed();
  await openWorkbench(page, seeded);
  // The form cannot produce this answer (it disables the 11th case), so the server's exact body is stubbed: this proves the page announces it.
  await page.route("**/api/v1/projects/*/jobs", (route) => (route.request().method() === "POST" ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "too-many-cases", field: "caseIds" }) }) : route.fallback()));
  await authorRadio(page).check();
  await tickCase(page, seeded.keys[0]!);
  await environmentSelect(page).click();
  await page.getByRole("option", { name: new RegExp(seeded.ready) }).click();
  await page.getByRole("button", { name: "Start agent" }).click();
  const group = page.getByRole("group", { name: /^Cases to write tests for/ });
  await expect(group).toHaveAccessibleDescription(/10|ten/i);
  await expect(group).toBeFocused();
  await axe(page);
});

test("AC68: a job that ends with a code shows the state and the code's sentence as text on its page and in the list", async ({ page }) => {
  // Nothing answers on this base URL, so the sign-in cannot open the page: environment-unreachable with a browser, browser-missing without one.
  const dead = createServer();
  const port = await new Promise<number>((done) => dead.listen(0, "127.0.0.1", () => done((dead.address() as { port: number }).port)));
  await new Promise((done) => dead.close(done));
  const seeded = await seed({ baseUrl: `http://127.0.0.1:${port}`, cases: 1 });
  const environment = (await ok("GET", `/projects/${seeded.project}/environments`)).find((item: { name: string }) => item.name === seeded.ready).id as string;
  const suite = (await ok("GET", `/projects/${seeded.project}/suites`))[0].id as string;
  const cases = (await ok("GET", `/projects/${seeded.project}/cases`)) as Array<{ id: string }>;
  const started = await call("POST", `/projects/${seeded.project}/jobs`, { scenario: "author-cases", environmentId: environment, suiteId: suite, caseIds: [cases[0]!.id] });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  await expect.poll(async () => (await jobsOf(seeded.project))[0]!.status, { timeout: 120_000, message: "the job to fail" }).toBe("failed");
  const code = (await jobsOf(seeded.project))[0]!.errorCode;
  expect(["environment-unreachable", "browser-missing"], "the end code").toContain(code);
  await page.addInitScript((value) => localStorage.setItem("test-bench-project", value), seeded.project);
  await page.goto(origin + "/?token=" + TOKEN);
  await page.goto(origin + `/#/ai/jobs/${started.body.id}`);
  await page.reload();
  await expect(page.locator("main")).toContainText(/Failed/i);
  await expect(page.locator("main")).toContainText(code === "browser-missing" ? /Chrome or .*Edge/ : /sign-in page could not be opened/);
  await axe(page);
  // The list says the state in text too, with the cost and tokens columns.
  await page.goto(origin + "/#/ai/drafts");
  await page.getByRole("radiogroup", { name: "Show jobs" }).getByText("All", { exact: true }).click();
  const row = page.getByRole("table", { name: "Agent jobs" }).getByRole("row").filter({ hasText: "Failed" }).first();
  await expect(row).toContainText("$0.000");
  await expect(row).toContainText(/not reported/i);
});

test("AC68 AC62 AC63: a queued job shows 'Queued, position 1' as text with Cancel; Cancel by keyboard makes it Cancelled", async ({ page }) => {
  test.skip(!browserPath, NO_BROWSER);
  const seeded = await seed({ cases: 2 });
  const environment = (await ok("GET", `/projects/${seeded.project}/environments`)).find((item: { name: string }) => item.name === seeded.ready).id as string;
  const suite = (await ok("GET", `/projects/${seeded.project}/suites`))[0].id as string;
  const cases = (await ok("GET", `/projects/${seeded.project}/cases`)) as Array<{ id: string; key: string }>;
  const start = (id: string) => call("POST", `/projects/${seeded.project}/jobs`, { scenario: "author-cases", environmentId: environment, suiteId: suite, caseIds: [id] });
  const first = await start(cases[0]!.id);
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  // The first job signs in with the real browser, then the fake CLI waits: the project's slot is held until the test cancels.
  await expect.poll(async () => (await ok("GET", `/jobs/${first.body.id}`)).events.map((event: { code: string }) => event.code), { timeout: 60_000, message: "the first job to reach its agent" }).toContain("agent-started");
  const second = await start(cases[1]!.id);
  expect(second.body.status, JSON.stringify(second.body)).toBe("queued");
  await page.addInitScript((value) => localStorage.setItem("test-bench-project", value), seeded.project);
  await page.goto(origin + "/?token=" + TOKEN);
  await page.goto(origin + `/#/ai/jobs/${second.body.id}`);
  await page.reload();
  await expect(page.locator("main").getByText("Queued, position 1").first()).toBeVisible();
  await axe(page);
  const cancel = page.getByRole("button", { name: /^Cancel/ });
  await tabTo(page, cancel, "the Cancel button");
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toContainText(/Cancelled/i, { timeout: 30_000 });
  expect((await ok("GET", `/jobs/${second.body.id}`)).status).toBe("cancelled");
  await axe(page);
  await cancelAll(seeded.project);
});
