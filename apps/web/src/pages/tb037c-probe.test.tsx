import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MESSAGES } from "../api";
import type { Job } from "../api-agent";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { JobPage } from "./job";
import { WorkbenchPage } from "./workbench";

// TB-037 slice 037c: the probe's checks may carry a `detail` (an error code or a short reason), and `containment-unavailable`
// is a job error code. The wording is spelled out here, not imported.
const REFUSED = "Test Bench cannot yet hold an agent's processes inside a job object on Windows, so code jobs are refused on this computer. Text jobs still work.";
const DESCENDANT = "descendant processes ended with the job";
const P = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "33333333-3333-4333-8333-333333333333";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const writeProvider = { id: "codex-sandbox", label: "Codex CLI sandbox", agent: "codex", capability: "write", isolation: "os", available: true, version: "0.1.0-test", verified: false, detail: "" };

function stubServer(checks: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [{ id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]);
      if (path === "/agent/settings") return reply(200, { enabled: true, allowToolIsolation: false, codeJobs: true, documents: true });
      if (path === "/agent/providers") return reply(200, [writeProvider]);
      if (path === "/agent/providers/codex-sandbox/verify" && init?.method === "POST") return reply(200, { passed: false, inconclusive: false, checks, costUsd: 0.01 });
      if (path === "/runs") return reply(200, { items: [], total: 0 });
      return reply(200, []);
    }),
  );
}

async function verified() {
  render(
    <MeProvider>
      <ProjectProvider>
        <WorkbenchPage view="new" />
      </ProjectProvider>
    </MeProvider>,
  );
  const panel = await screen.findByRole("complementary", { name: "AI providers" });
  const item = (await within(panel).findByText("Codex CLI sandbox")).closest("li") as HTMLElement;
  await userEvent.click(within(item).getByRole("button", { name: "Verify" }));
  const list = await within(item).findByRole("list", { name: "Last check of Codex CLI sandbox" });
  return within(list).getAllByRole("listitem").map((node) => node.textContent);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TB-037c: a probe check's detail", () => {
  it("a failed check whose detail is a known error code shows that code's wording after its name", async () => {
    stubServer([
      { name: "agent ran", passed: true },
      { name: DESCENDANT, passed: false, detail: "containment-unavailable" },
    ]);
    const rows = await verified();
    expect(rows).toContain(`${DESCENDANT}: Failed — ${REFUSED}`);
    expect(rows).toContain("agent ran: Passed");
  });

  it("an informational check shows its plain-text detail", async () => {
    stubServer([{ name: DESCENDANT, passed: true, informational: true, detail: "no command tool, nothing to start" }]);
    expect(await verified()).toContain(`${DESCENDANT}: Shown only — no command tool, nothing to start`);
  });

  it("a detail from the server is plain text, never markup, and a prototype key is not taken for an error code", async () => {
    stubServer([
      { name: "one", passed: true, detail: "<img src=x onerror=alert(1)>" },
      { name: "two", passed: true, detail: "constructor" },
    ]);
    const rows = await verified();
    expect(rows).toContain("one: Passed — <img src=x onerror=alert(1)>");
    expect(rows).toContain("two: Passed — constructor");
    expect(document.querySelector("img")).toBeNull();
  });

  it("a check without a detail gets no dash", async () => {
    stubServer([
      { name: "agent ran", passed: true },
      { name: "empty", passed: true, detail: "" },
    ]);
    const rows = await verified();
    expect(rows).toContain("agent ran: Passed");
    expect(rows).toContain("empty: Passed");
    expect(rows.some((row) => row?.includes("—"))).toBe(false);
  });
});

describe("TB-037c: the containment-unavailable job error", () => {
  it("has the agreed wording", () => {
    expect(MESSAGES["containment-unavailable"]).toBe(REFUSED);
  });

  it("a failed job with that error code says code jobs are refused on this computer and text jobs still work", async () => {
    const job: Job = {
      id: JOB_ID,
      projectId: P,
      scenario: "automate-cases",
      title: "Automate AI01",
      status: "failed",
      provider: "codex-sandbox",
      agent: "codex",
      model: "",
      input: {},
      output: null,
      errorCode: "containment-unavailable",
      branch: null,
      baseBranch: "main",
      verifyRunId: null,
      commitSha: null,
      mergeRequestUrl: null,
      costUsd: 0,
      createdAt: "2026-01-01T00:00:00Z",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = url.replace("/api/v1", "");
        if (path === `/jobs/${JOB_ID}`) return reply(200, job);
        if (path === `/projects/${P}/jobs`) return reply(200, []);
        return reply(404, { error: "not-found" });
      }),
    );
    render(<JobPage jobId={JOB_ID} />);
    await waitFor(() => expect(screen.getByText(REFUSED)).toBeTruthy());
    expect(screen.queryByText(/The request failed \(containment-unavailable\)/)).toBeNull();
  });
});
