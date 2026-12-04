import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MESSAGES } from "../api";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { JobPage } from "./job";

// TB-079 slice b, acceptance criteria 19-27 on the Triage rows of the AI job page: "Fix this test", its dialog and "Open fix job".
// fetch is a stub that records every request. The server half (1-18) is apps/server/src/tb079b-fix.test.ts.

// A page reads the job, the run's results, the AI settings, then providers and jobs one after another.
configure({ asyncUtilTimeout: 8000 });

const P = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "RUN-20261001T090100Z-BBBBBBB2";
const OTHER_RUN = "RUN-20261001T080000Z-CCCCCCC3";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const L02 = "L02";
const L03 = "L03";
const CODE_JOBS_OFF = "Code jobs are off. An admin can turn them on in AI settings.";
const MEMBER = ["cases.write", "manual.execute", "runs.start", "defects.write", "ai.use"];

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const result = (caseId: string, title: string, seq: number) => ({ seq, caseId, title, file: null, status: "failed", durationMs: 10, retries: 0, flaky: false, errorCode: null, message: "Timeout 5000ms" });
const FAILED = [result(L02, "sign out", 1), result(L03, "sign up", 2)];
const writeProvider = { id: "claude-code", label: "Claude Code", agent: "claude", capability: "write", isolation: "os", available: true, version: "2", verified: true, detail: "" };
const suite = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, projectId: P, name, kind: "vitest", repositoryId: "r1", workingDir: "", environmentId: null, targets: [], env: {}, secretNames: [], originKeys: [], scriptPin: null, timeoutMinutes: 10, ...extra });
const SUITES = [suite("s1", "Unit"), suite("s2", "No repository", { repositoryId: null }), suite("s3", "Performance", { kind: "lighthouse" }), suite("s4", "Integration", { kind: "playwright", repositoryId: "r2" })];

const runOf = (extra: Record<string, unknown> = {}) => ({
  id: RUN_ID, projectId: P, suiteId: "s1", label: "Unit", target: "default", environmentId: null, status: "failed", errorCode: null, rerunOf: null, caseFilter: null, source: "native",
  createdAt: "2026-10-01T09:01:00Z", startedAt: "2026-10-01T09:01:00Z", finishedAt: "2026-10-01T09:01:05Z", total: 4, passed: 2, failed: 2, skipped: 0, flaky: 0, durationMs: 5000, ...extra,
});
const jobOf = (extra: Record<string, unknown>) => ({
  projectId: P, model: "", costUsd: 0.1, errorCode: null, branch: null, baseBranch: null, verifyRunId: null, commitSha: null, mergeRequestUrl: null, createdAt: "2026-10-01T09:02:00Z", events: [], output: null, ...extra,
});
const triageJob = () =>
  jobOf({
    id: "job-triage-1", scenario: "triage-failures", title: "Triage #BBB2", status: "review", provider: "claude-text", agent: "claude",
    input: { scenario: "triage-failures", runId: RUN_ID, budgetUsd: 2 },
    output: {
      items: [
        { caseId: L02, category: "flaky", rationale: "Timing.", nextStep: "Wait longer." },
        { caseId: L03, category: "defect", rationale: "Wrong call.", nextStep: "File a bug." },
        { caseId: "NOT-IN-RUN", category: "defect", rationale: "Made up by the model.", nextStep: "None." },
      ],
    },
  });
const fixJob = (extra: Record<string, unknown> = {}, input: Record<string, unknown> = {}) =>
  jobOf({ id: "job-fix-1", scenario: "fix-tests", title: "Fix L02", status: "running", provider: "claude-code", agent: "claude", input: { scenario: "fix-tests", runId: RUN_ID, suiteId: "s1", caseIds: [L02], budgetUsd: 2, ...input }, ...extra });

