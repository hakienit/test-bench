import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject } from "./helpers";

// TB-058 slice b in a real browser (local mode): load a document, open Generate, see the notice, estimate, and start.
// There is no real Claude here, so a start answers `no-text-provider`; the pipeline itself is proven at the API in
// apps/server/src/tb058b-generation.test.ts with a fake Claude. Criteria 31, 32, 34 (provider), 43, 60, 61, 62.
// Each test makes its own project and document. TB-067a: with no verified Claude Code the page disables Start, so these
// tests answer the provider list with a verified one (the page cannot tell it from the real thing) and let the server
// refuse the start; the disabled state itself is in tb067a-ai.spec.ts.

const EMAIL = "jane.doe@corp-example.test";
const MD = `# Sign in\n\nThe user signs in with a password. Confirmation goes to ${EMAIL}.\n\n# Lockout\n\nThe account locks after five failed attempts.\n`;
const NOTICE = "The text of the selected requirements is sent to Claude through your own Claude subscription. Test Bench sends it nowhere else and stores it only in this installation's data folder.";

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, P: `/projects/${project.id}` };
}

/** Loads a Markdown document through the Documents page and returns its generate link target. */
async function loadDocument(page: Page, name: string) {
  await page.goto("/#/documents");
  await expect(page.getByRole("heading", { level: 1, name: "Requirement documents", exact: true })).toBeVisible();
  await page.getByLabel("Document to load", { exact: true }).setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(MD) });
  await expect(page.getByText("Preview: " + name)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByRole("status").filter({ hasText: `Loaded ${name}: 2 requirements created.` })).toBeVisible();
}

const generate = (page: Page) => page.getByRole("link", { name: "Generate cases", exact: true });
const notice = (page: Page) => page.getByRole("checkbox", { name: "I confirm the text goes to Claude" });
/** The native checkbox is hidden behind its label: click the label, read the state from the box. */
const tick = async (page: Page) => {
  await page.getByText("I confirm the text goes to Claude", { exact: true }).click();
  await expect(notice(page)).toBeChecked();
};
const startButton = (page: Page) => page.getByRole("button", { name: "Start generating" });

const VERIFIED_CLAUDE = { id: "claude-text", label: "Claude Code, no tools", agent: "claude", capability: "text", isolation: "tool", available: true, version: "2.1.0", verified: true, detail: "" };

async function openGenerate(page: Page, name: string) {
  await page.route("**/api/v1/agent/providers", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [VERIFIED_CLAUDE] }) : route.continue()));
  await loadDocument(page, name);
  await generate(page).click();
  await expect(page.getByRole("heading", { level: 1, name: "Generate cases" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /^SIGNIN/ }).or(page.getByRole("checkbox", { name: /Sign in/ })).first()).toBeVisible({ timeout: 30_000 });
}

test("AC61 AC62: the Generate screen shows the notice as the spec words it and every control is labelled and reachable by keyboard", async ({ page }) => {
  test.setTimeout(120_000);
  await start(page, "Generate notice");
  await openGenerate(page, "frd.md");
  await expect(page.getByText(NOTICE)).toBeVisible();
  for (const name of ["Equivalence partitioning", "Boundary values", "Decision table", "State transition", "Negative testing", "Security"]) await expect(page.getByRole("checkbox", { name })).toBeChecked();
  await expect(page.getByRole("switch", { name: /Redact emails/ })).toBeChecked();
  await expect(page.getByRole("textbox", { name: /Budget/ })).toHaveValue("2");
  await expect(page.getByRole("button", { name: "Estimate what will be sent" })).toBeVisible();
  await expect(notice(page)).not.toBeChecked();
  // Tab from the first technique reaches the notice and Start without a mouse.
  await page.getByRole("checkbox", { name: "Equivalence partitioning" }).focus();
  const reached: string[] = [];
  for (let step = 0; step < 40; step++) {
    await page.keyboard.press("Tab");
    reached.push((await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.closest("label")?.textContent ?? document.activeElement?.textContent ?? "")) as string);
    if (await startButton(page).evaluate((element) => element === document.activeElement)) break;
  }
  await expect(startButton(page)).toBeFocused();
  expect(reached.join("|")).toContain("I confirm the text goes to Claude");
  await axe(page);
});

test("AC31 AC43: the estimate shows characters, tokens as an estimate, calls and counts per kind, never the value, and starts no job", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, P } = await start(page, "Generate estimate");
  await openGenerate(page, "estimate.md");
  await page.getByRole("button", { name: "Choose all" }).click();
  await page.getByRole("button", { name: "Estimate what will be sent" }).click();
  await expect(page.getByText("Estimated tokens (estimate)")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Characters to send")).toBeVisible();
  await expect(page.getByText("Model calls")).toBeVisible();
  const replaced = page.getByText("Replaced before sending").locator("..");
  await expect(replaced).toContainText("Emails");
  expect(await page.locator("body").innerText(), "the redacted value is never shown").not.toContain(EMAIL);
  expect(await call("GET", P + "/jobs"), "an estimate starts no job").toEqual([]);
  // Redaction off for this generation is said on screen.
  await page.getByText(/Redact emails, phone/).click(); // the native switch sits behind its label
  await expect(page.getByRole("switch", { name: /Redact emails/ })).not.toBeChecked();
  await expect(page.getByText(/Redaction is off for this generation/)).toBeVisible();
  await page.getByRole("button", { name: "Estimate what will be sent" }).click();
  await expect(page.getByText("Redaction is off: nothing is replaced.")).toBeVisible();
});

test("AC32 AC34 AC60: Start needs the ticked notice; with it, and no verified Claude here, the screen says so in words and no job is made", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, P } = await start(page, "Generate start");
  await openGenerate(page, "start.md");
  await page.getByRole("button", { name: "Choose all" }).click();
  await startButton(page).click();
  await expect(page.getByRole("alert")).toContainText("Tick the box that says the text goes to Claude");
  await tick(page);
  await startButton(page).click();
  await expect(page.getByRole("alert")).toContainText("Claude Code is not verified yet. Verify it in the AI workbench, then start again.");
  expect(page.url()).toContain("generate");
  expect(await call("GET", P + "/jobs"), "a refused start leaves no job").toEqual([]);
  expect(await call("GET", P + "/cases"), "no case exists").toEqual([]);
});

test("AC28 AC29: with nothing chosen Start explains what to choose and asks nothing of the server", async ({ page }) => {
  test.setTimeout(120_000);
  const { call, P } = await start(page, "Generate empty choice");
  await openGenerate(page, "empty.md");
  await tick(page);
  await startButton(page).click();
  await expect(page.getByRole("alert")).toContainText("Choose 1 to 50 requirements.");
  expect(await call("GET", P + "/jobs")).toEqual([]);
});
