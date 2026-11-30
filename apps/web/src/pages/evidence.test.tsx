import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunArtifact, RunArtifacts } from "../api";
import { App } from "../app";
import { bundleUrl, type ListedArtifact } from "../api-evidence";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { helpText } from "../help-texts";
import { CaseEvidenceTab } from "./case-evidence";
import { EvidencePage } from "./evidence";
import { DefectDialog } from "./manual";
import { Evidence } from "./run-evidence";

// TB-059b, web: the gallery, the shared preview, the case Evidence tab, the bundle link, the defect dialog and the nav item.

const P = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "RUN-20261001T090000Z-AAAAAAA1";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const account = (kind: "internal" | "external") => ({
  id: "u1", username: "lee", name: "Lee", kind, admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null,
});

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const listed = (id: string, extra: Partial<ListedArtifact> = {}): ListedArtifact => ({
  id, projectId: P, source: "run", kind: "screenshot", runId: RUN_ID, resultSeq: 0, cycleId: null, caseId: null, caseKey: "TC-1", caseVersion: 1, step: 2, testTitle: "Login works",
  attempt: 1, environment: "Staging", appVersion: null, testCommit: null, group: null, variant: null, name: id + ".png", type: "image/png", size: 2048, createdAt: "2026-10-01T09:01:00Z",
  createdBy: null, sha256: null, baselinePath: null, baselineAccepted: null, resultStatus: "failed", failed: true, cycleName: null, defects: [], ...extra,
});

