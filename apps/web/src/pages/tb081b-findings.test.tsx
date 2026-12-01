import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { Integrations } from "./integrations";
import { PlanPage } from "./plan";
import { RunPage } from "./run";

// TB-081b (ADR 0069) acceptance, page level: AC55 (the open-high-findings check in the run page gate table, the override's frozen
// checks and the plan page, labelled, never the raw key), AC46 and AC47 (the rules form checkbox sends the key only when checked,
// a version without it opens unchecked), and the Release gate list line. The rule itself is proven in apps/server and
// packages/core; the findings page and dialog are F1's findings.test.tsx. There is no axe in jsdom: the axe sweep of the screens
// runs in apps/web/e2e/tb081b-findings.spec.ts.

const P = "P1";
const LABEL = "No open high findings";
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const LOCAL_ME = { mode: "local", user: null, projects: null, permissions: [] };
type Check = { rule: string; limit: number | boolean | null; actual: number | string | null; met: boolean };
const FOUR_CHECKS: Check[] = [
  { rule: "maxFailed", limit: 0, actual: 0, met: true },
  { rule: "minPassRate", limit: null, actual: 100, met: true },
  { rule: "maxFlaky", limit: null, actual: 0, met: true },
  { rule: "requireEnvironment", limit: false, actual: "Staging", met: true },
];
const OPEN = (actual: number): Check => ({ rule: "noOpenHighFindings", limit: 0, actual, met: actual === 0 });
const gateBody = (checks: Check[], over: Record<string, unknown> = {}) => ({
  passed: checks.every((check) => check.met), blockingFailures: 0, quarantinedFailures: 0, quarantined: [], ruleVersion: 3, fingerprint: "fp-1", evaluatedAt: "2026-12-01T10:00:00Z",
  checks, decision: checks.every((check) => check.met) ? "passed" : "failed", override: null as unknown, ...over,
});
const RUN = {
  id: "R1", projectId: P, suiteId: "S1", suiteKind: "playwright", label: "Checkout", target: "all", environmentId: null, status: "passed", errorCode: null, rerunOf: null,
  caseFilter: null, source: "native", createdAt: "2026-12-01T09:00:00Z", startedAt: null, finishedAt: "2026-12-01T09:00:01Z",
  total: 4, passed: 4, failed: 0, skipped: 0, flaky: 0, durationMs: 1000,
};
const COMPARISON = { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

function stubRun(gate: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(LOCAL_ME);
      if (path === "/runs/R1") return reply(RUN);
      if (path === "/runs/R1/gate") return reply(gate);
      if (path === "/runs/R1/load") return reply({ scenarios: [] });
      if (path === "/runs/R1/performance") return reply({ applicable: false, truncated: false, urls: [] });
      if (path.endsWith("/events") || path.endsWith("/environments")) return reply([]);
      if (path.endsWith("/compare")) return reply(COMPARISON);
      if (path.includes("/results")) return reply({ items: [], total: 0 });
      return reply({});
    }),
  );
}
const renderRun = () =>
  render(
    <MeProvider>
      <RunPage runId="R1" />
    </MeProvider>,
  );
const gatePanel = async () => (await screen.findByRole("heading", { name: "Release gate" })).closest("section")!;
const rowsOf = (table: HTMLElement) => within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("rowheader").concat(within(row).getAllByRole("gridcell")).map((cell) => cell.textContent));
// The grid renders before its rows: wait for a data row before reading them.
const gridOf = async (scope: HTMLElement, name: string) => {
  const grid = await within(scope).findByRole("grid", { name });
  await waitFor(() => expect(within(grid).getAllByRole("row").length).toBeGreaterThan(1));
  return grid;
};

