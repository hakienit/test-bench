import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { Integrations } from "./integrations";
import { PlanPage } from "./plan";
import { RunPage } from "./run";

// TB-080a (ADR 0070) acceptance, page level, on top of run-accessibility.test.tsx: A37 (the new-serious check in the run page gate
// table, the override's frozen checks and the plan page, labelled, never the raw key), A39 (an import on the run page reads the
// gate again), the Accessibility panel belongs to one run, A41 (the rules form sends 0 and omits an empty field, the list and the
// versions table say so, the form keeps its values on a 409) and the third curl line. The panel's own states are F1's test; the
// rules are proven in packages/core and apps/server. jsdom cannot run the accessibility sweep, which runs in
// apps/web/e2e/tb080a-accessibility.spec.ts.

const P = "P1";
const LABEL = "New serious accessibility violations";
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const LOCAL_ME = { mode: "local", user: null, projects: null, permissions: [] };
type Check = { rule: string; limit: number | boolean | null; actual: number | string | null; met: boolean };
const FOUR_CHECKS: Check[] = [
  { rule: "maxFailed", limit: 0, actual: 0, met: true },
  { rule: "minPassRate", limit: null, actual: 100, met: true },
  { rule: "maxFlaky", limit: null, actual: 0, met: true },
  { rule: "requireEnvironment", limit: false, actual: "Staging", met: true },
];
const NEW = (limit: number, actual: number): Check => ({ rule: "maxNewSerious", limit, actual, met: actual <= limit });
const gateBody = (checks: Check[], over: Record<string, unknown> = {}) => ({
  passed: checks.every((check) => check.met), blockingFailures: 0, quarantinedFailures: 0, quarantined: [], ruleVersion: 3, fingerprint: "fp-1", evaluatedAt: "2026-12-04T10:00:00Z",
  checks, decision: checks.every((check) => check.met) ? "passed" : "failed", override: null as unknown, ...over,
});
const RUN = {
  id: "R1", projectId: P, suiteId: "S1", suiteKind: "playwright", label: "Checkout", target: "all", environmentId: null, status: "passed", errorCode: null, rerunOf: null,
  caseFilter: null, source: "native", createdAt: "2026-12-04T09:00:00Z", startedAt: null, finishedAt: "2026-12-04T09:00:01Z",
  total: 4, passed: 4, failed: 0, skipped: 0, flaky: 0, durationMs: 1000,
};
const COMPARISON = { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] };
const URL1 = "https://app.example.test/checkout";
const ROW = (runId: string, over: Record<string, unknown> = {}) => ({ runId, createdAt: "2026-12-04T09:00:00Z", environmentName: null, counts: { critical: 0, serious: 1, moderate: 0, minor: 0, notRated: 0, elements: 2 }, newSerious: null, ...over });
const PANEL = { urls: [{ url: URL1, rows: [ROW("R1")] }] };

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
function stubRun(gates: unknown[], options: { scans?: unknown; importStatus?: number; importBody?: unknown } = {}) {
  let gateReads = 0;
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      calls.push((init?.method ?? "GET") + " " + path);
      if (path === "/me") return reply(LOCAL_ME);
      if (path === "/runs/R1") return reply(RUN);
      if (path === "/runs/R1/gate") return reply(gates[Math.min(gateReads++, gates.length - 1)]);
      if (path === "/runs/R1/accessibility" && init?.method === "POST") return reply(options.importBody ?? PANEL, options.importStatus ?? 201);
      if (path === "/runs/R1/accessibility") return reply(options.scans ?? { urls: [] });
      if (path === "/runs/R1/load") return reply({ scenarios: [] });
      if (path === "/runs/R1/performance") return reply({ applicable: false, truncated: false, urls: [] });
      if (path.endsWith("/events") || path.endsWith("/environments")) return reply([]);
      if (path.endsWith("/compare")) return reply(COMPARISON);
      if (path.includes("/results")) return reply({ items: [], total: 0 });
      return reply({});
    }),
  );
  return { calls, gateReads: () => gateReads };
}
const renderRun = (runId = "R1") =>
  render(
    <MeProvider>
      <RunPage runId={runId} />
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
const accessibilityStatus = () => within(screen.getByRole("heading", { name: "Accessibility" }).closest("section")!).getByRole("status");

describe("Run page: the new-serious check in the Release gate table (A37)", () => {
  it.each([
    ["over the limit", NEW(2, 3), [LABEL, "at most 2", "3", "Not met"]],
    ["at the limit", NEW(3, 3), [LABEL, "at most 3", "3", "Met"]],
    ["limit 0, none new", NEW(0, 0), [LABEL, "at most 0", "0", "Met"]],
    ["limit 0, one new", NEW(0, 1), [LABEL, "at most 0", "1", "Not met"]],
    ["the largest limit", NEW(100000, 7), [LABEL, "at most 100000", "7", "Met"]],
  ])("%s: label, limit, actual and the word Met or Not met after the four rules; never the raw key", async (_why, check, expected) => {
    stubRun([gateBody([...FOUR_CHECKS, check])]);
    renderRun();
    const section = await gatePanel();
    const rows = rowsOf(await gridOf(section, "Gate checks"));
    expect(rows.map((row) => row[0])).toEqual(["Blocking failures", "Pass rate", "Flaky passes", "Environment recorded", LABEL]);
    expect(rows[4]).toEqual(expected);
    expect(section.textContent).not.toContain("maxNewSerious");
  });

  it("a gate without the check shows the four rules and does not mention new serious violations", async () => {
    stubRun([gateBody(FOUR_CHECKS)]);
    renderRun();
    const section = await gatePanel();
    const rows = rowsOf(await gridOf(section, "Gate checks"));
    expect(rows.map((row) => row[0])).toEqual(["Blocking failures", "Pass rate", "Flaky passes", "Environment recorded"]);
    expect(section.textContent).not.toMatch(/new serious/i);
  });

  it("the check sits after the findings check when both are on", async () => {
    stubRun([gateBody([...FOUR_CHECKS, { rule: "noOpenHighFindings", limit: 0, actual: 0, met: true }, NEW(0, 1)])]);
    renderRun();
    const rows = rowsOf(await gridOf(await gatePanel(), "Gate checks"));
    expect(rows.slice(4).map((row) => row[0])).toEqual(["No open high findings", LABEL]);
  });

  it("the checks an override saw carry the check with the same label, limit and actual", async () => {
    stubRun([gateBody(FOUR_CHECKS, { decision: "overridden", override: { reason: "Accepted for the release by the owner", byName: "Dana", at: "2026-12-04T11:00:00Z", evaluation: { ruleVersion: 2, checks: [...FOUR_CHECKS, NEW(0, 2)], quarantined: [] } } })]);
    renderRun();
    const section = await gatePanel();
    const frozen = await gridOf(section, "Checks when overridden");
    expect(rowsOf(frozen).at(-1)).toEqual([LABEL, "at most 0", "2", "Not met"]);
    expect(section.textContent).not.toContain("maxNewSerious");
  });
});

describe("Run page: the Accessibility panel and the gate (A25, A39)", () => {
  it("a finished run shows the Accessibility panel with the empty text; a running run shows none and reads none", async () => {
    stubRun([gateBody(FOUR_CHECKS)]);
    renderRun();
    expect(await screen.findByRole("heading", { name: "Accessibility" })).toBeTruthy();
    expect(await screen.findByText("No accessibility scan was imported for this run")).toBeTruthy();
    cleanup();
    const live = stubRun([gateBody(FOUR_CHECKS)]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        live.calls.push("GET " + path);
        if (path === "/me") return reply(LOCAL_ME);
        if (path === "/runs/R1") return reply({ ...RUN, status: "running", finishedAt: null });
        if (path.endsWith("/events") || path.endsWith("/environments")) return reply([]);
        return reply({});
      }),
    );
    renderRun();
    await waitFor(() => expect(live.calls).toContain("GET /runs/R1/events"));
    expect(screen.queryByRole("heading", { name: "Accessibility" })).toBeNull();
    expect(live.calls).not.toContain("GET /runs/R1/accessibility");
  });

  it("a successful import shows the panel and reads the gate again, so the check appears; a refused one does not read it again", async () => {
    const { gateReads } = stubRun([gateBody(FOUR_CHECKS), gateBody([...FOUR_CHECKS, NEW(0, 1)])]);
    renderRun();
    const section = await gatePanel();
    expect(rowsOf(await gridOf(section, "Gate checks"))).toHaveLength(4);
    const before = gateReads();
    fireEvent.change(await screen.findByLabelText("Accessibility result file"), { target: { files: [new File(["{}"], "accessibility.json", { type: "application/json" })] } });
    expect(await screen.findByRole("grid", { name: URL1 })).toBeTruthy();
    expect(accessibilityStatus().textContent).toBe("Accessibility result imported");
    await waitFor(() => expect(gateReads()).toBeGreaterThan(before));
    await waitFor(async () => expect(rowsOf(await gridOf(section, "Gate checks")).at(-1)).toEqual([LABEL, "at most 0", "1", "Not met"]));
    cleanup();
    const refused = stubRun([gateBody(FOUR_CHECKS)], { importStatus: 400, importBody: { error: "report-invalid", field: "file" } });
    renderRun();
    await gridOf(await gatePanel(), "Gate checks");
    const reads = refused.gateReads();
    fireEvent.change(await screen.findByLabelText("Accessibility result file"), { target: { files: [new File(["x"], "accessibility.json")] } });
    await waitFor(() => expect(accessibilityStatus().textContent).toBe("Not a valid accessibility result"));
    expect(refused.gateReads()).toBe(reads);
  });

  it("a new serious count of 0 is a plain 0 and a first scan is words, in the page's own table", async () => {
    stubRun([gateBody(FOUR_CHECKS)], { scans: { urls: [{ url: URL1, rows: [ROW("R1", { newSerious: 0 }), ROW("R0", { createdAt: "2026-12-03T09:00:00Z" })] }] } });
    renderRun();
    const grid = await within((await screen.findByRole("heading", { name: "Accessibility" })).closest("section")!).findByRole("grid", { name: URL1 });
    await waitFor(() => expect(within(grid).getAllByRole("row")).toHaveLength(3));
    const rows = rowsOf(grid);
    expect(rows[0]!.at(-1)).toBe("0");
    expect(rows[1]!.at(-1)).toBe("First scan, no comparison");
  });

  it("opening another run shows none of the first run's scans, answer text or file state", async () => {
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
        if (tail === "/accessibility" && init?.method === "POST") return reply(PANEL, 201);
        if (tail === "/accessibility") return reply(id === "R1" ? PANEL : { urls: [] });
        if (tail === "/load") return reply({ scenarios: [] });
        if (tail === "/performance") return reply({ applicable: false, truncated: false, urls: [] });
        if (tail.endsWith("/events")) return reply([]);
        if (tail.endsWith("/compare")) return reply(COMPARISON);
        if (tail.includes("/results")) return reply({ items: [], total: 0 });
        return reply({});
      }),
    );
    const view = (runId: string) => (
      <MeProvider>
        <RunPage runId={runId} />
      </MeProvider>
    );
    const { rerender } = render(view("R1"));
    expect(await screen.findByRole("grid", { name: URL1 })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Accessibility result file"), { target: { files: [new File(["{}"], "accessibility.json", { type: "application/json" })] } });
    await waitFor(() => expect(accessibilityStatus().textContent).toBe("Accessibility result imported"));
    rerender(view("R2"));
    expect(await screen.findByText("No accessibility scan was imported for this run")).toBeTruthy();
    expect(screen.queryByRole("grid", { name: URL1 })).toBeNull();
    expect(accessibilityStatus().textContent).toBe("");
  });
});

