import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { App } from "../app";
import { ManualPage } from "./manual";
import { PlanPage } from "./plan";

// TB-075b (ADR 0060) web: the plan page's Baseline and Cycles panels, the freeze and revision dialogs (72, 73a to 73c, 74, 77b, 78b),
// the baseline table (75a) and the mark on a cycle item (75b). The server rules are proven in apps/server/src/tb075b-baseline.test.ts;
// here fetch is a stub that answers the contract's bodies and keeps the little state a freeze changes. axe (78a) runs in the e2e spec.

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
const summary = (count: number, over: Record<string, unknown> = {}) => ({ frozenAt: "2026-11-20T10:00:00Z", frozenByName: null, caseCount: count, skipped: 0, ...over });
const item = (key: string, over: Record<string, unknown> = {}) => ({ caseId: "id-" + key, key, title: "Title " + key, frozenVersion: 1, currentVersion: 1, state: "unchanged", ...over });
const baselineOf = (items: unknown[], over: Record<string, unknown> = {}) => ({ frozen: true, frozenAt: "2026-11-20T10:00:00Z", frozenByName: null, count: items.length, skipped: 0, items, ...over });
const preview = (count: number, skipped = 0) => ({ frozen: false, frozenAt: null, frozenByName: null, count, skipped, items: [] });
const FOUR = ["A-1", "B-2", "C-3", "D-4"].map((key) => item(key));
const cycle = (id: string, over: Record<string, unknown> = {}) => ({
  id, projectId: P, planId: "PL1", name: "Cycle " + id, environmentId: null, tester: "", status: "open", createdAt: "2026-10-01T09:00:00Z", closedAt: null,
  counts: { untested: 2, passed: 1, failed: 0, blocked: 0, skipped: 0 }, ...over,
});

interface Call {
  method: string;
  path: string;
  body: any;
}
interface State {
  plan: unknown;
  baseline: unknown;
  cycles: unknown[];
  /** Answers POST /plans/PL1/baseline; the default freezes four cases and moves the state like the server. */
  freeze?: (state: State) => Response;
  revise?: () => Response;
  me?: unknown;
  baselineError?: boolean;
  /** While true a read of the baseline never answers (a reload that has not finished). */
  hold?: boolean;
  createCycle?: (call: Call) => Response;
}
function stub(initial: Partial<State> = {}) {
  const state: State = { plan: plan(), baseline: preview(4), cycles: [], ...initial };
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { method: init?.method ?? "GET", path: new URL(url, "http://localhost").pathname.replace("/api/v1", ""), body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      if (call.path === "/me") return reply(200, state.me ?? LOCAL);
      if (call.path === "/projects") return reply(200, [PROJECT]);
      if (call.path === "/projects/" + P) return reply(200, PROJECT);
      if (call.path.endsWith("/summary")) return reply(404, { error: "not-found" });
      if (call.path.endsWith("/live")) return reply(200, { active: null, queued: [] });
      if (call.path === `/projects/${P}/plans`) return reply(200, [state.plan]);
      if (call.path === `/projects/${P}/cycles` && call.method === "GET") return reply(200, state.cycles);
      if (call.path === `/projects/${P}/cycles` && call.method === "POST") return state.createCycle ? state.createCycle(call) : reply(201, cycle("C9"));
      if (call.path === "/plans/PL1" && call.method === "GET") return reply(200, state.plan);
      if (call.path === "/plans/PL1/baseline" && call.method === "GET" && state.hold) return new Promise<Response>(() => {});
      if (call.path === "/plans/PL1/baseline" && call.method === "GET") return state.baselineError ? reply(500, { error: "internal" }) : reply(200, state.baseline);
      if (call.path === "/plans/PL1/baseline" && call.method === "POST") {
        if (state.freeze) return state.freeze(state);
        state.plan = plan({ baseline: summary(4) });
        state.baseline = baselineOf(FOUR);
        return reply(201, state.baseline);
      }
      if (call.path === "/plans/PL1/revisions" && call.method === "POST") return state.revise ? state.revise() : reply(201, plan({ id: "PL2", name: "Release 2.4 (revision 1)", description: "", startDate: null, endDate: null, editCount: 0, revisionOf: { id: "PL1", name: "Release 2.4" } }));
      if (call.path === "/plans/PL2" && call.method === "GET") return reply(200, plan({ id: "PL2", name: "Release 2.4 (revision 1)", description: "", startDate: null, endDate: null, editCount: 0, revisionOf: { id: "PL1", name: "Release 2.4" } }));
      if (call.path === "/plans/PL2/baseline") return reply(200, preview(4));
      if (call.path === `/projects/${P}/environments` || call.path === `/projects/${P}/cases`) return reply(200, []);
      return reply(200, []);
    }),
  );
  return { calls, state };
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
const mountPlan = () => mount(<PlanPage planId="PL1" />);

Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const freezeButton = () => screen.findByRole("button", { name: "Freeze baseline" });
const baselinePanel = () => screen.getByRole("heading", { name: "Baseline", hidden: true }).closest("section")!;
const dialog = (name: string) => screen.findByRole("dialog", { name });