interface World {
  /** The account's permissions in the project; null is local mode. */
  permissions: string[] | null;
  settings: { enabled: boolean; documents: boolean; allowToolIsolation: boolean; codeJobs: boolean };
  providers: unknown[];
  jobs: unknown[];
  run: Record<string, unknown>;
  suites: unknown[];
  failed: unknown[];
  /** The triage job of the page. */
  job: unknown;
  /** POST projects/:id/jobs answers this. */
  start: { status: number; body: unknown };
  /** The answer to the start waits for this promise. */
  hold?: Promise<void>;
  /** The answers to the providers read and to the project's jobs read wait for these promises. */
  holdReads?: { providers?: Promise<void>; jobs?: Promise<void> };
}
interface Sent {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

function stub(options: Partial<World> = {}) {
  const w: World = {
    permissions: MEMBER,
    settings: { enabled: true, documents: false, allowToolIsolation: false, codeJobs: true },
    providers: [writeProvider],
    jobs: [],
    run: runOf(),
    suites: SUITES,
    failed: FAILED,
    job: triageJob(),
    start: { status: 201, body: fixJob() },
    ...options,
  };
  const log: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      log.push({ method, path, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined });
      if (path === "/me") return reply(200, w.permissions ? { mode: "hosted", user: USER, projects: { [P]: w.permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      if (path === "/agent/settings") return reply(200, w.settings);
      if (path === "/agent/providers") {
        await w.holdReads?.providers;
        return reply(200, w.providers);
      }
      if (path === `/projects/${P}/jobs`) {
        if (method === "POST") {
          await w.hold;
          return reply(w.start.status, w.start.body);
        }
        await w.holdReads?.jobs;
        return reply(200, w.jobs);
      }
      if (path === `/projects/${P}/suites`) return reply(200, w.suites);
      if (path === "/jobs/job-triage-1") return reply(200, w.job);
      if (path === "/runs/" + RUN_ID) return reply(200, w.run);
      if (path === `/runs/${RUN_ID}/results`) return reply(200, parsed.searchParams.get("status") === "failed" ? { total: w.failed.length, items: w.failed } : { total: 0, items: [] });
      return reply(200, []);
    }),
  );
  const sent = (method: string, path: string | RegExp) => log.filter((item) => item.method === method && (typeof path === "string" ? item.path === path : path.test(item.path)));
  const starts = () => sent("POST", `/projects/${P}/jobs`);
  return { w, log, sent, starts };
}

/** Like the app's Gate: a page mounts once /me has answered, so `can()` is not the local "yes" of the first render. */
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = () =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <JobPage jobId="job-triage-1" />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const fixButton = (caseId: string) => screen.queryByRole("button", { name: "Fix this test " + caseId }) as HTMLButtonElement | null;
const findFix = (caseId: string) => screen.findByRole("button", { name: "Fix this test " + caseId }, { timeout: 8000 }) as Promise<HTMLButtonElement>;
/** The page finished loading the rows: the row of L02 has its actions. */
const rowsLoaded = () => screen.findByRole("button", { name: "Actions for " + L02 }, { timeout: 8000 });
/** One read of what the page finished loading, then a turn of the event loop: for "is not there" assertions. */
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));
const dialog = () => screen.findByRole("dialog", { name: "Fix this test" });
const suiteField = (box: HTMLElement) => box.querySelector<HTMLSelectElement>('select[name="suiteId"]');
const suiteTrigger = (box: HTMLElement) => within(box).getAllByRole("button").find((item) => item.getAttribute("aria-haspopup") === "listbox")!;

// ---------------------------------------------------------------- 19, 20: when the button is there

