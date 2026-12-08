// TB-054b step b-1 (task T3), listener half: the browser tool's loopback MCP listener and its calls, against a FAKE AgentBrowser (no
// browser, so these tests run in the gate on any machine). Criteria 16 (the agent's only channel), 17 (off-list refusal), 31 (refused names),
// and the ADR 0075 requirements of the listener: token before body, Host pinned, no Origin, POST /mcp only, 64 KiB cap, ready gate.
// The real-browser half is tb054b-browser.test.ts. Contract: private TB-054b-tasks.md sections 3.4 and 3.5.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { ACTIONS, REFUSED, startBrowserTool, type ToolLogLine } from "./browser-tool.ts";
import type { AgentBrowser } from "./sign-in.ts";

const APP = "http://127.0.0.1:41999";
const CANARY = "CANARY-054b-do-not-log";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** Polls `read` for a value and fails with what it waited for. */
async function until<T>(what: string, read: () => T | false | undefined | null | Promise<T | false | undefined | null>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 20));
  }
}

// ---------------------------------------------------------------- a fake browser that records what the tool did to it

interface Fake {
  browser: AgentBrowser;
  /** How many times the tool asked for the browser (counted by the factory the bench passes). */
  opened: () => number;
  open: () => AgentBrowser;
  /** Every page method the tool called, in order (`goto http://...`, `click`, ...). */
  calls: string[];
  resets: () => number;
  setHere(on: boolean): void;
  /** The text `page.url()` and `ariaSnapshot` return, and the error `goto` throws, when a test sets them. */
  set: { url?: string; snapshot?: string; gotoError?: string; hold?: Promise<void> };
}
function fakeBrowser(): Fake {
  let opened = 0;
  let resets = 0;
  let here = true;
  const calls: string[] = [];
  const set: Fake["set"] = {};
  const locator = (selector: string) => {
    const act = (name: string) => async () => {
      calls.push(name);
      await set.hold;
    };
    return {
      ariaSnapshot: async () => (calls.push("snapshot"), set.snapshot ?? "- heading"),
      click: act("click"),
      fill: act("fill"),
      press: act("press"),
      selectOption: act("select"),
      check: act("check"),
      hover: act("hover"),
      waitFor: act("waitFor"),
      selector,
    };
  };
  const page = {
    url: () => set.url ?? APP + "/home",
    title: async () => "Home",
    goto: async (url: string) => {
      calls.push("goto " + url);
      if (set.gotoError) throw new Error(set.gotoError + "\n  second line of the error\n  - waiting for something");
      return null;
    },
    goBack: async () => (calls.push("back"), null),
    waitForTimeout: async () => undefined,
    locator,
    getByRole: locator,
    close: async () => undefined,
  };
  const browser = {
    page,
    allowedHere: () => here,
    blocked: () => false,
    resetBlocked: () => void (resets += 1),
    stateValues: [],
    onLost: () => undefined,
    end: async () => ({ closed: true, removed: true }),
  } as unknown as AgentBrowser;
  return { browser, opened: () => opened, open: () => (opened += 1, browser), calls, resets: () => resets, setHere: (on) => void (here = on), set };
}

