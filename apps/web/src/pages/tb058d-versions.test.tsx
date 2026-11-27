import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { href } from "../router";
import { DocumentsPage } from "./documents";
import { GeneratePage } from "./generate";

// TB-058 slice d, acceptance tests of the version screens from the spec's wording (criteria 84, 86, 87, 91, 92, 93 as a person
// sees them) and of the Generate preset (91). Messages are spelled out here, not imported, so a change to them fails. The
// server decides every rule; roles and the diff itself are proven at the API in apps/server/src/tb058d-versions.test.ts.

const P = "11111111-1111-4111-8111-111111111111";
const D = "33333333-3333-4333-8333-333333333333";
const PREVIEW_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const DOCUMENT = { id: D, projectId: P, name: "frd.docx", format: "docx", size: 2048, sha256: "x", prefix: "FRD", requirementCount: 3, version: 1, toReview: 0, createdAt: "2026-05-01T09:00:00Z", updatedAt: "2026-05-01T09:00:00Z" };
const account = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const hostedMe = (permissions: string[]) => ({ mode: "hosted", user: account, projects: { [P]: permissions }, permissions: [] });
const VERIFIED_CLAUDE = { id: "claude-text", label: "Claude Code, no tools", agent: "claude", capability: "text", isolation: "tool", available: true, version: "2.1.0", verified: true, detail: "" };

const item = (status: string, key: string, extra: Record<string, unknown> = {}) => ({
  status, index: status === "removed" ? null : 0, requirementId: status === "new" ? null : "r-" + key, key, title: "Title " + key, anchor: "§1", previousAnchor: null,
  textLength: 120, previousTextLength: status === "new" ? null : 100, match: status === "new" ? null : "section-title", restored: false, cases: 0, ...extra,
});
const candidate = (index: number, key: string, extra: Record<string, unknown> = {}) => ({ index, key, ownKey: false, title: "Title " + key, anchor: "§" + (index + 1), section: String(index + 1), page: null, textLength: 120, error: null, ...extra });
const ITEMS = [
  item("unchanged", "FR-1", { index: 0 }),
  item("changed", "FR-2", { index: 1, cases: 2, previousAnchor: "§9", anchor: "§2" }),
  item("new", "FR-4", { index: 2 }),
  item("removed", "FR-3"),
];
function versionPreview(over: Record<string, unknown> = {}, items: unknown[] = ITEMS, counts = { new: 1, changed: 1, removed: 1, unchanged: 1 }) {
  return {
    previewId: PREVIEW_ID,
    document: { name: "frd.docx", format: "docx", size: 2048, pages: null, hiddenRuns: 0, images: 0, instructionLike: false, exists: true },
    prefix: "FRD",
    sheets: null,
    candidates: [candidate(0, "FR-1"), candidate(1, "FR-2"), candidate(2, "FR-4")],
    expiresAt: "2026-06-01T10:30:00Z",
    version: { documentId: D, documentName: "frd.docx", baseVersion: 1, nextVersion: 2, identical: false, counts, toReview: 2, items, ...over },
  };
}
const CONFIRMED = {
  document: { ...DOCUMENT, version: 2, toReview: 2 },
  created: 1,
  version: { number: 2, identical: false, counts: { new: 1, changed: 1, removed: 1, unchanged: 1 }, toReview: [{ caseId: "c1", key: "TC-7", title: "Locked user cannot sign in", requirementKeys: ["FR-2"] }, { caseId: "c2", key: "TC-8", title: "Lockout message", requirementKeys: ["FR-2"] }], toReviewTotal: 2 },
};

