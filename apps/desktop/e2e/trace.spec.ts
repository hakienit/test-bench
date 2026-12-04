import { resolve } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { api, cleanup, dashboard, DESKTOP, launch, newScratch } from "./fixtures/launch";

// TB-059 criterion 32 (desktop, ADR 0027): "Open trace" on a run's Evidence tab opens the trace in the project's own trace
// viewer, in its own window served from a random path on 127.0.0.1; that window reaches nothing outside that path.
// The run is a real one of the web fixture project (a failing test leaves a trace). Opt-in suite, run by
// `pnpm test:e2e:desktop` and the CI job desktop-e2e.
const FIXTURE = resolve(DESKTOP, "../web/e2e/fixtures/evidence");

let scratch = "";
test.beforeEach(async () => {
  scratch = await newScratch();
});
test.afterEach(async () => {
  await cleanup(scratch);
});

/** The app's windows on a trace prefix: 127.0.0.1 and a random 32-hex path. */
const traceWindows = (app: ElectronApplication) => app.windows().filter((page) => /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\//.test(page.url()));

async function finishedRun(page: Page): Promise<string> {
  const project = await api(page, "POST", "/projects", { name: "Trace " + Date.now().toString(36) });
  expect(project.status).toBe(201);
  const repository = await api(page, "POST", `/projects/${project.body.id}/repositories`, { name: "fixture", location: FIXTURE });
  expect(repository.status).toBe(201);
  const suite = await api(page, "POST", `/projects/${project.body.id}/suites`, { name: "Evidence", kind: "playwright", repositoryId: repository.body.id });
  expect(suite.status).toBe(201);
  const run = await api(page, "POST", `/suites/${suite.body.id}/runs`, { workers: 1, retries: 0 });
  expect(run.status).toBe(201);
  await expect
    .poll(async () => (await api(page, "GET", `/runs/${run.body.id}`)).body.status, { timeout: 120_000, message: "the run to finish" })
    .toMatch(/^(passed|failed|error)$/);
  return run.body.id;
}

test("AC32: Open trace opens the project's trace viewer in its own window on 127.0.0.1 under a random prefix; the window reaches nothing outside it", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const runId = await finishedRun(page);
  const list = await api(page, "GET", `/runs/${runId}/artifacts`);
  expect(list.body.traceViewer, "the shell started this server: it can open a trace").toBe(true);

  await page.evaluate((hash) => (location.hash = hash), "#/runs/" + runId);
  await page.getByRole("radio", { name: "Evidence" }).click();
  const opened = app.waitForEvent("window", { timeout: 60_000 });
  await page.getByRole("button", { name: /^Open trace/ }).first().click();
  const trace = await opened;

  // The page is the viewer folder's index.html under the random prefix.
  await expect.poll(() => trace.url(), { message: "the trace window's address" }).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/index\.html\?/);
  const prefix = /^(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)/.exec(trace.url())![1]!;
  expect(prefix).not.toBe(new URL(page.url()).origin + "/");
  expect(decodeURIComponent(trace.url())).toContain(prefix + "trace.zip");
  await expect(trace.locator("body")).not.toBeEmpty();
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((window) => window.getTitle() === "Trace").length)).toBe(1);

  // Inside the prefix: the trace itself. Outside it, however small the step: cancelled before it leaves the window.
  const probe = (url: string, mode: "cors" | "no-cors") =>
    trace.evaluate(async ([target, requestMode]) => fetch(target!, { mode: requestMode as RequestMode }).then((reply) => reply.status, () => "blocked"), [url, mode] as const);
  expect(await probe(prefix + "trace.zip", "cors")).toBe(200);
  // The viewer's service worker, once it controls the window, answers every request outside its scope with a 404 of its own. A
  // probe from the window then met the shell's filter ("blocked") or that worker (404) depending on when the worker took over: the
  // flake of this test. A frame with an opaque origin should never be controlled by it, so its request reaches the filter:
  // cancelled ("blocked"), or answered by the network (an opaque answer, status 0). The control below proves that the frame
  // can reach the network at all: without it, a frame that fails for any other reason would pass every "blocked" check.
  const outside = (target: string) =>
    trace.evaluate(
      (url) =>
        new Promise<string | number>((resolve) => {
          const frame = document.createElement("iframe");
          frame.setAttribute("sandbox", "allow-scripts");
          const answered = (event: MessageEvent) => {
            if (event.source !== frame.contentWindow) return;
            removeEventListener("message", answered);
            frame.remove();
            resolve(event.data);
          };
          addEventListener("message", answered);
          setTimeout(() => resolve("no answer from the probe frame"), 20_000);
          frame.srcdoc = `<script>fetch(${JSON.stringify(url)}, { mode: "no-cors" }).then((reply) => parent.postMessage(reply.status, "*"), () => parent.postMessage("blocked", "*"));<\/script>`;
          document.body.append(frame);
        }),
      target,
    );
  expect(await outside(prefix + "trace.zip"), "control: the frame's request inside the prefix is answered, not cancelled").toBe(0);
  const origin = new URL(prefix).origin;
  expect(await outside(origin + "/"), "the same listener outside the prefix").toBe("blocked");
  expect(await outside(new URL(page.url()).origin + "/api/v1/projects"), "the Test Bench server").toBe("blocked");
  expect(await outside("https://example.com/"), "the internet").toBe("blocked");
  // The window cannot be navigated away either.
  await trace.evaluate(() => void (location.href = "https://example.com/")).catch(() => undefined);
  await expect.poll(() => trace.url(), { message: "still on the prefix" }).toContain(prefix);

  // Without the prefix nothing answers from outside the app either.
  expect((await fetch(origin + "/index.html").catch(() => null))?.status).toBe(404);
  expect((await fetch(prefix + "../../etc/passwd").catch(() => null))?.status ?? 404).toBe(404);
  expect((await fetch(prefix + "trace.zip", { method: "POST" }).catch(() => null))?.status).toBe(405);

  // Closing the window ends its listener.
  await trace.close();
  await expect.poll(async () => (await fetch(prefix + "trace.zip").catch(() => null))?.status ?? "closed", { message: "the listener to end", timeout: 15_000 }).toBe("closed");
  expect(traceWindows(app)).toHaveLength(0);
});

test("AC32: a second Open trace opens a second window with its own prefix", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const runId = await finishedRun(page);
  await page.evaluate((hash) => (location.hash = hash), "#/runs/" + runId);
  await page.getByRole("radio", { name: "Evidence" }).click();
  const buttons = page.getByRole("button", { name: /^Open trace/ });
  await expect(buttons.nth(1)).toBeVisible();
  const first = app.waitForEvent("window", { timeout: 60_000 });
  await buttons.nth(0).click();
  const a = await first;
  const second = app.waitForEvent("window", { timeout: 60_000 });
  await buttons.nth(1).click();
  const b = await second;
  const prefix = (url: string) => /^(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)/.exec(url)![1];
  await expect.poll(() => [prefix(a.url()), prefix(b.url())], { message: "both windows' addresses" }).toEqual(expect.arrayContaining([expect.any(String), expect.any(String)]));
  expect(prefix(a.url())).not.toBe(prefix(b.url()));
});