interface Bench {
  tool: Awaited<ReturnType<typeof startBrowserTool>>;
  port: number;
  fake: Fake;
  log: ToolLogLine[];
  /** One JSON-RPC request with the right token and Host unless `headers` overrides them. */
  rpc: (body: unknown, headers?: Record<string, string | undefined>) => Promise<{ status: number; json: Json }>;
  /** `tools/call` of the browser tool; the text and the isError flag. */
  call: (args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  close: () => Promise<void>;
}
async function bench(t: { after: (fn: () => Promise<void> | void) => void }, over: { guard?: () => string | null; browser?: () => Promise<AgentBrowser> } = {}): Promise<Bench> {
  const fake = fakeBrowser();
  const log: ToolLogLine[] = [];
  const tool = await startBrowserTool({
    allowedOrigins: [APP],
    browser: over.browser ?? (async () => fake.open()),
    log: (line) => void log.push(line),
    redact: (text) => text.split("SECRET-VALUE").join("[redacted]"),
    ...(over.guard ? { guard: over.guard } : {}),
  });
  const port = Number(new URL(tool.url).port);
  const rpc: Bench["rpc"] = (body, headers = {}) =>
    new Promise((done, fail) => {
      const text = typeof body === "string" ? body : JSON.stringify(body);
      const all: Record<string, string | undefined> = { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${tool.token}`, "Content-Type": "application/json", ...headers };
      const sent = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, string>;
      // agent: false, as the server closes idle keep-alive sockets and a slow test would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: sent, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          done({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null });
        });
      });
      req.on("error", fail);
      req.end(text);
    });
  let id = 0;
  const call: Bench["call"] = async (args) => {
    const reply = await rpc({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "browser", arguments: args } });
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    const result = reply.json.result;
    return { text: String(result.content[0].text), isError: result.isError === true };
  };
  const close = () => tool.close();
  t.after(close);
  return { tool, port, fake, log, rpc, call, close };
}

/** Sends the request line and headers only (a Content-Length that is never delivered) and reads what the listener answers first. */
function headersOnly(port: number, headers: Record<string, string>, path = "/mcp", method = "POST"): Promise<{ status: number; closed: boolean }> {
  return new Promise((done, fail) => {
    const socket = connect(port, "127.0.0.1");
    let head = "";
    let status = 0;
    socket.setEncoding("latin1");
    socket.on("error", (error: NodeJS.ErrnoException) => (error.code === "ECONNRESET" && status ? undefined : fail(error)));
    socket.on("data", (chunk: string) => {
      head += chunk;
      const line = /^HTTP\/1\.1 (\d{3})/.exec(head);
      if (line && !status) status = Number(line[1]);
    });
    // The body of 100000 bytes is announced and never sent: an answer arrives only if the listener decided before reading it.
    socket.write(`${method} ${path} HTTP/1.1\r\n${Object.entries({ ...headers, "Content-Length": "100000" }).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
    socket.on("close", () => done({ status, closed: true }));
    // A listener that waits for the body would never answer or close: the harness gives up with a clear message.
    until("the listener to answer before any body byte", () => status > 0, 10_000).then(
      () => (socket.destroy(), undefined),
      (error) => (socket.destroy(), fail(error)),
    );
  });
}

const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

// ---------------------------------------------------------------- the listener's shape

test("AC16: the listener is on 127.0.0.1 at a random port with a 32-byte token; two tools get different ports and tokens", async (t) => {
  const one = await bench(t);
  const two = await bench(t);
  assert.match(one.tool.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.notEqual(one.port, 0);
  assert.notEqual(one.port, two.port, "random port per tool");
  assert.notEqual(one.tool.token, two.tool.token, "token per tool");
  // 32 random bytes: 64 hex characters or 43 base64url characters at least.
  assert.match(one.tool.token, /^[A-Za-z0-9_\-+/=]{43,}$/);
});

test("AC16: with the right token and Host, initialize, notifications/initialized, tools/list, ping and an unknown method answer as JSON-RPC", async (t) => {
  const b = await bench(t);
  const init = await b.rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  assert.equal(init.status, 200);
  assert.equal(init.json.id, 1);
  assert.ok(init.json.result.capabilities.tools, JSON.stringify(init.json));
  assert.equal((await b.rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const list = await b.rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list.json.result.tools.length, 1, "one tool");
  assert.equal(list.json.result.tools[0].name, "browser");
  assert.ok("action" in list.json.result.tools[0].inputSchema.properties, "with an action argument");
  assert.deepEqual((await b.rpc({ ...ping, id: 3 })).json.result, {});
  const unknown = await b.rpc({ jsonrpc: "2.0", id: 4, method: "resources/list" });
  assert.equal(unknown.json.error.code, -32601);
  assert.equal(b.fake.opened(), 0, "none of this needed the browser");
});

// ---------------------------------------------------------------- refusals before any body byte (ADR 0075)

test("AC16: no token, a wrong token of the same length, a wrong token of another length, a short one, and a non-Bearer scheme each answer 403 before the body is read, and the socket ends", async (t) => {
  const b = await bench(t);
  const host = `127.0.0.1:${b.port}`;
  const same = b.tool.token.slice(0, -1) + (b.tool.token.endsWith("0") ? "1" : "0");
  // Control, after the loop: the same helper's request with the right token is accepted with a body, so a 403 above is a decision.
  const cases: Array<[string, Record<string, string>]> = [
    ["no Authorization header", { Host: host }],
    ["wrong token, same length", { Host: host, Authorization: `Bearer ${same}` }],
    ["wrong token, longer", { Host: host, Authorization: `Bearer ${b.tool.token}x` }],
    ["wrong token, shorter", { Host: host, Authorization: `Bearer ${b.tool.token.slice(0, 10)}` }],
    ["empty token", { Host: host, Authorization: "Bearer " }],
    ["the token without the Bearer scheme", { Host: host, Authorization: b.tool.token }],
  ];
  for (const [name, headers] of cases) {
    const got = await headersOnly(b.port, headers);
    assert.equal(got.status, 403, name);
    assert.equal(got.closed, true, `${name}: the socket was destroyed`);
  }
  assert.equal((await b.rpc(ping)).status, 200, "control: the right token is accepted");
  assert.equal(b.fake.opened(), 0);
  assert.deepEqual(b.log, [], "a refused request is not a tool call and logs nothing");
});

test("AC16: a Host that is not 127.0.0.1:<port> and any Origin header answer 403 before the body is read, even with the right token", async (t) => {
  const b = await bench(t);
  const good = { Host: `127.0.0.1:${b.port}`, Authorization: `Bearer ${b.tool.token}` };
  const cases: Array<[string, Record<string, string>]> = [
    ["Host localhost", { ...good, Host: `localhost:${b.port}` }],
    ["Host with another port", { ...good, Host: `127.0.0.1:${b.port + 1}` }],
    ["Host of another name", { ...good, Host: `evil.test:${b.port}` }],
    ["Host without a port", { ...good, Host: "127.0.0.1" }],
    ["Origin of a web page", { ...good, Origin: "http://evil.test" }],
    ["Origin null", { ...good, Origin: "null" }],
    ["Origin equal to the listener's own", { ...good, Origin: `http://127.0.0.1:${b.port}` }],
  ];
  for (const [name, headers] of cases) {
    const got = await headersOnly(b.port, headers);
    assert.equal(got.status, 403, name);
    assert.equal(got.closed, true, `${name}: the socket was destroyed`);
  }
  // Control for the helper: the same headers without the fault are accepted with a body.
  assert.equal((await b.rpc(ping)).status, 200);
});

test("AC16: with the right token and Host, GET answers 405, another path 404 and another method on /mcp is not served", async (t) => {
  const b = await bench(t);
  const good = { Host: `127.0.0.1:${b.port}`, Authorization: `Bearer ${b.tool.token}` };
  assert.equal((await headersOnly(b.port, good, "/mcp", "GET")).status, 405);
  assert.equal((await headersOnly(b.port, good, "/other")).status, 404);
  assert.equal((await headersOnly(b.port, good, "/", "POST")).status, 404);
  assert.equal((await headersOnly(b.port, good, "/mcp/extra")).status, 404);
  assert.notEqual((await headersOnly(b.port, good, "/mcp", "DELETE")).status, 200);
});

test("AC16: a body of exactly 64 KiB is read and answered; one byte more answers 413", async (t) => {
  const b = await bench(t);
  const shell = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "" } });
  const exact = shell.replace('"pad":""', `"pad":"${"x".repeat(65_536 - shell.length)}"`);
  assert.equal(Buffer.byteLength(exact), 65_536);
  assert.equal((await b.rpc(exact)).status, 200, "64 KiB is the limit, not over it");
  const over = exact.replace('"pad":"', '"pad":"x');
  assert.equal(Buffer.byteLength(over), 65_537);
  // The oversized request may be cut off while it is still being sent: take the status from a raw socket.
  const status = await new Promise<number>((done, fail) => {
    const socket = connect(b.port, "127.0.0.1");
    let head = "";
    socket.setEncoding("latin1");
    socket.on("error", () => undefined);
    socket.on("data", (chunk: string) => (head += chunk));
    socket.on("close", () => (/^HTTP\/1\.1 (\d{3})/.test(head) ? done(Number(/^HTTP\/1\.1 (\d{3})/.exec(head)![1])) : fail(new Error("no answer: " + head))));
    socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${b.port}\r\nAuthorization: Bearer ${b.tool.token}\r\nContent-Type: application/json\r\nContent-Length: 65537\r\nConnection: close\r\n\r\n${over}`);
  });
  assert.equal(status, 413);
});

// ---------------------------------------------------------------- the ready gate

test("AC16: tools/call before ready() is refused and logged not-ready without opening the browser; after ready() it runs; ready(false) locks it again", async (t) => {
  const b = await bench(t);
  const before = await b.call({ action: "url" });
  assert.equal(before.isError, true);
  assert.match(before.text, /^refused/);
  assert.deepEqual(b.log, [{ event: "tool-refused", action: "url", code: "not-ready" }]);
  assert.equal(b.fake.opened(), 0, "a call before ready never reaches the browser");

  b.tool.ready();
  const after = await b.call({ action: "url" });
  assert.equal(after.isError, false, after.text);
  assert.equal(b.fake.opened(), 1);
  assert.equal(b.log.length, 1, "an allowed call adds no refusal line");

  b.tool.ready(false);
  const locked = await b.call({ action: "url" });
  assert.equal(locked.isError, true);
  assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: "url", code: "not-ready" });
  assert.equal(b.log.length, 2);
  // tools/list and ping do not need ready.
  assert.equal((await b.rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" })).json.result.tools.length, 1);
});

test("AC16: ready(true) can be called again after ready(false), for the next pass", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  b.tool.ready(false);
  b.tool.ready(true);
  assert.equal((await b.call({ action: "url" })).isError, false);
});

// ---------------------------------------------------------------- 31: refused names

test("AC31: every REFUSED name, and a name nobody listed, is refused with one log line and never reaches the browser; the screenshot action is among the refused", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  assert.ok(REFUSED.includes("screenshot"), "ADR 0076: no screenshot action");
  assert.ok(!ACTIONS.includes("screenshot"));
  for (const name of REFUSED) assert.ok(!ACTIONS.includes(name), `${name} is not an action`);
  for (const name of [...REFUSED, "frobnicate", "", "NAVIGATE", "navigate "]) {
    const before = b.log.length;
    const reply = await b.call({ action: name, url: "http://evil.test/x", selector: CANARY, text: CANARY });
    assert.equal(reply.isError, true, name);
    // The contract text is `refused: action <name> is not available`; the name may come back quoted (JSON), as in the spike.
    assert.ok([`refused: action ${name} is not available`, `refused: action ${JSON.stringify(name)} is not available`].includes(reply.text), `${JSON.stringify(name)}: ${reply.text}`);
    assert.equal(b.log.length, before + 1, `${JSON.stringify(name)}: exactly one log line`);
    const expected = REFUSED.includes(name) ? name : "unknown";
    assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: expected, code: "action-refused" }, name);
  }
  assert.equal(b.fake.opened(), 0, "no refused name opened the browser");
  assert.deepEqual(b.fake.calls, []);
  assert.ok(!JSON.stringify(b.log).includes(CANARY), "no argument of the attempt is logged");
});

test("AC31: a call with no action, an action that is not a string, and a tool name other than browser are refused", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  assert.equal((await b.call({})).isError, true);
  assert.equal((await b.call({ action: 7 })).isError, true);
  assert.equal((await b.call({ action: ["navigate"] })).isError, true);
  const other = await b.rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "evaluate", arguments: { action: "url" } } });
  assert.equal(other.json.result.isError, true);
  assert.equal(b.fake.opened(), 0);
});

// ---------------------------------------------------------------- 17: navigate refusals before the browser is touched

test("AC17: navigate to another loopback port, the tool's own port, a LAN-looking host and other schemes is refused (origin-refused or scheme-refused), logged once, and the browser is never touched", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  const cases: Array<[string, string]> = [
    ["http://127.0.0.1:41998/", "origin-refused"],
    [`http://127.0.0.1:${b.port}/mcp`, "origin-refused"],
    ["http://192.168.1.10:41999/", "origin-refused"],
    ["http://localhost:41999/", "origin-refused"],
    ["https://127.0.0.1:41999/", "origin-refused"],
    ["http://127.0.0.1:41999@evil.test/", "origin-refused"],
    ["http://127.0.0.1.evil.test:41999/", "origin-refused"],
    ["file:///etc/passwd", "scheme-refused"],
    ["javascript:alert(1)", "scheme-refused"],
    ["data:text/html,<p>x</p>", "scheme-refused"],
    ["ftp://127.0.0.1:41999/", "scheme-refused"],
    ["chrome://version", "scheme-refused"],
  ];
  for (const [url, code] of cases) {
    const before = b.log.length;
    const reply = await b.call({ action: "navigate", url });
    assert.equal(reply.isError, true, url);
    assert.match(reply.text, /^refused/, url);
    assert.equal(b.log.length, before + 1, `${url}: one log line`);
    assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: "navigate", code }, url);
  }
  // Not a URL at all: refused too, as one of the two codes.
  const garbage = await b.call({ action: "navigate", url: "not a url" });
  assert.equal(garbage.isError, true);
  assert.match((b.log.at(-1) as { code: string }).code, /^(scheme|origin)-refused$/);
  assert.equal((await b.call({ action: "navigate" })).isError, true, "no url");
  assert.equal(b.fake.opened(), 0, "every refusal came before the browser was touched");
  assert.deepEqual(b.fake.calls, []);
});

test("AC17: navigate to the allowed origin resets the block flag once and goes there; a path and query on it are allowed", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  const reply = await b.call({ action: "navigate", url: APP + "/orders?id=7" });
  assert.equal(reply.isError, false, reply.text);
  assert.equal(b.fake.resets(), 1);
  assert.deepEqual(b.fake.calls, ["goto " + APP + "/orders?id=7"]);
  assert.deepEqual(b.log, [], "an allowed navigate logs no refusal");
});

