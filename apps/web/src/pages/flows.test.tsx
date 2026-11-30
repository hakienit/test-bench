import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaseChecks } from "../api-review";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { CaseReview } from "./case-review";
import { crumbs } from "../shell/nav";
import { FlowsPage } from "./flows";

// TB-061b, web: the Flows page (list, read, edit), the Review tab's flow section and the mapping dialog.

const P = "11111111-1111-4111-8111-111111111111";
const F = "44444444-4444-4444-8444-444444444444";
const T1 = "55555555-5555-4555-8555-555555555551";
const T2 = "55555555-5555-4555-8555-555555555552";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const account = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const VIEWER = { mode: "hosted", user: account, projects: { [P]: [] }, permissions: [] };

const FLOW = {
  id: F,
  projectId: P,
  name: "Lockout",
  requirementKeys: ["FR-1"],
  states: [
    { name: "Start", initial: true },
    { name: "Locked", initial: false },
    { name: "<script>alert(1)</script>", initial: false },
  ],
  transitions: [
    { id: T1, from: "Start", action: "Fail three sign-ins", to: "Locked", kind: "main", guard: "attempts >= 3", anchor: "§3.2.1" },
    { id: T2, from: "Locked", action: "Wait out the lock", to: "Start", kind: "negative", guard: "", anchor: "" },
  ],
  revision: 4,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T09:00:00Z",
};
const COVERAGE = {
  transitions: [
    { id: T1, cases: ["TC-1", "TC-2"] },
    { id: T2, cases: [] },
  ],
  summary: { main: { covered: 1, total: 1 }, alternative: { covered: 0, total: 0 }, negative: { covered: 0, total: 1 }, all: { covered: 1, total: 2 } },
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
      if (call.path === `/projects/${P}/requirements`) return reply(200, [{ id: "r1", key: "FR-1", title: "Lockout", url: null, documentId: null, source: "", anchor: "", textLength: 0, documentVersion: null, removedAt: null }]);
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Flows list", () => {
  it("says there are no flows and offers New flow", async () => {
    stub(() => reply(200, []));
    mountPage();
    expect(await screen.findByText("No flows yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "New flow" }).getAttribute("href")).toBe("#/flows/new");
  });

  it("lists each flow as a link with its counts, and hides New flow without cases.write", async () => {
    stub(
      (call) => (call.path === `/projects/${P}/flows` ? reply(200, [{ id: F, name: "Lockout", requirementKeys: ["FR-1", "FR-2"], states: 3, transitions: 2, revision: 4, updatedAt: "2026-01-02T09:00:00Z" }]) : undefined),
      VIEWER,
    );
    mountPage();
    const link = await screen.findByRole("link", { name: "Lockout" });
    expect(link.getAttribute("href")).toBe(`#/flows/${F}`);
    const row = link.closest("tr")!;
    expect(within(row).getByText("FR-1, FR-2")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("link", { name: "New flow" })).toBeNull());
  });

  it("shows a refused read as an alert with a plain sentence", async () => {
    stub(() => reply(403, { error: "forbidden" }));
    mountPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your role does not allow this.");
  });
});

