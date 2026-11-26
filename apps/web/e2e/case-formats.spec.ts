import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-050 slice b in a real browser (local mode): the Import page with the schema 2 files. Criteria 37, 38, 41-44 as a person sees
// them: the counts after an export is imported again, the error that names the case and the field (never a value), and the templates.
// Each test makes its own project.

const CSV_HEADERS = [
  "id", "module", "title", "category", "priority", "preconditions_json", "steps_json", "tags_json",
  "owner", "status", "requirement_keys_json", "risk_keys_json", "objective", "test_data_json", "postconditions_json",
  "execution_type", "estimate_minutes", "automation_json",
];
const csvOf = (rows: string[][]) => rows.map((row) => row.map((cell) => '"' + cell.replaceAll('"', '""') + '"').join(",")).join("\n") + "\n";
const step = { action: "Open the page", expected: "It loads" };

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, P: `/projects/${project.id}`, id: project.id };
}

const upload = async (page: Page, file: { name: string; buffer: Buffer }) => {
  await page.goto("/#/import");
  await expect(page.getByRole("heading", { level: 1, name: "Import cases", exact: true })).toBeVisible();
  await page.locator("input[type=file]").setInputFiles({ name: file.name, mimeType: "application/octet-stream", buffer: file.buffer });
};

test("AC37: a project's JSON, CSV and XLSX exports imported through the page report 0 new, 0 updated and all unchanged", async ({ page }) => {
  test.setTimeout(240_000);
  const { call, P } = await start(page, "Formats round trip");
  await call("POST", P + "/requirements", { key: "REQ-1", title: "Sign in" });
  await call("POST", P + "/cases", {
    key: "RT-01", title: "Everything", folder: "Auth", steps: [{ ...step, data: "locked.user" }, step], requirementKeys: ["REQ-1"], riskKeys: ["RISK-1"],
    objective: "=Prove it", testData: ["user: a"], postconditions: ["Clean"], executionType: "automated", estimateMinutes: 9, owner: "@QA",
    automation: { specFile: "e2e/rt.spec.ts", testTitle: "RT-01 works", commit: "abc1234" },
  });
  await call("POST", P + "/cases", { key: "RT-02", title: "Bare", folder: "Auth", steps: [step] });
  await call("POST", P + "/cases", { key: "RT-03", title: "No folder and no steps" });
  // The import runs in a sandboxed worker process whose first start is slow on a loaded machine (2.7 s alone, over 30 s in a gate):
  // start it with a first xlsx import, the format that stalled, so the measured one below finds it warm.
  const warm = await page.request.get(`/api/v1${P}/cases/export?format=xlsx`);
  expect(warm.status(), "warm-up export").toBe(200);
  await upload(page, { name: "warm.xlsx", buffer: await warm.body() });
  await expect(page.getByRole("status").filter({ hasText: "Imported warm.xlsx: 0 new, 0 updated, 3 unchanged" }), "the worker warm-up import").toBeVisible({ timeout: 90_000 });
  for (const format of ["json", "csv", "xlsx"]) {
    const exported = await page.request.get(`/api/v1${P}/cases/export?format=${format}`);
    expect(exported.status(), format).toBe(200);
    await upload(page, { name: "cases." + format, buffer: await exported.body() });
    await expect(page.getByRole("status").filter({ hasText: `Imported cases.${format}: 0 new, 0 updated, 3 unchanged` }), format).toBeVisible({ timeout: 90_000 });
  }
  expect(((await call("GET", `${P}/cases?search=RT-01`)) as Array<{ version: number; objective: string; owner: string }>)[0]).toMatchObject({ version: 1, objective: "=Prove it", owner: "@QA" });
  await axe(page);
});