describe("Run page: the open high findings check in the Release gate table (AC55)", () => {
  it.each([
    ["one open", OPEN(1), [LABEL, "0", "1", "Not met"]],
    ["several open", OPEN(12), [LABEL, "0", "12", "Not met"]],
    ["none open", OPEN(0), [LABEL, "0", "0", "Met"]],
  ])("%s: label, limit 0, the number and the word Met or Not met after the four rules; never the raw key", async (_why, check, expected) => {
    stubRun(gateBody([...FOUR_CHECKS, check]));
    renderRun();
    const section = await gatePanel();
    const rows = rowsOf(await gridOf(section, "Gate checks"));
    expect(rows.map((row) => row[0])).toEqual(["Blocking failures", "Pass rate", "Flaky passes", "Environment recorded", LABEL]);
    expect(rows[4]).toEqual(expected);
    expect(section.textContent).not.toContain("noOpenHighFindings");
  });

  it("a gate without the check (the rule is off) shows the four rules and does not mention findings", async () => {
    stubRun(gateBody(FOUR_CHECKS));
    renderRun();
    const section = await gatePanel();
    const rows = rowsOf(await gridOf(section, "Gate checks"));
    expect(rows.map((row) => row[0])).toEqual(["Blocking failures", "Pass rate", "Flaky passes", "Environment recorded"]);
    expect(section.textContent).not.toMatch(/open high findings/i);
  });

  it("the check sits after the load check when both are on, and shows no link to the register", async () => {
    stubRun(gateBody([...FOUR_CHECKS, { rule: "loadThresholds", limit: 0, actual: 0, met: true }, OPEN(2)]));
    renderRun();
    const section = await gatePanel();
    const rows = rowsOf(await gridOf(section, "Gate checks"));
    expect(rows.slice(-2).map((row) => row[0])).toEqual(["Load thresholds", LABEL]);
    expect(within(await gridOf(section, "Gate checks")).queryByRole("link")).toBeNull();
  });

  it("the checks an override saw carry the check with the same label, and the live read may differ", async () => {
    const override = { reason: "Accepted for the release by the owner", byName: "Dana", at: "2026-12-01T11:00:00Z", evaluation: { ruleVersion: 2, checks: [...FOUR_CHECKS, OPEN(1)], quarantined: [] } };
    stubRun(gateBody([...FOUR_CHECKS, OPEN(2)], { decision: "failed", override }));
    renderRun();
    const section = await gatePanel();
    const frozen = await gridOf(section, "Checks when overridden");
    expect(rowsOf(frozen).at(-1)).toEqual([LABEL, "0", "1", "Not met"]);
    expect(rowsOf(await gridOf(section, "Gate checks")).at(-1)).toEqual([LABEL, "0", "2", "Not met"]);
    expect(section.textContent).not.toContain("noOpenHighFindings");
  });
});

// ---------------------------------------------------------------- the rules form

const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const BASE_RULES = { maxFailed: 2, minPassRate: 95, maxFlaky: null, requireEnvironment: true };
const VERSION = (version: number, rules: Record<string, unknown> = BASE_RULES) => ({ version, rules, note: "Before the release", createdAt: "2026-11-18T08:00:00Z", createdByName: "dana" });

function stubIntegrations(options: { current?: unknown; history?: unknown; put?: { status: number; body: unknown }; me?: unknown } = {}) {
  const puts: Array<{ baseVersion: number; rules: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(options.me ?? LOCAL_ME);
      if (path === `/projects/${P}/gate-rules` && init?.method === "PUT") {
        puts.push(JSON.parse(String(init.body)));
        return reply(options.put?.body ?? VERSION(2), options.put?.status ?? 200);
      }
      if (path === `/projects/${P}/gate-rules`) return reply(options.current ?? VERSION(1));
      if (path === `/projects/${P}/gate-rules/history`) return reply(options.history ?? [VERSION(1)]);
      if (path.endsWith("/tracker")) return reply(null);
      return reply([]);
    }),
  );
  return puts;
}
const renderIntegrations = () =>
  render(
    <MeProvider>
      <Integrations projectId={P} />
    </MeProvider>,
  );
