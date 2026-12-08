import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect, type Socket } from "node:net";
import { join, win32 } from "node:path";
import type { Duplex } from "node:stream";
import { audit, getEnvironment, getTestAccount, requireTestAccountSecrets, safeEnvironment, type TestAccount } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import type { BrowserContext, Page } from "playwright-core";
import type { Handler } from "./api.ts";
import { HttpError } from "./http.ts";
import { localOnly } from "./share.ts";

// Environment sign-in check (TB-054a, ADR 0074), local mode only: Test Bench signs in to a non-production environment
// with its test account in its own browser over a pipe, saves the state, then a second fresh browser must be signed in
// from that state. Everything lives in `<data dir>/sign-in/<token>/`, made before the first launch and removed only once
// both browsers are gone, so a folder left there is the only witness of a crash: the next start kills what holds its
// token and removes it. No URL, page text, Playwright message, cookie or value reaches the answer, the audit or stderr.

/** Milliseconds; a plain mutable object so in-process tests can lower them and restore them after. */
export const SIGN_IN_LIMITS = { totalMs: 90_000, navigationMs: 30_000, fieldMs: 10_000, markerMs: 20_000 };
/** After a stop or the total limit, how long a drive may take to end before its browser is killed by its token and the check ends anyway. */
export const SIGN_IN_GRACE = { ms: 15_000 };

export type Outcome = { signedIn: true } | { signedIn: false; code: string; field?: string };
/** Drives the browsers inside `run`; resolves once it closed every browser it started (`closed: false` when a close failed). */
export type Drive = (run: string, signal: AbortSignal) => Promise<{ outcome: Outcome; closed: boolean }>;

const TOKEN = /^[0-9a-f]{16}$/;
const failed = (code: string, field?: string): Outcome => (field ? { signedIn: false, code, field } : { signedIn: false, code });

/** The one check this server runs; `done` resolves once its run folder is handled and the claim released. */
let current: { controller: AbortController; done: Promise<void> } | null = null;
/** Set by the server's stop, for the life of the process: no check starts after it. */
let stopping = false;

export const checkSignIn: Handler = localOnly(async (c, [id]) => {
  const environment = getEnvironment(c.db, id!);
  const account = getTestAccount(c.db, environment.id);
  if (!account) throw new HttpError(409, "test-account-missing");
  if (environment.production) throw new HttpError(409, "production-blocked-for-ai");
  // Cleared by a later change of base URL, allowed origins or production mark: the admin confirms again first.
  if (!account.confirmedAt) throw new HttpError(409, "confirmation-required");
  requireTestAccountSecrets(c.db, environment.projectId, environment.id, account.usernameSecret, account.passwordSecret);
  const outcome = await claimed(c.dataDir, async () => {
    const executablePath = await findBrowser(process.env);
    if (!executablePath) throw new HttpError(409, "browser-missing");
    // Again, with no await before the read: an environment secret removed meanwhile would resolve to the project-wide one of that name.
    requireTestAccountSecrets(c.db, environment.projectId, environment.id, account.usernameSecret, account.passwordSecret);
    const values = c.vault.resolve(environment.projectId, environment.id, [account.usernameSecret, account.passwordSecret]);
    const username = values.get(account.usernameSecret)!.value;
    const password = values.get(account.passwordSecret)!.value;
    const target = { executablePath, baseUrl: environment.baseUrl, allowedOrigins: environment.allowedOrigins, account, username, password };
    return (run, signal) => drive(run, signal, target);
  });
  audit(c.db, "environment.sign-in-check", environment.id, {
    projectId: environment.projectId,
    environment: environment.name,
    signedIn: outcome.signedIn,
    code: outcome.signedIn ? null : outcome.code,
  });
  return outcome;
});

/** Claims the one check slot (no await before the claim), runs `prepare`, then the drive in a fresh run folder. */
export async function claimed(dataDir: string, prepare: () => Promise<Drive>): Promise<Outcome> {
  if (current || stopping) throw new HttpError(409, "check-running");
  const controller = new AbortController();
  let release!: () => void;
  current = { controller, done: new Promise((resolve) => (release = resolve)) };
  try {
    const run = await prepare();
    if (controller.signal.aborted) return failed("browser-failed");
    return await inRunFolder(dataDir, run, controller);
  } finally {
    current = null;
    release();
  }
}

