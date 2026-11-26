import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller, setProject } from "./helpers";

// TB-067 slice d in a real browser (local mode): the no-tracker message and its link (58), a typed defect key (60), the Overview
// QC chip (63) and requirements line (67), and the Traceability sentence (68). The permission matrix of 58, 59 and 61 (a role
// with settings.manage but not integrations.manage gets no link) is proven in src/pages/tb067d-reports.test.tsx with a stubbed
// /me: a hosted server needs its own sign-in harness and adds nothing to a one-line permission test. Each test makes its own project.

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name: name + " " + Math.random().toString(36).slice(2, 7) })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, project: project.id };
}

interface Item {
  caseId: string;
  revision: number;
  defectKey: string | null;
  status: string;
}

async function seedCycle(call: Awaited<ReturnType<typeof start>>["call"], project: string, keys: string[]) {
  for (const key of keys) await call("POST", `/projects/${project}/cases`, { key, title: `Case ${key}`, status: "ready", steps: [{ action: `${key} act`, expected: `${key} ok` }] });
  const cycle = (await call("POST", `/projects/${project}/cycles`, { name: "Cycle " + keys.join(""), filter: {} })) as { id: string };
  const items = async () => ((await call("GET", `/cycles/${cycle.id}`)) as { items: Item[] }).items;
  return { cycle: cycle.id, items };
}

test("AC58: with no tracker D fails the step and shows the message; its link opens the project's Integrations tab", async ({ page }) => {
  const { call, project } = await start(page, "TB067d defect");
  const { cycle } = await seedCycle(call, project, ["DF-1"]);
  await page.goto("/#/manual/" + cycle);
  await expect(page.getByRole("region", { name: "Case DF-1" })).toBeVisible();
  await page.keyboard.press("d");
  await expect(page.getByRole("radiogroup", { name: "Status, step 1" }).getByRole("radio", { name: "F", exact: true })).toBeChecked();
  await expect(page.getByText("No issue tracker is set up for this project.")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The failed mark is unsaved, so leaving the runner asks first (the page's leave guard); a person accepts.
  page.once("dialog", (prompt) => void prompt.accept());
  await page.getByRole("link", { name: "Integrations tab" }).click();
  await expect(page).toHaveURL((url) => url.hash === `#/projects/${project}?tab=integrations`);
  await expect(page.getByRole("tab", { name: "Integrations" })).toHaveAttribute("aria-selected", "true");
});

test("AC60: with no tracker a typed DEMO-1 in Defect is saved with the result", async ({ page }) => {
  const { call, project } = await start(page, "TB067d typed");
  const { cycle, items } = await seedCycle(call, project, ["DT-1"]);
  await page.goto("/#/manual/" + cycle);
  await expect(page.getByRole("region", { name: "Case DT-1" })).toBeVisible();
  await page.keyboard.press("f");
  await page.getByRole("textbox", { name: "Defect", exact: true }).fill("DEMO-1");
  await page.getByRole("button", { name: /Save & next/ }).click();
  await expect.poll(async () => (await items())[0]!.defectKey, { message: "the item is saved with the typed defect key", timeout: 15_000 }).toBe("DEMO-1");
  expect((await items())[0]!.status).toBe("failed");
});

test("AC63: the Overview chip reads 'done · 1 failed' once every case of the cycle has a result and one failed", async ({ page }) => {
  const { call, project } = await start(page, "TB067d chip");
  const { cycle, items } = await seedCycle(call, project, ["CH-1", "CH-2"]);
  const [first, ...rest] = await items();
  for (const item of [first!, ...rest]) {
    const status = item === first ? "failed" : "passed";
    await call("POST", `/cycles/${cycle}/results`, { results: [{ caseId: item.caseId, status, note: "", defectKey: null, steps: [{ status, actual: "" }], revision: item.revision }] });
  }
  await page.goto("/#/overview");
  await expect(page.getByText("done · 1 failed")).toBeVisible();
});

test("AC67 AC68: the Overview line 'Requirements covered: 1 of 2' opens Traceability, whose sentence counts the unlinked saved case", async ({ page }) => {
  const { call, project } = await start(page, "TB067d trace");
  await call("POST", `/projects/${project}/requirements`, { key: "FR-1", title: "Covered" });
  await call("POST", `/projects/${project}/requirements`, { key: "FR-2", title: "Open" });
  await call("POST", `/projects/${project}/cases`, { key: "TR-1", title: "Linked", status: "ready", steps: [{ action: "a", expected: "b" }], requirementKeys: ["FR-1"] });
  await call("POST", `/projects/${project}/cases`, { key: "TR-2", title: "Loose", status: "ready", steps: [{ action: "a", expected: "b" }] });
  await page.goto("/#/overview");
  const line = page.getByRole("link", { name: "Requirements covered: 1 of 2" });
  await expect(line).toBeVisible();
  await line.click();
  await expect(page).toHaveURL(/#\/cases\?tab=traceability$/);
  await expect(page.getByText(/^2 requirements, 1 without a case\. 1 saved cases are not linked to a requirement\.$/)).toBeVisible();
});

test("AC67: with no requirement the Overview has no 'Requirements covered' line", async ({ page }) => {
  await start(page, "TB067d none");
  await page.goto("/#/overview");
  await expect(page.getByRole("heading", { name: "Needs attention" })).toBeVisible();
  await expect(page.getByText(/Requirements covered/)).toHaveCount(0);
});
