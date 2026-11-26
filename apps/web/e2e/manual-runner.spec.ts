import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";

// TB-051 slice a (criteria 1-24): the manual runner's keys, flow, defect dialog and drafts, local mode.
// Every test makes its own project, cases and cycle. The tracker is never called: its create route is faked with page.route.

interface Seeded {
  project: string;
  cycle: string;
  name: string;
}
interface Item {
  caseId: string;
  status: string;
  defectKey: string | null;
  note: string;
  stepResults: Array<{ status: string; actual: string }>;
  case: { key: string };
}

/** Cases are `[key, step count]`; step `n` of case K reads "K action n" / "K expect n". */
async function seed(page: Page, name: string, cases: Array<[string, number]>, options: { tracker?: boolean } = {}): Promise<Seeded> {
  await page.goto("/?token=" + TOKEN);
  const headers = { Origin: new URL(page.url()).origin };
  const post = async (path: string, data: unknown, method: "POST" | "PUT" = "POST") => {
    const reply = await page.request.fetch("/api/v1" + path, { method, data, headers });
    expect(reply.status(), method + " " + path).toBeLessThan(300);
    return reply.json();
  };
  // A suffix keeps the project name unique when a test is repeated on the same data directory.
  const project = await post("/projects", { name: name + " " + Math.random().toString(36).slice(2, 7) });
  for (const [key, count] of cases)
    await post(`/projects/${project.id}/cases`, {
      key,
      title: `Case ${key}`,
      status: "ready",
      steps: Array.from({ length: count }, (_, at) => ({ action: `${key} action ${at + 1}`, expected: `${key} expect ${at + 1}` })),
    });
  if (options.tracker)
    await post(`/projects/${project.id}/tracker`, { kind: "gitlab", baseUrl: "https://gitlab.example.test", projectKey: "team/app", tokenSecret: "GITLAB_TOKEN" }, "PUT");
  const cycle = await post(`/projects/${project.id}/cycles`, { name, filter: {} });
  return { project: project.id, cycle: cycle.id, name };
}

async function open(page: Page, seeded: Seeded, first: string) {
  await page.goto("/#/manual/" + seeded.cycle);
  await expect(page.getByRole("heading", { level: 1, name: seeded.name })).toBeVisible();
  await expect(page.getByRole("region", { name: "Case " + first })).toBeVisible();
}

const items = async (page: Page, seeded: Seeded): Promise<Item[]> => (await (await page.request.get("/api/v1/cycles/" + seeded.cycle)).json()).items;
const itemOf = async (page: Page, seeded: Seeded, key: string) => (await items(page, seeded)).find((item) => item.case.key === key)!;

const mark = (page: Page, step: number, label: "P" | "F" | "B" | "S") =>
  page.getByRole("radiogroup", { name: `Status, step ${step}` }).getByRole("radio", { name: label, exact: true });
const actual = (page: Page, step: number) => page.getByRole("textbox", { name: `Actual result, step ${step}` });
const note = (page: Page) => page.getByRole("textbox", { name: "Note", exact: true });
const defect = (page: Page) => page.getByRole("textbox", { name: "Defect", exact: true });
const row = (page: Page, key: string) => page.getByRole("list", { name: "Cases in this cycle" }).getByRole("button", { name: new RegExp(key) });
const region = (page: Page, key: string) => page.getByRole("region", { name: "Case " + key });
const press = (page: Page, key: string) => page.keyboard.press(key);

/** Every save request the page sends (the bodies), counted without waiting. */
function watchSaves(page: Page) {
  const saves: Array<{ results: Array<Record<string, unknown>> }> = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/v1\/cycles\/[^/]+\/results$/.test(request.url())) saves.push(request.postDataJSON());
  });
  return saves;
}