/** A fresh `<data>/sign-in/<16 hex>/` (0700), made before any launch: the start sweep finds a crashed run by that token. */
async function runFolder(dataDir: string) {
  const root = join(dataDir, "sign-in");
  await mkdir(root, { recursive: true, mode: 0o700 });
  // On Windows the data directory's owner-only ACL is inherited.
  if (process.platform !== "win32") await chmod(root, 0o700);
  const token = randomBytes(8).toString("hex");
  const folder = join(root, token);
  await mkdir(folder, { mode: 0o700 });
  return { token, folder };
}

/** Removes a run folder once its browsers are gone; one that may still live (`closed: false`) is killed by its token first. */
async function settleRun(folder: string, token: string, closed: boolean) {
  // A browser that may still live would keep its profile in use: end it before removing the folder.
  if (!closed) await killTokens([token]);
  if (await removeRun(folder)) return true;
  await killTokens([token]);
  if (await removeRun(folder)) return true;
  leftover(token);
  return false;
}

async function inRunFolder(dataDir: string, run: Drive, controller: AbortController): Promise<Outcome> {
  const { token, folder } = await runFolder(dataDir);
  const timer = setTimeout(() => controller.abort("timeout"), SIGN_IN_LIMITS.totalMs);
  // A drive still stuck a grace period after the abort is left behind as unclosed: the kill below ends its browser, so
  // Playwright's pipe closes and its calls fail. A hung browser never holds the slot or the server's stop.
  let grace: NodeJS.Timeout | undefined;
  const given = new Promise<{ outcome: Outcome; closed: boolean }>((resolve) => {
    const start = () => (grace = setTimeout(() => resolve({ outcome: failed("browser-failed"), closed: false }), SIGN_IN_GRACE.ms));
    // A stop during the folder's creation above has already fired.
    if (controller.signal.aborted) start();
    else controller.signal.addEventListener("abort", start, { once: true });
  });
  let closed = false;
  try {
    const ran = await Promise.race([run(folder, controller.signal).catch(() => ({ outcome: failed("browser-failed"), closed: false })), given]);
    closed = ran.closed;
    if (controller.signal.aborted) return failed(controller.signal.reason === "timeout" ? "timeout" : "browser-failed");
    return ran.outcome;
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    await settleRun(folder, token, closed);
  }
}

/** Ends the running check, if any, and waits until its browsers are gone and its folder handled. False when none ran. */
export async function stopSignIn(): Promise<boolean> {
  stopping = true;
  if (!current) return false;
  current.controller.abort("stop");
  await current.done;
  return true;
}

/** Before listen, local mode: a leftover run folder means a crash; what holds its token is killed, then it is removed. */
export async function sweepSignIn(dataDir: string, find: (tokens: string[]) => Promise<number[]> = findPids): Promise<void> {
  const root = join(dataDir, "sign-in");
  // Only our own 16-hex names ever reach a command.
  const tokens = (await readdir(root).catch(() => [])).filter((name) => TOKEN.test(name));
  if (tokens.length === 0) return;
  for (const pid of await find(tokens).catch(() => [])) await killPid(pid);
  for (const token of tokens) if (!(await removeRun(join(root, token)))) leftover(token);
}

// Retries EBUSY and EPERM (Windows keeps a dying browser's files open a moment), linear backoff of 0.3 s up to 4.5 s.
export const removeRun = (folder: string, remove = rm) => remove(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).then(() => true, () => false);
const leftover = (token: string) => process.stderr.write(`sign-in: leftover run folder kept ${token}\n`);

async function killTokens(tokens: string[]) {
  for (const pid of await findPids(tokens).catch(() => [])) await killPid(pid);
}

const system32 = (exe: string) => win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);

/** Runs a command and resolves with its standard output; a parameter of the process search and kill, so tests see the commands. */
export type Runner = (file: string, args: string[]) => Promise<string>;

const output: Runner = (file, args) =>
  new Promise<string>((resolve, reject) =>
    execFile(file, args, { timeout: 15_000, windowsHide: true, env: safeEnvironment(process.env), maxBuffer: 64 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    ),
  );

/** `ps -o pid= -o args=` lines: the pids whose arguments hold one of the tokens. */
export function pidsFromPs(text: string, tokens: string[]): number[] {
  return text.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    return match && tokens.some((token) => match[2]!.includes(token)) ? [Number(match[1])] : [];
  });
}

