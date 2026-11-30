import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";

// TB-059 slice c over the web app (criteria 54-59, 61, 62 and the review queue), after the server half in
// apps/server/src/tb059c-baseline.test.ts. The first test is a REAL run of fixtures/visual with this tree's Playwright
// (two failing screenshot comparisons against committed baselines); it proves the reporter hands the baseline path over
// (criterion 57) and drives the viewer, the accept and the queue on the files that run left. The second seeds groups a real
// run does not give (no diff image, no expected image, no recorded path). The third is a hosted server of its own on port
// 4407: who sees the accept button. Every test makes its own project, with a decoy project that sorts first.
// Criterion 58 is replaced by the EM's decision (a zip in both modes, no repository write): the fixture folder is hashed
// before the run and after the accept and must not change.

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures/visual");
const LOCAL_DATA = join(process.env.TB_E2E_SCRATCH!, "data");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const unique = () => Math.random().toString(36).slice(2, 7);
const ZIP_NOTE = "Downloaded: unpack it at your repository root, then commit";
const ACCEPTED = /^Accepted (by .+ )?on /;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Every file under `dir` with its size, mtime and hash. */
function tree(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const info = statSync(join(dir, name));
    out.push(`${name}:${info.isFile() ? `${info.size}:${info.mtimeMs}:${sha(readFileSync(join(dir, name)))}` : "dir"}`);
  }
  return out;
}

async function api(page: Page, method: "GET" | "POST" | "PUT", path: string, data?: unknown) {
  const origin = new URL(page.url()).origin;
  const reply = await page.request.fetch("/api/v1" + path, { method, data, headers: { Origin: origin } });
  expect(reply.status(), method + " " + path + " " + (await reply.text())).toBeLessThan(300);
  return reply.json();
}

/** A decoy project that sorts first and the test's own. The page must visit "/?token=" first. */
async function world(page: Page, label: string) {
  await page.goto("/?token=" + TOKEN);
  const decoy = await api(page, "POST", "/projects", { name: `AAA decoy ${label} ${unique()}` });
  const project = await api(page, "POST", "/projects", { name: `${label} ${unique()}` });
  return { project: project.id as string, decoy: decoy.id as string };
}

/** The page on `hash` for the chosen project: the key is written, then the page reloads and reads it. */
async function openAs(page: Page, project: string, hash: string) {
  await page.goto("/?token=" + TOKEN);
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), project);
  await page.goto("/#/" + hash);
  await page.reload();
}

