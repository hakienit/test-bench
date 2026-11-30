import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-078b over the web app, local mode: the Overview shows "Next run: <suite>, today|tomorrow at HH:MM" and the missed night of a
// scheduled suite, as text and in reading order (criteria 32-34, 38), shows nothing for a project without an enabled schedule (33),
// and a schedule.missed notification opens the Overview of ITS project while another one is chosen (28). The server half (the
// notice, the muting, the data rules 28-37) is apps/server/src/tb078b-signals.test.ts. Stale items (35-37) are not here: they need a
// run older than 48 hours, which the e2e server's real clock cannot give without moving `saved_at` back, and that would let its real
// scheduler fire.
// The e2e server runs the real scheduler every 30 s, so this spec keeps it idle: the schedule is saved through the API (saved_at is
// now) with a time 5 hours ahead, saved_at is never moved back, and the one past occurrence (yesterday, missed) lies before saved_at,
// so the scheduler never acts on it and writes no notice. The seeded notification is already read, so the unread count that
// tb046-notifications.spec.ts relies on never moves.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const DATA = join(process.env.TB_E2E_SCRATCH!, "data");
const HOUR = 3_600_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const unique = () => Math.random().toString(36).slice(2, 8);
const pad = (n: number) => String(n).padStart(2, "0");
const hhmm = (at: Date) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
const bell = (page: Page) => page.locator('button[aria-label^="Notifications"]');

async function api(page: Page, method: "GET" | "POST" | "PUT", path: string, data?: unknown): Promise<Json> {
  const origin = new URL(page.url()).origin;
  const reply = await page.request.fetch("/api/v1" + path, { method, data, headers: { Origin: origin } });
  expect(reply.status(), method + " " + path + " " + (await reply.text())).toBeLessThan(300);
  return reply.json();
}

interface World {
  decoy: { id: string; name: string };
  project: { id: string; name: string };
  suite: string;
  suiteName: string;
  time: string;
  missedText: string;
  noticeText: string;
}

/**
 * A decoy project that sorts first (no schedule) and the test's project with one suite, a case that never ran (so the case list of
 * Needs attention is not empty), an enabled schedule 5 hours ahead, yesterday's missed night and one read schedule.missed notice.
 */
async function world(page: Page): Promise<World> {
  await page.goto("/?token=" + TOKEN);
  const id = unique();
  const decoy = await api(page, "POST", "/projects", { name: "A decoy " + id });
  const project = await api(page, "POST", "/projects", { name: "Sched e2e " + id });
  const repository = await api(page, "POST", `/projects/${project.id}/repositories`, { name: "sample", location: SAMPLE });
  const suiteName = "Smoke " + id;
  const suite = await api(page, "POST", `/projects/${project.id}/suites`, { name: suiteName, kind: "vitest", repositoryId: repository.id, targets: [{ id: "all", label: "All", args: [] }] });
  await api(page, "POST", `/projects/${project.id}/cases`, { key: "SC-" + Math.floor(1000 + Math.random() * 9000), title: "Case never run " + id, status: "ready", steps: [{ action: "a", expected: "b" }] });
  const time = hhmm(new Date(Date.now() + 5 * HOUR));
  const saved = await api(page, "PUT", `/suites/${suite.id}/schedule`, { enabled: true, time });
  expect(saved.schedule.enabled).toBe(true);

  // Yesterday's night, missed: a row before saved_at, so the scheduler never touches it. 12:00 local exists on every day of every zone.
  const night = new Date();
  night.setDate(night.getDate() - 1);
  night.setHours(12, 0, 0, 0);
  const date = `${night.getFullYear()}-${pad(night.getMonth() + 1)}-${pad(night.getDate())}`;
  const noticeText = `${suiteName}: 1 scheduled run missed`;
  const db = new DatabaseSync(join(DATA, "bench.db"));
  try {
    db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON");
    db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, ?, ?, 'app-not-running', ?)").run(suite.id, date, night.toISOString(), night.toISOString());
    const now = new Date().toISOString();
    db.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at, read_at) VALUES ('schedule.missed', ?, 'suite', ?, ?, ?, ?, ?)").run(
      project.id, suite.id, "e2e:" + randomUUID(), noticeText, now, now,
    );
  } finally {
    db.close();
  }
  return {
    decoy,
    project,
    suite: suite.id,
    suiteName,
    time,
    missedText: `${suiteName}: scheduled run missed at 12:00 on ${night.getDate()} ${MONTHS[night.getMonth()]} (app was not running)`,
    noticeText,
  };
}

/** The Overview of `projectId`: the key is written, then the page reloads and reads it (as the other specs do). */
async function overviewOf(page: Page, projectId: string) {
  await page.evaluate((chosen) => localStorage.setItem("test-bench-project", chosen), projectId);
  await page.goto("/#/overview");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
}