/** One pid per line, as the PowerShell search prints them. */
export const pidsFromLines = (text: string): number[] => text.split(/\r?\n/).flatMap((line) => (/^\s*\d+\s*$/.test(line) ? [Number(line)] : []));

/** The search for Windows; its own process is left out, as its command line holds the tokens too. */
export const powershellSearch = (tokens: string[]) =>
  `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and (${tokens.map((token) => `$_.CommandLine -like '*${token}*'`).join(" -or ")}) } | ForEach-Object { $_.ProcessId }`;

export async function findPids(tokens: string[], run: Runner = output, platform = process.platform): Promise<number[]> {
  if (tokens.some((token) => !TOKEN.test(token))) return [];
  if (platform === "win32")
    return pidsFromLines(await run(system32("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", powershellSearch(tokens)]));
  return pidsFromPs(await run("ps", ["-A", "-ww", "-o", "pid=", "-o", "args="]), tokens);
}

/** Every match is killed by itself: a child that carries the profile path is reached even when its root is gone. */
export async function killPid(pid: number, run: Runner = output, platform = process.platform) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  if (platform === "win32") return void (await run(system32("taskkill.exe"), ["/PID", String(pid), "/T", "/F"]).catch(() => undefined));
  // Playwright starts the browser detached on POSIX, so it leads its own group.
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** `host:port` of an http(s) URL with its default port, the host as it is dialled (no IPv6 brackets); null for anything else. */
export function endpoint(url: string) {
  if (!URL.canParse(url)) return null;
  const { protocol, hostname, port } = new URL(url);
  const number = port || { "http:": "80", "https:": "443" }[protocol];
  return number ? { key: `${hostname}:${number}`, host: hostname.replace(/^\[(.*)\]$/, "$1"), port: Number(number) } : null;
}

/**
 * The browser's only way out (`--proxy-server`): plain HTTP is forwarded and CONNECT tunnelled only to the host:port of a
 * listed origin; anything else, the browser's own background traffic included, answers 403 and opens no connection.
 * Catches what the route and CDP gates do not see: WebSockets, workers and shared workers. Listens on 127.0.0.1; logs nothing.
 * `onBlock` gets the refused `host:port` only (`unknown` when there is none), never a path or query.
 */
