import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-061 slice a in a real browser (local mode): the Review tab of the case drawer. Criteria 21 and 24 as a person sees them, and the
// "a review changes nothing" half of 17. The rules, filters and roles are proven in packages/core and apps/server (tb061a-checks tests).
// Each test makes its own project and cases.

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, P: `/projects/${project.id}` };
}

const GOOD = {
  key: "REV-1",
  title: "Locked user cannot sign in",
  folder: "Auth",
  objective: "Prove that a locked user is refused at sign in.",
  preconditions: ["A registered user whose account is locked"],
  testData: ["user: locked.user"],
  postconditions: ["The account stays locked"],
  steps: [
    { action: "Open the sign-in page", expected: "The sign-in form shows a user field and a password field" },
    { action: "Enter the locked user name and submit", expected: 'The message "Account locked" shows' },
  ],
  requirementKeys: ["FR-1"],
};

async function openReview(page: Page, key: string) {
  await page.goto("/#/cases?case=" + key);
  const drawer = page.getByRole("dialog", { name: key });
  await expect(drawer).toBeVisible();
  await drawer.getByRole("tab", { name: "Review" }).click();
  return drawer;
}

test("AC21 AC24: a sound case reads Clear with its percentage; the five groups are headings; every row shows its outcome and severity as text", async ({ page }) => {
  const { call, P } = await start(page, "Review clear");
  await call("POST", P + "/requirements", { key: "FR-1", title: "Locked accounts" });
  await call("POST", P + "/cases", GOOD);
  const drawer = await openReview(page, "REV-1");
  await expect(drawer.getByText(/Clear/).first()).toContainText(/100\s*%/);
  for (const group of ["Structure", "Business", "Flow", "Coverage", "Automation"]) await expect(drawer.getByRole("heading", { name: new RegExp("^" + group, "i") })).toBeVisible();
  // The headings come in the catalogue's order.
  const names = await drawer.getByRole("heading").allTextContents();
  const positions = ["Structure", "Business", "Flow", "Coverage", "Automation"].map((group) => names.findIndex((text) => new RegExp("^" + group, "i").test(text)));
  expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  // Met, and not applicable (no flow, no requirement text, manual case) are words, not colours.
  await expect(drawer.getByText("Not applicable").first()).toBeVisible();
  await expect(drawer.getByText("no flow linked").first()).toBeVisible();
  await expect(drawer.getByText("not an automation case")).toBeVisible();
  await expect(drawer.getByText(/^Met$/).first()).toBeVisible();
  await expect(drawer.getByText(/blocker/i).first()).toBeVisible();
});

test("AC21: a weak case reads Blocked; not met and heuristic flags are named in words with their hints", async ({ page }) => {
  const { call, P } = await start(page, "Review weak");
  await call("POST", P + "/cases", {
    key: "REV-2",
    title: "Check login and logout",
    objective: "Check both ends of a session.", // an empty objective would make S1 not met before the heuristic runs
    steps: [{ action: "Open the page", expected: "The page loads" }, { action: "Save the form", expected: "Works correctly" }],
  });
  const drawer = await openReview(page, "REV-2");
  await expect(drawer.getByText(/Blocked/).first()).toBeVisible();
  await expect(drawer.getByText("no requirement or risk linked")).toBeVisible();
  await expect(drawer.getByText("preconditions and postconditions empty")).toBeVisible();
  await expect(drawer.getByText("no test data and no step data")).toBeVisible();
  await expect(drawer.getByText('title joins two objectives with "and"')).toBeVisible();
  await expect(drawer.getByText(/Flag \(heuristic\)/).first()).toBeVisible();
  await expect(drawer.getByText(/^Not met$/).first()).toBeVisible();
  await expect(drawer.getByText("steps 2: expected result is not observable")).toBeVisible();
});

test("AC21 AC18: a deprecated case shows 'Skipped: deprecated' and no checks", async ({ page }) => {
  const { call, P } = await start(page, "Review deprecated");
  await call("POST", P + "/cases", { ...GOOD, key: "REV-3", requirementKeys: [], status: "deprecated" });
  const drawer = await openReview(page, "REV-3");
  await expect(drawer.getByText(/Skipped: deprecated/i)).toBeVisible();
  await expect(drawer.getByText("Every step has an action and an expected result")).toHaveCount(0);
});

test("AC17: opening the Review tab changes nothing: version and updatedAt stay, no new version appears", async ({ page }) => {
  const { call, P } = await start(page, "Review readonly");
  await call("POST", P + "/requirements", { key: "FR-1", title: "Locked accounts" });
  await call("POST", P + "/cases", { ...GOOD, key: "REV-4" });
  const read = async () => ((await call("GET", P + "/cases")) as Array<{ key: string; version: number; updatedAt: string }>).find((item) => item.key === "REV-4")!;
  const before = await read();
  const drawer = await openReview(page, "REV-4");
  await expect(drawer.getByText(/Clear|Blocked/).first()).toBeVisible();
  const after = await read();
  expect([after.version, after.updatedAt]).toEqual([before.version, before.updatedAt]);
});

test("AC21: the tabs work from the keyboard, and the Review tab has no accessibility violations", async ({ page }) => {
  const { call, P } = await start(page, "Review keys");
  await call("POST", P + "/requirements", { key: "FR-1", title: "Locked accounts" });
  await call("POST", P + "/cases", { ...GOOD, key: "REV-5" });
  await page.goto("/#/cases?case=REV-5");
  const drawer = page.getByRole("dialog", { name: "REV-5" });
  await expect(drawer).toBeVisible();
  const details = drawer.getByRole("tab", { name: "Details" });
  await details.focus();
  await page.keyboard.press("ArrowRight");
  const review = drawer.getByRole("tab", { name: "Review" });
  await expect(review).toHaveAttribute("aria-selected", "true");
  await expect(drawer.getByText(/Clear|Blocked/).first()).toBeVisible();
  await axe(page);
  await page.keyboard.press("ArrowLeft");
  await expect(details).toHaveAttribute("aria-selected", "true");
});
