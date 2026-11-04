import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { chooseProject } from "./helpers";

// TB-024 in a real browser: Cancel stops a PDF export (11), the waiting line (10) and the too-large text (5).
// The server's answer is a route, so no browser is needed on this computer.
const CASES = "**/api/v1/projects/*/cases/export?*";
const PDF_BODY = "%PDF-1.7 from a test route";

/** A project with one case, its Reports page, and the cases export dialog open with PDF chosen. */
async function openPdfDialog(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const project = await (await page.request.post("/api/v1/projects", { data: { name }, headers: { Origin: origin } })).json();
  const made = await page.request.post(`/api/v1/projects/${project.id}/cases`, { data: { key: "L01", title: "Sign in" }, headers: { Origin: origin } });
  expect(made.status()).toBe(201);
  await page.goto("/#/reports");
  await chooseProject(page, name);
  await page.getByRole("button", { name: "Export Test specification" }).click();
  const dialog = page.getByRole("dialog", { name: "Export test specification" });
  await dialog.getByRole("radio", { name: "PDF" }).click();
  return dialog;
}

/** Answers the export after `ms` with a PDF; `answered` resolves once the route has done so (or the page gave up). */
async function slowPdf(page: Page, ms: number) {
  let done!: () => void;
  const answered = new Promise<void>((resolve) => (done = resolve));
  await page.route(CASES, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    // A request the page has aborted cannot be answered any more.
    await route.fulfill({ status: 200, contentType: "application/pdf", headers: { "Content-Disposition": 'attachment; filename="late.pdf"' }, body: PDF_BODY }).catch(() => undefined);
    done();
  });
  return { answered };
}

test("TB-024 AC11: Cancel while the PDF is building aborts it and no file downloads afterwards", async ({ page }) => {
  test.setTimeout(60_000);
  const downloads: string[] = [];
  page.on("download", (file) => downloads.push(file.suggestedFilename()));
  const dialog = await openPdfDialog(page, "Export cancel " + Date.now());
  const { answered } = await slowPdf(page, 3000);
  await dialog.getByRole("button", { name: "Download PDF" }).click();
  await expect(dialog.getByRole("button", { name: "Building…" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  // The delayed answer has come (or the page dropped the request), and the browser has had its turn to react.
  await answered;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(downloads).toEqual([]);
});

test("TB-024 AC10: after 10 s of building the dialog says large reports can take up to 60 seconds", async ({ page }) => {
  test.setTimeout(60_000);
  const dialog = await openPdfDialog(page, "Export waiting " + Date.now());
  await slowPdf(page, 12_000);
  await dialog.getByRole("button", { name: "Download PDF" }).click();
  await expect(dialog.getByRole("button", { name: "Building…" })).toBeDisabled();
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText("Large reports can take up to 60 seconds.", { timeout: 11_500 });
  // Leave without waiting for the rest of the delay.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("TB-024 AC5: a 503 pdf-too-large keeps the dialog open and names the limit and the other formats", async ({ page }) => {
  const dialog = await openPdfDialog(page, "Export too large " + Date.now());
  await page.route(CASES, (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "pdf-too-large" }) }));
  await dialog.getByRole("button", { name: "Download PDF" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("PDF is limited to 1000 rows and this report has more. Export HTML, DOCX or XLSX instead.");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "PDF" })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Download PDF" })).toBeEnabled();
});