interface Stub {
  me?: unknown;
  documents?: unknown[];
  extract?: () => Response;
  confirm?: () => Response;
  requirements?: unknown[];
  flags?: unknown[];
}
function stubServer(stub: Stub = {}) {
  const calls: Array<{ method: string; path: string; body?: any; headers?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      calls.push({ method: init?.method ?? "GET", path, body, headers: init?.headers });
      if (path === "/me") return reply(200, stub.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/documents`) return reply(200, stub.documents ?? [DOCUMENT]);
      if (path === `/projects/${P}/requirements`) return reply(200, stub.requirements ?? []);
      // The server answers { items, total } (the first page and how many there are).
      if (path.startsWith(`/projects/${P}/review-flags`)) return reply(200, { items: stub.flags ?? [], total: (stub.flags ?? []).length });
      if (path.includes("/extract")) return stub.extract?.() ?? reply(200, versionPreview());
      if (path.endsWith("/confirm")) return stub.confirm?.() ?? reply(200, CONFIRMED);
      if (path === "/agent/settings") return reply(200, { enabled: true, allowToolIsolation: false, codeJobs: false, documents: true });
      if (path === "/agent/providers") return reply(200, [VERIFIED_CLAUDE]);
      return reply(200, []);
    }),
  );
  return calls;
}

const mountDocuments = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <DocumentsPage />
      </ProjectProvider>
    </MeProvider>,
  );
const mountGenerate = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <GeneratePage />
      </ProjectProvider>
    </MeProvider>,
  );

/** The file input of a document's "Load new version" control, whatever its markup: the input itself or inside the labelled control. */
async function versionInput(): Promise<HTMLInputElement> {
  const control = (await screen.findAllByLabelText(/Load new version/i))[0]!;
  const input = control instanceof HTMLInputElement ? control : (control.closest("tr, div, label") ?? document.body).querySelector<HTMLInputElement>("input[type=file]");
  if (!input) throw new Error("no file input for Load new version");
  return input;
}
const loadVersion = async (name = "frd v2.docx") => userEvent.upload(await versionInput(), new File(["x"], name, { type: "" }));
const confirmButton = () => screen.getByRole("button", { name: /^Confirm/ }) as HTMLButtonElement;

beforeEach(() => {
  location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Documents screen: versions", () => {
  it("AC84: a document shows its version, its To review count and a Load new version control; the file goes to the document's version route under its own name", async () => {
    const calls = stubServer({ documents: [{ ...DOCUMENT, requirementCount: 5, version: 3, toReview: 2 }] });
    mountDocuments();
    const table = await screen.findByRole("grid", { name: "Loaded documents" });
    expect(await within(table).findByText("frd.docx")).toBeTruthy();
    expect(within(table).getByText(/To review \(2\)/)).toBeTruthy();
    expect(within(table).getByText(/\b3\b/)).toBeTruthy();
    await loadVersion("frd v2.docx");
    expect(await screen.findByRole("heading", { name: /Preview: frd\.docx/ })).toBeTruthy();
    const sent = calls.find((call) => call.path.includes("/extract"))!;
    expect(sent.method).toBe("POST");
    expect(sent.path).toBe(`/projects/${P}/documents/${D}/versions/extract?name=${encodeURIComponent("frd v2.docx")}`);
    expect(sent.headers).toEqual({ "Content-Type": "application/octet-stream" });
  });

  it("AC84: a version preview shows the counts line and each row's status as text; key and title can be edited on new rows only", async () => {
    stubServer();
    mountDocuments();
    await loadVersion();
    expect(await screen.findByText("1 new, 1 changed, 1 removed, 1 unchanged")).toBeTruthy();
    for (const status of ["new", "changed", "removed", "unchanged"]) expect(screen.getAllByText(new RegExp("^" + status + "$", "i")).length, status).toBeGreaterThan(0);
    for (const key of ["FR-1", "FR-2", "FR-3"]) expect(screen.getAllByText(key).length, key).toBeGreaterThan(0);
    expect(screen.getByText("2 cases to review")).toBeTruthy();
    expect(screen.getByText(/§9/), "the previous anchor of a moved row is shown").toBeTruthy();
    const keys = screen.getAllByRole("textbox", { name: /^Key, row/ }) as HTMLInputElement[];
    expect(keys.map((field) => field.value), "only the new row is editable").toEqual(["FR-4"]);
    expect(screen.getAllByRole("textbox", { name: /^Title, row/ })).toHaveLength(1);
    expect(confirmButton().disabled, "exists: true (the name is this document's) does not block a version").toBe(false);
  });

  it("AC86: an identical file says so, and there is nothing to confirm", async () => {
    stubServer({ extract: () => reply(200, versionPreview({ identical: true, toReview: 0, counts: { new: 0, changed: 0, removed: 0, unchanged: 3 }, items: [item("unchanged", "FR-1"), item("unchanged", "FR-2"), item("unchanged", "FR-3")] }, undefined)) });
    mountDocuments();
    await loadVersion();
    expect(await screen.findByText("This file is identical to version 1. Nothing changes.")).toBeTruthy();
    expect(confirmButton().disabled).toBe(true);
  });

  it("AC87 AC91: after the confirm the To review cases are listed with a link each, and Generate for new and changed opens the Generate page on the latest preset", async () => {
    const calls = stubServer();
    mountDocuments();
    await loadVersion();
    await screen.findByText("1 new, 1 changed, 1 removed, 1 unchanged");
    await userEvent.click(confirmButton());
    await waitFor(() => expect(calls.some((call) => call.path.endsWith("/confirm"))).toBe(true));
    const post = calls.find((call) => call.path.endsWith("/confirm"))!;
    expect(post.path).toBe(`/projects/${P}/documents/previews/${PREVIEW_ID}/confirm`);
    expect(post.body.keys ?? {}, "no override of a row the person did not edit").toEqual({});
    const review = await screen.findByText(/Locked user cannot sign in/);
    expect(review).toBeTruthy();
    expect(screen.getByText(/Lockout message/)).toBeTruthy();
    const link = screen.getByRole("link", { name: /TC-7/ }) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(href("cases", { case: "TC-7" }));
    expect(link.closest("li, tr, div")?.textContent).toContain("FR-2");
    const generate = screen.getByRole("link", { name: "Generate for new and changed" }) as HTMLAnchorElement;
    expect(generate.getAttribute("href")).toBe(href("ai/generate", { document: D, preset: "latest" }));
  });

  it("AC91: with nothing new or changed there is no Generate for new and changed link", async () => {
    const counts = { new: 0, changed: 0, removed: 1, unchanged: 2 };
    stubServer({
      extract: () => reply(200, versionPreview({ toReview: 0 }, [item("unchanged", "FR-1", { index: 0 }), item("unchanged", "FR-2", { index: 1 }), item("removed", "FR-3")], counts)),
      confirm: () => reply(200, { ...CONFIRMED, created: 0, version: { number: 2, identical: false, counts, toReview: [], toReviewTotal: 0 } }),
    });
    mountDocuments();
    await loadVersion();
    await screen.findByText("0 new, 0 changed, 1 removed, 2 unchanged");
    await userEvent.click(confirmButton());
    await screen.findByText(/version 2/i);
    expect(screen.queryByRole("link", { name: "Generate for new and changed" })).toBeNull();
  });

  it("AC92: a 409 document-busy tells the person to load the file again", async () => {
    stubServer({ confirm: () => reply(409, { error: "document-busy" }) });
    mountDocuments();
    await loadVersion();
    await screen.findByText("1 new, 1 changed, 1 removed, 1 unchanged");
    await userEvent.click(confirmButton());
    expect((await screen.findByRole("alert")).textContent).toContain("Another version of this document was confirmed at the same time. Load your file again to see the changes against it.");
  });

  it("AC87 AC89: To review (n) opens the document's flagged cases from { items, total }, each linked, with Still valid", async () => {
    const flag = (key: string) => ({ caseId: "c-" + key, caseKey: key, caseTitle: "Case " + key, caseVersion: 1, caseStatus: "ready", requirementId: "r1", requirementKey: "FR-2", documentId: D, documentName: "frd.docx", documentVersion: 2, createdAt: "2026-05-02T09:00:00Z" });
    const calls = stubServer({ documents: [{ ...DOCUMENT, version: 2, toReview: 2 }], flags: [flag("TC-7"), flag("TC-8")] });
    mountDocuments();
    await userEvent.click(await screen.findByRole("button", { name: /To review \(2\)/ }));
    const link = (await screen.findByRole("link", { name: /TC-7/ })) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(href("cases", { case: "TC-7" }));
    expect(screen.getByRole("link", { name: /TC-8/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Still valid: TC-7" })).toBeTruthy();
    expect(calls.some((call) => call.path === `/projects/${P}/review-flags?documentId=${D}`)).toBe(true);
  });

  it("AC93: without cases.write the page offers no Load new version; with it, it does", async () => {
    stubServer({ me: hostedMe(["view-internal"]) });
    mountDocuments();
    await screen.findByRole("grid", { name: "Loaded documents" });
    expect(screen.queryAllByLabelText(/Load new version/i)).toHaveLength(0);
    cleanup();
    stubServer({ me: hostedMe(["cases.write"]) });
    mountDocuments();
    expect((await screen.findAllByLabelText(/Load new version/i)).length).toBeGreaterThan(0);
  });
});

describe("the Generate screen: the latest preset", () => {
  const requirement = (n: number | string, extra: Record<string, unknown> = {}) => ({
    id: "r" + n, key: "FR-" + n, title: "Title " + n, url: null, documentId: D, source: "frd.docx", anchor: "§" + n, textLength: 100, documentVersion: 2, removedAt: null, ...extra,
  });
  const documentsAt = (version: number) => [{ ...DOCUMENT, version, requirementCount: 3 }];
  const preset = () => (location.hash = `#/ai/generate?document=${D}&preset=latest`);
  const checked = async () => (await screen.findAllByRole("checkbox", { name: /^FR-/ })).filter((box) => (box as HTMLInputElement).checked).map((box) => box.getAttribute("aria-label") ?? box.closest("label")?.textContent ?? "");

  it("AC91: preselects the live requirements with text of the document's latest version: not the unchanged, not the empty ones, and never a removed one, which the picker hides", async () => {
    stubServer({
      documents: documentsAt(2),
      requirements: [requirement(1, { documentVersion: 1 }), requirement(2), requirement(3), requirement(4, { removedAt: "2026-05-02T09:00:00Z" }), requirement(5, { textLength: 0 })],
    });
    preset();
    mountGenerate();
    await screen.findByRole("checkbox", { name: /^FR-2 / });
    const on = (await screen.findAllByRole("checkbox", { name: /^FR-/ })).filter((box) => (box as HTMLInputElement).checked);
    expect(on.map((box) => (box.getAttribute("aria-label") ?? box.closest("label")?.textContent ?? "").slice(0, 4))).toEqual(["FR-2", "FR-3"]);
    expect(screen.queryByRole("checkbox", { name: /^FR-4 / }), "a removed requirement is hidden").toBeNull();
    expect((screen.getByRole("checkbox", { name: /^FR-1 / }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText(/of \d+ preset/)).toBeNull();
  });

  it("AC91: more than 50 new and changed presets the first 50 by key and says '50 of 51 preset'; the normal limit of 50 still holds", async () => {
    const rows = Array.from({ length: 51 }, (_, index) => requirement(String(index + 1).padStart(3, "0")));
    stubServer({ documents: documentsAt(2), requirements: rows });
    preset();
    mountGenerate();
    await screen.findByRole("checkbox", { name: /^FR-001 / });
    await waitFor(async () => expect(await checked()).toHaveLength(50));
    expect((screen.getByRole("checkbox", { name: /^FR-050 / }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /^FR-051 / }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/50 of 51 preset/)).toBeTruthy();
  });

  it("AC91: without the preset nothing is chosen for the person", async () => {
    stubServer({ documents: documentsAt(2), requirements: [requirement(1), requirement(2)] });
    location.hash = `#/ai/generate?document=${D}`;
    mountGenerate();
    await screen.findByRole("checkbox", { name: /^FR-1 / });
    expect(await checked()).toHaveLength(0);
  });
});
