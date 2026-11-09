import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-052 slice a over the web app, local mode: the environment settings (4, 21, 22), the typed production confirmation
// (6, 8, 10), the run record (20-23, 44), numbered steps (25, 27) and their mapping on the case page (26). The runs are real
// runs of fixtures/tb052 against a small app this file serves, with no browser needed.
const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/tb052");
const CANARY = "canary-52-e2e-do-not-leak";

let app: Server;
let origin: string;
test.beforeAll(async () => {
  app = createServer((request, response) => (request.url === "/version" ? response.end(JSON.stringify({ version: "3.1.4", commit: "abc1234" })) : response.end("ok")));
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
test.afterAll(() => {
  app.closeAllConnections();
  app.close();
});

interface Api {
  get(path: string): Promise<any>;
  post(path: string, data?: object, method?: "post" | "put" | "patch"): Promise<any>;
}
/** A local session and a fetch helper that fails the test on a refusal. */
async function session(page: Page): Promise<Api> {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  return {
    async get(path) {
      const reply = await page.request.get("/api/v1" + path);
      expect(reply.ok(), path + " " + (await reply.text())).toBe(true);
      return reply.json();
    },
    async post(path, data = {}, method = "post") {
      const reply = await page.request[method]("/api/v1" + path, { data, headers: { Origin: origin } });
      expect(reply.ok(), path + " " + (await reply.text())).toBe(true);
      return reply.status() === 204 ? null : reply.json();
    },
  };
}

/** A project holding the fixture as its repository, a secret the fixture prints and a Playwright suite with its targets. */
async function seed(api: Api, name: string) {
  const project = await api.post("/projects", { name });
  await api.post(`/projects/${project.id}/secrets`, { name: "TB052_TOKEN", value: CANARY }, "put");
  const repository = await api.post(`/projects/${project.id}/repositories`, { name: "fixture", location: FIXTURE });
  const environment = (envName: string, extra: object = {}) => api.post(`/projects/${project.id}/environments`, { name: envName, baseUrl: origin + "/", ...extra });
  const suite = (suiteName: string, extra: object = {}) =>
    api.post(`/projects/${project.id}/suites`, {
      name: suiteName,
      kind: "playwright",
      repositoryId: repository.id,
      secretNames: ["TB052_TOKEN"],
      targets: [
        { id: "values", label: "Values", args: ["values\\.check"] },
        { id: "steps", label: "Steps", args: ["steps\\.check"] },
      ],
      ...extra,
    });
  return { project, environment, suite };
}

/** Starts a run through the API and waits until it ended. */
async function finished(page: Page, api: Api, suiteId: string, body: object) {
  const started = await api.post(`/suites/${suiteId}/runs`, body);
  await expect
    .poll(async () => (await api.get(`/runs/${started.id}`)).status, { timeout: 150_000, message: "the run to finish" })
    .toMatch(/^(passed|failed|error)$/);
  return api.get(`/runs/${started.id}`);
}

/** Opens a page of the chosen project: the app reads its remembered project when it starts, so the page loads again. */
async function open(page: Page, projectId: string, hash: string) {
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), projectId);
  await page.goto(hash);
  await page.reload();
}

const confirmBox = (page: Page, title: string) => page.getByRole("dialog", { name: title });
const typed = (page: Page, title: string) => confirmBox(page, title).getByRole("textbox", { name: /^Environment name/ });

