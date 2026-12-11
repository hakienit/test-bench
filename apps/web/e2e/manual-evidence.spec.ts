import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller } from "./helpers";

// TB-051 slice c (criteria 46, 47, 52, 59, 60, 63, 64): evidence in the manual runner. The server half (48-58, 61, 62, 65) is
// tb059-evidence.test.ts and tb051-evidence.test.ts. Local mode first, then a hosted server for an external account and a Viewer.
// Every test makes its own project, cases and cycle.

interface Evidence {
  id: string;
  name: string;
  kind: string;
  type: string;
  step: number | null;
}
type Call = (method: string, path: string, body?: unknown) => Promise<any>;

// A real 1x1 PNG, so a thumbnail has something to decode; the server only reads the first bytes.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const unique = () => Math.random().toString(36).slice(2, 7);
const mark = (page: Page, step: number, label: "P" | "F" | "B" | "S") =>
  page.getByRole("radiogroup", { name: `Status, step ${step}` }).getByRole("radio", { name: label, exact: true });
const row = (page: Page, key: string) => page.getByRole("list", { name: "Cases in this cycle" }).getByRole("button", { name: new RegExp(key) });
const region = (page: Page, key: string) => page.getByRole("region", { name: "Case " + key });
const evidence = (page: Page, key: string) => region(page, key).locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Evidence" }) });
const dropZone = (page: Page, key: string) => evidence(page, key).getByText(/^Paste a screenshot/).locator("xpath=..");
const thumb = (page: Page, key: string, name: string, step?: number) => evidence(page, key).getByRole("img", { name: step === undefined ? new RegExp("^" + name) : `${name}, step ${step}` });
const file = (name: string, buffer: Buffer, mimeType: string) => ({ name, mimeType, buffer });

async function seedCycle(call: Call, name: string, cases: Array<[string, number]>) {
  const project = await call("POST", "/projects", { name: name + " " + unique() });
  for (const [key, count] of cases)
    await call("POST", `/projects/${project.id}/cases`, { key, title: `Case ${key}`, status: "ready", steps: Array.from({ length: count }, (_, at) => ({ action: `${key} action ${at + 1}`, expected: `${key} expect ${at + 1}` })) });
  const cycle = await call("POST", `/projects/${project.id}/cycles`, { name, filter: {} });
  return { project: project.id as string, cycle: cycle.id as string, name };
}

async function openRunner(page: Page, origin: string, seeded: { cycle: string; name: string }, first: string) {
  await page.goto(`${origin}/#/manual/${seeded.cycle}`);
  await expect(page.getByRole("heading", { level: 1, name: seeded.name })).toBeVisible();
  await expect(region(page, first)).toBeVisible();
}

const caseId = async (call: Call, cycle: string, key: string): Promise<string> => (await call("GET", `/cycles/${cycle}`)).items.find((item: { case: { key: string } }) => item.case.key === key).caseId;
const listOf = async (call: Call, cycle: string, id: string): Promise<Evidence[]> => (await call("GET", `/cycles/${cycle}/items/${id}/artifacts`)).items;

/** A paste of a file on the page, as the browser delivers it: a ClipboardEvent on the focused element, files in its data. */
async function paste(page: Page, name: string, bytes: Buffer, type: string, text?: string) {
  await page.evaluate(
    ([name, base64, type, text]) => {
      const data = new DataTransfer();
      if (text) data.setData("text/plain", text);
      data.items.add(new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], name, { type }));
      (document.activeElement ?? document.body).dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    },
    [name, bytes.toString("base64"), type, text ?? ""] as const,
  );
}

/** A drop of files on an element: the events a drag from the file manager fires. */
async function drop(target: Locator, files: Array<{ name: string; buffer: Buffer; mimeType: string }>) {
  await target.evaluate(
    (element, list) => {
      const data = new DataTransfer();
      for (const entry of list) data.items.add(new File([Uint8Array.from(atob(entry.base64), (char) => char.charCodeAt(0))], entry.name, { type: entry.mimeType }));
      for (const type of ["dragenter", "dragover", "drop"]) element.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
    },
    files.map((entry) => ({ name: entry.name, mimeType: entry.mimeType, base64: entry.buffer.toString("base64") })),
  );
}

