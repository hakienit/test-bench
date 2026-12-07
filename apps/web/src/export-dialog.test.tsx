import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReportKind } from "@test-bench/reports/model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportDialog } from "./export-dialog";
import { MeProvider } from "./me-context";

// TB-025 criteria 1 to 9: the export dialog's PDF texts, local against hosted.

const LOCAL_PDF_NOTE = "Printed from the HTML by Chrome, Edge, Chromium or Brave on this computer.";
const HOSTED_PDF_NOTE = "Printed from the HTML by this instance's PDF service. Nothing to install on your computer.";
const LOCAL_MISSING = "PDF needs Chrome, Edge, Chromium or Brave on this computer. Export HTML instead and print it from your browser.";
const LOCAL_FAILED = "The browser could not print the PDF. Export HTML and print it from the browser.";
const HOSTED_FAILED = "The PDF service could not print this report. Try again, or export HTML and print it from your browser. If it keeps failing, tell an administrator.";

const P = "11111111-1111-4111-8111-111111111111";
const VIEWER = {
  id: "id-viewer", username: "viewer", name: "viewer", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null,
};

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Export = { status: number; body: unknown } | "unreachable";

/** Answers /me for one mode and the export request as given; `loaded()` says /me has been served. */
function stubServer(mode: "local" | "hosted", answer: Export = { status: 200, body: {} }) {
  let served = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.replace("/api/v1", "");
      if (path === "/me") {
        served = true;
        return reply(200, mode === "local" ? { mode: "local", user: null, projects: null, permissions: [] } : { mode: "hosted", user: VIEWER, projects: { [P]: [] }, permissions: [] });
      }
      if (answer === "unreachable") throw new TypeError("Failed to fetch");
      return reply(answer.status, answer.body);
    }),
  );
  return () => served;
}

function renderDialog(kind: ReportKind = "run", path = "/runs/RUN-1/report", cycles?: Array<{ id: string; name: string; status: string }>) {
  const onOpenChange = vi.fn();
  render(
    <MeProvider>
      <ExportDialog kind={kind} path={path} cycles={cycles} isOpen onOpenChange={onOpenChange} />
    </MeProvider>,
  );
  return onOpenChange;
}

const chip = (format: string) => userEvent.click(screen.getByText(format, { exact: true }));
const note = () => screen.getByText("HTML", { exact: true }).closest("section")!.querySelector("p")!.textContent;
/** /me has been served and the page has re-rendered with it. */
async function meLoaded(served: () => boolean) {
  await waitFor(() => expect(served()).toBe(true));
  await act(async () => {});
}
const download = (format: string) => userEvent.click(screen.getByRole("button", { name: "Download " + format }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PDF note (AC1, AC2, AC3)", () => {
  it("AC1: local, PDF note names a browser on this computer", async () => {
    const served = stubServer("local");
    renderDialog();
    await meLoaded(served);
    await chip("PDF");
    expect(note()).toBe(LOCAL_PDF_NOTE);
  });

  it("AC2: hosted, PDF note names the instance's PDF service and not Chrome or this computer", async () => {
    stubServer("hosted");
    renderDialog();
    await chip("PDF");
    await waitFor(() => expect(note()).toBe(HOSTED_PDF_NOTE));
    expect(note()).not.toContain("Chrome");
    expect(note()).not.toContain("this computer");
  });

  // "cases" offers all six formats.
  for (const format of ["HTML", "DOCX", "XLSX", "CSV", "JSON"])
    it(`AC3: ${format} note is the same on hosted as on local`, async () => {
      const notes: Record<string, string | null> = {};
      for (const mode of ["local", "hosted"] as const) {
        const served = stubServer(mode);
        renderDialog("cases", `/projects/${P}/cases/export`);
        await meLoaded(served);
        await chip(format);
        notes[mode] = note();
        cleanup();
      }
      expect(notes.local).toBeTruthy();
      expect(notes.hosted).toBe(notes.local);
    });
});

