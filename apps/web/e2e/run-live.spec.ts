import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-052 slice b over the web app, local mode: the live panel of a running test (29, 31, 32), the "Show browser" box (39) and
// "Replay trace" in the plain browser (37, which downloads). The runs are real runs of fixtures/tb052b against a small app this
// file serves. A headed run is never started: it would open a window on the computer that runs the tests.
const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/tb052b");

let app: Server;
let origin: string;
test.beforeAll(async () => {
  app = createServer((_request, response) =>
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>live</title><body><h1 id="tick">tick 0</h1><input id="field" aria-label="Field">
<script>let n = 0; setInterval(() => { document.getElementById("tick").textContent = "tick " + ++n; document.body.style.background = "hsl(" + ((n * 7) % 360) + ",70%,80%)"; }, 100);</script>`),
  );
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
test.afterAll(() => {
  app.closeAllConnections();
  app.close();
});

interface Api {
  get(path: string): Promise<any>;
  post(path: string, data?: object): Promise<any>;
}
/** A local session and a fetch helper that fails the test on a refusal. */
async function session(page: Page): Promise<Api> {
  await page.goto("/?token=" + TOKEN);
  const here = new URL(page.url()).origin;
  return {
    async get(path) {
      const reply = await page.request.get("/api/v1" + path);
      expect(reply.ok(), path + " " + (await reply.text())).toBe(true);
      return reply.json();
    },
    async post(path, data = {}) {
      const reply = await page.request.post("/api/v1" + path, { data, headers: { Origin: here } });
      expect(reply.ok(), path + " " + (await reply.text())).toBe(true);
      return reply.json();
    },
  };
}

/** A project holding the fixture, one environment on the small app and a Playwright suite per fixture file. */
async function seed(api: Api, name: string, env: Record<string, string> = {}) {
  const project = await api.post("/projects", { name });
  const repository = await api.post(`/projects/${project.id}/repositories`, { name: "fixture", location: FIXTURE });
  const environment = await api.post(`/projects/${project.id}/environments`, { name: "live-app", baseUrl: origin + "/" });
  const suite = (suiteName: string, pattern: string, kind = "playwright") =>
    api.post(`/projects/${project.id}/suites`, {
      name: suiteName,
      kind,
      repositoryId: repository.id,
      environmentId: environment.id,
      env,
      targets: [{ id: "t", label: "T", args: [pattern] }],
    });
  return { project, suite };
}

/** Opens a page of the chosen project: the app reads its remembered project when it starts, so the page loads again. */
async function open(page: Page, projectId: string, hash: string) {
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), projectId);
  await page.goto(hash);
  await page.reload();
}

test("AC29, AC31, AC32: while a test runs, the run page shows its picture and its steps; the panel is gone when the run ends", async ({ page }) => {
  test.setTimeout(180_000);
  const api = await session(page);
  const { project, suite } = await seed(api, "TB052b live", { TB052B_WAIT: "25000" });
  const slow = await suite("Slow live", "live\\.check");
  const started = await api.post(`/suites/${slow.id}/runs`, { target: "t", workers: 1 });
  await open(page, project.id, "/#/runs/" + started.id);

  const panel = page.getByRole("region", { name: "Steps of the running test" });
  // The numbered step begins after the page opened; its title is in the list while the test is still waiting.
  await expect(panel.getByText("1. Open")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("heading", { name: /^Live view · LV01/ })).toBeVisible();
  await expect(panel.getByText("running").first()).toBeVisible();
  await expect(panel.getByText("check").first()).toBeVisible();
  await expect(panel.getByText("action").first()).toBeVisible();
  const picture = page.getByRole("img", { name: "Live picture of LV01" });
  await expect(picture).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth), { timeout: 15_000, message: "the picture to load as an image" }).toBeGreaterThan(0);
  expect(await picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeLessThanOrEqual(960);
  // The picture is a new image about once a second: its address carries the frame time.
  const first = await picture.getAttribute("src");
  await expect.poll(() => picture.getAttribute("src"), { timeout: 15_000, message: "a newer picture" }).not.toBe(first);
  await axe(page);

  // The panel leaves with the run.
  await expect(page.getByRole("main").getByText(/^Finished · /)).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("region", { name: "Steps of the running test" })).toHaveCount(0);
  expect((await api.get("/runs/" + started.id)).live).toBeNull();
  expect((await page.request.get("/api/v1/runs/" + started.id + "/frame")).status()).toBe(404);
});

test("AC39: the Run page offers Show browser for a Playwright suite, not for a Vitest one, and a chosen box is sent as headed: true", async ({ page }) => {
  test.setTimeout(90_000);
  const api = await session(page);
  const { project, suite } = await seed(api, "TB052b headed");
  await suite("Headed play", "live\\.check");
  await suite("Headed unit", "none", "vitest");
  await open(page, project.id, "/#/run");

  const tick = async (name: string, on: boolean) => {
    const box = page.getByRole("checkbox", { name: "Select " + name, exact: true });
    if ((await box.isChecked()) !== on) await page.locator("label", { has: box }).click();
  };
  const show = page.getByRole("checkbox", { name: "Show browser" });
  await tick("Headed unit", true);
  await expect(page.getByRole("checkbox", { name: "Select Headed unit", exact: true })).toBeChecked();
  await expect(show).toHaveCount(0);
  await tick("Headed play", true);
  await expect(show).toBeVisible();
  await expect(show).not.toBeChecked();

  // The request is captured and refused: no run starts, so no window opens on this computer.
  const bodies: Record<string, unknown>[] = [];
  await page.route("**/api/v1/suites/*/runs", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.abort();
  });
  await page.locator("label", { has: show }).click();
  await expect(show).toBeChecked();
  await axe(page);
  await page.getByRole("button", { name: "Run 2 suites" }).click();
  await expect.poll(() => bodies.length, { timeout: 15_000, message: "the start requests" }).toBe(2);
  expect(bodies.filter((body) => body.headed === true)).toHaveLength(1);
  expect(bodies.filter((body) => !("headed" in body))).toHaveLength(1);
  expect((await api.get(`/runs?projectId=${project.id}`)).total).toBe(0);
});

test("AC37: Replay trace in the Errors view of a failed run downloads the trace zip in the plain browser", async ({ page }) => {
  test.setTimeout(180_000);
  const api = await session(page);
  const { project, suite } = await seed(api, "TB052b replay");
  const failing = await suite("Failing live", "fail\\.check");
  const started = await api.post(`/suites/${failing.id}/runs`, { target: "t", workers: 1 });
  await expect.poll(async () => (await api.get("/runs/" + started.id)).status, { timeout: 150_000, message: "the run to finish" }).toMatch(/^(passed|failed|error)$/);
  expect((await api.get("/runs/" + started.id)).status).toBe("failed");
  expect((await api.get(`/runs/${started.id}/artifacts`)).items.some((item: { kind: string }) => item.kind === "trace")).toBe(true);

  await open(page, project.id, "/#/runs/" + started.id);
  const replay = page.getByRole("button", { name: /^Replay trace for LV04/ });
  await expect(replay).toBeVisible({ timeout: 30_000 });
  await axe(page);
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), replay.click()]);
  expect(download.suggestedFilename()).toMatch(/\.zip$/);
  expect(readFileSync(await download.path()).subarray(0, 2).toString()).toBe("PK");
});
