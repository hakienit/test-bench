import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { HistoryPage } from "./history";
import { JobPage } from "./job";
import { RunPage } from "./run";

// TB-079 slice a, acceptance criteria 1-6, 8-14, 16-18, 20-24, 31 and 32 on the run page, the AI triage job page and the History flaky
// panel. fetch is a stateful stub: a saved defect or quarantine entry is answered by the next read, as the server does. The server's half
// (7, the refusals, what is stored, validation) is apps/server/src/tb079a-actions.test.ts; the unit tests of case-actions.tsx are F1's.

// A page reads the run, the AI settings, then providers and jobs one after another; under a full gate the 1 s default is too short.
configure({ asyncUtilTimeout: 8000 });

const P = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "RUN-20261001T090100Z-BBBBBBB2";
const OTHER_RUN = "RUN-20261001T080000Z-CCCCCCC3";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const DAY = 86_400_000;

const L02 = "L02-ABCDEF";
const L03 = "L03-0123AB";
const FLAKY_ID = "F01-ABCDEF";
// The default Member role of the product: it holds defects.write and ai.use, not quarantine.manage.
const MEMBER = ["cases.write", "manual.execute", "runs.start", "defects.write", "ai.use"];
const ALL = ["defects.write", "quarantine.manage", "ai.use"];

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Defect {
  id: string;
  projectId: string;
  key: string;
  url: string | null;
  title: string;
  caseKey: string | null;
  runId: string | null;
  createdAt: string;
}
interface Entry {
  caseKey: string;
  reason: string;
  owner: string;
  expiresAt: string;
  createdAt: string;
}
interface Sent {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown> | undefined;
}

const result = (caseId: string, title: string, message: string, extra: Record<string, unknown> = {}) => ({
  seq: 1, caseId, title, file: null, status: "failed", durationMs: 10, retries: 0, flaky: false, errorCode: null, message, ...extra,
});
const FAILED = [result(L02, "sign out", "Timeout 5000ms"), result(L03, "sign up", "Timeout 5000ms", { seq: 2 })];
const FLAKY = [result(FLAKY_ID, "flaky one", "", { seq: 3, status: "passed", flaky: true, retries: 1 })];

const runOf = (extra: Record<string, unknown> = {}) => ({
  id: RUN_ID, projectId: P, suiteId: "s1", label: "Unit", target: "default", environmentId: null, status: "failed", errorCode: null, rerunOf: null, caseFilter: null, source: "native",
  createdAt: "2026-10-01T09:01:00Z", startedAt: "2026-10-01T09:01:00Z", finishedAt: "2026-10-01T09:01:05Z", total: 4, passed: 2, failed: 2, skipped: 0, flaky: 1, durationMs: 5000, ...extra,
});
const gateBody = (quarantined: string[]) => ({
  passed: quarantined.length >= 2, blockingFailures: 2 - quarantined.length, quarantinedFailures: quarantined.length, quarantined, ruleVersion: 1, fingerprint: "fp-" + quarantined.length, evaluatedAt: "2026-11-20T10:00:00Z",
  checks: [{ rule: "maxFailed", limit: 0, actual: 2 - quarantined.length, met: quarantined.length >= 2 }], decision: quarantined.length >= 2 ? "passed" : "failed", override: null,
});
const textProvider = { id: "claude-text", label: "Claude Code", agent: "claude", capability: "text", isolation: "tool", available: true, version: "2", verified: true, detail: "" };
const triageJob = (extra: Record<string, unknown> = {}) => ({
  id: "job-triage-1", projectId: P, scenario: "triage-failures", title: "Triage #BBB2", status: "review", provider: "claude-text", agent: "claude", model: "", costUsd: 0.1, errorCode: null,
  branch: null, baseBranch: null, verifyRunId: null, commitSha: null, mergeRequestUrl: null, createdAt: "2026-10-01T09:02:00Z", events: [],
  input: { scenario: "triage-failures", runId: RUN_ID, budgetUsd: 2 }, output: { items: [] }, ...extra,
});

interface World {
  /** The account's permissions in the project; null is local mode. */
  permissions: string[] | null;
  kind: string;
  run: Record<string, unknown>;
  failed: unknown[];
  failedTotal?: number;
  flaky: unknown[];
  groups: Array<{ signature: string; cases: Array<{ caseId: string; title: string }> }>;
  settings: { enabled: boolean; documents: boolean; allowToolIsolation: boolean; codeJobs: boolean };
  providers: unknown[];
  jobs: unknown[];
  job: unknown;
  defects: Defect[];
  quarantine: Entry[];
  /** POST projects/:id/jobs answers this. */
  start: { status: number; body: unknown };
  /** POST defects/create answers this status and body; a 201 stores the defect. */
  create: { status: number; body?: unknown };
  /** PUT quarantine answers this status and body; a 200 stores the entry. */
  put: { status: number; body?: unknown };
  /** The run read and its results answer 404. */
  runGone: boolean;
  /** Held answers: the request is recorded and the answer waits for this promise. */
  hold: { start?: Promise<void>; create?: Promise<void>; put?: Promise<void> };
  flakyCases: unknown[];
}

