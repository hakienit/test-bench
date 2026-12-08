import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiffLine, JobPage, parseDiff } from "./job";

describe("DiffLine", () => {
  afterEach(cleanup);

  it("shows a lone CR and a bidi override as markers and drops the raw characters", () => {
    const { container } = render(<div>{<DiffLine text={"+// note\revil();\u{202E} x"} />}</div>);
    expect(screen.getByRole("img", { name: "carriage return (U+000D)" }).textContent).toBe("\\r");
    expect(screen.getByRole("img", { name: "hidden character U+202E" }).textContent).toBe("<U+202E>");
    expect(container.textContent).not.toMatch(/[\r\u{202E}]/u);
    expect(container.textContent).toContain("evil();");
  });

  it("leaves tabs and plain text alone", () => {
    const { container } = render(<div><DiffLine text={"+\tfoo"} /></div>);
    expect(screen.queryByRole("img")).toBeNull();
    expect(container.textContent).toBe("+\tfoo");
  });
});

describe("parseDiff", () => {
  it("splits files and hunks and drops the headers before the first hunk", () => {
    const patch = [
      "diff --git a/e2e/a.spec.ts b/e2e/a.spec.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/e2e/a.spec.ts",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
      "@@ -10,1 +11,1 @@",
      "-old",
      "+new",
      "\\ No newline at end of file",
      "diff --git a/b.ts b/b.ts",
      "@@ -1 +1 @@",
      " same",
      "",
    ].join("\n");
    const files = parseDiff(patch);
    expect(files.map((file) => file.path)).toEqual(["e2e/a.spec.ts", "b.ts"]);
    expect(files[0]!.hunks.map((hunk) => hunk.lines)).toEqual([["+one", "+two"], ["-old", "+new"]]);
    expect(files[1]!.hunks[0]!.lines).toEqual([" same"]);
  });

  it("keeps a path that contains ' b/'", () => {
    expect(parseDiff("diff --git a/a b/c.mjs b/a b/c.mjs\n@@ -0,0 +1 @@\n+x\n")[0]!.path).toBe("a b/c.mjs");
  });
});

// TB-054b-2: the job page of an authoring job.
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const JOB = {
  id: "job12345-aaaa", projectId: "p1", scenario: "author-cases", title: "Write tests", status: "running", provider: "claude-restricted-browser", agent: "claude", model: "",
  input: { budgetUsd: 2, environmentId: "e1", caseIds: ["c1"] }, output: null, errorCode: null, branch: null, baseBranch: null, verifyRunId: null, commitSha: null, mergeRequestUrl: null,
  costUsd: 0.4567, queuePosition: null, tokens: { in: 12000, out: 3400 }, createdAt: "2026-12-08T09:00:00Z", events: [],
};
const event = (seq: number, code: string, detail: Record<string, unknown> = {}) => ({ seq, at: "2026-12-08T09:00:0" + seq + "Z", code, detail });

function stubJob(job: Record<string, unknown>) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === `/jobs/${JOB.id}`) return reply(200, job);
      if (path.endsWith("/cancel")) return new Response(null, { status: 204 });
      return reply(200, []);
    }),
  );
  return calls;
}

