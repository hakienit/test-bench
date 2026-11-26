import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProposalQueue } from "./proposal-queue";

// TB-067 slice b, the review queue on screen (criteria 19-23, 26, 27, 33, 34): the clean badge with the assumption badge,
// the basis and assumptions as plain text, the dialog prefill and its decision body, the flag words. The server is a stubbed
// fetch; texts are read by role and name. The Module field is found by name="folder", not by label (the label is another slice's).

const P = "11111111-1111-4111-8111-111111111111";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const JOB = { id: "job-1", projectId: P, status: "review" as const, output: { kept: 3 } };
const MARKUP = "<img src=x onerror=alert(1)> and https://evil.example/path";
const BASIS = "The minimum order value for a coupon is 20.00.";

const draft = (n: number, extra: Record<string, unknown> = {}) => ({
  id: "p" + n, jobId: "job-1", requirementId: "r1", requirementKey: "FR-1", anchor: "§3.2", technique: "boundary-values", status: "pending",
  flags: [] as string[], duplicateOf: null, clean: true, caseKey: null, title: "Draft " + n, objective: "Prove " + n,
  priority: "high", category: "functional", folder: "coupons-frd", preconditions: ["A coupon exists"], testData: [],
  steps: [{ action: "Do " + n, data: "", expected: "See " + n }], postconditions: ["Clean up"], basis: "", assumptions: [] as string[],
  checks: [], createdAt: "2026-01-01T00:00:00Z", ...extra,
});

interface Call {
  method: string;
  path: string;
  body?: any;
}
function stubServer(proposals: unknown[]) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? "GET", path, body });
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [{ id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]);
      if (path.startsWith(`/projects/${P}/proposals?`)) return reply(200, proposals);
      if (/^\/proposals\/.+\/accept$/.test(path)) return reply(201, { id: "c9", key: "FR-TC-02" });
      return reply(200, []);
    }),
  );
  return calls;
}
const mount = () =>
  render(
    <MeProvider>
      <ProposalQueue job={JOB} onDecided={() => {}} />
    </MeProvider>,
  );
const row = async (title: string) => within(await screen.findByRole("group", { name: title }));

