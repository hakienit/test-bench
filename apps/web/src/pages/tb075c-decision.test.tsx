import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ManualPage } from "./manual";
import { PlanPage } from "./plan";
import { ReportsPage } from "./reports";

// TB-075c (ADR 0060) web: the decision section of the plan page, the Record decision dialog (76, EM addition: the rules version it was judged
// by) and the plan choice on the Release readiness report (77c). The server rules are proven in apps/server/src/tb075c-decision.test.ts; here
// fetch is a stub that answers the contract's bodies. axe and focus (78a, 78b, 78d) run in the e2e spec.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body?: unknown) =>
  body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const LOCAL = { mode: "local", user: null, projects: null, permissions: [] };
const hosted = (permissions: string[], kind = "internal") => ({ mode: "hosted", user: { ...USER, kind }, projects: { [P]: permissions }, permissions: [] });

const RULES = { maxFailed: 2, minPassRate: 90, maxFlaky: null, requireEnvironment: false };
const frozen = { frozenAt: "2026-11-20T10:00:00Z", frozenByName: null, caseCount: 4, skipped: 0 };
const plan = (over: Record<string, unknown> = {}) => ({
  id: "PL1", projectId: P, name: "Release 2.4", description: "Spring release", createdAt: "2026-11-01T09:00:00Z",
  scope: { caseKeys: ["A-1"], folders: [] }, environmentId: "env-1", environmentName: "Staging", environmentDeleted: false, startDate: "2026-12-01", endDate: "2026-12-15",
  exitRuleVersion: 2, exitCriteria: { version: 2, rules: RULES }, currentRuleVersion: 4, editCount: 3,
  revisionOf: null, baseline: frozen, decision: null,
  ...over,
});
const CHECKS = [
  { rule: "maxFailed", limit: 2, actual: 5, met: false },
  { rule: "minPassRate", limit: 90, actual: 95, met: true },
  { rule: "maxFlaky", limit: null, actual: 0, met: true },
  { rule: "requireEnvironment", limit: false, actual: "Staging", met: true },
];
const evaluation = (suite: string, decision: string, over: Record<string, unknown> = {}) => ({
  suiteId: "s-" + suite, suite, runId: decision === "no-run" ? null : "RUN-1", source: decision === "no-run" ? null : "native", target: decision === "no-run" ? null : "all", total: decision === "no-run" ? null : 12, ruleVersion: 2, checks: decision === "no-run" ? [] : CHECKS, quarantined: [], decision, override: null, ...over,
});
const cycleSnap = (name: string, over: Record<string, unknown> = {}) => ({ cycleId: "c-" + name, name, status: "open", counts: { untested: 3, passed: 5, failed: 1, blocked: 0, skipped: 0 }, ...over });
const readiness = (over: Record<string, unknown> = {}) => ({
  ruleVersion: 2, currentRuleVersion: 4, environmentName: "Staging", startDate: "2026-12-01",
  evaluations: [evaluation("Checkout E2E", "failed"), evaluation("API", "passed"), evaluation("Visual", "overridden", { override: { reason: "Accepted by owner", byName: "Dana", at: "2026-11-21T10:00:00Z", evaluation: { ruleVersion: 2, checks: CHECKS, quarantined: [] } } }), evaluation("Perf", "no-run")],
  cycles: [cycleSnap("Sprint 42")], gatePassed: false, fingerprint: "fp-1",
  ...over,
});
const decided = (over: Record<string, unknown> = {}) => ({
  decision: "go", reason: "Ship it, the owner agreed", at: "2026-11-25T09:30:00Z", byName: "Lee", gatePassed: false, ruleVersion: 2, currentRuleVersion: 4, environmentName: "Staging",
  evaluations: readiness().evaluations, cycles: [cycleSnap("Sprint 42", { status: "closed" })],
  ...over,
});