export async function originProxy(origins: string[], onBlock?: (endpoint: string) => void): Promise<{ server: string; close: () => void }> {
  const allowed = new Set(origins.flatMap((origin) => endpoint(origin)?.key ?? []));
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  };
  const target = (url: string) => {
    const found = endpoint(url);
    if (found && allowed.has(found.key)) return found;
    onBlock?.(found?.key ?? "unknown");
    return null;
  };
  const server = createServer((request, response) => {
    response.on("error", () => undefined);
    const url = request.url ?? "";
    const to = target(url.startsWith("http://") ? url : "");
    if (!to) return void response.writeHead(403).end();
    const { "proxy-connection": _, "proxy-authorization": __, ...headers } = request.headers;
    const { pathname, search } = new URL(url);
    const upstream = httpRequest({ host: to.host, port: to.port, method: request.method, path: pathname + search, headers, agent: false }, (answer) => {
      try {
        response.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
      } catch {
        // A status or header the server cannot answer with (status 099, for one) would throw out of this callback.
        return void response.destroy();
      }
      answer.pipe(response);
    });
    upstream.on("socket", track);
    upstream.on("error", () => (response.headersSent ? response.destroy() : response.writeHead(502).end()));
    request.pipe(upstream);
  });
  server.on("connection", track);
  server.on("connect", (request, client: Duplex, head: Buffer) => {
    const to = target("http://" + (request.url ?? ""));
    if (!to) return void client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const upstream: Socket = connect(to.port, to.host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    track(upstream);
    upstream.once("close", () => client.destroy());
    client.once("close", () => upstream.destroy());
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  server.on("error", () => undefined);
  let open = true;
  return {
    server: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => {
      if (!open) return;
      open = false;
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

/** Turns off the password manager, its leak check (it sends a derived form of the typed name and password to the vendor) and autofill. */
const PREFERENCES = JSON.stringify({
  credentials_enable_service: false,
  profile: { password_manager_enabled: false, password_manager_leak_detection: false },
  autofill: { enabled: false, profile_enabled: false, credit_card_enabled: false },
  // Second control next to the launch switch: WebRTC sends no UDP around the proxy.
  webrtc: { ip_handling_policy: "disable_non_proxied_udp" },
  // No prefetch or preconnect: the browser opens no connection the page did not ask for.
  net: { network_prediction_options: 2 },
});

/**
 * A request a gate refused: the layer, the origin (`host:port` for the proxy) and whether it was a redirect hop; never a
 * path or query. `count` is only on the agent browser's closing line for a proxy `host:port` refused more than once: the total.
 */
export type BlockLine = { layer: "route" | "fetch" | "proxy"; origin: string; redirect: boolean; count?: number };

/** The check's failure codes (and `field`), thrown by the launch and by `openAgentBrowser`. */
export class SignInFailure extends Error {
  readonly code: string;
  readonly field?: string;
  constructor(code: string, field?: string) {
    super(code);
    this.code = code;
    this.field = field;
  }
}

interface Target {
  executablePath: string;
  baseUrl: string;
  allowedOrigins: string[];
  account: TestAccount;
  username: string;
  password: string;
}

const originOf = (url: string) => (URL.canParse(url) ? new URL(url).origin : "null");

type Launched = Awaited<ReturnType<typeof launch>>;

/**
 * The one launch of the check and of the agent's browser (ADR 0076 decision 3), so arguments and Preferences cannot drift
 * apart. `started` gets the context as soon as it runs, before the gates are set: a failure after it is closed by the caller.
 */
async function launch(
  run: string,
  profile: string,
  o: { executablePath: string; allowedOrigins: string[]; proxy: string; signal: AbortSignal; started: (context: BrowserContext) => void; onBlock?: (line: BlockLine) => void },
) {
  // Loaded here, never at start: main.ts has removed DEBUG and every other variable by then, so no Playwright log prints a value.
  const { chromium } = await import("playwright-core");
  // Nothing more is written to the run folder once the run is stopped: it may already be removed.
  if (o.signal.aborted) throw new SignInFailure("browser-failed");
  const allowed = new Set(o.allowedOrigins);
  await mkdir(join(run, profile, "Default"), { recursive: true, mode: 0o700 });
  await writeFile(join(run, profile, "Default", "Preferences"), PREFERENCES, { mode: 0o600 });
  const launching = chromium.launchPersistentContext(join(run, profile), {
    executablePath: o.executablePath,
    // `<-loopback>` sends loopback through the proxy too; set here so no variable of Playwright's can turn it off.
    proxy: { server: o.proxy, bypass: "<-loopback>" },
    // WebRTC may not send UDP around the proxy. The `--force-` form has no effect on Chrome 158 (measured).
    args: ["--webrtc-ip-handling-policy=disable_non_proxied_udp"],
    headless: true,
    chromiumSandbox: true,
    artifactsDir: join(run, "artifacts"),
    env: safeEnvironment(process.env),
    // The server's own shutdown closes the browser; Playwright's handlers would kill and exit first.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    serviceWorkers: "block",
    acceptDownloads: false,
    timeout: SIGN_IN_LIMITS.navigationMs,
  });
  // A stop does not wait out the launch limit (a browser that never answers the pipe holds it 30 s): the launch fails at
  // once, the caller kills the browser by its token, and a context that still arrives late is closed.
  let onAbort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new SignInFailure("browser-failed"));
    if (o.signal.aborted) onAbort();
    else o.signal.addEventListener("abort", onAbort, { once: true });
  });
  const context = await Promise.race([launching, stopped])
    .catch(() => {
      void launching.then((late) => late.close().catch(() => undefined), () => undefined);
      throw new SignInFailure("browser-failed");
    })
    .finally(() => o.signal.removeEventListener("abort", onAbort));
  o.started(context);
  // A launch that ends after a stop or the timer: closed by the caller.
  if (o.signal.aborted) throw new SignInFailure("browser-failed");
  const page = context.pages()[0] ?? (await context.newPage());
  context.on("page", (other) => void (other !== page && other.close().catch(() => undefined)));
  let blocked = false;
  // A frame inside the page may load only the page's own origin: a frame of another site runs in another process,
  // where the gate below does not see its redirects.
  const allowedFor = (url: string, document: boolean, mainFrame: boolean) =>
    allowed.has(originOf(url)) && (!document || mainFrame || originOf(url) === originOf(page.url()));
  // First request of every page and frame: only the first page, only listed origins.
  await context.route("**/*", (route) => {
    const request = route.request();
    let frame = null;
    try {
      frame = request.frame();
    } catch {
      // A service worker's request has no frame; they are blocked anyway.
    }
    const mainFrame = frame === page.mainFrame();
    const ok = frame?.page() === page && allowedFor(request.url(), request.isNavigationRequest(), mainFrame);
    if (!ok && mainFrame && request.isNavigationRequest()) blocked = true;
    if (!ok) o.onBlock?.({ layer: "route", origin: originOf(request.url()), redirect: false });
    (ok ? route.continue() : route.abort("blockedbyclient")).catch(() => undefined);
  });
  // Every hop of the page's requests: `route` does not see redirects, so a 307 on the password POST to an origin off
  // the list would carry the body there. A failure here fails the check before anything is typed.
  const cdp = await context.newCDPSession(page);
  const main = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
  cdp.on("Fetch.requestPaused", (event) => {
    const document = event.resourceType === "Document";
    const ok = event.request.url.startsWith("data:") || allowedFor(event.request.url, document, event.frameId === main);
    if (!ok && document && event.frameId === main) blocked = true;
    if (!ok) o.onBlock?.({ layer: "fetch", origin: originOf(event.request.url), redirect: event.redirectedRequestId !== undefined });
    void cdp
      .send(ok ? "Fetch.continueRequest" : "Fetch.failRequest", ok ? { requestId: event.requestId } : { requestId: event.requestId, errorReason: "BlockedByClient" })
      .catch(() => undefined);
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  /** Before each typed value, the click and the saved state: the page is on a listed origin and never left them. */
  const gate = () => {
    if (blocked || !allowed.has(originOf(page.url()))) throw new SignInFailure("origin-blocked");
  };
  const goto = (url: string) =>
    page.goto(url, { waitUntil: "domcontentloaded", timeout: SIGN_IN_LIMITS.navigationMs }).catch(() => {
      throw new SignInFailure(blocked ? "origin-blocked" : "environment-unreachable");
    });
  const marker = (selector: string, code: string) =>
    page
      .locator(selector)
      .waitFor({ state: "visible", timeout: SIGN_IN_LIMITS.markerMs })
      .catch(() => {
        throw new SignInFailure(blocked ? "origin-blocked" : code);
      });
  return {
    context,
    page,
    gate,
    goto,
    marker,
    blocked: () => blocked,
    // The latch starts again with each navigate the agent asks for (ADR 0076 decision 3); the check never resets it.
    resetBlocked: () => void (blocked = false),
    allowedHere: () => !blocked && allowed.has(originOf(page.url())),
  };
}

type Session = ReturnType<typeof session>;

/**
 * The browsers of one run folder and their proxy. Each close is bounded (a close that hangs counts as failed, and the
 * token kill ends that browser) and runs once: Playwright's second `close()` returns at once, before the browser is gone.
 * A browser closed by anything else marks the run lost. An abort closes the proxy and every browser; `stuck` runs when one
 * of those closes failed, so the caller can kill by token and a pending call fails with the browser's pipe.
 */
function session(run: string, signal: AbortSignal, executablePath: string, allowedOrigins: string[], onBlock?: (line: BlockLine) => void, stuck?: () => void) {
  const contexts = new Set<BrowserContext>();
  const ending = new Map<BrowserContext, Promise<boolean>>();
  let lost = false;
  let unclosed = false;
  let proxy: { server: string; close: () => void } | undefined;
  const closing = async (context: BrowserContext) => {
    let timer: NodeJS.Timeout | undefined;
    const ok = await Promise.race([
      context.close().then(() => true, () => false),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), 10_000))),
    ]);
    clearTimeout(timer);
    contexts.delete(context);
    if (!ok) unclosed = true;
    return ok;
  };
  const close = (context: BrowserContext) => {
    if (!ending.has(context)) ending.set(context, closing(context));
    return ending.get(context)!;
  };
  const closeAll = () => Promise.all([...contexts].map(close));
  const onAbort = () => (proxy?.close(), void closeAll().then((done) => done.includes(false) && stuck?.()));
  signal.addEventListener("abort", onAbort, { once: true });
  return {
    close,
    lost: () => lost,
    /** False once any close failed or timed out. */
    closed: () => !unclosed,
    start: async () => {
      proxy = await originProxy(allowedOrigins, onBlock && ((origin) => onBlock({ layer: "proxy", origin, redirect: false })));
    },
    open: async (profile: string) => {
      if (!proxy) throw new SignInFailure("browser-failed");
      let started = false;
      return launch(run, profile, {
        executablePath,
        allowedOrigins,
        proxy: proxy.server,
        signal,
        onBlock,
        started: (context) => {
          started = true;
          contexts.add(context);
          context.on("close", () => {
            if (!ending.has(context)) lost = true;
          });
        },
      }).catch((error: unknown) => {
        // A launch that failed or timed out before handing over its context can leave the browser running (measured with
        // a browser that never answers the pipe): counted as unclosed, so the run's token kill ends it.
        if (!started) unclosed = true;
        throw error;
      });
    },
    detach: () => signal.removeEventListener("abort", onAbort),
    /** Closes every browser still open, then the proxy. */
    shut: async () => {
      await closeAll();
      proxy?.close();
    },
  };
}

