import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReportKind } from "@test-bench/reports/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExportDialog } from "./export-dialog";
import { MeProvider } from "./me-context";

// TB-024: large reports in the export dialog. Criteria 5 (too large), 8 (too slow), 9 (other failures stay),
// 10 (the waiting line) and 11 (Cancel aborts).

const LOCAL_MISSING = "PDF needs Chrome, Edge, Chromium or Brave on this computer. Export HTML instead and print it from your browser.";
const LOCAL_FAILED = "The browser could not print the PDF. Export HTML and print it from the browser.";
const HOSTED_FAILED = "The PDF service could not print this report. Try again, or export HTML and print it from your browser. If it keeps failing, tell an administrator.";
const TOO_LARGE = (alternatives: string) => `PDF is limited to 1000 rows and this report has more. Export ${alternatives} instead.`;
const TOO_SLOW = (alternatives: string) => `Printing took longer than 60 seconds, which happens with reports near the 1000-row PDF limit. Export ${alternatives} instead.`;
const WAITING = "Large reports can take up to 60 seconds.";

const P = "11111111-1111-4111-8111-111111111111";
const VIEWER = {
  id: "id-viewer", username: "viewer", name: "viewer", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null,
};

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The export request's answer: a status and body, a rejected fetch, or a function that gets the request's signal. */
type Export = { status: number; body: unknown } | "unreachable" | ((signal: AbortSignal) => Promise<Response>);
const exportCalls: Array<{ url: string; signal: AbortSignal }> = [];

/** Answers /me for one mode and the export request as given; `loaded()` says /me has been served. */
function stubServer(mode: "local" | "hosted", answer: Export = { status: 200, body: {} }) {
  let served = false;
  exportCalls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      if (path === "/me") {
        served = true;
        return reply(200, mode === "local" ? { mode: "local", user: null, projects: null, permissions: [] } : { mode: "hosted", user: VIEWER, projects: { [P]: [] }, permissions: [] });
      }
      exportCalls.push({ url, signal: init!.signal! });
      if (answer === "unreachable") throw new TypeError("Failed to fetch");
      if (typeof answer === "function") return answer(init!.signal!);
      return reply(answer.status, answer.body);
    }),
  );
  return () => served;
}

function renderDialog(kind: ReportKind = "run", path = "/runs/RUN-1/report") {
  const onOpenChange = vi.fn();
  render(
    <MeProvider>
      <ExportDialog kind={kind} path={path} isOpen onOpenChange={onOpenChange} />
    </MeProvider>,
  );
  return onOpenChange;
}

const chip = (format: string) => userEvent.click(screen.getByText(format, { exact: true }));
/** /me has been served and the page has re-rendered with it. */
async function meLoaded(served: () => boolean) {
  await waitFor(() => expect(served()).toBe(true));
  await act(async () => {});
}
const download = (format: string) => userEvent.click(screen.getByRole("button", { name: "Download " + format }));
/** Lets the promises behind a settled fetch run. */
const settle = () => act(async () => void (await new Promise<void>((done) => setTimeout(done, 0))));

const PATHS: Record<ReportKind, string> = {
  run: "/runs/RUN-1/report",
  cycle: `/cycles/${P}/report`,
  cases: `/projects/${P}/cases/export`,
  gate: `/projects/${P}/reports/gate`,
  summary: `/projects/${P}/reports/summary`,
};

/** Opens the dialog of a kind in one mode with PDF chosen and presses Download PDF. */
async function failWith(mode: "local" | "hosted", kind: ReportKind, code: string) {
  const served = stubServer(mode, { status: 503, body: { error: code } });
  const onOpenChange = renderDialog(kind, PATHS[kind]);
  await meLoaded(served);
  await chip("PDF");
  await download("PDF");
  return { alert: (await screen.findByRole("alert")).textContent, onOpenChange };
}