test("AC38: an old JSON file (schemaVersion 1) and an old 8-column CSV are accepted and give the new fields their defaults", async ({ page }) => {
  test.setTimeout(90_000);
  const { call, P } = await start(page, "Formats old files");
  const json = { schemaVersion: 1, cases: [{ id: "OLD-01", module: "Auth", title: "Old", category: "functional", priority: "high", preconditions: [], steps: [step], tags: [] }] };
  await upload(page, { name: "old.json", buffer: Buffer.from(JSON.stringify(json)) });
  await expect(page.getByRole("status").filter({ hasText: "Imported old.json: 1 new, 0 updated, 0 unchanged" })).toBeVisible({ timeout: 30_000 });
  await upload(page, { name: "old.csv", buffer: Buffer.from(csvOf([CSV_HEADERS.slice(0, 8), ["OLD-02", "Auth", "Old two", "functional", "high", "[]", JSON.stringify([step]), "[]"]])) });
  await expect(page.getByRole("status").filter({ hasText: "Imported old.csv: 1 new, 0 updated, 0 unchanged" })).toBeVisible({ timeout: 30_000 });
  const cases = (await call("GET", P + "/cases")) as Array<{ key: string; objective: string; executionType: string; estimateMinutes: number | null; automation: unknown; testData: string[]; version: number }>;
  expect(cases.map((item) => item.key).sort()).toEqual(["OLD-01", "OLD-02"]);
  for (const item of cases) expect([item.objective, item.executionType, item.estimateMinutes, item.automation, item.testData, item.version]).toEqual(["", "manual", null, null, [], 1]);
});

test("AC41 AC43: a wrong header row and an automated case without a link are refused with a message that names the case and field, never a value", async ({ page }) => {
  test.setTimeout(90_000);
  const { call, P } = await start(page, "Formats errors");
  const canary = "canary-50b-objective-do-not-leak";
  const row = (cells: Record<string, string>) => CSV_HEADERS.map((name) => ({ id: "GOOD-01", module: "Auth", title: "Good", category: "functional", priority: "medium", preconditions_json: "[]", steps_json: JSON.stringify([step]), tags_json: "[]", requirement_keys_json: "[]", risk_keys_json: "[]", test_data_json: "[]", postconditions_json: "[]", execution_type: "manual", ...cells })[name as "id"] ?? "");

  await upload(page, { name: "wrong.csv", buffer: Buffer.from(csvOf([CSV_HEADERS.slice(0, 9), CSV_HEADERS.slice(0, 9).map(() => "x")])) });
  await expect(page.getByRole("alert").filter({ hasText: "wrong.csv" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("alert").filter({ hasText: "wrong.csv" })).not.toContainText("undefined");

  await upload(page, { name: "linkless.csv", buffer: Buffer.from(csvOf([CSV_HEADERS, row({}), row({ id: "LOGIN-01", execution_type: "automated", automation_json: "", objective: canary })])) });
  const alert = page.getByRole("alert").filter({ hasText: "linkless.csv" });
  await expect(alert).toBeVisible({ timeout: 30_000 });
  await expect(alert).toContainText("LOGIN-01");
  await expect(alert).toContainText(/automation link/i);
  await expect(alert).not.toContainText(canary);
  expect(await call("GET", P + "/cases"), "no case of the file was imported").toEqual([]);

  await upload(page, { name: "unknown-requirement.csv", buffer: Buffer.from(csvOf([CSV_HEADERS, row({ id: "LOGIN-02", requirement_keys_json: '["NOPE-1"]' })])) });
  const missing = page.getByRole("alert").filter({ hasText: "unknown-requirement.csv" });
  await expect(missing).toBeVisible({ timeout: 30_000 });
  await expect(missing).toContainText("LOGIN-02");
  await expect(missing).toContainText(/requirement/i);
  await axe(page);
});

test("AC44: the empty templates download with the v2 columns, and the XLSX template imports as a new case", async ({ page }) => {
  test.setTimeout(90_000);
  const { call, P } = await start(page, "Formats templates");
  await page.goto("/#/import");
  const text = async (label: string) => {
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: `Download empty ${label} template` }).click();
    const file = await download;
    return { name: file.suggestedFilename(), content: await readFile((await file.path())!) };
  };
  const json = await text("JSON");
  expect(json.name).toBe("test-bench-case-template.json");
  expect(JSON.parse(json.content.toString("utf8")).schemaVersion).toBe(2);
  const csv = await text("CSV");
  expect(csv.content.toString("utf8").split("\n")[0]).toBe(CSV_HEADERS.map((name) => '"' + name + '"').join(","));
  const xlsx = await text("XLSX");
  await upload(page, { name: "template.xlsx", buffer: xlsx.content });
  await expect(page.getByRole("status").filter({ hasText: "Imported template.xlsx: 1 new, 0 updated, 0 unchanged" })).toBeVisible({ timeout: 30_000 });
  const [sample] = (await call("GET", P + "/cases")) as Array<{ key: string; executionType: string; automation: { testTitle: string } | null; estimateMinutes: number | null }>;
  expect([sample!.key, sample!.executionType, sample!.automation?.testTitle, sample!.estimateMinutes]).toEqual(["LOGIN-01", "automated", "LOGIN-01 signs in", 5]);
});
