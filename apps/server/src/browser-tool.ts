import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { findBrowser } from "@test-bench/reports";
import { type AgentBrowser, type BlockLine, openAgentBrowser } from "./sign-in.ts";

// The one browser tool of a browser write job (TB-054b, ADR 0075 decision 3, ADR 0076): one MCP tool, `browser`, served
// to the agent CLI over a loopback listener of its own. The browser, its gates and its session stay in this process; the
// agent gets redacted text only. The bearer token is the listener's only gate, so it is checked before any body byte is
// read, in constant time. Log lines carry codes, action names and origins, never a selector, typed text, URL path or query.

export const ACTIONS = ["navigate", "snapshot", "click", "fill", "press", "select", "check", "hover", "wait", "back", "url"];
/** Refused by name; any other unknown name is refused the same way and logged as `unknown`. No screenshot: an image cannot be redacted. */
export const REFUSED = [
  "evaluate",
  "addInitScript",
  "exposeFunction",
  "cookies",
  "addCookies",
  "clearCookies",
  "localStorage",
  "sessionStorage",
  "storageState",
  "newContext",
  "newPage",
  "route",
  "unroute",
  "setOffline",
  "setExtraHTTPHeaders",
  "cdp",
  "setInputFiles",
  "download",
  "screenshot",
];
export type ToolLogLine =
  | { event: "tool-refused"; action: string; code: "action-refused" | "scheme-refused" | "origin-refused" | "not-ready" | "page-off-origin" | "environment-changed" }
  | ({ event: "request-blocked" } & BlockLine);

type Refusal = Extract<ToolLogLine, { event: "tool-refused" }>["code"];
type Answer = { text: string; isError: boolean };

const BODY_LIMIT = 64 * 1024;
const FIELD_MS = 10_000;
const NAVIGATION_MS = 30_000;
const WAIT_MS = 15_000;
const SETTLE_MS = 2_000;
const SNAPSHOT_CHARS = 20_000;
const ERROR_CHARS = 200;
/** Actions that act on the page: only while it is on a listed origin with no block since the last navigate. */
const GATED = ["click", "fill", "press", "select", "check", "hover"];

const DEFINITION = {
  name: "browser",
  description:
    "Test Bench browser on the allowed test environment, already signed in when the job has a test account. One call = one action. Actions: " +
    "navigate {url} (http or https on the allowed origins only), snapshot (accessibility tree of the page), " +
    "click {selector}, fill {selector, text}, press {selector, key}, select {selector, value}, check {selector}, " +
    "hover {selector}, wait {ms <= 15000}, back, url. Selectors are Playwright locators (css, text=, role=...).",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string" },
      url: { type: "string" },
      selector: { type: "string" },
      text: { type: "string" },
      key: { type: "string" },
      value: { type: "string" },
      ms: { type: "number" },
    },
    required: ["action"],
  },
};

const REFUSAL_TEXT: Record<Refusal, string> = {
  "action-refused": "refused: the action is not available",
  "scheme-refused": "refused: only http and https URLs are allowed",
  "origin-refused": "refused: the origin is not on the allowlist",
  "not-ready": "refused: the browser tool is not ready",
  "page-off-origin": "refused: the page is not on an allowed origin; navigate first",
  "environment-changed": "refused: the environment changed",
};

const digest = (text: string) => createHash("sha256").update(text).digest();
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