async function openEvidence(page: Page, origin: string, runId: string) {
  await page.goto(`${origin}/#/runs/${runId}`);
  await expect(page.getByRole("main").getByText(/^Finished · /)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("radio", { name: "Evidence" }).click();
}

/** The root of one comparison: the deepest block holding its baseline line and its View switch. */
const group = (page: Page, baseline: string) => page.locator("div").filter({ has: page.getByText(`Baseline: ${baseline}`) }).filter({ has: page.getByRole("radiogroup", { name: "View" }) }).last();

// ---- direct writes into a server's data folder: what a finished run leaves ----

interface SeedGroup {
  stem: string;
  variants: Array<"expected" | "actual" | "diff">;
  path: string | null;
  commit?: string;
}
/** A finished, failed run with one failed result per group and the group's files, as the server registers them. */
function seedVisual(dataDir: string, project: string, groups: SeedGroup[]) {
  const db = new DatabaseSync(join(dataDir, "bench.db"));
  db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON");
  try {
    const runId = `RUN-20260101T0000${String(Math.floor(Math.random() * 60)).padStart(2, "0")}Z-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
    const at = "2026-01-01T00:01:00.000Z";
    db.prepare("INSERT INTO runs (id, project_id, suite_id, label, target, status, source, created_at, started_at, finished_at, total, passed, failed, evidence) VALUES (?, ?, NULL, ?, '', 'failed', 'native', ?, ?, ?, ?, 0, ?, ?)").run(runId, project, "E2E visual " + unique(), at, at, at, groups.length, groups.length, '{"notStored":[]}');
    const rows: Record<string, string> = {};
    groups.forEach((item, seq) => {
      db.prepare("INSERT INTO results (run_id, seq, case_id, title, file, status, duration_ms, retries, flaky) VALUES (?, ?, ?, ?, NULL, 'failed', 1, 0, 0)").run(runId, seq, item.stem, `Visual ${item.stem}`);
      item.variants.forEach((variant, index) => {
        const bytes = Buffer.concat([PNG, Buffer.from(`${item.stem}-${variant}`)]);
        const path = `artifacts/${runId}/${item.stem}/${item.stem}-${variant}.png`;
        mkdirSync(dirname(join(dataDir, path)), { recursive: true });
        writeFileSync(join(dataDir, path), bytes);
        const id = randomUUID();
        rows[`${item.stem}/${variant}`] = id;
        db.prepare(
          `INSERT INTO artifacts (id, project_id, source, kind, run_id, result_seq, test_title, attempt, test_commit, group_key, variant, name, type, size, path, created_at, sha256, baseline_path)
           VALUES (?, ?, 'run', 'visual-diff', ?, ?, ?, 1, ?, ?, ?, ?, 'image/png', ?, ?, ?, ?, ?)`,
        ).run(id, project, runId, seq, `Visual ${item.stem}`, item.commit ?? null, item.stem, variant, `${item.stem}-${variant}.png`, bytes.length, path, `2026-01-01T00:01:${String(10 + index).padStart(2, "0")}.000Z`, sha(bytes), item.path);
      });
    });
    return { runId, rows };
  } finally {
    db.close();
  }
}

// ======================================================================== a real run of the visual fixture

test("AC54-AC57, AC59, AC61, review queue: a real Playwright run records the baseline path and commit; the viewer shows three images, a slider by keyboard and the size note; Accept downloads a zip, leaves the repository alone and the result failed; the queue lists the other one", async ({ page }) => {
  test.setTimeout(300_000);
  const w = await world(page, "Visual");
  const repository = await api(page, "POST", `/projects/${w.project}/repositories`, { name: "visual fixture", location: FIXTURE });
  const suite = await api(page, "POST", `/projects/${w.project}/suites`, { name: "Visual", kind: "playwright", repositoryId: repository.id });
  const folderBefore = tree(FIXTURE);
  const started = await api(page, "POST", `/suites/${suite.id}/runs`, { workers: 1 });
  const runId = started.id as string;
  await expect.poll(async () => (await (await page.request.get(`/api/v1/runs/${runId}`)).json()).status, { timeout: 200_000, message: "the visual fixture run to finish" }).toMatch(/^(passed|failed|error)$/);
  expect((await (await page.request.get(`/api/v1/runs/${runId}`)).json()).status).toBe("failed");

  // AC57: the reporter's path reaches the expected, actual and diff rows of each comparison; the commit is on the list.
  const files = ((await api(page, "GET", `/runs/${runId}/artifacts?limit=500`)).items as Json[]).filter((item) => item.kind === "visual-diff");
  const rowsOf = (stem: string) => files.filter((item) => item.group?.endsWith("/" + stem));
  const home = rowsOf("home");
  expect(home.map((item) => item.variant).sort(), "home: expected, actual and diff").toEqual(["actual", "diff", "expected"]);
  for (const stem of ["home", "wide"]) {
    expect(rowsOf(stem).length, stem + " has images").toBeGreaterThanOrEqual(2);
    for (const item of rowsOf(stem)) expect(item.baselinePath, `${stem} ${item.variant}: the baseline path inside the repository`).toBe(`visual.check.mjs-snapshots/${stem}.png`);
    expect(rowsOf(stem).every((item) => item.baselineAccepted === null)).toBe(true);
  }
  const gallery = (await api(page, "GET", `/projects/${w.project}/artifacts?kind=visual-diff&limit=100`)).items as Json[];
  const commit = gallery.find((item) => item.runId === runId)?.testCommit as string | null;
  expect(commit, "the run's commit is recorded for the list (a Playwright suite inside a git checkout)").toMatch(/^[0-9a-f]{40}$/);
  expect(tree(FIXTURE), "the run itself wrote nothing into the repository folder").toEqual(folderBefore);

  // AC54, AC57: side by side is the default; expected, actual and diff in that order, each with a text alternative.
  await openEvidence(page, "", runId);
  const imageOf = (variant: string, title: string) => page.getByRole("img", { name: new RegExp(`^${variant} image of .*${title}`) });
  await expect(imageOf("Expected", "VIS01")).toBeVisible();
  const boxes = await Promise.all(["Expected", "Actual", "Diff"].map(async (variant) => (await imageOf(variant, "VIS01").boundingBox())?.x ?? NaN));
  const [expectedBox, actualBox, diffBox] = [boxes[0]!, boxes[1]!, boxes[2]!];
  expect(expectedBox, "expected, then actual, then diff").toBeLessThan(actualBox);
  expect(actualBox).toBeLessThan(diffBox);
  const homeGroup = group(page, "visual.check.mjs-snapshots/home.png");
  const wideGroup = group(page, "visual.check.mjs-snapshots/wide.png");
  await expect(homeGroup.getByRole("radio", { name: "Side by side" })).toBeChecked();
  await expect(homeGroup.getByText(`Commit: ${commit}`)).toBeVisible();
  await expect(wideGroup.getByText(`Commit: ${commit}`)).toBeVisible();
  await expect(page.getByText(/^Sizes differ: /), "same-size images give no note").toHaveCount(1);

  // AC56: another size, in both modes (the images load as they scroll into view).
  await imageOf("Expected", "VIS02").scrollIntoViewIfNeeded();
  await imageOf("Actual", "VIS02").scrollIntoViewIfNeeded();
  await expect(wideGroup.getByText("Sizes differ: 120x60 and 200x100"), "expected first").toBeVisible({ timeout: 20_000 });
  await wideGroup.getByRole("radio", { name: "Slider" }).check();
  await expect(wideGroup.getByRole("slider", { name: "Compare expected and actual" })).toBeVisible();
  await expect(wideGroup.getByText("Sizes differ: 120x60 and 200x100"), "in slider mode too").toBeVisible({ timeout: 20_000 });
  await wideGroup.getByRole("radio", { name: "Side by side" }).check();
  await expect(homeGroup.getByText(/^Sizes differ: /)).toHaveCount(0);

  // AC54: the slider mode by keyboard only: Arrow selects the radio, Tab reaches the slider, Arrow, Home and End move it.
  await homeGroup.getByRole("radio", { name: "Side by side" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(homeGroup.getByRole("radio", { name: "Slider" })).toBeChecked();
  const slider = homeGroup.getByRole("slider", { name: "Compare expected and actual" });
  await page.keyboard.press("Tab");
  await expect(slider).toBeFocused();
  await expect(slider).toHaveAttribute("aria-valuetext", "50% expected, 50% actual");
  await page.keyboard.press("ArrowRight");
  await expect(slider).toHaveAttribute("aria-valuetext", "51% expected, 49% actual");
  await page.keyboard.press("Home");
  await expect(slider).toHaveAttribute("aria-valuetext", "0% expected, 100% actual");
  await page.keyboard.press("End");
  await expect(slider).toHaveAttribute("aria-valuetext", "100% expected, 0% actual");
  await page.keyboard.press("ArrowLeft");
  await expect(slider).toHaveAttribute("aria-valuetext", "99% expected, 1% actual");
  await expect(imageOf("Expected", "VIS01")).toBeVisible();
  await expect(imageOf("Actual", "VIS01")).toBeVisible();
  await expect(imageOf("Diff", "VIS01"), "the slider compares expected and actual only").toHaveCount(0);
  await axe(page);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("ArrowLeft");
  await expect(homeGroup.getByRole("radio", { name: "Side by side" })).toBeChecked();
  await expect(imageOf("Diff", "VIS01")).toBeVisible();

  // AC59, AC61: Accept names the path and the result; confirming downloads the zip with the actual image under that path.
  await homeGroup.getByRole("button", { name: "Accept as new baseline", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Accept as new baseline" });
  await expect(dialog).toContainText("visual.check.mjs-snapshots/home.png");
  await expect(dialog).toContainText("The test result stays failed. Unpack the zip at your repository root and commit it.");
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Accept and download zip" }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe(`baselines-${runId}.zip`);
  const zip = readFileSync((await saved.path())!);
  const actualId = home.find((item) => item.variant === "actual")!.id as string;
  const actualBytes = Buffer.from(await (await page.request.get(`/api/v1/artifacts/${actualId}`)).body());
  expect(zip.subarray(0, 2).toString("latin1")).toBe("PK");
  expect(zip.includes(Buffer.from("visual.check.mjs-snapshots/home.png")), "the entry is named by the baseline path").toBe(true);
  expect(zip.includes(actualBytes), "the entry holds the actual image, byte for byte").toBe(true);
  await expect(homeGroup.getByText(ZIP_NOTE)).toBeVisible();
  await expect(homeGroup.getByText(ACCEPTED)).toBeVisible();
  await expect(homeGroup.getByRole("button", { name: "Download accepted baseline" })).toBeVisible();
  await expect(homeGroup.getByRole("button", { name: "Accept as new baseline", exact: true })).toHaveCount(0);
  await expect(wideGroup.getByRole("button", { name: "Accept as new baseline", exact: true }), "the other comparison is still open").toBeVisible();
  await axe(page);

  // The repeat is a plain download of the same zip; the repository and the result are untouched (AC58 replaced, AC61).
  const again = page.waitForEvent("download");
  await homeGroup.getByRole("button", { name: "Download accepted baseline" }).click();
  expect(readFileSync((await (await again).path())!).includes(actualBytes)).toBe(true);
  expect(tree(FIXTURE), "the repository folder is byte for byte, name for name and mtime for mtime the same").toEqual(folderBefore);
  const runNow = await api(page, "GET", `/runs/${runId}`);
  expect([runNow.status, runNow.failed]).toEqual(["failed", 2]);
  const accepted = ((await api(page, "GET", `/runs/${runId}/artifacts?limit=500`)).items as Json[]).filter((item) => item.baselineAccepted);
  expect(accepted.map((item) => item.id), "only the actual image carries the decision").toEqual([actualId]);

  // The queue: "To review" lists the open comparison, not the accepted one; "Accepted" the reverse; the link opens the run's Evidence tab.
  await openAs(page, w.project, "evidence");
  await expect(page.getByRole("heading", { level: 1, name: "Evidence" })).toBeVisible();
  await page.getByRole("main").getByRole("button", { name: /^(?!Help).* Review$/ }).click();
  await page.getByRole("option", { name: "To review" }).click();
  const cards = page.getByRole("list", { name: "Evidence" });
  await expect(cards.getByRole("button", { name: /wide-actual\.png/ })).toBeVisible();
  await expect(cards.getByRole("button", { name: /home-actual\.png/ })).toHaveCount(0);
  await expect(cards.getByText("Baseline: visual.check.mjs-snapshots/wide.png")).toBeVisible();
  await page.getByRole("main").getByRole("button", { name: /^(?!Help).* Review$/ }).click();
  await page.getByRole("option", { name: "Accepted" }).click();
  await expect(cards.getByRole("button", { name: /home-actual\.png/ })).toBeVisible();
  await expect(cards.getByRole("button", { name: /wide-actual\.png/ })).toHaveCount(0);
  await expect(cards.getByText(ACCEPTED)).toBeVisible();
  await page.getByRole("main").getByRole("button", { name: /^(?!Help).* Review$/ }).click();
  await page.getByRole("option", { name: "To review" }).click();
  await cards.getByRole("link", { name: /^Review in run/ }).click();
  await expect(page).toHaveURL(new RegExp(`#/runs/${runId}\\?tab=evidence`));
  await expect(page.getByRole("radio", { name: "Evidence" })).toBeChecked();
  await expect(wideGroup.getByRole("button", { name: "Accept as new baseline", exact: true })).toBeVisible();
});

// ======================================================================== groups a real run does not give

test("AC55, AC57, AC62: a missing diff or expected image reads 'not produced'; a failed group with no recorded path offers no accept; a group with a path offers it (local mode)", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page, "Visual seed");
  const seeded = seedVisual(LOCAL_DATA, w.project, [
    { stem: "nodiff", variants: ["expected", "actual"], path: "tests/seed.check.mjs-snapshots/nodiff.png" },
    { stem: "noexpected", variants: ["actual", "diff"], path: "tests/seed.check.mjs-snapshots/noexpected.png" },
    { stem: "nopath", variants: ["expected", "actual", "diff"], path: null },
  ]);
  await openEvidence(page, "", seeded.runId);
  const alt = (variant: string, stem: string) => page.getByRole("img", { name: `${variant} image of Visual ${stem}` });

  const noDiff = group(page, "tests/seed.check.mjs-snapshots/nodiff.png");
  await expect(alt("Expected", "nodiff")).toBeVisible();
  await expect(alt("Actual", "nodiff")).toBeVisible();
  await expect(noDiff.locator("figure").filter({ hasText: "Diff" }).getByText("not produced"), "the missing diff keeps its caption").toBeVisible();
  await expect(noDiff.locator("figure").filter({ hasText: "Expected" }).getByText("not produced")).toHaveCount(0);
  await expect(noDiff.getByRole("radio", { name: "Slider" }), "both images exist, so the slider is offered").toBeVisible();
  await expect(noDiff.getByRole("button", { name: "Accept as new baseline", exact: true })).toBeVisible();
  await expect(noDiff.getByText("Commit not recorded")).toBeVisible();

  await expect(alt("Actual", "noexpected")).toBeVisible();
  await expect(alt("Diff", "noexpected")).toBeVisible();
  const noExpected = page.locator("div").filter({ has: page.getByText("Baseline: tests/seed.check.mjs-snapshots/noexpected.png") }).filter({ has: page.getByRole("button", { name: "Accept as new baseline", exact: true }) }).last();
  await expect(noExpected.locator("figure").filter({ hasText: "Expected" }).getByText("not produced")).toBeVisible();
  await expect(noExpected.getByRole("radio", { name: "Slider" }), "no slider without the expected image").toHaveCount(0);

  // AC57: no recorded path says so, and the accept is not offered.
  await expect(page.getByText("Baseline path not recorded", { exact: true })).toBeVisible();
  await expect(page.getByText("Baseline path not recorded: accept is not available for this run")).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept as new baseline", exact: true }), "two groups with a path offer it, the third does not").toHaveCount(2);
  await axe(page);
});