/** Phase one signs in and saves the state (0600); phase two is a fresh browser, signed in only by that state (criterion 19). */
async function signIn(s: Session, run: string, target: { baseUrl: string; account: TestAccount; username: string; password: string }) {
  const { account } = target;
  const step = (field: "usernameField" | "passwordField" | "submitButton", work: () => Promise<unknown>) =>
    work().catch(() => {
      throw new SignInFailure("field-not-found", field);
    });
  const one = await s.open("a");
  await one.goto(new URL(account.signInPath, target.baseUrl).href);
  one.gate();
  await step("usernameField", () => one.page.locator(account.usernameField).fill(target.username, { timeout: SIGN_IN_LIMITS.fieldMs }));
  one.gate();
  await step("passwordField", () => one.page.locator(account.passwordField).fill(target.password, { timeout: SIGN_IN_LIMITS.fieldMs }));
  one.gate();
  // Not waiting for the navigation the click starts: a slow landing page is the marker's wait, not a missing button.
  await step("submitButton", () => one.page.locator(account.submitButton).click({ timeout: SIGN_IN_LIMITS.fieldMs, noWaitAfter: true }));
  await one.marker(account.signedInMarker, "marker-not-found");
  one.gate();
  const state = join(run, "state.json");
  const saved = await one.context.storageState();
  // Owner-only: it holds the session.
  await writeFile(state, JSON.stringify(saved), { mode: 0o600 });
  const landing = one.page.url();
  if (!(await s.close(one.context))) throw new SignInFailure("browser-failed");
  const two = await s.open("b");
  await two.context.setStorageState(state);
  await two.goto(landing);
  await two.marker(account.signedInMarker, "state-not-accepted");
  two.gate();
  return { two, saved };
}

