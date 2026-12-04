import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { Integrations } from "./integrations";
import { PlanPage } from "./plan";
import { RunPage } from "./run";
import { LoadPanel } from "./run-load";

// TB-082 (ADR 0066) acceptance, page level: AC29 (the load check in the run page gate table, labelled, never the raw key), AC39 (an
// import on the run page reads the gate again), the rules form checkbox (set, cleared, kept on a 409), the Release gate list and
// history lines, and the plan page labels (AC28). The panel itself is covered in run-load.test.tsx; the rules in packages/core and
// apps/server. There is no axe in jsdom: the axe sweep of the screen runs in apps/web/e2e/tb082-load.spec.ts.

const P = "P1";
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const LOCAL_ME = { mode: "local", user: null, projects: null, permissions: [] };
type Check = { rule: string; limit: number | boolean | null; actual: number | string | null; met: boolean };
const FOUR_CHECKS: Check[] = [
  { rule: "maxFailed", limit: 0, actual: 0, met: true },
  { rule: "minPassRate", limit: null, actual: 100, met: true },
  { rule: "maxFlaky", limit: null, actual: 0, met: true },
  { rule: "requireEnvironment", limit: false, actual: "Staging", met: true },
];
const LOAD = (actual: number | null, met = false): Check => ({ rule: "loadThresholds", limit: 0, actual, met });
const gateBody = (checks: Check[], over: Record<string, unknown> = {}) => ({
  passed: checks.every((check) => check.met), blockingFailures: 0, quarantinedFailures: 0, quarantined: [], ruleVersion: 3, fingerprint: "fp-1", evaluatedAt: "2026-11-20T10:00:00Z",
  checks, decision: checks.every((check) => check.met) ? "passed" : "failed", override: null as unknown, ...over,
});
const RUN = {
  id: "R1", projectId: P, suiteId: "S1", suiteKind: "playwright", label: "Checkout", target: "all", environmentId: null, status: "passed", errorCode: null, rerunOf: null,
  caseFilter: null, source: "native", createdAt: "2026-11-20T09:00:00Z", startedAt: null, finishedAt: "2026-11-20T09:00:01Z",
  total: 4, passed: 4, failed: 0, skipped: 0, flaky: 0, durationMs: 1000,
};
const COMPARISON = { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] };
const PANEL = { scenarios: [{ name: "checkout", occurrence: 1, thresholds: [{ name: "p95", ok: false }], rows: [{ runId: "R1", createdAt: "2026-11-20T09:00:00Z", environmentName: null, values: { requests: 10, errorRate: 0.01, avgMs: 1, p95Ms: 2, p99Ms: 3, requestsPerSecond: 4 }, breached: 1, thresholdCount: 1, previous: null, drops: [] }] }] };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

/** The run page; `gates` are the answers of successive gate reads (the last one repeats). */
function stubRun(gates: unknown[], options: { run?: Record<string, unknown>; load?: unknown } = {}) {
  let gateReads = 0;
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      calls.push((init?.method ?? "GET") + " " + path);
      if (path === "/me") return reply(LOCAL_ME);
      if (path === "/runs/R1") return reply({ ...RUN, ...options.run });
      if (path === "/runs/R1/gate") return reply(gates[Math.min(gateReads++, gates.length - 1)]);
      if (path === "/runs/R1/load" && init?.method === "POST") return reply(PANEL, 201);
      if (path === "/runs/R1/load") return reply(options.load ?? { scenarios: [] });
      if (path === "/runs/R1/performance") return reply({ applicable: false, truncated: false, urls: [] });
      if (path.endsWith("/events") || path.endsWith("/environments")) return reply([]);
      if (path.endsWith("/compare")) return reply(COMPARISON);
      if (path.includes("/results")) return reply({ items: [], total: 0 });
      return reply({});
    }),
  );
  return { calls, gateReads: () => gateReads };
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

