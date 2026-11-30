import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-083b over the web app, local mode: the Quarantine table says when an entry ends in words ("Expires in 2 days", "Expired";
// criteria 38, 39), the notification settings list "Quarantine expiring" switched on (35), and a quarantine.expiring notification
// opens the project's Integrations tab, from another project's page and from the same project's page on another tab (24). The
// server half (the rule, the key, the mute, the Scheduler; 23, 25-34, 36, 37) is apps/server/src/tb083b-expiry.test.ts.
// The e2e server runs the real Scheduler every 30 s, which would add its own notice for an entry set for more than 3 days that ends
// within 3 days. So no seeded entry qualifies: the near ones are SHORT entries (set for 2 days or 1 day: the table still reads
// "Expires in 2 days"), the expired one is past, the far one is 20 days away; the notice is seeded by SQL and already read, so the
// unread count that tb046-notifications.spec.ts relies on never moves.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATA = join(process.env.TB_E2E_SCRATCH!, "data");
const DAY = 86_400_000;
const unique = () => Math.random().toString(36).slice(2, 8);
const bell = (page: Page) => page.locator('button[aria-label^="Notifications"]');
const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });

async function api(page: Page, method: "GET" | "POST" | "PUT", path: string, data?: unknown): Promise<Json> {
  const origin = new URL(page.url()).origin;
  const reply = await page.request.fetch("/api/v1" + path, { method, data, headers: { Origin: origin } });
  expect(reply.status(), method + " " + path + " " + (await reply.text())).toBeLessThan(300);
  return reply.json();
}

function sql(run: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(DATA, "bench.db"));
  try {
    db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON");
    run(db);
  } finally {
    db.close();
  }
}

interface World {
  decoy: { id: string; name: string };
  project: { id: string; name: string };
  keys: { near: string; tomorrow: string; gone: string; far: string; noticed: string };
  noticeText: string;
}

/** A decoy project that sorts first, and the test's project with four entries that read differently and one read notice. */
async function world(page: Page): Promise<World> {
  await page.goto("/?token=" + TOKEN);
  const id = unique();
  const decoy = await api(page, "POST", "/projects", { name: "A decoy " + id });
  const project = await api(page, "POST", "/projects", { name: "Quarantine e2e " + id });
  const keys = { near: "near-" + id, tomorrow: "tomorrow-" + id, gone: "gone-" + id, far: "far-" + id, noticed: "noticed-" + id };
  const put = (caseKey: string, days: number) => api(page, "PUT", `/projects/${project.id}/quarantine`, { caseKey, reason: "Flaky " + caseKey, owner: "Dana", days });
  await put(keys.near, 2); // set for 2 days: ends in 2 days, and the tick ignores it (a short entry)
  await put(keys.far, 20);
  await put(keys.noticed, 2);

  const noon = new Date();
  noon.setDate(noon.getDate() + 1);
  noon.setHours(12, 0, 0, 0); // tomorrow at 12:00 local exists in every zone: one calendar day away
  const past = Date.now() - DAY;
  const noticeText = `${keys.noticed}: quarantine ends on ${new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10)}`;
  sql((db) => {
    const entry = db.prepare("INSERT INTO quarantine (project_id, case_key, reason, owner, expires_at, created_at) VALUES (?, ?, ?, 'Dana', ?, ?)");
    entry.run(project.id, keys.tomorrow, "Flaky " + keys.tomorrow, noon.toISOString(), new Date(noon.getTime() - DAY).toISOString()); // set for 1 day
    entry.run(project.id, keys.gone, "Flaky " + keys.gone, new Date(past).toISOString(), new Date(past - 10 * DAY).toISOString()); // expired yesterday
    const now = new Date().toISOString();
    db.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at, read_at) VALUES ('quarantine.expiring', ?, 'quarantine', ?, ?, ?, ?, ?)").run(
      project.id, keys.noticed, "e2e:" + randomUUID(), noticeText, now, now,
    );
  });
  return { decoy, project, keys, noticeText };
}

const row = (page: Page, key: string) => page.getByRole("row").filter({ hasText: key });