describe("The button", () => {
  it("AC19: AI on, code jobs on, a verified write provider and ai.use: a failed row shows an enabled button named Fix this test <case ID>; so does local mode", async () => {
    for (const permissions of [MEMBER, null]) {
      stub({ permissions });
      mount();
      const button = await findFix(L02);
      expect(button.disabled, String(permissions)).toBe(false);
      expect(button.textContent).toBe("Fix this test");
      expect(button.getAttribute("aria-describedby"), "an enabled button has no reason").toBeNull();
      expect((await findFix(L03)).disabled).toBe(false);
      cleanup();
    }
  });

  it("AC20: a row whose case ID is not a failed result of the run has no button, while the failed rows keep theirs", async () => {
    stub();
    mount();
    await findFix(L02);
    await screen.findByText("NOT-IN-RUN");
    expect(screen.queryByRole("button", { name: /NOT-IN-RUN/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Fix this test / })).toHaveLength(2);
  });

  it("AC20: no ai.use in the project: no button, and the providers and the project's jobs are not read for it", async () => {
    const { sent } = stub({ permissions: ["defects.write"] });
    mount();
    await rowsLoaded();
    await settle();
    expect(screen.queryByRole("button", { name: /^Fix this test / })).toBeNull();
    expect(screen.queryByRole("link", { name: /^Open fix job / })).toBeNull();
    expect(sent("GET", "/agent/providers")).toHaveLength(0);
    // The job page reads the project's jobs itself for its own list; the fix reads nothing more than that.
    expect(sent("GET", `/projects/${P}/jobs`).length).toBeLessThanOrEqual(1);
  });

  it("AC20: until the providers and the project's jobs have answered, no row has a button or a link; when they have, the button shows", async () => {
    for (const held of ["providers", "jobs"] as const) {
      let release!: () => void;
      const { sent } = stub({ holdReads: { [held]: new Promise<void>((done) => (release = done)) } });
      mount();
      await rowsLoaded();
      await waitFor(() => expect(sent("GET", held === "providers" ? "/agent/providers" : `/projects/${P}/jobs`).length, held).toBeGreaterThan(0));
      await settle();
      expect(screen.queryByRole("button", { name: /^Fix this test / }), "the " + held + " read is pending").toBeNull();
      expect(screen.queryByRole("link", { name: /^Open fix job / }), "the " + held + " read is pending").toBeNull();
      release();
      expect((await findFix(L02)).disabled).toBe(false);
      cleanup();
    }
  });

  it("AC20: the AI switch off: no button, and the providers are not read", async () => {
    const { sent } = stub({ settings: { enabled: false, documents: false, allowToolIsolation: false, codeJobs: true } });
    mount();
    await rowsLoaded();
    await waitFor(() => expect(sent("GET", "/agent/settings").length).toBeGreaterThan(0));
    await settle();
    expect(screen.queryByRole("button", { name: /^Fix this test / })).toBeNull();
    expect(sent("GET", "/agent/providers")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- 21: disabled, with the reason

describe("A disabled button", () => {
  const NO_WRITE = MESSAGES["no-write-provider"]!;

  /** The disabled button of `caseId`, its description, and a press that sent nothing. */
  async function disabledWith(reason: string, options: Partial<World>) {
    const { starts, sent } = stub(options);
    mount();
    for (const caseId of [L02, L03]) {
      const button = await findFix(caseId);
      expect(button.disabled, caseId).toBe(true);
      const described = button.getAttribute("aria-describedby");
      expect(described, caseId + " is described").toBeTruthy();
      expect(document.getElementById(described!)?.textContent, caseId).toBe(reason);
    }
    // One paragraph above the table, not one per row.
    expect(screen.getAllByText(reason)).toHaveLength(1);
    expect((await findFix(L02)).getAttribute("aria-describedby")).toBe((await findFix(L03)).getAttribute("aria-describedby"));
    fireEvent.click(await findFix(L02));
    await settle();
    expect(screen.queryByRole("dialog"), "pressing a disabled button opens nothing").toBeNull();
    expect(starts(), "and sends nothing").toHaveLength(0);
    expect(sent("POST", /./)).toHaveLength(0);
    cleanup();
  }

  it("AC21: code jobs off: disabled, described by the code-jobs-off text, and a press sends nothing", async () => {
    expect(CODE_JOBS_OFF.length).toBeGreaterThan(0);
    await disabledWith(CODE_JOBS_OFF, { settings: { enabled: true, documents: false, allowToolIsolation: false, codeJobs: false } });
  });

  it("AC21: no verified write provider (none, not verified, text only): disabled, described by the no-write-provider text", async () => {
    expect(NO_WRITE.length).toBeGreaterThan(0);
    for (const providers of [[], [{ ...writeProvider, verified: false }], [{ ...writeProvider, capability: "text" }]]) await disabledWith(NO_WRITE, { providers });
  });

  it("AC21: a provider that is verified but not available does not count; tool isolation counts only when the admin allows it", async () => {
    await disabledWith(NO_WRITE, { providers: [{ ...writeProvider, available: false }] });
    await disabledWith(NO_WRITE, { providers: [{ ...writeProvider, isolation: "tool" }] });
    // The same tool-isolation provider is ready once allowToolIsolation is on.
    stub({ providers: [{ ...writeProvider, isolation: "tool" }], settings: { enabled: true, documents: false, allowToolIsolation: true, codeJobs: true } });
    mount();
    expect((await findFix(L02)).disabled).toBe(false);
  });

  it("AC21: code jobs off and no write provider together: the code-jobs-off text wins", async () => {
    await disabledWith(CODE_JOBS_OFF, { providers: [], settings: { enabled: true, documents: false, allowToolIsolation: false, codeJobs: false } });
    expect(screen.queryByText(NO_WRITE)).toBeNull();
  });
});

// ---------------------------------------------------------------- 22, 23: the dialog and the start

describe("The dialog", () => {
  it("AC22: pressing the button opens the dialog for that case with the run's suite preselected, Notes for the agent (4000 characters) and Start, and sends nothing", async () => {
    const { starts, sent } = stub();
    mount();
    fireEvent.click(await findFix(L02));
    const box = await dialog();
    expect(within(box).getByText(L02), "the body names the case").toBeTruthy();
    expect(within(box).getByRole("button", { name: "Start" })).toBeTruthy();
    const notes = within(box).getByRole("textbox", { name: "Notes for the agent" });
    expect(notes.getAttribute("maxlength")).toBe("4000");
    await waitFor(() => expect(suiteField(box)?.value).toBe("s1"), { timeout: 8000 });
    expect(suiteTrigger(box).textContent).toContain("Unit");
    expect(starts()).toHaveLength(0);
    expect(sent("POST", /./), "opening posts nothing").toHaveLength(0);
  });

  it("AC22: the Suite choice lists only suites with a repository that are not Lighthouse; a run whose suite is not among them preselects nothing", async () => {
    const user = userEvent.setup();
    const { starts } = stub({ run: runOf({ suiteId: "s2" }) });
    mount();
    fireEvent.click(await findFix(L02));
    const box = await dialog();
    await waitFor(() => expect(suiteField(box)).toBeTruthy(), { timeout: 8000 });
    expect(suiteField(box)!.value, "nothing is preselected").toBe("");
    await user.click(suiteTrigger(box));
    expect(within(await screen.findByRole("listbox")).getAllByRole("option").map((option) => option.textContent)).toEqual(["Unit", "Integration"]);
    await user.click(screen.getByRole("option", { name: "Integration" }));
    await waitFor(() => expect(suiteField(box)!.value).toBe("s4"));
    fireEvent.click(within(box).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]!.body).toMatchObject({ suiteId: "s4" });
  });

  it("AC22: an imported run with no suite preselects nothing and starting without a choice sends nothing", async () => {
    const { starts } = stub({ run: runOf({ suiteId: null, source: "ingest" }) });
    mount();
    fireEvent.click(await findFix(L02));
    const box = await dialog();
    await waitFor(() => expect(suiteField(box)).toBeTruthy(), { timeout: 8000 });
    expect(suiteField(box)!.value).toBe("");
    fireEvent.click(within(box).getByRole("button", { name: "Start" }));
    await settle();
    expect(starts(), "no suite chosen, no request").toHaveLength(0);
    expect(screen.getByRole("dialog", { name: "Fix this test" }), "the dialog stays").toBeTruthy();
  });

  it("AC22: when no suite of the project has a repository the dialog says so and Start is disabled", async () => {
    const { starts } = stub({ suites: [suite("s2", "No repository", { repositoryId: null }), suite("s3", "Performance", { kind: "lighthouse" })] });
    mount();
    fireEvent.click(await findFix(L02));
    const box = await dialog();
    expect(await within(box).findByText("No suite of this project has a repository.")).toBeTruthy();
    expect((within(box).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true);
    expect(starts()).toHaveLength(0);
  });

  it("AC23: Start pressed twice in one turn sends one request with exactly scenario, runId, suiteId, caseIds and title: no budgetUsd, model, agent, baseBranch or instructions", async () => {
    let release!: () => void;
    const { starts } = stub({ hold: new Promise<void>((done) => (release = done)) });
    mount();
    fireEvent.click(await findFix(L02));
    const box = await dialog();
    await waitFor(() => expect(suiteField(box)?.value).toBe("s1"), { timeout: 8000 });
    const start = within(box).getByRole("button", { name: "Start" });
    await act(async () => {
      fireEvent.click(start);
      fireEvent.click(start);
    });
    await waitFor(() => expect(starts()).toHaveLength(1));
    release();
    await waitFor(() => expect(location.hash).toBe("#/ai/jobs/job-fix-1"));
    expect(starts(), "one request").toHaveLength(1);
    expect(starts()[0]!.body).toEqual({ scenario: "fix-tests", runId: RUN_ID, suiteId: "s1", caseIds: [L02], title: "Fix L02" });
    expect("budgetUsd" in starts()[0]!.body!, "the default of 2 USD is the server's").toBe(false);
  });

  it("AC23: notes typed in the dialog are sent as instructions; blank notes are not", async () => {
    const user = userEvent.setup();
    const { starts } = stub();
    mount();
    fireEvent.click(await findFix(L03));
    const box = await dialog();
    await waitFor(() => expect(suiteField(box)?.value).toBe("s1"), { timeout: 8000 });
    await user.type(within(box).getByRole("textbox", { name: "Notes for the agent" }), "Keep the selectors");
    fireEvent.click(within(box).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]!.body).toEqual({ scenario: "fix-tests", runId: RUN_ID, suiteId: "s1", caseIds: [L03], title: "Fix L03", instructions: "Keep the selectors" });
    cleanup();
    const blank = stub();
    mount();
    fireEvent.click(await findFix(L03));
    const second = await dialog();
    await waitFor(() => expect(suiteField(second)?.value).toBe("s1"), { timeout: 8000 });
    await user.type(within(second).getByRole("textbox", { name: "Notes for the agent" }), "   ");
    fireEvent.click(within(second).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(blank.starts()).toHaveLength(1));
    expect("instructions" in blank.starts()[0]!.body!).toBe(false);
  });

  it("AC23: the title of an imported run's case ID has no control characters and at most 200 characters", async () => {
    const odd = "X\u0001Y";
    const long = "Z".repeat(250);
    for (const caseId of [odd, long]) {
      const job = triageJob();
      // The triage row of this ID comes from the job's output, so the job names the case.
      job.output = { items: [{ caseId, category: "flaky", rationale: "x", nextStep: "y" }] } as never;
      const { starts } = stub({ failed: [result(caseId, "odd", 1)], job });
      mount();
      fireEvent.click(await findFix(caseId));
      const box = await dialog();
      await waitFor(() => expect(suiteField(box)?.value).toBe("s1"), { timeout: 8000 });
      fireEvent.click(within(box).getByRole("button", { name: "Start" }));
      await waitFor(() => expect(starts()).toHaveLength(1));
      const title = String(starts()[0]!.body!.title);
      expect(title).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(title.length).toBeLessThanOrEqual(200);
      expect(starts()[0]!.body!.caseIds, "the case ID itself is sent as it is").toEqual([caseId]);
      cleanup();
    }
  });
});

// ---------------------------------------------------------------- 24, 25: the answer

describe("The answer of the server", () => {
  it("AC24: a started job opens that job's page", async () => {
    stub({ start: { status: 201, body: fixJob({ id: "job-fix-9" }) } });
    mount();
    fireEvent.click(await findFix(L02));
    const box = await dialog();
    await waitFor(() => expect(suiteField(box)?.value).toBe("s1"), { timeout: 8000 });
    expect(location.hash).not.toContain("ai/jobs/job-fix");
    fireEvent.click(within(box).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(location.hash).toBe("#/ai/jobs/job-fix-9"));
  });

  it.each([
    ["no-write-provider", 400, MESSAGES["no-write-provider"]!, "provider"],
    ["agent-busy", 400, "Two agent jobs are already running. Wait for one to finish.", "ai"],
    ["repository-busy", 409, "A job for this repository is already running or waiting.", undefined],
  ])("AC25: %s: the dialog stays open and shows the refusal text, and Start works again", async (error, status, text, field) => {
    const { starts } = stub({ start: { status, body: field ? { error, field } : { error } } });
    mount();
    fireEvent.click(await findFix(L02));
    const box = await dialog();
    await waitFor(() => expect(suiteField(box)?.value).toBe("s1"), { timeout: 8000 });
    fireEvent.click(within(box).getByRole("button", { name: "Start" }));
    expect(await within(box).findByText(text)).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Fix this test" })).toBeTruthy();
    expect(location.hash).not.toContain("ai/jobs/");
    // The refusal is not final: the person can press Start again (a second request).
    await waitFor(() => expect((within(box).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(box).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(starts()).toHaveLength(2));
  });

  it("AC25: suite-needs-repository is shown on the Suite field", async () => {
    stub({ start: { status: 400, body: { error: "suite-needs-repository", field: "suiteId" } } });
    mount();
    fireEvent.click(await findFix(L02));
    const box = await dialog();
    await waitFor(() => expect(suiteField(box)?.value).toBe("s1"), { timeout: 8000 });
    fireEvent.click(within(box).getByRole("button", { name: "Start" }));
    const message = await within(box).findByText(MESSAGES["suite-needs-repository"]!);
    // Under the Suite field: the Select is described by it.
    expect((suiteTrigger(box).getAttribute("aria-describedby") ?? "").split(" ")).toContain(message.id);
    expect(screen.getByRole("dialog", { name: "Fix this test" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------- 26: Open fix job

describe("Open fix job", () => {
  it.each(["running", "review"])("AC26: a %s fix job of this run and this case turns its button into the link Open fix job, and the other row keeps its button", async (status) => {
    const { starts } = stub({ jobs: [fixJob({ status })] });
    mount();
    const link = await screen.findByRole("link", { name: "Open fix job " + L02 }, { timeout: 8000 });
    expect(link.getAttribute("href")).toBe("#/ai/jobs/job-fix-1");
    expect(link.textContent).toBe("Open fix job");
    expect(fixButton(L02)).toBeNull();
    expect((await findFix(L03)).disabled).toBe(false);
    expect(starts()).toHaveLength(0);
  });

  it("AC26: a job in any other state, of another case, of another run, of another scenario, or with no caseIds does not change the button", async () => {
    const others: Array<[string, unknown]> = [
      ["failed", fixJob({ status: "failed" })],
      ["rejected", fixJob({ status: "rejected" })],
      ["committed", fixJob({ status: "committed" })],
      ["pushed", fixJob({ status: "pushed" })],
      ["merge request", fixJob({ status: "merge-request" })],
      ["another case", fixJob({}, { caseIds: [L03] })],
      ["another run", fixJob({}, { runId: OTHER_RUN })],
      ["another scenario", fixJob({ scenario: "automate-cases" })],
      ["a workbench job with no caseIds", fixJob({}, { caseIds: undefined })],
    ];
    for (const [name, job] of others) {
      const { sent } = stub({ jobs: [job] });
      mount();
      const button = await findFix(L02);
      await waitFor(() => expect(sent("GET", `/projects/${P}/jobs`).length, name).toBeGreaterThan(0));
      await settle();
      expect(button.disabled, name).toBe(false);
      // The job of another case turns the button of that case, L03, into a link: L02 is the row under test.
      expect(screen.queryByRole("link", { name: "Open fix job " + L02 }), name).toBeNull();
      cleanup();
    }
  });
});

// ---------------------------------------------------------------- 27: keyboard

describe("Keyboard", () => {
  it("AC27: with the keyboard only, Enter opens the dialog, Esc closes it and the focus is on the button", async () => {
    const user = userEvent.setup();
    const { starts } = stub();
    mount();
    const button = await findFix(L02);
    button.focus();
    expect(document.activeElement).toBe(button);
    await user.keyboard("{Enter}");
    await dialog();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(starts()).toHaveLength(0);
  });
});
