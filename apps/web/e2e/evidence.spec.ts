import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-059 slice a (criteria 26-32): the run page's Evidence tab and the log viewer, over a real run of the fixture project in
// fixtures/evidence (a Playwright project whose failing attempts leave a trace, a screenshot and a video).
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "fixtures/evidence");
const SAMPLE = resolve(HERE, "../../../examples/sample-project");
const CANARY = "canary-59-e2e-do-not-leak";

async function startRun(page: Page, name: string, location: string, suite: Record<string, unknown>, run: Record<string, unknown> = {}) {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const post = async (path: string, data: object, method: "post" | "put" = "post") => {
    const reply = await page.request[method]("/api/v1" + path, { data, headers: { Origin: origin } });
    expect(reply.ok(), path + " " + (await reply.text())).toBe(true);
    return reply.json();
  };
  const project = await post("/projects", { name });
  await post(`/projects/${project.id}/secrets`, { name: "EVIDENCE_TOKEN", value: CANARY }, "put");
  const repository = await post(`/projects/${project.id}/repositories`, { name: "fixture", location });
  const created = await post(`/projects/${project.id}/suites`, { name: "Evidence", repositoryId: repository.id, ...suite });
  const started = await post(`/suites/${created.id}/runs`, run);
  await expect
    .poll(async () => (await (await page.request.get(`/api/v1/runs/${started.id}`)).json()).status, { timeout: 150_000, message: "the run to finish" })
    .toMatch(/^(passed|failed|error)$/);
  return started.id as string;
}

async function openEvidence(page: Page, runId: string) {
  await page.goto("/#/runs/" + runId);
  await expect(page.getByRole("main").getByText(/^Finished · /)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("radio", { name: "Evidence" }).click();
}

test("AC26-31: the Evidence tab lists a failed run's files by test, filters failed results, opens a log with search and downloads a trace", async ({ page }) => {
  test.setTimeout(240_000);
  const runId = await startRun(page, "Evidence demo", FIXTURE, { kind: "playwright", secretNames: ["EVIDENCE_TOKEN"] }, { workers: 1, retries: 2 });
  await page.goto("/#/runs/" + runId);
  await expect(page.getByRole("main").getByText(/^Finished · /)).toBeVisible({ timeout: 30_000 });

  // AC26: "Evidence" replaces "Screenshots".
  await expect(page.getByRole("radio", { name: "Screenshots" })).toHaveCount(0);
  await page.getByRole("radio", { name: "Evidence" }).click();
  await expect(page.getByText("EV04 always fails")).toBeVisible();
  // Each file of the third attempt of EV04 is a row with its kind, name, size and attempt.
  const third = page.getByRole("listitem").filter({ hasText: "Attempt 3" });
  await expect(third).toHaveCount(4);
  for (const name of ["trace.zip", "video.webm", "error-attempt-3.txt"]) await expect(third.filter({ hasText: name })).toHaveCount(1);
  await expect(third.filter({ hasText: "trace.zip" })).toContainText(/\d+(\.\d+)? ?(KB|MB|kB|byte)/i);
  await expect(page.getByRole("img", { name: /^test-failed-1\.png$/ }).first()).toBeVisible();
  await expect(page.locator("video").first()).toBeAttached();
  // The run's own logs sit under "Whole run".
  await expect(page.getByText("Whole run")).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "stdout.log" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "stderr.log" })).toBeVisible();
  await axe(page);

  // AC27: Failed only keeps the artifacts of failed results; the flaky tests and the run's logs go.
  await expect(page.getByText("EV01 fails twice and then passes")).toBeVisible();
  // Click the visible box (its label), as a person does.
  const failedOnly = page.getByRole("checkbox", { name: "Failed only" });
  await page.locator("label", { has: failedOnly }).click();
  await expect(failedOnly).toBeChecked();
  await expect(page.getByText("EV01 fails twice and then passes")).toHaveCount(0);
  await expect(page.getByText("EV02 fails once and then passes")).toHaveCount(0);
  await expect(page.getByText("Whole run")).toHaveCount(0);
  await expect(page.getByText("EV04 always fails")).toBeVisible();
  await page.locator("label", { has: failedOnly }).click();
  await expect(failedOnly).not.toBeChecked();
  await expect(page.getByText("EV01 fails twice and then passes")).toBeVisible();

  // AC29: a text artifact opens inline in a scrollable region with line numbers; its text is redacted.
  await page.getByRole("button", { name: "View error-attempt-3.txt" }).click();
  const region = page.getByRole("region", { name: "Contents of error-attempt-3.txt" });
  await expect(region).toBeVisible();
  await expect(region).toContainText("sign-in rejected for [secret]");
  await expect(region).not.toContainText(CANARY);
  await expect(region.getByRole("listitem").first()).toContainText("1");
  expect(await region.evaluate((element) => element.scrollHeight >= element.clientHeight && getComputedStyle(element).overflowY)).toBe("auto");
  await region.focus();
  await expect(region).toBeFocused();

  // AC30: a term marks its matches, the box says "N of M", Enter goes on and Shift+Enter back.
  const search = page.getByRole("searchbox", { name: "Search in error-attempt-3.txt" });
  await search.fill("evidence");
  const count = page.getByText(/^\d+ of \d+$/);
  await expect(count).toBeVisible();
  const total = Number(/of (\d+)$/.exec((await count.textContent())!)![1]);
  expect(total).toBeGreaterThan(1);
  await expect(count).toHaveText(`1 of ${total}`);
  expect(await region.locator("mark").count()).toBe(total);
  await search.press("Enter");
  await expect(count).toHaveText(`2 of ${total}`);
  await search.press("Shift+Enter");
  await expect(count).toHaveText(`1 of ${total}`);
  await search.press("Shift+Enter");
  await expect(count).toHaveText(`${total} of ${total}`);
  await axe(page);

  // AC31: a term with no match.
  await search.fill("zzzqq-no-such-text");
  await expect(page.getByText("No matches")).toBeVisible();
  await expect(region.locator("mark")).toHaveCount(0);

  // AC32 in a plain browser: no "Open trace"; the trace downloads.
  await expect(page.getByRole("button", { name: /^Open trace/ })).toHaveCount(0);
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download trace.zip" }).first().click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("trace.zip");
  expect((await readFile((await file.path())!)).subarray(0, 2).toString("latin1")).toBe("PK");
});

test("AC28: a run that left no evidence says so", async ({ page }) => {
  test.setTimeout(120_000);
  const runId = await startRun(page, "Evidence none", SAMPLE, { kind: "vitest", secretNames: ["EVIDENCE_TOKEN"] });
  await openEvidence(page, runId);
  await expect(page.getByText("This run left no evidence.")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Failed only" })).toBeVisible();
  await axe(page);
});
