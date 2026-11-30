import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunArtifact, RunArtifacts } from "../api";
import type { ListedArtifact } from "../api-evidence";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { EvidencePage } from "./evidence";
import { Evidence, VisualDiffs } from "./run-evidence";

// TB-059c, web: side by side and slider, "not produced", "Sizes differ", baseline lines, accept with zip, the Review filter.

const P = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "RUN-20261001T090000Z-AAAAAAA1";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const PATH = "tests/home.spec.ts-snapshots/home.png";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const zip = () => new Response("zip", { status: 200, headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="baselines-${RUN_ID}.zip"` } });

const artifact = (id: string, extra: Partial<RunArtifact> = {}): RunArtifact => ({
  id, projectId: P, source: "run", kind: "visual-diff", runId: RUN_ID, resultSeq: 0, cycleId: null, caseId: null, caseKey: "TC-1", caseVersion: null, step: null, testTitle: "Home looks right",
  attempt: 1, environment: null, appVersion: null, testCommit: null, group: "home", variant: null, name: id + ".png", type: "image/png", size: 2048, createdAt: "2026-10-01T09:01:00Z",
  createdBy: null, sha256: SHA, baselinePath: PATH, baselineAccepted: null, resultStatus: "failed", ...extra,
});
const group = (extra: Partial<RunArtifact> = {}) => [
  artifact("e1", { variant: "expected", ...extra }),
  artifact("a1", { variant: "actual", ...extra }),
  artifact("d1", { variant: "diff", ...extra }),
];
const list = (items: RunArtifact[]): RunArtifacts => ({ total: items.length, items, notStored: [], traceViewer: false });

type Route = (call: string, init?: RequestInit) => unknown;
/** Local when `permissions` is null, else hosted with those project permissions. Calls are recorded as "METHOD path?query". */
function stub(evidence: () => RunArtifacts, permissions: string[] | null = null, route: Route = () => undefined) {
  const calls: Array<{ call: string; body?: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const call = (init?.method ?? "GET") + " " + parsed.pathname.replace("/api/v1", "") + parsed.search;
      calls.push({ call, body: init?.body as string | undefined });
      const routed = route(call, init);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      if (call === "GET /me") return reply(200, permissions ? { mode: "hosted", user: USER, projects: { [P]: permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (call === "GET /projects") return reply(200, [PROJECT]);
      if (call === `GET /runs/${RUN_ID}/artifacts?limit=500`) return reply(200, evidence());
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
const evidenceTab = () => mount(<Evidence runId={RUN_ID} status="failed" />);
const loaded = (image: HTMLElement, width: number, height: number) => {
  Object.defineProperty(image, "naturalWidth", { value: width, configurable: true });
  Object.defineProperty(image, "naturalHeight", { value: height, configurable: true });
  fireEvent.load(image);
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  location.hash = "";
  localStorage.clear();
});

describe("viewer modes", () => {
  it("54: side by side is the default, in the order expected, actual, diff, with a text alternative each", async () => {
    stub(() => list(group()));
    evidenceTab();
    const images = await screen.findAllByRole("img");
    expect(images.map((image) => image.getAttribute("alt"))).toEqual(["Expected image of Home looks right", "Actual image of Home looks right", "Diff image of Home looks right"]);
    expect(images.map((image) => image.getAttribute("src"))).toEqual(["/api/v1/artifacts/e1", "/api/v1/artifacts/a1", "/api/v1/artifacts/d1"]);
    expect(screen.getAllByRole("figure").map((figure) => within(figure).getByText(/^(Expected|Actual|Diff)$/).textContent)).toEqual(["Expected", "Actual", "Diff"]);
    expect((screen.getByRole("radio", { name: "Side by side" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("54: the arrow keys move between the modes; the slider is a focusable range input", async () => {
    stub(() => list(group()));
    evidenceTab();
    const side = await screen.findByRole("radio", { name: "Side by side" });
    expect(screen.getByRole("radiogroup", { name: "View, Home looks right, attempt 1" })).toBeTruthy();
    side.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect((screen.getByRole("radio", { name: "Slider" }) as HTMLInputElement).checked).toBe(true);
    const slider = screen.getByRole("slider", { name: "Compare expected and actual, Home looks right, attempt 1" }) as HTMLInputElement;
    expect(slider.getAttribute("aria-valuetext")).toBe("50% expected, 50% actual");
    expect(screen.getByAltText("Expected image of Home looks right")).toBeTruthy();
    expect(screen.getByAltText("Actual image of Home looks right")).toBeTruthy();
    // Arrow, PageUp/PageDown, Home and End are the native behaviour of a range input; jsdom does not replay them, so change the value.
    expect(slider.type).toBe("range");
    slider.focus();
    expect(document.activeElement).toBe(slider);
    fireEvent.change(slider, { target: { value: "80" } });
    expect(slider.getAttribute("aria-valuetext")).toBe("80% expected, 20% actual");
    fireEvent.change(slider, { target: { value: "0" } });
    expect(slider.getAttribute("aria-valuetext")).toBe("0% expected, 100% actual");
  });

  it("55: a variant that was not produced reads 'not produced' and the others still show; the slider is not offered without both", async () => {
    stub(() => list([artifact("e1", { variant: "expected" }), artifact("a1", { variant: "actual" })]));
    evidenceTab();
    await screen.findByAltText("Expected image of Home looks right");
    expect(screen.getAllByText("not produced")).toHaveLength(1);
    expect(within(screen.getByText("not produced").closest("figure")!).getByText("Diff")).toBeTruthy();
    cleanup();

    stub(() => list([artifact("a1", { variant: "actual" })]));
    evidenceTab();
    await screen.findByAltText("Actual image of Home looks right");
    expect(screen.getAllByText("not produced")).toHaveLength(2);
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("56: different sizes say 'Sizes differ: WxH and WxH' in both modes, in a polite live region; equal sizes say nothing", async () => {
    stub(() => list(group()));
    evidenceTab();
    loaded(await screen.findByAltText("Expected image of Home looks right"), 1280, 720);
    expect(screen.queryByText(/Sizes differ/)).toBeNull();
    loaded(screen.getByAltText("Actual image of Home looks right"), 1280, 800);
    const note = await screen.findByText("Sizes differ: 1280x720 and 1280x800");
    expect(note.closest("[aria-live=polite]")).toBeTruthy();
    await userEvent.click(screen.getByRole("radio", { name: "Slider" }));
    expect(screen.getByText("Sizes differ: 1280x720 and 1280x800")).toBeTruthy();
    loaded(screen.getByAltText("Actual image of Home looks right"), 1280, 720);
    await waitFor(() => expect(screen.queryByText(/Sizes differ/)).toBeNull());
  });

  it("57: the detail names the baseline path and the commit, or says they are not recorded", async () => {
    stub(() => list(group({ testCommit: "abc1234def" })));
    evidenceTab();
    expect(await screen.findByText(`Baseline: ${PATH}`)).toBeTruthy();
    expect(screen.getByText("Commit: abc1234def")).toBeTruthy();
    cleanup();

    stub(() => list(group({ baselinePath: null, testCommit: null })));
    evidenceTab();
    expect(await screen.findByText("Baseline path not recorded")).toBeTruthy();
    expect(screen.getByText("Commit not recorded")).toBeTruthy();
  });

  it("two attempts of one test are two groups, so each accept names its own image", async () => {
    stub(() => list([...group({ attempt: 1 }), ...group({ attempt: 2 }).map((item) => ({ ...item, id: item.id + "-2" }))]));
    evidenceTab();
    await screen.findAllByRole("radiogroup");
    expect(screen.getAllByRole("radiogroup")).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Accept as new baseline" })).toHaveLength(2);
    // Attempts share a title, so names and alternatives carry the attempt; a single attempt keeps the plain alt (see 54).
    expect(screen.getByRole("radiogroup", { name: "View, Home looks right, attempt 2" })).toBeTruthy();
    expect(screen.getByAltText("Actual image of Home looks right, attempt 1")).toBeTruthy();
    expect(screen.getByAltText("Actual image of Home looks right, attempt 2")).toBeTruthy();
    await userEvent.click(within(screen.getByRole("radiogroup", { name: "View, Home looks right, attempt 2" })).getByRole("radio", { name: "Slider" }));
    expect(screen.getByRole("slider", { name: "Compare expected and actual, Home looks right, attempt 2" })).toBeTruthy();
  });
});

describe("Accept as new baseline", () => {
  const download = () => vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  const urls = () => {
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:zip"), revokeObjectURL: vi.fn() });
  };

  it("58/59/61: confirm names the path and says the result stays failed; the zip downloads, the list reloads and the accepted line shows", async () => {
    urls();
    const click = download();
    let accepted = false;
    const calls = stub(
      () => list(group().map((item) => (accepted && item.variant === "actual" ? { ...item, baselineAccepted: { at: "2026-10-02T10:00:00Z", by: "Lee" } } : item))),
      null,
      (call) => {
        if (call === `POST /runs/${RUN_ID}/baselines`) {
          accepted = true;
          return zip();
        }
      },
    );
    evidenceTab();
    await userEvent.click(await screen.findByRole("button", { name: "Accept as new baseline" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(PATH)).toBeTruthy();
    expect(within(dialog).getByText("The test result stays failed. Unpack the zip at your repository root and commit it.")).toBeTruthy();
    expect(within(dialog).getByText(/until then the failure counts \(quarantine or a gate override can excuse it\)/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Accept and download zip" }));
    expect(await screen.findByText("Downloaded: unpack it at your repository root, then commit")).toBeTruthy();
    const post = calls.find((entry) => entry.call.startsWith("POST"))!;
    expect(post.call).toBe(`POST /runs/${RUN_ID}/baselines`);
    expect(JSON.parse(post.body!)).toEqual({ artifactIds: ["a1"] });
    expect(click).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/^Accepted by Lee on /)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    // An accepted group keeps a button: the same call, no second confirm.
    await userEvent.click(screen.getByRole("button", { name: "Download accepted baseline" }));
    await waitFor(() => expect(calls.filter((entry) => entry.call.startsWith("POST"))).toHaveLength(2));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("after a download the button reads 'Download accepted baseline' even when the reload does not bring the acceptance", async () => {
    urls();
    download();
    const calls = stub(() => list(group()), null, (call) => (call.startsWith("POST") ? zip() : undefined));
    evidenceTab();
    await userEvent.click(await screen.findByRole("button", { name: "Accept as new baseline" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Accept and download zip" }));
    await userEvent.click(await screen.findByRole("button", { name: "Download accepted baseline" }));
    await waitFor(() => expect(calls.filter((entry) => entry.call.startsWith("POST"))).toHaveLength(2));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an ended session sends the app to sign-in, as request() does", async () => {
    urls();
    download();
    const events = vi.fn();
    addEventListener("test-bench:auth", events);
    stub(() => list(group()), null, (call) => (call.startsWith("POST") ? reply(401, { error: "login-required" }) : undefined));
    evidenceTab();
    await userEvent.click(await screen.findByRole("button", { name: "Accept as new baseline" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Accept and download zip" }));
    await waitFor(() => expect(events).toHaveBeenCalled());
    removeEventListener("test-bench:auth", events);
  });

  it("a tester without a name reads 'Accepted on <date>'", async () => {
    stub(() => list(group({ baselineAccepted: { at: "2026-10-02T10:00:00Z", by: "" } })));
    evidenceTab();
    expect(await screen.findByText(/^Accepted on /)).toBeTruthy();
  });

  it("62: hosted, the button shows only with suites.manage; locally it always shows", async () => {
    stub(() => list(group()), ["runs.start"]);
    evidenceTab();
    await screen.findByText(`Baseline: ${PATH}`);
    expect(screen.queryByRole("button", { name: "Accept as new baseline" })).toBeNull();
    cleanup();

    stub(() => list(group()), ["suites.manage"]);
    evidenceTab();
    expect(await screen.findByRole("button", { name: "Accept as new baseline" })).toBeTruthy();
  });

  it("no button for a flaky result", async () => {
    stub(() => list(group({ resultStatus: "flaky" })));
    evidenceTab();
    await screen.findByText(`Baseline: ${PATH}`);
    expect(screen.queryByRole("button", { name: /baseline/i })).toBeNull();
  });

  it("no button where VisualDiffs gets no accept prop (the Errors tab), but the detail lines show", async () => {
    stub(() => list([]));
    mount(<VisualDiffs items={group()} />);
    expect(await screen.findByText(`Baseline: ${PATH}`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /baseline/i })).toBeNull();
  });

  it("a failed group without a path has no button and says why", async () => {
    stub(() => list(group({ baselinePath: null })));
    evidenceTab();
    expect(await screen.findByText("Baseline path not recorded: accept is not available for this run")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept as new baseline" })).toBeNull();
  });

  it("a refused accept shows a plain sentence and leaves the dialog open for another try", async () => {
    urls();
    download();
    const calls = stub(() => list(group()), null, (call) => (call.startsWith("POST") ? reply(409, { error: "baseline-changed", field: "artifactIds" }) : undefined));
    evidenceTab();
    await userEvent.click(await screen.findByRole("button", { name: "Accept as new baseline" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Accept and download zip" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A newer image for this baseline was already accepted. Review that one instead.");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(calls.filter((entry) => entry.call.startsWith("POST"))).toHaveLength(1);
  });

  it.each([
    ["result-not-failed", "This test did not fail, so its image is not a new baseline."],
    ["baseline-path-invalid", "The baseline path of this image is not recorded or is not a Playwright snapshot path, so it cannot be accepted."],
    ["image-changed", "This image changed since the run was registered. Run the test again and review the new image."],
  ])("the code %s reads as a sentence", async (code, sentence) => {
    urls();
    download();
    stub(() => list(group({ baselineAccepted: { at: "2026-10-02T10:00:00Z", by: "Lee" } })), null, (call) => (call.startsWith("POST") ? reply(code === "image-changed" ? 409 : 400, { error: code }) : undefined));
    evidenceTab();
    await userEvent.click(await screen.findByRole("button", { name: "Download accepted baseline" }));
    expect((await screen.findByRole("alert")).textContent).toBe(sentence);
  });
});

describe("gallery Review filter", () => {
  const listed = (item: RunArtifact): ListedArtifact => ({ ...item, failed: true, cycleName: null, defects: [] });
  const gallery = (query = "") => mount(<EvidencePage location={{ path: ["evidence"], query: new URLSearchParams(query) }} />);
  const galleryCalls = (calls: Array<{ call: string }>) => calls.map((entry) => entry.call).filter((call) => call.startsWith(`GET /projects/${P}/artifacts`));

  it("the filter goes to the query string; an unknown value is dropped", async () => {
    const calls = stub(() => list([]));
    gallery("review=pending");
    await screen.findByText(/No evidence matches/);
    expect(Object.fromEntries(new URL(galleryCalls(calls)[0]!.split(" ")[1]!, "http://localhost").searchParams)).toEqual({ review: "pending", limit: "50", offset: "0" });
    cleanup();

    const second = stub(() => list([]));
    gallery("review=everything");
    await screen.findByText(/No evidence yet/);
    expect(Object.fromEntries(new URL(galleryCalls(second)[0]!.split(" ")[1]!, "http://localhost").searchParams)).toEqual({ limit: "50", offset: "0" });
  });

  it("offers Any, To review and Accepted", async () => {
    stub(() => list([]));
    gallery();
    await userEvent.click(await screen.findByRole("button", { name: /^Any/ }));
    expect(within(await screen.findByRole("listbox")).getAllByRole("option").map((option) => option.textContent)).toEqual(["Any", "To review", "Accepted"]);
  });

  it("review cards show the baseline path, who accepted, and a link to the run's Evidence tab", async () => {
    const items = [
      listed(artifact("a1", { variant: "actual" })),
      listed(artifact("a2", { variant: "actual", name: "b.png", baselinePath: "tests/b.spec.ts-snapshots/b.png", baselineAccepted: { at: "2026-10-02T10:00:00Z", by: "Lee" } })),
    ];
    stub(() => list([]), null, (call) => (call.startsWith(`GET /projects/${P}/artifacts`) ? { total: 2, items, environments: [] } : undefined));
    gallery("review=accepted");
    expect(await screen.findByText(`Baseline: ${PATH}`)).toBeTruthy();
    expect(screen.getByText("Baseline: tests/b.spec.ts-snapshots/b.png")).toBeTruthy();
    expect(screen.getByText(/^Accepted by Lee on /)).toBeTruthy();
    const links = screen.getAllByRole("link", { name: /^Review in run/ });
    expect(links).toHaveLength(2);
    expect(links[0]!.getAttribute("href")).toBe(`#/runs/${RUN_ID}?tab=evidence`);
  });

  it("without the filter the cards carry no review lines", async () => {
    const items = [listed(artifact("a1", { variant: "actual" }))];
    stub(() => list([]), null, (call) => (call.startsWith(`GET /projects/${P}/artifacts`) ? { total: 1, items, environments: [] } : undefined));
    gallery();
    await screen.findByRole("list", { name: "Evidence" });
    expect(screen.queryByText(/^Baseline:/)).toBeNull();
    expect(screen.queryByRole("link", { name: /Review in run/ })).toBeNull();
  });
});