describe("Run page: the load check in the Release gate table (AC29)", () => {
  it.each([
    ["breached", LOAD(3), ["Load thresholds", "0 breached", "3", "Not met"]],
    ["no thresholds", LOAD(null), ["Load thresholds", "0 breached", "No thresholds", "Not met"]],
    ["all ok", LOAD(0, true), ["Load thresholds", "0 breached", "0", "Met"]],
  ])("%s: label, limit, actual and the word Met or Not met after the four rules; never the raw key", async (_why, check, expected) => {
    stubRun([gateBody([...FOUR_CHECKS, check])]);
    renderRun();
    const section = await gatePanel();
    const rows = rowsOf(await gridOf(section, "Gate checks"));
    expect(rows.map((row) => row[0])).toEqual(["Blocking failures", "Pass rate", "Flaky passes", "Environment recorded", "Load thresholds"]);
    expect(rows[4]).toEqual(expected);
    expect(section.textContent).not.toContain("loadThresholds");
  });

  it("a run with no summary has no load check, as before", async () => {
    stubRun([gateBody(FOUR_CHECKS)]);
    renderRun();
    const rows = rowsOf(await gridOf(await gatePanel(), "Gate checks"));
    expect(rows.map((row) => row[0])).toEqual(["Blocking failures", "Pass rate", "Flaky passes", "Environment recorded"]);
  });

  it("the checks an override saw carry the load check with the same label", async () => {
    stubRun([gateBody(FOUR_CHECKS, { decision: "overridden", override: { reason: "Accepted for the release by the owner", byName: "Dana", at: "2026-11-20T11:00:00Z", evaluation: { ruleVersion: 2, checks: [...FOUR_CHECKS, LOAD(2)], quarantined: [] } } })]);
    renderRun();
    const section = await gatePanel();
    const frozen = await gridOf(section, "Checks when overridden");
    expect(rowsOf(frozen).at(-1)).toEqual(["Load thresholds", "0 breached", "2", "Not met"]);
    expect(section.textContent).not.toContain("loadThresholds");
  });
});

describe("Run page: the Load test panel and the gate (AC34, AC39)", () => {
  it("a finished run shows the Load test panel with the empty text; a running run shows none", async () => {
    stubRun([gateBody(FOUR_CHECKS)]);
    renderRun();
    expect(await screen.findByRole("heading", { name: "Load test" })).toBeTruthy();
    expect(await screen.findByText("No load summary was imported for this run")).toBeTruthy();
    cleanup();
    const live = stubRun([gateBody(FOUR_CHECKS)], { run: { status: "running", finishedAt: null } });
    renderRun();
    await waitFor(() => expect(live.calls).toContain("GET /runs/R1/events"));
    await waitFor(() => expect(live.calls.filter((call) => call === "GET /runs/R1").length).toBeGreaterThan(0));
    expect(screen.queryByRole("heading", { name: "Load test" })).toBeNull();
    expect(live.calls).not.toContain("GET /runs/R1/load");
  });

  it("a successful import shows the panel and reads the gate again, so the load check appears; a refused one does not read it again", async () => {
    const { gateReads } = stubRun([gateBody(FOUR_CHECKS), gateBody([...FOUR_CHECKS, LOAD(1)])]);
    renderRun();
    const section = await gatePanel();
    expect(rowsOf(await gridOf(section, "Gate checks"))).toHaveLength(4);
    const before = gateReads();
    fireEvent.change(await screen.findByLabelText("Load summary file"), { target: { files: [new File(["{}"], "load.json", { type: "application/json" })] } });
    expect(await screen.findByRole("grid", { name: "checkout" })).toBeTruthy();
    await waitFor(() => expect(gateReads()).toBeGreaterThan(before));
    await waitFor(async () => expect(rowsOf(await gridOf(section, "Gate checks")).at(-1)).toEqual(["Load thresholds", "0 breached", "1", "Not met"]));
  });

  it("a run that already has a summary still offers the import button; a second import says Already imported", async () => {
    stubRun([gateBody(FOUR_CHECKS)], { load: PANEL });
    renderRun();
    expect(await screen.findByRole("grid", { name: "checkout" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Import load summary" })).toBeTruthy();
    // The stub answers 201 to a POST; swap it for the 409 of a second import.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        if (path === "/runs/R1/load" && init?.method === "POST") return reply({ error: "already-imported" }, 409);
        return reply({});
      }),
    );
    fireEvent.change(screen.getByLabelText("Load summary file"), { target: { files: [new File(["{}"], "load.json", { type: "application/json" })] } });
    // The run page also holds the Accessibility panel's status line (TB-080a): read the Load test panel's own.
    await waitFor(() => expect(loadStatus().textContent).toBe("Already imported"));
    expect(screen.getByRole("grid", { name: "checkout" })).toBeTruthy();
  });

  it("a body without a scenarios array is read as empty, not as a crash", async () => {
    stubRun([gateBody(FOUR_CHECKS)], { load: {} });
    renderRun();
    expect(await screen.findByText("No load summary was imported for this run")).toBeTruthy();
    expect(screen.queryByRole("grid", { name: "checkout" })).toBeNull();
  });
});

