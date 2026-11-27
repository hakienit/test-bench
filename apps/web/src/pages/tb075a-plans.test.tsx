import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { App } from "../app";
import { ManualPage } from "./manual";
import { PlanPage } from "./plan";

// TB-075a (ADR 0060) web: the Plans panel on Manual QC (68 to 71) and the plan page's details form (72, 77a, 78c). The server rules are
// proven in apps/server/src/tb075a-plans.test.ts; here fetch is a stub that answers the contract's bodies. axe (78a) runs in
// apps/web/e2e/tb075a-plans.spec.ts, where a real browser lays the page out; the roles and links axe relies on are asserted here.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body?: unknown) =>
  body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const LOCAL = { mode: "local", user: null, projects: null, permissions: [] };
const hosted = (permissions: string[], kind = "internal") => ({ mode: "hosted", user: { ...USER, kind }, projects: { [P]: permissions }, permissions: [] });

const RULES = { maxFailed: 2, minPassRate: 90, maxFlaky: null, requireEnvironment: false };
const plan = (over: Record<string, unknown> = {}) => ({
  id: "PL1", projectId: P, name: "Release 2.4", description: "Spring release", createdAt: "2026-11-01T09:00:00Z",
  scope: { caseKeys: ["A-1", "B-2"], folders: ["Checkout"] },
  environmentId: null, environmentName: null, environmentDeleted: false, startDate: "2026-12-01", endDate: "2026-12-15",
  exitRuleVersion: 2, exitCriteria: { version: 2, rules: RULES }, currentRuleVersion: 4, editCount: 3,
  revisionOf: null, baseline: null, decision: null,
  ...over,
});

