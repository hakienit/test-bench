import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { TraceabilityView } from "./case-forms";
import { ManualPage } from "./manual";
import { OverviewPage } from "./overview";
import { ReportsPage } from "./reports";

// TB-067 slice d: the no-tracker message (58, 59, 61), a typed defect key (60), the QC chip (63), the Requirement coverage card
// (65, 66), the Overview line (67) and the Traceability sentence (68). Every page mounts only after /me answered, like the app's
// Gate, so an absence below (no link, no card, no line) is never the state before the permissions are known.

const P = "11111111-1111-4111-8111-111111111111";
const C = "22222222-2222-4222-8222-222222222222";
const K = "44444444-4444-4444-8444-444444444444";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const user = (kind: "internal" | "external") => ({
  id: "u1", username: "pat", name: "Pat", kind, admin: false, disabled: false, expiresAt: kind === "external" ? "2099-01-01" : null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null,
});
type Account = { kind: "local" } | { kind: "hosted"; account?: "internal" | "external"; permissions: string[] };
const me = (account: Account) =>
  account.kind === "local"
    ? { mode: "local", user: null, projects: null, permissions: [] }
    : { mode: "hosted", user: user(account.account ?? "internal"), projects: { [P]: account.permissions }, permissions: [] };

/** Children render once /me has answered. */
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
function mount(children: ReactNode) {
  return render(
    <MeProvider>
      <ProjectProvider>
        <AfterMe>{children}</AfterMe>
      </ProjectProvider>
    </MeProvider>,
  );
}

type Route = (path: string, method: string, body: any) => unknown;
/** A stub of the server; `route` answers first (a Response or a body for 200). Every call is recorded. */
function stub(account: Account, route: Route = () => undefined) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      calls.push(method + " " + path);
      const routed = route(path, method, init?.body ? JSON.parse(String(init.body)) : undefined);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(routed);
      if (path === "/me") return reply(me(account));
      if (path === "/projects") return reply([PROJECT]);
      if (path === "/runs") return reply({ items: [], total: 0 });
      return reply([]);
    }),
  );
  return calls;
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  location.hash = "";
});

// ---------------------------------------------------------------- the manual runner without a tracker (58-61)

const cycle = {
  id: C, projectId: P, planId: null, name: "Sprint", environmentId: null, tester: "", status: "open", createdAt: "2026-11-09T00:00:00Z", trackerConfigured: false,
  counts: { passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 1 },
  items: [
    {
      caseId: K, seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, revision: 0, stepResults: [],
      case: { key: "L01", title: "Log in", folder: "", priority: "high", preconditions: [], objective: "", testData: [], postconditions: [], steps: [1, 2].map((number) => ({ number, action: "Do " + number, expected: "Ok", data: "" })) },
    },
  ],
};
const runnerRoute: Route = (path, method, body) => {
  if (path === `/cycles/${C}`) return cycle;
  if (path === `/cycles/${C}/results` && method === "POST")
    return { ...cycle, saved: body.results.map((item: any) => ({ ...item, executedAt: "2026-11-09T01:00:00Z", executedBy: "u1", executedByName: "Pat", revision: 1, stepResults: item.steps ?? [] })) };
  if (path.endsWith("/artifacts")) return { items: [] };
  return undefined;
};

async function openRunner(account: Account) {
  const calls = stub(account, runnerRoute);
  mount(<ManualPage cycleId={C} />);
  await screen.findByRole("region", { name: "Case L01" });
  return calls;
}
const defectBox = () => screen.getByRole("textbox", { name: "Defect" });
/** The message under the Defect field, whole: its element holds the text and, when there is one, the link. */
const message = async () => (await screen.findByText(/^No issue tracker is set up for this project\./)).textContent!.replace(/\s+/g, " ").trim();
const step1Failed = () => within(screen.getByRole("radiogroup", { name: "Status, step 1" })).getByRole("radio", { name: "F" });