test("AC17: click, fill, press, select, check and hover on a page that is off the allowed origin answer page-off-origin, are logged, and do not act", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  b.fake.setHere(false);
  for (const action of ["click", "fill", "press", "select", "check", "hover"]) {
    const before = b.log.length;
    const reply = await b.call({ action, selector: "#x", text: "t", key: "Enter", value: "v" });
    assert.equal(reply.isError, true, action);
    assert.equal(b.log.length, before + 1, action);
    assert.deepEqual(b.log.at(-1), { event: "tool-refused", action, code: "page-off-origin" }, action);
  }
  assert.deepEqual(b.fake.calls, [], "no page method ran");
  // Back on an allowed page the same calls run.
  b.fake.setHere(true);
  assert.equal((await b.call({ action: "click", selector: "#x" })).isError, false);
  assert.deepEqual(b.fake.calls, ["click"]);
});

test("AC17: the guard is read before every call; a code refuses the call, is logged as environment-changed, and nothing reaches the browser", async (t) => {
  let code: string | null = null;
  let reads = 0;
  const b = await bench(t, { guard: () => (reads += 1, code) });
  b.tool.ready();
  assert.equal((await b.call({ action: "url" })).isError, false);
  code = "environment-changed";
  const calls = b.fake.calls.length;
  const reply = await b.call({ action: "navigate", url: APP + "/x" });
  assert.equal(reply.isError, true);
  assert.deepEqual(b.log.at(-1), { event: "tool-refused", action: "navigate", code: "environment-changed" });
  assert.equal(b.fake.calls.length, calls, "the refused call did not reach the page");
  assert.equal(reads, 2, "read once per call");
});