beforeEach(() => {
  // jsdom has no object URLs; a download that goes ahead would call this.
  URL.createObjectURL = vi.fn(() => "blob:test");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (URL as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe("AC5: a PDF that is too large", () => {
  const ALTERNATIVES: Array<[ReportKind, string]> = [
    ["run", "HTML or XLSX"],
    ["cycle", "HTML, DOCX or XLSX"],
    ["cases", "HTML, DOCX or XLSX"],
  ];
  for (const mode of ["local", "hosted"] as const)
    for (const [kind, alternatives] of ALTERNATIVES)
      it(`AC5: ${mode}, ${kind}: 503 pdf-too-large names the limit and offers ${alternatives}; the dialog stays open with PDF chosen`, async () => {
        const { alert, onOpenChange } = await failWith(mode, kind, "pdf-too-large");
        expect(alert).toBe(TOO_LARGE(alternatives));
        expect(screen.getByRole("dialog")).toBeTruthy();
        expect(onOpenChange).not.toHaveBeenCalledWith(false);
        await waitFor(() => expect((screen.getByRole("button", { name: "Download PDF" }) as HTMLButtonElement).disabled).toBe(false));
      });
});

describe("AC8: a PDF that took too long", () => {
  const ALTERNATIVES: Array<[ReportKind, string]> = [
    ["run", "HTML or XLSX"],
    ["cycle", "HTML, DOCX or XLSX"],
    ["cases", "HTML, DOCX or XLSX"],
    ["gate", "HTML or DOCX"],
    ["summary", "HTML"],
  ];
  for (const mode of ["local", "hosted"] as const)
    for (const [kind, alternatives] of ALTERNATIVES)
      it(`AC8: ${mode}, ${kind}: 503 pdf-timeout says 60 seconds and offers ${alternatives}`, async () => {
        const { alert, onOpenChange } = await failWith(mode, kind, "pdf-timeout");
        expect(alert).toBe(TOO_SLOW(alternatives));
        expect(screen.getByRole("dialog")).toBeTruthy();
        expect(onOpenChange).not.toHaveBeenCalledWith(false);
      });
});

describe("AC9: other PDF failures keep their text", () => {
  it("AC9: local, pdf-failed and pdf-browser-missing", async () => {
    expect((await failWith("local", "run", "pdf-failed")).alert).toBe(LOCAL_FAILED);
    cleanup();
    const missing = (await failWith("local", "cases", "pdf-browser-missing")).alert;
    expect(missing).toBe(LOCAL_MISSING);
    expect(missing).not.toContain("TEST_BENCH_BROWSER");
  });

  for (const code of ["pdf-failed", "pdf-browser-missing"])
    it(`AC9: hosted, ${code} shows the PDF service text`, async () => {
      expect((await failWith("hosted", "cases", code)).alert).toBe(HOSTED_FAILED);
    });
});

describe("AC10: the waiting line", () => {
  it("AC10: after 10 s of building the dialog says large reports can take up to 60 seconds, not before", async () => {
    const served = stubServer("local", () => new Promise<Response>(() => undefined));
    renderDialog("cases", PATHS.cases);
    await meLoaded(served);
    // Only the dialog's timers are faked; user-event and waitFor wait on timers, so the click is a plain event.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(screen.getByRole("button", { name: "Download HTML" }));
    expect(screen.getByRole("button", { name: "Building…" })).toBeTruthy();
    await act(async () => void vi.advanceTimersByTime(9_000));
    expect(screen.queryByRole("status")).toBeNull();
    await act(async () => void vi.advanceTimersByTime(1_001));
    expect(screen.getByRole("status").textContent).toBe(WAITING);
  });
});

describe("AC11: Cancel stops the export", () => {
  it("AC11: Cancel while building aborts the request; a file that arrives later is not downloaded and no alert shows", async () => {
    let arrive!: (response: Response) => void;
    const served = stubServer("local", () => new Promise<Response>((resolve) => (arrive = resolve)));
    const onOpenChange = renderDialog("cases", PATHS.cases);
    await meLoaded(served);
    await download("HTML");
    await screen.findByRole("button", { name: "Building…" });
    expect(exportCalls).toHaveLength(1);
    const { signal } = exportCalls[0]!;
    expect(signal.aborted).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(signal.aborted).toBe(true);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // A stand-in that ignores the abort and answers anyway: the dialog must not turn it into a file.
    arrive(new Response("%PDF-1.7 late", { status: 200, headers: { "Content-Disposition": 'attachment; filename="late.html"' } }));
    await settle();
    await settle();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("AC11: an answer that arrives late as an error shows no alert either", async () => {
    let arrive!: (response: Response) => void;
    const served = stubServer("local", () => new Promise<Response>((resolve) => (arrive = resolve)));
    renderDialog("cases", PATHS.cases);
    await meLoaded(served);
    await chip("PDF");
    await download("PDF");
    await screen.findByRole("button", { name: "Building…" });
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    arrive(reply(503, { error: "pdf-timeout" }));
    await settle();
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("AC11: a fetch that rejects with AbortError after Cancel shows no alert and leaves Download usable", async () => {
    const served = stubServer("hosted", (signal) => new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")))));
    renderDialog("run");
    await meLoaded(served);
    await download("HTML");
    await screen.findByRole("button", { name: "Building…" });
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Download HTML" })).toBeTruthy());
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("AC11: closing with Escape also aborts the request", async () => {
    const served = stubServer("local", () => new Promise<Response>(() => undefined));
    const onOpenChange = renderDialog("cases", PATHS.cases);
    await meLoaded(served);
    await download("HTML");
    await screen.findByRole("button", { name: "Building…" });
    await userEvent.click(screen.getByRole("textbox", { name: "Release or build" }));
    await userEvent.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(exportCalls[0]!.signal.aborted).toBe(true);
  });

  it("AC11: an export that finishes is not aborted and still downloads", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const served = stubServer("local", async () => new Response("<html></html>", { status: 200, headers: { "Content-Disposition": 'attachment; filename="ok.html"' } }));
    const onOpenChange = renderDialog("cases", PATHS.cases);
    await meLoaded(served);
    await download("HTML");
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(1));
    expect(click).toHaveBeenCalledTimes(1);
    click.mockRestore();
    expect(exportCalls[0]!.signal.aborted).toBe(false);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
