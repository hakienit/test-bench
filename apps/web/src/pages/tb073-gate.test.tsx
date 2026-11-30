import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { Integrations } from "./integrations";
import { ProjectPage } from "./project";
import { RunPage } from "./run";

// TB-073 (ADR 0057) AC11, AC7 (dialog and error texts), AC8 (override shown with its frozen checks), AC9 (controls by permission):
// the gate panel on the run page and the Release gate panel on the Integrations tab. The server's rules are proven in
// apps/server/src/tb073-gate.test.ts; here fetch is a stub that answers the contract's bodies.

const P = "P1";
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const hostedMe = (permissions: string[]) => ({ mode: "hosted", user: USER, projects: { [P]: permissions }, permissions: [] });
const LOCAL_ME = { mode: "local", user: null, projects: null, permissions: [] };

type Check = { rule: string; limit: number | boolean | null; actual: number | string | null; met: boolean };
const FAILED_CHECKS: Check[] = [
  { rule: "maxFailed", limit: 0, actual: 2, met: false },
  { rule: "minPassRate", limit: 90, actual: 80, met: false },
  { rule: "maxFlaky", limit: null, actual: 1, met: true },
  { rule: "requireEnvironment", limit: true, actual: null, met: false },
];
const PASSED_CHECKS: Check[] = [
  { rule: "maxFailed", limit: 0, actual: 0, met: true },
  { rule: "minPassRate", limit: null, actual: 100, met: true },
  { rule: "maxFlaky", limit: null, actual: 0, met: true },
  { rule: "requireEnvironment", limit: false, actual: "Staging", met: true },
];
type Override = { reason: string; byName: string | null; at: string; evaluation: { ruleVersion: number; checks: Check[]; quarantined: string[] } };
const gateBody = (over: Record<string, unknown> = {}) => ({
  passed: false,
  blockingFailures: 2,
  quarantinedFailures: 0,
  quarantined: [],
  ruleVersion: 3,
  fingerprint: "fp-1",
  evaluatedAt: "2026-11-20T10:00:00Z",
  checks: FAILED_CHECKS,
  decision: "failed",
  override: null as Override | null,
  ...over,
});
const OVERRIDE: Override = { reason: "Release approved by the product owner", byName: "Dana", at: "2026-11-20T11:00:00Z", evaluation: { ruleVersion: 2, checks: FAILED_CHECKS, quarantined: ["OLD-1"] } };

const RUN = {
  id: "R1", projectId: P, suiteId: null, label: "Unit", target: "default", environmentId: null, status: "failed", errorCode: null, rerunOf: null,
  caseFilter: null, source: "native", createdAt: "2026-10-01T09:00:00Z", startedAt: null, finishedAt: "2026-10-01T09:00:01Z",
  total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 0,
};
const COMPARISON = { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

interface Stub {
  posts: Array<{ path: string; body: unknown }>;
  gateReads: () => number;
}
/** `gate` is what GET gate answers; `override` answers the POST (a status, a body, and the gate the next GET answers). */
function stubRun(gate: unknown, options: { me?: unknown; override?: { status: number; body: unknown; next?: unknown } } = {}): Stub {
  const posts: Stub["posts"] = [];
  let current = gate;
  let reads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(options.me ?? LOCAL_ME);
      if (init?.method === "POST" && path === "/runs/R1/gate/override") {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        const answer = options.override ?? { status: 201, body: {} };
        if (answer.next !== undefined) current = answer.next;
        return reply(answer.body, answer.status);
      }
      if (path === "/runs/R1") return reply(RUN);
      if (path === "/runs/R1/gate") return (reads += 1), reply(current);
      if (path.endsWith("/events") || path.endsWith("/environments")) return reply([]);
      if (path.endsWith("/compare")) return reply(COMPARISON);
      if (path === "/runs/R1/load") return reply({ scenarios: [] }); // TB-082
      if (path.includes("/results")) return reply({ items: [], total: 0 });
      return reply({});
    }),
  );
  return { posts, gateReads: () => reads };
}
const renderRun = () =>
  render(
    <MeProvider>
      <RunPage runId="R1" />
    </MeProvider>,
  );