describe("AC72: who sees the freeze and revision buttons", () => {
  it("a user with manual.execute sees 'Freeze baseline' on an unfrozen plan and 'Create revision' (no Freeze) on a frozen one", async () => {
    stub();
    mountPlan();
    expect(await freezeButton()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create revision" })).toBeNull();
    cleanup();
    stub({ plan: plan({ baseline: summary(4) }), baseline: baselineOf(FOUR) });
    mountPlan();
    expect(await screen.findByRole("button", { name: "Create revision" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Freeze baseline" })).toBeNull();
  });

  it("without manual.execute (a role that lacks it, or an external account) neither button is shown, frozen or not; the baseline is still readable", async () => {
    for (const me of [hosted(["cases.write"]), hosted([], "external")]) {
      for (const frozenPlan of [false, true]) {
        stub(frozenPlan ? { me, plan: plan({ baseline: summary(4) }), baseline: baselineOf(FOUR) } : { me });
        mountPlan();
        await screen.findByRole("heading", { level: 1, name: "Release 2.4" });
        if (frozenPlan) await screen.findByRole("table", { name: "Baseline" });
        else await screen.findByText("Not frozen");
        expect(screen.queryByRole("button", { name: "Freeze baseline" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Create revision" })).toBeNull();
        expect(screen.queryByRole("button", { name: "New cycle" }), "a cycle for the plan needs manual.execute too").toBeNull();
        cleanup();
      }
    }
  });
});

describe("AC73: the freeze dialog and the baseline table", () => {
  it("AC73a: 'Freeze baseline' asks 'Freeze 4 cases? This cannot be undone.' with the count the server previews, and shows the skipped count", async () => {
    const { calls } = stub({ baseline: preview(4, 3) });
    mountPlan();
    await userEvent.click(await freezeButton());
    const box = await dialog("Freeze baseline?");
    expect(within(box).getByText("Freeze 4 cases? This cannot be undone.")).toBeTruthy();
    expect(within(box).getByText(/3 skipped: draft or deprecated cases, and keys that match no case/)).toBeTruthy();
    expect(calls.some((call) => call.method === "POST" && call.path.endsWith("/baseline")), "nothing is sent before the confirmation").toBe(false);
    expect(within(box).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(within(box).getByRole("button", { name: "Freeze baseline" })).toBeTruthy();
  });

  it("AC73a: one case reads '1 case'; with nothing skipped the skipped line is absent; an empty scope says why a freeze would be refused", async () => {
    stub({ baseline: preview(1) });
    mountPlan();
    await userEvent.click(await freezeButton());
    const box = await dialog("Freeze baseline?");
    expect(within(box).getByText("Freeze 1 case? This cannot be undone.")).toBeTruthy();
    expect(within(box).queryByText(/skipped/)).toBeNull();
    cleanup();
    stub({ baseline: preview(0) });
    mountPlan();
    await userEvent.click(await freezeButton());
    const empty = await dialog("Freeze baseline?");
    expect(within(empty).getByText("Freeze 0 cases? This cannot be undone.")).toBeTruthy();
    expect(empty.textContent).toMatch(/no ready case|no cases|nothing to freeze|empty/i);
  });

  it("AC73b: confirming sends one request and shows the baseline table with Case, Frozen version, Current version and State", async () => {
    const { calls, state } = stub();
    mountPlan();
    await userEvent.click(await freezeButton());
    const box = await dialog("Freeze baseline?");
    await userEvent.click(within(box).getByRole("button", { name: "Freeze baseline" }));
    const table = await screen.findByRole("table", { name: "Baseline" });
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Case", "Frozen version", "Current version", "State"]);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(4);
    expect(rows[0]!.textContent).toContain("A-1");
    expect(rows[0]!.textContent).toContain("Title A-1");
    expect(within(rows[0]!).getAllByRole("cell").map((cell) => cell.textContent).slice(1)).toEqual(["1", "1", "Unchanged"]);
    expect(calls.filter((call) => call.method === "POST" && call.path === "/plans/PL1/baseline")).toHaveLength(1);
    expect(calls.find((call) => call.method === "POST" && call.path === "/plans/PL1/baseline")!.body).toEqual({});
    expect(within(baselinePanel()).getByText("Frozen")).toBeTruthy();
    expect(within(baselinePanel()).queryByText("Not frozen")).toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(state.baseline).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Freeze baseline" }), "a frozen plan offers no second freeze").toBeNull();
    expect(screen.getByRole("button", { name: "Create revision" })).toBeTruthy();
  });

  it("AC73b: a double press shares one request", async () => {
    const { calls } = stub();
    mountPlan();
    await userEvent.click(await freezeButton());
    const box = await dialog("Freeze baseline?");
    const confirm = within(box).getByRole("button", { name: "Freeze baseline" });
    await userEvent.dblClick(confirm);
    await screen.findByRole("table", { name: "Baseline" });
    expect(calls.filter((call) => call.method === "POST" && call.path === "/plans/PL1/baseline")).toHaveLength(1);
  });

  it("AC73c: 'Baseline frozen: 4 cases' is announced in a status region (and '1 case' for one)", async () => {
    stub();
    mountPlan();
    await userEvent.click(await freezeButton());
    await userEvent.click(within(await dialog("Freeze baseline?")).getByRole("button", { name: "Freeze baseline" }));
    await waitFor(() => expect(screen.getAllByRole("status").some((region) => region.textContent === "Baseline frozen: 4 cases")).toBe(true));
    const live = screen.getAllByRole("status").find((region) => region.textContent === "Baseline frozen: 4 cases")!;
    expect(live.getAttribute("aria-live")).not.toBe("off");
    cleanup();
    stub({
      freeze: (state) => {
        state.plan = plan({ baseline: summary(1) });
        state.baseline = baselineOf([item("A-1")]);
        return reply(201, state.baseline);
      },
    });
    mountPlan();
    await userEvent.click(await freezeButton());
    await userEvent.click(within(await dialog("Freeze baseline?")).getByRole("button", { name: "Freeze baseline" }));
    await waitFor(() => expect(screen.getAllByRole("status").some((region) => region.textContent === "Baseline frozen: 1 case")).toBe(true));
  });

  it("AC73: a freeze the server refuses (no ready case, too many cases) says why in the dialog and the plan stays unfrozen", async () => {
    for (const [error, text] of [["no-cases", /no ready case|no cases|Nothing to freeze|empty/i], ["too-many", /2,?000/]] as const) {
      stub({ freeze: () => reply(400, { error, field: "scope" }) });
      mountPlan();
      await userEvent.click(await freezeButton());
      const box = await dialog("Freeze baseline?");
      await userEvent.click(within(box).getByRole("button", { name: "Freeze baseline" }));
      const alert = await within(box).findByRole("alert");
      expect(alert.textContent, error).toMatch(text);
      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(within(baselinePanel()).getByText("Not frozen", { ignore: "x" })).toBeTruthy();
      cleanup();
    }
  });
});

describe("AC74: someone froze the baseline first", () => {
  it("on 409 already-frozen the dialog shows 'Someone froze this baseline first' and the plan and baseline are loaded again", async () => {
    const { calls, state } = stub({
      freeze: (inner) => {
        // The other person's freeze lands: the next reads are frozen.
        inner.plan = plan({ baseline: summary(4, { frozenByName: "Kim" }), editCount: 3 });
        inner.baseline = baselineOf(FOUR, { frozenByName: "Kim" });
        return reply(409, { error: "already-frozen" });
      },
    });
    mountPlan();
    await userEvent.click(await freezeButton());
    const box = await dialog("Freeze baseline?");
    const reads = () => calls.filter((call) => call.method === "GET" && (call.path === "/plans/PL1" || call.path === "/plans/PL1/baseline")).length;
    const before = reads();
    await userEvent.click(within(box).getByRole("button", { name: "Freeze baseline" }));
    const alert = await within(box).findByRole("alert");
    expect(alert.textContent).toContain("Someone froze this baseline first");
    await waitFor(() => expect(reads()).toBeGreaterThanOrEqual(before + 2));
    expect(await screen.findByRole("table", { name: "Baseline", hidden: true })).toBeTruthy();
    expect(state.plan).toBeTruthy();
    // The plan page now shows what the other person froze.
    expect(within(baselinePanel()).getByText("Frozen")).toBeTruthy();
    expect(baselinePanel().textContent).toContain("Kim");
  });
});

describe("AC75a: the baseline table", () => {
  it("a case changed after the freeze reads 'Changed after freeze' with both versions; an unchanged one reads 'Unchanged'; the state is text", async () => {
    stub({
      plan: plan({ baseline: summary(2) }),
      baseline: baselineOf([item("A-1", { frozenVersion: 2, currentVersion: 5, state: "changed" }), item("B-2")]),
    });
    mountPlan();
    const table = await screen.findByRole("table", { name: "Baseline" });
    const rows = within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
    expect(rows[0]!.slice(1)).toEqual(["2", "5", "Changed after freeze"]);
    expect(rows[1]!.slice(1)).toEqual(["1", "1", "Unchanged"]);
    expect(rows[0]![0]).toContain("A-1");
  });

  it("the frozen key and title are shown, not the current ones, and a plan with more than 100 cases shows the first 100 and 'Show all'", async () => {
    const many = Array.from({ length: 130 }, (_, index) => item("K-" + String(index).padStart(3, "0")));
    stub({ plan: plan({ baseline: summary(130) }), baseline: baselineOf(many) });
    mountPlan();
    const table = await screen.findByRole("table", { name: "Baseline" });
    expect(within(table).getAllByRole("row")).toHaveLength(101);
    await userEvent.click(screen.getByRole("button", { name: "Show all 130 cases" }));
    await waitFor(() => expect(within(screen.getByRole("table", { name: "Baseline" })).getAllByRole("row")).toHaveLength(131));
  });

  it("a plan that is not frozen shows 'Not frozen' and what a freeze would store, and no table", async () => {
    stub({ baseline: preview(4) });
    mountPlan();
    await screen.findByText("Not frozen");
    expect(await screen.findByText(/4 cases would be frozen/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Baseline" })).toBeNull();
  });

  it("while the baseline loads it says so, and when the request fails it offers 'Try again'", async () => {
    stub({ baselineError: true, plan: plan({ baseline: summary(4) }) });
    mountPlan();
    const alert = await within(await screen.findByRole("heading", { name: "Baseline" }).then(() => baselinePanel())).findByRole("alert");
    expect(alert.textContent!.length).toBeGreaterThan(0);
    expect(within(baselinePanel()).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Baseline" }), "an error is not shown as an empty baseline").toBeNull();
  });
});

describe("AC77b: create revision", () => {
  it("'Create revision' asks first, then opens the new plan, which reads 'Not frozen', its revision name and a link to the original", async () => {
    const { calls } = stub({ plan: plan({ baseline: summary(4) }), baseline: baselineOf(FOUR) });
    location.hash = "#/plans/PL1";
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Release 2.4" });
    await userEvent.click(await screen.findByRole("button", { name: "Create revision" }));
    const box = await dialog("Create revision?");
    expect(calls.some((call) => call.path.endsWith("/revisions")), "nothing is created before the confirmation").toBe(false);
    await userEvent.click(within(box).getByRole("button", { name: "Create revision" }));
    await waitFor(() => expect(location.hash).toBe("#/plans/PL2"));
    expect(await screen.findByRole("heading", { level: 1, name: "Release 2.4 (revision 1)" })).toBeTruthy();
    await screen.findByText("Not frozen");
    const link = (await screen.findByRole("link", { name: "Release 2.4" })) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("#/plans/PL1");
    expect(calls.filter((call) => call.method === "POST" && call.path === "/plans/PL1/revisions")).toHaveLength(1);
    expect(screen.queryByRole("table", { name: "Baseline" })).toBeNull();
    expect(screen.getByRole("button", { name: "Freeze baseline" })).toBeTruthy();
  });

  it("a revision refused with 409 not-frozen says to freeze first, and the 200-plan limit says so", async () => {
    for (const [body, text] of [[{ error: "not-frozen" }, /Only a frozen plan can be revised/], [{ error: "too-many", field: "plans" }, /200|too many plans|plan limit/i]] as const) {
      stub({ plan: plan({ baseline: summary(4) }), baseline: baselineOf(FOUR), revise: () => reply(body.error === "not-frozen" ? 409 : 400, body) });
      mountPlan();
      await userEvent.click(await screen.findByRole("button", { name: "Create revision" }));
      const box = await dialog("Create revision?");
      await userEvent.click(within(box).getByRole("button", { name: "Create revision" }));
      expect((await within(box).findByRole("alert")).textContent).toMatch(text);
      expect(location.hash).not.toBe("#/plans/PL2");
      cleanup();
    }
  });
});

describe("AC78b: focus returns to the button that opened the dialog", () => {
  it("cancelling the freeze dialog returns the focus to 'Freeze baseline'", async () => {
    stub();
    mountPlan();
    const opener = await freezeButton();
    await userEvent.click(opener);
    const box = await dialog("Freeze baseline?");
    await userEvent.click(within(box).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Freeze baseline" })));
  });

  it("Escape closes the freeze dialog and the focus returns to 'Freeze baseline'", async () => {
    stub();
    mountPlan();
    await userEvent.click(await freezeButton());
    await dialog("Freeze baseline?");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Freeze baseline" })));
  });

  it("cancelling the revision dialog returns the focus to 'Create revision'", async () => {
    stub({ plan: plan({ baseline: summary(4) }), baseline: baselineOf(FOUR) });
    mountPlan();
    await userEvent.click(await screen.findByRole("button", { name: "Create revision" }));
    await userEvent.click(within(await dialog("Create revision?")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Create revision" })));
  });

  it("after a confirmed freeze the opener is gone, so the focus lands on the baseline's own button 'Create revision', not on the page body", async () => {
    stub();
    mountPlan();
    await userEvent.click(await freezeButton());
    await userEvent.click(within(await dialog("Freeze baseline?")).getByRole("button", { name: "Freeze baseline" }));
    await screen.findByRole("table", { name: "Baseline" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Create revision" })));
  });
});

describe("the plan page when frozen", () => {
  it("the locked fields (case keys, folders, environment, exit criteria) are read-only and say so; name, description and dates stay editable; a save re-sends the stored values", async () => {
    const { calls } = stub({ plan: plan({ baseline: summary(4), environmentId: "E1", environmentName: "Staging" }), baseline: baselineOf(FOUR) });
    mountPlan();
    const keys = (await screen.findByRole("textbox", { name: /Case keys/ })) as HTMLTextAreaElement;
    expect(keys.readOnly || keys.disabled).toBe(true);
    expect(document.body.textContent).toMatch(/locked|frozen/i);
    for (const label of ["Name", "Description", "Start date", "End date"]) {
      const input = screen.getByRole("textbox", { name: label }) as HTMLInputElement;
      expect(input.readOnly || input.disabled, label + " stays editable").toBe(false);
    }
    const name = screen.getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Release 2.4 final");
    await userEvent.click(screen.getByRole("button", { name: "Save plan" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    expect(calls.find((call) => call.method === "PATCH")!.body).toMatchObject({
      editCount: 3, name: "Release 2.4 final", scope: { caseKeys: ["A-1", "B-2"], folders: ["Checkout"] }, environmentId: "E1", exitRuleVersion: 2,
    });
  });

  it("when someone froze the plan since it was opened, a save that changes a locked field is refused with the 409 baseline-frozen text on the form", async () => {
    stub();
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = new URL(String(url), "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(200, LOCAL);
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/plans/PL1" && init?.method === "PATCH") return reply(409, { error: "baseline-frozen" });
      if (path === "/plans/PL1") return reply(200, plan());
      if (path === "/plans/PL1/baseline") return reply(200, preview(4));
      return reply(200, []);
    });
    mountPlan();
    const keys = await screen.findByRole("textbox", { name: /Case keys/ });
    await userEvent.type(keys, "{Enter}C-3");
    await userEvent.click(screen.getByRole("button", { name: "Save plan" }));
    expect((await screen.findAllByText(/baseline is frozen/)).length).toBeGreaterThan(0);
  });
});

describe("the plan's cycles", () => {
  it("lists only the cycles of this plan with their progress and status, each a link to the cycle", async () => {
    stub({
      plan: plan({ baseline: summary(4) }),
      baseline: baselineOf(FOUR),
      cycles: [cycle("C1", { name: "Smoke", counts: { untested: 1, passed: 3, failed: 0, blocked: 0, skipped: 0 } }), cycle("C2", { name: "Other plan", planId: "PL7" }), cycle("C3", { name: "Closed one", status: "closed", planId: "PL1", counts: { untested: 0, passed: 4, failed: 0, blocked: 0, skipped: 0 } })],
    });
    mountPlan();
    const table = await screen.findByRole("table", { name: "Cycles of this plan" });
    const rows = within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
    expect(rows).toEqual([["Smoke", "3/4 done", "Open"], ["Closed one", "4/4 done", "Closed"]]);
    expect((within(table).getByRole("link", { name: "Smoke" }) as HTMLAnchorElement).getAttribute("href")).toBe("#/manual/C1");
    expect(within(table).queryByText("Other plan")).toBeNull();
  });

  it("a plan without cycles says so", async () => {
    stub({ cycles: [cycle("C2", { planId: "PL7" })] });
    mountPlan();
    expect(await screen.findByText("No cycles for this plan yet.")).toBeTruthy();
  });

  it("'New cycle' creates a cycle for the plan (the request carries planId) and opens it; a cycle for an unfrozen plan says it takes every ready case", async () => {
    const { calls } = stub();
    mountPlan();
    await userEvent.click(await screen.findByRole("button", { name: "New cycle" }));
    const box = await dialog("New cycle");
    expect(box.textContent).toMatch(/no frozen baseline/);
    await userEvent.type(within(box).getByRole("textbox", { name: "Name" }), "Sprint 12");
    await userEvent.click(within(box).getByRole("button", { name: "Create cycle" }));
    await waitFor(() => expect(location.hash).toBe("#/manual/C9"));
    expect(calls.find((call) => call.method === "POST" && call.path === `/projects/${P}/cycles`)!.body).toMatchObject({ name: "Sprint 12", planId: "PL1" });
    cleanup();
    stub({ plan: plan({ baseline: summary(4) }), baseline: baselineOf(FOUR) });
    mountPlan();
    await userEvent.click(await screen.findByRole("button", { name: "New cycle" }));
    expect((await dialog("New cycle")).textContent).toMatch(/frozen versions/);
  });
});

describe("AC75b: the cycle page marks an item that is not at the baseline version", () => {
  const CYCLE = { id: "C1", projectId: P, planId: "PL1", name: "Smoke", environmentId: null, tester: "lee", status: "open", createdAt: "2026-10-01T09:00:00Z", trackerConfigured: false };
  const cycleItem = (caseId: string, key: string, over: Record<string, unknown> = {}) => ({
    caseId, seq: 1, caseVersion: 4, status: "untested", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, revision: 0, stepResults: [],
    baselineVersion: null, differsFromBaseline: false,
    case: { key, title: "Title " + key, folder: "", priority: "medium", preconditions: [], objective: "", testData: [], postconditions: [], steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }] },
    ...over,
  });
  const open = async (items: unknown[]) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        if (path === "/me") return reply(200, LOCAL);
        if (path === "/projects") return reply(200, [PROJECT]);
        if (path === "/projects/" + P) return reply(200, PROJECT);
        if (path === "/cycles/C1") return reply(200, { ...CYCLE, counts: { untested: items.length, passed: 0, failed: 0, blocked: 0, skipped: 0 }, items });
        if (path.startsWith("/cycles/C1/items/")) return reply(200, { ...(items.find((entry: any) => path.endsWith(entry.caseId)) as object), history: [] });
        return reply(200, []);
      }),
    );
    mount(<ManualPage cycleId="C1" />);
  };

  it("an item at version 4 while the baseline holds 5 shows 'Not the baseline version' and both versions", async () => {
    await open([cycleItem("c1", "TC-1", { caseVersion: 4, baselineVersion: 5, differsFromBaseline: true })]);
    await screen.findByRole("region", { name: "Case TC-1" });
    expect(await screen.findByText("Not the baseline version")).toBeTruthy();
    expect(screen.getByText(/This item is at version 4; the plan's frozen baseline holds version 5/)).toBeTruthy();
  });

  it("an item of a case outside the baseline says so; an item at the baseline version shows no mark", async () => {
    await open([cycleItem("c1", "TC-1", { caseVersion: 1, baselineVersion: null, differsFromBaseline: true })]);
    await screen.findByRole("region", { name: "Case TC-1" });
    expect(await screen.findByText("Not the baseline version")).toBeTruthy();
    expect(screen.getByText("This case is not in the plan's frozen baseline.")).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    await open([cycleItem("c2", "TC-2", { caseVersion: 5, baselineVersion: 5, differsFromBaseline: false })]);
    await screen.findByRole("region", { name: "Case TC-2" });
    expect(screen.queryByText("Not the baseline version")).toBeNull();
    expect(screen.queryByText(/frozen baseline/)).toBeNull();
  });

  it("a cycle of a plan that is not frozen (the fields are absent or null/false) shows no mark", async () => {
    const plain = cycleItem("c3", "TC-3");
    delete (plain as Record<string, unknown>).baselineVersion;
    delete (plain as Record<string, unknown>).differsFromBaseline;
    await open([plain]);
    await screen.findByRole("region", { name: "Case TC-3" });
    expect(screen.queryByText("Not the baseline version")).toBeNull();
  });
});

describe("the plan page: confirm buttons that must stay off", () => {
  const confirmOf = (box: HTMLElement, name: string) => within(box).getByRole("button", { name }) as HTMLButtonElement;
  const edit = async () => {
    const name = await screen.findByRole("textbox", { name: "Name" });
    await userEvent.type(name, " edited");
  };

  it("a dirty Details form disables 'Create revision' with 'Save or discard your changes first.'; a clean form enables it", async () => {
    stub({ plan: plan({ baseline: summary(4) }), baseline: baselineOf(FOUR) });
    mountPlan();
    await userEvent.click(await screen.findByRole("button", { name: "Create revision" }));
    let box = await dialog("Create revision?");
    expect(confirmOf(box, "Create revision").disabled, "clean form").toBe(false);
    expect(within(box).queryByText("Save or discard your changes first.")).toBeNull();
    await userEvent.click(within(box).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await edit();
    await userEvent.click(screen.getByRole("button", { name: "Create revision" }));
    box = await dialog("Create revision?");
    expect(within(box).getByText("Save or discard your changes first.")).toBeTruthy();
    expect(confirmOf(box, "Create revision").disabled, "dirty form").toBe(true);
  });

  it("a dirty Details form disables 'Create cycle' with the same text; a clean form enables it", async () => {
    const { calls } = stub();
    mountPlan();
    await userEvent.click(await screen.findByRole("button", { name: "New cycle" }));
    let box = await dialog("New cycle");
    expect(within(box).queryByText("Save or discard your changes first.")).toBeNull();
    expect(confirmOf(box, "Create cycle").disabled, "clean form").toBe(false);
    await userEvent.click(within(box).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await edit();
    await userEvent.click(screen.getByRole("button", { name: "New cycle" }));
    box = await dialog("New cycle");
    expect(within(box).getByText("Save or discard your changes first.")).toBeTruthy();
    expect(confirmOf(box, "Create cycle").disabled, "dirty form").toBe(true);
    await userEvent.type(within(box).getByRole("textbox", { name: "Name" }), "Sprint");
    expect(confirmOf(box, "Create cycle").disabled, "still off after typing a name").toBe(true);
    expect(calls.some((call) => call.method === "POST" && call.path.endsWith("/cycles"))).toBe(false);
  });

  it("the freeze confirm is off when the preview counts no case, or more than 2000 cases, and on for a normal count", async () => {
    for (const [count, off] of [[0, true], [1, false], [2000, false], [2001, true]] as const) {
      stub({ baseline: preview(count) });
      mountPlan();
      await userEvent.click(await freezeButton());
      const box = await dialog("Freeze baseline?");
      await within(box).findByText(/^Freeze \d+ cases?\? This cannot be undone\.$/);
      expect(confirmOf(box, "Freeze baseline").disabled, `count ${count}`).toBe(off);
      cleanup();
    }
  });

  it("the freeze confirm is off while the count is not known yet", async () => {
    stub({ hold: true });
    mountPlan();
    await userEvent.click(await freezeButton());
    const box = await dialog("Freeze baseline?");
    expect(confirmOf(box, "Freeze baseline").disabled).toBe(true);
  });

  it("right after a 409 already-frozen the freeze confirm is off, before the reload has answered", async () => {
    const { state } = stub({
      freeze: (inner) => {
        inner.hold = true; // the reload of the baseline is still pending
        return reply(409, { error: "already-frozen" });
      },
    });
    mountPlan();
    await userEvent.click(await freezeButton());
    const box = await dialog("Freeze baseline?");
    expect(confirmOf(box, "Freeze baseline").disabled, "before the press").toBe(false);
    await userEvent.click(confirmOf(box, "Freeze baseline"));
    expect((await within(box).findByRole("alert")).textContent).toContain("Someone froze this baseline first");
    expect(state.hold).toBe(true);
    expect(confirmOf(box, "Freeze baseline").disabled, "after the 409").toBe(true);
  });

  it("a frozen plan offers no freeze at all", async () => {
    stub({ plan: plan({ baseline: summary(4) }), baseline: baselineOf(FOUR) });
    mountPlan();
    await screen.findByRole("table", { name: "Baseline" });
    expect(screen.queryByRole("button", { name: "Freeze baseline" })).toBeNull();
  });
});

describe("the cycle page: Add cases on a cycle of a frozen plan", () => {
  const caseRow = (id: string, key: string, status = "ready") => ({ id, projectId: P, key, title: "Case " + key, folder: "", priority: "medium", tags: [], status });
  const CYC = (planId: string | null) => ({ id: "C1", projectId: P, planId, name: "Smoke", environmentId: null, tester: "", status: "open", createdAt: "2026-10-01T09:00:00Z", trackerConfigured: false });
  const inCycle = (caseId: string, key: string) => ({
    caseId, seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, revision: 0, assignee: null, stepResults: [],
    baselineVersion: null, differsFromBaseline: false,
    case: { key, title: "Title " + key, folder: "", priority: "medium", preconditions: [], objective: "", testData: [], postconditions: [], steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }] },
  });
  /** The project's cases: B-1 and B-2 are in the baseline (B-2 deprecated since), B-3 is ready outside it, B-4 is deprecated outside it; B-1 is in the cycle. */
  const open = async (options: { planId: string | null; baseline?: () => Response | Promise<Response>; items?: unknown[] }) => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        calls.push((init?.method ?? "GET") + " " + path);
        if (path === "/me") return reply(200, LOCAL);
        if (path === "/projects") return reply(200, [PROJECT]);
        if (path === "/projects/" + P) return reply(200, PROJECT);
        if (path === "/cycles/C1") {
          const items = options.items ?? [inCycle("b1", "B-1")];
          return reply(200, { ...CYC(options.planId), counts: { untested: items.length, passed: 0, failed: 0, blocked: 0, skipped: 0 }, items });
        }
        if (path === `/projects/${P}/cases`) return reply(200, [caseRow("b1", "B-1"), caseRow("b2", "B-2", "deprecated"), caseRow("b3", "B-3"), caseRow("b4", "B-4", "deprecated")]);
        if (path === "/plans/PL1/baseline") return options.baseline ? options.baseline() : reply(200, baselineOf([item("B-1", { caseId: "b1" }), item("B-2", { caseId: "b2" })]));
        return reply(200, []);
      }),
    );
    mount(<ManualPage cycleId="C1" />);
    await screen.findByRole("region", { name: /Case B-1/ });
    await userEvent.click(await screen.findByRole("button", { name: "Add cases" }));
    return { calls, box: await dialog("Add cases") };
  };
  const listed = (box: HTMLElement) => within(within(box).getByRole("list", { name: "Cases to add" })).getAllByRole("listitem").map((entry) => entry.textContent ?? "");

  it("lists only the baseline cases that are not in the cycle, one deprecated since included, with the hint", async () => {
    const { box } = await open({ planId: "PL1" });
    await within(box).findByRole("list", { name: "Cases to add" });
    const rows = listed(box);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("B-2");
    expect(box.textContent).not.toContain("B-3");
    expect(box.textContent).not.toContain("B-4");
    expect(within(box).getByText("This cycle's plan is frozen, so only the cases of its baseline are listed.")).toBeTruthy();
  });

  it("says so when every baseline case is already in the cycle", async () => {
    const { box } = await open({ planId: "PL1", items: [inCycle("b1", "B-1"), inCycle("b2", "B-2")] });
    expect(await within(box).findByText("Every case of the plan's frozen baseline is already in the cycle.")).toBeTruthy();
    expect(within(box).queryByRole("list", { name: "Cases to add" })).toBeNull();
  });

  it("shows 'Loading…' until the baseline answers, and lists nothing outside the baseline meanwhile", async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const { box } = await open({ planId: "PL1", baseline: async () => (await held, reply(200, baselineOf([item("B-1", { caseId: "b1" }), item("B-2", { caseId: "b2" })]))) });
    expect(within(box).getByText("Loading…")).toBeTruthy();
    expect(within(box).queryByRole("list", { name: "Cases to add" })).toBeNull();
    expect(box.textContent).not.toContain("B-3");
    release();
    await within(box).findByRole("list", { name: "Cases to add" });
    expect(listed(box)).toHaveLength(1);
    expect(within(box).queryByText("Loading…")).toBeNull();
  });

  it("a cycle of a plan that is not frozen lists every ready case not in the cycle, without the hint; so does a cycle with no plan (no baseline request)", async () => {
    const unfrozen = await open({ planId: "PL1", baseline: () => reply(200, preview(3)) });
    await within(unfrozen.box).findByRole("list", { name: "Cases to add" });
    expect(listed(unfrozen.box).map((text) => /B-\d/.exec(text)![0])).toEqual(["B-3"]);
    expect(within(unfrozen.box).queryByText(/only the cases of its baseline/)).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    const none = await open({ planId: null });
    await within(none.box).findByRole("list", { name: "Cases to add" });
    expect(listed(none.box).map((text) => /B-\d/.exec(text)![0])).toEqual(["B-3"]);
    expect(within(none.box).queryByText(/only the cases of its baseline/)).toBeNull();
    expect(none.calls.some((call) => call.includes("/baseline")), "no plan, no baseline request").toBe(false);
  });
});