interface Call {
  method: string;
  path: string;
  body: any;
}
interface State {
  plan: unknown;
  readiness: unknown;
  me?: unknown;
  /** Answers POST /plans/PL1/decision. */
  decision?: (call: Call, state: State) => Response;
  readinessError?: boolean;
  plans?: unknown[];
}
function stub(initial: Partial<State> = {}) {
  const state: State = { plan: plan(), readiness: readiness(), ...initial };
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
      if (call.path === `/projects/${P}/plans`) return reply(200, state.plans ?? [state.plan]);
      if (call.path === "/plans/PL1" && call.method === "GET") return reply(200, state.plan);
      if (call.path === "/plans/PL1/baseline" && call.method === "GET") return reply(200, { frozen: true, frozenAt: frozen.frozenAt, frozenByName: null, count: 0, skipped: 0, items: [] });
      if (call.path === "/plans/PL1/readiness") return state.readinessError ? reply(500, { error: "internal" }) : reply(200, state.readiness);
      if (call.path === "/plans/PL1/decision" && call.method === "POST") {
        if (state.decision) return state.decision(call, state);
        state.plan = plan({ decision: decided({ decision: call.body.decision, reason: call.body.reason }) });
        return reply(201, state.plan);
      }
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

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const recordButton = () => screen.findByRole("button", { name: "Record decision" });
const openDialog = async () => {
  await userEvent.click(await recordButton());
  const box = await screen.findByRole("dialog", { name: "Record decision" });
  await within(box).findByRole("table", { name: "Gate per suite" });
  return box;
};
const reasonBox = (box: HTMLElement) => within(box).getByRole("textbox", { name: /Reason/ });
const submit = (box: HTMLElement) => within(box).getByRole("button", { name: "Record" }) as HTMLButtonElement;
const posts = (calls: Call[]) => calls.filter((call) => call.method === "POST" && call.path === "/plans/PL1/decision");

describe("AC76: who sees Record decision", () => {
  it("shows the button on a frozen, undecided plan for local mode and for quarantine.manage; with the section's own text", async () => {
    stub();
    mountPlan();
    expect(await recordButton()).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Decision" })).toBeTruthy();
    expect(screen.getByText(/No decision recorded\./)).toBeTruthy();
    cleanup();
    stub({ me: hosted(["quarantine.manage"]) });
    mountPlan();
    expect(await recordButton()).toBeTruthy();
  });

  it("hides it without quarantine.manage (a Member holding manual.execute, a role with nothing), for an external account, on an unfrozen plan and on a decided plan", async () => {
    const cases: Array<[string, Partial<State>]> = [
      ["a Member (manual.execute, no quarantine.manage)", { me: hosted(["manual.execute", "cases.write"]) }],
      ["a role with no permission", { me: hosted([]) }],
      ["an external account", { me: hosted(["quarantine.manage"], "external") }],
      ["an unfrozen plan", { plan: plan({ baseline: null }) }],
      ["a decided plan", { plan: plan({ decision: decided() }) }],
    ];
    for (const [label, state] of cases) {
      stub(state);
      mountPlan();
      await screen.findByRole("heading", { level: 1, name: "Release 2.4" });
      await screen.findByRole("heading", { name: "Decision" });
      expect(screen.queryByRole("button", { name: "Record decision" }), label).toBeNull();
      cleanup();
    }
  });

  it("an unfrozen plan says to freeze first", async () => {
    stub({ plan: plan({ baseline: null }) });
    mountPlan();
    expect(await screen.findByText(/Freeze the baseline first/)).toBeTruthy();
  });
});

describe("AC76: the Record decision dialog", () => {
  it("shows Go and No-go (no-go chosen), each suite's gate as text, the cycle counts that will be frozen, the environment and the rules version with the project's", async () => {
    const { calls } = stub();
    mountPlan();
    const box = await openDialog();
    const group = within(box).getByRole("group", { name: "Go or No-go" });
    const [go, noGo] = [within(group).getByRole("radio", { name: "Go" }) as HTMLInputElement, within(group).getByRole("radio", { name: "No-go" }) as HTMLInputElement];
    expect([go.checked, noGo.checked], "Go is never preselected").toEqual([false, true]);
    const gate = within(box).getByRole("table", { name: "Gate per suite" });
    const rows = within(gate).getAllByRole("row").slice(1);
    const by = (suite: string) => rows.find((row) => row.textContent!.includes(suite))!;
    expect(within(gate).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Suite", "Gate", "Run"]);
    expect(within(by("Checkout E2E")).getAllByRole("cell")[1]!.textContent).toMatch(/^Failed/);
    expect(within(by("API")).getAllByRole("cell")[1]!.textContent).toBe("Passed");
    expect(within(by("Visual")).getAllByRole("cell")[1]!.textContent).toMatch(/^Overridden/);
    expect(within(by("Perf")).getAllByRole("cell")[1]!.textContent).toBe("No run");
    const counts = within(box).getByRole("table", { name: "Cycle counts to be frozen" });
    expect(within(counts).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Cycle", "Status", "Passed", "Failed", "Blocked", "Skipped", "Untested"]);
    expect(within(within(counts).getAllByRole("row")[1]!).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["Sprint 42", "Open", "5", "1", "0", "0", "3"]);
    expect(box.textContent).toContain("Environment: Staging");
    expect(box.textContent).toContain("Exit criteria: rules v2 (project is at v4)");
    expect(calls.some((call) => call.path === "/plans/PL1/readiness"), "the live gate is read when the dialog opens").toBe(true);
    expect(posts(calls), "nothing is sent before Record").toHaveLength(0);
  });

  it("names the project's version only when it differs from the plan's", async () => {
    stub({ readiness: readiness({ ruleVersion: 4, currentRuleVersion: 4 }) });
    mountPlan();
    const box = await openDialog();
    expect(box.textContent).toContain("Exit criteria: rules v4");
    expect(box.textContent).not.toContain("project is at");
  });

  it("keeps Record unavailable until the reason has 10 characters (trimmed), is available at 10 and 500, and again unavailable at 501", async () => {
    const { calls } = stub();
    mountPlan();
    const box = await openDialog();
    expect(submit(box).disabled, "empty").toBe(true);
    fireEvent.change(reasonBox(box), { target: { value: "123456789" } });
    expect(submit(box).disabled, "9 characters").toBe(true);
    fireEvent.change(reasonBox(box), { target: { value: "   12345   " } });
    expect(submit(box).disabled, "5 characters between spaces").toBe(true);
    fireEvent.change(reasonBox(box), { target: { value: "1234567890" } });
    expect(submit(box).disabled, "10 characters").toBe(false);
    fireEvent.change(reasonBox(box), { target: { value: "x".repeat(500) } });
    expect(submit(box).disabled, "500 characters").toBe(false);
    fireEvent.change(reasonBox(box), { target: { value: "x".repeat(501) } });
    expect(submit(box).disabled, "501 characters").toBe(true);
    expect(posts(calls)).toHaveLength(0);
  });

  it("keeps Record unavailable while the gate state loads, and offers Try again when it cannot load", async () => {
    stub({ readinessError: true });
    mountPlan();
    await userEvent.click(await recordButton());
    const box = await screen.findByRole("dialog", { name: "Record decision" });
    fireEvent.change(reasonBox(box), { target: { value: "A long enough reason" } });
    expect(await within(box).findByRole("button", { name: "Try again" })).toBeTruthy();
    expect(submit(box).disabled, "no gate state, no decision").toBe(true);
  });

  it("sends the choice, the trimmed reason and the fingerprint it showed; then shows the decision, announces it and puts the focus on the decision box", async () => {
    const { calls } = stub();
    mountPlan();
    const box = await openDialog();
    await userEvent.click(within(box).getByRole("radio", { name: "Go" }));
    fireEvent.change(reasonBox(box), { target: { value: "  Ship it, the owner agreed  " } });
    fireEvent.click(submit(box));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.body).toEqual({ decision: "go", reason: "Ship it, the owner agreed", fingerprint: "fp-1" });
    // The gate failed (the stub answers gatePassed false), so the notice does not read as a plain Go.
    expect((await screen.findAllByText("Decision recorded: Go despite a failed gate")).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("status").some((region) => region.textContent === "Decision recorded: Go despite a failed gate")).toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "Record decision" }), "a decided plan offers no second decision").toBeNull();
    const group = screen.getByRole("group", { name: "Release decision" });
    await waitFor(() => expect(document.activeElement).toBe(group));
    expect(within(group).getByText("Ship it, the owner agreed")).toBeTruthy();
  });

  it("the default choice is No-go and is what is sent when the person only types a reason", async () => {
    const { calls } = stub();
    mountPlan();
    const box = await openDialog();
    fireEvent.change(reasonBox(box), { target: { value: "Not ready for release" } });
    fireEvent.click(submit(box));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.body.decision).toBe("no-go");
  });

  it("says 'Go despite a failed gate' while Go is chosen on a failed gate, and not for No-go or when the gate passed", async () => {
    stub();
    mountPlan();
    const box = await openDialog();
    expect(box.textContent).not.toContain("Go despite a failed gate");
    await userEvent.click(within(box).getByRole("radio", { name: "Go" }));
    expect(box.textContent).toContain("Go despite a failed gate: the record says so.");
    await userEvent.click(within(box).getByRole("radio", { name: "No-go" }));
    expect(box.textContent).not.toContain("Go despite a failed gate");
    cleanup();
    stub({ readiness: readiness({ gatePassed: true, evaluations: [evaluation("API", "passed")] }) });
    mountPlan();
    const clean = await openDialog();
    await userEvent.click(within(clean).getByRole("radio", { name: "Go" }));
    expect(clean.textContent).not.toContain("Go despite a failed gate");
  });

  it("a changed gate (409 evaluation-changed) shows the message, reloads the readiness and the next Record sends the new fingerprint", async () => {
    let attempt = 0;
    const { calls } = stub({
      decision: (_call, current) => {
        attempt += 1;
        if (attempt === 1) {
          current.readiness = readiness({ fingerprint: "fp-2", evaluations: [evaluation("Checkout E2E", "passed")], gatePassed: true });
          return reply(409, { error: "evaluation-changed" });
        }
        current.plan = plan({ decision: decided({ gatePassed: true }) });
        return reply(201, current.plan);
      },
    });
    mountPlan();
    const box = await openDialog();
    fireEvent.change(reasonBox(box), { target: { value: "Ship it, the owner agreed" } });
    const reads = () => calls.filter((call) => call.path === "/plans/PL1/readiness").length;
    const before = reads();
    fireEvent.click(submit(box));
    expect(await within(box).findByText("The gate changed since you opened this. Review it again.")).toBeTruthy();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    const gate = await within(box).findByRole("table", { name: "Gate per suite" });
    await waitFor(() => expect(within(gate).getAllByRole("row").slice(1)).toHaveLength(1));
    await waitFor(() => expect(submit(box).disabled).toBe(false));
    fireEvent.click(submit(box));
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(posts(calls).map((call) => call.body.fingerprint)).toEqual(["fp-1", "fp-2"]);
    expect((await screen.findAllByText(/Decision recorded/)).length).toBeGreaterThan(0);
  });

  it("409 already-decided and 409 baseline-missing say so in plain words, not by code", async () => {
    for (const [code, text] of [
      ["already-decided", "A decision is already recorded for this plan. The plan is loaded; close this to read it."],
      ["baseline-missing", "Freeze the baseline before you record a decision."],
      ["environment-missing", "This plan has no environment, so there is no gate to judge."],
    ] as const) {
      stub({ decision: () => reply(409, { error: code }) });
      mountPlan();
      const box = await openDialog();
      fireEvent.change(reasonBox(box), { target: { value: "Ship it, the owner agreed" } });
      fireEvent.click(submit(box));
      const alert = await within(box).findByRole("alert");
      expect(alert.textContent, code).toContain(text);
      expect(alert.textContent).not.toContain(code);
      cleanup();
    }
  });
});