interface Call {
  method: string;
  path: string;
  body: any;
}
interface Options {
  me?: unknown;
  plans?: () => Response | Promise<Response>;
  plan?: unknown;
  patch?: (call: Call) => Response;
  environments?: unknown[];
  cases?: unknown[];
}
function stub(options: Options = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { method: init?.method ?? "GET", path: new URL(url, "http://localhost").pathname.replace("/api/v1", ""), body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      if (call.path === "/me") return reply(200, options.me ?? LOCAL);
      if (call.path === "/projects") return reply(200, [PROJECT]);
      if (call.path === "/projects/" + P) return reply(200, PROJECT);
      if (call.path.endsWith("/summary")) return reply(404, { error: "not-found" });
      if (call.path.endsWith("/live")) return reply(200, { active: null, queued: [] });
      if (call.path === `/projects/${P}/plans`) return options.plans ? options.plans() : reply(200, []);
      if (call.path === "/plans/PL1" && call.method === "GET") return reply(200, options.plan ?? plan());
      if (call.path === "/plans/PL1" && call.method === "PATCH") return options.patch ? options.patch(call) : reply(200, plan({ ...call.body, editCount: call.body.editCount + 1 }));
      if (call.path === `/projects/${P}/environments`) return reply(200, options.environments ?? []);
      if (call.path === `/projects/${P}/cases`) return reply(200, options.cases ?? []);
      return reply(200, []);
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = (page: ReactNode) =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>{page}</ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
const mountManual = () => mount(<ManualPage />);
const mountPlan = () => mount(<PlanPage planId="PL1" />);

Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const panel = () => screen.getByRole("heading", { name: "Plans" }).closest("section")!;
const field = (name: string) => screen.findByRole("textbox", { name });
const save = () => screen.getByRole("button", { name: "Save plan" });

describe("Manual QC: the Plans panel", () => {
  it("AC68: while the plans load the panel shows the status text 'Loading plans'", async () => {
    stub({ plans: () => new Promise<Response>(() => {}) });
    mountManual();
    const status = await screen.findByRole("status", { name: "Loading plans" }).catch(() => null);
    expect((status ?? (await screen.findByText("Loading plans"))).textContent).toContain("Loading plans");
    expect(within(panel()).getByText("Loading plans")).toBeTruthy();
    // No table and no empty text while the answer is pending.
    expect(screen.queryByRole("table", { name: "Plans" })).toBeNull();
    expect(screen.queryByText(/No plans yet/)).toBeNull();
  });

  it("AC69: without plans the panel says so and offers one 'New plan' button to a user with manual.execute", async () => {
    stub();
    mountManual();
    expect(await screen.findByText("No plans yet. A plan ties cases, an environment and dates to one release.")).toBeTruthy();
    expect(within(panel()).getAllByRole("button", { name: "New plan" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "New plan" }), "one button of that name on the page").toHaveLength(1);
  });

  it("AC69: a user without manual.execute sees the empty text and no 'New plan' button, in the panel or the header; an external account too", async () => {
    for (const me of [hosted(["cases.write"]), hosted([], "external")]) {
      stub({ me });
      mountManual();
      expect(await screen.findByText("No plans yet. A plan ties cases, an environment and dates to one release.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "New plan" })).toBeNull();
      cleanup();
    }
  });

  it("AC69: 'New plan' creates the plan with a name and a Description field and opens the plan page", async () => {
    const calls = stub({ plans: () => reply(200, []) });
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = new URL(String(url), "http://localhost").pathname.replace("/api/v1", "");
      calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === "/me") return reply(200, LOCAL);
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/plans` && init?.method === "POST") return reply(201, plan({ id: "PL9", name: "Fresh", editCount: 0 }));
      return reply(200, []);
    });
    mountManual();
    await screen.findByText(/No plans yet/);
    await userEvent.click(screen.getByRole("button", { name: "New plan" }));
    const dialog = await screen.findByRole("dialog", { name: "New plan" });
    expect(within(dialog).queryByRole("textbox", { name: "Scope" }), "the second field is no longer called Scope").toBeNull();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Fresh");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Description" }), "Notes");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create plan" }));
    await waitFor(() => expect(location.hash).toBe("#/plans/PL9"));
    expect(calls.find((call) => call.method === "POST")!.body).toMatchObject({ name: "Fresh", description: "Notes" });
  });

  it("AC70: when the plans request fails the panel shows the error, and 'Try again' loads them", async () => {
    let attempts = 0;
    stub({ plans: () => (++attempts === 1 ? reply(500, { error: "internal" }) : reply(200, [plan({ id: "PL1", name: "Release 2.4" })])) });
    mountManual();
    await screen.findByRole("heading", { name: "Plans" });
    const alert = await within(panel()).findByRole("alert");
    expect(alert.textContent?.length).toBeGreaterThan(0);
    expect(screen.queryByText(/No plans yet/), "an error is not shown as an empty list").toBeNull();
    await userEvent.click(within(panel()).getByRole("button", { name: "Try again" }));
    expect(await within(panel()).findByRole("link", { name: "Release 2.4" })).toBeTruthy();
    expect(attempts).toBe(2);
    expect(within(panel()).queryByRole("alert")).toBeNull();
  });

  it("AC71: each plan row shows plan, environment, dates, baseline and decision as text; the name opens the plan page", async () => {
    stub({
      plans: () =>
        reply(200, [
          plan({ id: "PL1", name: "Release 2.4", environmentId: "E1", environmentName: "Staging", startDate: "2026-12-01", endDate: "2026-12-15" }),
          plan({ id: "PL2", name: "Hotfix", environmentId: "E2", environmentName: "Old env", environmentDeleted: true, startDate: null, endDate: null, baseline: { frozenAt: "2026-11-02T00:00:00Z", frozenByName: null, caseCount: 7, skipped: 0 }, decision: { decision: "go", reason: "Looks fine to me", at: "2026-11-03T00:00:00Z", byName: null, gatePassed: true } }),
          plan({ id: "PL3", name: "Patch", scope: { caseKeys: [], folders: [] }, startDate: null, endDate: null, exitRuleVersion: null, baseline: { frozenAt: "2026-11-02T00:00:00Z", frozenByName: null, caseCount: 1, skipped: 0 }, decision: { decision: "no-go", reason: "Too many failures", at: "2026-11-03T00:00:00Z", byName: null, gatePassed: false } }),
          plan({ id: "PL4", name: "Beta", baseline: { frozenAt: "2026-11-02T00:00:00Z", frozenByName: null, caseCount: 2, skipped: 0 }, decision: { decision: "go", reason: "Owner accepted the risk", at: "2026-11-03T00:00:00Z", byName: null, gatePassed: false } }),
        ]),
    });
    mountManual();
    const table = await screen.findByRole("table", { name: "Plans" });
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Plan", "Environment", "Dates", "Baseline", "Decision"]);
    const rows = within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
    expect(rows[0]).toEqual(["Release 2.4", "Staging", "2026-12-01 to 2026-12-15", "Not frozen", "No decision"]);
    expect(rows[1]).toEqual(["Hotfix", "Old env (deleted)", "—", "7 cases frozen", "Go"]);
    expect(rows[2]![1]).toBe("—");
    expect(rows[2]!.slice(3)).toEqual(["1 cases frozen", "No-go"]);
    expect(rows[3]![4], "a go on a failed gate never reads as a plain Go").toBe("Go despite a failed gate");
    expect((within(table).getByRole("link", { name: "Hotfix" }) as HTMLAnchorElement).getAttribute("href")).toBe("#/plans/PL2");
  });

  it("AC71: the Cycles panel still lists a cycle's plan by name", async () => {
    stub({ plans: () => reply(200, [plan({ id: "PL1", name: "Release 2.4" })]) });
    vi.mocked(fetch).mockImplementation(async (url) => {
      const path = new URL(String(url), "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(200, LOCAL);
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/plans`) return reply(200, [plan({ id: "PL1", name: "Release 2.4" })]);
      if (path === `/projects/${P}/cycles`) return reply(200, [{ id: "C1", projectId: P, planId: "PL1", name: "Smoke", environmentId: null, tester: "", status: "open", createdAt: "2026-10-01T09:00:00Z", closedAt: null, counts: { untested: 1, passed: 0, failed: 0, blocked: 0, skipped: 0 } }]);
      return reply(200, []);
    });
    mountManual();
    const cycles = await screen.findByRole("table", { name: "Cycles" });
    expect(within(cycles).getAllByRole("row")[1]!.textContent).toContain("Release 2.4");
  });
});

