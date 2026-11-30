import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe } from "./helpers";

// TB-061 slice b in a real browser (local mode): the Flows pages, the Review tab's mapping dialog and the flow checks it changes.
// Criteria 43 and 45 as a person sees them, the plain-text rule for flow text, and the whole path: create a flow in the editor, map a
// case's steps from the Review tab, see F2 "Met" without reload, delete the flow and see "No flow linked". The rules, roles and
// refusals are proven in packages/core and apps/server (tb061b-flows tests).
// Every test makes its own project, with a decoy project that sorts first and owns a flow of its own: a page that showed the first
// project would show "Decoy flow". The project is written to localStorage before a reload, as the app reads it at start.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const unique = () => Math.random().toString(36).slice(2, 7);
const MARKUP = "<script>alert(1)</script>";

async function api(page: Page, method: "GET" | "POST" | "PUT" | "DELETE", path: string, data?: unknown): Promise<Json> {
  const origin = new URL(page.url()).origin;
  const reply = await page.request.fetch("/api/v1" + path, { method, data, headers: { Origin: origin } });
  expect(reply.status(), method + " " + path + " " + (await reply.text())).toBeLessThan(300);
  return reply.status() === 204 ? null : reply.json();
}

const STATES = [{ name: "Start", initial: true }, { name: "Locked" }];
const flowBody = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  states: STATES,
  transitions: [
    { from: "Start", action: "Lock the account", to: "Locked", kind: "main", guard: "three failed sign-ins", anchor: "§3.2.1" },
    { from: "Locked", action: "Unlock the account", to: "Start", kind: "negative", guard: "", anchor: "§3.4" },
  ],
  ...extra,
});

interface World {
  project: string;
  decoy: string;
}
/** A decoy project that sorts first (with a flow of its own) and the test's project. */
async function world(page: Page, label: string): Promise<World> {
  await page.goto("/?token=" + TOKEN);
  const decoy = await api(page, "POST", "/projects", { name: `AAA decoy ${label} ${unique()}` });
  await api(page, "POST", `/projects/${decoy.id}/flows`, flowBody("Decoy flow"));
  const project = await api(page, "POST", "/projects", { name: `${label} ${unique()}` });
  return { project: project.id, decoy: decoy.id };
}

/** The page on `hash` for the chosen project: the key is written, then the page reloads and reads it. */
async function openAs(page: Page, w: World, hash: string) {
  await page.goto("/?token=" + TOKEN);
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), w.project);
  await page.goto("/#/" + hash);
  await page.reload();
}

const caseBody = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  title: "Locked user cannot sign in " + key,
  objective: "Prove that a locked user is refused.",
  preconditions: ["A registered user"],
  testData: ["user: locked.user"],
  postconditions: ["The account is Locked"],
  steps: [
    { action: "Fail the sign-in three times", expected: "The sign-in is refused" },
    { action: "Open the account page", expected: "The page shows the lock notice" },
  ],
  ...extra,
});

/** Fails the test when the page raises a JavaScript dialog: injected markup would have run. */
function noScripts(page: Page) {
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  return () => expect(dialogs).toEqual([]);
}

const row = (drawer: ReturnType<Page["locator"]>, title: string) => drawer.getByRole("listitem").filter({ hasText: title });

test("AC45: the flow page shows the states and a transition table with the source anchor column, for this project's flow only", async ({ page }) => {
  const w = await world(page, "Flow page");
  const flow = await api(page, "POST", `/projects/${w.project}/flows`, flowBody("Lockout flow"));
  await openAs(page, w, "flows/" + flow.id);
  await expect(page.getByRole("heading", { name: "Lockout flow" })).toBeVisible();
  // Local mode edits in place: the states are fields in the States table, the initial one is the checked radio.
  const states = page.getByRole("table", { name: "States" });
  await expect(states.getByRole("textbox", { name: "State name, row 2" })).toHaveValue("Locked");
  await expect(states.getByRole("textbox", { name: "State name, row 1" })).toHaveValue("Start");
  await expect(states.getByRole("radio", { name: "Initial state: Start" })).toBeChecked();
  await expect(states.getByRole("radio", { name: "Initial state: Locked" })).not.toBeChecked();
  const transitions = page.getByRole("table", { name: "Transitions" });
  const headers = await transitions.getByRole("columnheader").allTextContents();
  for (const name of ["From", "Action", "To", "Kind", "Guard", "Anchor", "Coverage"]) expect(headers.some((text) => text.startsWith(name)), name + " column").toBe(true);
  // The anchor of each transition sits in the Anchor column of its own row.
  const anchor = headers.findIndex((text) => text.startsWith("Anchor"));
  const first = transitions.getByRole("row").nth(1);
  await expect(first.getByRole("textbox", { name: "Action, transition 1" })).toHaveValue("Lock the account");
  await expect(first.getByRole("cell").nth(anchor).getByRole("textbox")).toHaveValue("§3.2.1");
  await expect(transitions.getByRole("row").nth(2).getByRole("cell").nth(anchor).getByRole("textbox")).toHaveValue("§3.4");
  await expect(first.getByRole("cell").nth(headers.findIndex((text) => text.startsWith("Coverage")))).toContainText("Not covered");
  await axe(page);
  // The list shows this project's flow and not the decoy's.
  await page.goto("/#/flows");
  const list = page.getByRole("grid", { name: "Flows" });
  await expect(list.getByRole("row").filter({ hasText: "Lockout flow" })).toBeVisible();
  await expect(page.getByText("Decoy flow")).toHaveCount(0);
});