// ======================================================================== hosted: who sees the accept button

const PORT = 4407;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TEMPORARY = "visual temporary password";
const OWN = "visual own password";
const COMMIT = "abcdef0123456789".repeat(2) + "abcdef01";
let server: ChildProcess;
let hostedData = "";
let adminPage: Page;

async function signIn(page: Page, username: string, password: string) {
  await page.goto(ORIGIN + "/");
  await page.getByRole("textbox", { name: "Username" }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}
async function changePassword(page: Page, current: string) {
  await page.getByLabel("Current password").fill(current);
  await page.getByLabel("New password", { exact: true }).fill(OWN);
  await page.getByLabel("Repeat new password").fill(OWN);
  await page.getByRole("button", { name: "Change password" }).click();
}
async function as(browser: Browser, username: string) {
  const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
  await signIn(page, username, OWN);
  await expect(page.getByRole("button", { name: /^Project:/ })).toBeVisible();
  return page;
}

test.describe("hosted", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    const scratch = mkdtempSync(join(tmpdir(), "tb-web-visual-"));
    writeFileSync(join(scratch, "admin_password"), TEMPORARY + "\n");
    hostedData = join(scratch, "data");
    // A server left by an earlier, interrupted run would answer instead of ours, with old accounts: fail at once.
    expect(await fetch(ORIGIN + "/healthz").then(() => "held", () => "free"), `port ${PORT} is held by a leftover test server`).toBe("free");
    server = spawn(
      process.execPath,
      ["../server/src/main.ts", "--port", String(PORT), "--data-dir", hostedData, "--insecure-memory-key", "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
      { stdio: "ignore" },
    );
    await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000, message: "hosted server up" }).toBe(200);
    adminPage = await (await browser.newContext({ acceptDownloads: true })).newPage();
    await signIn(adminPage, "admin", TEMPORARY);
    await changePassword(adminPage, TEMPORARY);
    await expect(adminPage.getByRole("button", { name: "Administrator" })).toBeVisible();
    const admin = caller(adminPage);
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    await admin("POST", "/users", { username: "bob", name: "Bob K", password: TEMPORARY });
    await admin("POST", "/users", { username: "vera", name: "Vera V", password: TEMPORARY });
    await admin("POST", "/users", { username: "client", name: "Client C", password: TEMPORARY, kind: "external", expiresAt: week });
    for (const username of ["bob", "vera", "client"]) {
      const fresh = await browser.newPage();
      await signIn(fresh, username, TEMPORARY);
      await changePassword(fresh, TEMPORARY);
      await expect(fresh.getByRole("button", { name: /^Project:/ })).toBeVisible();
      await fresh.context().close();
    }
  });
  test.afterAll(() => server.kill());

  test("AC59, AC62: the lead sees the path and commit and accepts (a zip downloads, 'Accepted by' shows); a Member and a Viewer see the path, no button and no commit for the Viewer; an external account is refused", async ({ browser }) => {
    test.setTimeout(150_000);
    const admin = caller(adminPage);
    const project = ((await admin("POST", "/projects", { name: "Visual hosted " + unique(), lead: "admin" })) as Json).id as string;
    for (const [username, roleId] of [["bob", "member"], ["vera", "viewer"], ["client", "viewer"]]) await admin("PUT", `/projects/${project}/members`, { username, roleId });
    const seeded = seedVisual(hostedData, project, [{ stem: "shop", variants: ["expected", "actual", "diff"], path: "tests/shop.check.mjs-snapshots/shop.png", commit: COMMIT }]);
    const path = "Baseline: tests/shop.check.mjs-snapshots/shop.png";

    // The lead (the administrator): everything, then the accept.
    await adminPage.goto(ORIGIN + "/");
    await adminPage.reload();
    await openEvidence(adminPage, ORIGIN, seeded.runId);
    const lead = group(adminPage, "tests/shop.check.mjs-snapshots/shop.png");
    await expect(lead.getByText(path)).toBeVisible();
    await expect(lead.getByText(`Commit: ${COMMIT}`)).toBeVisible();
    await lead.getByRole("button", { name: "Accept as new baseline", exact: true }).click();
    const download = adminPage.waitForEvent("download");
    await adminPage.getByRole("dialog", { name: "Accept as new baseline" }).getByRole("button", { name: "Accept and download zip" }).click();
    expect((await download).suggestedFilename()).toBe(`baselines-${seeded.runId}.zip`);
    await expect(lead.getByText(ZIP_NOTE)).toBeVisible();
    await expect(lead.getByText(ACCEPTED)).toBeVisible();
    await expect(lead.getByRole("button", { name: "Download accepted baseline" })).toBeVisible();
    await axe(adminPage);

    // A Member (no suites.manage) and a Viewer: the path, the decision, no button; the Viewer gets no commit.
    const bob = await as(browser, "bob");
    await openEvidence(bob, ORIGIN, seeded.runId);
    const member = group(bob, "tests/shop.check.mjs-snapshots/shop.png");
    await expect(member.getByText(path)).toBeVisible();
    await expect(member.getByText(ACCEPTED), "the decision is shown to a Member").toBeVisible();
    await expect(bob.getByRole("button", { name: /Accept as new baseline|Download accepted baseline/ })).toHaveCount(0);
    const vera = await as(browser, "vera");
    await openEvidence(vera, ORIGIN, seeded.runId);
    const viewer = group(vera, "tests/shop.check.mjs-snapshots/shop.png");
    await expect(viewer.getByText(path)).toBeVisible();
    await expect(viewer.getByText("Commit not recorded"), "the run's commit is withheld from a Viewer").toBeVisible();
    await expect(vera.getByRole("button", { name: /Accept as new baseline|Download accepted baseline/ })).toHaveCount(0);
    // The server refuses what the page hides.
    const refused = await vera.evaluate(
      ([run, id]) => fetch(`/api/v1/runs/${run}/baselines`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ artifactIds: [id] }) }).then((r) => r.status),
      [seeded.runId, seeded.rows["shop/actual"]!] as const,
    );
    expect(refused).toBe(403);
    // An external account reads no evidence.
    const client = await as(browser, "client");
    const external = await client.evaluate((run) => fetch(`/api/v1/runs/${run}/artifacts`).then((r) => r.status), seeded.runId);
    expect(external).toBe(403);
    for (const page of [bob, vera, client]) await page.context().close();
  });
});