describe("Plan page: the details form", () => {
  it("AC1 (page): shows the saved values with a visible label on every field and the YYYY-MM-DD hint on both dates", async () => {
    stub({ environments: [{ id: "E1", name: "Staging" }], cases: [{ id: "c1", key: "A-1", folder: "Checkout" }, { id: "c2", key: "B-2", folder: "Cart" }], plan: plan({ environmentId: "E1", environmentName: "Staging" }) });
    mountPlan();
    expect(await screen.findByRole("heading", { level: 1, name: "Release 2.4" })).toBeTruthy();
    expect(((await field("Name")) as HTMLInputElement).value).toBe("Release 2.4");
    expect((screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement).value).toBe("Spring release");
    expect((screen.getByRole("textbox", { name: /Case keys/ }) as HTMLTextAreaElement).value.split(/[\n,]+/).map((key) => key.trim()).filter(Boolean)).toEqual(["A-1", "B-2"]);
    for (const label of ["Start date", "End date"]) {
      const input = screen.getByRole("textbox", { name: label }) as HTMLInputElement;
      const described = (input.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent).join(" ");
      expect(described, label + " carries the format hint").toContain("YYYY-MM-DD");
    }
    expect((screen.getByRole("textbox", { name: "Start date" }) as HTMLInputElement).value).toBe("2026-12-01");
    expect((screen.getByRole("textbox", { name: "End date" }) as HTMLInputElement).value).toBe("2026-12-15");
    const folders = screen.getByRole("group", { name: "Folders" });
    await waitFor(() => expect(within(folders).getAllByRole("checkbox").map((box) => (box as HTMLInputElement).checked)).toEqual([false, true]));
    expect(within(folders).getAllByRole("checkbox").map((box) => box.closest("label")?.textContent)).toEqual(["Cart", "Checkout"]);
    // The pinned version, the thresholds and the project's own version are on the page as text.
    expect(document.body.textContent).toContain("Pinned to v2");
    expect(document.body.textContent).toContain("Project is at v4");
    expect(document.body.textContent).toContain("blocking failures allowed: 2");
    expect(document.body.textContent).toContain("lowest pass rate: 90%");
  });

  it("AC10 (page): an unpinned plan says it follows the project's current rules and offers 'Project's current (v4)' and v4 to v0", async () => {
    stub({ plan: plan({ exitRuleVersion: null, exitCriteria: { version: 4, rules: RULES } }) });
    mountPlan();
    await field("Name");
    expect(document.body.textContent).toContain("Follows the project's current rules");
    const trigger = screen.getAllByRole("button", { name: /Exit criteria/ }).find((button) => button.getAttribute("aria-haspopup") === "listbox")!;
    expect(trigger.textContent).toContain("Project's current (v4)");
    await userEvent.click(trigger);
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(options).toEqual(["Project's current (v4)", "v4", "v3", "v2", "v1", "v0"]);
  });

  it("AC1 (page): Save plan sends the edit counter and every field, shows 'Plan saved' in a status region, and the next save sends the new counter", async () => {
    const calls = stub();
    mountPlan();
    const name = await field("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Release 2.5");
    await userEvent.click(save());
    expect((await screen.findAllByText("Plan saved")).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("status").some((region) => region.textContent === "Plan saved")).toBe(true);
    const sent = calls.filter((call) => call.method === "PATCH");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toEqual({
      editCount: 3, name: "Release 2.5", description: "Spring release", scope: { caseKeys: ["A-1", "B-2"], folders: ["Checkout"] },
      environmentId: null, startDate: "2026-12-01", endDate: "2026-12-15", exitRuleVersion: 2,
    });
    expect(await screen.findByRole("heading", { level: 1, name: "Release 2.5" })).toBeTruthy();
    await userEvent.type(await field("Description"), " more");
    await userEvent.click(save());
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(2));
    expect(calls.filter((call) => call.method === "PATCH")[1]!.body.editCount).toBe(4);
  });

  it("AC1 (page): case keys typed one per line or with commas are sent as a deduplicated sorted list; an emptied date is sent as null", async () => {
    const calls = stub();
    mountPlan();
    const keys = await field("Case keys");
    await userEvent.clear(keys);
    await userEvent.type(keys, "Z-9, A-1{Enter}A-1{Enter}M-5");
    await userEvent.clear(screen.getByRole("textbox", { name: "End date" }));
    await userEvent.click(save());
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    const body = calls.find((call) => call.method === "PATCH")!.body;
    expect(body.scope.caseKeys).toEqual(["A-1", "M-5", "Z-9"]);
    expect(body.endDate).toBeNull();
  });

  it("AC12 (page): on 409 plan-changed it says that someone else saved and loads the latest plan", async () => {
    let reads = 0;
    const calls = stub({ patch: () => reply(409, { error: "plan-changed" }) });
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = new URL(String(url), "http://localhost").pathname.replace("/api/v1", "");
      calls.push({ method: init?.method ?? "GET", path, body: undefined });
      if (path === "/me") return reply(200, LOCAL);
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/plans/PL1" && init?.method === "PATCH") return reply(409, { error: "plan-changed" });
      if (path === "/plans/PL1") return reply(200, plan(++reads === 1 ? {} : { name: "Changed by Kim", editCount: 4 }));
      return reply(200, []);
    });
    mountPlan();
    await userEvent.type(await field("Description"), " mine");
    await userEvent.click(save());
    expect((await screen.findAllByText(/Someone else saved this plan/)).length).toBeGreaterThan(0);
    expect(await screen.findByRole("heading", { level: 1, name: "Changed by Kim" })).toBeTruthy();
    expect(reads).toBe(2);
  });

  it("AC77a: an end date before the start date shows 'End date must not be before the start date' on the End date field", async () => {
    const calls = stub();
    mountPlan();
    const start = await field("Start date");
    const end = screen.getByRole("textbox", { name: "End date" });
    await userEvent.clear(start);
    await userEvent.type(start, "2026-12-10");
    await userEvent.clear(end);
    await userEvent.type(end, "2026-12-09");
    await userEvent.click(save());
    const message = await screen.findByText("End date must not be before the start date");
    const described = (end.getAttribute("aria-describedby") ?? "").split(" ");
    expect(described.some((id) => document.getElementById(id) === message || document.getElementById(id)?.contains(message))).toBe(true);
    expect(calls.filter((call) => call.method === "PATCH"), "nothing is saved").toHaveLength(0);
    // Equal days are accepted.
    await userEvent.clear(end);
    await userEvent.type(end, "2026-12-10");
    await userEvent.click(save());
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1));
    expect(screen.queryByText("End date must not be before the start date")).toBeNull();
  });

  it("AC78c: an invalid field is marked invalid and its error is linked to it by aria-describedby, next to the format hint; focus goes to it", async () => {
    stub();
    mountPlan();
    const start = (await field("Start date")) as HTMLInputElement;
    await userEvent.clear(start);
    await userEvent.type(start, "2026-02-30");
    await userEvent.click(save());
    await waitFor(() => expect(start.getAttribute("aria-invalid")).toBe("true"));
    const texts = (start.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "");
    expect(texts.some((text) => /YYYY-MM-DD/.test(text)), "the hint is still linked").toBe(true);
    expect(texts.filter((text) => text && !/^YYYY-MM-DD$/.test(text)).join(" ")).toMatch(/YYYY-MM-DD/);
    expect(texts.length, "hint and error").toBeGreaterThanOrEqual(2);
    await waitFor(() => expect(document.activeElement).toBe(start));
    // Another field is not marked.
    expect(screen.getByRole("textbox", { name: "End date" }).getAttribute("aria-invalid")).not.toBe("true");
  });

  it("AC78c: a server refusal of a field (invalid environment, unknown case key) is shown on that field, linked, and the form stays editable", async () => {
    stub({ patch: () => reply(400, { error: "invalid", field: "environmentId" }) });
    mountPlan();
    await userEvent.type(await field("Description"), " x");
    await userEvent.click(save());
    const trigger = (await screen.findAllByRole("button", { name: /Environment/ })).find((button) => button.getAttribute("aria-haspopup") === "listbox")!;
    await waitFor(() => expect((trigger.getAttribute("aria-describedby") ?? "") + (trigger.closest("div")?.textContent ?? "")).toMatch(/environment/i));
    cleanup();
    stub({ patch: () => reply(400, { error: "unknown-case", field: "scope" }) });
    mountPlan();
    await userEvent.type(await field("Description"), " x");
    await userEvent.click(save());
    const keys = screen.getByRole("textbox", { name: /Case keys/ });
    await waitFor(() => expect(keys.getAttribute("aria-invalid")).toBe("true"));
    const linked = (keys.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(linked).toMatch(/case key/i);
  });

  it("AC72: a user without manual.execute, and an external account, see the plan with no Save button and read-only fields", async () => {
    for (const me of [hosted(["cases.write"]), hosted(["manual.execute"], "external")]) {
      stub({ me });
      mountPlan();
      expect(await screen.findByRole("heading", { level: 1, name: "Release 2.4" })).toBeTruthy();
      await screen.findByText("You can read this plan but not change it.");
      expect(screen.queryByRole("button", { name: /Save/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /Freeze|revision|Record decision|Delete/i })).toBeNull();
      for (const label of ["Name", "Description", "Start date", "End date"]) expect((screen.getByRole("textbox", { name: label }) as HTMLInputElement).readOnly, label).toBe(true);
      expect(screen.getByRole("textbox", { name: /Case keys/ }).hasAttribute("readonly")).toBe(true);
      for (const box of within(screen.getByRole("group", { name: "Folders" })).queryAllByRole("checkbox")) expect((box as HTMLInputElement).disabled).toBe(true);
      cleanup();
    }
  });

  it("AC72: a user with manual.execute sees Save plan; a local instance too", async () => {
    for (const me of [hosted(["manual.execute"]), LOCAL]) {
      stub({ me });
      mountPlan();
      await screen.findByRole("button", { name: "Save plan" });
      expect(screen.queryByText("You can read this plan but not change it.")).toBeNull();
      cleanup();
    }
  });

  it("a plan that cannot be read shows the error with Retry, and an environment that was deleted is listed with '(deleted)'", async () => {
    let attempts = 0;
    stub();
    vi.mocked(fetch).mockImplementation(async (url) => {
      const path = new URL(String(url), "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(200, LOCAL);
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/plans/PL1") return ++attempts === 1 ? reply(404, { error: "not-found" }) : reply(200, plan({ environmentId: "GONE", environmentName: "Old staging", environmentDeleted: true }));
      return reply(200, []);
    });
    mountPlan();
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await field("Name");
    const trigger = screen.getAllByRole("button", { name: /Environment/ }).find((button) => button.getAttribute("aria-haspopup") === "listbox")!;
    expect(trigger.textContent).toContain("Old staging (deleted)");
  });

  it("AC78 (keyboard): every field and the Save plan button are reached with Tab in reading order", async () => {
    stub();
    mountPlan();
    const name = await field("Name");
    name.focus();
    const order: string[] = [];
    for (let step = 0; step < 14; step += 1) {
      const active = document.activeElement as HTMLElement;
      order.push(active.getAttribute("aria-label") ?? active.closest("label")?.textContent ?? (active.id && document.querySelector(`label[for="${active.id}"]`)?.textContent) ?? active.textContent ?? "");
      if (active.textContent === "Save plan") break;
      await userEvent.tab();
    }
    expect(order[0]).toBe("Name");
    expect(order.at(-1)).toBe("Save plan");
    for (const label of ["Description", "Case keys", "Start date", "End date"]) expect(order.some((entry) => entry.startsWith(label)), label).toBe(true);
  });
});

