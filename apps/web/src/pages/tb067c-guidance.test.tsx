import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaseChecks, Check } from "../api-review";
import { MeProvider } from "../me-context";
import { CaseDialog } from "./case-forms";
import { CaseReview } from "./case-review";

// TB-067 slice c: the checklist line at the top of New case (49-50), the verdict explanations on the Review tab (51-52)
// and the steps editor (55, 57). Layout (growth, no sideways scroll, one row of buttons) is measured in
// apps/web/e2e/tb067c-cases.spec.ts: jsdom has no layout.

const P = "11111111-1111-4111-8111-111111111111";
const CASE = "22222222-2222-4222-8222-222222222222";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const flat = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

function stub(checks?: CaseChecks) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (checks && path === `/cases/${CASE}/checks`) return reply(200, checks);
      return reply(200, []);
    }),
  );
}

async function openNew() {
  render(
    <MeProvider>
      <CaseDialog projectId={P} value="new" onClose={() => {}} onSaved={() => {}} />
    </MeProvider>,
  );
  return screen.findByRole("dialog", { name: "New case" });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TB-067 checklist line in the New case dialog", () => {
  it("AC49: a line at the top reads 'Case checklist: 0 of 5 checked rules met. Fill in the case, then read the list below.' and its count follows the form", async () => {
    stub();
    const user = userEvent.setup({ delay: null });
    const dialog = await openNew();
    const line = (met: number) => `Case checklist: ${met} of 5 checked rules met. Fill in the case, then read the list below.`;
    expect(flat(dialog.textContent)).toContain(line(0));
    // The line comes before the form fields.
    const lineNode = within(dialog).getByRole("button", { name: "Go to checklist" }).parentElement!;
    expect(lineNode.compareDocumentPosition(within(dialog).getByRole("textbox", { name: "Key" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Rule 1 (title and objective) turns met.
    await user.type(within(dialog).getByRole("textbox", { name: /^Title$/ }), "Verify that a locked user cannot sign in");
    await user.type(within(dialog).getByRole("textbox", { name: /^Objective/ }), "A locked user is refused");
    await waitFor(() => expect(flat(dialog.textContent)).toContain(line(1)));
    expect(flat(dialog.textContent)).not.toContain(line(0));
  });

  it("AC50: pressing Go to checklist moves focus to the checklist summary", async () => {
    stub();
    const user = userEvent.setup({ delay: null });
    const dialog = await openNew();
    const button = within(dialog).getByRole("button", { name: "Go to checklist" });
    await user.click(button);
    await waitFor(() => {
      const active = document.activeElement as HTMLElement;
      expect(active).not.toBe(button);
      expect(active.closest("details"), "focus is inside the checklist").toBeTruthy();
      expect(flat(active.textContent)).toMatch(/^Case checklist/);
    });
  });
});

const check = (id: string, group: Check["group"], outcome: Check["outcome"], severity: Check["severity"], extra: Partial<Check> = {}): Check => ({
  id, group, severity, rule: null, title: "Title of " + id, outcome, heuristic: outcome === "flag", label: null, hint: "Hint of " + id, steps: [], ...extra,
});
const result = (extra: Partial<CaseChecks>): CaseChecks => ({
  caseId: CASE, key: "TC-1", title: "Sign in", folder: "Auth", status: "ready", version: 3, executionType: "manual", skipped: null, score: 40, verdict: "Blocked",
  groupScores: { structure: 50, business: null, flow: null, coverage: 100, automation: null }, counts: { met: 1, notMet: 2, flag: 1, notApplicable: 0 }, checks: [], ...extra,
});

/** The elements whose whole text is `text` (a wrapper and its only child both count). */
const lines = (text: string) => screen.findAllByText((_, element) => flat(element?.textContent) === text);

describe("TB-067 verdict explanations on the Review tab", () => {
  it("AC51: Blocked is followed by the unmet blocker checks and says it is advice only; unmet major checks and flags are not named", async () => {
    stub(
      result({
        verdict: "Blocked",
        checks: [
          check("S1", "structure", "met", "blocker"),
          check("B1", "business", "not-met", "blocker"),
          check("S3", "structure", "not-met", "major"),
          check("S4", "structure", "flag", "minor", { label: "secret-like" }),
        ],
      }),
    );
    render(
      <MeProvider>
        <CaseReview caseId={CASE} version={3} />
      </MeProvider>,
    );
    const badge = await screen.findByText("Blocked · 40%");
    const found = await lines("Blocked means a blocker check is not met: B1. It is advice only; nothing is stopped.");
    expect(found.length).toBeGreaterThan(0);
    expect(badge.compareDocumentPosition(found[0]!) & Node.DOCUMENT_POSITION_FOLLOWING, "the explanation is under the verdict").toBeTruthy();
    expect(screen.queryByText(/Clear means/)).toBeNull();
  });

  it("AC51: two unmet blockers are both named", async () => {
    stub(result({ checks: [check("B1", "business", "not-met", "blocker"), check("S2", "structure", "not-met", "blocker")] }));
    render(
      <MeProvider>
        <CaseReview caseId={CASE} version={3} />
      </MeProvider>,
    );
    await screen.findByText("Blocked · 40%");
    const text = await screen.findByText((_, element) => /^Blocked means a blocker check is not met: .+\. It is advice only; nothing is stopped\.$/.test(flat(element?.textContent)) && element!.children.length < 4);
    expect(flat(text.textContent)).toMatch(/B1/);
    expect(flat(text.textContent)).toMatch(/S2/);
  });

  it("AC52: Clear says no blocker check is unmet and that flags and other unmet checks only lower the score", async () => {
    stub(
      result({
        verdict: "Clear",
        score: 83,
        checks: [check("S1", "structure", "met", "blocker"), check("B2", "business", "not-met", "major"), check("S4", "structure", "flag", "minor", { label: "secret-like" })],
      }),
    );
    render(
      <MeProvider>
        <CaseReview caseId={CASE} version={3} />
      </MeProvider>,
    );
    const badge = await screen.findByText("Clear · 83%");
    const found = await lines("Clear means no blocker check is unmet. Flags and other unmet checks only lower the score.");
    expect(badge.compareDocumentPosition(found[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/Blocked means/)).toBeNull();
  });
});

describe("TB-067 steps editor", () => {
  it("AC55: Action and Expected are auto-grow boxes, but a step cannot hold a line break: Enter and Shift+Enter add none and the dialog stays open", async () => {
    stub();
    const user = userEvent.setup({ delay: null });
    const dialog = await openNew();
    await user.click(within(dialog).getByRole("button", { name: "Add step" }));
    const action = within(dialog).getByRole("textbox", { name: "Action, step 1" });
    const expected = within(dialog).getByRole("textbox", { name: "Expected, step 1" });
    expect([action.tagName, expected.tagName]).toEqual(["TEXTAREA", "TEXTAREA"]);
    await user.type(action, "Open the page{Enter}Press sign in{Shift>}{Enter}{/Shift}now");
    expect((action as HTMLTextAreaElement).value).not.toContain("\n");
    expect(screen.getByRole("dialog", { name: "New case" }), "Enter did not close the dialog").toBeTruthy();
  });

  it("AC55: pasted multi-line text in Action and Expected becomes one line, and the case saves with no line break and no 'Not valid.' error", async () => {
    const posts: Array<{ steps: Array<{ action: string; expected: string }> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
        if (init?.method === "POST" && path === `/projects/${P}/cases`) {
          const body = JSON.parse(String(init.body));
          posts.push(body);
          // The server's text() refuses a line break in a step.
          return body.steps.some((step: { action: string; expected: string }) => /\n/.test(step.action + step.expected)) ? reply(400, { error: "invalid", field: "steps" }) : reply(201, {});
        }
        return reply(200, []);
      }),
    );
    const user = userEvent.setup({ delay: null });
    const dialog = await openNew();
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "T09");
    await user.type(within(dialog).getByRole("textbox", { name: /^Title$/ }), "Pasted steps");
    await user.click(within(dialog).getByRole("button", { name: "Add step" }));
    const action = within(dialog).getByRole("textbox", { name: "Action, step 1" });
    await user.click(action);
    await user.paste("Open the page\nPress sign in");
    await user.click(within(dialog).getByRole("textbox", { name: "Expected, step 1" }));
    await user.paste("The form shows\r\nA refusal shows");
    expect((action as HTMLTextAreaElement).value).toBe("Open the page Press sign in");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.steps).toMatchObject([{ action: "Open the page Press sign in", expected: "The form shows A refusal shows" }]);
    expect(dialog.textContent).not.toContain("Not valid.");
  });

  it("AC57: Add step by mouse and by keyboard moves focus to the Action box of the new row", async () => {
    stub();
    const user = userEvent.setup({ delay: null });
    const dialog = await openNew();
    await user.click(within(dialog).getByRole("button", { name: "Add step" }));
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Action, step 1" })), { timeout: 5000 });
    within(dialog).getByRole("button", { name: "Add step" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Action, step 2" })), { timeout: 5000 });
    // A third press: the newest row, not an older one, takes the focus.
    await user.click(within(dialog).getByRole("button", { name: "Add step" }));
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Action, step 3" })), { timeout: 5000 });
  });
});