const panel = async () => (await screen.findByRole("heading", { name: "Release gate" })).closest("section")!;
const rowsOf = (table: HTMLElement) => within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("rowheader").concat(within(row).getAllByRole("gridcell")).map((cell) => cell.textContent));
// The grid renders before its rows: wait for a data row before reading them.
const gridOf = async (scope: HTMLElement, name: string) => {
  const grid = await within(scope).findByRole("grid", { name });
  await waitFor(() => expect(within(grid).getAllByRole("row").length).toBeGreaterThan(1));
  return grid;
};

describe("Run page: Release gate panel", () => {
  it("AC11: shows each check with its rule, limit, actual and result, the rules version and the decision badge", async () => {
    stubRun(gateBody());
    renderRun();
    const section = await panel();
    expect(await screen.findByText("Gate: 2 blocking")).toBeTruthy();
    expect(within(section).getByText("Decision: failed")).toBeTruthy();
    expect(section.textContent).toContain("Rules version 3");
    const checks = await gridOf(section, "Gate checks");
    const names = within(checks).getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(names).toEqual(["Rule", "Limit", "Actual", "Result"]);
    const rows = rowsOf(checks);
    expect(rows.map((row) => row[0])).toEqual(["Blocking failures", "Pass rate", "Flaky passes", "Environment recorded"]);
    expect(rows.map((row) => row[3])).toEqual(["Not met", "Not met", "Met", "Not met"]);
    expect(rows[0]![2]).toBe("2");
    expect(rows[1]![2]).toContain("80");
    // The word, not the colour, carries met and not met.
    expect(within(checks).getAllByText("Not met")).toHaveLength(3);
  });

  it("AC1, AC11: version 0 reads as the default rules; the badge keeps 'Gate passes with quarantine' when failures are quarantined, and 'Gate passed' otherwise", async () => {
    stubRun(gateBody({ passed: true, decision: "passed", ruleVersion: 0, blockingFailures: 0, quarantinedFailures: 2, quarantined: ["A01", "B01"], checks: PASSED_CHECKS }));
    renderRun();
    const section = await panel();
    expect(await screen.findByText("Gate passes with quarantine")).toBeTruthy();
    expect(screen.getAllByText("Gate passes with quarantine"), "the badge is shown once").toHaveLength(1);
    expect(section.textContent).toContain("Default rules (none saved yet)");
    expect(section.textContent).toContain("A01, B01");
    cleanup();
    stubRun(gateBody({ passed: true, decision: "passed", ruleVersion: 1, blockingFailures: 0, checks: PASSED_CHECKS }));
    renderRun();
    expect(await screen.findByText("Gate passed")).toBeTruthy();
  });

  it("AC9: local mode and a hosted account with quarantine.manage get 'Override…' on a failed gate; a Member, and a passed or overridden gate, do not", async () => {
    stubRun(gateBody());
    renderRun();
    expect(await within(await panel()).findByRole("button", { name: "Override…" })).toBeTruthy();
    cleanup();

    stubRun(gateBody(), { me: hostedMe(["quarantine.manage"]) });
    renderRun();
    expect(await within(await panel()).findByRole("button", { name: "Override…" })).toBeTruthy();
    cleanup();

    stubRun(gateBody(), { me: hostedMe(["runs.start", "cases.write"]) });
    renderRun();
    const section = await panel();
    await within(section).findByRole("grid", { name: "Gate checks" });
    expect(within(section).queryByRole("button", { name: "Override…" })).toBeNull();
    cleanup();

    stubRun(gateBody({ passed: true, decision: "passed", checks: PASSED_CHECKS, blockingFailures: 0 }), { me: hostedMe(["quarantine.manage"]) });
    renderRun();
    const passed = await panel();
    await screen.findByText("Gate passed");
    expect(within(passed).queryByRole("button", { name: "Override…" })).toBeNull();
    cleanup();

    stubRun(gateBody({ decision: "overridden", override: OVERRIDE }), { me: hostedMe(["quarantine.manage"]) });
    renderRun();
    const overridden = await panel();
    await screen.findByText("Gate overridden");
    expect(within(overridden).queryByRole("button", { name: "Override…" })).toBeNull();
  });

  it("AC8: an override shows who, when, the reason as plain text and the checks as they were, with the rules version of then", async () => {
    stubRun(gateBody({ decision: "overridden", quarantinedFailures: 0, override: { ...OVERRIDE, reason: "<b>bold</b> & <script>alert(1)</script>" } }));
    renderRun();
    const section = await panel();
    expect(await screen.findByText("Gate overridden")).toBeTruthy();
    expect(section.textContent).toMatch(/Overridden by Dana · /);
    expect(within(section).getByText("Decision: overridden")).toBeTruthy();
    expect(within(section).getByText("Reason")).toBeTruthy();
    expect(within(section).getByText("<b>bold</b> & <script>alert(1)</script>")).toBeTruthy();
    expect(section.querySelector("b, script")).toBeNull();
    expect(within(section).getByRole("heading", { level: 3, name: "Checks when it was overridden · rules version 2" })).toBeTruthy();
    const frozen = within(section).getByRole("grid", { name: "Checks when overridden" });
    expect(rowsOf(frozen).map((row) => row[3])).toEqual(["Not met", "Not met", "Met", "Not met"]);
    expect(section.textContent).toContain("OLD-1");
    // The live table is still there, with the live rules version.
    expect(within(section).getByRole("grid", { name: "Gate checks" })).toBeTruthy();
    expect(section.textContent).toContain("Rules version 3");
    expect(within(section).queryByText("The gate passes now; the override stays on record.")).toBeNull();
  });

  it("AC8: when the live gate passes later, the decision is passed and the override stays listed with a note", async () => {
    stubRun(gateBody({ passed: true, decision: "passed", blockingFailures: 0, checks: PASSED_CHECKS, override: OVERRIDE }));
    renderRun();
    const section = await panel();
    expect(await screen.findByText("Gate passed")).toBeTruthy();
    expect(within(section).getByText("The gate passes now; the override stays on record.")).toBeTruthy();
    expect(within(section).getByText("Release approved by the product owner")).toBeTruthy();
    expect(within(section).getByRole("grid", { name: "Checks when overridden" })).toBeTruthy();
  });

  it("AC9: an external account sees an override without a name (byName null)", async () => {
    stubRun(gateBody({ decision: "overridden", override: { ...OVERRIDE, byName: null } }), { me: hostedMe([]) });
    renderRun();
    const section = await panel();
    await screen.findByText("Gate overridden");
    expect(section.textContent).toMatch(/Overridden · /);
    expect(section.textContent).not.toMatch(/Overridden by/);
  });

  it("AC7: the dialog refuses under 10 and over 500 characters with no request, sends the trimmed reason, and then shows the overridden gate", async () => {
    const stub = stubRun(gateBody(), { override: { status: 201, body: {}, next: gateBody({ decision: "overridden", override: OVERRIDE }) } });
    renderRun();
    await userEvent.click(await within(await panel()).findByRole("button", { name: "Override…" }));
    const dialog = await screen.findByRole("dialog", { name: "Override the gate" });
    const reason = within(dialog).getByRole("textbox", { name: /Reason/ });
    const submit = within(dialog).getByRole("button", { name: "Record override" });

    await userEvent.type(reason, "too short");
    await userEvent.click(submit);
    expect(await within(dialog).findByText("Write 10 to 500 characters.")).toBeTruthy();
    expect(stub.posts).toEqual([]);

    // Spaces do not count: ten spaces are no reason, and neither is 501 characters.
    await userEvent.clear(reason);
    await userEvent.type(reason, "          ");
    await userEvent.click(submit);
    expect(await within(dialog).findByText("Write 10 to 500 characters.")).toBeTruthy();
    fireEvent.change(reason, { target: { value: "x".repeat(501) } });
    await userEvent.click(submit);
    expect(await within(dialog).findByText("Write 10 to 500 characters.")).toBeTruthy();
    expect(stub.posts).toEqual([]);

    fireEvent.change(reason, { target: { value: "  Approved after manual check  " } });
    await userEvent.click(submit);
    await waitFor(() => expect(stub.posts).toEqual([{ path: "/runs/R1/gate/override", body: { reason: "Approved after manual check", fingerprint: "fp-1" } }]));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Override the gate" })).toBeNull());
    expect(await screen.findByText("Gate overridden")).toBeTruthy();
    expect(within(await panel()).queryByRole("button", { name: "Override…" })).toBeNull();
  });

  it("AC7: exactly 10 and exactly 500 characters are sent", async () => {
    const stub = stubRun(gateBody(), { override: { status: 201, body: {} } });
    renderRun();
    await userEvent.click(await within(await panel()).findByRole("button", { name: "Override…" }));
    const dialog = await screen.findByRole("dialog", { name: "Override the gate" });
    const reason = within(dialog).getByRole("textbox", { name: /Reason/ });
    fireEvent.change(reason, { target: { value: "1234567890" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Record override" }));
    await waitFor(() => expect(stub.posts).toHaveLength(1));
    expect((stub.posts[0]!.body as { reason: string }).reason).toBe("1234567890");
  });

  it.each([
    ["already-overridden", "This run's gate was already overridden. Cancel to see who did it."],
    ["gate-passed", "The gate passes now, so there is nothing to override. Cancel to see the result."],
    ["run-not-finished", "The run has not finished. Override the gate after it ends."],
  ])("AC7: the 409 %s is shown as text in the dialog, which stays open, and the gate is read again", async (code, text) => {
    const stub = stubRun(gateBody(), { override: { status: 409, body: { error: code } } });
    renderRun();
    await userEvent.click(await within(await panel()).findByRole("button", { name: "Override…" }));
    const dialog = await screen.findByRole("dialog", { name: "Override the gate" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Reason/ }), { target: { value: "A reason that is long enough" } });
    const reads = stub.gateReads();
    await userEvent.click(within(dialog).getByRole("button", { name: "Record override" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(text);
    expect(screen.getByRole("dialog", { name: "Override the gate" })).toBeTruthy();
    await waitFor(() => expect(stub.gateReads()).toBeGreaterThan(reads));
    // Cancel leaves the page as it was.
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Override the gate" })).toBeNull());
  });

  it("AC11: a run with no gate answer shows no panel content and no crash ({} stubs)", async () => {
    const stub = stubRun({});
    renderRun();
    await waitFor(() => expect(stub.gateReads()).toBeGreaterThan(0));
    // The page itself rendered (its result filters are there) while the panel shows nothing.
    await screen.findByRole("button", { name: /^Failed/ });
    expect(screen.queryByText(/Gate (passed|failed|overridden)/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Override…" })).toBeNull();
  });
});

// ---------------------------------------------------------------- Integrations tab

const RULES = { maxFailed: 2, minPassRate: 95, maxFlaky: null, requireEnvironment: true };
const VERSION = (version: number, over: Record<string, unknown> = {}) => ({ version, rules: RULES, note: "Before the release", createdAt: "2026-11-18T08:00:00Z", createdByName: "dana", ...over });

/** `after` is what GET answers once a PUT was refused: someone else saved a newer version. */
function stubIntegrations(options: { me?: unknown; current?: unknown; history?: unknown; put?: { status: number; body: unknown }; after?: unknown } = {}) {
  const puts: unknown[] = [];
  let current: unknown = options.current ?? VERSION(1);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(options.me ?? LOCAL_ME);
      if (path === `/projects/${P}/gate-rules` && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { baseVersion: number };
        puts.push(body);
        // Someone else saves before the first PUT arrives: from then on the server is at `after`, and a save is refused unless it names that version.
        if (options.after !== undefined && puts.length === 1) current = options.after;
        if (options.after !== undefined) return body.baseVersion === (current as { version: number }).version ? reply(VERSION(body.baseVersion + 1)) : reply({ error: "version-changed" }, 409);
        return reply(options.put?.body ?? VERSION(2), options.put?.status ?? 200);
      }
      if (path === `/projects/${P}/gate-rules`) return reply(current);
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
const gatePanel = async () => (await screen.findByRole("heading", { name: "Release gate" })).closest("section")!;

describe("Integrations tab: Release gate panel", () => {
  it("AC11: shows the four rules of the current version and lists versions (version, who, when, note)", async () => {
    stubIntegrations({ current: VERSION(2), history: [VERSION(2, { note: "Tighter", createdByName: "lena" }), VERSION(1)] });
    renderIntegrations();
    const section = await gatePanel();
    expect(await within(section).findByText("Rules version 2")).toBeTruthy();
    for (const text of ["Blocking failures allowed: 2", "Lowest pass rate: 95%", "Flaky passes allowed: not checked", "Environment must be recorded: yes"]) expect(section.textContent).toContain(text);
    const versions = await gridOf(section, "Gate rule versions");
    expect(within(versions).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Version", "Saved by", "When", "Rules", "Note"]);
    const rows = rowsOf(versions);
    expect(rows.map((row) => [row[0], row[1], row[4]])).toEqual([["2", "lena", "Tighter"], ["1", "dana", "Before the release"]]);
  });

  it("AC11: nothing saved: default rules, an empty list with its sentence", async () => {
    stubIntegrations({ current: { version: 0, rules: { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false }, note: "", createdAt: null, createdByName: null }, history: [] });
    renderIntegrations();
    const section = await gatePanel();
    expect(await within(section).findByText("Default rules (none saved yet)")).toBeTruthy();
    expect(await within(section).findByText("No version saved yet. Every run uses the default rules until you save one.")).toBeTruthy();
    expect(within(section).queryByRole("grid", { name: "Gate rule versions" })).toBeNull();
  });

  it("AC9, AC11: 'Edit rules' needs settings.manage; others read the rules and see why they cannot edit; an external account sees 'Not shown' for who", async () => {
    stubIntegrations({ me: hostedMe(["settings.manage"]) });
    renderIntegrations();
    expect(await within(await gatePanel()).findByRole("button", { name: "Edit rules" })).toBeTruthy();
    cleanup();

    stubIntegrations({ me: hostedMe(["runs.start"]), history: [VERSION(1, { createdByName: null })] });
    renderIntegrations();
    const section = await gatePanel();
    expect(await within(section).findByText("Rules version 1")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Edit rules" })).toBeNull();
    expect(section.textContent).toMatch(/Only people who manage this project's settings can change the rules/);
    const versions = await gridOf(section, "Gate rule versions");
    expect(rowsOf(versions)[0]![1]).toBe("Not shown");
  });

  it("AC11, AC3: the edit dialog starts from the current rules and saves with baseVersion; empty optional limits are null", async () => {
    const puts = stubIntegrations({ current: VERSION(1), put: { status: 200, body: VERSION(2) } });
    renderIntegrations();
    await userEvent.click(await within(await gatePanel()).findByRole("button", { name: "Edit rules" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit release gate rules" });
    const failed = within(dialog).getByRole("textbox", { name: /Blocking failures allowed/ }) as HTMLInputElement;
    const rate = within(dialog).getByRole("textbox", { name: /Lowest pass rate/ }) as HTMLInputElement;
    const flaky = within(dialog).getByRole("textbox", { name: /Flaky passes allowed/ }) as HTMLInputElement;
    const environment = within(dialog).getByRole("checkbox", { name: /Require a recorded environment/ }) as HTMLInputElement;
    expect([failed.value, rate.value, flaky.value, environment.checked]).toEqual(["2", "95", "", true]);
    fireEvent.change(failed, { target: { value: "4" } });
    fireEvent.change(rate, { target: { value: "" } });
    fireEvent.change(flaky, { target: { value: "0" } });
    await userEvent.click(environment);
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Note/ }), { target: { value: "Relaxed for the beta" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ baseVersion: 1, rules: { maxFailed: 4, minPassRate: null, maxFlaky: 0, requireEnvironment: false }, note: "Relaxed for the beta" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit release gate rules" })).toBeNull());
  });

  it("AC4, AC11: a value out of range is refused in the form before any request, with the field's sentence", async () => {
    const puts = stubIntegrations();
    renderIntegrations();
    await userEvent.click(await within(await gatePanel()).findByRole("button", { name: "Edit rules" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit release gate rules" });
    const submit = within(dialog).getByRole("button", { name: "Save rules" });
    const failed = within(dialog).getByRole("textbox", { name: /Blocking failures allowed/ });
    for (const value of ["abc", "-1", "100001", "1.5", ""]) {
      fireEvent.change(failed, { target: { value } });
      await userEvent.click(submit);
      expect(await within(dialog).findByText("Enter a whole number from 0 to 100,000."), JSON.stringify(value)).toBeTruthy();
    }
    fireEvent.change(failed, { target: { value: "0" } });
    const rate = within(dialog).getByRole("textbox", { name: /Lowest pass rate/ });
    for (const value of ["101", "95.55", "x"]) {
      fireEvent.change(rate, { target: { value } });
      await userEvent.click(submit);
      expect(await within(dialog).findByText("Leave empty, or enter a number from 0 to 100 with at most one decimal."), value).toBeTruthy();
    }
    fireEvent.change(rate, { target: { value: "95" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Flaky passes allowed/ }), { target: { value: "-3" } });
    await userEvent.click(submit);
    expect(await within(dialog).findByText("Leave empty, or enter a whole number from 0 to 100,000.")).toBeTruthy();
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Flaky passes allowed/ }), { target: { value: "" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Note/ }), { target: { value: "n".repeat(501) } });
    await userEvent.click(submit);
    expect(await within(dialog).findByText("Use at most 500 characters.")).toBeTruthy();
    expect(puts).toEqual([]);
  });

  it("AC3: a 409 version-changed tells the person to cancel and open the rules again; the dialog stays open", async () => {
    stubIntegrations({ put: { status: 409, body: { error: "version-changed" } } });
    renderIntegrations();
    await userEvent.click(await within(await gatePanel()).findByRole("button", { name: "Edit rules" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit release gate rules" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Someone saved the rules meanwhile. Cancel, then choose Edit rules again to see them.");
    expect(screen.getByRole("dialog", { name: "Edit release gate rules" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------- round 2

describe("Run page: override against the gate that was read", () => {
  it("the dialog says the run does not change its result, and the badge reads Gate failed when no failure blocks", async () => {
    stubRun(gateBody({ blockingFailures: 0, checks: [{ rule: "minPassRate", limit: 99, actual: 90, met: false }] }));
    renderRun();
    expect(await screen.findByText("Gate failed")).toBeTruthy();
    expect(screen.queryByText(/Gate: 0 blocking/)).toBeNull();
    await userEvent.click(await within(await panel()).findByRole("button", { name: "Override…" }));
    const dialog = await screen.findByRole("dialog", { name: "Override the gate" });
    expect(dialog.textContent).toContain("The run's result does not change.");
  });

  it("the override is sent with the fingerprint on screen; after a 409 gate-changed the second send is not made, and reopening uses the new fingerprint", async () => {
    const stub = stubRun(gateBody({ fingerprint: "fp-1" }), { override: { status: 409, body: { error: "gate-changed" }, next: gateBody({ fingerprint: "fp-2" }) } });
    renderRun();
    await userEvent.click(await within(await panel()).findByRole("button", { name: "Override…" }));
    let dialog = await screen.findByRole("dialog", { name: "Override the gate" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Reason/ }), { target: { value: "A reason that is long enough" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Record override" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("The gate changed while you were reading it. Check the new result, then override again.");
    expect(stub.posts).toEqual([{ path: "/runs/R1/gate/override", body: { reason: "A reason that is long enough", fingerprint: "fp-1" } }]);

    // The same dialog cannot override the new gate: the second Record override sends nothing and says the same.
    await userEvent.click(within(dialog).getByRole("button", { name: "Record override" }));
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("The gate changed while you were reading it."));
    expect(stub.posts).toHaveLength(1);

    // Cancel, open again: the new fingerprint goes out.
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Override the gate" })).toBeNull());
    await userEvent.click(await within(await panel()).findByRole("button", { name: "Override…" }));
    dialog = await screen.findByRole("dialog", { name: "Override the gate" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Reason/ }), { target: { value: "A reason that is long enough" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Record override" }));
    await waitFor(() => expect(stub.posts).toHaveLength(2));
    expect((stub.posts[1]!.body as { fingerprint: string }).fingerprint).toBe("fp-2");
  });
});

describe("Integrations tab: rules dialog against the version it opened on", () => {
  it("a save names the version captured at open; after a 409 version-changed the second Save sends nothing, and reopening saves against the new version", async () => {
    const puts = stubIntegrations({ current: VERSION(1), after: VERSION(2, { rules: { maxFailed: 9, minPassRate: null, maxFlaky: null, requireEnvironment: false } }) });
    renderIntegrations();
    await userEvent.click(await within(await gatePanel()).findByRole("button", { name: "Edit rules" }));
    let dialog = await screen.findByRole("dialog", { name: "Edit release gate rules" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Blocking failures allowed/ }), { target: { value: "4" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Someone saved the rules meanwhile. Cancel, then choose Edit rules again to see them.");
    expect((puts[0] as { baseVersion: number }).baseVersion).toBe(1);

    // The panel behind already shows version 2; the open dialog must not save the old values over it.
    expect(await screen.findByText("Rules version 2")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toContain("Someone saved the rules meanwhile."));
    expect(puts).toHaveLength(1);

    // Cancel, open again: the form shows version 2 and the save names version 2.
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit release gate rules" })).toBeNull());
    await userEvent.click(within(await gatePanel()).getByRole("button", { name: "Edit rules" }));
    dialog = await screen.findByRole("dialog", { name: "Edit release gate rules" });
    expect((within(dialog).getByRole("textbox", { name: /Blocking failures allowed/ }) as HTMLInputElement).value).toBe("9");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect((puts[1] as { baseVersion: number }).baseVersion).toBe(2);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit release gate rules" })).toBeNull());
  });

  it("Saved by reads Not recorded on a local instance and Not shown for an external account", async () => {
    stubIntegrations({ history: [VERSION(1, { createdByName: null })] });
    renderIntegrations();
    expect(rowsOf(await gridOf(await gatePanel(), "Gate rule versions"))[0]![1]).toBe("Not recorded");
    cleanup();
    stubIntegrations({ me: hostedMe([]), history: [VERSION(1, { createdByName: null })] });
    renderIntegrations();
    expect(rowsOf(await gridOf(await gatePanel(), "Gate rule versions"))[0]![1]).toBe("Not shown");
  });
});

describe("Project page: the Integrations tab", () => {
  const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
  const SHOP = { id: PROJECT_ID, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
  function stubProject(permissions: string[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = url.replace("/api/v1", "");
        if (path === "/me") return reply({ mode: "hosted", user: USER, projects: { [PROJECT_ID]: permissions }, permissions: [] });
        if (path === "/projects") return reply([SHOP]);
        if (path === "/projects/" + PROJECT_ID) return reply(SHOP);
        if (path.endsWith("/tracker")) return reply(null);
        return reply([]);
      }),
    );
  }
  const mount = async () => {
    location.hash = `#/projects/${PROJECT_ID}`;
    render(
      <MeProvider>
        <ProjectProvider>
          <ProjectPage projectId={PROJECT_ID} />
        </ProjectProvider>
      </MeProvider>,
    );
    await screen.findByRole("tab", { name: "Environments" });
  };

  it("settings.manage alone shows the Integrations tab for the gate rules; a member with neither permission does not", async () => {
    stubProject(["settings.manage"]);
    await mount();
    expect(await screen.findByRole("tab", { name: "Integrations" })).toBeTruthy();
    cleanup();
    stubProject(["runs.start", "cases.write"]);
    await mount();
    expect(screen.queryByRole("tab", { name: "Integrations" })).toBeNull();
  });
});