describe("Manual QC: the New plan dialog survives the panel's load", () => {
  it("AC69: a dialog opened from the header button while the plans load stays open when the list arrives empty", async () => {
    let answer!: (response: Response) => void;
    stub({ plans: () => new Promise<Response>((done) => (answer = done)) });
    mountManual();
    await userEvent.click(await screen.findByRole("button", { name: "New plan" }));
    expect(await screen.findByRole("dialog", { name: "New plan" })).toBeTruthy();
    answer(reply(200, []));
    await screen.findByText(/No plans yet/);
    expect(screen.getByRole("dialog", { name: "New plan" })).toBeTruthy();
  });
});

const LEAVE = "You have unsaved changes to this plan. Leave anyway? They will be lost.";
const goTo = (hash: string) => {
  location.hash = hash;
};

describe("Plan page: the leave guard", () => {
  const open = async (options: Options = {}) => {
    stub(options);
    const ask = vi.fn(() => false);
    vi.stubGlobal("confirm", ask);
    location.hash = "#/plans/PL1";
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Release 2.4" });
    await field("Name");
    return { ask };
  };

  it("a clean form lets the user leave without asking", async () => {
    const { ask } = await open();
    goTo("#/runs");
    expect(await screen.findByRole("heading", { level: 1, name: "Live runs" })).toBeTruthy();
    expect(ask).not.toHaveBeenCalled();
  });

  it("a form with unsaved changes asks before leaving; staying keeps the page and the text, leaving goes", async () => {
    const { ask } = await open();
    await userEvent.type(await field("Description"), " draft");
    goTo("#/runs");
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(ask).toHaveBeenCalledWith(LEAVE);
    await waitFor(() => expect(location.hash).toBe("#/plans/PL1"));
    expect((screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement).value).toBe("Spring release draft");
    ask.mockReturnValue(true);
    goTo("#/runs");
    expect(await screen.findByRole("heading", { level: 1, name: "Live runs" })).toBeTruthy();
  });

  it("a just-saved form does not ask; editing again asks again", async () => {
    const { ask } = await open();
    await userEvent.type(await field("Description"), " one");
    await userEvent.click(save());
    expect((await screen.findAllByText("Plan saved")).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
    await userEvent.type(screen.getByRole("textbox", { name: "Description" }), " two");
    await screen.findByText("Unsaved changes");
    goTo("#/runs");
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(location.hash).toBe("#/plans/PL1"));
    // Saving that edit clears the guard once more.
    await userEvent.click(save());
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
    goTo("#/runs");
    expect(await screen.findByRole("heading", { level: 1, name: "Live runs" })).toBeTruthy();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("a refused save keeps the unsaved changes, so leaving still asks", async () => {
    const { ask } = await open({ patch: () => reply(400, { error: "invalid", field: "environmentId" }) });
    await userEvent.type(await field("Description"), " draft");
    await userEvent.click(save());
    await waitFor(() => expect(document.body.textContent).toMatch(/environment of this project|Choose an environment/i));
    goTo("#/runs");
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  });
});

describe("Plans: refusal texts, the error block and the breadcrumb", () => {
  it("AC11: a 400 too-many on plans shows 'A project holds at most 200 plans.' in the New plan dialog", async () => {
    stub();
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = new URL(String(url), "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(200, LOCAL);
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/plans` && init?.method === "POST") return reply(400, { error: "too-many", field: "plans" });
      return reply(200, []);
    });
    mountManual();
    await screen.findByText(/No plans yet/);
    await userEvent.click(screen.getByRole("button", { name: "New plan" }));
    const dialog = await screen.findByRole("dialog", { name: "New plan" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "One more");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create plan" }));
    expect(await within(dialog).findByText("A project holds at most 200 plans.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "New plan" }), "the dialog stays open").toBeTruthy();
    expect(location.hash).not.toMatch(/^#\/plans\//);
  });

  it("AC7: a 400 too-many on scope shows 'A plan holds at most 200 case keys and 50 folders.' on the Case keys field", async () => {
    stub({ patch: () => reply(400, { error: "too-many", field: "scope" }) });
    mountPlan();
    await userEvent.type(await field("Description"), " x");
    await userEvent.click(save());
    const keys = screen.getByRole("textbox", { name: /Case keys/ });
    await waitFor(() => expect(keys.getAttribute("aria-invalid")).toBe("true"));
    const linked = (keys.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(linked).toContain("A plan holds at most 200 case keys and 50 folders.");
  });

  it("AC70: the plans error is the shared error block: its icon, its message and a 'Try again' button", async () => {
    stub({ plans: () => reply(500, { error: "internal" }) });
    mountManual();
    await screen.findByRole("heading", { name: "Plans" });
    const alert = await within(panel()).findByRole("alert");
    expect(alert.querySelector("svg[aria-hidden='true']"), "the icon of the shared error block").toBeTruthy();
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect((alert.textContent ?? "").replace("Try again", "").trim().length).toBeGreaterThan(0);
  });

  it("the breadcrumb of #/plans without an id is Execute, Manual QC; with an id it ends in Plan; Manual QC is the current page in the nav", async () => {
    stub();
    location.hash = "#/plans";
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Manual QC" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("Execute›Manual QC");
    cleanup();
    stub();
    location.hash = "#/plans/PL1";
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Release 2.4" });
    expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("Execute›Manual QC›Plan");
    expect(screen.getByRole("navigation", { name: "Primary" }).querySelector('[aria-current="page"]')?.textContent).toContain("Manual QC");
  });
});