const TRACKER_LINK = "No issue tracker is set up for this project. Set it up on the project's Integrations tab, or type a defect key.";
const TRACKER_ASK = "No issue tracker is set up for this project. Ask a Lead to set it up on the project's Integrations tab, or type a defect key.";
const RUNNER = ["manual.execute", "defects.write"];

describe("AC58, AC59: the no-tracker message under Defect after D", () => {
  it("AC58: with settings.manage and integrations.manage the message links its Integrations tab to the project's tab", async () => {
    await openRunner({ kind: "hosted", permissions: [...RUNNER, "settings.manage", "integrations.manage"] });
    await userEvent.keyboard("d");
    const link = await screen.findByRole("link", { name: "Integrations tab" });
    expect(link.getAttribute("href")).toBe(`#/projects/${P}?tab=integrations`);
    expect(await message()).toBe(TRACKER_LINK);
    expect(step1Failed().getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("AC58: local mode (no accounts) shows the link", async () => {
    await openRunner({ kind: "local" });
    await userEvent.keyboard("d");
    expect((await screen.findByRole("link", { name: "Integrations tab" })).getAttribute("href")).toBe(`#/projects/${P}?tab=integrations`);
    expect(await message()).toBe(TRACKER_LINK);
  });

  it.each([
    ["settings.manage without integrations.manage (a custom role)", [...RUNNER, "settings.manage"]],
    ["integrations.manage without settings.manage", [...RUNNER, "integrations.manage"]],
    ["neither", RUNNER],
  ])("AC59: %s gets the 'Ask a Lead' text and no link", async (_name, permissions) => {
    await openRunner({ kind: "hosted", permissions });
    await userEvent.keyboard("d");
    expect(await message()).toBe(TRACKER_ASK);
    expect(screen.queryByRole("link", { name: "Integrations tab" })).toBeNull();
    expect(step1Failed().getAttribute("aria-checked")).toBe("true");
  });

  it("AC61: a role without defects.write: D marks the step failed, there is no button, no dialog and no tracker message", async () => {
    await openRunner({ kind: "hosted", permissions: ["manual.execute", "settings.manage", "integrations.manage"] });
    expect(screen.queryByRole("button", { name: /Fail & create defect/ })).toBeNull();
    await userEvent.keyboard("d");
    await waitFor(() => expect(step1Failed().getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.textContent).not.toContain("No issue tracker");
  });
});

describe("AC60: a typed defect key is saved without a tracker", () => {
  it("DEMO-1 typed in Defect and Save & next: the result is saved with defect key DEMO-1", async () => {
    const calls = await openRunner({ kind: "local" });
    await userEvent.keyboard("f");
    await waitFor(() => expect(step1Failed().getAttribute("aria-checked")).toBe("true"));
    await userEvent.type(defectBox(), "DEMO-1");
    let sent: any;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (path === `/cycles/${C}/results`) sent = body;
        const routed = runnerRoute(path, init?.method ?? "GET", body);
        return reply(routed ?? []);
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: /Save & next/ }));
    await waitFor(() => expect(sent).toBeTruthy(), { timeout: 5000 });
    expect(sent.results).toHaveLength(1);
    expect(sent.results[0]).toMatchObject({ caseId: K, status: "failed", defectKey: "DEMO-1" });
    expect(calls.filter((call) => call.includes("/defects/create"))).toEqual([]);
  });
});

// ---------------------------------------------------------------- Overview: QC chip (63) and requirements line (67)

const dashboard = (extra: Record<string, unknown> = {}) => ({
  counts: { failed: 0, flaky: 0, noResult: 0 },
  suites: [],
  attention: { total: 0, items: [] },
  qc: null,
  recent: [],
  requirements: { total: 0, covered: 0 },
  ...extra,
});
const qc = (counts: Record<string, number>) => ({ cycleId: C, name: "Sprint 9", tester: "", total: 2, counts: { passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 0, ...counts }, next: null });
const overview = (account: Account, data: unknown) => {
  const calls = stub(account, (path) => (path === `/projects/${P}/dashboard` ? data : undefined));
  mount(<OverviewPage />);
  return calls;
};
const MEMBER: Account = { kind: "hosted", permissions: ["cases.write"] };

describe("AC63: the Overview Manual QC chip", () => {
  it("a cycle done with 1 failed case reads 'done · 1 failed' in the danger tone", async () => {
    overview(MEMBER, dashboard({ qc: qc({ passed: 1, failed: 1 }) }));
    const chip = await screen.findByText("done · 1 failed");
    expect(chip.className).toContain("bg-danger-subtle");
    expect(chip.className).not.toContain("bg-success-subtle");
  });

  it("a cycle done with no failed case reads 'done' in the success tone", async () => {
    overview(MEMBER, dashboard({ qc: qc({ passed: 2 }) }));
    const chip = await screen.findByText("done");
    expect(chip.className).toContain("bg-success-subtle");
    expect(screen.queryByText(/done · /)).toBeNull();
  });

  it("a cycle with an untested case still reads '<n> untested', even when one failed", async () => {
    overview(MEMBER, dashboard({ qc: qc({ failed: 1, untested: 1 }) }));
    expect(await screen.findByText("1 untested")).toBeTruthy();
    expect(screen.queryByText(/^done/)).toBeNull();
  });
});

describe("AC67: the Overview requirements line", () => {
  it("with 3 requirements and 2 covered a line 'Requirements covered: 2 of 3' links to Test cases, Traceability", async () => {
    overview(MEMBER, dashboard({ requirements: { total: 3, covered: 2 } }));
    const link = await screen.findByRole("link", { name: "Requirements covered: 2 of 3" });
    expect(link.getAttribute("href")).toBe("#/cases?tab=traceability");
  });

  it("with no requirement the line is absent (and the page has loaded)", async () => {
    overview(MEMBER, dashboard({ requirements: { total: 0, covered: 0 } }));
    await screen.findByRole("heading", { name: "Needs attention" });
    expect(screen.queryByText(/Requirements covered/)).toBeNull();
  });

  it("an external account does not see the line", async () => {
    overview({ kind: "hosted", account: "external", permissions: [] }, dashboard({ requirements: { total: 3, covered: 2 } }));
    await screen.findByRole("heading", { name: "Needs attention" });
    expect(screen.queryByText(/Requirements covered/)).toBeNull();
  });

  it("local mode shows the line", async () => {
    overview({ kind: "local" }, dashboard({ requirements: { total: 1, covered: 0 } }));
    expect((await screen.findByRole("link", { name: "Requirements covered: 0 of 1" })).getAttribute("href")).toBe("#/cases?tab=traceability");
  });
});

// ---------------------------------------------------------------- Reports & exports: Requirement coverage card (65, 66)

const document_ = (id: string, name: string, requirementCount: number) => ({ id, projectId: P, name, format: "md", size: 10, sha256: "x", prefix: "REQ", requirementCount, createdAt: "2026-01-01T00:00:00Z" });
const DOCS = [document_("d1", "coupons-frd.md", 5), document_("d2", "checkout-frd.md", 1)];

describe("AC65, AC66: the Requirement coverage card on Reports & exports", () => {
  it("AC65: lists each loaded document with a link to its Coverage page and its requirement count", async () => {
    stub(MEMBER, (path) => (path === `/projects/${P}/documents` ? DOCS : undefined));
    mount(<ReportsPage />);
    expect((await screen.findByRole("link", { name: "Coverage of coupons-frd.md" })).getAttribute("href")).toBe("#/documents/d1/coverage");
    expect(screen.getByRole("heading", { name: "Requirement coverage" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Coverage of checkout-frd.md" }).getAttribute("href")).toBe("#/documents/d2/coverage");
    expect(screen.getByText("5 requirements")).toBeTruthy();
    expect(screen.getByText("1 requirement")).toBeTruthy();
    expect(screen.getByText("Open a document to see which of its requirements have cases and how those cases last ran.")).toBeTruthy();
  });

  it("AC65: with no document the card says so and offers 'Load a document'", async () => {
    stub(MEMBER, (path) => (path === `/projects/${P}/documents` ? [] : undefined));
    mount(<ReportsPage />);
    expect(await screen.findByText("No requirement documents are loaded yet.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Load a document" }).getAttribute("href")).toBe("#/documents");
  });

  it("AC65: local mode offers 'Load a document' too", async () => {
    stub({ kind: "local" }, (path) => (path === `/projects/${P}/documents` ? [] : undefined));
    mount(<ReportsPage />);
    await screen.findByText("No requirement documents are loaded yet.");
    expect(screen.getByRole("link", { name: "Load a document" }).getAttribute("href")).toBe("#/documents");
  });

  it("AC65: a Viewer (no cases.write) sees the sentence and no 'Load a document' button", async () => {
    stub({ kind: "hosted", permissions: [] }, (path) => (path === `/projects/${P}/documents` ? [] : undefined));
    mount(<ReportsPage />);
    await screen.findByText("No requirement documents are loaded yet.");
    expect(screen.queryByRole("link", { name: "Load a document" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Load a document" })).toBeNull();
  });

  it("AC66: an external account sees no card and the documents are not requested", async () => {
    const calls = stub({ kind: "hosted", account: "external", permissions: [] }, (path) => (path === `/projects/${P}/documents` ? DOCS : undefined));
    mount(<ReportsPage />);
    // The page is up once another card shows; only then is the absence meaningful.
    await screen.findByRole("heading", { name: "Test specification" });
    await waitFor(() => expect(calls).toContain(`GET /projects/${P}/cycles`), { timeout: 5000 });
    expect(screen.queryByRole("heading", { name: "Requirement coverage" })).toBeNull();
    expect(screen.queryByText("coupons-frd.md")).toBeNull();
    expect(calls.filter((call) => call.includes("/documents"))).toEqual([]);
  });
});

// ---------------------------------------------------------------- Traceability sentence (68)

const trace = (extra: Record<string, unknown> = {}) => ({
  requirements: [
    { id: "r1", key: "FR-1", title: "One", url: null, covered: true, cases: [] },
    { id: "r2", key: "FR-2", title: "Two", url: null, covered: true, cases: [] },
    { id: "r3", key: "FR-3", title: "Three", url: null, covered: false, cases: [] },
  ],
  unlinkedCases: [],
  resultOnlyCases: 0,
  ...extra,
});
const sentence = async () => {
  // The sentence reads 0 before the matrix arrives; its last row is the marker that the data is in.
  await screen.findByText("FR-3");
  const note = (await screen.findByText(/requirements, \d+ without a case/)).textContent!;
  return note.replace(/\s+/g, " ").trim();
};
const traceView = (data: unknown) => {
  stub({ kind: "local" }, (path) => (path === `/projects/${P}/traceability` ? data : undefined));
  mount(<TraceabilityView projectId={P} />);
};

describe("AC68: the Traceability sentence", () => {
  it("3 requirements, 1 without a case, no unlinked saved case and 7 result-only cases", async () => {
    traceView(trace({ resultOnlyCases: 7 }));
    expect(await sentence()).toBe(
      "3 requirements, 1 without a case. 0 saved cases are not linked to a requirement. 7 cases that exist only as test results are not part of this matrix.",
    );
  });

  it("with no result-only case the last sentence is absent", async () => {
    traceView(trace());
    expect(await sentence()).toBe("3 requirements, 1 without a case. 0 saved cases are not linked to a requirement.");
    expect(document.body.textContent).not.toContain("only as test results");
  });

  it("counts saved cases that are not linked to a requirement", async () => {
    const orphan = { key: "L09", title: "Orphan", status: "ready", automated: null, manual: null, defects: [] };
    traceView(trace({ unlinkedCases: [orphan, { ...orphan, key: "L10" }], resultOnlyCases: 1 }));
    expect(await sentence()).toBe(
      "3 requirements, 1 without a case. 2 saved cases are not linked to a requirement. 1 cases that exist only as test results are not part of this matrix.",
    );
  });
});
