import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { Integrations } from "./integrations";

// TB-002 criteria 17, 18, 19, 22, 23: the CI uploads panel, hosted how-to and today's local text.

const P = "11111111-1111-4111-8111-111111111111";
const LEAD = {
  id: "u1", username: "lead", name: "Lead", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null,
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function stubServer(hosted: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.replace("/api/v1", "");
      if (path === "/me")
        return reply(200, hosted ? { mode: "hosted", user: LEAD, projects: { [P]: ["integrations.manage"] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path.endsWith("/tracker")) return reply(200, null);
      return reply(200, []);
    }),
  );
}

/** The CI uploads panel, once /me has answered (the panel takes `hosted` from it). */
async function panel(hosted: boolean) {
  stubServer(hosted);
  render(
    <MeProvider>
      <Integrations projectId={P} />
    </MeProvider>,
  );
  const current = async () => (await screen.findByRole("heading", { name: "CI uploads" })).closest("section")!;
  // /me answers after the first paint; wait for the copy that matches the mode.
  await vi.waitFor(async () => expect((await current()).textContent).toMatch(hosted ? /this instance/ : /this computer/));
  return current();
}

const flat = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("hosted CI uploads panel", () => {
  it("AC17: says 'this instance' and never 'this computer'", async () => {
    const section = await panel(true);
    expect(section.textContent).not.toContain("this computer");
    expect(section.textContent).toContain("this instance");
  });

  it("AC17: four ordered steps: create a token, masked TEST_BENCH_TOKEN variable, run the command, read the result under Run history", async () => {
    const section = await panel(true);
    const list = within(section).getByRole("list");
    expect(list.tagName).toBe("OL");
    const steps = within(list).getAllByRole("listitem").map((li) => flat(li.textContent));
    expect(steps).toHaveLength(4);
    expect(steps[0]).toContain("Create a token with New token below. It is shown once: copy it then.");
    expect(steps[1]).toContain("Store it in the pipeline as a masked variable named TEST_BENCH_TOKEN.");
    expect(steps[2]).toContain("Run this command after the tests, with your result file:");
    expect(steps[3]).toContain("Read the result under Run history.");
  });

  it("AC18: states the formats, that the CI runner must reach the instance, one token per pipeline, revoke to stop, and a token uploads into this project only", async () => {
    const text = flat((await panel(true)).textContent);
    expect(text).toContain("A pipeline can send JUnit XML or CTRF JSON results to this instance with a project token. The CI runner must be able to reach this instance.");
    expect(text).toContain("It is shown once");
    expect(text).toContain("Use one token per pipeline. Revoke a token to stop its uploads. A token uploads into this project only.");
  });

  it("AC19: the command uses location.origin and the page names the optional label and suiteId parameters", async () => {
    const section = await panel(true);
    const command = flat(within(section).getByLabelText("Upload command").textContent);
    expect(command).toContain(`"${location.origin}/api/v1/ingest?label=Pipeline"`);
    expect(command).toContain("Authorization: Bearer $TEST_BENCH_TOKEN");
    // The token stays in the header; it is never put in the URL.
    expect(command).not.toMatch(/token=/i);
    const text = flat(section.textContent);
    expect(text).toContain('label names the run (default "CI upload"); add &suiteId=<suite id> to file it under a suite. Both are optional.');
  });

  it("AC23: no mention of AI or the Workbench", async () => {
    expect(flat((await panel(true)).textContent)).not.toMatch(/\bAI\b|Workbench/);
  });
});