/** A tracker that answers 201 with BUG-77, or the given refusal; records what the runner sent. */
async function fakeTracker(page: Page, refuse?: { status: number; error: string }) {
  const calls: Array<{ title: string; description: string; caseKey: string }> = [];
  await page.route("**/api/v1/projects/*/defects/create", async (route) => {
    const body = route.request().postDataJSON();
    calls.push(body);
    if (refuse) return route.fulfill({ status: refuse.status, contentType: "application/json", body: JSON.stringify({ error: refuse.error }) });
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ id: "00000000-0000-4000-8000-000000000077", projectId: "x", key: "BUG-77", url: "https://tracker.example.test/BUG-77", title: body.title, caseKey: body.caseKey, runId: null, createdAt: new Date().toISOString() }),
    });
  });
  return calls;
}

const dialog = (page: Page) => page.getByRole("dialog");
const submit = (page: Page) => dialog(page).getByRole("button", { name: "Create defect" });

test.describe("keys and flow", () => {
  test("AC1: P marks the current step passed and moves to the next step", async ({ page }) => {
    const seeded = await seed(page, "AC1 runner", [["R01", 3]]);
    await open(page, seeded, "R01");
    await press(page, "p");
    await expect(mark(page, 1, "P")).toBeChecked();
    await expect(mark(page, 2, "P")).not.toBeChecked();
    // Step 2 is now current: the next P lands there, not on step 1 or 3.
    await press(page, "p");
    await expect(mark(page, 2, "P")).toBeChecked();
    await expect(mark(page, 3, "P")).not.toBeChecked();
  });

  test("AC2: P on the last step saves the case passed and opens the next untested case", async ({ page }) => {
    const seeded = await seed(page, "AC2 runner", [["R01", 2], ["R02", 2]]);
    await open(page, seeded, "R01");
    await press(page, "p");
    await press(page, "p");
    await expect(region(page, "R02")).toBeVisible();
    await expect(row(page, "R01")).toContainText("pass");
    await expect(mark(page, 1, "P")).not.toBeChecked();
    await expect(mark(page, 1, "F")).not.toBeChecked();
    await expect.poll(async () => (await itemOf(page, seeded, "R01")).status, { timeout: 10_000, message: "R01 saved passed" }).toBe("passed");
    // The first step of R02 is current: P marks it, not step 2.
    await press(page, "p");
    await expect(mark(page, 1, "P")).toBeChecked();
    await expect(mark(page, 2, "P")).not.toBeChecked();
  });

  test("AC3: A passes the remaining steps and saves the case passed", async ({ page }) => {
    const seeded = await seed(page, "AC3 runner", [["R01", 3], ["R02", 1]]);
    await open(page, seeded, "R01");
    await press(page, "p");
    await press(page, "a");
    await expect.poll(async () => (await itemOf(page, seeded, "R01")).status, { timeout: 10_000, message: "R01 saved by A" }).toBe("passed");
    expect((await itemOf(page, seeded, "R01")).stepResults.map((step) => step.status)).toEqual(["passed", "passed", "passed"]);
  });

  test("AC4: A after a failed step saves steps 2-3 passed and the case failed", async ({ page }) => {
    const seeded = await seed(page, "AC4 runner", [["R01", 3], ["R02", 1]]);
    await open(page, seeded, "R01");
    await press(page, "f");
    await press(page, "Escape");
    await press(page, "a");
    await expect.poll(async () => (await itemOf(page, seeded, "R01")).status, { timeout: 10_000, message: "R01 saved by A" }).toBe("failed");
    expect((await itemOf(page, seeded, "R01")).stepResults.map((step) => step.status)).toEqual(["failed", "passed", "passed"]);
  });

  test("AC5: with auto-advance on, A saves and the next untested case opens", async ({ page }) => {
    const seeded = await seed(page, "AC5 runner", [["R01", 3], ["R02", 1]]);
    await open(page, seeded, "R01");
    await press(page, "a");
    await expect(region(page, "R02")).toBeVisible();
    await expect(row(page, "R01")).toContainText("pass");
  });

  test("AC6: F fails the step, focuses its Actual box and moves on to the next step", async ({ page }) => {
    const seeded = await seed(page, "AC6 runner", [["R01", 4]]);
    await open(page, seeded, "R01");
    await press(page, "p");
    await press(page, "f");
    await expect(mark(page, 2, "F")).toBeChecked();
    await expect(actual(page, 2)).toBeFocused();
    // Step 3 is current: leave the box, then P lands on step 3 (and not on 4).
    await press(page, "Escape");
    await press(page, "p");
    await expect(mark(page, 3, "P")).toBeChecked();
    await expect(mark(page, 4, "P")).not.toBeChecked();
  });

  test("AC7: the letters p f b s a d typed in the Actual, Note and Defect boxes only type", async ({ page }) => {
    const seeded = await seed(page, "AC7 runner", [["R01", 2], ["R02", 1]], { tracker: true });
    const saves = watchSaves(page);
    await open(page, seeded, "R01");
    for (const box of [actual(page, 1), note(page), defect(page)]) {
      await box.click();
      await page.keyboard.type("pfbsad");
      await expect(box).toHaveValue("pfbsad");
    }
    for (const step of [1, 2]) for (const label of ["P", "F", "B", "S"] as const) await expect(mark(page, step, label)).not.toBeChecked();
    await expect(dialog(page)).toHaveCount(0);
    await expect(region(page, "R01")).toBeVisible();
    expect(saves).toHaveLength(0);
  });

  test("AC8: Esc in the Actual, Note and Defect boxes leaves the box and keeps the text", async ({ page }) => {
    const seeded = await seed(page, "AC8 runner", [["R01", 2]]);
    await open(page, seeded, "R01");
    for (const box of [actual(page, 1), note(page), defect(page)]) {
      await box.click();
      await page.keyboard.type("kept text");
      await press(page, "Escape");
      await expect(box).not.toBeFocused();
      await expect(box).toHaveValue("kept text");
    }
  });

  test("AC9: after Esc, P marks the current step without a click", async ({ page }) => {
    const seeded = await seed(page, "AC9 runner", [["R01", 3]]);
    await open(page, seeded, "R01");
    await actual(page, 1).click();
    await page.keyboard.type("typed");
    await press(page, "Escape");
    await press(page, "p");
    await expect(mark(page, 1, "P")).toBeChecked();
    await expect(actual(page, 1)).toHaveValue("typed");
  });

  test("AC10: F on the last step saves only when the Actual box is left with Esc, then opens the next case", async ({ page }) => {
    const seeded = await seed(page, "AC10 runner", [["R01", 2], ["R02", 1]]);
    const saves = watchSaves(page);
    await open(page, seeded, "R01");
    await press(page, "p");
    await press(page, "f");
    await expect(actual(page, 2)).toBeFocused();
    await page.keyboard.type("the page stayed blank");
    // Nothing is saved while the tester is still typing.
    expect(saves).toHaveLength(0);
    expect((await itemOf(page, seeded, "R01")).status).toBe("untested");
    await press(page, "Escape");
    await expect(region(page, "R02")).toBeVisible();
    await expect.poll(async () => (await itemOf(page, seeded, "R01")).status, { timeout: 10_000, message: "R01 saved failed" }).toBe("failed");
    const saved = await itemOf(page, seeded, "R01");
    expect(saved.stepResults[1]).toEqual({ status: "failed", actual: "the page stayed blank" });
    expect(saves).toHaveLength(1);
  });

  test("AC11: D with a failed step opens the defect dialog prefilled from the case", async ({ page }) => {
    const seeded = await seed(page, "AC11 runner", [["R01", 3], ["R02", 1]], { tracker: true });
    await fakeTracker(page);
    await open(page, seeded, "R01");
    await press(page, "p");
    await press(page, "f");
    await page.keyboard.type("boom happened");
    await press(page, "Escape");
    await note(page).fill("retest note");
    await press(page, "Escape");
    await press(page, "d");
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole("textbox", { name: "Title" })).toHaveValue("[R01] step 2: R01 action 2");
    const text = await dialog(page).getByRole("textbox", { name: "Description" }).inputValue();
    for (const part of ["R01", "R01 action 1", "R01 expect 1", "R01 action 2", "R01 expect 2", "boom happened", "retest note"]) expect(text).toContain(part);
    expect(text).not.toContain("R01 action 3");
  });

  test("AC12: D with no failed step marks the current step failed and opens the prefilled dialog", async ({ page }) => {
    const seeded = await seed(page, "AC12 runner", [["R01", 4]], { tracker: true });
    await fakeTracker(page);
    await open(page, seeded, "R01");
    await press(page, "p");
    await press(page, "d");
    await expect(dialog(page).getByRole("textbox", { name: "Title" })).toHaveValue("[R01] step 2: R01 action 2");
    await press(page, "Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(mark(page, 2, "F")).toBeChecked();
  });

  test("AC13: submitting the dialog creates the issue and saves the case failed with its key", async ({ page }) => {
    const seeded = await seed(page, "AC13 runner", [["R01", 2], ["R02", 1]], { tracker: true });
    const calls = await fakeTracker(page);
    await open(page, seeded, "R01");
    await press(page, "d");
    await expect(dialog(page)).toBeVisible();
    await submit(page).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect.poll(async () => (await itemOf(page, seeded, "R01")).defectKey, { timeout: 10_000, message: "R01 saved with BUG-77" }).toBe("BUG-77");
    expect((await itemOf(page, seeded, "R01")).status).toBe("failed");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ title: "[R01] step 1: R01 action 1", caseKey: "R01" });
  });

  test("AC14: after the defect is saved, the next untested case opens", async ({ page }) => {
    const seeded = await seed(page, "AC14 runner", [["R01", 2], ["R02", 1]], { tracker: true });
    await fakeTracker(page);
    await open(page, seeded, "R01");
    await press(page, "d");
    await submit(page).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(region(page, "R02")).toBeVisible();
    await expect(row(page, "R01")).toContainText("fail");
  });

  test("AC15: Esc and Cancel close the dialog, save nothing, keep the marks and give the focus back to the runner", async ({ page }) => {
    const seeded = await seed(page, "AC15 runner", [["R01", 4]], { tracker: true });
    const calls = await fakeTracker(page);
    const saves = watchSaves(page);
    await open(page, seeded, "R01");
    await press(page, "d");
    await expect(dialog(page)).toBeVisible();
    await press(page, "Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(mark(page, 1, "F")).toBeChecked();
    // The runner has the keys again: step 2 is current.
    await press(page, "p");
    await expect(mark(page, 2, "P")).toBeChecked();
    await press(page, "d");
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(dialog(page)).toHaveCount(0);
    await press(page, "p");
    await expect(mark(page, 3, "P")).toBeChecked();
    await expect(mark(page, 1, "F")).toBeChecked();
    expect(saves).toHaveLength(0);
    expect(calls).toHaveLength(0);
    expect((await itemOf(page, seeded, "R01")).status).toBe("untested");
  });

  test("AC16: D with no tracker marks the step failed, opens no dialog and points at the Defect box", async ({ page }) => {
    const seeded = await seed(page, "AC16 runner", [["R01", 3]]);
    await open(page, seeded, "R01");
    await press(page, "d");
    await expect(mark(page, 1, "F")).toBeChecked();
    await expect(dialog(page)).toHaveCount(0);
    await expect(defect(page)).toBeFocused();
    // Local mode: the link to the project's Integrations tab is there (TB-067 criterion 58).
    await expect(page.getByText("No issue tracker is set up for this project.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Integrations tab" })).toHaveAttribute("href", `#/projects/${seeded.project}?tab=integrations`);
  });

  test("AC17: a failing tracker shows the error in the dialog, saves nothing and keeps the marks", async ({ page }) => {
    const seeded = await seed(page, "AC17 runner", [["R01", 3]], { tracker: true });
    const calls = await fakeTracker(page, { status: 502, error: "tracker-failed" });
    const saves = watchSaves(page);
    await open(page, seeded, "R01");
    await press(page, "d");
    await submit(page).click();
    await expect(dialog(page).getByRole("alert")).toBeVisible();
    await expect(dialog(page)).toBeVisible();
    expect(calls).toHaveLength(1);
    expect(saves).toHaveLength(0);
    expect((await itemOf(page, seeded, "R01")).status).toBe("untested");
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(mark(page, 1, "F")).toBeChecked();
  });

  // Product bug: the submit button is disabled while the request runs, the focus falls to <body> and stays there, so Esc
  // (and Tab) no longer reach the dialog. Remove `fixme` when FormDialog keeps the focus inside the dialog after an error.
  test("AC17: Esc still closes the dialog after the tracker error", async ({ page }) => {
    const seeded = await seed(page, "AC17 esc", [["R01", 3]], { tracker: true });
    await fakeTracker(page, { status: 502, error: "tracker-failed" });
    await open(page, seeded, "R01");
    await press(page, "d");
    await submit(page).click();
    await expect(dialog(page).getByRole("alert")).toBeVisible();
    await press(page, "Escape");
    await expect(dialog(page)).toHaveCount(0);
  });

  test("AC18: a key press is announced in a polite live region as Step N status, M of total", async ({ page }) => {
    const seeded = await seed(page, "AC18 runner", [["R01", 3]]);
    await open(page, seeded, "R01");
    const announced = () => page.locator('[aria-live="polite"]').allTextContents().then((texts) => texts.join(" | "));
    await press(page, "p");
    // The case key leads the text so that two identical marks in a row are still read out.
    await expect.poll(announced, { timeout: 5_000, message: "live region says step 1 passed" }).toMatch(/step 1 passed, 1 of 3/i);
    await press(page, "f");
    await expect.poll(announced, { timeout: 5_000, message: "live region says step 2 failed" }).toMatch(/step 2 failed, 2 of 3/i);
  });

  test("AC1: holding P records one step, not one per key repeat", async ({ page }) => {
    const seeded = await seed(page, "AC1 repeat", [["R01", 3]]);
    await open(page, seeded, "R01");
    // Playwright marks the second and later down events of a held key as repeats.
    await page.keyboard.down("p");
    await page.keyboard.down("p");
    await page.keyboard.down("p");
    await page.keyboard.up("p");
    await expect(mark(page, 1, "P")).toBeChecked();
    await expect(mark(page, 2, "P")).not.toBeChecked();
    await expect(mark(page, 3, "P")).not.toBeChecked();
  });

  test("AC2: a second key while the case is being saved does not send a second save", async ({ page }) => {
    const seeded = await seed(page, "AC2 inflight", [["R01", 3], ["R02", 1]]);
    const saves = watchSaves(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/v1/cycles/*/results", async (route) => {
      await gate;
      await route.continue();
    });
    await open(page, seeded, "R01");
    await press(page, "a");
    await expect.poll(() => saves.length, { timeout: 5_000, message: "the first save was sent" }).toBe(1);
    await press(page, "a");
    await press(page, "Enter");
    release();
    await expect(region(page, "R02")).toBeVisible();
    await expect.poll(async () => (await itemOf(page, seeded, "R01")).status, { timeout: 10_000, message: "R01 saved" }).toBe("passed");
    expect(saves).toHaveLength(1);
  });

  test("AC8: Esc that ends an IME composition does not leave the box or save the case", async ({ page }) => {
    const seeded = await seed(page, "AC8 ime", [["R01", 2], ["R02", 1]]);
    const saves = watchSaves(page);
    await open(page, seeded, "R01");
    await press(page, "p");
    await press(page, "f");
    await expect(actual(page, 2)).toBeFocused();
    await page.keyboard.type("half a word");
    // Esc and Enter of a composition: isComposing, or the legacy key code 229.
    await actual(page, 2).evaluate((box) => {
      for (const init of [{ isComposing: true }, { keyCode: 229 }])
        for (const key of ["Escape", "Enter"]) box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    });
    await expect(actual(page, 2)).toBeFocused();
    await expect(actual(page, 2)).toHaveValue("half a word");
    expect(saves).toHaveLength(0);
    // The real Esc still leaves the box and saves.
    await press(page, "Escape");
    await expect(region(page, "R02")).toBeVisible();
    await expect.poll(() => saves.length, { timeout: 5_000, message: "R01 saved after the real Esc" }).toBe(1);
  });

  test("AC19: the shortcut sheet lists P F B S, A, D, Esc, N, Shift+N, j, k and Enter", async ({ page }) => {
    const seeded = await seed(page, "AC19 runner", [["R01", 2]]);
    await open(page, seeded, "R01");
    await press(page, "?");
    await expect(dialog(page)).toBeVisible();
    const keys = await dialog(page).locator("kbd").allTextContents();
    for (const key of ["P", "F", "B", "S", "A", "D", "Esc", "N", "Shift", "j", "k", "Enter"]) expect(keys, `key ${key} in the sheet`).toContain(key);
    await expect(dialog(page)).toContainText(/pass (the |every )?remaining/i);
    await expect(dialog(page)).toContainText(/create a defect/i);
    await expect(dialog(page)).toContainText(/leave a text box/i);
  });

  test("AC20: with auto-advance off the last mark saves the case and it stays open", async ({ page }) => {
    const seeded = await seed(page, "AC20 runner", [["R01", 2], ["R02", 1]]);
    await open(page, seeded, "R01");
    await page.getByRole("radiogroup", { name: "Auto-advance" }).getByRole("radio", { name: "Off" }).click();
    await press(page, "p");
    await press(page, "p");
    await expect.poll(async () => (await itemOf(page, seeded, "R01")).status, { timeout: 10_000, message: "R01 saved with auto-advance off" }).toBe("passed");
    await expect(region(page, "R01")).toBeVisible();
    await expect(region(page, "R02")).toHaveCount(0);
    await expect(mark(page, 2, "P")).toBeChecked();
  });
});

test.describe("drafts", () => {
  /** Marks step 1 passed and types a note on R01, so R01 has a draft. */
  async function draftR01(page: Page) {
    await press(page, "p");
    await note(page).fill("draft note");
    await press(page, "Escape");
  }
  async function expectR01Draft(page: Page) {
    await expect(region(page, "R01")).toBeVisible();
    await expect(mark(page, 1, "P")).toBeChecked();
    await expect(mark(page, 2, "P")).not.toBeChecked();
    await expect(note(page)).toHaveValue("draft note");
  }

  for (const how of ["j", "N", "a list click"] as const)
    test(`AC21: marks and text of case 1 survive moving to case 2 by ${how} and are there on return`, async ({ page }) => {
      const seeded = await seed(page, "AC21 " + how, [["R01", 3], ["R02", 2], ["R03", 1]]);
      await open(page, seeded, "R01");
      await draftR01(page);
      if (how === "a list click") await row(page, "R02").click();
      else await press(page, how);
      await expect(region(page, "R02")).toBeVisible();
      await row(page, "R01").click();
      await expectR01Draft(page);
    });

  test("AC21: a successful save clears that case's draft, and a reload of the cycle keeps the other drafts", async ({ page }) => {
    const seeded = await seed(page, "AC21 save", [["R01", 2], ["R02", 2], ["R03", 1]]);
    await open(page, seeded, "R01");
    await draftR01(page);
    await press(page, "j");
    await expect(region(page, "R02")).toBeVisible();
    await press(page, "p");
    await press(page, "p");
    await expect(region(page, "R03")).toBeVisible();
    // R02 is saved (its draft is gone); R01 is still a draft after the cycle reloaded.
    await expect(page.getByText("1 unsaved")).toBeVisible();
    await expect(row(page, "R02")).not.toContainText("unsaved");
    await row(page, "R01").click();
    await expectR01Draft(page);
  });

  test("AC22: rows with unsaved marks say unsaved and the header counts them", async ({ page }) => {
    const seeded = await seed(page, "AC22 runner", [["R01", 3], ["R02", 3], ["R03", 3]]);
    await open(page, seeded, "R01");
    await expect(page.getByText(/\d+ unsaved/)).toHaveCount(0);
    await press(page, "p");
    await press(page, "j");
    await expect(region(page, "R02")).toBeVisible();
    await press(page, "p");
    await expect(page.getByText("2 unsaved")).toBeVisible();
    await expect(row(page, "R01")).toContainText("unsaved");
    await expect(row(page, "R02")).toContainText("unsaved");
    await expect(row(page, "R03")).not.toContainText("unsaved");
  });

  test("AC23: closing the tab asks for confirmation only while unsaved marks exist", async ({ browser }) => {
    const context = await browser.newContext();
    try {
      const withDraft = await context.newPage();
      const seeded = await seed(withDraft, "AC23 runner", [["R01", 3]]);
      await open(withDraft, seeded, "R01");
      const kinds: string[] = [];
      withDraft.on("dialog", (confirm) => {
        kinds.push(confirm.type());
        void confirm.dismiss();
      });
      // Pressing a key gives the page the user activation that beforeunload prompts need.
      await press(withDraft, "p");
      await withDraft.close({ runBeforeUnload: true });
      // The prompt arrives after close() has returned.
      await expect.poll(() => kinds, { timeout: 5_000, message: "a beforeunload prompt was shown" }).toEqual(["beforeunload"]);
      expect(withDraft.isClosed()).toBe(false);
      await withDraft.close();

      const clean = await context.newPage();
      await open(clean, seeded, "R01");
      const asked: string[] = [];
      clean.on("dialog", (confirm) => {
        asked.push(confirm.type());
        void confirm.dismiss();
      });
      await press(clean, "j");
      await clean.close({ runBeforeUnload: true });
      await expect.poll(() => clean.isClosed(), { timeout: 5_000, message: "the page closed without a prompt" }).toBe(true);
      expect(asked).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("AC23: leaving the page by the address asks for confirmation only while unsaved marks exist", async ({ page }) => {
    const seeded = await seed(page, "AC23 hash", [["R01", 3]]);
    await open(page, seeded, "R01");
    const asked: string[] = [];
    page.on("dialog", (confirm) => {
      asked.push(confirm.type());
      void confirm.dismiss();
    });
    // No marks: the page leaves without a question.
    await page.evaluate(() => (location.hash = "#/overview"));
    await expect(page).toHaveURL(/#\/overview/);
    expect(asked).toEqual([]);

    await page.goto("/#/manual/" + seeded.cycle);
    await expect(region(page, "R01")).toBeVisible();
    await press(page, "p");
    await page.evaluate(() => (location.hash = "#/overview"));
    // Declined: still on the cycle with the mark.
    await expect.poll(() => asked.length, { timeout: 5_000, message: "a confirmation was asked" }).toBeGreaterThan(0);
    await expect(page).toHaveURL(new RegExp("#/manual/" + seeded.cycle));
    await expect(mark(page, 1, "P")).toBeChecked();
  });

  for (const [status, error] of [[403, "forbidden"], [500, "boom"]] as const)
    test(`AC24: a save answered ${status} keeps the case current with its marks and text`, async ({ page }) => {
      const seeded = await seed(page, "AC24 " + status, [["R01", 2], ["R02", 1]]);
      await page.route("**/api/v1/cycles/*/results", (route) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error }) }));
      await open(page, seeded, "R01");
      await actual(page, 1).fill("typed before the save");
      await press(page, "Escape");
      await press(page, "p");
      await press(page, "p");
      await expect(page.getByText(/Not saved/)).toBeVisible();
      await expect(region(page, "R01")).toBeVisible();
      await expect(region(page, "R02")).toHaveCount(0);
      await expect(mark(page, 1, "P")).toBeChecked();
      await expect(mark(page, 2, "P")).toBeChecked();
      await expect(actual(page, 1)).toHaveValue("typed before the save");
      expect((await itemOf(page, seeded, "R01")).status).toBe("untested");
    });
});
