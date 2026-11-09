// The manual browser relay (TB-053, ADR 0037). Local servers started by the desktop shell only: the page drives the view
// through the browser routes, this class forwards to the shell over the IPC channel and keeps the shell's latest state.
// The shell never receives a secret or a cycle id; every message from it is checked field by field and copied, so no
// field outside the contract (a header, a cookie, a body) can reach storage.
import { randomUUID } from "node:crypto";
import { CONTROL } from "@test-bench/core";

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserEnvironment {
  id: string;
  name: string;
  baseUrl: string;
  allowedOrigins: string[];
}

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

/** What the shell answers to a capture: the JPEG (base64) and what it buffered since the previous capture. */
export interface Captured {
  jpeg: string | null;
  console: { lines: ConsoleLine[]; more: number };
  requests: { lines: RequestLine[]; more: number };
}

export interface BrowserEvent {
  seq: number;
  kind: "window" | "download" | "origin";
  origin: string | null;
  at: string;
}

export interface BrowserState {
  open: boolean;
  cycleId: string | null;
  environment: { id: string; name: string; baseUrl: string } | null;
  url: string | null;
  loading: boolean;
  crashed: boolean;
  unresponsive: boolean;
  loadError: string | null;
  events: BrowserEvent[];
}

/** Sends one message to the shell; false when the channel is closed. */
export type Send = (message: Record<string, unknown>) => boolean;

