import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-059 slice b over the web app, local mode: the project gallery (criteria 36-41, 43), the case Evidence tab (34, 35), the
// bundle download (44) and the evidence list of the defect dialog (49). The server half (33-42, 44-48, 50, 51, 53, the hash) is
// apps/server/src/tb059b-evidence.test.ts. Every test makes its own project, with a decoy project that sorts first: the page
// must show the project the test chose (written to localStorage before a reload), never the first one.
// Manual files are stored through the API; run files, which only a finished run leaves, are written into the server's data
// folder (the folder the web server of playwright.config.ts uses) as the server registers them.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATA = join(process.env.TB_E2E_SCRATCH!, "data");
// A real 1x1 PNG, so a thumbnail has something to decode.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const unique = () => Math.random().toString(36).slice(2, 7);
const key = (prefix: string) => `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;

async function api(page: Page, method: "GET" | "POST" | "PUT", path: string, data?: unknown) {
  const origin = new URL(page.url()).origin;
  const reply = await page.request.fetch("/api/v1" + path, { method, data, headers: { Origin: origin } });
  expect(reply.status(), method + " " + path + " " + (await reply.text())).toBeLessThan(300);
  return reply.json();
}

interface World {
  project: string;
  decoy: string;
  name: string;
}
/** A decoy project that sorts first (with a file of its own) and the test's project. The page must visit "/?token=" first. */
async function world(page: Page, label: string): Promise<World> {
  await page.goto("/?token=" + TOKEN);
  const decoy = await api(page, "POST", "/projects", { name: `AAA decoy ${label} ${unique()}` });
  const name = `${label} ${unique()}`;
  const project = await api(page, "POST", "/projects", { name });
  const decoyCase = await api(page, "POST", `/projects/${decoy.id}/cases`, { key: key("DC"), title: "Decoy case", status: "ready", steps: [{ action: "a", expected: "b" }] });
  const decoyCycle = await api(page, "POST", `/projects/${decoy.id}/cycles`, { name: "Decoy cycle", filter: {} });
  await upload(page, decoyCycle.id, decoyCase.id, "file", "decoy-only.png", null);
  return { project: project.id, decoy: decoy.id, name };
}

async function upload(page: Page, cycle: string, caseId: string, kind: "file" | "screenshot", name: string, step: number | null, bytes: Buffer = PNG) {
  const origin = new URL(page.url()).origin;
  const reply = await page.request.fetch(`/api/v1/cycles/${cycle}/items/${caseId}/artifacts?kind=${kind}&name=${encodeURIComponent(name)}${step === null ? "" : "&step=" + step}`, {
    method: "POST",
    data: bytes,
    headers: { Origin: origin, "Content-Type": "application/octet-stream" },
  });
  expect(reply.status(), "upload " + name + " " + (await reply.text())).toBe(201);
  return reply.json() as Promise<Json>;
}

async function mkCase(page: Page, project: string, caseKey: string, steps: number) {
  return api(page, "POST", `/projects/${project}/cases`, {
    key: caseKey,
    title: "Case " + caseKey,
    status: "ready",
    steps: Array.from({ length: steps }, (_, at) => ({ action: `${caseKey} action ${at + 1}`, expected: `${caseKey} expect ${at + 1}` })),
  });
}

/** The page on `hash` for the chosen project: the key is written, then the page reloads and reads it. */
async function openAs(page: Page, w: World, hash: string) {
  await page.goto("/?token=" + TOKEN);
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), w.project);
  await page.goto("/#/" + hash);
  await page.reload();
}

const grid = (page: Page) => page.getByRole("list", { name: "Evidence" });
const cardNames = (page: Page) => grid(page).locator("li button span[title]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("title")));
const card = (page: Page, name: string) => grid(page).getByRole("button", { name: new RegExp(name.replace(/[.]/g, "\\.")) });
const showing = (page: Page, shown: number, total: number) => expect(page.getByText(`Showing ${shown} of ${total}`)).toBeVisible();

// ---- direct writes into the server's data folder: what a finished run leaves ----

function dataBase() {
  const db = new DatabaseSync(join(DATA, "bench.db"));
  db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON");
  return db;
}
interface SeedFile {
  name: string;
  kind: string;
  type: string;
  bytes?: Buffer;
  seq?: number | null;
  attempt?: number | null;
  step?: number | null;
  hash?: boolean;
}
/** A finished run with one row per `results` entry and the files, registered as the server does (hash of the bytes). */
function seedRun(project: string, results: Array<{ status: "failed" | "passed"; caseKey: string; title: string }>, files: SeedFile[]) {
  const db = dataBase();
  try {
    const id = `RUN-20260101T0000${String(Math.floor(Math.random() * 60)).padStart(2, "0")}Z-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
    const at = "2026-01-01T00:01:00.000Z";
    db.prepare("INSERT INTO runs (id, project_id, suite_id, label, target, status, source, created_at, started_at, finished_at, total, passed, failed, evidence) VALUES (?, ?, NULL, ?, '', 'failed', 'native', ?, ?, ?, ?, ?, ?, ?)").run(
      id, project, "E2E bundle " + unique(), at, at, at, results.length, results.filter((r) => r.status === "passed").length, results.filter((r) => r.status === "failed").length, '{"notStored":[]}',
    );
    results.forEach((result, seq) =>
      db.prepare("INSERT INTO results (run_id, seq, case_id, title, file, status, duration_ms, retries, flaky, case_key, case_version) VALUES (?, ?, ?, ?, NULL, ?, 1, 0, 0, ?, 1)").run(id, seq, result.caseKey, result.title, result.status, result.caseKey),
    );
    const insert = db.prepare(
      `INSERT INTO artifacts (id, project_id, source, kind, run_id, result_seq, case_key, case_version, step, test_title, attempt, name, type, size, path, created_at, sha256)
       VALUES (?, ?, 'run', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const ids: string[] = [];
    files.forEach((file, index) => {
      const bytes = file.bytes ?? PNG;
      const seq = file.seq === undefined ? 0 : file.seq;
      const path = `artifacts/${id}/a${file.attempt ?? 1}/${file.name}`;
      mkdirSync(dirname(join(DATA, path)), { recursive: true });
      writeFileSync(join(DATA, path), bytes);
      const fileId = randomUUID();
      ids.push(fileId);
      insert.run(fileId, project, file.kind, id, seq, seq === null ? null : results[seq]!.caseKey, file.step ?? null, seq === null ? null : results[seq]!.title, seq === null ? null : (file.attempt ?? 1), file.name, file.type, bytes.length, path, `2026-01-01T00:01:${String(10 + index).padStart(2, "0")}.000Z`, file.hash === false ? null : sha(bytes));
    });
    return { id, ids };
  } finally {
    db.close();
  }
}

// ======================================================================== the gallery

test("AC36-AC41: the gallery lists the chosen project's files, filters by failed, kind, environment and dates, and says why it is empty", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page, "Gallery");
  const [stage, qa] = [await api(page, "POST", `/projects/${w.project}/environments`, { name: "stage-e2e", baseUrl: "https://stage.example.test" }), await api(page, "POST", `/projects/${w.project}/environments`, { name: "qa-e2e", baseUrl: "https://qa.example.test" })];
  const [k1, k2] = [key("GA"), key("GB")];
  const [c1, c2] = [await mkCase(page, w.project, k1, 2), await mkCase(page, w.project, k2, 1)];
  const cycle1 = await api(page, "POST", `/projects/${w.project}/cycles`, { name: "Gallery stage", filter: {}, environmentId: stage.id, caseIds: [c1.id] });
  const cycle2 = await api(page, "POST", `/projects/${w.project}/cycles`, { name: "Gallery qa", filter: {}, environmentId: qa.id, caseIds: [c2.id] });
  // Step 2 of the first case failed: its screenshot and the case-level note file belong to a failed case; the other case passed.
  await api(page, "POST", `/cycles/${cycle1.id}/results`, { results: [{ caseId: c1.id, status: "failed", steps: [{ status: "passed", actual: "" }, { status: "failed", actual: "boom" }] }] });
  await api(page, "POST", `/cycles/${cycle2.id}/results`, { results: [{ caseId: c2.id, status: "passed", steps: [{ status: "passed", actual: "" }] }] });
  await upload(page, cycle1.id, c1.id, "screenshot", "shot-ok.png", 1);
  await upload(page, cycle1.id, c1.id, "screenshot", "shot-bad.png", 2);
  await upload(page, cycle1.id, c1.id, "file", "notes.txt", null, Buffer.from("notes for the case\n"));
  await upload(page, cycle2.id, c2.id, "screenshot", "qa-only.png", 1);

  await openAs(page, w, "evidence");
  await expect(page.getByRole("heading", { level: 1, name: "Evidence" })).toBeVisible();
  await showing(page, 4, 4);
  // Newest first, and only this project's files (the decoy's file is not here).
  expect(await cardNames(page)).toEqual(["qa-only.png", "notes.txt", "shot-bad.png", "shot-ok.png"]);
  await expect(page.getByText("decoy-only.png")).toHaveCount(0);
  await expect(card(page, "shot-ok.png")).toContainText(k1);
  await expect(card(page, "shot-ok.png")).toContainText("Step 1");
  await expect(card(page, "notes.txt")).toContainText("Whole test");
  await expect(card(page, "shot-bad.png").getByRole("img", { name: `${k1} step 2: shot-bad.png` })).toBeVisible();
  await axe(page);

  // AC38: Failed only.
  await page.locator("label", { has: page.getByRole("checkbox", { name: "Failed only" }) }).click();
  await expect(page).toHaveURL(/failed=1/);
  await showing(page, 2, 2);
  expect(await cardNames(page)).toEqual(["notes.txt", "shot-bad.png"]);
  await page.locator("label", { has: page.getByRole("checkbox", { name: "Failed only" }) }).click();
  await showing(page, 4, 4);

  // AC37: the kind filter offers exactly the nine kinds and "All kinds".
  await page.getByRole("button", { name: /Kind/ }).click();
  const kinds = await page.getByRole("option").allInnerTexts();
  expect(kinds[0]!.trim()).toBe("All kinds");
  expect(kinds.slice(1).map((text) => text.trim()).sort()).toEqual(["console-log", "error", "file", "log", "network-log", "screenshot", "trace", "video", "visual-diff"]);
  await page.getByRole("option", { name: "file", exact: true }).click();
  await expect(page).toHaveURL(/kind=file/);
  await showing(page, 1, 1);
  expect(await cardNames(page)).toEqual(["notes.txt"]);
  await page.getByRole("button", { name: /Kind/ }).click();
  await page.getByRole("option", { name: "video", exact: true }).click();
  // AC41: nothing matches.
  await expect(page.getByText("No evidence matches these filters. Change or clear them.")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await showing(page, 4, 4);
  await expect(page).not.toHaveURL(/kind=/);

  // AC39: the environment filter keeps the files recorded on that environment.
  await page.getByRole("button", { name: /Environment/ }).click();
  await page.getByRole("option", { name: "qa-e2e", exact: true }).click();
  await expect(page).toHaveURL(/environment=qa-e2e/);
  await showing(page, 1, 1);
  expect(await cardNames(page)).toEqual(["qa-only.png"]);
  await page.getByRole("button", { name: /Environment/ }).click();
  await page.getByRole("option", { name: "All environments" }).click();
  await showing(page, 4, 4);

  // AC40: a range with files, one without, and an end before the start (the error is at the To field).
  const today = new Date().toISOString().slice(0, 10);
  await page.getByLabel("From", { exact: true }).fill(today);
  await page.getByLabel("To", { exact: true }).fill(today);
  await showing(page, 4, 4);
  await page.getByLabel("From", { exact: true }).fill("2000-01-01");
  await page.getByLabel("To", { exact: true }).fill("2000-01-02");
  await expect(page.getByText("No evidence matches these filters. Change or clear them.")).toBeVisible();
  await page.getByLabel("From", { exact: true }).fill("2030-01-02");
  await page.getByLabel("To", { exact: true }).fill("2030-01-01");
  await expect(page.getByText("Use dates like 2026-11-30, with the end on or after the start.")).toBeVisible();
  await expect(page.getByLabel("To", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await page.goto("/#/evidence");
  await showing(page, 4, 4);

  // The nav item leads here too.
  await page.getByRole("navigation").getByRole("link", { name: "Evidence" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Evidence" })).toBeVisible();

  // A project with nothing says so, and offers no filter reset.
  const empty = await api(page, "POST", "/projects", { name: "Empty evidence " + unique() });
  await openAs(page, { ...w, project: empty.id }, "evidence");
  await expect(page.getByText("No evidence yet. Run a suite or attach evidence to a manual test, and it shows here.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Clear filters" })).toHaveCount(0);
});

test("AC36: 55 files show 50 first, the next page loads on request and is appended", async ({ page }) => {
  const w = await world(page, "Paging");
  const k = key("PG");
  const rows = Array.from({ length: 55 }, (_, index): SeedFile => ({ name: `page-${String(index).padStart(2, "0")}.log`, kind: "log", type: "text/plain; charset=utf-8", bytes: Buffer.from("line " + index), seq: null, hash: false }));
  seedRun(w.project, [{ status: "failed", caseKey: k, title: k + " flows" }], rows);
  await openAs(page, w, "evidence");
  await showing(page, 50, 55);
  await expect(grid(page).getByRole("listitem")).toHaveCount(50);
  const names = await cardNames(page);
  const more = page.getByRole("button", { name: "Load more (5 left)" });
  await more.click();
  await showing(page, 55, 55);
  await expect(grid(page).getByRole("listitem")).toHaveCount(55);
  await expect(page.getByRole("button", { name: /Load more/ })).toHaveCount(0);
  const all = await cardNames(page);
  expect(all.slice(0, 50), "the first page keeps its place").toEqual(names);
  expect(new Set(all).size, "no file twice").toBe(55);
  await expect(page.getByText("decoy-only.png")).toHaveCount(0);
});

test("AC43: Enter opens a preview with the name, case key, step, date and hash; arrows move to the neighbours; Esc closes it and returns focus; every image has a text alternative", async ({ page }) => {
  const w = await world(page, "Preview");
  const k = key("PV");
  const c = await mkCase(page, w.project, k, 2);
  const cycle = await api(page, "POST", `/projects/${w.project}/cycles`, { name: "Preview cycle", filter: {}, caseIds: [c.id] });
  const second = Buffer.concat([PNG, Buffer.from("second picture")]);
  await upload(page, cycle.id, c.id, "screenshot", "first.png", 1);
  await upload(page, cycle.id, c.id, "screenshot", "second.png", 2, second);
  seedRun(w.project, [{ status: "failed", caseKey: k, title: k + " flows" }], [{ name: "old-trace.zip", kind: "trace", type: "application/zip", bytes: Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), hash: false }]);
  await openAs(page, w, "evidence");
  await showing(page, 3, 3);
  const names = await cardNames(page);
  expect(names.sort()).toEqual(["first.png", "old-trace.zip", "second.png"]);
  // Every picture of the grid has the alternative "<case key> step <n>: <name>".
  await expect(page.getByRole("img", { name: `${k} step 1: first.png` })).toBeVisible();
  await expect(page.getByRole("img", { name: `${k} step 2: second.png` })).toBeVisible();

  // Enter on a focused card opens the preview.
  await card(page, "second.png").focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "second.png" })).toBeVisible();
  await expect(dialog.getByRole("img", { name: `${k} step 2: second.png` })).toBeVisible();
  await expect(dialog).toContainText(k);
  await expect(dialog).toContainText("Step 2");
  await expect(dialog).toContainText(/Date\s*\S/);
  await expect(dialog.locator("p", { hasText: "SHA-256: " + sha(second) }), "the hash of the stored bytes").toBeVisible();
  await axe(page);

  // Arrow keys move through the loaded list, in the order of the grid.
  const order = await cardNames(page);
  const at = order.indexOf("second.png");
  const title = async () => dialog.getByRole("heading").first().innerText();
  if (at < order.length - 1) {
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("heading", { name: order[at + 1]! })).toBeVisible();
    await page.keyboard.press("ArrowLeft");
  } else {
    await page.keyboard.press("ArrowLeft");
    await expect(dialog.getByRole("heading", { name: order[at - 1]! })).toBeVisible();
    await page.keyboard.press("ArrowRight");
  }
  await expect(dialog.getByRole("heading", { name: "second.png" })).toBeVisible();
  expect(await title()).toBe("second.png");

  // A file with no recorded hash says so; Esc closes and the card has the focus again.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(card(page, "second.png")).toBeFocused();
  await card(page, "old-trace.zip").click();
  await expect(dialog.locator("p", { hasText: "SHA-256: not recorded" })).toBeVisible();
  await expect(dialog).toContainText("is not shown here. Download it to open it.");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

// ======================================================================== the case's Evidence tab

test("AC34, AC35: a case's Evidence tab lists a step's files when its row is opened, the whole-test files under Whole test, a step the case lacks under Extra step, and all files newest first", async ({ page }) => {
  const w = await world(page, "Case tab");
  const k = key("CT");
  const c = await mkCase(page, w.project, k, 2);
  const bare = key("CU");
  const noExtra = await mkCase(page, w.project, bare, 1);
  const cycle = await api(page, "POST", `/projects/${w.project}/cycles`, { name: "Tab cycle", filter: {}, caseIds: [c.id, noExtra.id] });
  await upload(page, cycle.id, c.id, "screenshot", "step-one.png", 1);
  await upload(page, cycle.id, c.id, "screenshot", "step-two.png", 2);
  await upload(page, cycle.id, c.id, "file", "whole.txt", null, Buffer.from("whole test note\n"));
  await upload(page, cycle.id, c.id, "screenshot", "ninth.png", 9);
  await upload(page, cycle.id, noExtra.id, "screenshot", "bare-one.png", 1);
  // A run's file of the same case meets the cycle's in this list.
  seedRun(w.project, [{ status: "failed", caseKey: k, title: k + " flows" }], [{ name: "run-shot.png", kind: "screenshot", type: "image/png", step: 2, attempt: 1 }]);

  await openAs(page, w, "cases");
  await page.getByRole("link", { name: k, exact: true }).click();
  const drawer = page.getByRole("dialog", { name: k });
  await drawer.getByRole("tab", { name: "Evidence" }).click();
  await expect(drawer.getByText("By step", { exact: true })).toBeVisible();
  const row = (title: string | RegExp) => drawer.getByRole("button", { name: title });
  // A row is a section that loads its files when it is opened (the All evidence list below it is open from the start).
  const section = (title: string) => drawer.locator("li").filter({ has: page.getByRole("button", { name: title }) }).first();
  const step2 = section(`Step 2: ${k} action 2`);
  await expect(step2.getByText("step-two.png")).toHaveCount(0);
  await row(`Step 2: ${k} action 2`).click();
  await expect(step2.getByText("step-two.png")).toBeVisible();
  await expect(step2.getByRole("link", { name: /^Run #/ }), "a run's file of that step is there too").toBeVisible();
  await expect(step2.getByText("run-shot.png")).toBeVisible();
  await expect(step2.getByText("step-one.png")).toHaveCount(0);
  await row(`Step 1: ${k} action 1`).click();
  await expect(section(`Step 1: ${k} action 1`).getByText("step-one.png")).toBeVisible();
  await row("Whole test").click();
  await expect(section("Whole test").getByText("whole.txt")).toBeVisible();
  await expect(section("Whole test").getByText("step-two.png")).toHaveCount(0);
  // AC35: step 9 is not a step of this case: Extra step.
  await row("Extra step").click();
  await expect(section("Extra step").getByText("ninth.png")).toBeVisible();
  // All evidence: every file, newest first, with its source.
  const all = drawer.getByText("All evidence", { exact: true });
  await expect(all).toBeVisible();
  await expect(drawer.getByText("Manual").first()).toBeVisible();
  await expect(drawer.getByText("Test run").first()).toBeVisible();
  await axe(page);
  // A file opens the preview, and the preview closes back to the tab.
  await drawer.getByRole("button", { name: "whole.txt" }).last().click();
  await expect(page.getByRole("dialog", { name: "whole.txt" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "whole.txt" })).toHaveCount(0);
  await expect(drawer).toBeVisible();
  // The drawer never left, so "visible" is no proof: an Escape sent before the focus is back in it is lost (TB-090).
  await expect(drawer.getByRole("button", { name: "whole.txt" }).last(), "the focus is back in the drawer").toBeFocused();

  // A case with no file past its steps has no Extra step row.
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: bare, exact: true }).click();
  const second = page.getByRole("dialog", { name: bare });
  await second.getByRole("tab", { name: "Evidence" }).click();
  await expect(second.getByRole("button", { name: `Step 1: ${bare} action 1` })).toBeVisible();
  await expect(second.getByRole("button", { name: "Extra step" })).toHaveCount(0);
});

// ======================================================================== the bundle

test("AC44: a failed test's Download evidence saves a zip with summary.json, error.txt and its files; a passed test has no such link", async ({ page }) => {
  const w = await world(page, "Bundle");
  const k = key("BN");
  const shot = Buffer.concat([PNG, Buffer.from("bundle shot " + unique())]);
  const { id } = seedRun(
    w.project,
    [{ status: "failed", caseKey: k, title: k + " fails" }, { status: "passed", caseKey: key("BP"), title: "a passing test" }],
    [
      { name: "shot.png", kind: "screenshot", type: "image/png", bytes: shot, seq: 0, attempt: 1 },
      { name: "trace.zip", kind: "trace", type: "application/zip", bytes: Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0]), Buffer.from("trace")]), seq: 0, attempt: 2 },
      { name: "passing.png", kind: "screenshot", type: "image/png", seq: 1, attempt: 1 },
    ],
  );
  await openAs(page, w, "runs/" + id);
  await expect(page.getByRole("main").getByText(/^Finished · /)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("radio", { name: "Evidence" }).click();
  await expect(page.getByText(k + " fails")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download evidence" }), "one link: the failed test's").toHaveCount(1);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download evidence" }).click()]);
  expect(download.suggestedFilename()).toBe(`evidence-${id}-0.zip`);
  const bytes = readFileSync(await download.path());
  expect(bytes.subarray(0, 4).toString("latin1")).toBe("PK\u0003\u0004");
  const text = bytes.toString("latin1");
  for (const name of ["summary.json", "error.txt", "attempt-1/shot.png", "attempt-2/trace.zip"]) expect(text, name + " is an entry").toContain(name);
  expect(text, "the passed test's file is not in it").not.toContain("passing.png");
  expect(bytes.includes(shot), "the file's bytes are stored whole").toBe(true);
});

// ======================================================================== the defect dialog

test("AC49: the defect dialog opened from a failed step preselects that step's files, they can be unticked, and the defect gets the rest", async ({ page }) => {
  const w = await world(page, "Defect dialog");
  const k = key("DD");
  const c = await mkCase(page, w.project, k, 3);
  const cycle = await api(page, "POST", `/projects/${w.project}/cycles`, { name: "Defect cycle", filter: {}, caseIds: [c.id] });
  await api(page, "PUT", `/projects/${w.project}/secrets`, { name: "GITLAB_TOKEN", value: "glpat-e2e-token" });
  await api(page, "PUT", `/projects/${w.project}/tracker`, { kind: "gitlab", baseUrl: "https://gitlab.example.test", projectKey: "team/app", tokenSecret: "GITLAB_TOKEN" });
  const one = await upload(page, cycle.id, c.id, "screenshot", "step-one.png", 1);
  const twoA = await upload(page, cycle.id, c.id, "screenshot", "step-two-a.png", 2);
  const twoB = await upload(page, cycle.id, c.id, "screenshot", "step-two-b.png", 2);
  const whole = await upload(page, cycle.id, c.id, "file", "whole.png", null);
  // The tracker is faked; the defect it answers with is a real one, so the attach reaches the store.
  const defect = await api(page, "POST", `/projects/${w.project}/defects`, { key: "BUG-" + unique(), url: "https://tracker.example.test/BUG-1", title: "Step 2 fails", caseKey: k });
  await page.route("**/api/v1/projects/*/defects/create", (route) => route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(defect) }));

  await openAs(page, w, "manual/" + cycle.id);
  await expect(page.getByRole("heading", { level: 1, name: "Defect cycle" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Case " + k })).toBeVisible();
  await page.keyboard.press("p");
  await page.keyboard.press("f");
  await page.keyboard.type("boom");
  await page.keyboard.press("Escape");
  await page.keyboard.press("d");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(`[${k}] step 2: ${k} action 2`);
  const box = (label: string) => dialog.getByRole("checkbox", { name: label });
  await expect(dialog.getByText("Evidence to attach")).toBeVisible();
  await expect(box("step-two-a.png (step 2)")).toBeChecked();
  await expect(box("step-two-b.png (step 2)")).toBeChecked();
  await expect(box("step-one.png (step 1)")).not.toBeChecked();
  await expect(box("whole.png (whole case)")).not.toBeChecked();
  await expect(dialog.getByText("2 of 20 selected")).toBeVisible();
  // Unticking is a person's choice: one file less.
  await dialog.locator("label").filter({ has: page.getByRole("checkbox", { name: "step-two-b.png (step 2)" }) }).click();
  await expect(box("step-two-b.png (step 2)")).not.toBeChecked();
  await expect(dialog.getByText("1 of 20 selected")).toBeVisible();
  await dialog.getByRole("button", { name: "Create defect" }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => ((await (await page.request.get(`/api/v1/defects/${defect.id}/artifacts`)).json()) as { items: Array<{ id: string }> }).items.map((item) => item.id), { timeout: 15_000, message: "the defect lists the ticked file" })
    .toEqual([twoA.id]);
  expect([one.id, twoB.id, whole.id]).not.toContain(twoA.id);
});
