import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job } from "../api-agent";
import { JobPage } from "./job";

const JOB_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PATCH = "diff --git a/tests/ai.test.mjs b/tests/ai.test.mjs\nnew file mode 100644\n--- /dev/null\n+++ b/tests/ai.test.mjs\n@@ -0,0 +1 @@\n+it(\"AI01\", () => {});\n";

const reply = (status: number, body?: unknown) =>
  body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const job = (status: Job["status"]): Job => ({
  id: JOB_ID,
  projectId: PROJECT_ID,
  scenario: "automate-cases",
  title: "Automate AI01",
  status,
  provider: "script-write",
  agent: "script",
  model: "",
  input: {},
  output: { summary: "Added AI01.", files: [{ path: "tests/ai.test.mjs", added: 1, removed: 0 }] },
  errorCode: null,
  branch: "test/ai-automate-ai01-1",
  baseBranch: "main",
  verifyRunId: null,
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  mergeRequestUrl: null,
  costUsd: 0,
  createdAt: "2026-01-01T00:00:00Z",
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/** Answers the job page's calls; `GET /jobs/:id` and `POST /jobs/:id/push` come from the test. */
function stubServer(answers: { job: () => Promise<Response> | Response; push: () => Promise<Response> | Response }) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const call = (init?.method ?? "GET") + " " + url.replace("/api/v1", "");
    if (call === `GET /jobs/${JOB_ID}`) return answers.job();
    if (call === `POST /jobs/${JOB_ID}/push`) return answers.push();
    if (call === `GET /jobs/${JOB_ID}/diff`) return reply(200, { files: [{ path: "tests/ai.test.mjs", added: 1, removed: 0 }], patch: PATCH, truncated: false });
    if (call === `GET /projects/${PROJECT_ID}/jobs`) return reply(200, []);
    return reply(404, { error: "not-found" });
  });
  vi.stubGlobal("fetch", fetch);
  const count = (suffix: string, method: string) => fetch.mock.calls.filter(([url, init]) => String(url).endsWith(suffix) && (init?.method ?? "GET") === method).length;
  return { fetch, pushes: () => count("/push", "POST"), jobReads: () => count(`/jobs/${JOB_ID}`, "GET") };
}

// A full gate runs every package's tests at once; the default 1 s find and 5 s test limits are the idle-machine times.
const SLOW = { timeout: 15_000 };
const stepOf = (name: string) => within(screen.getByText(name, { selector: "b" }).closest("li")!);
const pressPush = async () => {
  // fireEvent, not userEvent: a pointer click leaves React Aria's 80 ms fallback click timer, which fires after the button is enabled again on a busy machine.
  const push = await screen.findByRole("button", { name: "Push" }, SLOW);
  // The page's mount effects (`setPushing(false)`) must have run: a click that lands before them is undone by them.
  await act(async () => {});
  fireEvent.click(push);
  return screen.findByRole("button", { name: "Pushing…" }, SLOW) as Promise<HTMLButtonElement>;
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Job page Push pending state (TB-029)", { timeout: 30_000 }, () => {
  it("AC1: while the push runs the button is disabled, reads Pushing… and has aria-busy true", async () => {
    const push = deferred<Response>();
    stubServer({ job: () => reply(200, job("committed")), push: () => push.promise });
    render(<JobPage jobId={JOB_ID} />);
    const pending = await pressPush();
    expect(pending.disabled).toBe(true);
    expect(pending.getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByRole("button", { name: "Push" })).toBeNull();
    push.resolve(reply(200, job("pushed")));
  });

  it("AC2: a second click or key press while the push runs sends no second request", async () => {
    const push = deferred<Response>();
    const server = stubServer({ job: () => reply(200, job("committed")), push: () => push.promise });
    render(<JobPage jobId={JOB_ID} />);
    const pending = await pressPush();
    await waitFor(() => expect(server.pushes()).toBe(1));
    fireEvent.click(pending);
    for (const key of ["Enter", " "]) {
      pending.focus();
      fireEvent.keyDown(pending, { key });
      fireEvent.keyUp(pending, { key });
    }
    await act(async () => {});
    expect(server.pushes()).toBe(1);
    push.resolve(reply(200, job("pushed")));
    await act(async () => {});
    expect(server.pushes()).toBe(1);
  });

  it("AC3: after the push answered but before the refreshed job arrives the button stays Pushing… and disabled", async () => {
    const push = deferred<Response>();
    const refreshed = deferred<Response>();
    let reads = 0;
    const server = stubServer({ job: () => (++reads === 1 ? reply(200, job("committed")) : refreshed.promise), push: () => push.promise });
    render(<JobPage jobId={JOB_ID} />);
    await pressPush();
    push.resolve(reply(200, job("pushed")));
    // The page asked for the job again, and that answer is held.
    await waitFor(() => expect(server.jobReads()).toBe(2));
    await act(async () => {});
    const pending = screen.getByRole("button", { name: "Pushing…" }) as HTMLButtonElement;
    expect(pending.disabled).toBe(true);
    expect(pending.getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByRole("button", { name: "Push" })).toBeNull();
    refreshed.resolve(reply(200, job("pushed")));
    await waitFor(() => expect(stepOf("Push").getByText("Done")).toBeTruthy());
    expect(server.pushes()).toBe(1);
  });

  it("AC4: once the job shows pushed, the Push step shows Done and no Push button", async () => {
    const push = deferred<Response>();
    let reads = 0;
    stubServer({ job: () => reply(200, job(++reads === 1 ? "committed" : "pushed")), push: () => push.promise });
    render(<JobPage jobId={JOB_ID} />);
    await pressPush();
    push.resolve(reply(200, job("pushed")));
    expect(await stepOf("Push").findByText("Done")).toBeTruthy();
    expect(stepOf("Push").queryByRole("button")).toBeNull();
    expect(screen.queryByRole("button", { name: "Push" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pushing…" })).toBeNull();
  });

  it("AC5: once the job shows pushed, the Review step shows the Open merge request button", async () => {
    const push = deferred<Response>();
    let reads = 0;
    stubServer({ job: () => reply(200, job(++reads === 1 ? "committed" : "pushed")), push: () => push.promise });
    render(<JobPage jobId={JOB_ID} />);
    await pressPush();
    expect(stepOf("Review").queryByRole("button", { name: "Open merge request" })).toBeNull();
    push.resolve(reply(200, job("pushed")));
    expect(await stepOf("Review").findByRole("button", { name: "Open merge request" })).toBeTruthy();
  });

  it("AC6: a refused push shows the usual error and brings the Push button back enabled and not busy", async () => {
    const push = deferred<Response>();
    const server = stubServer({ job: () => reply(200, job("committed")), push: () => push.promise });
    render(<JobPage jobId={JOB_ID} />);
    await pressPush();
    push.resolve(reply(400, { error: "branch-not-allowed", field: "branch" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Agents only push their own branches under the repository's agent prefix.");
    const again = (await screen.findByRole("button", { name: "Push" }, SLOW)) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    expect(again.getAttribute("aria-busy")).not.toBe("true");
    expect(screen.queryByRole("button", { name: "Pushing…" })).toBeNull();
    expect(server.pushes()).toBe(1);
  });
});