test("AC32, AC33, AC34, AC38: the Overview shows the next run and the missed night as text, in reading order before the case list, and nothing for a project with no schedule; axe passes", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page);
  await overviewOf(page, w.project.id);

  // AC32: the real clock decides the day, so today or tomorrow; the time is the one saved.
  const next = page.getByText(new RegExp(`^Next run: ${w.suiteName}, (today|tomorrow) at ${w.time}$`));
  await expect(next).toBeVisible();

  // AC34: the sentence names the night and the reason, in the schedule list of Needs attention.
  const list = page.getByRole("list", { name: "Scheduled runs" });
  await expect(list).toBeVisible();
  const item = list.getByRole("listitem").filter({ hasText: w.missedText });
  await expect(item).toHaveCount(1);
  await expect(item.getByText("Schedule", { exact: true })).toBeVisible();
  await expect(item.getByRole("link", { name: new RegExp(w.missedText.replace(/[()]/g, "\\$&")) })).toHaveAttribute("href", "#/run");
  // The aside counts both lists: the one missed night and the one case that never ran.
  await expect(page.getByText(/^2 items · sorted by severity$/)).toBeVisible();
  const caseLink = page.getByRole("link", { name: /Case never run/ });
  await expect(caseLink).toBeVisible();

  // AC38: reading order is the line, then the schedule list, then the case list; every one of them is text.
  const order = await page.evaluate(() => {
    const line = [...document.querySelectorAll("main p")].find((node) => /^Next run:/.test(node.textContent ?? ""));
    const schedule = document.querySelector('ul[aria-label="Scheduled runs"]');
    const cases = [...document.querySelectorAll("main a")].find((node) => (node.getAttribute("href") ?? "").includes("cases?case="));
    const follows = (first: Element | null | undefined, second: Element | null | undefined) => !!first && !!second && !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
    return { found: [!!line, !!schedule, !!cases], lineBeforeList: follows(line, schedule), listBeforeCases: follows(schedule, cases) };
  });
  expect(order).toEqual({ found: [true, true, true], lineBeforeList: true, listBeforeCases: true });
  await axe(page);

  // AC33: a project with no enabled schedule shows neither the line nor the list.
  await overviewOf(page, w.decoy.id);
  await expect(page.getByRole("button", { name: "Project: " + w.decoy.name })).toBeVisible();
  await expect(page.getByText(/^Next run:/)).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Scheduled runs" })).toHaveCount(0);

  // Switching the schedule off removes both at once (only enabled schedules are watched).
  await api(page, "PUT", `/suites/${w.suite}/schedule`, { enabled: false, time: w.time });
  await overviewOf(page, w.project.id);
  await expect(page.getByRole("link", { name: /Case never run/ })).toBeVisible();
  await expect(page.getByText(/^Next run:/)).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Scheduled runs" })).toHaveCount(0);
});

test("AC28: opening a schedule.missed notification from the bell while another project is chosen shows the Overview of the notice's project and leaves the address as the link", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page);
  await overviewOf(page, w.decoy.id);
  await expect(page.getByRole("button", { name: "Project: " + w.decoy.name })).toBeVisible();
  await expect(page.getByText(/^Next run:/)).toHaveCount(0);

  await expect(bell(page)).toBeVisible();
  await bell(page).click();
  const panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel).toBeVisible();
  const row = panel.getByRole("listitem").filter({ hasText: w.noticeText });
  await expect(row).toBeVisible({ timeout: 30_000 }); // the bell polls every 5 s
  await expect(row).toContainText(w.project.name);
  await expect(row.getByText("New", { exact: true }), "the seeded row is already read").toHaveCount(0);
  await row.getByRole("link").click();

  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/overview\\?project=${w.project.id}$`));
  await expect(page.getByRole("button", { name: "Project: " + w.project.name })).toBeVisible();
  await expect(page.getByText(new RegExp(`^Next run: ${w.suiteName}, (today|tomorrow) at ${w.time}$`))).toBeVisible();
  await expect(page.getByRole("list", { name: "Scheduled runs" }).getByText(w.missedText)).toBeVisible();
  // The address keeps the link as it was (the desktop shell marks the notice read only while the hash still equals it).
  await expect(page).toHaveURL(new RegExp(`#/overview\\?project=${w.project.id}$`));
});

test("TB-078b decision 3: a pick in the project switcher while the notice's query is still in the address is not overridden", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page);
  await overviewOf(page, w.decoy.id);
  await page.goto(`/#/overview?project=${w.project.id}`); // what the bell link does: a hash change, no reload
  await expect(page.getByRole("button", { name: "Project: " + w.project.name })).toBeVisible();
  await expect(page.getByText(new RegExp(`^Next run: ${w.suiteName},`))).toBeVisible();

  await page.getByRole("button", { name: /^Project:/ }).click();
  await page.getByRole("menuitemradio", { name: w.decoy.name }).click();
  await expect(page.getByRole("button", { name: "Project: " + w.decoy.name })).toBeVisible();
  await expect(page.getByText(/^Next run:/)).toHaveCount(0);
});

test("TB-078b decision 3: a second notice for the same project, opened after a pick of another project, shows that project again", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page);
  await overviewOf(page, w.decoy.id);
  const next = page.getByText(new RegExp(`^Next run: ${w.suiteName},`));
  const openNotice = async () => {
    await bell(page).click();
    const panel = page.getByRole("dialog", { name: "Notifications" });
    await expect(panel).toBeVisible();
    await panel.getByRole("listitem").filter({ hasText: w.noticeText }).getByRole("link").click();
    await expect(panel).toBeHidden();
  };

  await openNotice(); // notice for X
  await expect(page.getByRole("button", { name: "Project: " + w.project.name })).toBeVisible();
  await expect(next).toBeVisible();
  await page.getByRole("button", { name: /^Project:/ }).click(); // pick Y
  await page.getByRole("menuitemradio", { name: w.decoy.name }).click();
  await expect(page.getByRole("button", { name: "Project: " + w.decoy.name })).toBeVisible();
  await expect(next).toHaveCount(0);

  await openNotice(); // the same notice for X again
  await expect(page.getByRole("button", { name: "Project: " + w.project.name })).toBeVisible();
  await expect(next).toBeVisible();
});
