import assert from "node:assert/strict";
import { request } from "node:http";
import { test, type TestContext } from "node:test";
import type { Page } from "playwright-core";
import { ACTIONS, probeBrowserTool, REFUSED, startBrowserTool, type ToolLogLine } from "./browser-tool.ts";
import { type AgentBrowser, type BlockLine, proxyLines } from "./sign-in.ts";

// TB-054b b-1: the browser tool's refusals, log lines and returned text, against a fake page (no browser).

const APP = "http://app.test:8080";
const SECRET = "s3cret-VALUE-1234";
const CANARY = "canary-7f3a9d";
const redact = (text: string) => text.split(SECRET).join("[secret]");

/** A page that records what the tool did to it; `fail` is thrown by every locator action. */
function fakePage(o: { url?: string; snapshot?: string; fail?: Error; here?: boolean; slow?: number; blocked?: boolean; gotoErrors?: string[]; lands?: string } = {}) {
  const calls: string[] = [];
  let url = o.url ?? "about:blank";
  const act = (name: string) => async () => {
    calls.push(`${name} start`);
    if (o.slow) await new Promise((resolve) => setTimeout(resolve, o.slow));
    calls.push(`${name} end`);
    if (o.fail) throw o.fail;
  };
  const page = {
    url: () => url,
    goto: async (to: string) => {
      calls.push("goto");
      const error = o.gotoErrors?.shift();
      if (error) throw new Error(error);
      url = to;
    },
    // The interrupted navigation lands by itself when `lands` says so; otherwise the wait times out.
    waitForURL: async (match: (at: URL) => boolean) => {
      calls.push("settle");
      if (!o.lands) throw new Error("timeout");
      url = o.lands;
      if (!match(new URL(url))) throw new Error("timeout");
    },
    goBack: async () => void calls.push("back"),
    locator: () => ({
      click: act("click"),
      fill: act("fill"),
      press: act("press"),
      selectOption: act("select"),
      check: act("check"),
      hover: act("hover"),
      ariaSnapshot: async () => o.snapshot ?? "",
    }),
  };
  const browser: AgentBrowser = {
    page: page as unknown as Page,
    allowedHere: () => o.here ?? true,
    blocked: () => o.blocked ?? false,
    resetBlocked: () => void calls.push("reset"),
    stateValues: [],
    onLost: () => undefined,
    end: async () => ({ closed: true, removed: true }),
  };
  return { browser, calls };
}

async function bench(t: TestContext, page = fakePage(), guard?: () => string | null, open?: () => Promise<AgentBrowser>) {
  const log: ToolLogLine[] = [];
  let opened = 0;
  const tool = await startBrowserTool({
    allowedOrigins: [APP],
    browser: async () => (opened++, open ? open() : page.browser),
    log: (line) => void log.push(line),
    redact,
    guard,
  });
  t.after(() => tool.close());
  tool.ready();
  let id = 0;
  const call = (args: Record<string, unknown>, name = "browser") =>
    new Promise<{ text: string; isError: boolean }>((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } });
      const sent = request(tool.url, { method: "POST", headers: { authorization: `Bearer ${tool.token}`, "content-type": "application/json" } }, (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () => {
          const { result } = JSON.parse(text) as { result: { content: Array<{ text: string }>; isError: boolean } };
          resolve({ text: result.content[0]!.text, isError: result.isError });
        });
      });
      sent.on("error", reject);
      sent.end(body);
    });
  return { tool, log, call, calls: page.calls, opened: () => opened };
}

test("navigate refuses a URL that is not http(s), or off the list, before the browser is opened, with one line each", async (t) => {
  const b = await bench(t);
  const port = new URL(b.tool.url).port;
  const table: Array<[string, "scheme-refused" | "origin-refused"]> = [
    ["file:///etc/passwd", "scheme-refused"],
    ["javascript:alert(1)", "scheme-refused"],
    ["data:text/html,hi", "scheme-refused"],
    ["about:blank", "scheme-refused"],
    ["ftp://app.test:8080/", "scheme-refused"],
    ["ws://app.test:8080/", "scheme-refused"],
    ["not a url", "scheme-refused"],
    ["", "scheme-refused"],
    ["http://other.test:8080/", "origin-refused"],
    ["https://app.test:8080/", "origin-refused"],
    ["http://app.test:8081/", "origin-refused"],
    [`http://127.0.0.1:${port}/mcp`, "origin-refused"],
    [`http://${SECRET}@evil.test/?q=${CANARY}`, "origin-refused"],
  ];
  for (const [url, code] of table) {
    const answer = await b.call({ action: "navigate", url });
    assert.equal(answer.isError, true, url);
    assert.match(answer.text, /^refused: /, url);
    assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: "navigate", code }, url);
  }
  assert.equal(b.log.length, table.length);
  assert.equal(b.opened(), 0, "no refused navigate opens the browser");
  const allowed = await b.call({ action: "navigate", url: `${APP}/home?q=1` });
  assert.deepEqual(allowed, { text: "at /home?q=1", isError: false });
  assert.deepEqual(b.calls, ["reset", "goto"], "the block latch is reset before the goto");
  assert.equal(b.log.length, table.length, "an allowed navigate logs nothing");
});