test.describe("local mode", () => {
  /** Calls with the local session; the page must have visited "/?token=". */
  async function local(page: Page): Promise<Call> {
    await page.goto("/?token=" + TOKEN);
    const origin = new URL(page.url()).origin;
    return async (method, path, body) => {
      const reply = await page.request.fetch("/api/v1" + path, { method, data: body, headers: { Origin: origin } });
      expect(reply.status(), method + " " + path).toBeLessThan(300);
      return reply.status() === 204 ? null : reply.json();
    };
  }
  /** Stores files straight through the API, for tests that start with evidence on the item. */
  async function seedFiles(page: Page, cycle: string, id: string, count: number, prefix: string) {
    const origin = new URL(page.url()).origin;
    for (let at = 1; at <= count; at++) {
      const reply = await page.request.fetch(`/api/v1/cycles/${cycle}/items/${id}/artifacts?kind=file&name=${prefix}${at}.png&step=1`, { method: "POST", data: PNG, headers: { Origin: origin, "Content-Type": "application/octet-stream" } });
      expect(reply.status(), "seed file " + at).toBe(201);
    }
  }

  test("AC46: pasting an image on step 2 stores it as a screenshot of that step, shows its thumbnail and counts it on the case and the list row", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Paste", [["PA01", 3], ["PA02", 1]]);
    await openRunner(page, "", seeded, "PA01");
    await page.keyboard.press("p");
    await expect(mark(page, 1, "P")).toBeChecked();
    await paste(page, "paste.png", PNG, "image/png");
    await expect(thumb(page, "PA01", "paste.png", 2)).toBeVisible();
    await expect.poll(async () => (await listOf(call, seeded.cycle, await caseId(call, seeded.cycle, "PA01"))).map((item) => [item.kind, item.name, item.step, item.type]), { timeout: 10_000, message: "the paste was stored" }).toEqual([["screenshot", "paste.png", 2, "image/png"]]);
    await expect(thumb(page, "PA01", "paste.png", 2)).toHaveJSProperty("naturalWidth", 1);
    await expect(region(page, "PA01").getByText("1 file", { exact: true })).toBeVisible();
    await expect(row(page, "PA01")).toContainText(/1\s*files/);
    await expect(mark(page, 1, "P"), "marks stay").toBeChecked();
    // No other case got it.
    expect(await listOf(call, seeded.cycle, await caseId(call, seeded.cycle, "PA02"))).toEqual([]);
  });

  test("AC47: choosing a PDF and a text file stores both as files of the current step; a case-level attach stores one with no step", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Choose", [["CH01", 2], ["CH02", 1]]);
    await openRunner(page, "", seeded, "CH01");
    const id = await caseId(call, seeded.cycle, "CH01");
    await evidence(page, "CH01").locator('input[type="file"]').setInputFiles([file("spec.pdf", PDF, "application/pdf"), file("notes.txt", Buffer.from("tester notes"), "text/plain")]);
    await expect(evidence(page, "CH01").getByText("spec.pdf", { exact: true })).toBeVisible();
    await expect(evidence(page, "CH01").getByText("notes.txt", { exact: true })).toBeVisible();
    // The two uploads run side by side, so their order in the list is not fixed.
    await expect.poll(async () => (await listOf(call, seeded.cycle, id)).map((item) => [item.kind, item.name, item.step]).sort(), { timeout: 10_000, message: "both files stored on step 1" }).toEqual([["file", "notes.txt", 1], ["file", "spec.pdf", 1]]);

    await evidence(page, "CH01").getByRole("radio", { name: "Whole case" }).check();
    await evidence(page, "CH01").locator('input[type="file"]').setInputFiles(file("whole.txt", Buffer.from("for the whole case"), "text/plain"));
    await expect(evidence(page, "CH01").getByText("whole.txt", { exact: true })).toBeVisible();
    await expect.poll(async () => (await listOf(call, seeded.cycle, id)).map((item) => [item.name, item.step]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))), { timeout: 10_000, message: "the case-level file is stored with no step" }).toEqual([["notes.txt", 1], ["spec.pdf", 1], ["whole.txt", null]]);
    expect((await listOf(call, seeded.cycle, id)).at(-1)!.name, "and listed last").toBe("whole.txt");
  });

  test("AC47: dropping five files stores five; dropping six stores none and says why", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Drop", [["DR01", 1], ["DR02", 1]]);
    await openRunner(page, "", seeded, "DR01");
    const id = await caseId(call, seeded.cycle, "DR01");
    const uploads: string[] = [];
    page.on("request", (request) => request.method() === "POST" && request.url().includes("/artifacts") && uploads.push(request.url()));

    await drop(dropZone(page, "DR01"), Array.from({ length: 6 }, (_, at) => file(`six-${at + 1}.png`, PNG, "image/png")));
    await expect(evidence(page, "DR01").getByRole("alert")).toContainText("Attach up to 5 files at a time.");
    expect(uploads, "no request for a refused drop").toEqual([]);
    expect(await listOf(call, seeded.cycle, id)).toEqual([]);

    await drop(dropZone(page, "DR01"), Array.from({ length: 5 }, (_, at) => file(`five-${at + 1}.png`, PNG, "image/png")));
    for (let at = 1; at <= 5; at++) await expect(thumb(page, "DR01", `five-${at}.png`, 1)).toBeVisible();
    await expect.poll(async () => (await listOf(call, seeded.cycle, id)).length, { timeout: 10_000, message: "five files stored" }).toBe(5);
    expect(uploads.length).toBe(5);
  });

  test("AC52: the 21st file of an item is refused with its message; the 20 stay, the marks and the note stay", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Twentyone", [["TW01", 1], ["TW02", 1]]);
    await page.goto("/?token=" + TOKEN);
    const id = await caseId(call, seeded.cycle, "TW01");
    await seedFiles(page, seeded.cycle, id, 20, "seed-");
    await openRunner(page, "", seeded, "TW01");
    await expect(evidence(page, "TW01").getByRole("img")).toHaveCount(20);
    await page.keyboard.press("f");
    await page.getByRole("textbox", { name: "Actual result, step 1" }).fill("kept text");
    await evidence(page, "TW01").locator('input[type="file"]').setInputFiles(file("one-more.png", PNG, "image/png"));
    const refused = evidence(page, "TW01").getByRole("list", { name: "Uploads in progress" });
    await expect(refused).toContainText("one-more.png: upload failed, retry");
    await expect(refused).toContainText("This item already holds 20 files.");
    await expect(evidence(page, "TW01").getByRole("img")).toHaveCount(20);
    await expect(mark(page, 1, "F")).toBeChecked();
    await expect(page.getByRole("textbox", { name: "Actual result, step 1" })).toHaveValue("kept text");
    expect(await listOf(call, seeded.cycle, id)).toHaveLength(20);
  });

  test("AC60: Delete removes the thumbnail, the counter and the stored file; the next list is empty", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Delete", [["DE01", 1], ["DE02", 1]]);
    await page.goto("/?token=" + TOKEN);
    const id = await caseId(call, seeded.cycle, "DE01");
    await seedFiles(page, seeded.cycle, id, 2, "del-");
    await openRunner(page, "", seeded, "DE01");
    await expect(thumb(page, "DE01", "del-1.png", 1)).toBeVisible();
    await evidence(page, "DE01").getByRole("button", { name: /^Delete del-1\.png/ }).click();
    const confirm = page.getByRole("button", { name: "Delete file", exact: true });
    await confirm.click();
    await expect(thumb(page, "DE01", "del-1.png")).toHaveCount(0);
    await expect(thumb(page, "DE01", "del-2.png", 1)).toBeVisible();
    await expect.poll(async () => (await listOf(call, seeded.cycle, id)).map((item) => item.name), { timeout: 10_000, message: "the file was deleted" }).toEqual(["del-2.png"]);
    await evidence(page, "DE01").getByRole("button", { name: /^Delete del-2\.png/ }).click();
    await confirm.click();
    await expect(evidence(page, "DE01").getByRole("img")).toHaveCount(0);
    await expect.poll(async () => (await listOf(call, seeded.cycle, id)).length, { timeout: 10_000, message: "both files deleted" }).toBe(0);
  });

  test("AC63: a failed upload (500) shows 'upload failed, retry' on the thumbnail, keeps the marks and the text; Retry sends the same file again", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Retry", [["RE01", 2], ["RE02", 1]]);
    await openRunner(page, "", seeded, "RE01");
    const id = await caseId(call, seeded.cycle, "RE01");
    await page.keyboard.press("f");
    await page.getByRole("textbox", { name: "Actual result, step 1" }).fill("actual stays");
    await page.keyboard.press("Escape");
    let failing = true;
    let attempts = 0;
    await page.route("**/api/v1/cycles/*/items/*/artifacts?*", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      attempts++;
      if (failing) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal" }) });
      return route.fallback();
    });
    await evidence(page, "RE01").locator('input[type="file"]').setInputFiles(file("flaky.png", PNG, "image/png"));
    await expect(evidence(page, "RE01").getByText(/upload failed, retry/i)).toBeVisible();
    expect(await listOf(call, seeded.cycle, id), "nothing stored by the failed attempt").toEqual([]);
    await expect(mark(page, 1, "F")).toBeChecked();
    await expect(page.getByRole("textbox", { name: "Actual result, step 1" })).toHaveValue("actual stays");

    failing = false;
    await evidence(page, "RE01").getByRole("button", { name: /retry/i }).click();
    await expect(thumb(page, "RE01", "flaky.png", 2)).toBeVisible();
    await expect(evidence(page, "RE01").getByText(/upload failed/i)).toHaveCount(0);
    await expect.poll(async () => (await listOf(call, seeded.cycle, id)).map((item) => item.name), { timeout: 10_000, message: "the retry stored the file once" }).toEqual(["flaky.png"]);
    expect(attempts).toBe(2);
    await expect(mark(page, 1, "F")).toBeChecked();
    await expect(page.getByRole("textbox", { name: "Actual result, step 1" })).toHaveValue("actual stays");
  });

  test("AC46: a paste that carries text into a text box is left to the box and uploads nothing", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Paste text", [["PT01", 1], ["PT02", 1]]);
    await openRunner(page, "", seeded, "PT01");
    const uploads: string[] = [];
    page.on("request", (request) => request.method() === "POST" && request.url().includes("/artifacts") && uploads.push(request.url()));
    await page.getByRole("textbox", { name: "Defect", exact: true }).focus();
    await paste(page, "image.png", PNG, "image/png", "BUG-7");
    await expect(page.getByRole("textbox", { name: "Defect", exact: true })).toBeFocused();
    // Nothing is sent, and the page stays quiet: no thumbnail, no failed-upload line.
    await expect(evidence(page, "PT01").getByRole("img")).toHaveCount(0);
    await expect(evidence(page, "PT01").getByRole("list", { name: "Uploads in progress" })).toHaveCount(0);
    expect(uploads).toEqual([]);
    expect(await listOf(call, seeded.cycle, await caseId(call, seeded.cycle, "PT01"))).toEqual([]);
  });

  test("AC64: Enter on a thumbnail opens a preview with the file's name, Esc closes it and the focus returns; a PDF is offered as a download, never framed", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Preview", [["PR01", 1], ["PR02", 1]]);
    await page.goto("/?token=" + TOKEN);
    const id = await caseId(call, seeded.cycle, "PR01");
    const origin = new URL(page.url()).origin;
    for (const [name, body] of [["shot.png", PNG], ["manual.pdf", PDF]] as const) {
      const reply = await page.request.fetch(`/api/v1/cycles/${seeded.cycle}/items/${id}/artifacts?kind=file&name=${name}&step=1`, { method: "POST", data: body, headers: { Origin: origin, "Content-Type": "application/octet-stream" } });
      expect(reply.status()).toBe(201);
    }
    await openRunner(page, "", seeded, "PR01");
    const open = evidence(page, "PR01").getByRole("button", { name: /^shot\.png, step 1/ });
    await open.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: /shot\.png/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("img", { name: /shot\.png/ })).toBeVisible();
    // Visible is not focused: react-aria moves the focus in after the dialog mounts, and an Escape sent before that is lost (TB-090).
    await expect(dialog, "the focus is in the preview").toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(open, "focus returns to the thumbnail").toBeFocused();

    // A click opens it too; the PDF has no frame, only a download link with the name.
    await evidence(page, "PR01").getByRole("button", { name: /^manual\.pdf, step 1/ }).click();
    const pdf = page.getByRole("dialog", { name: /manual\.pdf/ });
    await expect(pdf).toBeVisible();
    await expect(pdf.locator("iframe, embed, object")).toHaveCount(0);
    await expect(pdf.getByRole("link", { name: /download/i })).toHaveAttribute("href", /\/api\/v1\/artifacts\//);
    await expect(pdf, "the focus is in the preview").toBeFocused();
    await page.keyboard.press("Escape");
    await expect(pdf).toHaveCount(0);
  });
});