describe("AC76: the decided plan", () => {
  it("shows outcome, time, person, environment, reason, the rules version it used, the frozen gate and the cycle totals as text", async () => {
    stub({ plan: plan({ decision: decided() }) });
    mountPlan();
    const group = await screen.findByRole("group", { name: "Release decision" });
    const text = group.textContent!;
    for (const word of ["Outcome", "Go", "Recorded", "By", "Lee", "Environment", "Staging", "Reason", "Ship it, the owner agreed"]) expect(text, word).toContain(word);
    expect(text).toContain("Exit criteria: rules v2 (project is at v4)");
    const gate = within(group).getByRole("table", { name: "Gate when decided" });
    expect(within(gate).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[1]!.textContent!.split(/(?=Not met)|(?=Overridden)/)[0])).toEqual(["Failed", "Passed", "Overridden", "No run"]);
    expect(gate.textContent).toContain("Accepted by owner");
    expect(gate.textContent).toContain("Dana");
    const cycles = within(group).getByRole("table", { name: "Cycle totals when decided" });
    expect(within(within(cycles).getAllByRole("row")[1]!).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["Sprint 42", "Closed", "5", "1", "0", "0", "3"]);
  });

  it("marks a go on a failed gate with 'Go despite a failed gate'; a no-go and a go on a passed gate carry no such mark", async () => {
    const badge = async (decision: Record<string, unknown>) => {
      stub({ plan: plan({ decision: decided(decision) }) });
      mountPlan();
      const group = await screen.findByRole("group", { name: "Release decision" });
      const found = group.textContent!.includes("Go despite a failed gate");
      cleanup();
      return found;
    };
    expect(await badge({ decision: "go", gatePassed: false })).toBe(true);
    expect(await badge({ decision: "no-go", gatePassed: false })).toBe(false);
    expect(await badge({ decision: "go", gatePassed: true })).toBe(false);
  });

  it("reads '—' for a person that is withheld (external account) and prints a reason as text, not markup", async () => {
    const hostile = "<b>bold</b> <img src=x onerror=alert(1)> =HYPERLINK(1)\nsecond line";
    stub({ me: hosted([], "external"), plan: plan({ decision: decided({ byName: null, reason: hostile }) }) });
    mountPlan();
    const group = await screen.findByRole("group", { name: "Release decision" });
    expect(within(group).getByText("By").nextElementSibling!.textContent).toBe("—");
    expect(group.querySelector("b, img")).toBeNull();
    expect(group.textContent).toContain(hostile);
    expect(screen.queryByRole("button", { name: "Record decision" })).toBeNull();
  });

  it("a plan whose rules version equals the project's shows no '(project is at …)'", async () => {
    stub({ plan: plan({ decision: decided({ ruleVersion: 4, currentRuleVersion: 4 }) }) });
    mountPlan();
    const group = await screen.findByRole("group", { name: "Release decision" });
    expect(group.textContent).toContain("Exit criteria: rules v4");
    expect(group.textContent).not.toContain("project is at");
  });
});