const MiB = 1024 * 1024;
/** Base64 characters of a JPEG of at most 1 MiB. */
const MAX_JPEG = Math.ceil(MiB / 3) * 4;
const MAX_LINES = 50;
const EVENTS = 20;
/** The size bound of an address as received; it is cut to 4000 characters after redaction (`networkText`). */
const MAX_REQUEST_URL = 100_000;
const KINDS = new Set(["window", "download", "origin"]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const IDLE = { url: null, loading: false, crashed: false, unresponsive: false, loadError: null };

type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const string = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
/** A single-line string: no control characters. */
const plain = (value: unknown, max: number): value is string => string(value, max) && !CONTROL.test(value);
const orNull = (value: unknown, check: (value: unknown) => boolean) => value === null || check(value);
const integer = (value: unknown) => Number.isSafeInteger(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function consoleLines(value: unknown): Captured["console"] | null {
  if (!object(value) || !Array.isArray(value.lines) || value.lines.length > MAX_LINES || !count(value.more)) return null;
  const lines: ConsoleLine[] = [];
  for (const line of value.lines as unknown[]) {
    if (!object(line) || !string(line.text, 4000) || !orNull(line.source, (v) => string(v, 2000)) || !orNull(line.line, integer)) return null;
    lines.push({ text: line.text, source: line.source as string | null, line: line.line as number | null });
  }
  return { lines, more: value.more };
}

function requestLines(value: unknown): Captured["requests"] | null {
  if (!object(value) || !Array.isArray(value.lines) || value.lines.length > MAX_LINES || !count(value.more)) return null;
  const lines: RequestLine[] = [];
  for (const line of value.lines as unknown[]) {
    if (
      !object(line) ||
      !plain(line.method, 16) ||
      !string(line.url, MAX_REQUEST_URL) ||
      !orNull(line.status, integer) ||
      !plain(line.resourceType, 32) ||
      !orNull(line.error, (v) => string(v, 100))
    )
      return null;
    lines.push({ method: line.method, url: line.url, status: line.status as number | null, resourceType: line.resourceType, error: line.error as string | null });
  }
  return { lines, more: value.more };
}

/** The `browser-captured` message as a fresh object, or null when a field is outside the contract. */
export function parseCaptured(message: Fields): Captured | null {
  const jpeg = message.jpeg;
  if (jpeg !== null && !(typeof jpeg === "string" && jpeg.length <= MAX_JPEG && jpeg.length % 4 === 0 && BASE64.test(jpeg))) return null;
  const console = consoleLines(message.console);
  const requests = requestLines(message.requests);
  return console && requests ? { jpeg, console, requests } : null;
}

const flat = (text: string) => text.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, " ");
const cut = (text: string, max: number) => {
  const chars = [...text];
  return chars.length > max ? chars.slice(0, max).join("") : text;
};
const tail = (lines: string[], more: number) => (more > 0 ? [...lines, `+${more} more`] : lines).join("\n");

/**
 * The console errors as stored: each line redacted, then on one line, cut at 500 characters; at most 50 lines and
 * "+N more" for the rest. Null when there is nothing to store.
 */
export function consoleText(console: Captured["console"], redact: (text: string) => string): string | null {
  if (!console.lines.length && !console.more) return null;
  const kept = console.lines.slice(0, MAX_LINES);
  const lines = kept.map((line) => cut(flat(redact(line.text + (line.source ? ` (${line.source}${line.line === null ? "" : ":" + line.line})` : ""))), 500));
  return tail(lines, console.lines.length - kept.length + console.more);
}

/** Failed requests as stored: `<METHOD> <status or failed (<error>)> <resourceType> <url>`, redacted, then cut at 4000 characters; 50 and "+N more". */
export function networkText(requests: Captured["requests"], redact: (text: string) => string): string | null {
  if (!requests.lines.length && !requests.more) return null;
  const kept = requests.lines.slice(0, MAX_LINES);
  const lines = kept.map((line) => cut(flat(redact(`${line.method} ${line.status === null ? `failed (${line.error ?? "unknown"})` : line.status} ${line.resourceType} ${line.url}`)), 4000));
  return tail(lines, requests.lines.length - kept.length + requests.more);
}

interface Session {
  id: string;
  cycleId: string;
  environment: BrowserEnvironment;
}

interface Pending {
  session: string;
  done: (captured: Captured | null) => void;
  timer: NodeJS.Timeout;
}

/** One view app-wide: one session at a time, the shell's latest state, the last 20 blocked attempts, pending captures. */
export class BrowserRelay {
  readonly #send: Send;
  readonly #timeoutMs: number;
  #session: Session | null = null;
  #state: Omit<BrowserState, "open" | "cycleId" | "environment" | "events"> = { ...IDLE };
  #events: BrowserEvent[] = [];
  #seq = 0;
  #next = 0;
  readonly #captures = new Map<number, Pending>();

  constructor(send: Send, timeoutMs = 10_000) {
    this.#send = send;
    this.#timeoutMs = timeoutMs;
  }

  #post(message: Record<string, unknown>): boolean {
    try {
      return this.#send(message);
    } catch {
      // The channel closed meanwhile.
      return false;
    }
  }

  #settle(id: number, captured: Captured | null) {
    const pending = this.#captures.get(id);
    if (!pending) return;
    this.#captures.delete(id);
    clearTimeout(pending.timer);
    pending.done(captured);
  }

  #drop() {
    this.#session = null;
    this.#state = { ...IDLE };
    for (const id of [...this.#captures.keys()]) this.#settle(id, null);
  }

  /** The open session's cycle and environment, or null. */
  get session(): { cycleId: string; environmentId: string } | null {
    return this.#session && { cycleId: this.#session.cycleId, environmentId: this.#session.environment.id };
  }

  /** Starts a fresh session (the shell ends any other on a new session id). */
  open(cycleId: string, environment: BrowserEnvironment) {
    this.#drop();
    this.#events = [];
    const { id, name, baseUrl, allowedOrigins } = environment;
    this.#session = { id: randomUUID(), cycleId, environment: { id, name, baseUrl, allowedOrigins: [...allowedOrigins] } };
    this.#post({ type: "browser-open", session: this.#session.id, environment: { name, baseUrl, allowedOrigins } });
  }

  /**
   * The environment as read again: a new name is shown; a changed base URL or origin list ends the session, since the
   * shell's lock still holds the old origins. False when it ended.
   */
  refresh(environment: BrowserEnvironment): boolean {
    const session = this.#session;
    if (!session || session.environment.id !== environment.id) return false;
    if (session.environment.baseUrl !== environment.baseUrl || session.environment.allowedOrigins.join(" ") !== environment.allowedOrigins.join(" ")) {
      this.end();
      return false;
    }
    session.environment.name = environment.name;
    return true;
  }

  navigate(url: string) {
    if (this.#session) this.#post({ type: "browser-navigate", session: this.#session.id, url });
  }

  reload() {
    if (this.#session) this.#post({ type: "browser-reload", session: this.#session.id });
  }

  layout(bounds: Bounds | null) {
    if (this.#session) this.#post({ type: "browser-layout", session: this.#session.id, bounds });
  }

  /** Ends the session: the shell closes the view and clears its storage. */
  end() {
    if (!this.#session) return;
    this.#drop();
    this.#post({ type: "browser-end" });
  }

  /** Closing or deleting a cycle ends its session. */
  endCycle(cycleId: string) {
    if (this.#session?.cycleId === cycleId) this.end();
  }

  /** Deleting an environment, or turning its switch off or marking it production, ends its session. */
  endEnvironment(environmentId: string) {
    if (this.#session?.environment.id === environmentId) this.end();
  }

  /** The shell is gone: nothing to send, every pending capture answers null. */
  lost() {
    this.#drop();
  }

  /** Asks the shell for a capture of the open session; null when none is open, the channel closed or no answer came in time. */
  capture(): Promise<Captured | null> {
    const session = this.#session;
    if (!session) return Promise.resolve(null);
    return new Promise((done) => {
      const id = ++this.#next;
      this.#captures.set(id, { session: session.id, done, timer: setTimeout(() => this.#settle(id, null), this.#timeoutMs) });
      if (!this.#post({ type: "browser-capture", id, session: session.id })) this.#settle(id, null);
    });
  }

  /** A message from the shell; unknown types, other sessions and fields outside the contract are ignored. */
  receive(message: unknown) {
    if (!object(message)) return;
    if (message.type === "browser-captured") {
      const pending = integer(message.id) ? this.#captures.get(message.id as number) : undefined;
      // An answer that fails the checks settles as "not captured" rather than waiting for the timeout.
      if (pending && message.session === pending.session) this.#settle(message.id as number, parseCaptured(message));
      return;
    }
    const session = this.#session;
    if (!session || message.session !== session.id) return;
    if (message.type === "browser-ended") this.#drop();
    else if (message.type === "browser-state") {
      const { url, loading, crashed, unresponsive, loadError, blocked } = message;
      if (!orNull(url, (v) => plain(v, 4000)) || typeof loading !== "boolean" || typeof crashed !== "boolean" || typeof unresponsive !== "boolean") return;
      if (!orNull(loadError, (v) => plain(v, 100))) return;
      if (blocked !== undefined && !(object(blocked) && KINDS.has(blocked.kind as string) && orNull(blocked.origin, (v) => plain(v, 2000)))) return;
      this.#state = { url: url as string | null, loading, crashed, unresponsive, loadError: loadError as string | null };
      if (blocked) {
        this.#events.push({ seq: ++this.#seq, kind: blocked.kind as BrowserEvent["kind"], origin: blocked.origin as string | null, at: new Date().toISOString() });
        this.#events = this.#events.slice(-EVENTS);
      }
    }
  }

  state(): BrowserState {
    const session = this.#session;
    return {
      open: Boolean(session),
      cycleId: session?.cycleId ?? null,
      environment: session && { id: session.environment.id, name: session.environment.name, baseUrl: session.environment.baseUrl },
      ...this.#state,
      events: this.#events.map((event) => ({ ...event })),
    };
  }
}
