import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Preview } from "../api-documents";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { DocumentsPage } from "./documents";

// TB-058a criteria 1, 17, 19-24, 41 (the intake screen's part): preview, row errors, notices, confirm.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const PREVIEW_ID = "22222222-2222-4222-8222-222222222222";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const candidate = (index: number, key: string, extra: Record<string, unknown> = {}) => ({
  index, key, ownKey: true, title: "Title " + key, anchor: "Section " + (index + 1), section: String(index + 1), page: null, textLength: 120 + index, error: null, ...extra,
});
const preview = (extra: Partial<Preview> = {}): Preview => ({
  previewId: PREVIEW_ID,
  document: { name: "frd.docx", format: "docx", size: 2048, pages: null, hiddenRuns: 0, images: 0, instructionLike: false, exists: false },
  prefix: "FRD",
  sheets: null,
  candidates: [candidate(0, "FR-1"), candidate(1, "FR-2")],
  expiresAt: "2026-06-01T10:30:00Z",
  ...extra,
}) as Preview;

interface Stub {
  extract?: () => Response;
  put?: (body: unknown) => Response;
  confirm?: () => Response;
  me?: unknown;
  requirements?: unknown[];
  documents?: () => Response;
}

function stubServer(stub: Stub = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown; headers?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      calls.push({ method: init?.method ?? "GET", path, body, headers: init?.headers });
      if (path === "/me") return reply(200, stub.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/requirements`) return reply(200, stub.requirements ?? []);
      if (path === `/projects/${P}/documents`) return stub.documents?.() ?? reply(200, []);
      if (path.startsWith(`/projects/${P}/documents/extract`)) return stub.extract?.() ?? reply(200, preview());
      if (path.endsWith("/confirm")) return stub.confirm?.() ?? reply(200, { document: { id: "d1", name: "frd.docx" }, created: 2 });
      if (path === `/projects/${P}/documents/previews/${PREVIEW_ID}`) return stub.put?.(body) ?? reply(200, preview());
      return reply(200, []);
    }),
  );
  return calls;
}

const mount = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <DocumentsPage />
      </ProjectProvider>
    </MeProvider>,
  );

const file = (name = "frd.docx") => new File(["x"], name, { type: "" });
async function load(name?: string) {
  await userEvent.upload(await screen.findByLabelText("Document to load"), file(name));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("document intake screen", () => {
  it("shows the loading text, then the empty state saying what to do", async () => {
    stubServer();
    mount();
    expect(await screen.findByRole("heading", { name: "Requirement documents", level: 1 })).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(await screen.findByText(/No documents yet\. Choose a file/)).toBeTruthy();
  });

  it("lists loaded documents with a right-aligned count", async () => {
    stubServer({ documents: () => reply(200, [{ id: "d1", projectId: P, name: "frd.pdf", format: "pdf", size: 3072, sha256: "x", prefix: "FRD", requirementCount: 14, version: 2, toReview: 0, createdAt: "2026-05-01T09:00:00Z", updatedAt: "2026-05-01T09:00:00Z" }]) });
    mount();
    const table = await screen.findByRole("grid", { name: "Loaded documents" });
    // The grid renders before its rows: wait for the row, not just the table.
    expect(await within(table).findByText("frd.pdf")).toBeTruthy();
    expect(within(table).getByText("14").className).toContain("tabular-nums");
    expect(within(table).getByText("2").className, "the version").toContain("tabular-nums");
    // The per-document picker has its own name, so the plain "Document to load" picker stays the only one with that name.
    expect(screen.getAllByLabelText("Document to load")).toHaveLength(1);
    expect(screen.getAllByLabelText("Load new version of frd.pdf").length).toBeGreaterThan(0);
  });

  it("shows a failed list as an alert with the plain message", async () => {
    stubServer({ documents: () => reply(403, { error: "forbidden" }) });
    mount();
    expect((await screen.findByRole("alert")).textContent).toContain("Your role does not allow this.");
  });

  it("criterion 1: sends the file as octet-stream with its name and shows the candidates without creating anything", async () => {
    const calls = stubServer();
    mount();
    await load("My FRD v2.docx");
    expect(await screen.findByRole("heading", { name: "Preview: frd.docx" })).toBeTruthy();
    const sent = calls.find((call) => call.path.includes("/extract"))!;
    expect(sent.method).toBe("POST");
    expect(sent.path).toBe(`/projects/${P}/documents/extract?name=${encodeURIComponent("My FRD v2.docx")}`);
    expect(sent.headers).toEqual({ "Content-Type": "application/octet-stream" });
    expect((screen.getByLabelText("Key, row 1") as HTMLInputElement).value).toBe("FR-1");
    expect((screen.getByLabelText("Title, row 2") as HTMLInputElement).value).toBe("Title FR-2");
    expect(screen.getByText("Section 2")).toBeTruthy();
    expect(calls.some((call) => call.path.endsWith("/confirm"))).toBe(false);
    expect((screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("criteria 21, 22, 41: says what was dropped, not read, and that the text looks like instructions", async () => {
    stubServer({ extract: () => reply(200, preview({ document: { ...preview().document, hiddenRuns: 3, images: 2, instructionLike: true } })) });
    mount();
    await load();
    expect(await screen.findByText("3 hidden runs were dropped")).toBeTruthy();
    expect(screen.getByText("2 images not read")).toBeTruthy();
    expect(screen.getByText("This document contains text that looks like instructions to an AI")).toBeTruthy();
    // Generation stays allowed: the warning does not disable Confirm.
    expect((screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows no notice when nothing was dropped", async () => {
    stubServer();
    mount();
    await load();
    await screen.findByRole("heading", { name: "Preview: frd.docx" });
    expect(screen.queryByText(/hidden run/)).toBeNull();
    expect(screen.queryByText(/not read/)).toBeNull();
    expect(screen.queryByText(/instructions to an AI/)).toBeNull();
  });

  it("criterion 20: a duplicate key marks both rows and disables Confirm until fixed", async () => {
    stubServer();
    mount();
    await load();
    const second = await screen.findByLabelText("Key, row 2");
    await userEvent.clear(second);
    await userEvent.type(second, "FR-1");
    expect(screen.getAllByText("Another row has this key. Change one of them.")).toHaveLength(2);
    expect((screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Fix the 2 rows marked below to confirm.")).toBeTruthy();
    await userEvent.clear(second);
    await userEvent.type(second, "FR-2");
    expect(screen.queryByText(/Another row has this key/)).toBeNull();
    expect((screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("criterion 20: a key that breaks the rule, or one the project already has, is refused with its reason", async () => {
    stubServer({ requirements: [{ id: "r1", projectId: P, key: "FR-2", title: "Old", url: null, documentId: null, source: "", anchor: "", textLength: 0 }] });
    mount();
    await load();
    const first = await screen.findByLabelText("Key, row 1");
    await userEvent.clear(first);
    await userEvent.type(first, "bad key");
    expect(await screen.findByText("Use up to 60 letters, digits, dots, dashes, underscores or slashes.")).toBeTruthy();
    expect(await screen.findByText("This project already has a requirement with this key.")).toBeTruthy();
    expect(first.getAttribute("aria-invalid")).toBe("true");
    expect(first.getAttribute("aria-describedby")).toBe("problem-0");
  });

  it("shows the server's own row error (text too long) and disables Confirm", async () => {
    stubServer({ extract: () => reply(200, preview({ candidates: [candidate(0, "FR-1", { error: "text-too-long" })] })) });
    mount();
    await load();
    expect(await screen.findByText(/The text is too long to import/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("an empty title is a row error", async () => {
    stubServer();
    mount();
    await load();
    await userEvent.clear(await screen.findByLabelText("Title, row 1"));
    expect(screen.getByText("Enter a title.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("criterion 19: applying a new prefix sends it and shows the rebuilt keys", async () => {
    const calls = stubServer({ put: () => reply(200, preview({ prefix: "SPEC", candidates: [candidate(0, "SPEC-1", { ownKey: false })] })) });
    mount();
    await load();
    const field = await screen.findByLabelText("Key prefix");
    expect((field as HTMLInputElement).value).toBe("FRD");
    await userEvent.clear(field);
    await userEvent.type(field, "SPEC");
    await userEvent.click(screen.getByRole("button", { name: "Apply prefix" }));
    await waitFor(() => expect((screen.getByLabelText("Key, row 1") as HTMLInputElement).value).toBe("SPEC-1"));
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put.path).toBe(`/projects/${P}/documents/previews/${PREVIEW_ID}`);
    expect(put.body).toEqual({ prefix: "SPEC" });
  });

  it("refuses a prefix that breaks the rule without calling the server", async () => {
    const calls = stubServer();
    mount();
    await load();
    const field = await screen.findByLabelText("Key prefix");
    await userEvent.clear(field);
    await userEvent.type(field, "-bad");
    expect(screen.getByText(/starting with a letter or digit/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Apply prefix" }) as HTMLButtonElement).disabled).toBe(true);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("criterion 17: an XLSX preview lets the user choose the ID column and text columns, then rebuilds", async () => {
    const sheet = { name: "FRD", header: ["ID", "Requirement", "Notes"], rows: 12, idColumn: 0, textColumns: [1] };
    const calls = stubServer({
      extract: () => reply(200, preview({ document: { ...preview().document, name: "frd.xlsx", format: "xlsx" }, sheets: [sheet], candidates: [candidate(0, "FR-1", { anchor: "FRD!2" })] })),
      put: () => reply(200, preview({ sheets: [{ ...sheet, idColumn: null, textColumns: [1, 2] }], candidates: [candidate(0, "FRD-2", { anchor: "FRD!2", ownKey: false })] })),
    });
    mount();
    await load("frd.xlsx");
    expect(await screen.findByText("FRD!2")).toBeTruthy();
    expect(screen.getByText("(12 rows)")).toBeTruthy();
    const apply = screen.getByRole("button", { name: "Apply columns" }) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    await userEvent.click(screen.getByRole("checkbox", { name: "Notes" }));
    expect(apply.disabled).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: /^(?!Help:).*ID column of sheet FRD/ }));
    await userEvent.click(await screen.findByRole("option", { name: "None: number the rows" }));
    await userEvent.click(apply);
    await waitFor(() => expect(calls.find((call) => call.method === "PUT")).toBeTruthy());
    expect(calls.find((call) => call.method === "PUT")!.body).toEqual({ sheets: [{ name: "FRD", idColumn: null, textColumns: [1, 2] }] });
    await waitFor(() => expect((screen.getByLabelText("Key, row 1") as HTMLInputElement).value).toBe("FRD-2"));
  });

  it("does not let the last text column of a sheet be removed and apply", async () => {
    const sheet = { name: "FRD", header: ["ID", "Requirement"], rows: 3, idColumn: 0, textColumns: [1] };
    stubServer({ extract: () => reply(200, preview({ sheets: [sheet] })) });
    mount();
    await load("frd.xlsx");
    await userEvent.click(await screen.findByRole("checkbox", { name: "Requirement" }));
    expect((screen.getByRole("button", { name: "Apply columns" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Choose at least one text column in every sheet.")).toBeTruthy();
  });

  it("criterion 23: confirm sends only the edited keys and titles, then says how many were created", async () => {
    const calls = stubServer();
    mount();
    await load();
    const key = await screen.findByLabelText("Key, row 2");
    await userEvent.clear(key);
    await userEvent.type(key, "FR-9");
    const title = screen.getByLabelText("Title, row 1");
    await userEvent.clear(title);
    await userEvent.type(title, "Login");
    await userEvent.click(screen.getByRole("button", { name: "Confirm import" }));
    expect(await screen.findByText(/Loaded frd\.docx: 2 requirements created\./)).toBeTruthy();
    const confirm = calls.find((call) => call.path.endsWith("/confirm"))!;
    expect(confirm.path).toBe(`/projects/${P}/documents/previews/${PREVIEW_ID}/confirm`);
    expect(confirm.body).toEqual({ keys: { 1: "FR-9" }, titles: { 0: "Login" } });
    expect(screen.queryByRole("heading", { name: "Preview: frd.docx" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open Requirements" }).getAttribute("href")).toBe("#/cases?tab=requirements");
  });

  it("sends an empty confirm body when nothing was edited", async () => {
    const calls = stubServer();
    mount();
    await load();
    await userEvent.click(await screen.findByRole("button", { name: "Confirm import" }));
    await screen.findByText(/requirements created/);
    expect(calls.find((call) => call.path.endsWith("/confirm"))!.body).toEqual({});
  });

  it("a name that is already loaded, without a version, disables Confirm and says to rename the file", async () => {
    stubServer({ extract: () => reply(200, preview({ document: { ...preview().document, exists: true } })) });
    mount();
    await load();
    expect(await screen.findByText(/already in the project\. Rename the file/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Confirm import" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a confirm refused with document-exists reads in plain words", async () => {
    stubServer({ confirm: () => reply(409, { error: "document-exists" }) });
    mount();
    await load();
    await userEvent.click(await screen.findByRole("button", { name: "Confirm import" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Another document of this project already has this file name. Rename your file and load it again.");
  });

  it("a document with too many requirements is refused with a sentence, on upload and on confirm", async () => {
    stubServer({ extract: () => reply(400, { error: "too-many-requirements", field: "requirements" }) });
    mount();
    await load();
    expect((await screen.findByRole("alert")).textContent).toBe("frd.docx: This document has more than 20,000 requirements. Split it and load the parts one by one.");
    cleanup();
    stubServer({ confirm: () => reply(400, { error: "too-many-requirements", field: "requirements" }) });
    mount();
    await load();
    await userEvent.click(await screen.findByRole("button", { name: "Confirm import" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This document has more than 20,000 requirements. Split it and load the parts one by one.");
  });

  it("an expired preview says to load the document again", async () => {
    stubServer({ confirm: () => reply(404, { error: "not-found" }) });
    mount();
    await load();
    await userEvent.click(await screen.findByRole("button", { name: "Confirm import" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This preview expired. Load the document again.");
  });

  it.each([
    ["PDF_SCAN", /scanned pictures, not text/],
    ["DOCX_EXTERNAL_CONTENT", /links to content outside it/],
    ["XLSX_ACTIVE_CONTENT", /macros or links/],
    ["ZIP_RATIO", /not safe to open/],
    ["TIMEOUT", /took too long/],
    ["DOCUMENT_EMPTY", /No readable text/],
  ])("shows a sentence, not the code, for %s", async (code, words) => {
    stubServer({ extract: () => reply(400, { error: code }) });
    mount();
    await load("scan.pdf");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(words);
    expect(alert.textContent).toContain("scan.pdf");
    expect(alert.textContent).not.toContain(code);
    expect(screen.queryByRole("heading", { name: /Preview:/ })).toBeNull();
  });

  it("refuses a file of another type before sending it", async () => {
    const calls = stubServer();
    mount();
    // The input's accept list filters the picker only; a dropped file still gets this check.
    await userEvent.upload(await screen.findByLabelText("Document to load"), file("notes.txt"), { applyAccept: false });
    expect((await screen.findByRole("alert")).textContent).toContain("Choose one of those.");
    expect(calls.some((call) => call.path.includes("/extract"))).toBe(false);
  });

  it("refuses a file over 10 MB before sending it", async () => {
    const calls = stubServer();
    mount();
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.pdf");
    await userEvent.upload(await screen.findByLabelText("Document to load"), big);
    expect((await screen.findByRole("alert")).textContent).toContain("larger than 10 MB");
    expect(calls.some((call) => call.path.includes("/extract"))).toBe(false);
  });

  it("refused: a hosted member without cases.write sees no file picker and is told why", async () => {
    const account = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
    stubServer({ me: { mode: "hosted", user: account, projects: { [P]: ["runs.start"] }, permissions: [] } });
    mount();
    expect(await screen.findByText(/needs permission to write cases/)).toBeTruthy();
    expect(screen.queryByLabelText("Document to load")).toBeNull();
    expect(screen.queryByRole("button", { name: "Choose file" })).toBeNull();
  });
});