test.describe("hosted", () => {
  const PORT = 4405;
  const ORIGIN = `http://127.0.0.1:${PORT}`;
  const TEMPORARY = "evidence temporary password";
  const OWN = "evidence own password";
  let server: ChildProcess;
  let admin: Call;
  const accounts = ["tester", "viewer.u", "client.qa"];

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
    const page = await (await browser.newContext()).newPage();
    await signIn(page, username, OWN);
    await expect(page.getByRole("button", { name: /^Project:/ })).toBeVisible();
    return { page, call: caller(page) as Call };
  }

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    const scratch = mkdtempSync(join(tmpdir(), "tb-web-evidence-"));
    writeFileSync(join(scratch, "admin_password"), TEMPORARY + "\n");
    // A server left by an earlier, interrupted run would answer instead of ours, with old accounts: fail at once.
    expect(await fetch(ORIGIN + "/healthz").then(() => "held", () => "free"), `port ${PORT} is held by a leftover test server`).toBe("free");
    server = spawn(
      process.execPath,
      ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key", "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
      { stdio: "ignore" },
    );
    await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000, message: "hosted server up" }).toBe(200);

    const page = await browser.newPage();
    await signIn(page, "admin", TEMPORARY);
    await changePassword(page, TEMPORARY);
    await expect(page.getByRole("button", { name: "Administrator" })).toBeVisible();
    admin = caller(page) as Call;
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    await admin("POST", "/users", { username: "tester", name: "Tess T", password: TEMPORARY });
    await admin("POST", "/users", { username: "viewer.u", password: TEMPORARY });
    await admin("POST", "/users", { username: "client.qa", password: TEMPORARY, kind: "external", expiresAt: week });
    for (const username of accounts) {
      const fresh = await browser.newPage();
      await signIn(fresh, username, TEMPORARY);
      await changePassword(fresh, TEMPORARY);
      await expect(fresh.getByRole("button", { name: /^Project:/ })).toBeVisible();
      await fresh.context().close();
    }
  });

  test.afterAll(() => server.kill());

  /** A project where `tester` is a Member, `viewer.u` a Viewer and `client.qa` an external Viewer, with one case that has a stored file. */
  async function hostedCycle(name: string, key: string) {
    const project = await admin("POST", "/projects", { name: name + " " + unique(), lead: "admin" });
    for (const [username, roleId] of [["tester", "member"], ["viewer.u", "viewer"], ["client.qa", "viewer"]]) await admin("PUT", `/projects/${project.id}/members`, { username, roleId });
    await admin("POST", `/projects/${project.id}/cases`, { key, title: `Case ${key}`, status: "ready", steps: [{ action: `${key} action`, expected: `${key} expect` }] });
    await admin("POST", `/projects/${project.id}/cases`, { key: key.slice(0, 2) + "99", title: `Case ${key}-other`, status: "ready", steps: [{ action: "a", expected: "e" }] });
    const cycle = await admin("POST", `/projects/${project.id}/cycles`, { name, filter: {} });
    const id = await caseId(admin, cycle.id, key);
    return { project: project.id as string, cycle: cycle.id as string, name, id };
  }
  const store = (tester: { page: Page }, cycle: string, id: string, name: string) =>
    tester.page.evaluate(
      async ([cycle, id, name, base64]) => {
        const body = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        const reply = await fetch(`/api/v1/cycles/${cycle}/items/${id}/artifacts?kind=file&name=${name}&step=1`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
        return reply.status;
      },
      [cycle, id, name, PNG.toString("base64")] as const,
    );

  test("AC59: an external account sees no evidence panel and the page asks for no evidence list; a Viewer sees the thumbnail but no way to add or delete", async ({ browser }) => {
    const seeded = await hostedCycle("Who sees", "WH01");
    const tester = await as(browser, "tester");
    await openRunner(tester.page, ORIGIN, seeded, "WH01");
    expect(await store(tester, seeded.cycle, seeded.id, "member.png")).toBe(201);

    const external = await as(browser, "client.qa");
    const asked: string[] = [];
    external.page.on("request", (request) => request.url().includes("/artifacts") && asked.push(request.method() + " " + request.url()));
    await openRunner(external.page, ORIGIN, seeded, "WH01");
    await expect(region(external.page, "WH01").getByRole("radiogroup", { name: "Status, step 1" })).toBeVisible();
    await expect(evidence(external.page, "WH01")).toHaveCount(0);
    await expect(external.page.getByRole("img", { name: /member\.png/ })).toHaveCount(0);
    await expect(external.page.locator('input[type="file"]')).toHaveCount(0);
    await paste(external.page, "x.png", PNG, "image/png");
    expect(asked, "no evidence request from an external account").toEqual([]);
    expect(await admin("GET", `/cycles/${seeded.cycle}/items/${seeded.id}/artifacts`).then((reply: { items: unknown[] }) => reply.items.length), "and nothing was stored").toBe(1);

    const viewer = await as(browser, "viewer.u");
    const posts: string[] = [];
    viewer.page.on("request", (request) => request.method() !== "GET" && request.url().includes("/artifacts") && posts.push(request.method() + " " + request.url()));
    await openRunner(viewer.page, ORIGIN, seeded, "WH01");
    await expect(thumb(viewer.page, "WH01", "member.png", 1)).toBeVisible();
    await expect(evidence(viewer.page, "WH01").getByRole("button", { name: /^Delete/ })).toHaveCount(0);
    await expect(evidence(viewer.page, "WH01").locator('input[type="file"]')).toHaveCount(0);
    await paste(viewer.page, "v.png", PNG, "image/png");
    expect(posts, "a Viewer sends no upload or delete").toEqual([]);
    expect(await admin("GET", `/cycles/${seeded.cycle}/items/${seeded.id}/artifacts`).then((reply: { items: unknown[] }) => reply.items.length)).toBe(1);
  });

  test("AC46, AC60: a Member pastes and deletes in a hosted cycle; the stored creator is the account", async ({ browser }) => {
    const seeded = await hostedCycle("Member evidence", "ME01");
    const tester = await as(browser, "tester");
    await openRunner(tester.page, ORIGIN, seeded, "ME01");
    await paste(tester.page, "paste.png", PNG, "image/png");
    await expect(thumb(tester.page, "ME01", "paste.png", 1)).toBeVisible();
    const [stored] = (await admin("GET", `/cycles/${seeded.cycle}/items/${seeded.id}/artifacts`)).items as Array<Evidence & { createdBy: string }>;
    expect([stored!.name, stored!.createdBy]).toEqual(["paste.png", "tester"]);
    await evidence(tester.page, "ME01").getByRole("button", { name: /^Delete paste\.png/ }).click();
    await tester.page.getByRole("button", { name: "Delete file", exact: true }).click();
    await expect(thumb(tester.page, "ME01", "paste.png")).toHaveCount(0);
    await expect.poll(async () => ((await admin("GET", `/cycles/${seeded.cycle}/items/${seeded.id}/artifacts`)).items as unknown[]).length, { timeout: 10_000, message: "deleted" }).toBe(0);
  });
});