describe("local CI uploads panel (AC22)", () => {
  it("keeps today's paragraph and command exactly, with no steps list", async () => {
    const section = await panel(false);
    expect(flat(section.textContent)).toContain("A pipeline on this computer can send JUnit XML or CTRF JSON results with a project token:");
    expect(flat(within(section).getByLabelText("Upload command").textContent)).toBe(
      `curl -X POST -H "Authorization: Bearer $TEST_BENCH_TOKEN" -H "Content-Type: application/octet-stream" --data-binary @junit.xml "${location.origin}/api/v1/ingest?label=Pipeline"`,
    );
    expect(within(section).queryByRole("list")).toBeNull();
    expect(section.textContent).not.toContain("this instance");
    expect(section.textContent).not.toContain("TEST_BENCH_TOKEN.");
    expect(section.textContent).not.toContain("suiteId");
  });
});

// TB-081a: the second command sends a SARIF file to the findings path with the same token; the first one is pinned above.
describe.each([
  ["hosted", true],
  ["local", false],
])("TB-081a: %s findings upload command", (_mode, hosted) => {
  it("is a second curl line to /api/v1/ingest/findings with the token in the header, as an octet-stream; the results command stays", async () => {
    const section = await panel(hosted);
    const command = flat(within(section).getByLabelText("Findings upload command").textContent);
    expect(command).toBe(
      `curl -X POST -H "Authorization: Bearer $TEST_BENCH_TOKEN" -H "Content-Type: application/octet-stream" --data-binary @results.sarif "${location.origin}/api/v1/ingest/findings"`,
    );
    expect(command).not.toMatch(/token=/i);
    const results = flat(within(section).getByLabelText("Upload command").textContent);
    expect(results).toContain(`"${location.origin}/api/v1/ingest?label=Pipeline"`);
    expect(results).not.toContain("findings");
  });
});

// TB-071 criterion 9: the example shows how to name an environment, in one line; the copied command is unchanged and stays valid.
describe.each([
  ["hosted", true],
  ["local", false],
])("TB-071 AC9: %s CI uploads example", (_mode, hosted) => {
  it("shows &environment=<name> in one hint line while the upload command stays the plain one", async () => {
    const section = await panel(hosted);
    const hint = within(section).getByText((_text, element) => element?.tagName === "P" && /&environment=<name>/.test(element.textContent ?? ""));
    expect(hint.querySelectorAll("p")).toHaveLength(0);
    expect(flat(hint.textContent)).toMatch(/environment/i);
    // The command a person copies is valid without the parameter: it neither contains it nor changed.
    const command = flat(within(section).getByLabelText("Upload command").textContent);
    expect(command).toContain(`"${location.origin}/api/v1/ingest?label=Pipeline"`);
    expect(command).not.toMatch(/environment/i);
    expect(hint.closest("pre")).toBeNull();
  });
});

