import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { useLocation } from "../router";
import type { TestCase } from "../api-testing";
import { CaseDialog } from "./case-forms";
import { CasesPage } from "./cases";

// TB-067 slice c: the requirement picker in the New case dialog (37-39), the Requirements tab (42-44, 48) and "Link cases" (45-46).
// The picker, the detail and the link dialog are found by role and visible text only, in the helpers at the top of the file.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const requirement = (key: string, title: string, extra: Record<string, unknown> = {}) => ({
  id: "r-" + key, key, title, url: null, documentId: "d1", source: "coupons-frd.md", anchor: "3.2 " + title, textLength: 60, ...extra,
});
const REQS = [requirement("FR-1", "Sign in"), requirement("FR-2", "Checkout"), requirement("FR-3", "Coupons"), requirement("OTHER-1", "Misc")];
const TEXT_OF = (key: string) => `Full text of ${key}: the minimum order value for a coupon is 20.00.`;

const caseOf = (key: string, requirementKeys: string[]): TestCase => ({
  id: "c-" + key, projectId: P, key, title: "Title of " + key, folder: "Auth", category: "functional", priority: "high", owner: "", preconditions: [],
  steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }], tags: [], status: "ready", source: "manual", version: 1, requirementKeys,
  objective: "", testData: [], postconditions: [], riskKeys: [], executionType: "manual", estimateMinutes: null, automation: null, updatedAt: "2026-01-02T00:00:00Z", updatedBy: "",
});

interface Call {
  method: string;
  path: string;
  body: any;
}

