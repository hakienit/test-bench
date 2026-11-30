import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type Route } from "@playwright/test";
import { axe, caller, noPageScroll, oneH1, primaries, setTheme } from "./helpers";

// TB-001 empty, loading and error states on their own local server with a fresh data directory (so there is no
// project at first). Criteria: 2, 4, 7, 9, 10, 11, 12, 22, 23, 25, 27, 29, 32, 33, 38, 43, 46, 48.
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const PORT = 4399;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TOKEN = "polish-empty-token-0123456789abcdef";
const NO_UUID = "00000000-0000-4000-8000-000000000000";
const NO_RUN = "RUN-20000101T000000Z-00000000";
let server: ChildProcess;

test.beforeAll(async () => {
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-polish-empty-"));
  server = spawn(
    process.execPath,
    ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key", "--insecure-token", TOKEN],
    { stdio: "ignore" },
  );
  await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000 }).toBe(200);
});

test.afterAll(() => server.kill());

async function open(page: Page, hash: string, width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(`${ORIGIN}/?token=${TOKEN}`);
  await page.goto(`${ORIGIN}/#/${hash}`);
  await expect(page.locator("main h1:visible")).toHaveCount(1);
}

const main = (page: Page) => page.locator("main");

/** Left/top padding in px of the element that holds the empty sentence. */
async function padding(page: Page, text: string | RegExp) {
  return main(page).getByText(text).first().evaluate((p) => {
    const box = getComputedStyle(p.parentElement!);
    return { x: parseFloat(box.paddingLeft), y: parseFloat(box.paddingTop) };
  });
}

const NO_PROJECT_PAGES: Array<[string, string]> = [
  ["Overview", "overview"],
  ["Run suites", "run"],
  ["Manual QC", "manual"],
  ["Test cases", "cases"],
  ["Import cases", "import"],
  ["AI workbench", "ai/new"],
  ["Drafts inbox", "ai/drafts"],
  ["Run history", "history"],
  ["Evidence", "evidence"],
  ["Reports & exports", "reports"],
];

