import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";

// TB-078a over the web app, local mode: the schedule section of "Edit suite" (criteria 1, 2, 3, 7, 39, 44). Hosted has no
// section (criterion 10): the unit test of the dialog covers it, as hosted.spec.ts has no suite dialog. The time is
// 12 hours from now, so the real scheduler of the e2e server never fires during the run.
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const FAR = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + 12 * 3_600_000));

interface Api {
  get(path: string): Promise<any>;
  post(path: string, data?: object): Promise<any>;
}

async function session(page: Page): Promise<Api> {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  return {
    async get(path) {
      const reply = await page.request.get("/api/v1" + path);
      expect(reply.ok(), path + " " + (await reply.text())).toBe(true);
      return reply.json();
    },
    async post(path, data = {}) {
      const reply = await page.request.post("/api/v1" + path, { data, headers: { Origin: origin } });
      expect(reply.ok(), path + " " + (await reply.text())).toBe(true);
      return reply.json();
    },
  };
}

/** A decoy project that sorts first, then the project under test with a repository, an optional production environment and one suite. */
async function seed(api: Api, name: string, production: boolean) {
  await api.post("/projects", { name: "A decoy " + name });
  const project = await api.post("/projects", { name });
  await api.post(`/projects/${project.id}/repositories`, { name: "sample", location: SAMPLE });
  const environment = production ? await api.post(`/projects/${project.id}/environments`, { name: "live", baseUrl: "https://live.example.test/", production: true }) : null;
  const suite = await api.post(`/projects/${project.id}/suites`, {
    name: "Nightly",
    kind: "vitest",
    ...(environment ? { environmentId: environment.id } : {}),
    targets: [{ id: "all", label: "All", args: [] }],
  });
  return { project, suite, environment };
}

/** Opens the run page of the project (the app reads its remembered project at start, so the page loads again) and the suite's edit dialog. */
async function openEdit(page: Page, projectId: string) {
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), projectId);
  await page.goto("/#/run");
  await page.reload();
  await page.getByRole("button", { name: "More for Nightly" }).click();
  await page.getByRole("menuitem", { name: "Edit suite" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Nightly" });
  await expect(dialog).toBeVisible();
  const section = dialog.getByRole("region", { name: "Schedule" });
  await expect(section.getByRole("checkbox", { name: "Run every day" })).toBeVisible();
  return { dialog, section };
}

const tick = (section: ReturnType<Page["locator"]>) => section.locator("label", { hasText: "Run every day" }).click();

test("AC1, AC2, AC3: tick Run every day, type a time, save, reopen: it reads back with its next run; a bad time is refused at the field and a new time replaces the old", async ({ page }) => {
  test.setTimeout(90_000);
  const api = await session(page);
  const { project, suite } = await seed(api, "TB078 time", false);
  const { dialog, section } = await openEdit(page, project.id);
  await expect(section.getByRole("textbox", { name: "Time" })).toHaveValue("");

  // AC2: a refused time keeps the dialog open and names the field; nothing is stored.
  await tick(section);
  await section.getByRole("textbox", { name: "Time" }).fill("24:00");
  await dialog.getByRole("button", { name: "Save suite" }).click();
  await expect(section.getByRole("textbox", { name: "Time" })).toHaveAttribute("aria-invalid", "true");
  await expect(section.getByText("Not valid.")).toBeVisible();
  await expect(dialog).toBeVisible();
  expect((await api.get(`/suites/${suite.id}/schedule`)).schedule).toBeNull();

  // AC1: a good time saves and the dialog closes.
  await section.getByRole("textbox", { name: "Time" }).fill(FAR);
  await dialog.getByRole("button", { name: "Save suite" }).click();
  await expect(dialog).toBeHidden();
  const stored = (await api.get(`/suites/${suite.id}/schedule`)).schedule;
  expect([stored.enabled, stored.time, stored.confirmed]).toEqual([true, FAR, false]);

  // Reopen: the time, the box and the next run.
  const again = await openEdit(page, project.id);
  await expect(again.section.getByRole("checkbox", { name: "Run every day" })).toBeChecked();
  await expect(again.section.getByRole("textbox", { name: "Time" })).toHaveValue(FAR);
  await expect(again.section.getByText(/^Next run: /)).toBeVisible();

  // AC3: another time replaces it; still one schedule.
  const other = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + 13 * 3_600_000));
  await again.section.getByRole("textbox", { name: "Time" }).fill(other);
  await again.dialog.getByRole("button", { name: "Save suite" }).click();
  await expect(again.dialog).toBeHidden();
  expect((await api.get(`/suites/${suite.id}/schedule`)).schedule.time).toBe(other);
});

test("AC7, AC39: on a production environment the schedule needs the typed environment name; a wrong name is refused at the field and stores nothing; the right one is stored and reads Confirmed", async ({ page }) => {
  test.setTimeout(90_000);
  const api = await session(page);
  const { project, suite } = await seed(api, "TB078 production", true);
  const { dialog, section } = await openEdit(page, project.id);
  const confirm = section.getByRole("textbox", { name: "Type live to allow daily runs on production" });
  await expect(confirm).toHaveCount(0);
  await tick(section);
  await section.getByRole("textbox", { name: "Time" }).fill(FAR);
  await expect(confirm).toBeVisible();

  await confirm.fill("lve");
  await dialog.getByRole("button", { name: "Save suite" }).click();
  // The name field is already shown here, so the refusal sits under it.
  await expect(section.getByText("This environment is marked production. Type its name to confirm the run.")).toBeVisible();
  await expect(confirm).toHaveAttribute("aria-invalid", "true");
  await expect(dialog).toBeVisible();
  expect((await api.get(`/suites/${suite.id}/schedule`)).schedule, "nothing stored on a wrong name").toBeNull();

  await confirm.fill("live");
  await dialog.getByRole("button", { name: "Save suite" }).click();
  await expect(dialog).toBeHidden();
  const stored = (await api.get(`/suites/${suite.id}/schedule`)).schedule;
  expect([stored.enabled, stored.confirmed]).toEqual([true, true]);

  // Reopened: confirmed, no typing asked.
  const again = await openEdit(page, project.id);
  await expect(again.section.getByText("Confirmed for live")).toBeVisible();
  await expect(again.section.getByRole("textbox", { name: /^Type live/ })).toHaveCount(0);
});

test("AC44 (UI): a schedule on an environment that is not production asks for no confirmation and stores none", async ({ page }) => {
  test.setTimeout(90_000);
  const api = await session(page);
  const { project, suite } = await seed(api, "TB078 plain", false);
  const { dialog, section } = await openEdit(page, project.id);
  await tick(section);
  await section.getByRole("textbox", { name: "Time" }).fill(FAR);
  await expect(section.getByRole("textbox", { name: /^Type .* to allow daily runs on production/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Save suite" }).click();
  await expect(dialog).toBeHidden();
  expect((await api.get(`/suites/${suite.id}/schedule`)).schedule.confirmed).toBe(false);
});
