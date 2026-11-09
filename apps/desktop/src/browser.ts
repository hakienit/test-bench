// Manual browser (TB-053, ADR 0037): the pure parts of the view in the dashboard window, tested without Electron. The
// server drives the view over the IPC channel; every message it sends is checked here field by field.

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserEnvironment {
  name: string;
  baseUrl: string;
  /** Normalised http(s) origins; the base URL's origin is one of them (core adds it). */
  allowedOrigins: string[];
}

/** The six messages the server sends; anything else is ignored. */
export type BrowserCommand =
  | { type: "browser-open"; session: string; environment: BrowserEnvironment }
  | { type: "browser-navigate"; session: string; url: string }
  | { type: "browser-reload"; session: string }
  | { type: "browser-layout"; session: string; bounds: Bounds | null }
  | { type: "browser-end" }
  | { type: "browser-capture"; id: number; session: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_URL = 2000;
const MAX_COORDINATE = 20_000;

const httpUrl = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_URL && URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol);
const origin = (value: unknown): value is string => httpUrl(value) && new URL(value).origin === value;
const coordinate = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_COORDINATE;

function environment(value: unknown): BrowserEnvironment | null {
  const e = value as Partial<Record<keyof BrowserEnvironment, unknown>> | null;
  if (typeof e !== "object" || e === null) return null;
  if (typeof e.name !== "string" || e.name.length === 0 || e.name.length > 40 || !httpUrl(e.baseUrl)) return null;
  const list = e.allowedOrigins;
  if (!Array.isArray(list) || list.length < 1 || list.length > 50 || !list.every(origin)) return null;
  return { name: e.name, baseUrl: e.baseUrl, allowedOrigins: [...list] };
}

function bounds(value: unknown): Bounds | null | undefined {
  if (value === null) return null;
  const b = value as Partial<Record<keyof Bounds, unknown>>;
  if (typeof b !== "object" || ![b.x, b.y, b.width, b.height].every(coordinate)) return undefined;
  return { x: b.x as number, y: b.y as number, width: b.width as number, height: b.height as number };
}

/** The server's message as a command, or null when its type is unknown or a field is missing, of the wrong type or too large. */
export function browserCommand(message: unknown): BrowserCommand | null {
  const m = message as Record<string, unknown> | null;
  if (typeof m !== "object" || m === null || typeof m.type !== "string") return null;
  if (m.type === "browser-end") return { type: "browser-end" };
  const session = m.session;
  if (typeof session !== "string" || !UUID.test(session)) return null;
  switch (m.type) {
    case "browser-open": {
      const env = environment(m.environment);
      return env && { type: "browser-open", session, environment: env };
    }
    case "browser-navigate":
      // Any http(s) address; whether its origin is allowed is decided by allowedTop, which reports a refusal.
      return httpUrl(m.url) ? { type: "browser-navigate", session, url: m.url } : null;
    case "browser-reload":
      return { type: "browser-reload", session };
    case "browser-layout": {
      const rect = bounds(m.bounds);
      return rect === undefined ? null : { type: "browser-layout", session, bounds: rect };
    }
    case "browser-capture":
      return Number.isSafeInteger(m.id) ? { type: "browser-capture", id: m.id as number, session } : null;
    default:
      return null;
  }
}

/** The top frame may show only an http(s) page of an allowed origin: no file:, data:, javascript:, blob: or custom scheme. */
export const allowedTop = (url: string, origins: readonly string[]) =>
  URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol) && origins.includes(new URL(url).origin);

/** The origin a refusal names: an http(s) origin, else null (another scheme has no origin worth showing). */
export const blockedOrigin = (url: string) =>
  URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol) ? new URL(url).origin : null;

const LOOPBACK = new Set(["localhost", "[::1]", "[::]", "0.0.0.0"]);
// URL writes ::ffff:127.0.0.1 as [::ffff:7f00:1]: the IPv4-mapped form of 127/8.
const MAPPED_LOOPBACK = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/;

/** A request that would reach the local Test Bench server (`origin` is `http://127.0.0.1:<port>`) by any loopback name. */
export function testBenchRequest(url: string, origin: string): boolean {
  if (!URL.canParse(url)) return false;
  const target = new URL(url);
  // URL already lower-cases the host and writes 127.1 or 2130706433 as 127.0.0.1; a name may still end in a dot.
  const host = target.hostname.replace(/\.$/, "");
  if (MAPPED_LOOPBACK.test(host)) return target.port === new URL(origin).port;
  return target.port === new URL(origin).port && (LOOPBACK.has(host) || host.startsWith("127.") || host.endsWith(".localhost"));
}

