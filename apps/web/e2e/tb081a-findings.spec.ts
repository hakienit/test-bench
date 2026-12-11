import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-081a over the web app, local mode: the register page, the browser upload, the filters, Load more, the dialog and its three
// forms (criteria 13, 16, 28, 30, 38, 42). The server half is apps/server/src/tb081a-findings.test.ts; hosted permission
// refusals are there too (this suite has no accounts). Every test makes its own project, with a decoy project that sorts first.
// SARIF bodies are built inline and uploaded through the page's own session.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATA = join(process.env.TB_E2E_SCRATCH!, "data");
const unique = () => Math.random().toString(36).slice(2, 7);

async function api(page: Page, method: "GET" | "POST" | "PATCH", path: string, data?: unknown) {
  const origin = new URL(page.url()).origin;
  const reply = await page.request.fetch("/api/v1" + path, { method, data, headers: { Origin: origin } });
  expect(reply.status(), method + " " + path + " " + (await reply.text())).toBeLessThan(300);
  return reply.json();
}

const result = (rule: string, message: string, extra: Record<string, unknown> = {}) => ({
  ruleId: rule,
  message: { text: message },
  level: "error",
  partialFingerprints: { "stable/v1": "fp-" + rule },
  locations: [{ physicalLocation: { artifactLocation: { uri: "src/app.ts" }, region: { startLine: 10 } } }],
  ...extra,
});
const sarif = (results: unknown[], rules: unknown[] = []) => Buffer.from(JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "scanner-a", rules } }, results }] }));

async function sendFile(page: Page, project: string, body: Buffer) {
  const origin = new URL(page.url()).origin;
  const reply = await page.request.fetch(`/api/v1/projects/${project}/findings/import`, { method: "POST", data: body, headers: { Origin: origin, "Content-Type": "application/octet-stream" } });
  expect(reply.status(), await reply.text()).toBe(201);
  return reply.json() as Promise<{ added: number; seen: number; reopened: number; skipped: number }>;
}

interface World {
  project: string;
  name: string;
}
/** A decoy project that sorts first (with a finding of its own) and the test's project; the page must show the chosen one. */
async function world(page: Page, label: string): Promise<World> {
  await page.goto("/?token=" + TOKEN);
  const decoy = await api(page, "POST", "/projects", { name: `AAA decoy ${label} ${unique()}` });
  await sendFile(page, decoy.id, sarif([result("R-decoy", "Decoy only finding")]));
  const name = `${label} ${unique()}`;
  const project = await api(page, "POST", "/projects", { name });
  return { project: project.id, name };
}

/** The register for the chosen project: the key is written, then the page reloads and reads it. */
async function open(page: Page, w: World, query = "") {
  await page.goto("/?token=" + TOKEN);
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), w.project);
  await page.goto("/#/findings" + query);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Security findings", level: 1 })).toBeVisible();
}

const register = (page: Page) => page.getByRole("grid", { name: "Security findings" });
const rowOf = (page: Page, title: string) => register(page).getByRole("row").filter({ has: page.getByRole("rowheader", { name: title }) });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Security finding" });
const showing = (page: Page, shown: number, total: number) => expect(page.getByText(`Showing ${shown} of ${total}`)).toBeVisible();
const idOf = async (page: Page, w: World, rule: string) => ((await api(page, "GET", `/projects/${w.project}/findings`)).items as Json[]).find((item) => item.ruleId === rule)!.id as string;

