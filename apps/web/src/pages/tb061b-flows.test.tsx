import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { readLocation } from "../router";
import { crumbs, navGroups } from "../shell/nav";
import type { TestCase } from "../api-testing";
import { CasesPage } from "./cases";
import { FlowsPage } from "./flows";

// TB-061 slice b, web criteria 25-31, 32, 43, 45 and 47 as the person sees them: the Flows page (list, read, edit), the sidebar
// item, and the Review tab of the case drawer with its mapping dialog. Words are spelled out from the tasks file, not imported.

const P = "11111111-1111-4111-8111-111111111111";
const F = "44444444-4444-4444-8444-444444444444";
const T1 = "55555555-5555-4555-8555-555555555551";
const T2 = "55555555-5555-4555-8555-555555555552";
const T3 = "55555555-5555-4555-8555-555555555553";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body?: unknown) => (body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const account = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const VIEWER = { mode: "hosted", user: account, projects: { [P]: [] }, permissions: [] };
const WRITER = { mode: "hosted", user: account, projects: { [P]: ["cases.write"] }, permissions: [] };
const MARKUP = "<script>alert(1)</script>";

const FLOW = {
  id: F,
  projectId: P,
  name: "Checkout",
  requirementKeys: ["FR-1"],
  states: [
    { name: "Cart", initial: true },
    { name: "Paid", initial: false },
    { name: MARKUP, initial: false },
  ],
  transitions: [
    { id: T1, from: "Cart", action: "Pay by card", to: "Paid", kind: "main", guard: "stock > 0", anchor: "§4.1.2" },
    { id: T2, from: "Paid", action: "Refund the order", to: "Cart", kind: "alternative", guard: "", anchor: "" },
    { id: T3, from: "Cart", action: "Pay with an expired card", to: MARKUP, kind: "negative", guard: "", anchor: "§4.2" },
  ],
  revision: 7,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T09:00:00Z",
};
const COVERAGE = {
  transitions: [
    { id: T1, cases: ["TC-1", "TC-2"] },
    { id: T2, cases: ["TC-3"] },
    { id: T3, cases: [] },
  ],
  summary: { main: { covered: 1, total: 1 }, alternative: { covered: 1, total: 1 }, negative: { covered: 0, total: 1 }, all: { covered: 2, total: 3 } },
};

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** Answers /me, /projects and the requirements; `answer` serves the rest (undefined falls through to an empty list). */
function stub(answer: (call: Call) => Response | undefined, me: unknown = { mode: "local", user: null, projects: null, permissions: [] }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const call = { method: init?.method ?? "GET", path: parsed.pathname.replace("/api/v1", "") + parsed.search, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      if (call.path === "/me") return reply(200, me);
      if (call.path === "/projects") return reply(200, [PROJECT]);
      if (call.path === `/projects/${P}/requirements`) return reply(200, [{ id: "r1", key: "FR-1", title: "Checkout", url: null, documentId: null, source: "", anchor: "", textLength: 0, documentVersion: null, removedAt: null }]);
      return answer(call) ?? reply(200, []);
    }),
  );
  return calls;
}
const detail = (call: Call) => (call.method === "GET" && call.path === `/flows/${F}` ? reply(200, { ...FLOW, coverage: COVERAGE }) : undefined);
const mountPage = (id?: string) =>
  render(
    <MeProvider>
      <ProjectProvider>
        <FlowsPage id={id} />
      </ProjectProvider>
    </MeProvider>,
  );