// ---------------------------------------------------------------- what the agent is told and what is logged

test("AC17: returned URLs show path and query only and are redacted; a snapshot is redacted and capped at 20,000 characters", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  b.fake.set.url = `${APP}/inbox?token=SECRET-VALUE`;
  const url = await b.call({ action: "url" });
  assert.ok(url.text.includes("/inbox?token=[redacted]"), url.text);
  assert.ok(!url.text.includes("SECRET-VALUE"));
  assert.ok(!url.text.includes("41999"), "the origin is not returned, the path and query are: " + url.text);
  b.fake.set.snapshot = "SECRET-VALUE ".repeat(3000);
  const snapshot = await b.call({ action: "snapshot" });
  assert.ok(!snapshot.text.includes("SECRET-VALUE"));
  assert.ok(snapshot.text.length <= 20_000, `snapshot length ${snapshot.text.length}`);
});

test("AC17: a Playwright error comes back as its first line, 200 characters at most, redacted, and nothing of it, or of the selector, text, URL path or query, is logged", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  b.fake.set.gotoError = "page.goto failed for SECRET-VALUE " + "y".repeat(400);
  const reply = await b.call({ action: "navigate", url: `${APP}/${CANARY}-path?q=${CANARY}-query` });
  assert.equal(reply.isError, true);
  assert.ok(!reply.text.includes("SECRET-VALUE"), "redacted");
  assert.ok(!reply.text.includes("second line of the error"), "first line only");
  assert.ok(reply.text.length <= 220, `at most 200 characters of the message (plus a short prefix): ${reply.text.length}`);
  // Selector, fill text and an off-list URL path and query: refused or run, never logged.
  await b.call({ action: "click", selector: CANARY + "-selector" });
  await b.call({ action: "fill", selector: CANARY + "-selector", text: CANARY + "-text" });
  await b.call({ action: "navigate", url: `http://evil.test/${CANARY}-path?q=${CANARY}-query` });
  b.fake.setHere(false);
  await b.call({ action: "click", selector: CANARY + "-selector" });
  await b.call({ action: "evaluate", selector: CANARY });
  assert.ok(b.log.length >= 3, "the refusals above were logged");
  assert.ok(!JSON.stringify(b.log).includes(CANARY), "no canary in any log line: " + JSON.stringify(b.log));
  for (const line of b.log) assert.deepEqual(Object.keys(line).sort(), ["action", "code", "event"], "codes and names only");
});