test("AC38, AC39: the Quarantine table says 'Expires in 2 days', 'Expires in 1 day' and 'Expired' in words, the far entry has the date only; axe passes", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page);
  await page.goto(`/#/projects/${w.project.id}?tab=integrations`);
  await page.reload();
  await expect(tab(page, "Integrations")).toHaveAttribute("aria-selected", "true");
  const table = page.getByRole("grid", { name: "Quarantined cases" });
  await expect(table).toBeVisible();

  await expect(row(page, w.keys.near)).toContainText("Expires in 2 days");
  await expect(row(page, w.keys.tomorrow)).toContainText("Expires in 1 day");
  const gone = row(page, w.keys.gone);
  await expect(gone).toContainText("Expired");
  await expect(gone, "the date stays, struck through, and the words carry the meaning").toContainText(/\d{4}|\d{1,2}[ :/.-]/);
  await expect(gone.locator(".line-through")).toHaveCount(1);
  await expect(row(page, w.keys.near).locator(".line-through"), "an entry that is not over is not struck").toHaveCount(0);
  const far = row(page, w.keys.far);
  await expect(far).toBeVisible();
  await expect(far).not.toContainText(/Expire/);
  await axe(page);
});

test("AC24: a quarantine.expiring notice opened from the bell while another project's page is open shows the Integrations tab of ITS project", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page);
  await page.evaluate((chosen) => localStorage.setItem("test-bench-project", chosen), w.decoy.id);
  await page.goto(`/#/projects/${w.decoy.id}`);
  await page.reload();
  await expect(tab(page, "Environments")).toHaveAttribute("aria-selected", "true");

  await expect(bell(page)).toBeVisible();
  await bell(page).click();
  const panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel).toBeVisible();
  const notice = panel.getByRole("listitem").filter({ hasText: w.noticeText });
  await expect(notice).toBeVisible({ timeout: 30_000 }); // the bell polls every 5 s
  await expect(notice).toContainText(w.project.name);
  await expect(notice.getByText("New", { exact: true }), "the seeded row is already read").toHaveCount(0);
  await notice.getByRole("link").click();

  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/projects/${w.project.id}\\?tab=integrations$`));
  await expect(tab(page, "Integrations")).toHaveAttribute("aria-selected", "true");
  await expect(row(page, w.keys.noticed)).toContainText("Expires in 2 days");
});

// AC24(b) is the regression guard for the ProjectPage key: AC24(a) (another project) passes without it, only this one needs it.
test("AC24: the same notice opened while the project's own page is on another tab switches to its Integrations tab", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page);
  await page.evaluate((chosen) => localStorage.setItem("test-bench-project", chosen), w.project.id);
  await page.goto(`/#/projects/${w.project.id}`);
  await page.reload();
  await tab(page, "Environments").click();
  await expect(tab(page, "Environments")).toHaveAttribute("aria-selected", "true");
  await expect(tab(page, "Integrations")).toHaveAttribute("aria-selected", "false");

  await bell(page).click();
  const panel = page.getByRole("dialog", { name: "Notifications" });
  const notice = panel.getByRole("listitem").filter({ hasText: w.noticeText });
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await notice.getByRole("link").click();

  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/projects/${w.project.id}\\?tab=integrations$`));
  await expect(tab(page, "Integrations")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("grid", { name: "Quarantined cases" })).toBeVisible();
});

test("AC35: the notification settings list 'Quarantine expiring' last and switched on; switching it off is stored and it is switched on again", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/?token=" + TOKEN);
  await page.goto("/#/overview");
  await page.reload();
  await expect(bell(page)).toBeVisible();
  try {
    await bell(page).click();
    await page.getByRole("dialog", { name: "Notifications" }).getByRole("button", { name: "Notification settings" }).click();
    const settings = page.getByRole("dialog", { name: "Notification settings" });
    await expect(settings.getByRole("switch")).toHaveCount(10);
    await expect(settings.getByRole("switch").last()).toHaveAccessibleName("Quarantine expiring");
    const expiring = settings.getByRole("switch", { name: "Quarantine expiring" });
    await expect(expiring).toBeChecked();
    await settings.locator("label", { has: page.getByRole("switch", { name: "Quarantine expiring" }) }).click();
    await expect(expiring).not.toBeChecked();
    await expect.poll(async () => (await api(page, "GET", "/notifications/settings")).kinds["quarantine.expiring"], { timeout: 10_000, message: "the stored setting" }).toBe(false);
  } finally {
    await api(page, "PUT", "/notifications/settings", { kinds: { "quarantine.expiring": true } });
  }
  expect((await api(page, "GET", "/notifications/settings")).kinds["quarantine.expiring"]).toBe(true);
});