/** The two phases with playwright-core. Exported for its own browser test; the route calls it through `claimed`. */
export async function drive(run: string, signal: AbortSignal, target: Target): Promise<{ outcome: Outcome; closed: boolean }> {
  const s = session(run, signal, target.executablePath, target.allowedOrigins);
  let outcome: Outcome;
  try {
    await s.start();
    await signIn(s, run, target);
    outcome = { signedIn: true };
  } catch (error) {
    outcome = !s.lost() && error instanceof SignInFailure ? failed(error.code, error.field) : failed("browser-failed");
  } finally {
    s.detach();
  }
  await s.shut();
  return { outcome, closed: s.closed() };
}

export interface AgentBrowser {
  page: Page;
  /** The page is on a listed origin and no main-frame hop was blocked since the last resetBlocked(). */
  allowedHere(): boolean;
  blocked(): boolean;
  /** Called by the tool at the start of each navigate (ADR 0076 decision 3). */
  resetBlocked(): void;
  /**
   * Values of the saved state's cookies and storage items that are 8 characters or longer, for the redactor; empty
   * without an account. The floor keeps values like "dark" or "false" from masking page text.
   */
  stateValues: string[];
  /** Fires once when the browser or its page closes without end(): the job ends `browser-crashed`. */
  onLost(listener: () => void): void;
  /** Closes the browser (bounded 10 s), closes the proxy, kills by token when the close failed, removes the run folder. */
  end(): Promise<{ closed: boolean; removed: boolean }>;
}