/** Presses Tab until `target` has the focus; fails after `max` presses, naming the target. */
async function tabTo(page: Page, target: Locator, what: string, max = 40) {
  for (let step = 0; step <= max; step++) {
    if (await target.evaluate((element) => element === document.activeElement).catch(() => false)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab never reached ${what} in ${max} presses`);
}

test("AC30: an empty project says what to do; a failed load shows the error with Retry, and Retry loads; a pending load shows a loading state", async ({ page }) => {
  test.setTimeout(60_000);
  const w = await world(page, "Empty");
  await open(page, w);
  await expect(page.getByText("No findings yet. Upload a SARIF file or send one from CI.")).toBeVisible();
  await expect(register(page)).toHaveCount(0);
  // Upload is offered in local mode (no accounts, no checks).
  await expect(page.getByRole("button", { name: "Upload SARIF" })).toBeVisible();
  await sendFile(page, w.project, sarif([result("R-1", "Present after retry")]));

  const list = /\/api\/v1\/projects\/[^/]+\/findings(\?.*)?$/;
  // Pending: the answer is held until the test releases it.
  let release: () => void = () => undefined;
  const held = new Promise<void>((done) => (release = done));
  await page.route(list, async (route) => {
    await held;
    await route.continue();
  });
  const reload = page.reload();
  await expect(page.getByRole("status").filter({ hasText: /loading/i }).first()).toBeVisible();
  release();
  await reload;
  await expect(rowOf(page, "R-1")).toBeVisible();
  await page.unroute(list);

  // Failed: the error and Retry; Retry reads again once the server answers.
  await page.route(list, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) }));
  await page.reload();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(register(page)).toHaveCount(0);
  await page.unroute(list);
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(register(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
});

test("AC13, AC16, AC42: the browser upload shows its counts; the register is a labelled grid with row headers; severity and status are text; markup and URIs show as plain text, with no image, link or dialog", async ({ page }) => {
  test.setTimeout(60_000);
  const dialogs: string[] = [];
  page.on("dialog", (alert) => {
    dialogs.push(alert.message());
    void alert.dismiss();
  });
  const w = await world(page, "Upload");
  await open(page, w);
  const html = "<img src=x onerror=alert(1)>";
  const body = sarif(
    [
      result("R-xss", html + "\nsecond line", { level: "error", locations: [{ physicalLocation: { artifactLocation: { uri: "src/\u0000a‮\u0007.ts" }, region: { startLine: 5 } } }] }),
      result("R-url", "Points away", { level: "warning", locations: [{ physicalLocation: { artifactLocation: { uri: "http://127.0.0.1:9/never" }, region: { startLine: 1 } } }] }),
      result("R-file", "Points at a file", { level: "note", locations: [{ physicalLocation: { artifactLocation: { uri: "file:///etc/passwd" } } }] }),
      { message: { text: "no rule id" } },
    ],
    [{ id: "R-xss", shortDescription: { text: "Title " + html } }],
  );
  await page.getByLabel("SARIF file").setInputFiles({ name: "scan.sarif", mimeType: "application/json", buffer: body });
  await expect(page.getByText("Added 3, seen 0, reopened 0, skipped 1")).toBeVisible();
  await showing(page, 3, 3);
  // A second upload of the same file: the same three, none added.
  await page.getByLabel("SARIF file").setInputFiles({ name: "scan.sarif", mimeType: "application/json", buffer: body });
  await expect(page.getByText("Added 0, seen 3, reopened 0, skipped 1")).toBeVisible();
  await showing(page, 3, 3);

  const grid = register(page);
  await expect(grid).toBeVisible();
  await expect(grid.getByRole("columnheader")).toHaveText(["Severity", "Title", "Location", "Tool and rule", "Status", "Owner", "Due", "Last seen"]);
  // Row headers are the titles; severity and status are words, not colour.
  const xss = grid.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Title " + html }) });
  await expect(xss).toBeVisible();
  await expect(xss.getByRole("gridcell").first()).toHaveText("High");
  await expect(xss.getByRole("gridcell", { name: "Open", exact: true })).toBeVisible();
  await expect(rowOf(page, "R-url").getByRole("gridcell").first()).toHaveText("Medium");
  await expect(rowOf(page, "R-file").getByRole("gridcell").first()).toHaveText("Low");
  // The control characters are gone; the URIs are text with no link.
  await expect(xss.getByText("src/a.ts:5")).toBeVisible();
  await expect(rowOf(page, "R-url").getByText("http://127.0.0.1:9/never:1")).toBeVisible();
  await expect(rowOf(page, "R-file").getByText("file:///etc/passwd")).toBeVisible();
  await expect(grid.getByRole("link")).toHaveCount(0);
  await axe(page);

  await xss.click();
  const box = dialog(page);
  await expect(box.getByRole("heading", { name: "Title " + html })).toBeVisible();
  await expect(box.getByText(html + "\nsecond line", { exact: false }).first()).toBeVisible();
  await expect(box.getByText("src/a.ts:5")).toBeVisible();
  await expect(box.getByRole("link")).toHaveCount(0);
  const message = box.locator("p", { hasText: "second line" }).first();
  expect(await message.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe("pre-wrap");
  await axe(page);
  expect(await page.evaluate(() => [...document.querySelectorAll('img[src="x"], img[onerror], [onerror], script:not([src])')].map((element) => element.outerHTML.slice(0, 60)))).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);
  expect(dialogs, "no alert opened").toEqual([]);

  // A file that is not SARIF is refused in words, and the register is unchanged.
  await page.getByLabel("SARIF file").setInputFiles({ name: "bad.sarif", mimeType: "application/json", buffer: Buffer.from("not json") });
  await expect(page.getByRole("status").filter({ hasText: /\S/ }).first()).not.toHaveText(/^Added/);
  await showing(page, 3, 3);
  await page.getByLabel("SARIF file").setInputFiles({ name: "old.sarif", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ version: "2.0.0", runs: [] })) });
  await expect(page.getByRole("status").filter({ hasText: /version/i }).first()).toBeVisible();
});

test("AC28: 120 findings show 50, critical first, with the total; Load more appends 50 and then the rest; the filters narrow the list and come from the address", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page, "Many");
  await open(page, w);
  const levels = ["error", "warning", "note", "none"];
  const results = Array.from({ length: 120 }, (_, i) => result(`R-${String(i).padStart(3, "0")}`, "Many " + i, { level: levels[i % 4], ...(i % 4 === 0 ? { properties: { "security-severity": "9.5" } } : {}) }));
  expect((await sendFile(page, w.project, sarif(results))).added).toBe(120);
  await page.reload();
  await showing(page, 50, 120);
  const severities = register(page).getByRole("row").locator("td:first-child, [role=gridcell]:first-child");
  await expect(severities.first()).toHaveText("Critical");
  await expect(register(page).getByRole("row")).toHaveCount(51); // header + 50
  await page.getByRole("button", { name: /^Load more \(70 left\)/ }).click();
  await showing(page, 100, 120);
  await page.getByRole("button", { name: /^Load more \(20 left\)/ }).click();
  await showing(page, 120, 120);
  await expect(page.getByRole("button", { name: /Load more/ })).toHaveCount(0);
  await expect(register(page).getByRole("row")).toHaveCount(121);

  // Filters live in the address.
  await open(page, w, "?severity=critical");
  await showing(page, 30, 30);
  await expect(page.getByRole("button", { name: /Load more/ })).toHaveCount(0);
  await open(page, w, "?severity=critical&status=fixed");
  await expect(page.getByText("No findings match these filters. Change or clear them.")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await showing(page, 50, 120);
  // The filter controls: choosing a severity writes it to the address and narrows the list.
  await page.getByRole("button", { name: /Severity/ }).click();
  await page.getByRole("option", { name: "Info" }).click();
  await expect(page).toHaveURL(/severity=info/);
  await showing(page, 30, 30);
});

test("AC36, AC38: an open finding whose due date is before today shows Overdue; a fixed one, one due today and one due later do not; an expired accepted risk reads Open with its notice", async ({ page }) => {
  test.setTimeout(60_000);
  const w = await world(page, "Overdue");
  await page.goto("/?token=" + TOKEN);
  await sendFile(page, w.project, sarif([result("R-late", "Late open"), result("R-fixed", "Late fixed"), result("R-today", "Due today"), result("R-later", "Due later"), result("R-exp", "Expired risk")]));
  const day = (offset: number) => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
  };
  for (const [rule, due] of [["R-late", day(-1)], ["R-fixed", day(-1)], ["R-today", day(0)], ["R-later", day(3)], ["R-exp", day(-1)]] as const)
    await api(page, "PATCH", `/findings/${await idOf(page, w, rule)}`, { version: 1, due });
  await api(page, "POST", `/findings/${await idOf(page, w, "R-fixed")}/status`, { status: "fixed", reason: "Patched in the last release", version: 2 });
  await api(page, "POST", `/findings/${await idOf(page, w, "R-exp")}/accept-risk`, { reason: "Accepted until the next release", days: 1, version: 2 });
  // The end of the accepted risk is moved into the past in the server's own database (no route can do it).
  const raw = new DatabaseSync(join(DATA, "bench.db"));
  raw.exec("PRAGMA busy_timeout = 10000");
  raw.prepare("UPDATE findings SET accepted_until = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", await idOf(page, w, "R-exp"));
  raw.close();
  await open(page, w);
  await showing(page, 5, 5);
  await expect(rowOf(page, "R-late").getByText("Overdue")).toBeVisible();
  for (const title of ["R-fixed", "R-today", "R-later"]) await expect(rowOf(page, title).getByText("Overdue"), title).toHaveCount(0);
  await expect(rowOf(page, "R-fixed").getByRole("gridcell", { name: "Fixed", exact: true })).toBeVisible();
  // An expired accepted risk reads Open, says so, and is not Overdue by its own end (its due date is past, so it is).
  const expired = rowOf(page, "R-exp");
  await expect(expired.getByRole("gridcell", { name: /^Open/ })).toBeVisible();
  await expect(expired.getByText("Accepted risk expired")).toBeVisible();
  await expect(expired.getByText(/^Accepted risk until /)).toHaveCount(0);
  await expect(expired.getByText("Overdue")).toBeVisible();
});

test("AC32, AC34, AC37, AC39, AC42: the three forms of the dialog are completed by keyboard alone; each saves and shows in the history and the row; focus returns to the row; a stale form shows the 409 text", async ({ page }) => {
  test.setTimeout(90_000);
  const w = await world(page, "Keyboard");
  await page.goto("/?token=" + TOKEN);
  await sendFile(page, w.project, sarif([result("R-one", "Keyboard one"), result("R-two", "Keyboard two")]));
  await open(page, w);
  const row = rowOf(page, "R-one");
  await row.focus();
  await page.keyboard.press("Enter");
  const box = dialog(page);
  await expect(box).toBeVisible();
  const forms = { status: box.getByRole("form", { name: "Change status" }), accept: box.getByRole("form", { name: "Accept risk" }), owner: box.getByRole("form", { name: "Owner and due date" }) };
  for (const form of Object.values(forms)) await expect(form).toBeVisible();

  // Owner and due date first (the default Select choices need no key press).
  await tabTo(page, forms.owner.getByRole("textbox", { name: /^Owner/ }), "the owner field");
  await page.keyboard.type("Ana Lee");
  await tabTo(page, forms.owner.getByLabel(/^Due date/), "the due date field");
  // The digit order of a date field follows the OS region (day first or month first): day equal to month reads the same in both (TB-090).
  await page.keyboard.type("12122031");
  await expect(forms.owner.getByLabel(/^Due date/)).toHaveValue("2031-12-12");
  await tabTo(page, forms.owner.getByRole("button", { name: "Save owner and due date" }), "the owner form's button");
  await page.keyboard.press("Enter");
  await expect(box.getByText("Owner and due date saved.")).toBeVisible();
  await expect(box.getByText("Ana Lee").first()).toBeVisible();

  // Accept risk: reason, days, submit.
  await tabTo(page, forms.accept.getByRole("textbox", { name: /^Reason/ }), "the accept reason");
  await page.keyboard.type("Compensating control is in place");
  await tabTo(page, forms.accept.getByRole("spinbutton", { name: /^Days/ }), "the days field");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("45");
  await tabTo(page, forms.accept.getByRole("button", { name: "Accept risk" }), "the accept button");
  await page.keyboard.press("Enter");
  await expect(box.getByText("Risk accepted.")).toBeVisible();
  await expect(box.getByText(/^Accepted risk until /).first()).toBeVisible();
  await expect(box.getByText(/Open to Accepted risk until .*: Compensating control is in place/)).toBeVisible();

  // Status: the Select by keyboard (open it, move to False positive, choose it), then the reason and submit.
  const select = forms.status.getByRole("button", { name: /^Open New status/ });
  await tabTo(page, select, "the status choice");
  await page.keyboard.press("Enter");
  await page.getByRole("option", { name: "False positive" }).focus();
  await page.keyboard.press("Enter");
  await tabTo(page, forms.status.getByRole("textbox", { name: /^Reason/ }), "the status reason");
  await page.keyboard.type("This is a test fixture, not code");
  await tabTo(page, forms.status.getByRole("button", { name: "Save status" }), "the status button");
  await page.keyboard.press("Enter");
  await expect(box.getByText("Status saved.")).toBeVisible();
  const history = box.getByRole("region", { name: "History" });
  await expect(history.getByRole("listitem")).toHaveCount(2);
  await expect(history.getByRole("listitem").first()).toContainText("to False positive: This is a test fixture, not code");
  await expect(history.getByRole("listitem").first()).toContainText("Accepted risk");

  // A field error shows at the field: a reason that is too short.
  await tabTo(page, forms.accept.getByRole("textbox", { name: /^Reason/ }), "the accept reason again");
  await page.keyboard.type("short");
  await tabTo(page, forms.accept.getByRole("button", { name: "Accept risk" }), "the accept button again");
  await page.keyboard.press("Enter");
  await expect(forms.accept.getByRole("textbox", { name: /^Reason/ })).toHaveAttribute("aria-invalid", "true");
  await axe(page);

  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(row.getByText("False positive")).toBeVisible();
  await expect(row.getByText("Ana Lee")).toBeVisible();
  await expect(register(page).getByRole("row").filter({ has: page.getByRole("rowheader", { name: "R-two" }) }).getByText("Open")).toBeVisible();

  // AC39: a form that was opened before another change was saved is stale: the 409 text shows and the dialog reloads.
  const two = rowOf(page, "R-two");
  await two.focus();
  await page.keyboard.press("Enter");
  await expect(box.getByRole("form", { name: "Change status" })).toBeVisible();
  const id = await idOf(page, w, "R-two");
  await api(page, "PATCH", `/findings/${id}`, { version: 1, owner: "Someone else" });
  await box.getByRole("form", { name: "Change status" }).getByRole("textbox", { name: /^Reason/ }).fill("Fixed by another member");
  await box.getByRole("button", { name: "Save status" }).click();
  await expect(box.getByText("This finding changed since you opened it.")).toBeVisible();
  await expect(box.getByText("Someone else").first()).toBeVisible();
  await expect(box.getByRole("form", { name: "Change status" }).getByRole("textbox", { name: /^Reason/ })).toHaveValue("");
});
