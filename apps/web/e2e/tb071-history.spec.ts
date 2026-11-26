import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller, setProject } from "./helpers";

// TB-071 (ADR 0055) in a real browser, local mode: CI uploads that name an environment show in Run history with an Environment
// column and can be filtered by it; deleting the environment keeps the name on its runs and the filter by its id. The rules
// are proven at the API in apps/server/src/tb071-environment.test.ts; this proves the screen and the server work together.

const JUNIT = '<testsuite><testcase name="E01 sign in" time="1"/></testsuite>';

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page);
  const project = (await call("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  const P = `/projects/${project.id}`;
  const staging = (await call("POST", P + "/environments", { name: "Staging", baseUrl: "https://staging.example.test" })) as { id: string };
  await call("POST", P + "/environments", { name: "Production", baseUrl: "https://shop.example.test", production: true });
  const { token } = (await call("POST", P + "/ingest-tokens", { name: "CI" })) as { token: string };
  const upload = async (label: string, environment?: string) => {
    const query = `?label=${encodeURIComponent(label)}${environment ? "&environment=" + environment : ""}`;
    const reply = await fetch(`${origin}/api/v1/ingest${query}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: JUNIT });
    expect(reply.status, await reply.clone().text()).toBe(201);
  };
  return { call, staging, upload };
}

/** The Environment cell of the run with this label. */
const environmentCell = async (page: Page, label: string) => {
  const table = page.getByRole("table", { name: "Finished runs" });
  const column = (await table.getByRole("columnheader").allInnerTexts()).indexOf("Environment");
  expect(column, "the Environment column").toBeGreaterThan(-1);
  return table.getByRole("row").filter({ hasText: label }).getByRole("cell").nth(column);
};

/** The filter's trigger; the help tip beside its label is a second button, "Help: Environment". */
const filter = (page: Page) => page.getByRole("button", { name: /Environment/ }).and(page.locator('[aria-haspopup="listbox"]'));

test("TB-071: runs show their environment, filter by it, and keep its name after the environment is deleted", async ({ page }) => {
  const label = (what: string) => `TB071 ${what} ${Date.now()}`;
  const { call, staging, upload } = await start(page, "Env history " + Date.now());
  const onStaging = label("staging");
  const onProduction = label("production");
  const plain = label("plain");
  await upload(onStaging, "Staging");
  await upload(onProduction, "Production");
  await upload(plain);
  await page.reload();
  await page.goto("/#/history");
  const table = page.getByRole("table", { name: "Finished runs" });
  await expect(table.getByRole("row").filter({ hasText: plain })).toBeVisible();

  // The column: the environment's name, a dash when the run had none.
  await expect(await environmentCell(page, onStaging)).toHaveText("Staging");
  await expect(await environmentCell(page, onProduction)).toHaveText("Production");
  await expect(await environmentCell(page, plain)).toHaveText("—");

  // The filter: one environment, then runs that never had one.
  await filter(page).click();
  await page.getByRole("option", { name: "Staging", exact: true }).click();
  await expect(table.getByRole("row").filter({ hasText: onStaging })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: onProduction })).toHaveCount(0);
  await expect(table.getByRole("row").filter({ hasText: plain })).toHaveCount(0);
  await filter(page).click();
  await page.getByRole("option", { name: "No environment", exact: true }).click();
  await expect(table.getByRole("row").filter({ hasText: plain })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: onStaging })).toHaveCount(0);

  // Delete Staging: its run keeps the name, and its id still finds it. It is not "No environment".
  await call("DELETE", `/environments/${staging.id}`);
  await page.goto("/#/history");
  await page.reload();
  await expect(table.getByRole("row").filter({ hasText: onStaging })).toBeVisible();
  await expect(await environmentCell(page, onStaging)).toHaveText("Staging");
  await page.goto(`/#/history?environment=${staging.id}`);
  await page.reload();
  await expect(table.getByRole("row").filter({ hasText: onStaging })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: onProduction })).toHaveCount(0);
  await page.goto("/#/history?environment=none");
  await page.reload();
  await expect(table.getByRole("row").filter({ hasText: plain })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: onStaging })).toHaveCount(0);
});