test("AC25 AC26 AC43: create a flow in the editor, map a case's steps from the Review tab, see F2 Met without a reload, coverage on the flow page, delete the flow and see 'No flow linked'", async ({ page }) => {
  const w = await world(page, "Whole path");
  const gone = noScripts(page);
  await api(page, "POST", `/projects/${w.project}/requirements`, { key: "FR-1", title: "Lockout" });
  await openAs(page, w, "flows/new");

  // The editor: name, two states, two transitions, the anchor typed into its own cell.
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Lockout flow");
  await page.getByRole("textbox", { name: "State name, row 1" }).fill("Start");
  await page.getByRole("button", { name: "Add state" }).click();
  await page.getByRole("textbox", { name: "State name, row 2" }).fill("Locked");
  const pick = async (label: RegExp, option: string) => {
    await page.getByRole("button", { name: label }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  await page.getByRole("button", { name: "Add transition" }).click();
  await page.getByRole("textbox", { name: "Action, transition 1" }).fill("Lock the account");
  await pick(/From state, transition 1/, "Start");
  await pick(/To state, transition 1/, "Locked");
  await page.getByRole("textbox", { name: "Guard, transition 1" }).fill("three failed sign-ins");
  await page.getByRole("textbox", { name: "Anchor, transition 1" }).fill("§3.2.1");
  await page.getByRole("button", { name: "Add transition" }).click();
  await page.getByRole("textbox", { name: "Action, transition 2" }).fill("Unlock the account");
  await pick(/From state, transition 2/, "Locked");
  await pick(/To state, transition 2/, "Start");
  await pick(/Kind, transition 2/, "Negative");
  // React Aria's checkbox input sits under its visible box: the label is what a person clicks.
  const requirements = page.getByRole("group", { name: "Requirements of this flow" });
  await requirements.getByText("FR-1: Lockout").click();
  await expect(requirements.getByRole("checkbox", { name: /FR-1/ })).toBeChecked();
  await page.getByRole("button", { name: "Create flow" }).click();

  // The page of the new flow opens; it reads back what was typed, with nothing covered yet.
  await expect(page.getByRole("heading", { name: "Lockout flow" })).toBeVisible();
  await expect(page).toHaveURL(/#\/flows\/[0-9a-f-]{36}$/);
  const flows = (await api(page, "GET", `/projects/${w.project}/flows`)) as Json[];
  expect(flows.map((item) => [item.name, item.states, item.transitions, item.requirementKeys])).toEqual([["Lockout flow", 2, 2, ["FR-1"]]]);
  const flow = await api(page, "GET", `/flows/${flows[0]!.id}`);
  expect(flow.transitions.map((item: Json) => [item.action, item.kind, item.guard, item.anchor])).toEqual([
    ["Lock the account", "main", "three failed sign-ins", "§3.2.1"],
    ["Unlock the account", "negative", "", ""],
  ]);
  await expect(page.getByText("0 of 2 transitions covered")).toBeVisible();

  // A case with two steps: opening the Review tab says "No flow linked"; the mapping is made in its dialog.
  const made = await api(page, "POST", `/projects/${w.project}/cases`, caseBody("MAP-1"));
  const retired = await api(page, "POST", `/projects/${w.project}/cases`, caseBody("MAP-2", { status: "deprecated" }));
  await page.goto("/#/cases?case=MAP-1");
  const drawer = page.getByRole("dialog", { name: "MAP-1" });
  await expect(drawer).toBeVisible();
  await drawer.getByRole("tab", { name: "Review" }).click();
  await expect(drawer.getByText("No flow linked", { exact: true })).toBeVisible();
  await expect(row(drawer, "Mapped steps follow the flow in order")).toContainText("Not applicable");
  const version = (await api(page, "GET", `/projects/${w.project}/cases`)).find((item: Json) => item.key === "MAP-1").version;
  await drawer.getByRole("button", { name: "Map steps to a flow" }).click();
  const dialog = page.getByRole("dialog", { name: "Map steps to a flow" });
  await dialog.getByRole("button", { name: /Choose a flow/ }).click();
  await page.getByRole("option", { name: "Lockout flow", exact: true }).click();
  await dialog.getByRole("button", { name: /Step 1: Fail the sign-in three times/ }).click();
  await page.getByRole("option", { name: "Start -> Lock the account -> Locked (main)", exact: true }).click();
  await dialog.getByRole("button", { name: "Save mapping" }).click();
  await expect(dialog).toHaveCount(0);
  // Without a reload: the checks of the same case version now read the mapping.
  await expect(drawer.getByText(/^Flow: Lockout flow/)).toBeVisible();
  await expect(row(drawer, "Mapped steps follow the flow in order")).toContainText("Met");
  await expect(row(drawer, "Start is reachable")).toContainText("Met");
  await expect(row(drawer, "End state matches the postconditions")).toContainText("Met");
  await expect(row(drawer, "Case is linked to a flow and its mapping is current")).toContainText("Met");
  // A mapping is not a case edit: the version did not move.
  expect((await api(page, "GET", `/projects/${w.project}/cases`)).find((item: Json) => item.key === "MAP-1").version).toBe(version);

  // The deprecated case maps the negative transition, which stays "not covered"; the live case covers the first one.
  await api(page, "PUT", `/cases/${retired.id}/flow-link`, { flowId: flow.id, steps: [{ step: 1, transitionId: flow.transitions[1].id }], version: retired.version });
  await page.goto("/#/flows/" + flow.id);
  await expect(page.getByText("1 of 2 transitions covered", { exact: true })).toBeVisible();
  await expect(page.getByText("Negative: 0 of 1 transitions covered")).toBeVisible();
  await expect(page.getByText("Main: 1 of 1 transitions covered")).toBeVisible();
  await expect(page.getByText("Covered by MAP-1", { exact: true })).toBeVisible();
  await expect(page.getByText("Not covered", { exact: true })).toBeVisible();

  // Delete the flow: asked first; then the list is empty for this project and the case reads "No flow linked".
  await page.getByRole("button", { name: "Delete flow" }).click();
  const confirm = page.getByRole("dialog", { name: /^Delete Lockout flow\?/ });
  await expect(confirm.getByText("Case mappings to this flow are removed. Cases do not change.")).toBeVisible();
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("No flows yet")).toBeVisible();
  await expect(page).toHaveURL(/#\/flows$/);
  expect(((await api(page, "GET", `/cases/${made.id}/flow-link`)) as Json).link).toBeNull();
  await page.goto("/#/cases?case=MAP-1");
  const again = page.getByRole("dialog", { name: "MAP-1" });
  await again.getByRole("tab", { name: "Review" }).click();
  await expect(again.getByText("No flow linked", { exact: true })).toBeVisible();
  await expect(row(again, "Mapped steps follow the flow in order")).toContainText("Not applicable");
  // The decoy project's flow was not touched.
  expect(((await api(page, "GET", `/projects/${w.decoy}/flows`)) as Json[]).map((item) => item.name)).toEqual(["Decoy flow"]);
  gone();
});

test("AC25: flow text is plain text: markup in a state name shows literally in the flow page, the list, the editor and the mapping dialog; nothing runs", async ({ page }) => {
  const w = await world(page, "Plain text");
  const gone = noScripts(page);
  const flow = await api(page, "POST", `/projects/${w.project}/flows`, {
    name: "Markup flow " + MARKUP,
    states: [{ name: "Start", initial: true }, { name: MARKUP }],
    transitions: [{ from: "Start", action: "Go on " + MARKUP, to: MARKUP, kind: "main", guard: MARKUP, anchor: "<b>x</b>" }],
  });
  await api(page, "POST", `/projects/${w.project}/cases`, caseBody("TXT-1"));
  await openAs(page, w, "flows");
  await expect(page.getByRole("grid", { name: "Flows" }).getByRole("row").filter({ hasText: "Markup flow" })).toContainText(MARKUP);
  await page.goto("/#/flows/" + flow.id);
  await expect(page.getByRole("heading", { name: "Markup flow " + MARKUP })).toBeVisible();
  // The editor holds the markup as a value, not as a node.
  await expect(page.getByRole("textbox", { name: "State name, row 2" })).toHaveValue(MARKUP);
  await expect(page.getByRole("textbox", { name: "Guard, transition 1" })).toHaveValue(MARKUP);
  await expect(page.locator("script", { hasText: "alert(1)" })).toHaveCount(0);
  await expect(page.locator("b", { hasText: "x" })).toHaveCount(0);
  // The mapping dialog lists the transition as text.
  await page.goto("/#/cases?case=TXT-1");
  const drawer = page.getByRole("dialog", { name: "TXT-1" });
  await drawer.getByRole("tab", { name: "Review" }).click();
  await drawer.getByRole("button", { name: "Map steps to a flow" }).click();
  const dialog = page.getByRole("dialog", { name: "Map steps to a flow" });
  await dialog.getByRole("button", { name: /Choose a flow/ }).click();
  await page.getByRole("option", { name: "Markup flow " + MARKUP, exact: true }).click();
  await dialog.getByRole("button", { name: /Step 1: Fail the sign-in three times/ }).click();
  await expect(page.getByRole("option", { name: `Start -> Go on ${MARKUP} -> ${MARKUP} (main)`, exact: true })).toBeVisible();
  await expect(page.locator("script", { hasText: "alert(1)" })).toHaveCount(0);
  gone();
});