beforeEach(() => {
  location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AC19 AC20: clean with the assumption badge", () => {
  it("a draft whose only flag is assumption shows both badges and is counted by Accept all clean", async () => {
    stubServer([draft(1, { flags: ["assumption"], assumptions: ["Expiry day is inclusive"] }), draft(2, { flags: ["unsupported"], clean: false })]);
    mount();
    const first = await row("Draft 1");
    expect(first.getByText("clean")).toBeTruthy();
    expect(first.getByText("assumption")).toBeTruthy();
    const second = await row("Draft 2");
    expect(second.queryByText("clean")).toBeNull();
    expect(screen.getByRole("button", { name: "Accept all clean (1)" })).toBeTruthy();
  });

  it("with the only draft not clean, Accept all clean (0) is disabled", async () => {
    stubServer([draft(1, { flags: ["assumption", "secret-like"], clean: false })]);
    mount();
    await row("Draft 1");
    expect((screen.getByRole("button", { name: "Accept all clean (0)" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("AC21 AC22 AC23: basis and assumptions as plain text", () => {
  it("a draft with a basis shows the block 'Basis (from the document)' with the quote; one without shows no block", async () => {
    stubServer([draft(1, { basis: BASIS }), draft(2)]);
    mount();
    const first = await row("Draft 1");
    expect(first.getByText("Basis (from the document)")).toBeTruthy();
    expect(first.getByText(BASIS)).toBeTruthy();
    expect((await row("Draft 2")).queryByText("Basis (from the document)")).toBeNull();
  });

  it("a draft with assumptions lists each as an item under 'Assumptions'; a draft with none shows no such block", async () => {
    stubServer([draft(1, { flags: ["assumption"], assumptions: ["The coupon is case-insensitive", "Expiry day is inclusive"] }), draft(2)]);
    mount();
    const first = await row("Draft 1");
    expect(first.getByText("Assumptions")).toBeTruthy();
    expect(first.getByText("The coupon is case-insensitive").closest("li")).toBeTruthy();
    expect(first.getByText("Expiry day is inclusive").closest("li")).toBeTruthy();
    expect((await row("Draft 2")).queryByText("Assumptions")).toBeNull();
  });

  it("markup and a URL in the basis or an assumption are literal text: no element, no link", async () => {
    stubServer([draft(1, { flags: ["assumption"], basis: MARKUP, assumptions: [MARKUP] })]);
    const { container } = mount();
    const first = await row("Draft 1");
    expect(first.getAllByText(MARKUP)).toHaveLength(2);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a[href*='evil']")).toBeNull();
    expect(first.queryByRole("link")).toBeNull();
  });
});

describe("AC33: the flags are words", () => {
  it("assumption reads 'assumption', secret-like 'looks like a password or token', unsupported 'basis not found in the document'", async () => {
    stubServer([draft(1, { flags: ["assumption", "secret-like", "unsupported"], clean: false })]);
    mount();
    const first = await row("Draft 1");
    for (const text of ["assumption", "looks like a password or token", "basis not found in the document"]) expect(first.getByText(text)).toBeTruthy();
    for (const raw of ["secret-like", "unsupported"]) expect(first.queryByText(raw)).toBeNull();
  });
});

describe("AC26 AC34: Edit and accept", () => {
  const open = async () => {
    const calls = stubServer([draft(1, { flags: ["assumption"], preconditions: ["P one"], assumptions: ["A1 text", "A2 text"], basis: BASIS })]);
    mount();
    await userEvent.click((await row("Draft 1")).getByRole("button", { name: "Edit and accept" }));
    const dialog = await screen.findByRole("dialog");
    return { calls, dialog, preconditions: dialog.querySelector<HTMLTextAreaElement>('[name="preconditions"]')!, folder: dialog.querySelector<HTMLInputElement>('[name="folder"]')! };
  };

  it("AC26: the Preconditions field holds the preconditions and one 'Assumption: ' line per assumption", async () => {
    const { preconditions } = await open();
    expect(preconditions.value).toBe("P one\nAssumption: A1 text\nAssumption: A2 text");
  });

  it("AC34: the Module field holds the folder the case gets, not a placeholder", async () => {
    const { folder } = await open();
    expect(folder.value).toBe("coupons-frd");
  });

  it("AC27: deleting the last Assumption line and pressing 'Accept with edits' sends P and the first assumption only, with the folder", async () => {
    const { calls, dialog, preconditions } = await open();
    fireEvent.change(preconditions, { target: { value: "P one\nAssumption: A1 text" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Accept with edits" }));
    await waitFor(() => expect(calls.find((call) => call.path === "/proposals/p1/accept")).toBeTruthy());
    const sent = calls.find((call) => call.path === "/proposals/p1/accept")!;
    expect(sent.body.edits.preconditions).toEqual(["P one", "Assumption: A1 text"]);
    expect(sent.body.edits.folder).toBe("coupons-frd");
    expect(JSON.stringify(sent.body)).not.toContain("minimum order value");
  });

  it("AC26 AC27: left as shown, 'Accept with edits' sends all the lines the dialog showed, so the server adds none", async () => {
    const { calls, dialog } = await open();
    await userEvent.click(within(dialog).getByRole("button", { name: "Accept with edits" }));
    await waitFor(() => expect(calls.find((call) => call.path === "/proposals/p1/accept")).toBeTruthy());
    expect(calls.find((call) => call.path === "/proposals/p1/accept")!.body.edits.preconditions).toEqual(["P one", "Assumption: A1 text", "Assumption: A2 text"]);
  });

  it("a draft with no assumptions opens with its preconditions unchanged", async () => {
    stubServer([draft(1, { preconditions: ["P one", "P two"] })]);
    mount();
    await userEvent.click((await row("Draft 1")).getByRole("button", { name: "Edit and accept" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector<HTMLTextAreaElement>('[name="preconditions"]')!.value).toBe("P one\nP two");
  });
});