test("every refused and unknown action is refused with one line naming it, or `unknown`; only listed actions reach the page", async (t) => {
  const b = await bench(t);
  for (const name of REFUSED) {
    const answer = await b.call({ action: name });
    assert.equal(answer.isError, true, name);
    assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: name, code: "action-refused" });
  }
  assert.ok(REFUSED.includes("screenshot") && !ACTIONS.includes("screenshot"), "no screenshot: an image cannot be redacted");
  for (const name of ["constructor", "__proto__", "toString", CANARY, "", 42]) {
    await b.call({ action: name });
    assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: "unknown", code: "action-refused" }, String(name));
  }
  await b.call({ action: "navigate" }, "other-tool");
  assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: "unknown", code: "action-refused" });
  assert.equal(b.opened(), 0);
  assert.equal(b.log.length, REFUSED.length + 7);
});

test("acting on the page needs allowedHere(): click, fill, press, select, check and hover answer page-off-origin", async (t) => {
  const b = await bench(t, fakePage({ url: `${APP}/x`, here: false }));
  for (const action of ["click", "fill", "press", "select", "check", "hover"]) {
    const answer = await b.call({ action, selector: "#a", text: "x" });
    assert.equal(answer.isError, true);
    assert.deepEqual(b.log.at(-1), { event: "tool-refused", action, code: "page-off-origin" });
  }
  assert.deepEqual(b.calls, [], "the page was not touched");
  assert.deepEqual(await b.call({ action: "url" }), { text: "/x", isError: false }, "reading where the page is needs no gate");
});

test("log lines carry no selector, typed text, URL path or query, and a guard code refuses the call", async (t) => {
  let changed: string | null = null;
  const b = await bench(t, fakePage({ url: `${APP}/x`, here: false }), () => changed);
  await b.call({ action: "fill", selector: `#${CANARY}`, text: CANARY });
  await b.call({ action: "navigate", url: `http://evil.test/${CANARY}?k=${CANARY}` });
  await b.call({ action: "navigate", url: `file:///${CANARY}` });
  await b.call({ action: CANARY, selector: CANARY });
  changed = "environment-changed";
  const answer = await b.call({ action: "url" });
  assert.deepEqual(answer, { text: "refused: environment-changed", isError: true });
  assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: "url", code: "environment-changed" });
  assert.equal(b.log.length, 5);
  assert.ok(!JSON.stringify(b.log).includes(CANARY), JSON.stringify(b.log));
  assert.ok(!JSON.stringify(b.log).includes("evil"), "no origin of a refused navigate either");
});

test("returned text is redacted: the snapshot before it is cut, the URL as path and query, an error as its first line only", async (t) => {
  // The value straddles the 20,000-character cut: cutting first would leave its first characters in the text.
  const snapshot = "x".repeat(19_995) + SECRET + " tail";
  const error = new Error(`locator.click: Timeout 10000ms exceeded near ${SECRET}\nCall log:\n  - waiting for ${CANARY}`);
  const b = await bench(t, fakePage({ url: `${APP}/home?token=${SECRET}`, snapshot, fail: error }));
  const shot = await b.call({ action: "snapshot" });
  assert.ok(!shot.text.includes(SECRET.slice(0, 4)), "no part of the value is left");
  assert.equal(shot.text, ("x".repeat(19_995) + "[secret] tail").slice(0, 20_000));
  assert.deepEqual(await b.call({ action: "url" }), { text: "/home?token=[secret]", isError: false }, "path and query only, redacted");
  const failed = await b.call({ action: "click", selector: "#go" });
  assert.equal(failed.isError, true);
  assert.equal(failed.text, "failed: locator.click: Timeout 10000ms exceeded near [secret]");
  assert.ok(!failed.text.includes(CANARY) && !failed.text.includes("Call log"));
  // The value straddles the 200-character cut of the error line too.
  const long = await bench(t, fakePage({ url: `${APP}/`, fail: new Error("y".repeat(195) + SECRET) }));
  assert.equal((await long.call({ action: "hover", selector: "#a" })).text, "failed: " + "y".repeat(195) + "[secr");
  assert.deepEqual(b.log, [], "a failed call is not logged");
});