const releaseGate = async () => (await screen.findByRole("heading", { name: "Release gate" })).closest("section")!;
const openForm = async () => {
  await userEvent.click(await within(await releaseGate()).findByRole("button", { name: "Edit rules" }));
  return screen.findByRole("dialog", { name: "Edit release gate rules" });
};
const box = (dialog: HTMLElement) => within(dialog).getByRole("checkbox", { name: LABEL }) as HTMLInputElement;
const save = (dialog: HTMLElement) => userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));

describe("Integrations tab: the No open high findings checkbox (AC46, AC47)", () => {
  it("a version without the key opens it unchecked; checked sends noOpenHighFindings true next to the four rules", async () => {
    const puts = stubIntegrations({ put: { status: 200, body: VERSION(2, { ...BASE_RULES, noOpenHighFindings: true }) } });
    renderIntegrations();
    const dialog = await openForm();
    expect(box(dialog).checked).toBe(false);
    expect(box(dialog).getAttribute("aria-describedby") ?? dialog.textContent, "the checkbox has its help").toBeTruthy();
    await userEvent.click(box(dialog));
    expect(box(dialog).checked).toBe(true);
    await save(dialog);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({ baseVersion: 1, rules: { ...BASE_RULES, noOpenHighFindings: true } });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit release gate rules" })).toBeNull());
  });

  it("left unchecked the key is omitted, so the body is today's four rules", async () => {
    const puts = stubIntegrations();
    renderIntegrations();
    await save(await openForm());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.rules).toEqual(BASE_RULES);
    expect("noOpenHighFindings" in puts[0]!.rules).toBe(false);
  });

  it("a version that had it opens checked; clearing the box omits the key", async () => {
    const on = { ...BASE_RULES, noOpenHighFindings: true };
    const puts = stubIntegrations({ current: VERSION(3, on), history: [VERSION(3, on)] });
    renderIntegrations();
    const dialog = await openForm();
    expect(box(dialog).checked).toBe(true);
    await userEvent.click(box(dialog));
    await save(dialog);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({ baseVersion: 3 });
    expect("noOpenHighFindings" in puts[0]!.rules).toBe(false);
  });

  it("the load and findings boxes are independent: both checked send both keys", async () => {
    const puts = stubIntegrations();
    renderIntegrations();
    const dialog = await openForm();
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Load thresholds met" }));
    await userEvent.click(box(dialog));
    await save(dialog);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.rules).toMatchObject({ ...BASE_RULES, loadThresholds: true, noOpenHighFindings: true });
  });

  it("409 version-changed and a 400 keep the dialog open with the box as typed", async () => {
    for (const [status, body] of [[409, { error: "version-changed" }], [400, { error: "invalid", field: "rules.noOpenHighFindings" }]] as const) {
      stubIntegrations({ put: { status, body } });
      renderIntegrations();
      const dialog = await openForm();
      await userEvent.click(box(dialog));
      await save(dialog);
      expect(await within(dialog).findByRole("alert")).toBeTruthy();
      expect(screen.getByRole("dialog", { name: "Edit release gate rules" })).toBeTruthy();
      expect(box(dialog).checked, String(status)).toBe(true);
      cleanup();
    }
  });

  it("the Release gate list says checked or not checked and never the raw key", async () => {
    stubIntegrations({ current: VERSION(2, { ...BASE_RULES, noOpenHighFindings: true }), history: [VERSION(2, { ...BASE_RULES, noOpenHighFindings: true }), VERSION(1)] });
    renderIntegrations();
    const section = await releaseGate();
    expect(await within(section).findByText(`${LABEL}: checked`)).toBeTruthy();
    expect(section.textContent).not.toContain("noOpenHighFindings");
    cleanup();
    stubIntegrations();
    renderIntegrations();
    expect(await within(await releaseGate()).findByText(`${LABEL}: not checked`)).toBeTruthy();
  });

  it("a person without settings.manage reads the line and has no checkbox", async () => {
    stubIntegrations({ me: { mode: "hosted", user: USER, projects: { [P]: ["runs.start"] }, permissions: [] }, current: VERSION(2, { ...BASE_RULES, noOpenHighFindings: true }) });
    renderIntegrations();
    const section = await releaseGate();
    expect(await within(section).findByText(`${LABEL}: checked`)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Edit rules" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: LABEL })).toBeNull();
  });
});

