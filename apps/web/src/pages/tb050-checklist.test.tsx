import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CASE_RULES, RULE_BASIS, rulesText } from "@test-bench/core/case-rules";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { CaseDialog } from "./case-forms";

// TB-050 slice c, web criteria 31-34: the authoring checklist in the case form.

const P = "11111111-1111-4111-8111-111111111111";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Call {
  method: string;
  path: string;
  body: any;
}

function stub() {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      // TB-067: the Requirements field lists the project's requirements.
      if (path === `/projects/${P}/requirements`) return reply(200, [{ id: "r1", key: "REQ-1", title: "Sign in", url: null, documentId: null, source: "", anchor: "", textLength: 0 }]);
      return reply(init?.method === "POST" ? 201 : 200, init?.method === "POST" ? {} : []);
    }),
  );
  return calls;
}

const writes = (calls: Call[]) => calls.filter((call) => call.method === "POST" || call.method === "PATCH");
const COMPUTED = [1, 2, 4, 5, 7];
const TICKS = [3, 6, 8, 9, 10, 11];

async function openNew() {
  render(
    <MeProvider>
      <CaseDialog projectId={P} value="new" onClose={() => {}} onSaved={() => {}} />
    </MeProvider>,
  );
  return screen.findByRole("dialog", { name: "New case" });
}