// ---------------------------------------------------------------- the rules form

const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const BASE_RULES = { maxFailed: 2, minPassRate: 95, maxFlaky: null, requireEnvironment: true };
const VERSION = (version: number, rules: Record<string, unknown> = BASE_RULES, over: Record<string, unknown> = {}) => ({ version, rules, note: "Before the release", createdAt: "2026-11-18T08:00:00Z", createdByName: "dana", ...over });

function stubIntegrations(options: { current?: unknown; history?: unknown; put?: { status: number; body: unknown }; me?: unknown } = {}) {
  const puts: Array<{ baseVersion: number; rules: Record<string, unknown>; note?: string }> = [];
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
const box = (dialog: HTMLElement) => within(dialog).getByRole("checkbox", { name: "Load thresholds met" }) as HTMLInputElement;
const save = (dialog: HTMLElement) => userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));

describe("Integrations tab: the Load thresholds met checkbox", () => {
  it("a version without the key opens it unchecked; checked sends loadThresholds true next to the four rules", async () => {
    const puts = stubIntegrations({ put: { status: 200, body: VERSION(2, { ...BASE_RULES, loadThresholds: true }) } });
    renderIntegrations();
    const dialog = await openForm();
    expect(box(dialog).checked).toBe(false);
    expect(box(dialog).getAttribute("aria-describedby") ?? dialog.textContent).toBeTruthy();
    await userEvent.click(box(dialog));
    expect(box(dialog).checked).toBe(true);
    await save(dialog);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({ baseVersion: 1, rules: { ...BASE_RULES, loadThresholds: true } });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit release gate rules" })).toBeNull());
  });

  it("left unchecked the key is omitted, so the body is today's four rules", async () => {
    const puts = stubIntegrations();
    renderIntegrations();
    await save(await openForm());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.rules).toEqual(BASE_RULES);
    expect("loadThresholds" in puts[0]!.rules).toBe(false);
  });

  it("a version that had it opens checked; clearing the box omits the key", async () => {
    const on = { ...BASE_RULES, loadThresholds: true };
    const puts = stubIntegrations({ current: VERSION(3, on), history: [VERSION(3, on)] });
    renderIntegrations();
    const dialog = await openForm();
    expect(box(dialog).checked).toBe(true);
    await userEvent.click(box(dialog));
    await save(dialog);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({ baseVersion: 3 });
    expect("loadThresholds" in puts[0]!.rules).toBe(false);
  });

  it("409 version-changed and a 400 keep the dialog open with the box as typed", async () => {
    for (const [status, body] of [[409, { error: "version-changed" }], [400, { error: "invalid", field: "rules.loadThresholds" }]] as const) {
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

  it("the Release gate list says checked or not checked; the versions table names it when on", async () => {
    const on = { ...BASE_RULES, loadThresholds: true };
    stubIntegrations({ current: VERSION(2, on), history: [VERSION(2, on), VERSION(1)] });
    renderIntegrations();
    const section = await releaseGate();
    expect(await within(section).findByText("Load thresholds: checked")).toBeTruthy();
    const versions = await gridOf(section, "Gate rule versions");
    const rows = rowsOf(versions);
    expect(rows[0]![3]).toContain("Load thresholds met");
    expect(rows[1]![3]).not.toContain("Load thresholds");
    expect(section.textContent).not.toContain("loadThresholds");
    cleanup();
    stubIntegrations();
    renderIntegrations();
    expect(await within(await releaseGate()).findByText("Load thresholds: not checked")).toBeTruthy();
  });

  it("a person without settings.manage reads the line and has no checkbox", async () => {
    stubIntegrations({ me: { mode: "hosted", user: USER, projects: { [P]: ["runs.start"] }, permissions: [] }, current: VERSION(2, { ...BASE_RULES, loadThresholds: true }) });
    renderIntegrations();
    const section = await releaseGate();
    expect(await within(section).findByText("Load thresholds: checked")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Edit rules" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Load thresholds met" })).toBeNull();
  });
});