export async function startBrowserTool(o: {
  allowedOrigins: string[];
  /** Called at the first call that needs the page; memoised. The job passes its open browser; the probe opens one. */
  browser: () => Promise<AgentBrowser>;
  log: (line: ToolLogLine) => void;
  redact: (text: string) => string;
  /** Read before every call; a code refuses the call, is logged, and ends the job (environment-changed). */
  guard?: () => string | null;
}): Promise<{ url: string; token: string; ready(on?: boolean): void; close(): Promise<void> }> {
  const allowed = new Set(o.allowedOrigins);
  const token = randomBytes(32).toString("hex");
  const expected = `Bearer ${token}`;
  // Length first (it is public), then digests of equal size, so the compare takes the same time whatever the header holds.
  const authorised = (header: string | undefined) => header !== undefined && header.length === expected.length && timingSafeEqual(digest(header), digest(expected));
  let ready = false;
  let closed = false;
  let opening: Promise<AgentBrowser> | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  /** Only a name of the two lists reaches the log; anything else the agent sent is `unknown`. */
  const named = (action: string) => (ACTIONS.includes(action) || REFUSED.includes(action) ? action : "unknown");
  const refuse = (action: string, code: Refusal, text = REFUSAL_TEXT[code]): Answer => {
    o.log({ event: "tool-refused", action: named(action), code });
    return { text, isError: true };
  };

  const call = async (args: Record<string, unknown>): Promise<Answer> => {
    const action = typeof args.action === "string" ? args.action : "";
    if (!ready) return refuse(action, "not-ready");
    const guarded = o.guard?.();
    // The guard's codes are the job's end codes (today `environment-changed`).
    if (guarded) return refuse(action, guarded as Refusal, `refused: ${guarded}`);
    if (!ACTIONS.includes(action)) return refuse(action, "action-refused", `refused: action ${JSON.stringify(action.slice(0, 80))} is not available`);
    const s = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
    const url = s("url");
    if (action === "navigate") {
      // Before the browser is touched: only http(s), only a listed origin.
      const parsed = URL.canParse(url) ? new URL(url) : null;
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return refuse(action, "scheme-refused");
      if (!allowed.has(parsed.origin)) return refuse(action, "origin-refused");
    }
    if (closed) return { text: "failed: the browser tool has ended", isError: true };
    let browser: AgentBrowser;
    try {
      browser = await (opening ??= o.browser());
    } catch {
      return { text: "failed: the browser is not available", isError: true };
    }
    const { page } = browser;
    if (GATED.includes(action) && !browser.allowedHere()) return refuse(action, "page-off-origin");
    /** Where the page is: its path and query, redacted; never its origin or another scheme's address. */
    const here = () => {
      const current = page.url();
      const parsed = URL.canParse(current) ? new URL(current) : null;
      return parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") ? o.redact(parsed.pathname + parsed.search) : "(no page)";
    };
    const locator = (fallback?: string) => page.locator(s("selector") || fallback || "");
    try {
      switch (action) {
        case "navigate": {
          browser.resetBlocked();
          const go = () => page.goto(url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_MS });
          await go().catch(async (error: unknown) => {
            // A blocked navigate's error page commits just after its goto failed and cuts off the next goto, which often
            // still lands by itself (measured): wait up to 2 s for it, else try once more. The latch is not reset again,
            // so a block meanwhile still counts.
            if (!String(error instanceof Error ? error.message : error).includes("interrupted by another navigation")) throw error;
            const target = new URL(url).href;
            const landed = await page.waitForURL((at) => at.href === target, { waitUntil: "domcontentloaded", timeout: SETTLE_MS }).then(
              () => true,
              () => false,
            );
            if (!landed) await go();
          });
          return { text: `at ${here()}`, isError: false };
        }
        case "snapshot":
          // Redacted whole, then cut: a cut first could leave part of a value standing.
          return { text: o.redact(await page.locator("body").ariaSnapshot({ timeout: FIELD_MS })).slice(0, SNAPSHOT_CHARS), isError: false };
        case "click":
          await locator().click({ timeout: FIELD_MS });
          return { text: `clicked; at ${here()}`, isError: false };
        case "fill":
          await locator().fill(s("text"), { timeout: FIELD_MS });
          return { text: "filled", isError: false };
        case "press":
          await locator("body").press(s("key"), { timeout: FIELD_MS });
          return { text: `pressed; at ${here()}`, isError: false };
        case "select":
          await locator().selectOption(s("value"), { timeout: FIELD_MS });
          return { text: "selected", isError: false };
        case "check":
          await locator().check({ timeout: FIELD_MS });
          return { text: "checked", isError: false };
        case "hover":
          await locator().hover({ timeout: FIELD_MS });
          return { text: "hovered", isError: false };
        case "wait":
          await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(Number(args.ms) || 0, 0), WAIT_MS)));
          return { text: `waited; at ${here()}`, isError: false };
        case "back":
          await page.goBack({ timeout: NAVIGATION_MS });
          return { text: `at ${here()}`, isError: false };
        default:
          return { text: here(), isError: false };
      }
    } catch (error) {
      if (browser.blocked()) return { text: "failed: blocked (origin off the allowlist)", isError: true };
      // Never logged: the first line only, redacted, then cut.
      const message = String(error instanceof Error ? error.message : error).split("\n")[0]!;
      return { text: `failed: ${o.redact(message).slice(0, ERROR_CHARS)}`, isError: true };
    }
  };

  const answer = async (body: Buffer, response: ServerResponse) => {
    const send = (status: number, value?: object) =>
      void (value ? response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value)) : response.writeHead(status).end());
    let message: unknown;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch {
      return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const { id, method, params } = record(message);
    // A notification (`notifications/initialized` among them) gets no answer body.
    if (id === undefined) return send(202);
    const reply = (value: object) => send(200, { jsonrpc: "2.0", id, ...value });
    switch (method) {
      case "initialize": {
        const version = record(params).protocolVersion;
        return reply({
          result: {
            protocolVersion: typeof version === "string" && version.length <= 40 ? version : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "testbench", version: "1" },
          },
        });
      }
      case "ping":
        return reply({ result: {} });
      case "tools/list":
        return reply({ result: { tools: [DEFINITION] } });
      case "tools/call": {
        const { name, arguments: args } = record(params);
        // One call at a time, in order of arrival; a call that throws does not stop the ones behind it.
        const run = queue.then(() => (name === "browser" ? call(record(args)) : ready ? refuse("", "action-refused", "refused: unknown tool") : refuse("", "not-ready")));
        queue = run.catch(() => undefined);
        const out = await run.catch((): Answer => ({ text: "failed: the call did not complete", isError: true }));
        return reply({ result: { content: [{ type: "text", text: out.text }], isError: out.isError } });
      }
      default:
        return reply({ error: { code: -32601, message: "method not found" } });
    }
  };

  let port = 0;
  const server = createServer((request, response) => {
    response.on("error", () => undefined);
    request.on("error", () => undefined);
    // Answers, then drops the connection without reading the body.
    const drop = (status: number) => void response.writeHead(status, status === 405 ? { connection: "close", allow: "POST" } : { connection: "close" }).end(() => request.socket.destroy());
    if (!authorised(request.headers.authorization)) return drop(403);
    if (request.headers.host !== `127.0.0.1:${port}` || request.headers.origin !== undefined) return drop(403);
    if (request.url !== "/mcp") return drop(404);
    if (request.method !== "POST") return drop(405);
    if (Number(request.headers["content-length"]) > BODY_LIMIT) return drop(413);
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      if (size > BODY_LIMIT) return;
      size += chunk.length;
      if (size > BODY_LIMIT) drop(413);
      else chunks.push(chunk);
    });
    request.on("end", () => void (size <= BODY_LIMIT && answer(Buffer.concat(chunks), response)));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  server.on("error", () => undefined);
  port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    ready: (on = true) => void (ready = on),
    close: async () => {
      closed = true;
      ready = false;
      const done = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await done;
    },
  };
}

/**
 * The probe's tool (TB-054b 3.6): a browser with no account, opened at the first call that needs it, on the probe's own
 * allowed origin; `close` also ends that browser. Throws `browser-missing` when no Chrome or Edge is found.
 */
export async function probeBrowserTool(dataDir: string, allowedOrigins: string[], find: typeof findBrowser = findBrowser) {
  const executablePath = await find(process.env);
  if (!executablePath) throw new Error("browser-missing");
  const lines: ToolLogLine[] = [];
  const controller = new AbortController();
  let opening: Promise<AgentBrowser> | undefined;
  const tool = await startBrowserTool({
    allowedOrigins,
    browser: () =>
      (opening ??= openAgentBrowser(dataDir, { executablePath, baseUrl: allowedOrigins[0] ?? "", allowedOrigins }, controller.signal, (line) =>
        lines.push({ event: "request-blocked", ...line }),
      )),
    log: (line) => void lines.push(line),
    // The probe holds no secret.
    redact: (text) => text,
  });
  return {
    mcp: { url: tool.url, token: tool.token },
    ready: tool.ready,
    log: () => [...lines],
    close: async () => {
      controller.abort();
      await tool.close();
      await (await opening?.catch(() => undefined))?.end();
    },
  };
}