test("AC4, AC21, AC22: the environment dialog sets Production and a Version URL; a version URL on another origin is refused with its message", async ({ page }) => {
  test.setTimeout(90_000);
  const api = await session(page);
  const { project } = await seed(api, "TB052 settings");
  await open(page, project.id, `/#/projects/${project.id}?tab=environments`);
  await page.getByRole("button", { name: "Add environment" }).click();
  const dialog = page.getByRole("dialog", { name: "Add environment" });
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("ui-prod");
  await dialog.getByRole("textbox", { name: "Base URL", exact: true }).fill(origin);
  await dialog.locator("label", { has: page.getByRole("switch", { name: /^Production/ }) }).click();
  await expect(dialog.getByRole("switch", { name: /^Production/ })).toBeChecked();
  await dialog.getByRole("textbox", { name: /^Version URL/ }).fill("https://elsewhere.example.test/version");
  await axe(page);
  await dialog.getByRole("button", { name: "Add environment" }).click();
  await expect(dialog.getByText("The version URL must use one of the allowed origins.")).toBeVisible();
  await dialog.getByRole("textbox", { name: /^Version URL/ }).fill(origin + "/version");
  await dialog.getByRole("button", { name: "Add environment" }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole("row", { name: /ui-prod/ });
  await expect(row.getByText("Production", { exact: true })).toBeVisible();
  await expect(row).toContainText("Version URL: " + origin + "/version");
  expect((await api.get(`/projects/${project.id}/environments`))[0]).toMatchObject({ name: "ui-prod", production: true, versionUrl: origin + "/version" });
  await axe(page);

  // Edit: the flag goes off and the row says so; the environment without a version URL reads null.
  await page.getByRole("button", { name: "Edit environment ui-prod" }).click();
  const edit = page.getByRole("dialog", { name: "Edit environment ui-prod" });
  await expect(edit.getByRole("switch", { name: /^Production/ })).toBeChecked();
  await edit.locator("label", { has: page.getByRole("switch", { name: /^Production/ }) }).click();
  await edit.getByRole("textbox", { name: /^Version URL/ }).fill("");
  await edit.getByRole("button", { name: "Save environment" }).click();
  await expect(edit).toBeHidden();
  await expect(row.getByText("Production", { exact: true })).toHaveCount(0);
  await expect(row).not.toContainText("Version URL:");
  expect((await api.get(`/projects/${project.id}/environments`))[0]).toMatchObject({ production: false, versionUrl: null });
});

test("AC10, AC6: a run on a production environment starts only after its name is typed; two production environments are refused in one start", async ({ page }) => {
  test.setTimeout(150_000);
  const api = await session(page);
  const { project, environment, suite } = await seed(api, "TB052 launcher");
  const a = await environment("prod-a", { production: true });
  const b = await environment("prod-b", { production: true });
  const suiteA = await suite("Suite on A", { environmentId: a.id });
  await suite("Suite on B", { environmentId: b.id });
  await open(page, project.id, "/#/run");
  // Ticks exactly the named suites (the box is clicked through its label, as a person does).
  const launch = async (...names: string[]) => {
    for (const suiteName of ["Suite on A", "Suite on B"]) {
      const box = page.getByRole("checkbox", { name: "Select " + suiteName, exact: true });
      if ((await box.isChecked()) !== names.includes(suiteName)) await page.locator("label", { has: box }).click();
    }
  };

  // Two production environments in one start: the message, and Run stays disabled.
  await launch("Suite on A", "Suite on B");
  await expect(page.getByText("Start production runs one environment at a time.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Run 2 suites" })).toBeDisabled();

  await launch("Suite on A");
  await expect(page.getByText(/prod-a is a production environment/)).toBeVisible();
  await page.getByRole("button", { name: "Run 1 suite" }).click();
  const title = "Run on production?";
  const start = confirmBox(page, title).getByRole("button", { name: "Run 1 suite" });
  await expect(start).toBeDisabled();
  await expect(typed(page, title)).toBeFocused();
  await axe(page);
  for (const wrong of ["prod", "PROD-A", "prod-a-x", "staging"]) {
    await typed(page, title).fill(wrong);
    await expect(start, wrong).toBeDisabled();
  }
  // Cancel: no run was made.
  await confirmBox(page, title).getByRole("button", { name: "Cancel" }).click();
  await expect(confirmBox(page, title)).toBeHidden();
  expect((await api.get(`/runs?projectId=${project.id}`)).total).toBe(0);
  // Escape closes it too, and the keyboard reaches the field and the button.
  await page.getByRole("button", { name: "Run 1 suite" }).click();
  await page.keyboard.press("Escape");
  await expect(confirmBox(page, title)).toBeHidden();
  expect((await api.get(`/runs?projectId=${project.id}`)).total).toBe(0);

  // The exact name (surrounding spaces ignored) enables Start; the run is queued and recorded as production.
  await page.getByRole("button", { name: "Run 1 suite" }).click();
  await typed(page, title).fill("  prod-a ");
  await expect(start).toBeEnabled();
  await typed(page, title).press("Enter");
  await expect(page.getByRole("status").getByRole("link", { name: /^Suite on A · Values #/ })).toBeVisible();
  const runs = (await api.get(`/runs?projectId=${project.id}`)).items;
  expect(runs).toHaveLength(1);
  expect(runs[0].record.environment).toMatchObject({ name: "prod-a", production: true });
  // Without the confirmation the server refuses, whatever the page does.
  const refused = await page.request.post(`/api/v1/suites/${suiteA.id}/runs`, { data: {}, headers: { Origin: new URL(page.url()).origin } });
  expect([refused.status(), (await refused.json()).error]).toEqual([409, "production-confirmation-required"]);
  await expect.poll(async () => (await api.get(`/runs/${runs[0].id}`)).status, { timeout: 120_000, message: "the confirmed run to end" }).toMatch(/^(passed|failed|error)$/);
});

test("AC20-23, AC25, AC27, AC15, AC26: the run page shows its record and numbered steps; the case page shows the stored steps beside its own, extra ones and the version note", async ({ page }) => {
  test.setTimeout(240_000);
  const api = await session(page);
  const { project, environment, suite } = await seed(api, "TB052 record");
  const staging = await environment("staging-rec", { versionUrl: origin + "/version" });
  const bare = await environment("bare-rec");
  const real = await suite("Record suite", { environmentId: staging.id });
  // The case has one step; the test has two numbered steps, so step 2 is "extra" on the case page.
  const key = await api.post(`/projects/${project.id}/cases`, { key: "STP01", title: "Saves the form", steps: [{ action: "Open the page", expected: "It opens" }] });
  const run = await finished(page, api, real.id, { target: "steps", caseIds: ["STP01", "STP03", "ZZ99"], retries: 0 });
  expect(run.status).toBe("failed");

  await open(page, project.id, "/#/runs/" + run.id);
  await expect(page.getByRole("main").getByText(/^Finished · /)).toBeVisible({ timeout: 30_000 });
  // AC20, AC21, AC23, AC15: the record panel (a failed run opens on Errors; the record is under Overview).
  await page.getByRole("radio", { name: "Overview" }).click();
  await expect(page.getByRole("main")).toContainText("staging-rec");
  await expect(page.getByRole("main")).toContainText(origin);
  await expect(page.getByRole("main").getByText("3.1.4")).toBeVisible();
  await expect(page.getByRole("main").getByText("commit abc1234")).toBeVisible();
  await expect(page.getByRole("main").getByText(/^[0-9a-f]{12}$/)).toBeVisible();
  await expect(page.getByRole("main").getByText("Not found")).toBeVisible();
  await expect(page.getByRole("main").getByText("ZZ99", { exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByText("Production", { exact: true })).toHaveCount(0);
  // AC25, AC27: STP01 lists its two numbered steps; STP03 has none.
  await page.getByRole("radio", { name: "Results" }).click();
  const failed = page.getByRole("row", { name: /STP01/ });
  await failed.getByText(/^Steps \(2, 1 failed\)/).click();
  await expect(failed).toContainText("Open the page");
  await expect(failed).toContainText("Save");
  await expect(failed).toContainText(/not saved/);
  await expect(page.getByRole("row", { name: /STP03/ })).not.toContainText("Steps (");
  await expect(page.getByRole("main")).not.toContainText(CANARY);
  await axe(page);

  // AC22: an environment without a version URL says so.
  const second = await finished(page, api, real.id, { target: "values", environmentId: bare.id });
  await page.goto("/#/runs/" + second.id);
  await expect(page.getByRole("main").getByText(/^Finished · /)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Not exposed: the environment has no version URL.")).toBeVisible();

  // AC26: the stored steps beside the case's own, the extra one, and the version note once the case moved on.
  await open(page, project.id, "/#/cases?case=STP01");
  const drawer = page.getByRole("dialog", { name: "STP01" });
  await expect(drawer.getByText("Latest automated result")).toBeVisible();
  await expect(drawer.getByRole("img", { name: "Automated step 1 passed" })).toBeVisible();
  await expect(drawer.getByText("Extra steps in the test, not in the case:")).toBeVisible();
  await expect(drawer.getByRole("listitem").filter({ hasText: /2.s*Save/ })).toContainText("failed");
  await expect(drawer).not.toContainText("Steps recorded for v");
  await axe(page);
  await api.post(`/cases/${key.id}`, { title: "Saves the form, reworded" }, "patch");
  await open(page, project.id, "/#/cases?case=STP01");
  await expect(page.getByRole("dialog", { name: "STP01" }).getByText("Steps recorded for v1; the case is v2.")).toBeVisible();
});

test("AC44: a run made before this change says not recorded in every field and the page still works", async ({ page }) => {
  test.setTimeout(60_000);
  const api = await session(page);
  const project = await api.post("/projects", { name: "TB052 old runs" });
  const { token } = await api.post(`/projects/${project.id}/ingest-tokens`, { name: "CI" });
  const upload = await page.request.post("/api/v1/ingest?label=Before", {
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
    data: Buffer.from('<testsuite><testcase name="OLD01 works" time="1"/><testcase name="OLD02 breaks"><failure message="boom"/></testcase></testsuite>'),
  });
  expect(upload.status()).toBe(201);
  const old = await upload.json();
  expect((await api.get("/runs/" + old.id)).record).toBeNull();
  await open(page, project.id, "/#/runs/" + old.id);
  await page.getByRole("radio", { name: "Overview" }).click();
  await expect(page.getByRole("main").getByText("Not recorded").first()).toBeVisible();
  await page.getByRole("radio", { name: "Results" }).click();
  await expect(page.getByRole("row", { name: /OLD02/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /OLD02/ })).not.toContainText("Steps (");
  await axe(page);
});

test("AC8, AC6: a rerun of failed cases and Run this case on a production environment ask for the name, then go on", async ({ page }) => {
  test.setTimeout(240_000);
  const api = await session(page);
  const { project, environment, suite } = await seed(api, "TB052 production");
  const prod = await environment("prod-rerun", { production: true });
  const real = await suite("Prod suite", { environmentId: prod.id, targets: [{ id: "steps", label: "Steps", args: ["steps\\.check"] }] });
  await api.post(`/projects/${project.id}/cases`, { key: "STP01", title: "Saves the form", steps: [{ action: "Open the page", expected: "It opens" }, { action: "Save", expected: "Saved" }] });
  const first = await finished(page, api, real.id, { confirmProduction: prod.id, caseIds: ["STP01"], retries: 0 });
  expect(first.status).toBe("failed");
  await open(page, project.id, "/#/runs/" + first.id);

  // AC8: "Rerun failed" asks for the name; a wrong name keeps Start disabled; the right one starts the rerun.
  // The header and the Errors tab each hold one; the header button is first.
  await page.getByRole("button", { name: /^Rerun failed/ }).first().click();
  const title = "Rerun on production?";
  const go = confirmBox(page, title).getByRole("button", { name: "Rerun failed" });
  await expect(go).toBeDisabled();
  await typed(page, title).fill("prod-rerun-x");
  await expect(go).toBeDisabled();
  await typed(page, title).fill("prod-rerun");
  await go.click();
  await expect(page).not.toHaveURL(new RegExp(first.id), { timeout: 30_000 });
  await expect(page).toHaveURL(/#\/runs\/RUN-/);
  const rerunId = new URL(page.url()).hash.split("/").at(-1)!;
  expect(rerunId).not.toBe(first.id);
  expect((await api.get(`/runs/${rerunId}`)).rerunOf).toBe(first.id);
  await expect.poll(async () => (await api.get(`/runs/${rerunId}`)).status, { timeout: 120_000, message: "the rerun to end" }).toMatch(/^(passed|failed|error)$/);

  // AC6 on the case page: Run this case asks too.
  await open(page, project.id, "/#/cases?case=STP01");
  const drawer = page.getByRole("dialog", { name: "STP01" });
  await drawer.getByRole("button", { name: "Run this case" }).click();
  const caseTitle = "Run on production?";
  await expect(confirmBox(page, caseTitle).getByRole("button", { name: "Run this case" })).toBeDisabled();
  await typed(page, caseTitle).fill("prod-rerun");
  await confirmBox(page, caseTitle).getByRole("button", { name: "Run this case" }).click();
  await expect(drawer.getByText(/^Queued /)).toBeVisible();
  await expect.poll(async () => (await api.get(`/runs?projectId=${project.id}`)).total, { timeout: 30_000, message: "the third run" }).toBe(3);
  await expect.poll(async () => (await api.get(`/runs?projectId=${project.id}&status=queued`)).total + (await api.get(`/runs?projectId=${project.id}&status=running`)).total, { timeout: 150_000, message: "no run left to finish" }).toBe(0);
});