describe("TB-054a: the AI budget ceiling panel", () => {
  /** `permissions` null: local (settings.manage always). `answers` replaces the ai-budget reply; returns the recorded calls. */
  function stubBudget(permissions: string[] | null, answers: { get?: () => Response; put?: () => Response } = {}, user: object = LEAD) {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = url.replace("/api/v1", "");
        if (path === "/me")
          return reply(200, permissions ? { mode: "hosted", user, projects: { [P]: permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
        if (path === `/projects/${P}/ai-budget`) {
          calls.push((init?.method ?? "GET") + (init?.body ? " " + init.body : ""));
          return init?.method === "PUT" ? (answers.put?.() ?? reply(200, { ceiling: 3 })) : (answers.get?.() ?? reply(200, { ceiling: 50 }));
        }
        if (path.endsWith("/tracker")) return reply(200, null);
        return reply(200, []);
      }),
    );
    return calls;
  }
  const show = async () => {
    render(
      <MeProvider>
        <Integrations projectId={P} />
      </MeProvider>,
    );
    return (await screen.findByRole("heading", { name: "AI budget ceiling" })).closest("section")!;
  };

  it("is not shown, and not read, for an external account that manages integrations (hosted)", async () => {
    const calls = stubBudget(["integrations.manage", "settings.manage"], {}, { ...LEAD, kind: "external" });
    render(
      <MeProvider>
        <Integrations projectId={P} />
      </MeProvider>,
    );
    await screen.findByRole("heading", { name: "Quarantine" });
    expect(screen.queryByRole("heading", { name: "AI budget ceiling" })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("says in the field description that document generations keep their own limit", async () => {
    stubBudget(null);
    const section = await show();
    expect((await within(section).findByLabelText(/^Ceiling \(USD\)/)).getAttribute("aria-describedby")).toBeTruthy();
    expect(flat(section.textContent)).toContain("AI workbench job may spend; document generations keep their own limit.");
  });

  it("with settings.manage: shows the stored ceiling in an editable field", async () => {
    stubBudget(null);
    const section = await show();
    const input = (await within(section).findByLabelText(/^Ceiling \(USD\)/)) as HTMLInputElement;
    expect(input.value).toBe("50");
    expect(within(section).getByRole("button", { name: "Save ceiling" })).toBeTruthy();
    expect(within(section).getByRole("button", { name: "Help: AI budget ceiling" })).toBeTruthy();
  });

  it("without settings.manage: one sentence and no field (hosted)", async () => {
    stubBudget(["integrations.manage"], { get: () => reply(200, { ceiling: 2.5 }) });
    const section = await show();
    await vi.waitFor(() => expect(flat(section.textContent)).toContain("The most one AI job may spend: 2.5 USD."));
    expect(within(section).queryByLabelText(/^Ceiling/)).toBeNull();
    expect(within(section).queryByRole("button", { name: "Save ceiling" })).toBeNull();
  });

  it("saves a comma as a dot and says so", async () => {
    const calls = stubBudget(null);
    const user = userEvent.setup();
    const section = await show();
    const input = await within(section).findByLabelText(/^Ceiling \(USD\)/);
    await user.clear(input);
    await user.type(input, "3,5");
    await user.click(within(section).getByRole("button", { name: "Save ceiling" }));
    await vi.waitFor(() => expect(calls).toContain('PUT {"ceiling":3.5}'));
    await vi.waitFor(() => expect(within(section).getByRole("status").textContent).toBe("Ceiling saved."));
  });

  it.each(["0.4", "51", "abc", "", "1e500"])("%j is refused before any request, with the range", async (typed) => {
    const calls = stubBudget(null);
    const user = userEvent.setup();
    const section = await show();
    const input = await within(section).findByLabelText(/^Ceiling \(USD\)/);
    await user.clear(input);
    if (typed) await user.type(input, typed);
    await user.click(within(section).getByRole("button", { name: "Save ceiling" }));
    expect(await within(section).findByText("Enter an amount in US dollars from 0.5 to 50, like 2.5.")).toBeTruthy();
    expect(calls).toEqual(["GET"]);
  });

  it("the server's 400 invalid on ceiling reads as the same range", async () => {
    stubBudget(null, { put: () => reply(400, { error: "invalid", field: "ceiling" }) });
    const user = userEvent.setup();
    const section = await show();
    await within(section).findByLabelText(/^Ceiling \(USD\)/);
    await user.click(within(section).getByRole("button", { name: "Save ceiling" }));
    expect(await within(section).findByText("Enter an amount in US dollars from 0.5 to 50, like 2.5.")).toBeTruthy();
  });

  it("a 403 on the save shows the role message and keeps the typed value", async () => {
    stubBudget(null, { put: () => reply(403, { error: "forbidden" }) });
    const user = userEvent.setup();
    const section = await show();
    const input = (await within(section).findByLabelText(/^Ceiling \(USD\)/)) as HTMLInputElement;
    await user.click(within(section).getByRole("button", { name: "Save ceiling" }));
    expect((await within(section).findByRole("alert")).textContent).toBe("Your role does not allow this.");
    expect(input.value).toBe("50");
  });

  it("an unreadable ceiling shows the error with Retry", async () => {
    stubBudget(null, { get: () => reply(500, { error: "request-failed" }) });
    const section = await show();
    expect((await within(section).findByRole("alert")).textContent).toContain("The request failed");
    expect(within(section).getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