/** Rule n of the checklist, found by its position in the numbered list. */
const rule = (dialog: HTMLElement, id: number) => within(within(dialog).getByRole("list", { name: "Case rules" })).getAllByRole("listitem")[id - 1]!;
const verdict = (dialog: HTMLElement, id: number) => (within(rule(dialog, id)).queryByText("Not met") ? "Not met" : within(rule(dialog, id)).queryByText("Met") ? "Met" : "tick box");
const field = (dialog: HTMLElement, name: RegExp) => within(dialog).getByRole("textbox", { name });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TB-050 authoring checklist", () => {
  it("AC31: the form lists the 11 rules in order, each with its basis mark S, 2 or C and a legend", async () => {
    stub();
    const dialog = await openNew();
    const items = within(within(dialog).getByRole("list", { name: "Case rules" })).getAllByRole("listitem");
    expect(items).toHaveLength(11);
    CASE_RULES.forEach((entry, index) => {
      expect(items[index]!.textContent).toContain(`${entry.id}.`);
      expect(items[index]!.textContent).toContain(entry.text);
      // The mark is visible; a screen reader hears what it means.
      expect(within(items[index]!).getByText(entry.basis, { selector: "[aria-hidden=true]" })).toBeTruthy();
      expect(items[index]!.textContent).toContain(`Basis: ${RULE_BASIS[entry.basis]}`);
    });
    // The legend names every mark once.
    for (const [mark, text] of Object.entries(RULE_BASIS)) expect(dialog.textContent).toContain(`${mark} ${text}`);
    // The text is the one the prompts use.
    expect(rulesText().split("\n")).toEqual(CASE_RULES.map((entry) => `${entry.id}. ${entry.text}`));
  });

  // Pasting the text is one input event; typing it key by key made this test 5 to 35 s, with nothing about the key presses to prove.
  const fill = async (user: ReturnType<typeof userEvent.setup>, element: HTMLElement, text: string) => {
    await user.click(element);
    await user.paste(text);
  };
  it("AC32: computed rules 1, 2, 4, 5 and 7 show Met or Not met as text and flip as the fields change; the rest are tick boxes", async () => {
    stub();
    const user = userEvent.setup({ delay: null });
    const dialog = await openNew();
    for (const id of COMPUTED) expect(verdict(dialog, id), `rule ${id} on an empty form`).toBe("Not met");
    for (const id of TICKS) expect(verdict(dialog, id), `rule ${id}`).toBe("tick box");

    // Rule 1 needs the objective as well as the title.
    await fill(user, field(dialog, /^Title$/), "Verify that a locked user cannot sign in");
    expect(verdict(dialog, 1)).toBe("Not met");
    await fill(user, field(dialog, /^Objective/), "A locked user is refused");
    await waitFor(() => expect(verdict(dialog, 1)).toBe("Met"));
    await user.clear(field(dialog, /^Objective/));
    await waitFor(() => expect(verdict(dialog, 1)).toBe("Not met"));
    await fill(user, field(dialog, /^Objective/), "A locked user is refused");
    await waitFor(() => expect(verdict(dialog, 1)).toBe("Met"));

    // Rule 2: a step with an action but no expected result is not enough.
    await user.click(within(dialog).getByRole("button", { name: "Add step" }));
    await fill(user, within(dialog).getByRole("textbox", { name: "Action, step 1" }), "Sign in as the locked user");
    expect(verdict(dialog, 2)).toBe("Not met");
    await fill(user, within(dialog).getByRole("textbox", { name: "Expected, step 1" }), "A refusal shows");
    await waitFor(() => expect(verdict(dialog, 2)).toBe("Met"));

    // Rule 4: test data in the field, or data on a step.
    expect(verdict(dialog, 4)).toBe("Not met");
    await fill(user, within(dialog).getByRole("textbox", { name: "Test data, step 1" }), "locked.user");
    await waitFor(() => expect(verdict(dialog, 4)).toBe("Met"));
    await user.clear(within(dialog).getByRole("textbox", { name: "Test data, step 1" }));
    await waitFor(() => expect(verdict(dialog, 4)).toBe("Not met"));
    await fill(user, field(dialog, /^Test data(?!, step)/), "locked.user");
    await waitFor(() => expect(verdict(dialog, 4)).toBe("Met"));

    // Rule 5 needs both preconditions and postconditions.
    await fill(user, field(dialog, /^Preconditions/), "The account is locked");
    expect(verdict(dialog, 5)).toBe("Not met");
    await fill(user, field(dialog, /^Postconditions/), "The account stays locked");
    await waitFor(() => expect(verdict(dialog, 5)).toBe("Met"));

    // Rule 7: a requirement key or a risk key.
    expect(verdict(dialog, 7)).toBe("Not met");
    await fill(user, field(dialog, /^Risks/), "RISK-7");
    await waitFor(() => expect(verdict(dialog, 7)).toBe("Met"));
    await user.clear(field(dialog, /^Risks/));
    await waitFor(() => expect(verdict(dialog, 7)).toBe("Not met"));
    await user.click(await within(dialog).findByRole("checkbox", { name: /^REQ-1 Sign in$/ }));
    await waitFor(() => expect(verdict(dialog, 7)).toBe("Met"));

    // Every verdict is text, so it does not rest on colour.
    expect(COMPUTED.every((id) => /Met$/.test(rule(dialog, id).textContent ?? ""))).toBe(true);
    // The summary and, since TB-067, the line at the top of the dialog both state the count.
    expect(within(dialog).getByText("Case checklist (5 of 5 checked rules met)")).toBeTruthy();
    expect(within(dialog).getByText("Case checklist: 5 of 5 checked rules met. Fill in the case, then read the list below.")).toBeTruthy();
  });

  it("AC33: a case with unmet rules saves, as Ready too, and nothing about the checklist is sent", async () => {
    const calls = stub();
    const user = userEvent.setup({ delay: null });
    const dialog = await openNew();
    await user.type(field(dialog, /^Key$/), "T01");
    await user.type(field(dialog, /^Title$/), "Login test");
    for (const id of COMPUTED) expect(verdict(dialog, id)).toBe("Not met");
    expect(within(dialog).getByRole("button", { name: "Create case" }).hasAttribute("disabled")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ method: "POST", path: `/projects/${P}/cases` });
    expect(writes(calls)[0]!.body).toMatchObject({ key: "T01", title: "Login test", status: "ready", objective: "" });
  });

  it("AC34: ticks on rules 3, 6, 8, 9, 10 and 11 are not saved: the body is the same, and a reopened form has them clear", async () => {
    const calls = stub();
    const user = userEvent.setup({ delay: null });
    let dialog = await openNew();
    await user.type(field(dialog, /^Key$/), "T02");
    await user.type(field(dialog, /^Title$/), "Rule boxes");
    const boxes = within(dialog).getAllByRole("checkbox", { name: /./ });
    // One box per tick rule, each named by the rule text; none of the computed rules has one.
    for (const id of TICKS) expect(within(rule(dialog, id)).getByRole("checkbox", { name: new RegExp(CASE_RULES[id - 1]!.text.slice(0, 20).replace(/[()]/g, "\\$&")) })).toBeTruthy();
    for (const id of COMPUTED) expect(within(rule(dialog, id)).queryByRole("checkbox")).toBeNull();
    const ticks = TICKS.map((id) => within(rule(dialog, id)).getByRole("checkbox") as HTMLInputElement);
    for (const box of ticks) await user.click(box);
    expect(ticks.every((box) => box.checked)).toBe(true);
    // Ticking changes no computed rule.
    for (const id of COMPUTED) expect(verdict(dialog, id)).toBe("Not met");
    expect(boxes.length).toBeGreaterThanOrEqual(TICKS.length);
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const ticked = writes(calls)[0]!.body;

    // The same case without ticks sends the same body, and the body holds no checklist key.
    cleanup();
    const calls2 = stub();
    dialog = await openNew();
    expect(within(dialog).getAllByRole("checkbox").every((box) => !(box as HTMLInputElement).checked)).toBe(true);
    await user.type(field(dialog, /^Key$/), "T02");
    await user.type(field(dialog, /^Title$/), "Rule boxes");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(writes(calls2)).toHaveLength(1));
    expect(ticked).toEqual(writes(calls2)[0]!.body);
    expect(Object.keys(ticked).filter((name) => /tick|checklist|rule|checked/i.test(name))).toEqual([]);
  });
});