const at = (hash: string) => {
  location.hash = hash;
  return readLocation();
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("sidebar and breadcrumb", () => {
  it("AC45, AC47: Flows is a Library item after Requirement documents, marked internal (hosted external accounts do not see it), and it marks its own pages", () => {
    const library = navGroups(undefined).find((group) => group.label === "Library")!;
    const labels = library.items.map((item) => item.label);
    expect(labels.indexOf("Flows")).toBe(labels.indexOf("Requirement documents") + 1);
    const item = library.items.find((entry) => entry.label === "Flows")!;
    expect([item.to, item.internal]).toEqual(["#/flows", true]);
    for (const hash of ["#/flows", `#/flows/${F}`, "#/flows/new"]) expect(navGroups(undefined).flatMap((group) => group.items).filter((entry) => entry.current(at(hash))).map((entry) => entry.label)).toEqual(["Flows"]);
    expect(crumbs(at("#/flows"))).toEqual(["Library", "Flows"]);
    expect(crumbs(at(`#/flows/${F}`))).toEqual(["Library", "Flows", "Flow"]);
  });
});

describe("AC45: the flow page shows the states and a transition table with the source anchor", () => {
  it("reads as two tables: the states with the initial one named, the transitions with From, Action, To, Kind, Guard, Anchor and Coverage columns", async () => {
    stub(detail, VIEWER);
    mountPage(F);
    const transitions = await screen.findByRole("table", { name: "Transitions" });
    const headers = within(transitions).getAllByRole("columnheader").map((header) => header.textContent ?? "");
    const column = (name: string) => headers.findIndex((text) => text.startsWith(name));
    for (const name of ["From", "Action", "To", "Kind", "Guard", "Anchor", "Coverage"]) expect(column(name), name + " column").toBeGreaterThanOrEqual(0);
    const body = within(transitions).getAllByRole("row").slice(1);
    expect(body).toHaveLength(3);
    const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map((cell) => cell.textContent ?? "");
    const first = cells(body[0]!);
    expect([first[column("From")], first[column("Action")], first[column("To")], first[column("Kind")], first[column("Guard")], first[column("Anchor")]]).toEqual(["Cart", "Pay by card", "Paid", "Main", "stock > 0", "§4.1.2"]);
    expect(cells(body[2]!)[column("Anchor")]).toBe("§4.2");
    const states = screen.getByRole("table", { name: "States" });
    const stateRows = within(states).getAllByRole("row").slice(1).map((row) => cells(row).join("|"));
    expect(stateRows).toEqual(["Initial|Cart", "|Paid", "|" + MARKUP]);
    expect(screen.queryByRole("img")).toBeNull();
    expect(document.querySelector("svg[role=img], canvas")).toBeNull();
  });
});

describe("AC43: coverage on the flow page", () => {
  it("each transition says 'Covered by <keys>' or 'Not covered' as text; the summary reads 'X of Y transitions covered' overall and by kind", async () => {
    stub(detail, VIEWER);
    mountPage(F);
    expect(await screen.findByText("2 of 3 transitions covered")).toBeTruthy();
    expect(screen.getByText("Main: 1 of 1 transitions covered")).toBeTruthy();
    expect(screen.getByText("Alternative: 1 of 1 transitions covered")).toBeTruthy();
    expect(screen.getByText("Negative: 0 of 1 transitions covered")).toBeTruthy();
    const rows = within(screen.getByRole("table", { name: "Transitions" })).getAllByRole("row").slice(1);
    expect(within(rows[0]!).getByText("Covered by TC-1, TC-2")).toBeTruthy();
    expect(within(rows[1]!).getByText("Covered by TC-3")).toBeTruthy();
    expect(within(rows[2]!).getByText("Not covered")).toBeTruthy();
  });
});

describe("AC27-AC31: a refused save is shown at the named field, in plain words, and keeps what was typed", () => {
  const cases: Array<[string, string, string, RegExp]> = [
    ["required", "name", "name", /Required\./],
    ["initial-state", "states", "states", /initial/i],
    ["duplicate", "states", "states", /same name|duplicate/i],
    ["too-many", "states", "states", /50/],
    ["unknown-state", "transitions", "transitions", /state/i],
    ["too-many", "transitions", "transitions", /200/],
    ["unknown-requirement", "requirementKeys", "requirements", /requirement/i],
    ["too-many", "flows", "form", /100/],
  ];
  // One mount: the server's answers are a queue, one per Save; a new Save clears the earlier message, so each answer is read on its own.
  it("each refusal is shown at its field in plain words and the typed name stays", async () => {
    const answers = cases.map(([code, field]) => reply(400, { error: code, field }));
    stub((call) => (call.method === "PUT" ? answers.shift() : detail(call)));
    mountPage(F);
    const name = await screen.findByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "Checkout plus" } });
    const states = screen.getByRole("table", { name: "States" });
    const transitions = screen.getByRole("table", { name: "Transitions" });
    for (const [code, field, where, words] of cases) {
      const label = `${code} on ${field}`;
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      // The name's message is the field's own text; every other message is the page's single alert (headings and labels also name states and requirements).
      const shown = where === "name" ? await screen.findByText(words) : await waitFor(() => {
        const alert = screen.getByRole("alert");
        expect(alert.textContent, label).toMatch(words);
        return alert;
      });
      expect(shown.textContent, label).not.toBe(code);
      expect(shown.textContent, label).not.toContain("invalid");
      if (where === "name") expect(name.getAttribute("aria-invalid"), label).toBe("true");
      else {
        // The message sits in the panel of its field: the smallest ancestor holding it and its table holds the other table not at all.
        const table = where === "states" ? states : where === "transitions" ? transitions : null;
        if (table) {
          let node: HTMLElement | null = shown;
          while (node && !node.contains(table)) node = node.parentElement;
          expect(node?.contains(where === "states" ? transitions : states), `${label} is shown in the ${where} panel`).toBe(false);
        } else if (where === "requirements") expect(shown.closest("fieldset")?.textContent, label).toContain("Requirements");
      }
      expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value, label).toBe("Checkout plus");
      // The save button is usable again before the next one.
      await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled, label).toBe(false));
    }
  });
});