describe("PDF failures (AC4 to AC8)", () => {
  it("AC4: local, 503 pdf-browser-missing shows the text without TEST_BENCH_BROWSER", async () => {
    const served = stubServer("local", { status: 503, body: { error: "pdf-browser-missing" } });
    renderDialog();
    await meLoaded(served);
    await chip("PDF");
    await download("PDF");
    const text = (await screen.findByRole("alert")).textContent;
    expect(text).toBe(LOCAL_MISSING);
    expect(text).not.toContain("TEST_BENCH_BROWSER");
  });

  it("AC5: local, 503 pdf-failed shows the text of today", async () => {
    const served = stubServer("local", { status: 503, body: { error: "pdf-failed" } });
    renderDialog();
    await meLoaded(served);
    await chip("PDF");
    await download("PDF");
    expect((await screen.findByRole("alert")).textContent).toBe(LOCAL_FAILED);
  });

  for (const code of ["pdf-failed", "pdf-browser-missing"])
    it(`${code === "pdf-failed" ? "AC6" : "AC7"}: hosted, 503 ${code} shows the PDF service text, with no TEST_BENCH_BROWSER and no this computer`, async () => {
      const served = stubServer("hosted", { status: 503, body: { error: code } });
      renderDialog();
      await meLoaded(served);
      await chip("PDF");
      await waitFor(() => expect(note()).toBe(HOSTED_PDF_NOTE));
      await download("PDF");
      const text = (await screen.findByRole("alert")).textContent;
      expect(text).toBe(HOSTED_FAILED);
      expect(text).not.toContain("TEST_BENCH_BROWSER");
      expect(text).not.toContain("this computer");
    });

  it("AC8: hosted, a failed PDF keeps the dialog open with an alert and Download PDF enabled", async () => {
    const served = stubServer("hosted", { status: 503, body: { error: "pdf-failed" } });
    const onOpenChange = renderDialog();
    await meLoaded(served);
    await chip("PDF");
    await waitFor(() => expect(note()).toBe(HOSTED_PDF_NOTE));
    await download("PDF");
    expect((await screen.findByRole("alert")).textContent).toBe(HOSTED_FAILED);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await waitFor(() => expect((screen.getByRole("button", { name: "Download PDF" }) as HTMLButtonElement).disabled).toBe(false));
    expect(within(screen.getByRole("dialog")).getByRole("alert")).toBeTruthy();
  });
});

describe("other errors are unchanged (AC9)", () => {
  for (const mode of ["local", "hosted"] as const) {
    it(`AC9: ${mode}, 400 invalid on release shows "Not valid." and marks Release invalid`, async () => {
      const served = stubServer(mode, { status: 400, body: { error: "invalid", field: "release" } });
      renderDialog();
      await meLoaded(served);
      await download("HTML");
      expect((await screen.findByRole("alert")).textContent).toBe("Not valid.");
      expect(screen.getByRole("textbox", { name: "Release or build" }).getAttribute("aria-invalid")).toBe("true");
    });

    it(`AC9: ${mode}, 500 internal shows "The request failed (internal)."`, async () => {
      const served = stubServer(mode, { status: 500, body: { error: "internal" } });
      renderDialog();
      await meLoaded(served);
      await download("HTML");
      expect((await screen.findByRole("alert")).textContent).toBe("The request failed (internal).");
    });

    it(`AC9: ${mode}, a rejected fetch shows "The server cannot be reached."`, async () => {
      const served = stubServer(mode, "unreachable");
      renderDialog();
      await meLoaded(served);
      await download("HTML");
      expect((await screen.findByRole("alert")).textContent).toBe("The server cannot be reached.");
    });
  }
});

// TB-055c: the "Workbook with results" choice for the cases XLSX, local mode only.

const CYCLES = [
  { id: "cycle-new", name: "Sprint 12", status: "open" },
  { id: "cycle-old", name: "Sprint 11", status: "closed" },
];
const CASES = `/projects/${P}/cases/export`;
const radio = (name: string) => screen.queryByRole("radio", { name: new RegExp("^" + name) });
const exportUrl = (fetchMock: unknown) => {
  const calls = (fetchMock as { mock: { calls: string[][] } }).mock.calls.map((call) => call[0] ?? "").filter((url) => !url.endsWith("/me"));
  return calls[calls.length - 1];
};