// ---------------------------------------------------------------- the plan page

const PLAN_P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: PLAN_P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const frozenBaseline = { frozenAt: "2026-12-01T10:00:00Z", frozenByName: null, caseCount: 4, skipped: 0 };
const OFF = { maxFailed: 2, minPassRate: 90, maxFlaky: null, requireEnvironment: false };
const plan = (rules: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  id: "PL1", projectId: PLAN_P, name: "Release 2.4", description: "", createdAt: "2026-11-01T09:00:00Z", scope: { caseKeys: ["A-1"], folders: [] },
  environmentId: "env-1", environmentName: "Staging", environmentDeleted: false, startDate: "2026-12-01", endDate: "2026-12-15", exitRuleVersion: 2,
  exitCriteria: { version: 2, rules }, currentRuleVersion: 2, editCount: 0, revisionOf: null, baseline: frozenBaseline, decision: null, ...over,
});
function stubPlan(current: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      if (path === "/me") return reply(LOCAL_ME);
      if (path === "/projects") return reply([PROJECT]);
      if (path === "/projects/" + PLAN_P) return reply(PROJECT);
      if (path.endsWith("/summary")) return reply({ error: "not-found" }, 404);
      if (path.endsWith("/live")) return reply({ active: null, queued: [] });
      if (path === `/projects/${PLAN_P}/plans`) return reply([current]);
      if (path === "/plans/PL1" && method === "GET") return reply(current);
      if (path === "/plans/PL1/baseline") return reply({ frozen: true, frozenAt: frozenBaseline.frozenAt, frozenByName: null, count: 0, skipped: 0, items: [] });
      if (path === "/plans/PL1/readiness") return reply({ ruleVersion: 2, currentRuleVersion: 2, environmentName: "Staging", startDate: "2026-12-01", evaluations: [], cycles: [], gatePassed: true, fingerprint: "fp" });
      return reply([]);
    }),
  );
}
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mountPlan = () =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <PlanPage planId="PL1" />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );

describe("Plan page: exit criteria and frozen evaluations (AC55)", () => {
  it("the exit criteria names the rule when the pinned version has it, and not otherwise", async () => {
    Element.prototype.scrollIntoView = () => {};
    stubPlan(plan({ ...OFF, noOpenHighFindings: true }));
    mountPlan();
    await waitFor(() => expect(document.body.textContent).toContain("Pinned to v2"));
    expect(document.body.textContent).toContain(LABEL);
    expect(document.body.textContent).not.toContain("noOpenHighFindings");
    cleanup();
    stubPlan(plan(OFF));
    mountPlan();
    await waitFor(() => expect(document.body.textContent).toContain("Pinned to v2"));
    expect(document.body.textContent).not.toMatch(/open high findings/i);
  });

  it("a decision recorded with a failed findings check names it with its number in the frozen gate; no raw key", async () => {
    Element.prototype.scrollIntoView = () => {};
    const evaluation = { suiteId: "s-1", suite: "Findings suite", runId: "RUN-1", source: "native", target: "all", total: 4, ruleVersion: 2, checks: [...FOUR_CHECKS, OPEN(3)], quarantined: [], decision: "failed", override: null };
    stubPlan(plan({ ...OFF, noOpenHighFindings: true }, { decision: { decision: "no-go", reason: "Open high findings", at: "2026-12-01T09:30:00Z", byName: "Lee", gatePassed: false, ruleVersion: 2, currentRuleVersion: 2, environmentName: "Staging", evaluations: [evaluation], cycles: [] } }));
    mountPlan();
    const group = await screen.findByRole("group", { name: "Release decision" });
    expect(within(group).getByRole("table", { name: "Gate when decided" }).textContent).toContain(`Not met: ${LABEL}: 3`);
    expect(group.textContent).not.toContain("noOpenHighFindings");
  });
});