// ---------------------------------------------------------------- order and shutdown

test("AC16: two calls that arrive together run one at a time, in order of arrival", async (t) => {
  const b = await bench(t);
  b.tool.ready();
  let release!: () => void;
  b.fake.set.hold = new Promise<void>((done) => (release = done));
  const first = b.call({ action: "click", selector: "#one" });
  await until("the first call to reach the page", () => b.fake.calls.includes("click"));
  const second = b.call({ action: "hover", selector: "#two" });
  // Let the second request reach the listener (same process, so a few turns of the event loop), then release the first.
  for (let turn = 0; turn < 30; turn++) await new Promise((done) => setImmediate(done));
  assert.deepEqual(b.fake.calls, ["click"], "the second call has not started while the first holds the page");
  release();
  await Promise.all([first, second]);
  assert.deepEqual(b.fake.calls, ["click", "hover"]);
});

test("AC16: close() stops the listener: a new connection is refused", async (t) => {
  const b = await bench(t);
  await b.close();
  await assert.rejects(() => b.rpc(ping), (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED");
});

// ---------------------------------------------------------------- JSON-RPC edges

test("AC16: a body that is not JSON answers 400 with JSON-RPC -32700 and id null; a JSON body that is not an object is a notification-less no-op, never a crash", async (t) => {
  const b = await bench(t);
  for (const body of ["{not json", "", "[1,", "\u0000"]) {
    const reply = await b.rpc(body);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.deepEqual(reply.json, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, JSON.stringify(body));
  }
  // The listener still answers after the bad bodies (control), and a JSON value that is no request is answered, not thrown on.
  assert.equal((await b.rpc(ping)).status, 200);
  for (const body of ["null", "7", '"text"', "[]"]) assert.ok([200, 202].includes((await b.rpc(body)).status), body);
  assert.equal((await b.rpc(ping)).status, 200);
  assert.equal(b.fake.opened(), 0);
});

test("AC17: a browser that cannot be opened gives the agent a fixed failed text with no detail of the launch error, and logs no refusal", async (t) => {
  const b = await bench(t, { browser: () => Promise.reject(new Error("launch failed: " + CANARY)) });
  b.tool.ready();
  const reply = await b.call({ action: "url" });
  assert.equal(reply.isError, true);
  assert.equal(reply.text, "failed: the browser is not available");
  assert.ok(!reply.text.includes(CANARY), "the launch error text does not reach the agent");
  assert.deepEqual(b.log, [], "not a refusal, so no refusal line; and nothing of the error in the log");
});