describe("TB-054b-2: the job page of an authoring job", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("a queued job says its place as text and can be cancelled", async () => {
    const calls = stubJob({ ...JOB, status: "queued", queuePosition: 3, costUsd: 0, tokens: null });
    render(<JobPage jobId={JOB.id} />);
    expect(await screen.findByText("Queued, position 3")).toBeTruthy();
    expect(screen.getByRole("status", { name: "" }).textContent).toBe("Queued, position 3");
    await userEvent.click(screen.getByRole("button", { name: "Cancel job" }));
    await waitFor(() => expect(calls).toContain(`POST /jobs/${JOB.id}/cancel`));
  });

  it("shows dollars of the budget and tokens in and out; null tokens read not reported", async () => {
    stubJob(JOB);
    render(<JobPage jobId={JOB.id} />);
    expect((await screen.findByText(/Spent \$0\.457 of \$2\.000 budget/)).textContent).toContain("Tokens: 12,000 in, 3,400 out");
    cleanup();
    stubJob({ ...JOB, tokens: null });
    render(<JobPage jobId={JOB.id} />);
    expect((await screen.findByText(/Spent/)).textContent).toContain("Tokens: not reported");
  });

  it("writes a sentence for each new event, with the cost of each pass", async () => {
    stubJob({
      ...JOB,
      events: [
        event(1, "agent-started"),
        event(2, "browser-launched"),
        event(3, "case-started", { key: "TC-1" }),
        event(4, "request-blocked", { layer: "proxy", origin: "https://evil.example", redirect: true }),
        event(5, "read-denied", { tool: "Read" }),
        event(6, "pass-cost", { pass: 1, key: "TC-1", costUsd: 0.25, tokensIn: 9000, tokensOut: 800 }),
        event(7, "case-written", { key: "TC-1" }),
        event(8, "tool-refused", { action: "evaluate", code: "refused" }),
        event(9, "some-other-code", { a: 1 }),
      ],
    });
    render(<JobPage jobId={JOB.id} />);
    const log = await screen.findByRole("log", { name: "Agent log" });
    const text = log.textContent ?? "";
    for (const line of [
      "The agent started.",
      "The browser started and signed in as the test account.",
      "Started case TC-1.",
      "Blocked a request to https://evil.example (proxy layer, after a redirect).",
      "The agent tried to read a file with Read and was denied.",
      "Pass 1, case TC-1: $0.250, 9,000 in, 800 out.",
      "Wrote the test for case TC-1.",
      "The browser tool refused the action evaluate (refused).",
      "some-other-code · a 1",
    ])
      expect(text, line).toContain(line);
    expect(within(log).getAllByRole("listitem")).toHaveLength(9);
  });

  it("an existing job kind keeps the raw log text of each event", async () => {
    stubJob({
      ...JOB,
      scenario: "automate-cases",
      status: "failed",
      errorCode: "agent-timeout",
      events: [event(1, "agent-started"), event(2, "no-changes"), event(3, "failed", { code: "agent-timeout" })],
    });
    render(<JobPage jobId={JOB.id} />);
    const log = await screen.findByRole("log", { name: "Agent log" });
    const lines = within(log).getAllByRole("listitem").map((item) => item.textContent ?? "");
    expect(lines[0]).toMatch(/agent-started$/);
    expect(lines[1]).toMatch(/no-changes$/);
    expect(lines[2]).toMatch(/failed · code agent-timeout$/);
    expect(log.textContent).not.toContain("The agent started.");
  });

  it("a job that failed at its turn shows the end code as a sentence and in the log", async () => {
    stubJob({
      ...JOB,
      status: "failed",
      errorCode: "sign-in-failed",
      events: [event(1, "failed", { code: "sign-in-failed", step: "marker-not-found" })],
    });
    render(<JobPage jobId={JOB.id} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Test Bench could not sign in as the test account");
    expect(alert.textContent).not.toContain("sign-in-failed");
    const log = screen.getByRole("log", { name: "Agent log" });
    expect(log.textContent).toContain("Sign-in step: marker not found.");
    expect(log.textContent).toContain("(sign-in-failed)");
  });

  it.each([
    ["environment-changed", /changed while the job ran/],
    ["browser-crashed", /browser stopped during the job/],
    ["start-check-hook", /hook from your Claude Code setup/],
    ["forbidden-change", /not a test or a test helper/],
    ["environment-unreachable", /sign-in page could not be opened/],
    ["browser-missing", /start the job again/],
  ])("end code %s reads as a plain sentence", async (code, sentence) => {
    stubJob({ ...JOB, status: "failed", errorCode: code });
    render(<JobPage jobId={JOB.id} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(sentence);
  });
});