test.describe.serial("no project", () => {
  test("nine pages show the same block with a link to Projects (11, 12)", async ({ page }) => {
    const seen = new Set<string>();
    for (const [name, hash] of NO_PROJECT_PAGES) {
      await open(page, hash);
      await expect(page.getByRole("heading", { level: 1, name }), name).toBeVisible();
      const sentence = main(page).getByText("No project yet. Create one on Projects to start testing.");
      await expect(sentence, name).toBeVisible();
      const link = main(page).getByRole("link", { name: "Go to Projects" });
      await expect(link, name).toHaveAttribute("href", "#/projects");
      const { x, y } = await padding(page, "No project yet. Create one on Projects to start testing.");
      expect(x, name + " horizontal padding").toBeGreaterThanOrEqual(16);
      expect(y, name + " vertical padding").toBeGreaterThanOrEqual(12);
      await noPageScroll(page);
      seen.add(await sentence.evaluate((p) => p.parentElement!.parentElement!.className));
    }
    expect(seen.size, "one shared block, one class list").toBe(1);
    await main(page).getByRole("link", { name: "Go to Projects" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Projects" })).toBeVisible();
  });

  test("Projects with no projects: padded sentence and New project (46, 12)", async ({ page }) => {
    await open(page, "projects");
    const sentence = main(page).getByText(/No projects yet/).first();
    await expect(sentence).toBeVisible();
    const { x, y } = await padding(page, /No projects yet/);
    expect(x).toBeGreaterThanOrEqual(16);
    expect(y).toBeGreaterThanOrEqual(12);
    // The header keeps its button; the empty block adds a second one (plan decision 1).
    await expect(main(page).getByRole("button", { name: "New project" })).toHaveCount(2);
    expect(await primaries(page)).toHaveLength(1);
    await main(page).getByRole("button", { name: "New project" }).nth(1).click();
    await expect(page.getByRole("dialog", { name: "New project" })).toBeVisible();
  });

  for (const [width, theme] of [[375, "light"], [375, "dark"], [1440, "light"], [1440, "dark"]] as const)
    test(`axe on the no-project and empty Projects pages at ${width}, ${theme}`, async ({ page }) => {
      await setTheme(page, theme);
      for (const hash of ["overview", "history", "projects"]) {
        await open(page, hash, width, width === 375 ? 812 : 900);
        await oneH1(page);
        await noPageScroll(page);
        await axe(page);
      }
    });
});

test.describe.serial("an empty project", () => {
  let project: string;

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    await page.goto(`${ORIGIN}/?token=${TOKEN}`);
    await page.goto(ORIGIN + "/");
    project = ((await caller(page)("POST", "/projects", { name: "Blank" })) as { id: string }).id;
    await page.close();
  });

  test("Run suites, Manual QC and Test cases: sentence, header action and a matching action in the block (25, 32, 33, 10)", async ({ page }) => {
    for (const [hash, sentence, action] of [
      ["run", "No suites.", "Add suite"],
      ["manual", /no (manual )?(qc )?cycles/i, "New cycle"],
      ["cases", /no test cases yet/i, "New case"],
    ] as const) {
      await open(page, hash);
      await expect(main(page).getByText(sentence).first(), hash).toBeVisible();
      await expect(main(page).getByRole("button", { name: action }), hash).toHaveCount(2);
      expect(await primaries(page), hash).toHaveLength(1);
      await noPageScroll(page);
    }
    // Cases with no cases also offers Import (not "No cases match these filters").
    await expect(main(page).getByRole("link", { name: "Import cases" })).not.toHaveCount(0);
    await expect(main(page).getByText(/No cases match/)).toHaveCount(0);
    await main(page).getByRole("button", { name: "New case" }).nth(1).click();
    await expect(page.getByRole("dialog", { name: "New case" })).toBeVisible();
  });

  test("Drafts inbox offers the AI workbench as a link beside the text, and says what a draft is (38, TB-067 82)", async ({ page }) => {
    await open(page, "ai/drafts");
    await expect(main(page).getByRole("link", { name: "AI workbench" })).toHaveCount(2);
    await expect(main(page).getByText("Nothing waits for you. A draft is a case an AI proposed; it becomes a case only when you accept it.")).toBeVisible();
  });

  test("Live runs: both panels use the shared empty style and the same padding (27)", async ({ page }) => {
    await open(page, "runs");
    const sentences = main(page).locator("section p, section [role=status]").filter({ hasText: /^(Nothing|No )/ });
    // count() does not wait; the panels show Loading first.
    await expect(sentences).toHaveCount(2);
    const looks = await sentences.evaluateAll((nodes) =>
      nodes.map((p) => {
        const parent = getComputedStyle(p.parentElement!);
        return [getComputedStyle(p).fontSize, parent.paddingLeft, parent.paddingTop, parent.paddingBottom].join("|");
      }),
    );
    expect(new Set(looks).size, looks.join(" ; ")).toBe(1);
  });

  test("Run history with a range that has no runs keeps Widen to 90 days; the chart panel says so (43)", async ({ page }) => {
    await open(page, "history");
    await expect(main(page).getByRole("button", { name: "Widen to 90 days" })).toBeVisible();
    await expect(main(page).getByText(/no finished runs/i).first()).toBeVisible();
  });

  test("Overview with no suites has one primary 'Add a suite'; with a suite and no runs, one primary 'Run suites' (22)", async ({ page }) => {
    await open(page, "overview");
    await expect(main(page).getByText(/No suites yet/)).toBeVisible();
    // The header action turns secondary once the data is in, through a colour transition: poll the end state.
    await expect.poll(() => primaries(page)).toHaveLength(1);
    await expect(main(page).getByRole("link", { name: "Add a suite" })).toBeVisible();

    const repo = (await caller(page)("POST", `/projects/${project}/repositories`, { name: "r", location: SAMPLE })) as { id: string };
    await caller(page)("POST", `/projects/${project}/suites`, { name: "Unit", kind: "vitest", repositoryId: repo.id });
    await open(page, "overview");
    await expect(main(page).getByText(/No runs yet/).first()).toBeVisible();
    await expect.poll(() => primaries(page)).toHaveLength(1);
    expect((await primaries(page))[0]).toMatch(/Run suites/);
  });

  // Loading: every request that is not shell data answers late, so the page shows its own loading state.
  const slow = (delay: number) => async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (/\/api\/v1\/(me|projects)$|\/(summary|live)$/.test(path) || route.request().method() !== "GET") return route.continue();
    await new Promise((resolve) => setTimeout(resolve, delay));
    return route.continue();
  };

  test("project pages show their header and one shared loading status of the same size (7, 29)", async ({ page }) => {
    await page.route("**/api/v1/**", slow(2500));
    const sizes = new Map<string, string>();
    const problems: string[] = [];
    for (const [name, hash] of <Array<[string, string]>>[
      ["Overview", "overview"],
      ["Run suites", "run"],
      ["Live runs", "runs"],
      ["Manual QC", "manual"],
      ["Test cases", "cases"],
      ["Drafts inbox", "ai/drafts"],
      ["Run history", "history"],
      ["Evidence", "evidence"],
      ["Reports & exports", "reports"],
      ["Project", "projects/" + project],
      ["Run detail", "runs/" + NO_RUN],
      ["AI job", "ai/jobs/" + NO_UUID],
    ]) {
      await page.goto(`${ORIGIN}/?token=${TOKEN}`);
      await page.goto(`${ORIGIN}/#/${hash}`);
      try {
        await expect(page.locator("main h1:visible")).toHaveCount(1, { timeout: 1500 });
        // All statuses at once: one loaded region may drop its indicator while another still waits.
        // A node removed before the read has no computed style (empty size), so only connected ones count.
        // Looking and reading are one step: a status that goes away between a visibility check and a later read
        // (a loaded machine) leaves nothing to read, and the poll then reads again instead of recording an empty size.
        let found: string[] = [];
        await expect
          .poll(
            async () =>
              (found = await main(page).getByRole("status").evaluateAll((els) =>
                els.filter((el) => el.isConnected && el.getClientRects().length > 0).map((el) => getComputedStyle(el).fontSize).filter(Boolean),
              )),
            { timeout: 1500 },
          )
          .not.toEqual([]);
        sizes.set(name, [...new Set(found)].join("+"));
      } catch {
        problems.push(name + ": header or loading status not visible while the request is pending");
      }
      await page.goto("about:blank");
    }
    expect(problems).toEqual([]);
    expect([...sizes.values()].every((size) => size === "13px"), JSON.stringify([...sizes])).toBe(true);
  });

  // Errors: the server answers 500 to the page's data requests but not to the shell's.
  const broken = async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (/\/api\/v1\/(me|projects)$|\/summary$/.test(path) || route.request().method() !== "GET") return route.continue();
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) });
  };

  test("a failed request shows the header, a shared error block with Retry, and no crash (9, 48)", async ({ page }) => {
    await page.route("**/api/v1/**", broken);
    const problems: string[] = [];
    for (const [name, hash] of <Array<[string, string]>>[
      ["Overview", "overview"],
      ["Run suites", "run"],
      ["Manual QC", "manual"],
      ["Test cases", "cases"],
      ["Drafts inbox", "ai/drafts"],
      ["Run history", "history"],
      ["Evidence", "evidence"],
      ["Reports & exports", "reports"],
      ["Project", "projects/" + project],
    ]) {
      await open(page, hash);
      const alert = main(page).getByRole("alert").first();
      try {
        await expect(alert).toBeVisible({ timeout: 8000 });
        await expect(alert.locator("svg[aria-hidden=true]")).toHaveCount(1);
        await expect(main(page).getByRole("button", { name: "Retry" }).first()).toBeVisible();
        await expect(alert).toContainText(/request failed|cannot be reached|went wrong|internal/i);
      } catch {
        problems.push(name + ": no shared error block with icon, message and Retry");
      }
      await oneH1(page);
    }
    expect(problems).toEqual([]);
    await open(page, "projects/" + project);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Project|Blank/);
  });

  test("Run detail and AI job that cannot load keep their header and show the error block (29, 1)", async ({ page }) => {
    for (const [hash, title] of [["runs/" + NO_RUN, "Run"], ["ai/jobs/" + NO_UUID, "Job"]] as const) {
      await open(page, hash);
      await expect(page.getByRole("heading", { level: 1, name: title }), hash).toBeVisible();
      await expect(main(page).getByRole("alert").first(), hash).toBeVisible();
    }
  });

  test("Retry asks again and the region recovers (9)", async ({ page }) => {
    let calls = 0;
    await page.route(`**/api/v1/projects/${project}/suites`, (route) => {
      calls++;
      return calls === 1 ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) }) : route.continue();
    });
    await open(page, "run");
    await expect(main(page).getByRole("alert").first()).toBeVisible();
    const before = calls;
    await main(page).getByRole("button", { name: "Retry" }).first().click();
    await expect.poll(() => calls).toBeGreaterThan(before);
    await expect(main(page).getByRole("alert")).toHaveCount(0);
  });

  test("Overview keeps the last data and offers Retry when a refresh fails (23)", async ({ page }) => {
    test.setTimeout(60_000);
    await open(page, "overview");
    await expect(page.getByRole("list", { name: "Last finished run per suite" })).toBeVisible();
    await page.route(`**/api/v1/projects/${project}/dashboard`, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) }),
    );
    // The page polls every five seconds.
    const alert = main(page).getByRole("alert");
    await expect(alert).toBeVisible({ timeout: 15_000 });
    await expect(alert).toContainText("Showing the last data loaded");
    await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(page.getByRole("list", { name: "Last finished run per suite" })).toBeVisible();
  });

  for (const [width, theme] of [[375, "light"], [375, "dark"], [1440, "light"], [1440, "dark"]] as const)
    test(`axe on empty, loading and error states at ${width}, ${theme}`, async ({ page }) => {
      test.setTimeout(90_000);
      await setTheme(page, theme);
      const height = width === 375 ? 812 : 900;
      for (const hash of ["run", "manual", "cases", "ai/drafts", "history"]) {
        await open(page, hash, width, height);
        await oneH1(page);
        await noPageScroll(page);
        await axe(page);
      }
      await page.route("**/api/v1/**", broken);
      for (const hash of ["run", "reports", "projects/" + project]) {
        await open(page, hash, width, height);
        await expect(main(page).getByRole("alert").first()).toBeVisible({ timeout: 8000 });
        await noPageScroll(page);
        await axe(page);
      }
      await page.unroute("**/api/v1/**");
      await page.route("**/api/v1/**", slow(4000));
      await page.goto(`${ORIGIN}/?token=${TOKEN}`);
      await page.goto(`${ORIGIN}/#/history`);
      await expect(main(page).getByRole("status").first()).toBeVisible();
      await axe(page);
    });
});