// Criterion 50: the review screen of a drafting job.
const JOB_ID = "33333333-3333-4333-8333-333333333333";

const proposal = (key: string, more: Record<string, unknown> = {}) => ({
  key,
  title: "Verify that " + key,
  folder: "Auth",
  priority: "high",
  category: "functional",
  preconditions: [],
  steps: [{ action: "Do it", expected: "Seen" }],
  tags: [],
  requirementKeys: ["MODEL-KEY"],
  ...more,
});

function stubJob(job: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === `/jobs/${JOB_ID}/accept`) return reply(200, { created: ["A1", "A2"], failed: [] });
      if (path === `/jobs/${JOB_ID}`) return reply(200, { ...job, events: [] });
      return reply(200, []);
    }),
  );
  return calls;
}

const baseJob = {
  id: JOB_ID,
  projectId: P,
  scenario: "cases-from-requirements",
  title: "Write cases",
  status: "review",
  provider: "script-text",
  agent: "script",
  model: "",
  errorCode: null,
  branch: null,
  baseBranch: null,
  verifyRunId: null,
  commitSha: null,
  mergeRequestUrl: null,
  costUsd: 0,
  createdAt: "2026-01-01T00:00:00Z",
};

describe("TB-050 review screen", () => {
  it("AC50: each draft shows the computed rules; the job's requirement keys count for rule 7, the model's own do not; accept stays possible", async () => {
    const calls = stubJob({
      ...baseJob,
      input: { requirement: "r", requirementKeys: [] },
      output: {
        cases: [
          proposal("A1", { objective: "Prove it", preconditions: ["p"], testData: ["d"], postconditions: ["q"], steps: [{ action: "Do it", data: "x", expected: "Seen" }] }),
          proposal("A2"),
        ],
      },
    });
    const { JobPage } = await import("./job");
    render(
      <MeProvider>
        <JobPage jobId={JOB_ID} />
      </MeProvider>,
    );
    const heading = await screen.findByRole("heading", { level: 2, name: "Drafted cases · 2" }, { timeout: 15_000 });
    expect(heading).toBeTruthy();
    const view = (id: number) => {
      const item = within(screen.getByRole("list", { name: "Case rules" })).getAllByRole("listitem")[id - 1]!;
      return item.textContent?.endsWith("Not met") ? "Not met" : item.textContent?.endsWith("Met") ? "Met" : "tick box";
    };
    expect(screen.getByRole("list", { name: "Case rules" })).toBeTruthy();
    // A1 has everything but a requirement: the job has none, and the model's own key is not counted.
    expect([1, 2, 4, 5, 7].map(view)).toEqual(["Met", "Met", "Met", "Met", "Not met"]);
    expect([3, 6, 8, 9, 10, 11].map(view)).toEqual(Array(6).fill("tick box"));
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: /A2/ }));
    await waitFor(() => expect([1, 2, 4, 5, 7].map(view)).toEqual(["Not met", "Met", "Not met", "Not met", "Not met"]));
    // Unmet rules do not stop the accept, and every draft goes.
    const create = screen.getByRole("button", { name: "Create 2 accepted" });
    expect((create as HTMLButtonElement).disabled).toBe(false);
    await userEvent.setup({ delay: null }).click(create);
    await waitFor(() => expect(calls.some((call) => call.path === `/jobs/${JOB_ID}/accept`)).toBe(true));
    expect(calls.find((call) => call.path === `/jobs/${JOB_ID}/accept`)!.body).toEqual({ indexes: [0, 1] });
  });

  it("AC50 AC48: the requirement keys of the job make rule 7 met", async () => {
    stubJob({ ...baseJob, input: { requirement: "r", requirementKeys: ["REQ-1"] }, output: { cases: [proposal("A1", { requirementKeys: [] })] } });
    const { JobPage } = await import("./job");
    render(
      <MeProvider>
        <JobPage jobId={JOB_ID} />
      </MeProvider>,
    );
    await screen.findByRole("heading", { level: 2, name: "Drafted cases · 1" }, { timeout: 15_000 });
    const seventh = within(screen.getByRole("list", { name: "Case rules" })).getAllByRole("listitem")[6]!;
    expect(seventh.textContent?.endsWith("Not met")).toBe(false);
    expect(seventh.textContent?.endsWith("Met")).toBe(true);
    expect(screen.getByText(/Requirements: REQ-1/)).toBeTruthy();
  });

  it("AC50: a draft from before TB-050, with no objective, test data or postconditions, still lists its rules and can be accepted", async () => {
    stubJob({ ...baseJob, input: { requirement: "r" }, output: { cases: [proposal("OLD1")] } });
    const { JobPage } = await import("./job");
    render(
      <MeProvider>
        <JobPage jobId={JOB_ID} />
      </MeProvider>,
    );
    await screen.findByRole("heading", { level: 2, name: "Drafted cases · 1" }, { timeout: 15_000 });
    expect(within(screen.getByRole("list", { name: "Case rules" })).getAllByRole("listitem")).toHaveLength(11);
    expect((screen.getByRole("button", { name: "Create 1 accepted" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("AC50: a coverage-gap draft counts its gap's requirement for rule 7", async () => {
    stubJob({
      ...baseJob,
      scenario: "coverage-gaps",
      input: {},
      output: { gaps: [{ requirementKey: "REQ-5", finding: "No error path", cases: [proposal("G1", { requirementKeys: [] })] }] },
    });
    const { JobPage } = await import("./job");
    render(
      <MeProvider>
        <JobPage jobId={JOB_ID} />
      </MeProvider>,
    );
    await screen.findByRole("heading", { level: 2, name: "Drafted cases · 1" }, { timeout: 15_000 });
    const seventh = within(screen.getByRole("list", { name: "Case rules" })).getAllByRole("listitem")[6]!;
    expect(seventh.textContent?.endsWith("Met") && !seventh.textContent.endsWith("Not met")).toBe(true);
  });
});