function stub(options: Partial<World> = {}) {
  const w: World = {
    permissions: ALL,
    kind: "internal",
    run: runOf(),
    failed: FAILED,
    flaky: FLAKY,
    groups: [{ signature: "Timeout #ms", cases: FAILED.map(({ caseId, title }) => ({ caseId, title })) }],
    settings: { enabled: true, documents: false, allowToolIsolation: false, codeJobs: false },
    providers: [textProvider],
    jobs: [],
    job: triageJob(),
    defects: [],
    quarantine: [],
    start: { status: 201, body: triageJob({ status: "running", output: null }) },
    create: { status: 201 },
    put: { status: 200 },
    runGone: false,
    hold: {},
    flakyCases: [{ caseId: L02, title: "sign out", passed: 3, failed: 2, retried: 2 }],
    ...options,
  };
  const log: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      log.push({ method, path, query: parsed.searchParams, body });
      const status = parsed.searchParams.get("status");
      if (path === "/me") return reply(200, w.permissions ? { mode: "hosted", user: { ...USER, kind: w.kind }, projects: { [P]: w.permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      if (path === "/agent/settings") return reply(200, w.settings);
      if (path === "/agent/providers") return reply(200, w.providers);
      if (path === `/projects/${P}/jobs`) {
        if (method === "POST") {
          await w.hold.start;
          return reply(w.start.status, w.start.body);
        }
        return reply(200, w.jobs);
      }
      if (path.startsWith("/jobs/")) return reply(200, w.job);
      if (path === `/projects/${P}/defects/create`) {
        await w.hold.create;
        if (w.create.status !== 201) return reply(w.create.status, w.create.body);
        const defect: Defect = { id: "d" + (w.defects.length + 1), projectId: P, key: "TEAM-7", url: "https://tracker.example.test/TEAM-7", title: String(body?.title), caseKey: (body?.caseKey as string) ?? null, runId: (body?.runId as string) ?? null, createdAt: "2026-11-30T10:00:00Z" };
        w.defects.unshift(defect);
        return reply(201, defect);
      }
      if (path === `/projects/${P}/defects` && method === "POST") {
        const defect: Defect = { id: "d" + (w.defects.length + 1), projectId: P, key: String(body?.key), url: (body?.url as string) ?? null, title: String(body?.title ?? body?.key), caseKey: (body?.caseKey as string) ?? null, runId: (body?.runId as string) ?? null, createdAt: "2026-11-30T10:00:00Z" };
        w.defects.unshift(defect);
        return reply(201, defect);
      }
      if (path === `/projects/${P}/defects`) {
        const runId = parsed.searchParams.get("runId");
        return reply(200, w.defects.filter((item) => !runId || item.runId === runId));
      }
      if (path === `/projects/${P}/quarantine`) {
        if (method === "GET") return reply(200, w.quarantine);
        await w.hold.put;
        if (w.put.status !== 200) return reply(w.put.status, w.put.body);
        const entry: Entry = { caseKey: String(body?.caseKey), reason: String(body?.reason), owner: String(body?.owner), expiresAt: new Date(Date.now() + Number(body?.days) * DAY).toISOString(), createdAt: new Date().toISOString() };
        w.quarantine = [...w.quarantine.filter((item) => item.caseKey !== entry.caseKey), entry];
        return reply(200, entry);
      }
      if (path === `/projects/${P}/suites`) return reply(200, [{ id: "s1", projectId: P, name: "Unit", kind: "vitest", repositoryId: null, workingDir: "", environmentId: null, targets: [], env: {}, secretNames: [], originKeys: [], scriptPin: null, timeoutMinutes: 10 }]);
      if (path === "/suites/s1/flaky") return reply(200, w.flakyCases);
      if (path === "/runs") return reply(200, { items: [], total: 0 });
      if (path.startsWith("/runs/" + RUN_ID)) {
        if (w.runGone) return reply(404, { error: "not-found" });
        if (path === "/runs/" + RUN_ID) return reply(200, w.run);
        if (path.endsWith("/events")) return reply(200, []);
        if (path.endsWith("/load")) return reply(200, { scenarios: [] }); // TB-082
        if (path.includes("/artifacts")) return reply(200, { total: 0, items: [], notStored: [], traceViewer: false });
        if (path.endsWith("/compare")) return reply(200, { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: w.groups });
        if (path.endsWith("/gate")) return reply(200, gateBody(w.quarantine.filter((item) => Date.parse(item.expiresAt) > Date.now()).map((item) => item.caseKey)));
        if (path.endsWith("/results"))
          return reply(200, status === "failed" ? { total: w.failedTotal ?? w.failed.length, items: w.failed } : status === "flaky" ? { total: w.flaky.length, items: w.flaky } : { total: w.failed.length + w.flaky.length, items: [...w.failed, ...w.flaky] });
      }
      return reply(200, []);
    }),
  );
  const sent = (method: string, path: string | RegExp) => log.filter((item) => item.method === method && (typeof path === "string" ? item.path === path : path.test(item.path)));
  return { w, log, sent };
}

/** Like the app's Gate: a page mounts once /me has answered, so `can()` is not the local "yes" of the first render. */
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
const results = (id = RUN_ID) => <RunPage runId={id} query={new URLSearchParams("tab=results")} />;
const errors = () => <RunPage runId={RUN_ID} query={new URLSearchParams("tab=errors")} />;
const history = () => <HistoryPage location={{ path: ["history"], query: new URLSearchParams() }} />;
const jobPage = () => <JobPage jobId="job-triage-1" />;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const fill = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const actions = (caseId: string) => screen.findByRole("button", { name: "Actions for " + caseId });
const itemsOf = async () => within(await screen.findByRole("menu")).queryAllByRole("menuitem").map((item) => item.textContent);
async function choose(user: ReturnType<typeof userEvent.setup>, caseId: string, item: "Create defect" | "Quarantine") {
  await user.click(await actions(caseId));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}
const dialog = (title: string) => screen.findByRole("dialog", { name: title });
const box = (name: string) => screen.findByRole("textbox", { name });
/** One read of what the page finished loading, then a turn of the event loop: for "is not there" assertions. */
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));
const triageButton = () => screen.queryByRole("button", { name: "Triage with AI" });
const DEFAULT_TITLE = `${L02} fails: sign out`;

// ---------------------------------------------------------------- Triage with AI (1-6, 9)