describe("Flow page", () => {
  it("edits in place: the markup of a state name stays a value, and Save sends the whole flow with its revision and transition ids", async () => {
    const calls = stub((call) => (call.method === "PUT" ? reply(200, { ...FLOW, revision: 5 }) : detail(call)));
    mountPage(F);
    const name = await screen.findByRole("textbox", { name: "Name" });
    expect((screen.getByRole("textbox", { name: "State name, row 3" }) as HTMLInputElement).value).toBe("<script>alert(1)</script>");
    expect(document.querySelector("script")).toBeNull();
    await userEvent.type(name, " v2");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put.path).toBe(`/flows/${F}`);
    expect(put.body).toEqual({
      name: "Lockout v2",
      requirementKeys: ["FR-1"],
      states: FLOW.states,
      transitions: FLOW.transitions,
      revision: 4,
    });
    // The Save button goes with the form; the cursor lands on the result.
    const note = await screen.findByText("Saved. The flow is at revision 5.");
    await waitFor(() => expect(document.activeElement).toBe(note));
  });

  it("after a row is removed the cursor goes to the next row's Remove button, then to Add when it was the last", async () => {
    stub(detail);
    mountPage(F);
    await userEvent.click(await screen.findByRole("button", { name: "Remove transition 1" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove transition 1" })));
    expect(screen.queryByRole("button", { name: "Remove transition 2" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Remove transition 1" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add transition" })));
  });

  it("the breadcrumb of a new flow reads New flow", () => {
    expect(crumbs({ path: ["flows", "new"], query: new URLSearchParams() })).toEqual(["Library", "Flows", "New flow"]);
    expect(crumbs({ path: ["flows", F], query: new URLSearchParams() })).toEqual(["Library", "Flows", "Flow"]);
  });

  it("creates a flow: the first state is the initial one and the body has no ids", async () => {
    const calls = stub((call) => (call.method === "POST" ? reply(201, { ...FLOW, id: "new-id" }) : undefined));
    mountPage("new");
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Refund");
    await userEvent.type(screen.getByRole("textbox", { name: "State name, row 1" }), "Paid");
    await userEvent.click(screen.getByRole("button", { name: "Add transition" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Action, transition 1" }), "Refund it");
    await userEvent.click(screen.getByRole("button", { name: "Create flow" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")!.body).toEqual({
      name: "Refund",
      requirementKeys: [],
      states: [{ name: "Paid", initial: true }],
      transitions: [{ from: "", action: "Refund it", to: "", kind: "main", guard: "", anchor: "" }],
    });
  });

  it("asks before deleting and names the flow; cases do not change", async () => {
    const calls = stub((call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : detail(call)));
    mountPage(F);
    await userEvent.click(await screen.findByRole("button", { name: "Delete flow" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Lockout?" });
    expect(within(dialog).getByText("Case mappings to this flow are removed. Cases do not change.")).toBeTruthy();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path === `/flows/${F}`)).toBe(true));
  });
});

const CASE = "22222222-2222-4222-8222-222222222222";
const STEPS = [
  { number: 1, action: "Open the app", expected: "The page shows", data: "" },
  { number: 2, action: "Sign in three times", expected: "Locked", data: "" },
];
const checks = (flow: CaseChecks["flow"], version = 3): CaseChecks => ({
  caseId: CASE,
  key: "TC-1",
  title: "Lockout",
  folder: "Auth",
  status: "ready",
  version,
  executionType: "manual",
  skipped: null,
  score: 100,
  verdict: "Clear",
  groupScores: { structure: 100, business: null, flow: null, coverage: null, automation: null },
  counts: { met: 1, notMet: 0, flag: 0, notApplicable: 0 },
  checks: [],
  flow,
});

describe("Review tab: flow section and mapping", () => {
  const mountReview = (version = 3) =>
    render(
      <MeProvider>
        <CaseReview caseId={CASE} version={version} projectId={P} steps={STEPS} />
      </MeProvider>,
    );
  const served = (flow: CaseChecks["flow"], link: unknown = null, version = 3) => (call: Call) => {
    if (call.path === `/cases/${CASE}/checks`) return reply(200, checks(flow, version));
    if (call.path === `/cases/${CASE}/flow-link` && call.method === "GET") return reply(200, { link });
    if (call.path === `/projects/${P}/flows`) return reply(200, [{ id: F, name: "Lockout", requirementKeys: [], states: 3, transitions: 2, revision: 4, updatedAt: "2026-01-02T09:00:00Z" }]);
    if (call.path === `/flows/${F}`) return reply(200, { ...FLOW, coverage: COVERAGE });
    if (call.method === "PUT" || call.method === "DELETE") return call.method === "PUT" ? reply(200, { link: null }) : new Response(null, { status: 204 });
    return undefined;
  };
  const checkReads = (calls: Call[]) => calls.filter((call) => call.path === `/cases/${CASE}/checks`).length;

  it("shows a refused save as an alert and keeps the dialog open", async () => {
    stub((call) => (call.method === "PUT" ? reply(400, { error: "invalid", field: "steps" }) : served(null)(call)));
    mountReview();
    await userEvent.click(await screen.findByRole("button", { name: "Map steps to a flow" }));
    const dialog = await screen.findByRole("dialog", { name: "Map steps to a flow" });
    await userEvent.click(await within(dialog).findByRole("button", { name: /Choose a flow/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Lockout" }));
    await userEvent.click(await within(dialog).findByRole("button", { name: "Save mapping" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("no longer exists");
  });

  const openSaved = async (link: unknown, extra?: (call: Call) => Response | undefined) => {
    const calls = stub((call) => extra?.(call) ?? served({ flowId: F, name: "Lockout", forVersion: 3 }, link)(call));
    mountReview();
    await userEvent.click(await screen.findByRole("button", { name: "Edit mapping" }));
    const dialog = await screen.findByRole("dialog", { name: "Map steps to a flow" });
    // The saved mapping shows once the flow has loaded.
    await waitFor(() => expect(within(dialog).getByRole("button", { name: /Fail three sign-ins.*Step 2:/ })).toBeTruthy());
    return { calls, dialog };
  };
  const savedLink = { flowId: F, flowName: "Lockout", forVersion: 3, steps: [{ step: 1, transitionId: "55555555-5555-4555-8555-5555555555ff" }, { step: 2, transitionId: T1 }], updatedAt: "2026-01-02T09:00:00Z" };

  it("saves a mapping that names a removed transition again without it, with the case version it was opened at", async () => {
    const { calls, dialog } = await openSaved(savedLink);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save mapping" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put.path).toBe(`/cases/${CASE}/flow-link`);
    expect(put.body).toEqual({ flowId: F, steps: [{ step: 2, transitionId: T1 }], version: 3 });
  });

  it("says the case changed when the save is refused with case-changed, and keeps the dialog open", async () => {
    const { dialog } = await openSaved(savedLink, (call) => (call.method === "PUT" ? reply(409, { error: "case-changed" }) : undefined));
    await userEvent.click(within(dialog).getByRole("button", { name: "Save mapping" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe("The case changed since you opened this. Close this and open it again.");
  });
});