// ---------------------------------------------------------------- the plan page

const PLAN_P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: PLAN_P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const frozenBaseline = { frozenAt: "2026-11-20T10:00:00Z", frozenByName: null, caseCount: 4, skipped: 0 };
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

describe("Plan page: exit criteria and frozen evaluations (AC28)", () => {
  it("the exit criteria names the load rule when the pinned version has it, and not otherwise", async () => {
    Element.prototype.scrollIntoView = () => {};
    stubPlan(plan({ ...OFF, loadThresholds: true }));
    mountPlan();
    await waitFor(() => expect(document.body.textContent).toContain("Pinned to v2"));
    expect(document.body.textContent).toContain("Load thresholds met");
    expect(document.body.textContent).not.toContain("loadThresholds");
    cleanup();
    stubPlan(plan(OFF));
    mountPlan();
    await waitFor(() => expect(document.body.textContent).toContain("Pinned to v2"));
    expect(document.body.textContent).not.toContain("Load thresholds");
  });

  it.each([
    ["a breach count", LOAD(3), "Not met: Load thresholds: 3"],
    ["no thresholds", LOAD(null), "Not met: Load thresholds: No thresholds"],
  ])("a decision recorded with a failed load check (%s) names it in the frozen gate; no raw key", async (_why, check, text) => {
    Element.prototype.scrollIntoView = () => {};
    const evaluation = { suiteId: "s-1", suite: "Load suite", runId: "RUN-1", source: "native", target: "all", total: 4, ruleVersion: 2, checks: [...FOUR_CHECKS, check], quarantined: [], decision: "failed", override: null };
    stubPlan(plan({ ...OFF, loadThresholds: true }, { decision: { decision: "no-go", reason: "Load thresholds breached", at: "2026-11-25T09:30:00Z", byName: "Lee", gatePassed: false, ruleVersion: 2, currentRuleVersion: 2, environmentName: "Staging", evaluations: [evaluation], cycles: [] } }));
    mountPlan();
    const group = await screen.findByRole("group", { name: "Release decision" });
    expect(within(group).getByRole("table", { name: "Gate when decided" }).textContent).toContain(text);
    expect(group.textContent).not.toContain("loadThresholds");
  });
});

// ---------------------------------------------------------------- override, keyed panel, pending input

const OVERRIDE = { reason: "Accepted for the release by the owner", byName: "Dana", at: "2026-11-20T11:00:00Z", evaluation: { ruleVersion: 2, checks: FOUR_CHECKS, quarantined: [] } };
const AFTER_OVERRIDE = "A failing load check came after this override; start a new run.";