describe("TB-075c round 2: the Run column, the read-only decided plan and the New cycle dialogs", () => {
  it("the dialog and the decided view show a Run column for each suite (which run was judged), and a suite with no run reads No run there", async () => {
    stub({ plan: plan({ decision: decided() }) });
    mountPlan();
    const group = await screen.findByRole("group", { name: "Release decision" });
    const headers = (table: HTMLElement) => within(table).getAllByRole("columnheader").map((cell) => cell.textContent);
    const decidedGate = within(group).getByRole("table", { name: "Gate when decided" });
    expect(headers(decidedGate)).toEqual(["Suite", "Gate", "Run"]);
    const row = (table: HTMLElement, suite: string) => within(table).getAllByRole("row").find((item) => item.textContent!.includes(suite))!;
    expect(within(row(decidedGate, "API")).getAllByRole("cell")[2]!.textContent, "the run's total shows").toContain("12");
    expect(within(row(decidedGate, "Perf")).getAllByRole("cell")[1]!.textContent).toBe("No run");
    cleanup();
    stub();
    mountPlan();
    const box = await openDialog();
    const live = within(box).getByRole("table", { name: "Gate per suite" });
    expect(headers(live)).toEqual(["Suite", "Gate", "Run"]);
    expect(within(row(live, "Checkout E2E")).getAllByRole("cell")[2]!.textContent).toContain("12");
  });

  it("a decided plan's form is read-only with the note and offers no Save; an undecided plan's form is editable", async () => {
    stub({ plan: plan({ decision: decided() }) });
    mountPlan();
    expect(await screen.findByText("This plan has a recorded decision, so it can no longer be edited. Create a revision for further work.")).toBeTruthy();
    for (const name of ["Name", "Description"]) {
      const box = (await screen.findByRole("textbox", { name })) as HTMLInputElement;
      expect(box.readOnly || box.disabled, name).toBe(true);
    }
    expect(screen.queryByRole("button", { name: "Save plan" })).toBeNull();
    cleanup();
    stub();
    mountPlan();
    const name = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
    expect(name.readOnly || name.disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Save plan" })).toBeTruthy();
    expect(screen.queryByText(/can no longer be edited/)).toBeNull();
  });

  it("on the plan page New cycle for a decided plan says why and Create cycle is disabled", async () => {
    stub({ plan: plan({ decision: decided() }) });
    mountPlan();
    await userEvent.click(await screen.findByRole("button", { name: "New cycle" }));
    const box = await screen.findByRole("dialog", { name: "New cycle" });
    expect(within(box).getByText("This plan has a recorded decision, so it takes no new cycle and cannot be deleted. Create a revision for further work.")).toBeTruthy();
    expect((within(box).getByRole("button", { name: "Create cycle" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("on Manual QC the New cycle dialog labels a decided plan '(decided)', shows the plan-decided text and disables Create cycle only for it; closing resets the plan to None", async () => {
    stub({ plans: [plan({ id: "PL1", name: "Release 2.4", decision: decided() }), plan({ id: "PL9", name: "Release 2.6", decision: null })] });
    mount(<ManualPage />);
    const open = async () => {
      await userEvent.click((await screen.findAllByRole("button", { name: "New cycle" }))[0]!);
      return screen.findByRole("dialog", { name: "New cycle" });
    };
    // The Plan select comes first among the dialog's selects (Plan, Environment, Module, Tag, Priority).
    const trigger = (box: HTMLElement) => within(box).getAllByRole("button").filter((button) => button.getAttribute("aria-haspopup") === "listbox")[0]!;
    const create = (box: HTMLElement) => within(box).getByRole("button", { name: "Create cycle" }) as HTMLButtonElement;
    const refusal = "This plan has a recorded decision, so it takes no new cycle and cannot be deleted. Create a revision for further work.";
    let box = await open();
    expect(trigger(box).textContent).toContain("None");
    expect(create(box).disabled).toBe(false);
    await userEvent.click(trigger(box));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["None", "Release 2.4 (decided)", "Release 2.6"]);
    await userEvent.click(screen.getByRole("option", { name: "Release 2.4 (decided)" }));
    expect(within(box).getByText(refusal)).toBeTruthy();
    expect(create(box).disabled).toBe(true);
    // An undecided plan takes a cycle.
    await userEvent.click(trigger(box));
    await userEvent.click(await screen.findByRole("option", { name: "Release 2.6" }));
    expect(within(box).queryByText(refusal)).toBeNull();
    expect(create(box).disabled).toBe(false);
    // Choose the decided plan again, cancel, reopen: the plan is None and Create is available.
    await userEvent.click(trigger(box));
    await userEvent.click(await screen.findByRole("option", { name: "Release 2.4 (decided)" }));
    await userEvent.click(within(box).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    box = await open();
    expect(trigger(box).textContent).toContain("None");
    expect(within(box).queryByText(refusal)).toBeNull();
    expect(create(box).disabled).toBe(false);
  });

  it("the Run column says where each run came from and how much it held: native with its target, CI upload, imported, singular result, and a dash for no run", async () => {
    const evaluations = [
      evaluation("Native", "passed", { source: "native", target: "all", total: 120 }),
      evaluation("Uploaded", "passed", { source: "ingest", target: "", total: 85 }),
      evaluation("Imported", "passed", { source: "legacy", target: "", total: 3 }),
      evaluation("Single", "passed", { source: "native", target: "smoke", total: 1 }),
      evaluation("Bare", "passed", { source: undefined, target: undefined, total: 7 }),
      evaluation("Idle", "no-run"),
    ];
    stub({ plan: plan({ decision: decided({ evaluations }) }) });
    mountPlan();
    const group = await screen.findByRole("group", { name: "Release decision" });
    const gate = within(group).getByRole("table", { name: "Gate when decided" });
    const cells = (suite: string) => within(within(gate).getAllByRole("row").slice(1).find((row) => within(row).getAllByRole("cell")[0]!.textContent === suite)!).getAllByRole("cell").map((cell) => cell.textContent);
    expect(cells("Native")).toEqual(["Native", "Passed", "native · all · 120 results"]);
    expect(cells("Uploaded")).toEqual(["Uploaded", "Passed", "CI upload · 85 results"]);
    expect(cells("Imported")[2]).toBe("imported · 3 results");
    expect(cells("Single")[2]).toBe("native · smoke · 1 result");
    expect(cells("Bare")[2]).toBe("7 results");
    expect(cells("Idle")).toEqual(["Idle", "No run", "—"]);
  });

  it("the decision's notice names a go on a failed gate; a no-go reads plainly", async () => {
    for (const [choice, gatePassed, text] of [["go", false, "Decision recorded: Go despite a failed gate"], ["no-go", false, "Decision recorded: No-go"], ["go", true, "Decision recorded: Go"]] as const) {
      stub({ decision: (call, current) => ((current.plan = plan({ decision: decided({ decision: call.body.decision, gatePassed }) })), reply(201, current.plan)) });
      mountPlan();
      const box = await openDialog();
      await userEvent.click(within(box).getByRole("radio", { name: choice === "go" ? "Go" : "No-go" }));
      fireEvent.change(reasonBox(box), { target: { value: "A long enough reason" } });
      fireEvent.click(submit(box));
      expect((await screen.findAllByText(text)).length, text).toBeGreaterThan(0);
      cleanup();
    }
  });
});

// ---------------------------------------------------------------- the Reports page: the plan choice (77c)

const PLANS = [plan({ id: "PL1", name: "Release 2.4" }), plan({ id: "PL2", name: "Release 2.5", decision: null })];
const download = () => userEvent.click(screen.getByRole("button", { name: "Download HTML" }));
async function exportRequests(open: string, choose?: string) {
  const exported: string[] = [];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  stub({ plans: PLANS });
  const inner = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/reports/")) {
      exported.push(String(url));
      return new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html", "Content-Disposition": 'attachment; filename="report.html"' } });
    }
    return inner(url, init);
  }));
  mount(<ReportsPage />);
  if (choose) {
    const trigger = (await screen.findAllByRole("button", { name: /Plan/ })).find((button) => button.getAttribute("aria-haspopup") === "listbox")!;
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole("option", { name: choose }));
  }
  await userEvent.click(await screen.findByRole("button", { name: open }));
  await screen.findByRole("dialog");
  await download();
  await waitFor(() => expect(exported).toHaveLength(1));
  return exported[0]!;
}

describe("AC77c: the plan choice on the Release readiness report", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:test");
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    delete (URL as { createObjectURL?: unknown }).createObjectURL;
    delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
  });

  it("offers 'No plan' as the default with the project's plans, and the export carries no planId when none is chosen", async () => {
    stub({ plans: PLANS });
    mount(<ReportsPage />);
    const trigger = (await screen.findAllByRole("button", { name: /Plan/ })).find((button) => button.getAttribute("aria-haspopup") === "listbox")!;
    expect(trigger.textContent).toContain("No plan");
    await userEvent.click(trigger);
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["No plan", "Release 2.4", "Release 2.5"]);
    cleanup();
    const url = new URL(await exportRequests("Export Release readiness report"), "http://localhost");
    expect(url.pathname).toBe(`/api/v1/projects/${P}/reports/gate`);
    expect(url.searchParams.has("planId")).toBe(false);
  });

  it("the export carries the chosen plan as planId, and only the Release readiness report does", async () => {
    const url = new URL(await exportRequests("Export Release readiness report", "Release 2.5"), "http://localhost");
    expect(url.pathname).toBe(`/api/v1/projects/${P}/reports/gate`);
    expect(url.searchParams.get("planId")).toBe("PL2");
    expect(url.searchParams.get("format")).toBe("html");
    cleanup();
    const summary = new URL(await exportRequests("Export Test summary report"), "http://localhost");
    expect(summary.searchParams.has("planId")).toBe(false);
  });

  it("a project without plans shows no Plan choice", async () => {
    stub({ plans: [] });
    mount(<ReportsPage />);
    await screen.findByRole("button", { name: "Export Release readiness report" });
    expect(screen.queryAllByRole("button", { name: /Plan/ }).filter((button) => button.getAttribute("aria-haspopup") === "listbox")).toHaveLength(0);
  });
});