test("a navigate cut off by the error page of a block waits for it to land, else retries once; any other failure is not retried", async (t) => {
  const interrupted = 'page.goto: Navigation to "x" is interrupted by another navigation to "chrome-error://chromewebdata/"';
  const landed = await bench(t, fakePage({ gotoErrors: [interrupted], lands: `${APP}/home` }));
  assert.deepEqual(await landed.call({ action: "navigate", url: `${APP}/home` }), { text: "at /home", isError: false });
  assert.deepEqual(landed.calls, ["reset", "goto", "settle"], "no second goto: it would cut off the landing navigation");
  const elsewhere = await bench(t, fakePage({ gotoErrors: [interrupted], lands: `${APP}/other` }));
  assert.deepEqual(await elsewhere.call({ action: "navigate", url: `${APP}/home` }), { text: "at /home", isError: false });
  assert.deepEqual(elsewhere.calls, ["reset", "goto", "settle", "goto"]);
  const b = await bench(t, fakePage({ gotoErrors: [interrupted] }));
  assert.deepEqual(await b.call({ action: "navigate", url: `${APP}/home` }), { text: "at /home", isError: false });
  assert.deepEqual(b.calls, ["reset", "goto", "settle", "goto"], "one reset only: a block while settling still counts");
  const twice = await bench(t, fakePage({ gotoErrors: [interrupted, interrupted] }));
  assert.equal((await twice.call({ action: "navigate", url: `${APP}/home` })).isError, true);
  assert.deepEqual(twice.calls, ["reset", "goto", "settle", "goto"], "one retry at most");
  const refused = await bench(t, fakePage({ gotoErrors: ["page.goto: net::ERR_CONNECTION_REFUSED at x"] }));
  assert.equal((await refused.call({ action: "navigate", url: `${APP}/home` })).text, "failed: page.goto: net::ERR_CONNECTION_REFUSED at x");
  assert.deepEqual(refused.calls, ["reset", "goto"]);
  assert.deepEqual([...b.log, ...twice.log, ...refused.log], []);
});

test("proxy block lines: one per host:port, then one line with the total for each refused again; route and fetch lines pass", () => {
  const lines: BlockLine[] = [];
  const { report, totals } = proxyLines((line) => void lines.push(line));
  for (const origin of ["a.test:443", "a.test:443", "b.test:80", "a.test:443"]) report({ layer: "proxy", origin, redirect: false });
  report({ layer: "fetch", origin: "http://c.test", redirect: true });
  report({ layer: "fetch", origin: "http://c.test", redirect: true });
  assert.deepEqual(lines, [
    { layer: "proxy", origin: "a.test:443", redirect: false },
    { layer: "proxy", origin: "b.test:80", redirect: false },
    { layer: "fetch", origin: "http://c.test", redirect: true },
    { layer: "fetch", origin: "http://c.test", redirect: true },
  ]);
  totals();
  assert.deepEqual(lines.slice(4), [{ layer: "proxy", origin: "a.test:443", redirect: false, count: 3 }]);
});

test("a failure while a block is latched answers the fixed blocked text, not Playwright's line", async (t) => {
  const b = await bench(t, fakePage({ url: `${APP}/`, blocked: true, fail: new Error(`net::ERR_BLOCKED_BY_CLIENT at http://evil.test/?k=${CANARY}`) }));
  assert.deepEqual(await b.call({ action: "click", selector: "#a" }), { text: "failed: blocked (origin off the allowlist)", isError: true });
});

test("a browser that cannot open answers a fixed text and leaks no part of its error", async (t) => {
  const b = await bench(t, fakePage(), undefined, async () => {
    throw new Error(`launch failed ${SECRET} ${CANARY}`);
  });
  assert.deepEqual(await b.call({ action: "url" }), { text: "failed: the browser is not available", isError: true });
  assert.deepEqual(b.log, []);
});

test("calls run one at a time in order of arrival, and a failed call does not stop the next", async (t) => {
  const b = await bench(t, fakePage({ url: `${APP}/`, slow: 100 }));
  await Promise.all([b.call({ action: "click", selector: "#a" }), b.call({ action: "hover", selector: "#b" }), b.call({ action: "check", selector: "#c" })]);
  assert.deepEqual(b.calls, ["click start", "click end", "hover start", "hover end", "check start", "check end"]);
});

test("tools/call is refused not-ready until ready(), and again after ready(false)", async (t) => {
  const b = await bench(t, fakePage({ url: `${APP}/` }));
  b.tool.ready(false);
  assert.equal((await b.call({ action: CANARY })).text, "refused: the browser tool is not ready");
  assert.deepEqual(b.log, [{ event: "tool-refused", action: "unknown", code: "not-ready" }]);
  b.tool.ready();
  assert.deepEqual(await b.call({ action: "url" }), { text: "/", isError: false });
  assert.equal(b.opened(), 1);
});

test("the probe's tool needs a browser: without Chrome or Edge it throws browser-missing and opens no listener", async () => {
  await assert.rejects(
    probeBrowserTool("/nonexistent", [APP], async () => null),
    (error: unknown) => error instanceof Error && error.message === "browser-missing",
  );
});