/**
 * The browser's own background traffic hits the proxy again and again (measured: about 9 refusals at launch, then 2 every
 * 4 s), which would push real blocks out of a capped log: one line per proxy host:port, then `totals()` writes one line
 * with the count for each refused more than once. Route and fetch lines pass as they come.
 */
export function proxyLines(onBlock: (line: BlockLine) => void) {
  const refused = new Map<string, number>();
  return {
    report: (line: BlockLine) => {
      if (line.layer !== "proxy") return onBlock(line);
      const seen = refused.get(line.origin) ?? 0;
      refused.set(line.origin, seen + 1);
      if (!seen) onBlock(line);
    },
    totals: () => {
      for (const [origin, count] of refused) if (count > 1) onBlock({ layer: "proxy", origin, redirect: false, count });
      refused.clear();
    },
  };
}

/**
 * The agent's browser (TB-054b, ADR 0076 decision 3): with an account, phase two of the sign-in, left open once
 * `state.json` is deleted; without one (the probe), one browser that is not signed in. Same launch, gates and run folder
 * as the check, so `sweepSignIn` also ends a browser a crash left. Bounded by `SIGN_IN_LIMITS.totalMs` until it returns.
 * Throws `SignInFailure` with the check's codes once every browser, the proxy and the folder are gone.
 */
export async function openAgentBrowser(
  dataDir: string,
  target: { executablePath: string; baseUrl: string; allowedOrigins: string[]; account?: TestAccount; username?: string; password?: string },
  signal: AbortSignal,
  onBlock: (line: BlockLine) => void,
): Promise<AgentBrowser> {
  const { token, folder } = await runFolder(dataDir);
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), SIGN_IN_LIMITS.totalMs);
  const both = AbortSignal.any([signal, limit.signal]);
  const { report, totals } = proxyLines(onBlock);
  // A browser that does not close after the limit or a stop is killed: every pending Playwright call then fails.
  const s = session(folder, both, target.executablePath, target.allowedOrigins, report, () => void killTokens([token]));
  const state = join(folder, "state.json");
  let opened: Launched;
  let stateValues: string[] = [];
  try {
    await s.start();
    if (target.account) {
      const { account, baseUrl, username = "", password = "" } = target;
      const { two, saved } = await signIn(s, folder, { account, baseUrl, username, password });
      stateValues = [...saved.cookies.map((cookie) => cookie.value), ...saved.origins.flatMap((origin) => origin.localStorage.map((item) => item.value))].filter(
        (value) => value.length >= 8,
      );
      opened = two;
    } else opened = await s.open("a");
    // From here the session lives only in the open browser.
    await rm(state, { force: true });
    if (both.aborted || s.lost()) throw new SignInFailure("browser-failed");
  } catch (error) {
    const timedOut = limit.signal.aborted;
    clearTimeout(timer);
    s.detach();
    await s.shut();
    totals();
    await rm(state, { force: true }).catch(() => undefined);
    await settleRun(folder, token, s.closed());
    if (timedOut) throw new SignInFailure("timeout");
    throw !s.lost() && !signal.aborted && error instanceof SignInFailure ? error : new SignInFailure("browser-failed");
  }
  clearTimeout(timer);
  s.detach();
  const listeners: Array<() => void> = [];
  let lost = false;
  let ending = false;
  const lose = () => {
    if (lost || ending) return;
    lost = true;
    for (const listener of listeners) listener();
  };
  opened.context.on("close", lose);
  opened.page.on("close", lose);
  let ended: Promise<{ closed: boolean; removed: boolean }> | undefined;
  return {
    page: opened.page,
    allowedHere: opened.allowedHere,
    blocked: opened.blocked,
    resetBlocked: opened.resetBlocked,
    stateValues,
    onLost: (listener) => {
      listeners.push(listener);
      if (lost) listener();
    },
    end: () =>
      (ended ??= (async () => {
        ending = true;
        await s.shut();
        totals();
        // A browser that went away by itself may have left processes: they are found by the token.
        const closed = s.closed() && !lost;
        return { closed, removed: await settleRun(folder, token, closed) };
      })()),
  };
}