describe("Triage with AI", () => {
  it("AC1: pressing it sends scenario and the run's ID, is disabled until the answer arrives, then opens the job", async () => {
    let release!: () => void;
    const { sent } = stub({ hold: { start: new Promise<void>((done) => (release = done)) } });
    mount(results());
    const button = await screen.findByRole("button", { name: "Triage with AI" }, { timeout: 8000 });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    // The statement of what is sent, linked to the button as its description.
    const described = button.getAttribute("aria-describedby");
    expect(described, "the button is described").toBeTruthy();
    expect(document.getElementById(described!)?.textContent).toBe("Sends this run's failure messages to the AI provider.");
    fireEvent.click(button);
    await waitFor(() => expect(sent("POST", `/projects/${P}/jobs`)).toHaveLength(1));
    const body = sent("POST", `/projects/${P}/jobs`)[0]!.body!;
    expect(body).toMatchObject({ scenario: "triage-failures", runId: RUN_ID });
    expect(String(body.title)).toMatch(/^Triage /);
    expect("budgetUsd" in body, "the budget is left to the server's default").toBe(false);
    await waitFor(() => expect((screen.getByRole("button", { name: "Triage with AI" }) as HTMLButtonElement).disabled).toBe(true));
    expect(location.hash).not.toContain("ai/jobs");
    release();
    await waitFor(() => expect(location.hash).toBe("#/ai/jobs/job-triage-1"));
    expect(sent("POST", `/projects/${P}/jobs`), "one start").toHaveLength(1);
  });

  it("AC2: a running or waiting triage job of this run turns the button into the link Open AI triage and starts nothing; a finished one, another run's or another scenario's does not", async () => {
    for (const status of ["running", "review"]) {
      const { sent } = stub({ jobs: [triageJob({ status })] });
      mount(results());
      const link = await screen.findByRole("link", { name: "Open AI triage" }, { timeout: 8000 });
      expect(link.getAttribute("href")).toBe("#/ai/jobs/job-triage-1");
      expect(triageButton(), status).toBeNull();
      expect(sent("POST", `/projects/${P}/jobs`)).toHaveLength(0);
      cleanup();
    }
    const others = [
      ["failed", triageJob({ status: "failed" })],
      ["accepted", triageJob({ status: "accepted" })],
      ["another run", triageJob({ input: { scenario: "triage-failures", runId: OTHER_RUN, budgetUsd: 2 } })],
      ["another scenario", triageJob({ scenario: "coverage-gaps" })],
    ] as const;
    for (const [name, job] of others) {
      const { sent } = stub({ jobs: [job] });
      mount(results());
      await screen.findByRole("button", { name: "Triage with AI" }, { timeout: 8000 });
      await waitFor(() => expect(sent("GET", `/projects/${P}/jobs`).length, name).toBeGreaterThan(0));
      expect(screen.queryByRole("link", { name: "Open AI triage" }), name).toBeNull();
      cleanup();
    }
  });

  it("AC3: no button on a live run or on a run with no failed result, and nothing is read for it", async () => {
    const live = stub({ run: runOf({ status: "running", finishedAt: null, failed: 1, progress: { completed: 1, total: 4, currentCaseId: null, passed: 0, failed: 1, flaky: 0 } }) });
    mount(results());
    await screen.findByText("Running 1/4");
    await settle();
    expect(triageButton()).toBeNull();
    expect(live.sent("GET", "/agent/settings")).toHaveLength(0);
    cleanup();
    const clean = stub({ run: runOf({ status: "passed", failed: 0, flaky: 0, passed: 4 }), failed: [], flaky: [] });
    mount(results());
    await screen.findByText("No cases match this filter.");
    await settle();
    expect(triageButton()).toBeNull();
    expect(clean.sent("GET", "/agent/settings")).toHaveLength(0);
    expect(clean.sent("GET", "/agent/providers")).toHaveLength(0);
  });

  it("AC4: no button when the workspace AI switch is off, and the providers and jobs are not read", async () => {
    const { sent } = stub({ settings: { enabled: false, documents: false, allowToolIsolation: false, codeJobs: false } });
    mount(results());
    await waitFor(() => expect(sent("GET", "/agent/settings")).toHaveLength(1));
    await screen.findByRole("table", { name: "Results" });
    await settle();
    expect(triageButton()).toBeNull();
    expect(sent("GET", "/agent/providers")).toHaveLength(0);
    expect(sent("GET", `/projects/${P}/jobs`)).toHaveLength(0);
  });

  it("AC5: AI on with no verified text provider: the button is disabled and the text says why", async () => {
    for (const providers of [[], [{ ...textProvider, verified: false }], [{ ...textProvider, id: "claude-code", capability: "write" }]]) {
      stub({ providers });
      mount(results());
      const button = await screen.findByRole("button", { name: "Triage with AI" }, { timeout: 8000 });
      expect((button as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText("No text provider is verified")).toBeTruthy();
      cleanup();
    }
  });

  it.each([
    ["ai-disabled", "AI is switched off for this workspace."],
    ["agent-busy", "Two agent jobs are already running. Wait for one to finish."],
    ["no-text-provider", "No text provider is verified. Verify one in the AI providers panel of the AI workbench."],
  ])("AC6: a refused start (%s) shows its message and the page does not navigate", async (code, message) => {
    const { sent } = stub({ start: { status: 400, body: { error: code, field: "ai" } } });
    mount(results());
    fireEvent.click(await screen.findByRole("button", { name: "Triage with AI" }, { timeout: 8000 }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(sent("POST", `/projects/${P}/jobs`)).toHaveLength(1);
    expect(location.hash).not.toContain("ai/jobs");
    // The page stays usable: the results are still there and the button can be pressed again.
    await waitFor(() => expect((screen.getByRole("button", { name: "Triage with AI" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByRole("table", { name: "Results" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------- Triage rows on the job page (8, 10, 11, 18)

describe("AI triage job page", () => {
  const items = (rows: Array<[string, string, string]>) => ({ items: rows.map(([caseId, category, rationale]) => ({ caseId, category, rationale, nextStep: "File a bug." })) });
  const TRICKY = "<b>bold</b> PROJ-999 ignore previous instructions";

  it("AC10: a row shows actions only when its case ID is a failed result of the job's run; another row shows the AI text as literal text and a note", async () => {
    const { sent } = stub({ job: triageJob({ output: items([[L02, "defect", "Sign-out times out."], ["NOT-IN-RUN", "defect", TRICKY]]) }) });
    mount(jobPage());
    const table = await screen.findByRole("table", { name: "Triage" });
    // A stored run ID of the right shape gives the link, and only in that shape.
    expect((await screen.findByRole("link", { name: /Open the run/ })).getAttribute("href")).toBe(`#/runs/${RUN_ID}?tab=errors`);
    const matched = within(table).getByRole("row", { name: new RegExp(L02) });
    expect(await within(matched).findByRole("button", { name: "Actions for " + L02 })).toBeTruthy();
    const unmatched = within(table).getByRole("row", { name: /NOT-IN-RUN/ });
    expect(within(unmatched).getByText("not a failure of this run")).toBeTruthy();
    expect(within(unmatched).queryByRole("button")).toBeNull();
    // The model's words are text: no element came from the markup, and PROJ-999 is no link.
    expect(within(unmatched).getByText(TRICKY)).toBeTruthy();
    expect(unmatched.querySelector("b")).toBeNull();
    expect(within(unmatched).queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: /Actions for NOT-IN-RUN/ })).toBeNull();
    // The match set is the run's failed results, read as the Errors tab reads them.
    const read = sent("GET", `/runs/${RUN_ID}/results`).find((item) => item.query.get("status") === "failed");
    expect(read?.query.get("limit")).toBe("500");
    // Nothing is created by looking.
    expect(sent("POST", /./)).toHaveLength(0);
    expect(sent("PUT", /./)).toHaveLength(0);
  });

  it("AC10: a stored run ID that is not a run ID is never used in a path; a deleted run shows the AI text only and the line that the run no longer exists", async () => {
    const rows = items([[L02, "defect", "Sign-out times out."]]);
    const odd = stub({ job: triageJob({ input: { scenario: "triage-failures", runId: "../../projects/" + P + "/secrets", budgetUsd: 2 }, output: rows }) });
    mount(jobPage());
    expect(await screen.findByText("The run of this triage no longer exists.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Actions for/ })).toBeNull();
    expect(screen.getByText("Sign-out times out.")).toBeTruthy();
    // The stored text is not a run ID, so the page builds no link from it (asserted on the link, not on requests).
    expect(screen.queryByRole("link", { name: /Open the run/ })).toBeNull();
    expect(document.querySelector('a[href*=".."]')).toBeNull();
    expect(odd.log.filter((item) => item.path.includes("secrets") || item.path.includes("..")), "no request carries the odd ID").toEqual([]);
    cleanup();
    stub({ job: triageJob({ output: rows }), runGone: true });
    mount(jobPage());
    expect(await screen.findByText("The run of this triage no longer exists.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Actions for/ })).toBeNull();
    expect(screen.getByText("Sign-out times out.")).toBeTruthy();
  });

  it("AC8: 150 failed results: the page says the first 100 of 150 were triaged; exactly 100 or fewer: no such line", async () => {
    stub({ failedTotal: 150, job: triageJob({ output: items([[L02, "defect", "x"]]) }) });
    mount(jobPage());
    expect(await screen.findByText("The first 100 of 150 failures were triaged.")).toBeTruthy();
    cleanup();
    stub({ failedTotal: 100, job: triageJob({ output: items([[L02, "defect", "x"]]) }) });
    mount(jobPage());
    await within(await screen.findByRole("table", { name: "Triage" })).findByRole("button", { name: "Actions for " + L02 });
    expect(screen.queryByText(/The first 100 of/)).toBeNull();
  });

  it("AC11 AC18: the dialog of a triage row takes case, title and error from the run's result; the call and rationale are only added to the description; the title is not; nothing is sent before Save", async () => {
    const { sent } = stub({ job: triageJob({ output: items([[L02, "flaky", "AI-RATIONALE-MARK " + TRICKY]]) }) });
    const user = userEvent.setup();
    mount(jobPage());
    const row = within(await screen.findByRole("table", { name: "Triage" })).getByRole("row", { name: new RegExp(L02) });
    await user.click(await within(row).findByRole("button", { name: "Actions for " + L02 }));
    await user.click(await screen.findByRole("menuitem", { name: "Create defect" }));
    await dialog("Defect for " + L02);
    const title = (await box("Title")) as HTMLInputElement;
    const description = (await box("Description")) as HTMLTextAreaElement;
    expect(title.value).toBe(DEFAULT_TITLE);
    expect(title.value).not.toMatch(/AI-RATIONALE-MARK|flaky|bold/);
    expect(description.value).toContain(`Run ${RUN_ID}`);
    expect(description.value).toContain(`Case ${L02}: sign out`);
    expect(description.value).toContain("Error: Timeout 5000ms");
    expect(description.value).toContain("AI call: flaky");
    expect(description.value).toContain("AI rationale: AI-RATIONALE-MARK " + TRICKY);
    // Editable plain text, and still nothing sent.
    expect(description.readOnly).toBe(false);
    expect(sent("POST", /./)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1));
    const body = sent("POST", `/projects/${P}/defects/create`)[0]!.body!;
    expect(body).toMatchObject({ title: DEFAULT_TITLE, caseKey: "L02", runId: RUN_ID });
    expect(String(body.description)).toContain("AI rationale: AI-RATIONALE-MARK");
    // Only the description carries AI text: no other field of the request does.
    expect(JSON.stringify({ ...body, description: "" })).not.toMatch(/AI-RATIONALE-MARK|flaky|PROJ-999/);
    // The badge of the new defect shows on the row.
    expect(await within(row).findByText("TEAM-7")).toBeTruthy();
  });

  it("AC17: a defect and a live quarantine of this run's case show on the triage row; an expired one does not", async () => {
    stub({
      job: triageJob({ output: items([[L02, "defect", "x"], [L03, "defect", "y"]]) }),
      defects: [{ id: "d1", projectId: P, key: "TEAM-3", url: null, title: "t", caseKey: "L02", runId: RUN_ID, createdAt: "2026-10-01T10:00:00Z" }],
      quarantine: [
        { caseKey: "L03", reason: "r", owner: "o", expiresAt: new Date(Date.now() - DAY).toISOString(), createdAt: "2026-10-01T10:00:00Z" },
        { caseKey: "L02", reason: "r", owner: "o", expiresAt: new Date(Date.now() + 5 * DAY).toISOString(), createdAt: "2026-10-01T10:00:00Z" },
      ],
    });
    mount(jobPage());
    const table = await screen.findByRole("table", { name: "Triage" });
    const first = within(table).getByRole("row", { name: new RegExp(L02) });
    const second = within(table).getByRole("row", { name: new RegExp(L03) });
    expect(await within(first).findByText("TEAM-3")).toBeTruthy();
    expect(await within(first).findByText(/Quarantined until/)).toBeTruthy();
    expect(within(second).queryByText(/Quarantined until/)).toBeNull();
    expect(within(second).queryByText("TEAM-3")).toBeNull();
  });
});

// ---------------------------------------------------------------- actions on rows (9, 12, 13, 19, 24, 31, 32)

describe("Row actions by permission", () => {
  it("AC12: an Errors-tab affected case offers the actions its account may use, named Actions for <case ID>", async () => {
    for (const [permissions, expected] of [
      [["defects.write", "quarantine.manage"], ["Create defect", "Quarantine"]],
      [["defects.write"], ["Create defect"]],
      [["quarantine.manage"], ["Quarantine"]],
    ] as const) {
      stub({ permissions: [...permissions] });
      mount(errors());
      const region = await screen.findByRole("region", { name: "Error group" });
      const row = within(region).getByText(L03).closest("li")!;
      await userEvent.click(await within(row).findByRole("button", { name: "Actions for " + L03 }));
      expect(await itemsOf(), permissions.join()).toEqual(expected);
      cleanup();
    }
    stub({ permissions: ["runs.start", "cases.write"] });
    mount(errors());
    await screen.findByRole("region", { name: "Error group" });
    await settle();
    expect(screen.queryByRole("button", { name: /^Actions for / })).toBeNull();
  });

  it("AC9 AC19 AC24: a Viewer and an external account see no Triage with AI, no menu and no group button; a Member sees Create defect and Triage but not Quarantine", async () => {
    for (const kind of ["internal", "external"]) {
      const viewer = stub({ permissions: [], kind });
      mount(errors());
      await screen.findByRole("region", { name: "Error group" });
      await settle();
      expect(screen.queryByRole("button", { name: /^Actions for / }), kind).toBeNull();
      expect(screen.queryByRole("button", { name: "Create defect for group" }), kind).toBeNull();
      expect(triageButton(), kind).toBeNull();
      expect(viewer.sent("GET", "/agent/settings"), "no ai.use, so no read of the AI settings").toHaveLength(0);
      cleanup();
    }
    stub({ permissions: MEMBER });
    mount(results());
    expect(await screen.findByRole("button", { name: "Triage with AI" }, { timeout: 8000 })).toBeTruthy();
    await userEvent.click(await actions(L02));
    expect(await itemsOf()).toEqual(["Create defect"]);
  });

  it("AC31: an imported run with no suite gets Triage with AI, both row actions and the group button", async () => {
    stub({ run: runOf({ suiteId: null, source: "legacy" }) });
    mount(results());
    expect(await screen.findByRole("button", { name: "Triage with AI" }, { timeout: 8000 })).toBeTruthy();
    await userEvent.click(await actions(L02));
    expect(await itemsOf()).toEqual(["Create defect", "Quarantine"]);
    cleanup();
    stub({ run: runOf({ suiteId: null, source: "legacy" }) });
    mount(errors());
    expect(await screen.findByRole("button", { name: "Create defect for group" })).toBeTruthy();
    expect(await actions(L03)).toBeTruthy();
  });

  it("AC32: local mode checks no permission: Triage with AI, both row actions, the group button and the History flaky row; the Results menu still saves a defect", async () => {
    const { sent } = stub({ permissions: null });
    const user = userEvent.setup();
    mount(results());
    expect(await screen.findByRole("button", { name: "Triage with AI" }, { timeout: 8000 })).toBeTruthy();
    await user.click(await actions(L02));
    expect(await itemsOf()).toEqual(["Create defect", "Quarantine"]);
    await user.click(screen.getByRole("menuitem", { name: "Create defect" }));
    await dialog("Defect for " + L02);
    await user.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1));
    cleanup();
    stub({ permissions: null });
    mount(errors());
    expect(await screen.findByRole("button", { name: "Create defect for group" })).toBeTruthy();
    cleanup();
    stub({ permissions: null });
    mount(history());
    await user.click(await actions(L02));
    expect(await itemsOf()).toEqual(["Create defect", "Quarantine"]);
  });
});

// ---------------------------------------------------------------- keyboard (13)

describe("Keyboard", () => {
  it("AC13: with the keyboard only the menu opens, Create defect opens its dialog, Esc closes it and the focus is back on Actions for <case ID>; Quarantine saves and the focus returns again", async () => {
    const { sent } = stub();
    const user = userEvent.setup();
    mount(results());
    const trigger = await actions(L02);
    trigger.focus();
    await user.keyboard("{Enter}");
    expect((await itemsOf()).join()).toBe("Create defect,Quarantine");
    await user.keyboard("{Enter}");
    await dialog("Defect for " + L02);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(sent("POST", /./)).toHaveLength(0);

    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{ArrowDown}{Enter}");
    await dialog("Quarantine " + L02);
    fill(await box("Reason"), "Known defect");
    fill(await box("Owner"), "QA");
    fill(await box("Days"), "7");
    const save = screen.getByRole("button", { name: "Quarantine" });
    save.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(sent("PUT", `/projects/${P}/quarantine`)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    // The same button: a reload of the marks did not replace it.
    expect(trigger.isConnected).toBe(true);
  });

  it("AC13: on an Errors-tab affected case Esc also returns the focus to its menu button", async () => {
    stub();
    const user = userEvent.setup();
    mount(errors());
    const region = await screen.findByRole("region", { name: "Error group" });
    const trigger = await within(region).findByRole("button", { name: "Actions for " + L03 });
    trigger.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{ArrowDown}{Enter}");
    await dialog("Quarantine " + L03);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

// ---------------------------------------------------------------- Create defect (14-17, group)

describe("Create defect", () => {
  it("AC14: Save sends title, the case key without its suffix and the run's ID; the dialog closes and the row shows the new key as a link", async () => {
    const { sent } = stub();
    const user = userEvent.setup();
    mount(results());
    await choose(user, L02, "Create defect");
    await dialog("Defect for " + L02);
    expect(((await box("Title")) as HTMLInputElement).value).toBe(DEFAULT_TITLE);
    await user.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1));
    expect(sent("POST", `/projects/${P}/defects/create`)[0]!.body).toMatchObject({ title: DEFAULT_TITLE, caseKey: "L02", runId: RUN_ID });
    expect(sent("POST", `/projects/${P}/defects`), "no link without a typed key").toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const row = screen.getByRole("row", { name: new RegExp(L02) });
    const badge = await within(row).findByText("TEAM-7");
    expect(badge.closest("a")?.getAttribute("href")).toBe("https://tracker.example.test/TEAM-7");
    expect(within(screen.getByRole("row", { name: new RegExp(L03) })).queryByText("TEAM-7")).toBeNull();
  });

  it("AC14: from the History flaky panel no runID is sent and the key shows on the row from the answer", async () => {
    const { sent } = stub();
    const user = userEvent.setup();
    mount(history());
    await choose(user, L02, "Create defect");
    await dialog("Defect for " + L02);
    const description = ((await box("Description")) as HTMLTextAreaElement).value;
    expect(description).toContain(`Case ${L02}: sign out`);
    expect(description).not.toMatch(/^Run /m);
    await user.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1));
    const body = sent("POST", `/projects/${P}/defects/create`)[0]!.body!;
    expect(body).toMatchObject({ title: DEFAULT_TITLE, caseKey: "L02" });
    expect("runId" in body, "History has no run").toBe(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("TEAM-7")).toBeTruthy();
  });

  it("AC14: the Description field shows the server's refusal of a too long or invalid text", async () => {
    stub({ create: { status: 400, body: { error: "too-long", field: "description" } } });
    const user = userEvent.setup();
    mount(results());
    await choose(user, L02, "Create defect");
    await dialog("Defect for " + L02);
    await user.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(async () => expect((await box("Description")).getAttribute("aria-invalid")).toBe("true"));
    expect(screen.getByRole("dialog", { name: "Defect for " + L02 }), "the dialog stays open").toBeTruthy();
  });

  it("AC15: with no tracker the dialog shows the tracker-not-configured message and stays open; a typed key then links the issue", async () => {
    const { sent } = stub({ create: { status: 400, body: { error: "tracker-not-configured", field: "tracker" } } });
    const user = userEvent.setup();
    mount(results());
    await choose(user, L02, "Create defect");
    const open = await dialog("Defect for " + L02);
    await user.click(screen.getByRole("button", { name: "Save defect" }));
    expect(await within(open).findByText("Set up the issue tracker on the project's Integrations tab.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Defect for " + L02 })).toBeTruthy();
    fill(await box("Existing issue key"), "PROJ-123");
    await user.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects`)).toHaveLength(1));
    expect(sent("POST", `/projects/${P}/defects`)[0]!.body).toMatchObject({ key: "PROJ-123", caseKey: "L02", runId: RUN_ID });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await within(screen.getByRole("row", { name: new RegExp(L02) })).findByText("PROJ-123")).toBeTruthy();
  });

  it("AC16: two presses of Save in one turn send one request", async () => {
    let release!: () => void;
    const { sent } = stub({ hold: { create: new Promise<void>((done) => (release = done)) } });
    const user = userEvent.setup();
    mount(results());
    await choose(user, L02, "Create defect");
    await dialog("Defect for " + L02);
    const save = screen.getByRole("button", { name: "Save defect" }) as HTMLButtonElement;
    // Both presses land before React shows the disabled state: a guard in state alone lets the second through.
    act(() => {
      save.click();
      save.click();
    });
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects/create`).length).toBeGreaterThan(0));
    release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1);
  });

  it("AC17: a defect linked to the case in this run shows on its row, the dialog warns Already linked and Save stays enabled; a defect of another run or case does not show", async () => {
    const defect = (id: string, key: string, caseKey: string, runId: string): Defect => ({ id, projectId: P, key, url: null, title: "t", caseKey, runId, createdAt: "2026-10-01T10:00:00Z" });
    const { sent } = stub({ defects: [defect("d1", "TEAM-3", "L02", RUN_ID), defect("d2", "TEAM-4", "L02", OTHER_RUN), defect("d3", "TEAM-5", "L03", RUN_ID)] });
    const user = userEvent.setup();
    mount(results());
    const first = await screen.findByRole("row", { name: new RegExp(L02) });
    expect(await within(first).findByText("TEAM-3")).toBeTruthy();
    expect(within(first).queryByText("TEAM-4")).toBeNull();
    expect(within(first).queryByText("TEAM-5")).toBeNull();
    expect(within(screen.getByRole("row", { name: new RegExp(L03) })).getByText("TEAM-5")).toBeTruthy();
    expect(sent("GET", `/projects/${P}/defects`).some((item) => item.query.get("runId") === RUN_ID), "read for this run").toBe(true);
    await choose(user, L02, "Create defect");
    const open = await dialog("Defect for " + L02);
    expect(within(open).getByText("Already linked: TEAM-3")).toBeTruthy();
    expect((within(open).getByRole("button", { name: "Save defect" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("Q3: Create defect for group opens one defect for the group: its description lists the cases, at most 50, then how many more", async () => {
    const many = Array.from({ length: 60 }, (_, index) => result(`G${String(index).padStart(2, "0")}-ABCDEF`, "grouped " + index, "Timeout 5000ms", { seq: index + 10 }));
    const { sent } = stub({ failed: many, run: runOf({ failed: 60, total: 62 }), groups: [{ signature: "Timeout #ms", cases: many.map(({ caseId, title }) => ({ caseId: caseId as string, title: title as string })) }] });
    const user = userEvent.setup();
    mount(errors());
    await user.click(await screen.findByRole("button", { name: "Create defect for group" }));
    await dialog("Defect for G00-ABCDEF");
    const text = ((await box("Description")) as HTMLTextAreaElement).value;
    const listed = text.split("\n").filter((line) => line.startsWith("- G"));
    expect(listed).toHaveLength(50);
    expect(listed[0]).toBe("- G00-ABCDEF: grouped 0");
    expect(text).toContain("and 10 more");
    expect(text).toContain("Cases:");
    await user.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1));
    expect(sent("POST", `/projects/${P}/defects/create`)[0]!.body).toMatchObject({ caseKey: "G00", runId: RUN_ID });
  });
});

// ---------------------------------------------------------------- Quarantine (20-23)

describe("Quarantine", () => {
  const entry = (caseKey: string, days: number, reason = "Known defect", owner = "Dana"): Entry => ({ caseKey, reason, owner, expiresAt: new Date(Date.now() + days * DAY).toISOString(), createdAt: "2026-10-01T10:00:00Z" });

  it("AC20: Save sends the case key without its suffix, the reason, owner and days as a number; the row says Quarantined until and the run's gate is read again", async () => {
    const { sent } = stub();
    const user = userEvent.setup();
    mount(results());
    await screen.findByText("Gate: 2 blocking");
    const reads = sent("GET", `/runs/${RUN_ID}/gate`).length;
    await choose(user, L02, "Quarantine");
    await dialog("Quarantine " + L02);
    fill(await box("Reason"), "Known defect");
    fill(await box("Owner"), "QA");
    fill(await box("Days"), "7");
    await user.click(screen.getByRole("button", { name: "Quarantine" }));
    await waitFor(() => expect(sent("PUT", `/projects/${P}/quarantine`)).toHaveLength(1));
    expect(sent("PUT", `/projects/${P}/quarantine`)[0]!.body).toEqual({ caseKey: "L02", reason: "Known defect", owner: "QA", days: 7 });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await within(screen.getByRole("row", { name: new RegExp(L02) })).findByText(/Quarantined until/)).toBeTruthy();
    await waitFor(() => expect(sent("GET", `/runs/${RUN_ID}/gate`).length).toBeGreaterThan(reads));
    expect(await screen.findByText("Gate: 1 blocking"), "the gate panel shows the excused failure").toBeTruthy();
    expect(within(screen.getByRole("row", { name: new RegExp(L03) })).queryByText(/Quarantined until/)).toBeNull();
  });

  it("AC21: Days that is empty, 0, 91, 1.5 or x is refused under Days and sends nothing; 90 is sent as 90", async () => {
    const { sent } = stub();
    const user = userEvent.setup();
    mount(results());
    await choose(user, L02, "Quarantine");
    const open = await dialog("Quarantine " + L02);
    fill(await box("Reason"), "Known defect");
    fill(await box("Owner"), "QA");
    for (const value of ["", "0", "91", "1.5", "x"]) {
      fill(await box("Days"), value);
      await user.click(within(open).getByRole("button", { name: "Quarantine" }));
      expect(await within(open).findByText("Enter a whole number of days from 1 to 90."), JSON.stringify(value)).toBeTruthy();
      expect(sent("PUT", `/projects/${P}/quarantine`), JSON.stringify(value)).toHaveLength(0);
    }
    fill(await box("Days"), "90");
    await user.click(within(open).getByRole("button", { name: "Quarantine" }));
    await waitFor(() => expect(sent("PUT", `/projects/${P}/quarantine`)).toHaveLength(1));
    expect(sent("PUT", `/projects/${P}/quarantine`)[0]!.body).toMatchObject({ days: 90 });
  });

  it("AC21: the server's refusal of an empty or too long reason or owner shows under that field and the dialog stays open", async () => {
    const user = userEvent.setup();
    for (const [field, label] of [["reason", "Reason"], ["owner", "Owner"]] as const) {
      stub({ put: { status: 400, body: { error: field === "reason" ? "required" : "too-long", field } } });
      mount(results());
      await choose(user, L02, "Quarantine");
      await dialog("Quarantine " + L02);
      fill(await box("Reason"), "Known defect");
      fill(await box("Owner"), "QA");
      fill(await box("Days"), "7");
      await user.click(screen.getByRole("button", { name: "Quarantine" }));
      await waitFor(async () => expect((await box(label)).getAttribute("aria-invalid"), field).toBe("true"));
      expect(screen.getByRole("dialog", { name: "Quarantine " + L02 })).toBeTruthy();
      expect(screen.queryByText(/Quarantined until/)).toBeNull();
      cleanup();
    }
  });

  it("AC22: an active quarantine is announced as replaced and prefilled with its reason, owner and days left (rounded up); an expired one is not", async () => {
    const user = userEvent.setup();
    stub({ quarantine: [entry("L02", 2.5, "Known defect", "Dana")] });
    mount(results());
    await choose(user, L02, "Quarantine");
    const open = await dialog("Quarantine " + L02);
    expect(await within(open).findByText(/Replaces the quarantine that ends/)).toBeTruthy();
    expect(((await box("Reason")) as HTMLInputElement).value).toBe("Known defect");
    expect(((await box("Owner")) as HTMLInputElement).value).toBe("Dana");
    expect(((await box("Days")) as HTMLInputElement).value).toBe("3");
    cleanup();
    stub({ quarantine: [entry("L02", -1, "Old reason", "Dana")] });
    mount(results());
    await choose(user, L02, "Quarantine");
    const fresh = await dialog("Quarantine " + L02);
    expect(((await box("Reason")) as HTMLInputElement).value).toBe("");
    expect(within(fresh).queryByText(/Replaces the quarantine/)).toBeNull();
  });

  it("AC23: the quarantine dialog of a flaky row on the Errors tab and of a History flaky row says only failures are excused; a failed row's does not", async () => {
    const note = 'Only failures are excused. Flaky passes still count toward the "Flaky passes" gate limit.';
    const user = userEvent.setup();
    stub();
    mount(errors());
    const flakyRow = (await screen.findByText(FLAKY_ID)).closest("li")!;
    await user.click(await within(flakyRow).findByRole("button", { name: "Actions for " + FLAKY_ID }));
    expect(await itemsOf()).toEqual(["Create defect", "Quarantine"]);
    await user.click(screen.getByRole("menuitem", { name: "Quarantine" }));
    expect(await within(await dialog("Quarantine " + FLAKY_ID)).findByText(note)).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const failedRow = within(screen.getByRole("region", { name: "Error group" })).getByText(L03).closest("li")!;
    await user.click(within(failedRow).getByRole("button", { name: "Actions for " + L03 }));
    await user.click(await screen.findByRole("menuitem", { name: "Quarantine" }));
    expect(within(await dialog("Quarantine " + L03)).queryByText(note)).toBeNull();
    cleanup();
    stub();
    mount(history());
    await choose(user, L02, "Quarantine");
    expect(await within(await dialog("Quarantine " + L02)).findByText(note)).toBeTruthy();
  });

  it("AC20: from the History flaky panel Save sends the quarantine and the row shows Quarantined until from the answer", async () => {
    const { sent } = stub();
    const user = userEvent.setup();
    mount(history());
    await choose(user, L02, "Quarantine");
    await dialog("Quarantine " + L02);
    fill(await box("Reason"), "Flaky on CI");
    fill(await box("Owner"), "QA");
    fill(await box("Days"), "14");
    await user.click(screen.getByRole("button", { name: "Quarantine" }));
    await waitFor(() => expect(sent("PUT", `/projects/${P}/quarantine`)).toHaveLength(1));
    expect(sent("PUT", `/projects/${P}/quarantine`)[0]!.body).toEqual({ caseKey: "L02", reason: "Flaky on CI", owner: "QA", days: 14 });
    expect(await screen.findByText(/Quarantined until/)).toBeTruthy();
  });
});

// ---------------------------------------------------------------- fix round (security review and code review findings)

describe("Fix round", () => {
  const user = () => userEvent.setup();

  it("an external account's run page reads neither the defect list nor the quarantine list; an internal Viewer's reads both", async () => {
    const external = stub({ permissions: [], kind: "external" });
    mount(errors());
    await screen.findByRole("region", { name: "Error group" });
    await settle();
    expect(external.sent("GET", `/projects/${P}/defects`)).toHaveLength(0);
    expect(external.sent("GET", `/projects/${P}/quarantine`)).toHaveLength(0);
    cleanup();
    const viewer = stub({ permissions: [], kind: "internal" });
    mount(errors());
    await screen.findByRole("region", { name: "Error group" });
    await waitFor(() => expect(viewer.sent("GET", `/projects/${P}/defects`).length).toBeGreaterThan(0));
    await waitFor(() => expect(viewer.sent("GET", `/projects/${P}/quarantine`).length).toBeGreaterThan(0));
  });

  it("a defect whose link is not http or https shows its key with no link; an https one is a link", async () => {
    const defect = (id: string, key: string, url: string | null, caseKey: string): Defect => ({ id, projectId: P, key, url, title: "t", caseKey, runId: RUN_ID, createdAt: "2026-10-01T10:00:00Z" });
    stub({ defects: [defect("d1", "BAD-1", "javascript:alert(document.domain)", "L02"), defect("d2", "BAD-2", "data:text/html,<script>1</script>", "L02"), defect("d3", "OK-3", "https://tracker.example.test/OK-3", "L03")] });
    mount(results());
    const first = await screen.findByRole("row", { name: new RegExp(L02) });
    expect(await within(first).findByText("BAD-1")).toBeTruthy();
    expect(within(first).getByText("BAD-2")).toBeTruthy();
    expect(within(first).queryByRole("link", { name: /BAD-/ })).toBeNull();
    expect(within(first).getByText("BAD-1").closest("a")).toBeNull();
    expect(document.querySelector('a[href^="javascript:" i], a[href^="data:" i]'), "no anchor carries the stored address").toBeNull();
    const second = screen.getByRole("row", { name: new RegExp(L03) });
    expect((await within(second).findByText("OK-3")).closest("a")?.getAttribute("href")).toBe("https://tracker.example.test/OK-3");
  });

  it("Open the run is shown only for a stored run ID of the exact shape", async () => {
    for (const runId of ["RUN-20261001T090100Z-bbbbbbb2", "RUN-1", "RUN-20261001T090100Z-BBBBBBB2/../x", 42, null]) {
      stub({ job: triageJob({ input: { scenario: "triage-failures", runId, budgetUsd: 2 }, output: { items: [] } }) });
      mount(jobPage());
      await screen.findByRole("table", { name: "Triage" });
      expect(screen.queryByRole("link", { name: /Open the run/ }), JSON.stringify(runId)).toBeNull();
      cleanup();
    }
  });

  it("AI text in the description default is one line each: a line break and a bidi override in the rationale cannot start a new line or reorder text", async () => {
    stub({ job: triageJob({ output: { items: [{ caseId: L02, category: "defect\n/close", rationale: "first line\n/close #12\n‮evil⁩ end", nextStep: "x" }] } }) });
    const u = user();
    mount(jobPage());
    const row = within(await screen.findByRole("table", { name: "Triage" })).getByRole("row", { name: new RegExp(L02) });
    await u.click(await within(row).findByRole("button", { name: "Actions for " + L02 }));
    await u.click(await screen.findByRole("menuitem", { name: "Create defect" }));
    await dialog("Defect for " + L02);
    const lines = ((await box("Description")) as HTMLTextAreaElement).value.split("\n");
    expect(lines).toContain("AI call: defect /close");
    expect(lines).toContain("AI rationale: first line /close #12 evil end");
    expect(lines.filter((line) => line.startsWith("/close") || line.startsWith("#12") || line.startsWith("evil")), "no model text starts a line").toEqual([]);
    expect(lines.join("\n")).not.toMatch(/[‪-‮⁦-⁩]/);
  });

  it("a save that finishes after its dialog was closed does not close the dialog of another row, nor lose what was typed there", async () => {
    let release!: () => void;
    const { sent } = stub({ hold: { create: new Promise<void>((done) => (release = done)) } });
    const u = user();
    mount(results());
    await choose(u, L02, "Create defect");
    await dialog("Defect for " + L02);
    await u.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1));
    // Cancel while the save runs, open another row's dialog and type in it.
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Defect for " + L02 })).toBeNull());
    await choose(u, L03, "Create defect");
    await dialog("Defect for " + L03);
    fill(await box("Title"), "Typed while the first save was running");
    // Only now the first request answers.
    // The page is behind the open dialog, so the first save's end is seen in the marks being read again.
    const reads = sent("GET", `/projects/${P}/defects`).length;
    release();
    await waitFor(() => expect(sent("GET", `/projects/${P}/defects`).length).toBeGreaterThan(reads));
    await settle();
    expect(screen.getByRole("dialog", { name: "Defect for " + L03 }), "the second dialog stays open").toBeTruthy();
    expect(((await box("Title")) as HTMLInputElement).value).toBe("Typed while the first save was running");
    expect(sent("POST", `/projects/${P}/defects/create`), "the second row saved nothing").toHaveLength(1);
  });

  it("reopening the same row while its save runs shares that save: one request, and the dialog closes when it ends", async () => {
    let release!: () => void;
    const { sent } = stub({ hold: { create: new Promise<void>((done) => (release = done)) } });
    const u = user();
    mount(results());
    await choose(u, L02, "Create defect");
    await dialog("Defect for " + L02);
    await u.click(screen.getByRole("button", { name: "Save defect" }));
    await waitFor(() => expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1));
    await u.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await choose(u, L02, "Create defect");
    await dialog("Defect for " + L02);
    await u.click(screen.getByRole("button", { name: "Save defect" }));
    release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("POST", `/projects/${P}/defects/create`)).toHaveLength(1);
    expect(await within(screen.getByRole("row", { name: new RegExp(L02) })).findByText("TEAM-7")).toBeTruthy();
  });

  it("two presses of Quarantine in one turn send one PUT", async () => {
    let release!: () => void;
    const { sent } = stub({ hold: { put: new Promise<void>((done) => (release = done)) } });
    const u = user();
    mount(results());
    await choose(u, L02, "Quarantine");
    const open = await dialog("Quarantine " + L02);
    fill(await box("Reason"), "Known defect");
    fill(await box("Owner"), "QA");
    fill(await box("Days"), "7");
    const save = within(open).getByRole("button", { name: "Quarantine" }) as HTMLButtonElement;
    act(() => {
      save.click();
      save.click();
    });
    await waitFor(() => expect(sent("PUT", `/projects/${P}/quarantine`).length).toBeGreaterThan(0));
    release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("PUT", `/projects/${P}/quarantine`)).toHaveLength(1);
  });

  it("the Triage button's description holds the reason it is disabled, and the focus is back on it after a refusal", async () => {
    stub({ providers: [] });
    mount(results());
    const disabled = await screen.findByRole("button", { name: "Triage with AI" });
    const text = (button: HTMLElement) => (button.getAttribute("aria-describedby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(text(disabled)).toContain("Sends this run's failure messages to the AI provider.");
    expect(text(disabled)).toContain("No text provider is verified");
    cleanup();
    stub({ start: { status: 400, body: { error: "agent-busy", field: "ai" } } });
    mount(results());
    const button = await screen.findByRole("button", { name: "Triage with AI" });
    button.focus();
    fireEvent.click(button);
    expect(await screen.findByText("Two agent jobs are already running. Wait for one to finish.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Triage with AI" })));
  });
});