describe("AC32: two members editing the same flow", () => {
  it("a 409 says someone else saved and keeps the form; Reload shows their version and the new revision", async () => {
    let theirs = false;
    const calls = stub((call) => {
      if (call.method === "PUT") return reply(409, { error: "flow-changed" });
      if (call.method === "GET" && call.path === `/flows/${F}`) return reply(200, theirs ? { ...FLOW, name: "Checkout by Sam", revision: 8, coverage: COVERAGE } : { ...FLOW, coverage: COVERAGE });
      return undefined;
    });
    mountPage(F);
    const user = userEvent.setup({ delay: null });
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.type(name, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Someone else saved this flow\. Reload to see their version\./)).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Checkout!");
    expect(calls.filter((call) => call.method === "PUT")[0]!.body).toMatchObject({ revision: 7, name: "Checkout!" });
    theirs = true;
    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Checkout by Sam"));
    expect(screen.getByText(/Revision 8/)).toBeTruthy();
    expect(screen.queryByText(/Someone else saved this flow/)).toBeNull();
  });
});

describe("AC47: who sees what on the Flows pages", () => {
  it("a Viewer sees the list without New flow, and #/flows/new says the role does not allow it and shows no form", async () => {
    stub((call) => (call.path === `/projects/${P}/flows` ? reply(200, [{ id: F, name: "Checkout", requirementKeys: [], states: 3, transitions: 3, revision: 7, updatedAt: "2026-01-02T09:00:00Z" }]) : undefined), VIEWER);
    mountPage();
    expect(await screen.findByRole("link", { name: "Checkout" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New flow" })).toBeNull();
    cleanup();
    mountPage("new");
    expect((await screen.findByRole("alert")).textContent).toContain("Your role does not allow this.");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create flow" })).toBeNull();
  });

  it("a Viewer reads the flow as text: no field, no Save, no Delete, no Add buttons; markup shows literally", async () => {
    stub(detail, VIEWER);
    mountPage(F);
    expect((await screen.findAllByText(MARKUP)).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    for (const name of ["Delete flow", "Add state", "Add transition"]) expect(screen.queryByRole("button", { name }), name).toBeNull();
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(document.querySelector("script")).toBeNull();
  });

  it("a member with cases.write edits: fields, Save and Delete flow are there, and markup in a state name stays a value", async () => {
    stub(detail, WRITER);
    mountPage(F);
    const state = await screen.findByRole("textbox", { name: "State name, row 3" });
    expect((state as HTMLInputElement).value).toBe(MARKUP);
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete flow" })).toBeTruthy();
    expect(document.querySelector("script")).toBeNull();
  });

  it("a flow that is gone (404) says so in an alert instead of an empty form", async () => {
    stub((call) => (call.path === `/flows/${F}` ? reply(404, { error: "not-found" }) : undefined), WRITER);
    mountPage(F);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
});

// ---------------------------------------------------------------- the case drawer

const CASE: TestCase = {
  id: "c1",
  projectId: P,
  key: "PAY-01",
  title: "Expired card is refused",
  folder: "Pay",
  category: "functional",
  priority: "high",
  owner: "",
  preconditions: ["A cart with one item"],
  steps: [
    { number: 1, action: "Open the cart", expected: "The cart shows", data: "" },
    { number: 2, action: "Pay with an expired card", expected: "The payment is refused", data: "" },
  ],
  tags: [],
  status: "ready",
  source: "manual",
  version: 3,
  requirementKeys: ["FR-1"],
  objective: "Prove that an expired card is refused.",
  testData: ["card: expired"],
  postconditions: ["The cart is unchanged"],
  riskKeys: [],
  executionType: "manual",
  estimateMinutes: null,
  automation: null,
  updatedAt: "2026-01-02T00:00:00Z",
  updatedBy: "",
};
const checksBody = (flow: unknown) => ({
  caseId: "c1", key: "PAY-01", title: CASE.title, folder: "Pay", status: "ready", version: 3, executionType: "manual", skipped: null,
  score: 100, verdict: "Clear", groupScores: { structure: 100, business: 100, flow: null, coverage: 100, automation: null },
  counts: { met: 5, notMet: 0, flag: 0, notApplicable: 4 }, checks: [], flow,
});
const LINK = { flowId: F, flowName: "Checkout", forVersion: 3, steps: [{ step: 2, transitionId: T3 }], updatedAt: "2026-01-02T09:00:00Z" };

function drawer(flow: unknown, link: unknown = null, me?: unknown, refuse?: Response) {
  return stub((call) => {
    if (call.path === "/cases/c1/checks") return reply(200, checksBody(flow));
    if (call.path === "/cases/c1/flow-link") return call.method === "GET" ? reply(200, { link }) : call.method === "PUT" ? (refuse ?? reply(200, { link: LINK })) : reply(204);
    if (call.path === `/projects/${P}/flows`) return reply(200, [{ id: F, name: "Checkout", requirementKeys: [], states: 3, transitions: 3, revision: 7, updatedAt: "2026-01-02T09:00:00Z" }]);
    if (call.path === `/flows/${F}`) return reply(200, { ...FLOW, coverage: COVERAGE });
    if (call.path === `/projects/${P}/catalog`) return reply(200, [{ key: "PAY-01", title: CASE.title, module: "Pay", source: "manual", owner: "", file: null, last: null, history: [] }]);
    if (call.path === `/projects/${P}/cases`) return reply(200, [CASE]);
    return undefined;
  }, me);
}
const mountDrawer = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <CasesPage location={{ path: ["cases"], query: new URLSearchParams("case=PAY-01") }} />
      </ProjectProvider>
    </MeProvider>,
  );
const checkReads = (calls: Call[]) => calls.filter((call) => call.path === "/cases/c1/checks").length;
const flowCalls = (calls: Call[]) => calls.filter((call) => /flow/.test(call.path));

describe("AC34, AC36, AC47: the Review tab of the case drawer", () => {
  it("says 'No flow linked' and offers 'Map steps to a flow'; opening the tab makes no flow request", async () => {
    const calls = drawer(null);
    mountDrawer();
    await userEvent.setup({ delay: null }).click(await screen.findByRole("tab", { name: "Review" }));
    expect(await screen.findByText("No flow linked")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Map steps to a flow" })).toBeTruthy();
    expect(flowCalls(calls)).toHaveLength(0);
    expect(checkReads(calls)).toBe(1);
  });

  it("a Viewer sees the flow section as text with no mapping button", async () => {
    drawer({ flowId: F, name: "Checkout", forVersion: 3 }, LINK, VIEWER);
    mountDrawer();
    await userEvent.setup({ delay: null }).click(await screen.findByRole("tab", { name: "Review" }));
    expect(await screen.findByText("Flow: Checkout · mapping written for v3")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^(Map steps to a flow|Edit mapping)$/ })).toBeNull());
  });

  it("a mapping written for an older version says the case changed since", async () => {
    drawer({ flowId: F, name: "Checkout", forVersion: 2 }, { ...LINK, forVersion: 2 });
    mountDrawer();
    await userEvent.setup({ delay: null }).click(await screen.findByRole("tab", { name: "Review" }));
    expect(await screen.findByText("Flow: Checkout · mapping written for v2")).toBeTruthy();
    expect(screen.getByText("The case changed since; save the mapping again")).toBeTruthy();
  });

  it("maps a step: one row per step of the case, transitions described 'from -> action -> to (kind)' as plain text, the PUT holds only the mapped step, then the checks are read again", async () => {
    const calls = drawer(null);
    mountDrawer();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole("tab", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Map steps to a flow" }));
    const dialog = await screen.findByRole("dialog", { name: "Map steps to a flow" });
    expect(flowCalls(calls).map((call) => call.path).sort()).toEqual([`/cases/c1/flow-link`, `/projects/${P}/flows`]);
    await user.click(await within(dialog).findByRole("button", { name: /Choose a flow/ }));
    await user.click(await screen.findByRole("option", { name: "Checkout" }));
    await user.click(await within(dialog).findByRole("button", { name: /Step 2: Pay with an expired card/ }));
    expect(await screen.findByRole("option", { name: "Not mapped" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Cart -> Pay by card -> Paid (main)" })).toBeTruthy();
    // User text is a text node: the markup of a state name is shown as typed.
    await user.click(screen.getByRole("option", { name: `Cart -> Pay with an expired card -> ${MARKUP} (negative)` }));
    expect(document.querySelector("script")).toBeNull();
    const before = checkReads(calls);
    await user.click(within(dialog).getByRole("button", { name: "Save mapping" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    const put = calls.find((call) => call.method === "PUT")!;
    expect([put.path, put.body]).toEqual(["/cases/c1/flow-link", { flowId: F, steps: [{ step: 2, transitionId: T3 }], version: 3 }]);
    await waitFor(() => expect(checkReads(calls)).toBe(before + 1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Map steps to a flow" })).toBeNull());
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(0);
  });

  it("a case that changed since the dialog loaded (409 case-changed) is said in an alert; the dialog stays open and the checks are not read again", async () => {
    const calls = drawer({ flowId: F, name: "Checkout", forVersion: 3 }, LINK, undefined, reply(409, { error: "case-changed" }));
    mountDrawer();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole("tab", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Edit mapping" }));
    const dialog = await screen.findByRole("dialog", { name: "Map steps to a flow" });
    const before = checkReads(calls);
    await user.click(await within(dialog).findByRole("button", { name: "Save mapping" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toMatch(/case changed/i);
    expect(alert.textContent).not.toContain("case-changed");
    expect(calls.find((call) => call.method === "PUT")!.body).toMatchObject({ version: 3 });
    expect(screen.getByRole("dialog", { name: "Map steps to a flow" })).toBeTruthy();
    expect(checkReads(calls)).toBe(before);
  });

  it("'Remove mapping' sends a DELETE of the link, not of the flow, and reads the checks again", async () => {
    const calls = drawer({ flowId: F, name: "Checkout", forVersion: 3 }, LINK);
    mountDrawer();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole("tab", { name: "Review" }));
    await user.click(await screen.findByRole("button", { name: "Edit mapping" }));
    const dialog = await screen.findByRole("dialog", { name: "Map steps to a flow" });
    const before = checkReads(calls);
    await user.click(await within(dialog).findByRole("button", { name: "Remove mapping" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/cases/c1/flow-link"]));
    await waitFor(() => expect(checkReads(calls)).toBe(before + 1));
  });
});
