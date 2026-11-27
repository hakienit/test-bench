import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { CasesPage } from "./cases";
import { CoveragePage } from "./coverage";
import { DocumentsPage } from "./documents";

// TB-058d, the parts around the Documents screen: the "To review" banner of the case drawer, the marks and old texts of a
// requirement, the Coverage flag and the per-document To review list with "Still valid".

const P = "11111111-1111-4111-8111-111111111111";
const D = "33333333-3333-4333-8333-333333333333";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const CASE = {
  id: "c1", projectId: P, key: "LOGIN-01", title: "Locked user cannot sign in", folder: "Auth", category: "functional", priority: "high", owner: "", preconditions: [],
  steps: [{ number: 1, action: "Open the app", expected: "The sign-in page shows", data: "" }], tags: [], status: "ready", source: "manual", version: 2, requirementKeys: ["FR-1"],
  objective: "", testData: [], postconditions: [], riskKeys: [], executionType: "manual", estimateMinutes: null, automation: null, updatedAt: "2026-01-02T00:00:00Z", updatedBy: "",
};
const FLAG = { caseId: "c1", caseKey: "LOGIN-01", caseTitle: CASE.title, caseVersion: 2, caseStatus: "ready", requirementId: "r1", requirementKey: "FR-1", documentId: D, documentName: "frd.docx", documentVersion: 3, createdAt: "2026-05-02T09:00:00Z" };
const REQUIREMENT = { id: "r1", key: "FR-1", title: "Lockout", url: null, documentId: D, source: "frd.docx", anchor: "§3", textLength: 40, documentVersion: 3, removedAt: null };
const account = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };

function stub(over: { flags?: unknown[]; me?: unknown; requirements?: unknown[]; coverage?: unknown; flagsTotal?: number; revisionsTotal?: number } = {}) {
  let flags = over.flags ?? [FLAG];
  const calls: Array<{ method: string; path: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "") + parsed.search;
      calls.push({ method: init?.method ?? "GET", path });
      if (path === "/me") return reply(200, over.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/catalog`) return reply(200, [{ key: "LOGIN-01", title: CASE.title, module: "Auth", source: "manual", owner: "", file: null, last: null, history: [] }]);
      if (path === `/projects/${P}/traceability`) return reply(200, { requirements: [], unlinkedCases: [], resultOnlyCases: 0 });
      if (path === `/projects/${P}/cases`) return reply(200, [CASE]);
      if (path === `/projects/${P}/requirements`) return reply(200, over.requirements ?? [REQUIREMENT]);
      if (path.startsWith(`/projects/${P}/review-flags`)) return reply(200, { items: flags, total: over.flagsTotal ?? flags.length });
      if (path === "/cases/c1/review-flags/clear") return ((flags = []), reply(200, { cleared: 1 }));
      if (path === "/requirements/r1") return reply(200, { ...REQUIREMENT, text: "The account locks after three failed attempts.", instructionLike: false, revisions: [{ version: 2, title: "Lockout", anchor: "§3", text: "The account locks after five failed attempts.", replacedAt: "2026-05-02T09:00:00Z" }], revisionsTotal: over.revisionsTotal ?? 1 });
      if (path === `/projects/${P}/documents`) return reply(200, [{ id: D, projectId: P, name: "frd.docx", format: "docx", size: 2048, sha256: "x", prefix: "FRD", requirementCount: 3, version: 3, toReview: flags.length, createdAt: "2026-05-01T09:00:00Z", updatedAt: "2026-05-01T09:00:00Z" }]);
      if (path === `/projects/${P}/documents/${D}/coverage`) return reply(200, over.coverage);
      return reply(200, []);
    }),
  );
  return calls;
}
const wrap = (children: React.ReactNode) => render(<MeProvider><ProjectProvider>{children}</ProjectProvider></MeProvider>);
const mountCases = (query = "case=LOGIN-01") => wrap(<CasesPage location={{ path: ["cases"], query: new URLSearchParams(query) }} />);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the case drawer: To review", () => {
  it("names the requirement, version and file, and Still valid clears the flag without a new case version", async () => {
    const calls = stub();
    mountCases();
    expect(await screen.findByText("To review: FR-1 changed in version 3 of frd.docx")).toBeTruthy();
    expect(calls.some((call) => call.path === `/projects/${P}/review-flags?caseId=c1`)).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Still valid" }));
    await waitFor(() => expect(screen.queryByText(/To review: FR-1/)).toBeNull());
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/cases/c1/review-flags/clear"]);
  });

  it("a case with no flag shows no banner", async () => {
    const calls = stub({ flags: [] });
    mountCases();
    await screen.findByRole("dialog", { name: "LOGIN-01" });
    await waitFor(() => expect(calls.some((call) => call.path.includes("review-flags"))).toBe(true));
    expect(screen.queryByText(/To review:/)).toBeNull();
  });

  it("refused: without cases.write the banner stays and offers no Still valid", async () => {
    stub({ me: { mode: "hosted", user: account, projects: { [P]: ["runs.start"] }, permissions: [] } });
    mountCases();
    expect(await screen.findByText(/To review: FR-1/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Still valid" })).toBeNull();
  });

  it("refused: an external account never asks for the flags", async () => {
    const calls = stub({ me: { mode: "hosted", user: { ...account, kind: "external" }, projects: { [P]: [] }, permissions: [] } });
    mountCases();
    await screen.findByRole("dialog", { name: "LOGIN-01" });
    expect(calls.some((call) => call.path.includes("review-flags"))).toBe(false);
  });
});

describe("the Requirements tab", () => {
  it("marks a removed requirement and a changed one, and the drawer shows the old text of each version", async () => {
    stub({ requirements: [REQUIREMENT, { ...REQUIREMENT, id: "r2", key: "FR-2", title: "Unlock", removedAt: "2026-05-03T09:00:00Z" }] });
    mountCases("tab=requirements&requirement=FR-1");
    const table = await screen.findByRole("grid", { name: "Requirements", hidden: true });
    expect(await within(table).findByText("Changed in v3")).toBeTruthy();
    expect(within(table).getByText("Removed from document")).toBeTruthy();
    expect(await screen.findByText("The account locks after three failed attempts.")).toBeTruthy();
    expect(screen.getByText("The account locks after five failed attempts.")).toBeTruthy();
    expect(screen.getByText(/^Version 2, replaced /)).toBeTruthy();
  });

  it("says so when only the newest earlier versions are listed", async () => {
    stub({ revisionsTotal: 25 });
    mountCases("tab=requirements&requirement=FR-1");
    expect(await screen.findByText("Showing the newest 1 of 25 earlier versions.")).toBeTruthy();
  });
});

describe("the Coverage page", () => {
  it("lists a removed requirement with its flag in words", async () => {
    const row = (key: string, flag: string | null) => ({ id: "r" + key, key, title: "T" + key, anchor: "§1", cases: 0, caseKeys: [], techniques: [], latest: null, pending: 0, flag });
    stub({ coverage: { schemaVersion: 1, document: { id: D, name: "frd.docx" }, covered: 1, total: 1, summary: "1 of 1 covered", requirements: [row("FR-1", null), row("FR-9", "Removed from document")] } });
    wrap(<CoveragePage documentId={D} query={new URLSearchParams()} />);
    expect(await screen.findByText("Removed from document")).toBeTruthy();
  });
});

describe("the Documents page: To review", () => {
  it("lists the cases of a document with the requirements that flagged them; Still valid clears one and the count follows", async () => {
    const calls = stub();
    wrap(<DocumentsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "To review (1)" }));
    expect(await screen.findByRole("heading", { name: "To review: frd.docx" })).toBeTruthy();
    expect(calls.some((call) => call.path === `/projects/${P}/review-flags?documentId=${D}`)).toBe(true);
    const link = (await screen.findByRole("link", { name: "LOGIN-01" })) as HTMLAnchorElement;
    expect(link.closest("li")?.textContent).toContain("FR-1");
    await userEvent.click(screen.getByRole("button", { name: "Still valid: LOGIN-01" }));
    expect(await screen.findByText("No case is waiting for review in this document.")).toBeTruthy();
    expect(await screen.findByText("None")).toBeTruthy();
  });

  it("says so when the list holds only the first flags", async () => {
    stub({ flagsTotal: 612 });
    wrap(<DocumentsPage />);
    await userEvent.click(await screen.findByRole("button", { name: /^To review/ }));
    expect(await screen.findByText("Showing the first 1 of 612 flags.")).toBeTruthy();
  });

  it("refused: an external account sees no To review column", async () => {
    stub({ me: { mode: "hosted", user: { ...account, kind: "external" }, projects: { [P]: [] }, permissions: [] } });
    wrap(<DocumentsPage />);
    await screen.findByRole("grid", { name: "Loaded documents" });
    expect(screen.queryByRole("columnheader", { name: "To review" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^To review/ })).toBeNull();
  });
});