describe("Workbook results (TB-055c)", () => {
  async function openXlsx(mode: "local" | "hosted" = "local", answer?: Export, cycles: typeof CYCLES | null = CYCLES) {
    const served = stubServer(mode, answer);
    renderDialog("cases", CASES, cycles ?? undefined);
    await meLoaded(served);
    await chip("XLSX");
  }

  it("offers the choice for cases XLSX with Import format selected", async () => {
    await openXlsx();
    expect(screen.getByRole("group", { name: "Spreadsheet" })).toBeTruthy();
    expect((radio("Import format") as HTMLInputElement).checked).toBe(true);
    expect(radio("Workbook with results")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Results from/ })).toBeNull();
  });

  for (const format of ["HTML", "CSV", "JSON"])
    it(`is absent for cases ${format}`, async () => {
      await openXlsx();
      await chip(format);
      expect(screen.queryByRole("group", { name: "Spreadsheet" })).toBeNull();
    });

  for (const kind of ["run", "cycle", "summary", "gate"] as const)
    it(`is absent for ${kind} reports even with cycles`, async () => {
      const served = stubServer("local");
      renderDialog(kind, "/x/report", CYCLES);
      await meLoaded(served);
      if (screen.queryByText("XLSX", { exact: true })) await chip("XLSX");
      expect(screen.queryByRole("group", { name: "Spreadsheet" })).toBeNull();
    });

  it("is absent without the cycles prop", async () => {
    await openXlsx("local", undefined, null);
    expect(screen.queryByRole("group", { name: "Spreadsheet" })).toBeNull();
  });

  it("is absent on a hosted instance", async () => {
    await openXlsx("hosted");
    expect(screen.queryByRole("group", { name: "Spreadsheet" })).toBeNull();
  });

  it("Workbook results with the default cycle asks for layout=workbook and that cycle", async () => {
    await openXlsx();
    await userEvent.click(radio("Workbook with results")!);
    expect(screen.getByRole("button", { name: /Results from/ }).textContent).toContain("Sprint 12 · open");
    await download("XLSX");
    await waitFor(() => expect(exportUrl(fetch)).toContain("layout=workbook"));
    expect(exportUrl(fetch)).toBe(`/api/v1${CASES}?format=xlsx&layout=workbook&cycleId=cycle-new`);
  });

  it("a chosen cycle is sent, and No cycle sends no cycleId", async () => {
    await openXlsx();
    await userEvent.click(radio("Workbook with results")!);
    await userEvent.click(screen.getByRole("button", { name: /Results from/ }));
    await userEvent.click(await screen.findByRole("option", { name: /Sprint 11/ }));
    await download("XLSX");
    await waitFor(() => expect(exportUrl(fetch)).toContain("cycleId=cycle-old"));
    cleanup();
    await openXlsx();
    await userEvent.click(radio("Workbook with results")!);
    await userEvent.click(screen.getByRole("button", { name: /Results from/ }));
    await userEvent.click(await screen.findByRole("option", { name: "No cycle" }));
    await download("XLSX");
    await waitFor(() => expect(exportUrl(fetch)).toContain("layout=workbook"));
    expect(exportUrl(fetch)).toBe(`/api/v1${CASES}?format=xlsx&layout=workbook`);
  });

  it("with no cycles the default is No cycle", async () => {
    await openXlsx("local", undefined, []);
    await userEvent.click(radio("Workbook with results")!);
    expect(screen.getByRole("button", { name: /Results from/ }).textContent).toContain("No cycle");
  });

  it("Import format keeps the URL of today, with no layout", async () => {
    await openXlsx();
    await download("XLSX");
    await waitFor(() => expect(exportUrl(fetch)).toContain("format=xlsx"));
    expect(exportUrl(fetch)).toBe(`/api/v1${CASES}?format=xlsx`);
  });

  it("a 400 on cycleId shows a text and marks Results from invalid", async () => {
    await openXlsx("local", { status: 400, body: { error: "invalid", field: "cycleId" } });
    await userEvent.click(radio("Workbook with results")!);
    await download("XLSX");
    expect((await screen.findByRole("alert")).textContent).toBe("That cycle is no longer available. Choose another cycle, or No cycle.");
    expect(screen.getByRole("button", { name: /Results from/ }).closest("[data-invalid]")).toBeTruthy();
  });
});