type Route = (path: string, method: string, body: any) => unknown;
/** A stub of the server; `route` answers first (a Response or a body for 200), otherwise the defaults. Every call is recorded. */
function stub(route: Route = () => undefined, me: Record<string, unknown> = { mode: "local", user: null, projects: null, permissions: [] }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      const routed = route(path, method, body);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      if (path === "/me") return reply(200, me);
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/requirements`) return reply(200, REQS);
      if (path === `/projects/${P}/traceability`) return reply(200, { requirements: [], unlinkedCases: [] });
      if (path.startsWith("/requirements/")) {
        const found = REQS.find((item) => item.id === path.split("/")[2]);
        return found ? reply(200, { ...found, text: TEXT_OF(found.key), instructionLike: false }) : reply(404, { error: "not-found" });
      }
      return reply(200, []);
    }),
  );
  return calls;
}

const hostedMe = (permissions: string[], kind: "internal" | "external" = "internal") => ({
  mode: "hosted",
  user: { id: "u1", username: "lee", name: "Lee", kind, admin: false, disabled: false, expiresAt: kind === "external" ? "2099-01-01" : null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null },
  projects: { [P]: permissions },
  permissions: [],
});

/** Renders children only once /me has answered, so a hosted test never runs as local. */
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}

/** The page follows the address, as in the app: opening a requirement changes the hash. */
function Routed() {
  return <CasesPage location={useLocation()} />;
}
const mountPage = (query: string) => {
  location.hash = "#/cases?" + query;
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <Routed />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
};

function openDialog(value: TestCase | "new" = "new") {
  render(
    <MeProvider>
      <AfterMe>
        <CaseDialog projectId={P} value={value} onClose={() => {}} onSaved={() => {}} />
      </AfterMe>
    </MeProvider>,
  );
  return screen.findByRole("dialog", { name: value === "new" ? "New case" : /· v/ });
}

/** The Requirements field: a filter box over a list of check boxes, one per requirement of the project. */
const filterBox = (dialog: HTMLElement) => within(dialog).getByRole("textbox", { name: "Filter requirements" });
const choices = (dialog: HTMLElement) =>
  within(within(dialog).getByRole("list", { name: "requirements" })).queryAllByRole("checkbox").map((box) => box.closest("label")?.textContent ?? "");
const choice = (dialog: HTMLElement, key: string) => within(dialog).findByRole("checkbox", { name: new RegExp("^" + key + "\\b") });
async function pick(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, key: string) {
  await user.click(await choice(dialog, key));
}
const writes = (calls: Call[]) => calls.filter((call) => call.method === "POST" || call.method === "PATCH");
const flat = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

afterEach(() => {
  cleanup();
  location.hash = "";
  vi.unstubAllGlobals();
});

describe("TB-067 requirement picker in the New case dialog", () => {
  it("AC37: Requirements lists the project's requirements by key and title, filters as the person types 'FR', and a key that is not in the list cannot be entered", async () => {
    const calls = stub();
    const user = userEvent.setup({ delay: null });
    const dialog = await openDialog();
    await waitFor(() => expect(choices(dialog)).toHaveLength(4));
    for (const item of REQS) expect(choices(dialog).some((text) => text.includes(item.key) && text.includes(item.title)), item.key + " with its title").toBe(true);
    await user.type(filterBox(dialog), "FR");
    await waitFor(() => expect(choices(dialog)).toHaveLength(3));
    expect(choices(dialog).some((text) => text.includes("OTHER-1"))).toBe(false);
    // An unknown key matches nothing: there is nothing to tick, so it cannot be entered.
    await user.clear(filterBox(dialog));
    await user.type(filterBox(dialog), "ZZ-9");
    await waitFor(() => expect(choices(dialog)).toHaveLength(0));
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "T01");
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "A case");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body.requirementKeys, "the typed key was not sent").toEqual([]);
    // A listed key goes with the case.
    cleanup();
    const calls2 = stub();
    const dialog2 = await openDialog();
    await user.type(within(dialog2).getByRole("textbox", { name: "Key" }), "T02");
    await user.type(within(dialog2).getByRole("textbox", { name: "Title" }), "A case");
    await pick(user, dialog2, "FR-2");
    await user.click(within(dialog2).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(writes(calls2)).toHaveLength(1));
    expect(writes(calls2)[0]!.body.requirementKeys).toEqual(["FR-2"]);
  });

  it("AC37: a saved case that already holds FR-1 keeps it when saved untouched", async () => {
    const calls = stub();
    const user = userEvent.setup({ delay: null });
    const dialog = await openDialog(caseOf("LOGIN-01", ["FR-1"]));
    expect(((await choice(dialog, "FR-1")) as HTMLInputElement).checked, "FR-1 shows as chosen").toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Save new version" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ method: "PATCH", path: "/cases/c-LOGIN-01" });
    expect(writes(calls)[0]!.body.requirementKeys).toEqual(["FR-1"]);
  });

  it("AC38: a project with no requirements shows the sentence with links to Documents and the Requirements tab", async () => {
    stub((path) => (path === `/projects/${P}/requirements` ? [] : undefined));
    const dialog = await openDialog();
    const sentence = "No requirements yet. Load a document on Requirement documents or add one on the Requirements tab.";
    await waitFor(() => expect(flat(dialog.textContent)).toContain(sentence));
    expect(within(dialog).getByRole("link", { name: "Requirement documents" }).getAttribute("href")).toBe("#/documents");
    expect(within(dialog).getByRole("link", { name: "Requirements tab" }).getAttribute("href")).toBe("#/cases?tab=requirements");
  });

  it("AC39: the server answers unknown-requirement on requirementKeys: the field says choose again and every other entry stays", async () => {
    let answer: Response | undefined = reply(400, { error: "unknown-requirement", field: "requirementKeys" });
    const calls = stub((path, method) => (method === "POST" && path === `/projects/${P}/cases` ? answer ?? reply(201, {}) : undefined));
    const user = userEvent.setup({ delay: null });
    const dialog = await openDialog();
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "T03");
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Kept title");
    await pick(user, dialog, "FR-1");
    await pick(user, dialog, "FR-2");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    const message = "A requirement you chose no longer exists. Choose again from the list.";
    await waitFor(() => expect(flat(dialog.textContent)).toContain(message));
    expect(dialog.textContent).not.toContain("A chosen requirement no longer exists");
    expect(dialog.textContent).not.toContain("Add the requirement first");
    expect((within(dialog).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("Kept title");
    // Pressing Create again sends both picks: nothing was dropped.
    answer = undefined;
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect([...writes(calls)[1]!.body.requirementKeys].sort()).toEqual(["FR-1", "FR-2"]);
  });
});

/** The detail of an open requirement: the nearest container of its full text that also holds key, title, source and anchor and is not the table. */
async function detailOf(item: ReturnType<typeof requirement>) {
  const text = await screen.findByText(TEXT_OF(item.key));
  let node: HTMLElement | null = text;
  while (node && ![item.key, item.title, item.source, item.anchor].every((part) => (node!.textContent ?? "").includes(part))) node = node.parentElement;
  expect(node, "the full text sits with key, title, source and anchor").toBeTruthy();
  expect(within(node!).queryByRole("table"), "the detail is not the whole table").toBeNull();
  return node!;
}

describe("TB-067 Requirements tab", () => {
  it("AC42: a row opened by click shows key, title, source, anchor and the full text read from GET /requirements/:id", async () => {
    const calls = stub();
    const user = userEvent.setup({ delay: null });
    mountPage("tab=requirements");
    await user.click(await screen.findByRole("row", { name: /FR-1/ }));
    await detailOf(REQS[0]!);
    expect(calls.filter((call) => call.path === "/requirements/r-FR-1")).toHaveLength(1);
  });

  it("AC42: a row opened with Enter shows the same detail", async () => {
    stub();
    const user = userEvent.setup({ delay: null });
    mountPage("tab=requirements");
    const row = await screen.findByRole("row", { name: /FR-2/ });
    row.focus();
    await user.keyboard("{Enter}");
    await detailOf(REQS[1]!);
  });

  it("AC43: an external account sees key and title only and no request for the text is made", async () => {
    const blank = REQS.map((item) => ({ ...item, documentId: null, source: "", anchor: "", textLength: 0 }));
    const calls = stub((path) => (path === `/projects/${P}/requirements` ? blank : path.startsWith("/requirements/") ? reply(403, { error: "forbidden" }) : undefined), hostedMe([], "external"));
    const user = userEvent.setup({ delay: null });
    mountPage("tab=requirements");
    const row = await screen.findByRole("row", { name: /FR-1/ });
    const before = screen.getAllByText("FR-1").length;
    await user.click(row);
    // The detail adds a second place where the key is written.
    await waitFor(() => expect(screen.getAllByText("FR-1").length).toBeGreaterThan(before));
    expect(screen.getAllByText("Sign in").length).toBeGreaterThan(1);
    expect(screen.queryByText(/Full text of/)).toBeNull();
    expect(calls.filter((call) => call.path.startsWith("/requirements/"))).toEqual([]);
  });

  it("AC44: a requirement with linked cases lists each one with key, title and a link to the case; one request serves the whole tab", async () => {
    const trace = (key: string, title: string) => ({ key, title, status: "ready", automated: null, manual: null, defects: [] });
    const calls = stub((path) =>
      path === `/projects/${P}/traceability`
        ? {
            requirements: [
              { id: "r-FR-1", key: "FR-1", title: "Sign in", url: null, covered: true, cases: [trace("TC-1", "Valid sign in"), trace("TC-2", "Locked sign in")] },
              { id: "r-FR-2", key: "FR-2", title: "Checkout", url: null, covered: false, cases: [] },
            ],
            unlinkedCases: [],
          }
        : undefined,
    );
    mountPage("tab=requirements&requirement=FR-1");
    const detail = await detailOf(REQS[0]!);
    const one = await within(detail).findByRole("link", { name: /TC-1/ });
    expect(one.getAttribute("href")).toBe("#/cases?case=TC-1");
    expect(one.closest("li")!.textContent).toContain("Valid sign in");
    const two = within(detail).getByRole("link", { name: /TC-2/ });
    expect(two.getAttribute("href")).toBe("#/cases?case=TC-2");
    expect(two.closest("li")!.textContent).toContain("Locked sign in");
    expect(within(detail).queryByText("No case yet.")).toBeNull();
    expect(calls.filter((call) => call.path === `/projects/${P}/traceability`)).toHaveLength(1);
  });

  it("AC44: a requirement with no linked case says 'No case yet.'", async () => {
    stub((path) =>
      path === `/projects/${P}/traceability`
        ? { requirements: [{ id: "r-FR-2", key: "FR-2", title: "Checkout", url: null, covered: false, cases: [] }], unlinkedCases: [] }
        : undefined,
    );
    mountPage("tab=requirements&requirement=FR-2");
    const detail = await detailOf(REQS[1]!);
    expect(await within(detail).findByText("No case yet.")).toBeTruthy();
  });

  it("AC48: the page header counts the requirements, not the cases", async () => {
    stub((path) => (path === `/projects/${P}/requirements` ? REQS.slice(0, 3) : path === `/projects/${P}/catalog` ? Array.from({ length: 9 }, (_, at) => ({ key: "C" + at, title: "Case " + at, module: "Auth", source: "manual", owner: "", file: null, last: null, history: [] })) : undefined));
    mountPage("tab=requirements");
    expect(await screen.findByText("3 requirements")).toBeTruthy();
    expect(screen.queryByText(/shown/)).toBeNull();
  });
});

describe("TB-067 Link cases", () => {
  const trace = { requirements: [{ id: "r-FR-1", key: "FR-1", title: "Sign in", url: null, covered: true, cases: [] }], unlinkedCases: [] };
  const CASES = [caseOf("A-1", ["FR-1"]), caseOf("B-1", ["FR-2"]), caseOf("C-1", []), caseOf("D-1", [])];

  /** The server: the case list, the traceability, and `GET /cases/:id` answering the current case (`fresh` may differ from the list; `gone` answers 404). */
  const server = (fresh: TestCase[] = CASES, gone: string[] = []): Route => (path, method) => {
    if (path === `/projects/${P}/cases`) return CASES;
    if (path === `/projects/${P}/traceability`) return trace;
    const one = path.match(/^\/cases\/(.+)$/)?.[1];
    if (!one) return undefined;
    if (method === "PATCH") return reply(200, {});
    return gone.includes(one) ? reply(404, { error: "not-found" }) : fresh.find((item) => item.id === one);
  };
  /** Opens the Link cases dialog for FR-1, ticks the given case keys and presses the confirm button. */
  async function linkCases(keys: string[]) {
    const user = userEvent.setup({ delay: null });
    mountPage("tab=requirements&requirement=FR-1");
    await detailOf(REQS[0]!);
    await user.click(await screen.findByRole("button", { name: "Link cases" }));
    const dialog = await screen.findByRole("dialog", { name: /Link cases/ });
    for (const key of keys) await user.click(await within(dialog).findByRole("checkbox", { name: new RegExp(key) }));
    await user.click(within(dialog).getByRole("button", { name: new RegExp("^Link " + keys.length + " case") }));
    return dialog;
  }
  const patched = (calls: Call[]) => Object.fromEntries(calls.filter((call) => call.method === "PATCH").map((call) => [call.path, call.body.requirementKeys]));
  const reads = (calls: Call[]) => calls.filter((call) => call.method === "GET" && /^\/cases\//.test(call.path)).map((call) => call.path).sort();

  it("AC45: pressing Link cases, picking two cases that are not linked yet and confirming reads each case, then sends one PATCH per case that keeps its other links", async () => {
    const calls = stub(server());
    const user = userEvent.setup({ delay: null });
    mountPage("tab=requirements&requirement=FR-1");
    await detailOf(REQS[0]!);
    await user.click(await screen.findByRole("button", { name: "Link cases" }));
    const dialog = await screen.findByRole("dialog", { name: /Link cases/ });
    await within(dialog).findByRole("checkbox", { name: /B-1/ });
    expect(within(dialog).queryByRole("checkbox", { name: /A-1/ }), "a case already linked is not offered").toBeNull();
    await user.click(within(dialog).getByRole("checkbox", { name: /B-1/ }));
    await user.click(within(dialog).getByRole("checkbox", { name: /C-1/ }));
    await user.click(within(dialog).getByRole("button", { name: "Link 2 cases" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(2));
    const sent = patched(calls);
    expect(Object.keys(sent).sort()).toEqual(["/cases/c-B-1", "/cases/c-C-1"]);
    expect([...sent["/cases/c-B-1"]].sort()).toEqual(["FR-1", "FR-2"]);
    expect(sent["/cases/c-C-1"]).toEqual(["FR-1"]);
    expect(reads(calls)).toEqual(["/cases/c-B-1", "/cases/c-C-1"]);
  });

  it("AC45: the PATCH is built from the case as the server holds it now, not from the list loaded earlier", async () => {
    // B-1 gained FR-3 in another tab after the list loaded: that link must survive.
    const calls = stub(server([caseOf("B-1", ["FR-2", "FR-3"]), CASES[2]!]));
    await linkCases(["B-1"]);
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1));
    expect([...patched(calls)["/cases/c-B-1"]].sort()).toEqual(["FR-1", "FR-2", "FR-3"]);
  });

  it("AC45: a case that already carries FR-1 when it is read gets no PATCH", async () => {
    const calls = stub(server([caseOf("B-1", ["FR-1", "FR-2"]), CASES[2]!]));
    await linkCases(["B-1", "C-1"]);
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1));
    expect(Object.keys(patched(calls))).toEqual(["/cases/c-C-1"]);
    expect(reads(calls)).toEqual(["/cases/c-B-1", "/cases/c-C-1"]);
  });

  it("AC45: a case that cannot be read is named in the failure alert and the other case is still linked", async () => {
    const calls = stub(server(CASES, ["c-B-1"]));
    const dialog = await linkCases(["B-1", "C-1"]);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("These cases were not linked. The others were.");
    expect(alert.textContent).toContain("B-1: It no longer exists.");
    expect(alert.textContent).not.toContain("C-1:");
    await waitFor(() => expect(Object.keys(patched(calls))).toEqual(["/cases/c-C-1"]));
    expect(patched(calls)["/cases/c-C-1"]).toEqual(["FR-1"]);
  });

  it("AC45: when every case fails, the alert says only that they were not linked", async () => {
    const calls = stub(server(CASES, ["c-B-1", "c-C-1"]));
    const dialog = await linkCases(["B-1", "C-1"]);
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("These cases were not linked.");
    expect(alert.textContent).not.toContain("The others were.");
    expect(alert.textContent).toContain("B-1: It no longer exists.");
    expect(alert.textContent).toContain("C-1: It no longer exists.");
    expect(Object.keys(patched(calls))).toEqual([]);
  });

  it("AC46: a Viewer sees the requirement but no Link cases button; a Member holding cases.write does", async () => {
    stub((path) => (path === `/projects/${P}/traceability` ? trace : undefined), hostedMe([]));
    mountPage("tab=requirements&requirement=FR-1");
    await detailOf(REQS[0]!);
    expect(screen.queryByRole("button", { name: "Link cases" })).toBeNull();
    cleanup();
    stub((path) => (path === `/projects/${P}/traceability` ? trace : undefined), hostedMe(["cases.write"]));
    mountPage("tab=requirements&requirement=FR-1");
    await detailOf(REQS[0]!);
    expect(await screen.findByRole("button", { name: "Link cases" })).toBeTruthy();
  });
});