describe("Run page: the override and a load check that fails afterwards", () => {
  it("a failed gate without an override offers Override…; with an override it is hidden", async () => {
    stubRun([gateBody([...FOUR_CHECKS, LOAD(2)])]);
    renderRun();
    expect(await screen.findByRole("button", { name: "Override…" })).toBeTruthy();
    cleanup();
    stubRun([gateBody([...FOUR_CHECKS, LOAD(2)], { override: OVERRIDE })]);
    renderRun();
    await gridOf(await gatePanel(), "Gate checks");
    expect(screen.queryByRole("button", { name: "Override…" })).toBeNull();
  });

  it("the line 'A failing load check came after this override; start a new run.' shows only when there is an override and the decision is failed", async () => {
    stubRun([gateBody([...FOUR_CHECKS, LOAD(2)], { decision: "failed", override: OVERRIDE })]);
    renderRun();
    const section = await gatePanel();
    await gridOf(section, "Gate checks");
    expect(section.textContent).toContain(AFTER_OVERRIDE);
    cleanup();
    const others: Array<[string, Check[]]> = [["overridden", [...FOUR_CHECKS, LOAD(2)]], ["passed", FOUR_CHECKS]];
    for (const [decision, checks] of others) {
      stubRun([gateBody(checks, { decision, override: OVERRIDE })]);
      renderRun();
      const other = await gatePanel();
      await gridOf(other, "Gate checks");
      expect(other.textContent, decision).not.toContain(AFTER_OVERRIDE);
      cleanup();
    }
    stubRun([gateBody([...FOUR_CHECKS, LOAD(2)])]);
    renderRun();
    const plain = await gatePanel();
    await gridOf(plain, "Gate checks");
    expect(plain.textContent, "no override").not.toContain(AFTER_OVERRIDE);
  });
});

/** The answer line of the Load test panel (the page has other status regions). */
const loadStatus = () => within(screen.getByRole("heading", { name: "Load test" }).closest("section")!).getByRole("status");

function stubTwoRuns() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(LOCAL_ME);
      if (path.endsWith("/environments")) return reply([]);
      const run = /^\/runs\/(R\d)(\/.*)?$/.exec(path);
      if (!run) return reply({});
      const [, id, tail = ""] = run;
      if (tail === "") return reply({ ...RUN, id });
      if (tail === "/gate") return reply(gateBody(FOUR_CHECKS));
      if (tail === "/load" && init?.method === "POST") return reply(PANEL, 201);
      if (tail === "/load") return reply(id === "R1" ? PANEL : { scenarios: [] });
      if (tail === "/performance") return reply({ applicable: false, truncated: false, urls: [] });
      if (tail.endsWith("/events") || tail.endsWith("/environments")) return reply([]);
      if (tail.endsWith("/compare")) return reply(COMPARISON);
      if (tail.includes("/results")) return reply({ items: [], total: 0 });
      return reply({});
    }),
  );
}

describe("Run page: the Load test panel belongs to one run", () => {
  it("opening another run shows none of the first run's summary, its answer text or its file state", async () => {
    stubTwoRuns();
    const view = (runId: string) => (
      <MeProvider>
        <RunPage runId={runId} />
      </MeProvider>
    );
    const { rerender } = render(view("R1"));
    expect(await screen.findByRole("grid", { name: "checkout" })).toBeTruthy();
    // An answer text of the first run's import must not carry over.
    fireEvent.change(screen.getByLabelText("Load summary file"), { target: { files: [new File(["{}"], "load.json", { type: "application/json" })] } });
    await waitFor(() => expect(loadStatus().textContent).toBe("Load summary imported"));
    rerender(view("R2"));
    expect(await screen.findByText("No load summary was imported for this run")).toBeTruthy();
    expect(screen.queryByRole("grid", { name: "checkout" })).toBeNull();
    expect(loadStatus().textContent).toBe("");
  });
});

describe("Load test panel: the file input while an import is pending", () => {
  it("is disabled with the button, and enabled again when the answer arrives", async () => {
    let finish: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        if (path === "/me") return reply(LOCAL_ME);
        if (path === "/runs/R1/load" && init?.method === "POST") return new Promise<Response>((resolve) => (finish = resolve));
        return reply({ scenarios: [] });
      }),
    );
    render(
      <MeProvider>
        <LoadPanel runId="R1" projectId={P} status="passed" onImported={() => {}} />
      </MeProvider>,
    );
    await screen.findByText("No load summary was imported for this run");
    const input = screen.getByLabelText("Load summary file") as HTMLInputElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { files: [new File(["{}"], "load.json", { type: "application/json" })] } });
    await screen.findByRole("button", { name: "Importing…" });
    expect(input.disabled).toBe(true);
    finish(reply(PANEL, 201));
    expect(await screen.findByRole("grid", { name: "checkout" })).toBeTruthy();
    await waitFor(() => expect(input.disabled).toBe(false));
  });
});