/** The page rectangle (CSS pixels) in window pixels: times the zoom factor, rounded, inside the content area. */
export function placeBounds(rect: Bounds, zoom: number, content: { width: number; height: number }): Bounds {
  const scale = (value: number) => Math.round(value * (Number.isFinite(zoom) && zoom > 0 ? zoom : 1));
  const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), Math.max(max, 0));
  const x = clamp(scale(rect.x), content.width);
  const y = clamp(scale(rect.y), content.height);
  return { x, y, width: clamp(scale(rect.width), content.width - x), height: clamp(scale(rect.height), content.height - y) };
}

/** Chromium's error name of a failed top-frame load, or null when it is no error to show. */
export function loadError(code: number, description: string): string | null {
  // -3 aborted: a newer navigation replaced it. -20 blocked by client: the origin lock refused it and reported it already.
  if (code === -3 || code === -20) return null;
  return /^ERR_[A-Z0-9_]{1,60}$/.test(description) ? description : "ERR_FAILED";
}

// Shown in a password field's place: no text, no dots, no caret. "user" origin, so a page's own !important loses. A text
// input that says it holds a password (a "show password" toggle turns the type to text) is hidden too.
export const HIDE_PASSWORDS =
  'input[type="password"],input[autocomplete~="current-password" i],input[autocomplete~="new-password" i]' +
  "{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;caret-color:transparent!important}";

/** Script that adds the hiding style to a frame's document. Only the main frame can take a "user" origin sheet (insertCSS). */
export const addHidingStyle = (css: string) =>
  `(() => { const s = document.createElement("style"); s.setAttribute("data-tb-hide", ""); s.textContent = ${JSON.stringify(css)}; (document.head || document.documentElement).append(s); })()`;
export const REMOVE_HIDING_STYLE = 'document.querySelectorAll("style[data-tb-hide]").forEach((s) => s.remove())';

export interface ConsoleLine {
  text: string;
  source: string | null;
  line: number | null;
}

export interface RequestLine {
  method: string;
  url: string;
  status: number | null;
  resourceType: string;
  error: string | null;
}

export interface Drained {
  console: { lines: ConsoleLine[]; more: number };
  requests: { lines: RequestLine[]; more: number };
}

export const MAX_LINES = 50;
/** The server refuses a request line whose address is longer (apps/server/src/browser.ts). */
export const MAX_REQUEST_URL = 100_000;
const cut = (value: string, max: number) => value.slice(0, max);

/** Console errors and failed requests since the last capture: the first 50 of each, and how many more came. */
export class Buffers {
  private console: ConsoleLine[] = [];
  private requests: RequestLine[] = [];
  private consoleMore = 0;
  private requestsMore = 0;

  addConsole(text: string, source: string, line: number) {
    if (this.console.length >= MAX_LINES) return void this.consoleMore++;
    this.console.push({ text: cut(text, 4000), source: source ? cut(source, 2000) : null, line: Number.isSafeInteger(line) && line >= 0 ? line : null });
  }

  addRequest(method: string, url: string, status: number | null, resourceType: string, error: string | null) {
    // No cut of the address here: the server hides secrets first and cuts after, so no half secret survives. An address
    // beyond the server's bound would fail the whole capture, so it only counts as one of the "more".
    if (this.requests.length >= MAX_LINES || url.length > MAX_REQUEST_URL) return void this.requestsMore++;
    this.requests.push({
      method: cut(method, 16), url, status: Number.isSafeInteger(status) ? status : null,
      resourceType: cut(resourceType, 32), error: error === null ? null : cut(error, 100),
    });
  }

  /** What was gathered, and an empty buffer for the next step. */
  drain(): Drained {
    const drained = { console: { lines: this.console, more: this.consoleMore }, requests: { lines: this.requests, more: this.requestsMore } };
    this.console = [];
    this.requests = [];
    this.consoleMore = this.requestsMore = 0;
    return drained;
  }
}

/** The part of Electron's NativeImage the screenshot needs. */
export interface Image {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number }): Image;
  toJPEG(quality: number): Buffer;
}

export const MAX_WIDTH = 1600;
// 1 MB as the spec says, so it is within the server's limit whether that counts 10^6 or 2^20 bytes.
export const MAX_JPEG = 1_000_000;
const QUALITIES = [80, 65, 50, 35, 20];

/** The screenshot as JPEG at most 1600 px wide and 1 MB: falling quality, then once at 1024 px wide; null when empty or too large. */
export function fitJpeg(image: Image): Buffer | null {
  if (image.isEmpty()) return null;
  const width = (target: number) => (image.getSize().width > target ? image.resize({ width: target }) : image);
  const scaled = width(MAX_WIDTH);
  for (const quality of QUALITIES) {
    const jpeg = scaled.toJPEG(quality);
    if (jpeg.length <= MAX_JPEG) return jpeg;
  }
  const last = width(1024).toJPEG(QUALITIES.at(-1)!);
  return last.length <= MAX_JPEG ? last : null;
}