// ---------------------------------------------------------------- the rules form

const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const BASE_RULES = { maxFailed: 2, minPassRate: 95, maxFlaky: null, requireEnvironment: true };
const VERSION = (version: number, rules: Record<string, unknown> = BASE_RULES, over: Record<string, unknown> = {}) => ({ version, rules, note: "Before the release", createdAt: "2026-12-01T08:00:00Z", createdByName: "dana", ...over });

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
const field = (dialog: HTMLElement) => within(dialog).getByRole("textbox", { name: /New serious accessibility violations at most/ }) as HTMLInputElement;
const save = (dialog: HTMLElement) => userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));

describe("Integrations tab: the new-serious field (A41)", () => {
  it("empty leaves the key out; '0' sends 0 (on, never dropped as falsy); a number sends the number; the key is last, after the switches", async () => {
    const puts = stubIntegrations({ current: VERSION(3, { ...BASE_RULES, loadThresholds: true, noOpenHighFindings: true }) });
    renderIntegrations();
    let dialog = await openForm();
    expect(field(dialog).value).toBe("");
    await save(dialog);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect("maxNewSerious" in puts[0]!.rules, "empty means off").toBe(false);
    cleanup();

    for (const [typed, sent] of [["0", 0], ["5", 5], ["100000", 100000]] as const) {
      const sentRules = stubIntegrations({ current: VERSION(3, { ...BASE_RULES, loadThresholds: true, noOpenHighFindings: true }) });
      renderIntegrations();
      dialog = await openForm();
      await userEvent.type(field(dialog), typed);
      await save(dialog);
      await waitFor(() => expect(sentRules).toHaveLength(1));
      expect(sentRules[0]!.rules.maxNewSerious, typed).toBe(sent);
      expect(Object.keys(sentRules[0]!.rules).at(-1), typed + ": last").toBe("maxNewSerious");
      expect(sentRules[0]).toMatchObject({ baseVersion: 3, rules: { ...BASE_RULES, loadThresholds: true, noOpenHighFindings: true } });
      cleanup();
    }
  });

  it.each(["-1", "1.5", "100001", "abc", "1e3", "0x10"])("%s is refused in the form with a message and nothing is sent", async (typed) => {
    const puts = stubIntegrations();
    renderIntegrations();
    const dialog = await openForm();
    await userEvent.type(field(dialog), typed);
    await save(dialog);
    expect(await within(dialog).findByText("Leave empty, or enter a whole number from 0 to 100,000.")).toBeTruthy();
    expect(puts).toHaveLength(0);
    expect(field(dialog).value).toBe(typed);
  });

  it("a version that has 0 opens with 0 (not empty); clearing the field omits the key", async () => {
    const puts = stubIntegrations({ current: VERSION(3, { ...BASE_RULES, maxNewSerious: 0 }), history: [VERSION(3, { ...BASE_RULES, maxNewSerious: 0 })] });
    renderIntegrations();
    const dialog = await openForm();
    expect(field(dialog).value).toBe("0");
    await userEvent.clear(field(dialog));
    await save(dialog);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({ baseVersion: 3 });
    expect("maxNewSerious" in puts[0]!.rules).toBe(false);
  });

  it("409 version-changed and a 400 keep the dialog open with the typed value", async () => {
    for (const [status, body] of [[409, { error: "version-changed" }], [400, { error: "invalid", field: "rules.maxNewSerious" }]] as const) {
      stubIntegrations({ put: { status, body } });
      renderIntegrations();
      const dialog = await openForm();
      await userEvent.type(field(dialog), "0");
      await save(dialog);
      expect(await within(dialog).findByRole("alert")).toBeTruthy();
      expect(screen.getByRole("dialog", { name: "Edit release gate rules" })).toBeTruthy();
      expect(field(dialog).value, String(status)).toBe("0");
      cleanup();
    }
  });

  it("the Release gate list says the limit, 0 included, or not checked; the versions table names it when on; never the raw key", async () => {
    stubIntegrations({ current: VERSION(3, { ...BASE_RULES, maxNewSerious: 0 }), history: [VERSION(3, { ...BASE_RULES, maxNewSerious: 0 }), VERSION(2, { ...BASE_RULES, maxNewSerious: 4 }), VERSION(1)] });
    renderIntegrations();
    const section = await releaseGate();
    expect(await within(section).findByText(`${LABEL} at most: 0`)).toBeTruthy();
    const rows = rowsOf(await gridOf(section, "Gate rule versions"));
    expect(rows[0]![3]).toContain(`${LABEL} at most 0`);
    expect(rows[1]![3]).toContain(`${LABEL} at most 4`);
    expect(rows[2]![3]).not.toContain(LABEL);
    expect(section.textContent).not.toContain("maxNewSerious");
    cleanup();
    stubIntegrations();
    renderIntegrations();
    expect(await within(await releaseGate()).findByText(`${LABEL} at most: not checked`)).toBeTruthy();
  });

  it("a person without settings.manage reads the line and has no field", async () => {
    stubIntegrations({ me: { mode: "hosted", user: USER, projects: { [P]: ["runs.start"] }, permissions: [] }, current: VERSION(2, { ...BASE_RULES, maxNewSerious: 2 }) });
    renderIntegrations();
    const section = await releaseGate();
    expect(await within(section).findByText(`${LABEL} at most: 2`)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Edit rules" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /New serious accessibility violations at most/ })).toBeNull();
  });
});

describe("Integrations tab: the accessibility upload command", () => {
  it("is a labelled, focusable block after the findings one: POST with the token, octet-stream and the run id; no tool name", async () => {
    stubIntegrations();
    renderIntegrations();
    const block = await screen.findByLabelText("Accessibility upload command");
    expect(block.getAttribute("tabindex")).toBe("0");
    const text = block.textContent!.replace(/\s+/g, " ");
    expect(text).toContain('curl -X POST -H "Authorization: Bearer $TEST_BENCH_TOKEN" -H "Content-Type: application/octet-stream" --data-binary @accessibility.json');
    expect(text).toContain("/api/v1/ingest/accessibility?runId=$RUN_ID");
    expect(text).not.toMatch(/\b(axe|lighthouse)\b/i);
    const sentence = block.previousElementSibling!.textContent!;
    expect(sentence).toMatch(/up to 10 MB, 50 pages/);
    expect(sentence).not.toMatch(/\b(axe|lighthouse)\b/i);
    // The earlier snippets stay, in the same order.
    const findings = screen.getByLabelText(/findings upload command/i);
    expect(findings.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

// ---------------------------------------------------------------- the plan page

const PLAN_P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: PLAN_P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const frozenBaseline = { frozenAt: "2026-12-04T10:00:00Z", frozenByName: null, caseCount: 4, skipped: 0 };
const OFF = { maxFailed: 2, minPassRate: 90, maxFlaky: null, requireEnvironment: false };
const plan = (rules: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  id: "PL1", projectId: PLAN_P, name: "Release 2.4", description: "", createdAt: "2026-12-01T09:00:00Z", scope: { caseKeys: ["A-1"], folders: [] },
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

describe("Plan page: exit criteria and frozen evaluations (A37, A40)", () => {
  it("the exit criteria names the rule with its limit, 0 included, when the pinned version has it, and not otherwise", async () => {
    Element.prototype.scrollIntoView = () => {};
    stubPlan(plan({ ...OFF, maxNewSerious: 0 }));
    mountPlan();
    await waitFor(() => expect(document.body.textContent).toContain("Pinned to v2"));
    expect(document.body.textContent).toContain(`${LABEL} at most 0`);
    expect(document.body.textContent).not.toContain("maxNewSerious");
    cleanup();
    stubPlan(plan(OFF));
    mountPlan();
    await waitFor(() => expect(document.body.textContent).toContain("Pinned to v2"));
    expect(document.body.textContent).not.toContain(LABEL);
  });

  it("a decision recorded with a failed new-serious check names it with the number in the frozen gate; no raw key", async () => {
    Element.prototype.scrollIntoView = () => {};
    const evaluation = { suiteId: "s-1", suite: "Accessibility suite", runId: "RUN-1", source: "native", target: "all", total: 4, ruleVersion: 2, checks: [...FOUR_CHECKS, NEW(2, 3)], quarantined: [], decision: "failed", override: null };
    stubPlan(plan({ ...OFF, maxNewSerious: 2 }, { decision: { decision: "no-go", reason: "New serious violations found", at: "2026-12-04T09:30:00Z", byName: "Lee", gatePassed: false, ruleVersion: 2, currentRuleVersion: 2, environmentName: "Staging", evaluations: [evaluation], cycles: [] } }));
    mountPlan();
    const group = await screen.findByRole("group", { name: "Release decision" });
    expect(within(group).getByRole("table", { name: "Gate when decided" }).textContent).toContain(`Not met: ${LABEL}: 3`);
    expect(group.textContent).not.toContain("maxNewSerious");
  });
});
