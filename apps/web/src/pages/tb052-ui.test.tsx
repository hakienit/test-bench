import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProductionConfirm } from "../production-confirm";
import type { AutomatedResult, ResultStep, RunRecord } from "../api";
import { AutomatedSummary } from "./case-automated";
import { ProjectPage } from "./project";
import { RunPage } from "./run";
import { RunRecordPanel, StepList } from "./run-record";
import { RunSuitesPage } from "./run-suites";

// TB-052 slice a (web): production switch and version URL, typed-name confirmation, run record, numbered steps.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const env = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, projectId: P, name, baseUrl: `https://${name}.example.com`, allowedOrigins: [`https://${name}.example.com`], production: false, versionUrl: null, ...extra,
});
const STAGING = env("e1", "staging");
const LIVE = env("e2", "live", { production: true });
const OTHER_LIVE = env("e3", "eu-live", { production: true });

type Route = (path: string, method: string, body: unknown) => Response | unknown;
/** Local instance. Every call is recorded as { method, path, body }. */
function stub(route: Route = () => undefined) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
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
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      if (path === `/projects/${P}/dashboard`) return reply(200, { counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [], attention: { total: 0, items: [] }, qc: null, recent: [] });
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

describe("TB-052 typed-name confirmation", () => {
  it("criterion 10: the button stays disabled until the trimmed text equals the name exactly", async () => {
    const onConfirm = vi.fn(async () => {});
    render(<ProductionConfirm environment="live" confirmLabel="Run 1 suite" onConfirm={onConfirm} onClose={() => {}} />);
    const box = await screen.findByRole("textbox", { name: /Environment name/ });
    const start = screen.getByRole("button", { name: "Run 1 suite" });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    await userEvent.type(box, "Live");
    expect((start as HTMLButtonElement).disabled).toBe(true);
    await userEvent.clear(box);
    await userEvent.type(box, "  live ");
    expect((start as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(start);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("criterion 10: the box names its warning and the typed name in its description", async () => {
    render(<ProductionConfirm environment="live" confirmLabel="Rerun failed" onConfirm={async () => {}} onClose={() => {}} />);
    const box = await screen.findByRole("textbox", { name: /Environment name/ });
    expect(box.getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByText(/is marked production/)).toBeTruthy();
  });

  it("a refused confirmation stays open and says why", async () => {
    stub();
    const onConfirm = vi.fn(async () => Promise.reject(new (await import("../api")).ApiError(409, "production-blocked-for-ai")));
    render(<ProductionConfirm environment="live" confirmLabel="Run" onConfirm={onConfirm} onClose={() => {}} />);
    await userEvent.type(await screen.findByRole("textbox", { name: /Environment name/ }), "live");
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    expect((await screen.findByRole("alert")).textContent).toBe("AI jobs never run on a production environment.");
  });
});

describe("TB-052 Run suites", () => {
  const suite = (id: string, name: string, environmentId: string) => ({
    id, projectId: P, name, kind: "playwright", repositoryId: "r1", workingDir: "", environmentId, targets: [{ id: "default", label: "default", args: [] }],
    env: {}, secretNames: [], originKeys: [], scriptPin: null, timeoutMinutes: 10,
  });
  const suites = [suite("s1", "Smoke", "e2"), suite("s2", "Checkout", "e3"), suite("s3", "Plain", "e1")];
  const route: Route = (path, method) =>
    path === `/projects/${P}/suites` ? suites : path === `/projects/${P}/environments` ? [STAGING, LIVE, OTHER_LIVE] : method === "POST" && path === "/suites/s1/runs" ? { id: "RUN-1", label: "Smoke" } : undefined;

  it("criterion 10: two different production environments in one start are refused and Run is disabled", async () => {
    stub(route);
    mount(<RunSuitesPage />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select Smoke" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Checkout" }));
    expect(await screen.findByText("Start production runs one environment at a time.")).toBeTruthy();
    expect((screen.getByRole("button", { name: /Run 2 suites/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("criteria 6, 10: a production suite asks for the name, then starts with confirmProduction set to the environment's ID, not true", async () => {
    const calls = stub(route);
    mount(<RunSuitesPage />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select Smoke" }));
    expect(await screen.findByText(/live is a production environment/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Run 1 suite" }));
    expect(calls.some((call) => call.method === "POST" && call.path === "/suites/s1/runs")).toBe(false);
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox", { name: /Environment name/ }), "live");
    await userEvent.click(within(dialog).getByRole("button", { name: "Run 1 suite" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST" && call.path === "/suites/s1/runs")?.body).toMatchObject({ environmentId: "e2", confirmProduction: "e2" }));
  });

  it("a suite on a non-production environment starts at once, without the box", async () => {
    const calls = stub((path, method) => (method === "POST" && path === "/suites/s3/runs" ? { id: "RUN-2", label: "Plain" } : route(path, method, undefined)));
    mount(<RunSuitesPage />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select Plain" }));
    await userEvent.click(screen.getByRole("button", { name: "Run 1 suite" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/suites/s3/runs")).toBe(true));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.find((call) => call.path === "/suites/s3/runs")?.body).not.toHaveProperty("confirmProduction");
  });
});

describe("TB-052 environment settings", () => {
  it("criteria 4, 21: the table shows the Production badge, and Edit saves the flag and the version URL", async () => {
    location.hash = `#/projects/${P}`;
    const calls = stub((path, method) => (path === `/projects/${P}/environments` ? [STAGING, LIVE] : method === "PATCH" ? { ...STAGING, production: true } : undefined));
    mount(<ProjectPage projectId={P} />);
    const table = await screen.findByRole("grid", { name: "Environments" });
    expect(await within(table).findByText("Production", { selector: "span" })).toBeTruthy();
    await userEvent.click(await screen.findByRole("button", { name: "Edit environment staging" }));
    const dialog = await screen.findByRole("dialog");
    const production = within(dialog).getByRole("switch", { name: "Production" }) as HTMLInputElement;
    expect(production.checked).toBe(false);
    await userEvent.click(production);
    await userEvent.type(within(dialog).getByRole("textbox", { name: /Version URL/ }), "https://staging.example.com/version");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save environment" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PATCH")?.body).toMatchObject({ production: true, versionUrl: "https://staging.example.com/version", name: "staging" }));
    expect(calls.find((call) => call.method === "PATCH")?.path).toBe("/environments/e1");
  });

  it("an unticked switch sends production false and an empty version URL clears it", async () => {
    location.hash = `#/projects/${P}`;
    const calls = stub((path, method) => (path === `/projects/${P}/environments` ? [LIVE] : method === "PATCH" ? LIVE : undefined));
    mount(<ProjectPage projectId={P} />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit environment live" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("switch", { name: "Production" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Save environment" }));
    await waitFor(() => expect(calls.find((call) => call.method === "PATCH")?.body).toMatchObject({ production: false, versionUrl: null }));
  });

  it("criterion 21: a version URL on another origin shows the server's refusal under the field", async () => {
    location.hash = `#/projects/${P}`;
    stub((path, method) => (method === "POST" ? reply(400, { error: "origin-not-allowed", field: "versionUrl" }) : path === `/projects/${P}/environments` ? [STAGING] : undefined));
    mount(<ProjectPage projectId={P} />);
    await userEvent.click(await screen.findByRole("button", { name: "Add environment" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "qa");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Base URL" }), "https://qa.example.com");
    await userEvent.type(within(dialog).getByRole("textbox", { name: /Version URL/ }), "https://other.example.com/v");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add environment" }));
    expect(await within(dialog).findByText("The version URL must use one of the allowed origins.")).toBeTruthy();
  });
});

describe("TB-052 external accounts", () => {
  it("an environment list of {id, name} renders without a crash", async () => {
    location.hash = `#/projects/${P}`;
    stub((path) => (path === `/projects/${P}/environments` ? [{ id: "e1", name: "staging" }] : undefined));
    mount(<ProjectPage projectId={P} />);
    const table = await screen.findByRole("grid", { name: "Environments" });
    expect(await within(table).findByText("staging")).toBeTruthy();
  });

  it("a step without an error key lists cleanly, failed or not", async () => {
    render(<StepList steps={[{ number: 1, title: "Save", status: "failed", durationMs: 5 }]} />);
    await userEvent.click(screen.getByText("Steps (1, 1 failed)"));
    expect(screen.getByText("Save")).toBeTruthy();
  });
});

describe("TB-052 run record", () => {
  const known: RunRecord = {
    environment: { id: "e2", name: "live", baseUrl: "https://live.example.com", production: true },
    appVersion: { version: "1.4.2", commit: "abc1234" },
    testCommit: { sha: "0123456789abcdef0123456789abcdef01234567", dirty: true },
    notFound: ["SHOP-9", "SHOP-3"],
  };

  it("criterion 44: a run made before the record reads Not recorded in every row", () => {
    render(<RunRecordPanel record={null} />);
    expect(screen.getAllByText("Not recorded")).toHaveLength(3);
  });

  it("criteria 20, 22, 23: environment, version, short commit with the full one on hand, uncommitted note, not found keys", () => {
    render(<RunRecordPanel record={known} />);
    expect(screen.getByText("live")).toBeTruthy();
    expect(screen.getByText("Production")).toBeTruthy();
    expect(screen.getByText("https://live.example.com")).toBeTruthy();
    expect(screen.getByText("1.4.2")).toBeTruthy();
    const short = screen.getByText("0123456789ab");
    expect(short.getAttribute("title")).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(screen.getByRole("button", { name: "Copy full commit" })).toBeTruthy();
    expect(screen.getByText("uncommitted changes")).toBeTruthy();
    expect(screen.getByText("SHOP-9, SHOP-3")).toBeTruthy();
  });

  it("criteria 21, 23: unknown, not exposed, no environment", () => {
    render(<RunRecordPanel record={{ environment: null, appVersion: "not-exposed", testCommit: "unknown", notFound: [] }} />);
    expect(screen.getByText("None")).toBeTruthy();
    expect(screen.getByText(/Not exposed/)).toBeTruthy();
    expect(screen.getByText("Unknown")).toBeTruthy();
    expect(screen.queryByText("Not found")).toBeNull();
  });

  it("a version that did not answer reads Unknown with its reason", () => {
    render(<RunRecordPanel record={{ environment: null, appVersion: "unknown", testCommit: null, notFound: [] }} />);
    expect(screen.getByText(/Unknown: the version URL did not answer/)).toBeTruthy();
    expect(screen.getAllByText("Not recorded")).toHaveLength(1);
  });

  it("an external account sees the environment's name only; hidden rows are left out", () => {
    render(<RunRecordPanel record={{ environment: { name: "live" }, notFound: [] }} />);
    expect(screen.getByText("live")).toBeTruthy();
    expect(screen.queryByText("App version")).toBeNull();
    expect(screen.queryByText("Test commit")).toBeNull();
    expect(screen.queryByText("Production")).toBeNull();
  });
});

describe("TB-052 numbered steps", () => {
  const steps: ResultStep[] = [
    { number: 1, title: "Open the page", status: "passed", durationMs: 120 },
    { number: 2, title: "Save", status: "failed", durationMs: 1500, error: "Expected a toast" },
  ];

  it("criteria 25, 27: the list is folded, counts the failed step and shows number, title, status and error", async () => {
    render(<StepList steps={steps} />);
    const summary = screen.getByText("Steps (2, 1 failed)");
    expect(summary.closest("details")?.open).toBe(false);
    await userEvent.click(summary);
    expect(summary.closest("details")?.open).toBe(true);
    expect(screen.getByText("Open the page")).toBeTruthy();
    expect(screen.getByText("Expected a toast")).toBeTruthy();
    expect(screen.getByRole("img", { name: "failed" })).toBeTruthy();
  });

  const result: AutomatedResult = {
    runId: "RUN-20261101T000000Z-ABCD", runLabel: "Smoke", finishedAt: "2026-11-01T00:00:00Z", environment: "staging", status: "failed", caseVersion: 1, steps: [...steps, { number: 3, title: "Log out", status: "skipped", durationMs: 0 }],
  };

  it("criterion 26: the summary names the run, the version the steps were recorded for, and the extra steps", () => {
    render(<AutomatedSummary result={result} version={2} stepNumbers={[1, 2]} />);
    expect(screen.getByText(/Steps recorded for v1/)).toBeTruthy();
    expect(screen.getByText(/Smoke/).closest("a")?.getAttribute("href")).toContain("runs/RUN-20261101T000000Z-ABCD");
    const extra = screen.getByText("Log out");
    expect(extra).toBeTruthy();
    expect(screen.queryByText("Open the page")).toBeNull();
  });

  it("criterion 26: no note when the versions match, and nothing at all without a result", () => {
    const { container, rerender } = render(<AutomatedSummary result={{ ...result, caseVersion: 2 }} version={2} stepNumbers={[1, 2, 3]} />);
    expect(screen.queryByText(/Steps recorded for/)).toBeNull();
    expect(screen.queryByText(/Extra steps/)).toBeNull();
    rerender(<AutomatedSummary result={null} version={2} stepNumbers={[1]} />);
    expect(container.textContent).toBe("");
  });
});

describe("TB-052 rerun on production", () => {
  const failedRun = {
    id: "RUN-20261101T000000Z-ABCD", projectId: P, suiteId: "s1", label: "Smoke", target: "default", environmentId: "e2", status: "failed", errorCode: "suite-failed", rerunOf: null,
    caseFilter: null, source: "native", createdAt: "2026-11-01T00:00:00Z", startedAt: "2026-11-01T00:00:00Z", finishedAt: "2026-11-01T00:00:10Z", total: 2, passed: 1, failed: 1, skipped: 0, flaky: 0, durationMs: 1000,
    record: { environment: { id: "e2", name: "live", baseUrl: "https://live.example.com", production: true }, appVersion: "not-exposed", testCommit: "unknown", notFound: [] },
  };

  it("criteria 6, 8: a 409 opens the box with the environment's name and the retry carries the environment's ID as confirmProduction; the badge shows", async () => {
    let first = true;
    const calls = stub((path, method) => {
      if (path === "/runs/" + failedRun.id) return failedRun;
      if (path === `/projects/${P}/environments`) return [LIVE];
      if (path.endsWith("/compare")) return { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] };
      if (path.includes("/results")) return { items: [], total: 0 };
      if (method === "POST" && path.endsWith("/rerun-failed")) {
        if (first) {
          first = false;
          return reply(409, { error: "production-confirmation-required" });
        }
        return { ...failedRun, id: "RUN-NEW" };
      }
      return undefined;
    });
    mount(<RunPage runId={failedRun.id} />);
    expect((await screen.findAllByText("Production")).length).toBeGreaterThan(0);
    await userEvent.click((await screen.findAllByRole("button", { name: /Rerun failed/ }))[0]!);
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox", { name: /Environment name/ }), "live");
    await userEvent.click(within(dialog).getByRole("button", { name: "Rerun failed" }));
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/rerun-failed")).map((call) => call.body)).toEqual([{}, { confirmProduction: "e2" }]));
  });
});