/** Answers `route` first (path with its query), then /me, /projects and an empty list. Every call is recorded as "METHOD path?query". */
function stub(route: (call: string, init?: RequestInit) => unknown = () => undefined, user: ReturnType<typeof account> | null = null) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const call = (init?.method ?? "GET") + " " + parsed.pathname.replace("/api/v1", "") + parsed.search;
      calls.push(call);
      if (call === "GET /me") return reply(200, user ? { mode: "hosted", user, projects: { [P]: ["defects.write"] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (call === "GET /projects") return reply(200, [PROJECT]);
      if (call.endsWith("/summary")) return reply(404, { error: "not-found" });
      if (call.endsWith("/live")) return reply(200, { active: null, queued: [] });
      const routed = route(call, init);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      return reply(200, { total: 0, items: [], environments: [] });
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = (page: ReactNode) =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>{page}</ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
const gallery = (query = "") => mount(<EvidencePage location={{ path: ["evidence"], query: new URLSearchParams(query) }} />);
const projectCalls = (calls: string[]) => calls.filter((call) => call.startsWith(`GET /projects/${P}/artifacts`));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  location.hash = "";
  localStorage.clear();
});

describe("gallery", () => {
  it("36/37/38/39/40: the address filters go to the query string; an invalid value is dropped", async () => {
    const calls = stub();
    gallery("kind=video&failed=1&environment=Staging&from=2026-11-01&to=2026-11-30");
    await screen.findByText(/No evidence matches/);
    const query = new URL(projectCalls(calls)[0]!.split(" ")[1]!, "http://localhost").searchParams;
    expect(Object.fromEntries(query)).toEqual({ kind: "video", failed: "1", environment: "Staging", from: "2026-11-01", to: "2026-11-30", limit: "50", offset: "0" });

    cleanup();
    const second = stub();
    gallery("kind=pdf&from=yesterday");
    await screen.findByText(/No evidence yet/);
    expect(Object.fromEntries(new URL(projectCalls(second)[0]!.split(" ")[1]!, "http://localhost").searchParams)).toEqual({ limit: "50", offset: "0" });
  });

  it("39: an environment named all can be chosen and is sent as its name", async () => {
    stub((call) => (call.includes("/artifacts?") ? { total: 0, items: [], environments: ["all", "Staging"] } : undefined));
    gallery();
    await userEvent.click(await screen.findByRole("button", { name: /Environment/ }));
    const options = within(await screen.findByRole("listbox")).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["All environments", "all", "Staging"]);
    await userEvent.click(options[1]!);
    expect(location.hash).toBe("#/evidence?environment=all");
  });

  it("37: the kind filter lists exactly the nine kinds and All kinds", async () => {
    stub();
    gallery();
    await userEvent.click(await screen.findByRole("button", { name: /Kind/ }));
    const labels = within(await screen.findByRole("listbox")).getAllByRole("option").map((option) => option.textContent);
    expect(labels).toEqual(["All kinds", "screenshot", "visual-diff", "video", "trace", "console-log", "network-log", "log", "error", "file"]);
  });

  it("filters live in the address: Failed only writes failed=1", async () => {
    stub();
    gallery();
    await userEvent.click(await screen.findByRole("checkbox", { name: "Failed only" }));
    expect(location.hash).toBe("#/evidence?failed=1");
  });

  it("41: both empty texts", async () => {
    stub();
    gallery();
    expect(await screen.findByText(/No evidence yet/)).toBeTruthy();
    cleanup();
    stub();
    gallery("failed=1");
    expect(await screen.findByText(/No evidence matches/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeTruthy();
  });

  it("40: the 400 range error shows at the To field and not as a page error", async () => {
    stub((call) => (call.includes("/artifacts?") ? reply(400, { error: "invalid", field: "range" }) : undefined));
    gallery("from=2026-11-30&to=2026-11-01");
    const to = await screen.findByLabelText("To");
    await waitFor(() => expect(to.getAttribute("aria-invalid")).toBe("true"));
    expect(screen.getByText(/with the end on or after the start/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("error and refused: a 403 says so and offers Retry", async () => {
    stub((call) => (call.includes("/artifacts?") ? reply(403, { error: "forbidden" }) : undefined));
    gallery();
    expect(await screen.findByText("Your role does not allow this.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("36: 50 per page; Load more asks for the next page and appends", async () => {
    const page = (from: number, count: number) => Array.from({ length: count }, (_, at) => listed("a" + (from + at), { kind: "log", type: "text/plain", name: `n${from + at}.log` }));
    const calls = stub((call) => {
      if (!call.includes("/artifacts?")) return undefined;
      return call.includes("offset=50") ? { total: 51, items: page(50, 1), environments: [] } : { total: 51, items: page(0, 50), environments: [] };
    });
    gallery();
    const more = await screen.findByRole("button", { name: "Load more (1 left)" });
    expect(screen.getAllByRole("listitem")).toHaveLength(50);
    await userEvent.click(more);
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(51));
    expect(projectCalls(calls).at(-1)).toContain("offset=50");
    expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
  });
});

describe("preview", () => {
  const items = [
    listed("a1", { sha256: "ab".repeat(32), caseKey: "TC-1", step: 2, defects: [{ id: "d1", key: "BUG-7", url: "https://tracker.example.com/BUG-7" }] }),
    listed("a2", { caseKey: null, step: null, name: "Second.png" }),
  ];
  const open = async () => {
    stub((call) => (call.includes("/artifacts?") ? { total: 2, items, environments: ["Staging"] } : undefined));
    gallery();
    return screen.findByRole("button", { name: /a1\.png/ });
  };

  it("43: the grid image and the preview share one alt text: case key, step, name", async () => {
    const card = await open();
    expect(within(card).getByRole("img").getAttribute("alt")).toBe("TC-1 step 2: a1.png");
    await userEvent.click(card);
    const dialog = await screen.findByRole("dialog", { name: "a1.png" });
    expect(within(dialog).getByRole("img", { name: "TC-1 step 2: a1.png" })).toBeTruthy();
  });

  it("43: Enter opens, arrows move to the neighbours, Esc closes and focus returns to the card", async () => {
    const card = await open();
    card.focus();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "a1.png" })).toBeTruthy();
    await userEvent.keyboard("{ArrowRight}");
    const second = await screen.findByRole("dialog", { name: "Second.png" });
    expect(within(second).getByRole("img", { name: "No case step whole test: Second.png" })).toBeTruthy();
    await userEvent.keyboard("{ArrowLeft}");
    expect(await screen.findByRole("dialog", { name: "a1.png" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(card));
  });

  it("SHA-256: the stored hash is shown as it is, and a missing one reads not recorded", async () => {
    const card = await open();
    await userEvent.click(card);
    const dialog = await screen.findByRole("dialog", { name: "a1.png" });
    expect(within(dialog).getByText("ab".repeat(32))).toBeTruthy();
    expect(dialog.textContent).toContain("SHA-256: " + "ab".repeat(32));
    expect(within(dialog).getByRole("link", { name: "BUG-7" }).getAttribute("href")).toBe("https://tracker.example.com/BUG-7");
    await userEvent.keyboard("{ArrowRight}");
    const second = await screen.findByRole("dialog", { name: "Second.png" });
    expect(second.textContent).toContain("SHA-256: not recorded");
    expect(second.textContent).toContain("No case");
    expect(second.textContent).toContain("Whole test");
  });

  it("the help text of the SHA-256 line is in the catalog", () => {
    expect(helpText("evidence.sha256").length).toBeGreaterThan(0);
  });
});

describe("case Evidence tab", () => {
  const steps = [
    { number: 1, action: "Open the page", expected: "", data: "" },
    { number: 2, action: "Sign in", expected: "", data: "" },
  ];

  it("34/35: a row per step, Whole test, no Extra step at total 0; opening a step loads step=N", async () => {
    const calls = stub((call) => {
      if (call.includes("step=extra")) return { total: 0, items: [] };
      if (call.includes("step=2")) return { total: 1, items: [listed("s2", { name: "step2.png" })] };
      return { total: 0, items: [] };
    });
    mount(<CaseEvidenceTab projectId={P} caseId="c1" steps={steps} />);
    const two = await screen.findByRole("button", { name: /Step 2: Sign in/ });
    expect(screen.getByRole("button", { name: "Whole test" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Extra step" })).toBeNull();
    expect(calls.some((call) => call.includes("step=2"))).toBe(false);
    await userEvent.click(two);
    expect(await screen.findByRole("button", { name: /step2\.png/ })).toBeTruthy();
    expect(calls.some((call) => call.includes("step=2"))).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Whole test" }));
    await waitFor(() => expect(calls.some((call) => call.includes("step=none"))).toBe(true));
    expect(await screen.findByText("No evidence for the whole test.")).toBeTruthy();
  });

  it("35: Extra step shows when a file carries a step the case does not have", async () => {
    stub((call) => (call.includes("step=extra") ? { total: 1, items: [listed("x9", { step: 9 })] } : { total: 0, items: [] }));
    mount(<CaseEvidenceTab projectId={P} caseId="c1" steps={steps} />);
    expect(await screen.findByRole("button", { name: "Extra step" })).toBeTruthy();
  });

  it("33: All evidence lists newest first with source, run link, cycle name, date and attempt, and an empty case says what to do", async () => {
    stub((call) =>
      call.includes("step=") ? { total: 0, items: [] } : { total: 2, items: [listed("r1", { attempt: 2 }), listed("m1", { source: "manual", runId: null, resultSeq: null, cycleId: "cy1", cycleName: "Sprint 4", attempt: null })] },
    );
    mount(<CaseEvidenceTab projectId={P} caseId="c1" steps={steps} />);
    const run = await screen.findByRole("link", { name: /^Run #/ });
    expect(run.getAttribute("href")).toBe("#/runs/" + RUN_ID);
    expect(screen.getByRole("link", { name: "Sprint 4" }).getAttribute("href")).toBe("#/manual/cy1");
    expect(screen.getByText("Attempt 2")).toBeTruthy();
    expect(screen.getByText("Test run")).toBeTruthy();
    expect(screen.getByText("Manual")).toBeTruthy();
    cleanup();
    stub();
    mount(<CaseEvidenceTab projectId={P} caseId="c1" steps={steps} />);
    expect(await screen.findByText(/No evidence yet for this case/)).toBeTruthy();
  });
});

describe("Download evidence", () => {
  it("44: the bundle link sits on failed test groups only", async () => {
    const run = (id: string, seq: number, resultStatus: RunArtifact["resultStatus"]): RunArtifact => ({ ...listed(id, { resultSeq: seq, resultStatus }), resultStatus });
    const evidence: RunArtifacts = { total: 2, items: [run("f1", 0, "failed"), run("p1", 1, "passed")], notStored: [], traceViewer: false };
    stub((call) => (call === `GET /runs/${RUN_ID}/artifacts?limit=500` ? evidence : undefined));
    mount(<Evidence runId={RUN_ID} status="failed" />);
    const links = await screen.findAllByRole("link", { name: /^Download evidence/ });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("aria-label")).toBe("Download evidence of TC-1");
    expect(links[0]!.textContent).toBe("Download evidence");
    expect(links[0]!.getAttribute("href")).toBe(bundleUrl(RUN_ID, 0));
    expect(links[0]!.hasAttribute("download")).toBe(true);
  });
});

describe("defect dialog", () => {
  const files = [
    listed("e1", { source: "manual", step: 1, name: "one.png" }),
    listed("e2", { source: "manual", step: 2, name: "two.png" }),
    listed("e3", { source: "manual", step: 2, name: "three.png" }),
    listed("e4", { source: "manual", step: null, name: "whole.png" }),
  ];
  const dialog = (value: { step: number | null }, handlers: { onCreated?: (key: string) => void; onAttachFailed?: (text: string) => void } = {}) =>
    render(
      <DefectDialog
        projectId={P}
        cycleId="cy1"
        value={{ caseId: "c1", caseKey: "TC-1", title: "T", description: "D", ...value }}
        onClose={() => {}}
        onCreated={handlers.onCreated ?? (() => {})}
        onAttachFailed={handlers.onAttachFailed ?? (() => {})}
      />,
    );
  const route = (attach: (body: unknown) => unknown = () => ({ items: [] }), items: ListedArtifact[] = files) => (call: string, init?: RequestInit) => {
    if (call === "GET /cycles/cy1/items/c1/artifacts") return { items };
    if (call === `POST /projects/${P}/defects/create`) return { id: "d1", key: "BUG-1", url: null, title: "T", caseKey: "TC-1", runId: null };
    if (call === "POST /defects/d1/artifacts") return attach(JSON.parse(String(init?.body)));
    return undefined;
  };

  it("49: the files of the failed step start ticked and can be unticked; only the ticked ones attach", async () => {
    const calls = stub(route());
    dialog({ step: 2 });
    const two = await screen.findByRole("checkbox", { name: /two\.png/ });
    expect((two as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /three\.png/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /one\.png/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: /whole\.png/ }) as HTMLInputElement).checked).toBe(false);
    await userEvent.click(two);
    await userEvent.click(screen.getByRole("button", { name: "Create defect" }));
    await waitFor(() => expect(calls).toContain("POST /defects/d1/artifacts"));
    const attach = vi.mocked(fetch).mock.calls.find(([url, init]) => String(url).endsWith("/defects/d1/artifacts") && init?.method === "POST")!;
    expect(JSON.parse(String(attach[1]!.body))).toEqual({ artifactIds: ["e3"] });
  });

  it("49: a case without steps preselects the files of the whole case", async () => {
    stub(route());
    dialog({ step: null });
    expect(((await screen.findByRole("checkbox", { name: /whole\.png/ })) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /two\.png/ }) as HTMLInputElement).checked).toBe(false);
  });

  it("50: at most 20 are ticked; the rest are disabled with the reason", async () => {
    const many = Array.from({ length: 22 }, (_, at) => listed("m" + at, { source: "manual", step: null, name: `f${at}.png` }));
    stub(route(undefined, many));
    dialog({ step: null });
    await screen.findByRole("checkbox", { name: /f0\.png/ });
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.filter((box) => box.checked)).toHaveLength(20);
    expect(boxes.filter((box) => box.disabled)).toHaveLength(2);
    expect(screen.getByText(/20 of 20 selected/)).toBeTruthy();
    await userEvent.click(boxes[0]!);
    expect(boxes[20]!.disabled).toBe(false);
  });

  it("an attach error keeps the defect: onCreated runs first and the message names the defect", async () => {
    const order: string[] = [];
    stub(route(() => reply(400, { error: "too-many-attachments", field: "artifactIds" })));
    dialog(
      { step: 2 },
      { onCreated: (key) => order.push("created " + key), onAttachFailed: (text) => order.push(text) },
    );
    await userEvent.click(await screen.findByRole("button", { name: "Create defect" }));
    await waitFor(() => expect(order).toHaveLength(2));
    expect(order[0]).toBe("created BUG-1");
    expect(order[1]).toBe("Defect BUG-1 created; evidence not attached: A defect holds at most 20 files of evidence. Untick some, then try again.");
  });

  it("no files ticked: nothing is attached", async () => {
    const calls = stub(route(undefined, []));
    dialog({ step: 1 });
    expect(await screen.findByText("This case has no evidence to attach.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Create defect" }));
    await waitFor(() => expect(calls).toContain(`POST /projects/${P}/defects/create`));
    expect(calls).not.toContain("POST /defects/d1/artifacts");
  });
});

describe("nav item", () => {
  const sidebar = async () => within(await screen.findByRole("navigation", { name: "Primary" }));

  it("an external account does not see Evidence; an internal one and a local one do", async () => {
    location.hash = "#/overview";
    stub(undefined, account("external"));
    render(<App />);
    expect((await sidebar()).getByRole("link", { name: "Run history" })).toBeTruthy();
    expect((await sidebar()).queryByRole("link", { name: "Evidence" })).toBeNull();
    cleanup();

    stub(undefined, account("internal"));
    render(<App />);
    expect((await sidebar()).getByRole("link", { name: "Evidence" }).getAttribute("href")).toBe("#/evidence");
    cleanup();

    stub();
    render(<App />);
    expect((await sidebar()).getByRole("link", { name: "Evidence" })).toBeTruthy();
  });

  it("#/evidence opens the gallery with its breadcrumb", async () => {
    location.hash = "#/evidence";
    stub();
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Evidence" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("Insights›Evidence");
  });
});
