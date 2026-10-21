import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const SESSION_COOKIE = "test_bench_session";

export function securityHeaders(response: ServerResponse) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  // The hash is React Aria's fixed `touch-action` rule that usePress adds as a <style> element.
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'sha256-38RhXrc7EdReTKsOm23ZPOCUgniTUUcjky8QOOrQx6o='; style-src-attr 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  response.setHeader("Cache-Control", "no-store");
}

export function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

export function error(response: ServerResponse, status: number, code: string, field?: string) {
  json(response, status, field ? { error: code, field } : { error: code });
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export async function readJson(request: IncomingMessage, maximum = 128 * 1024): Promise<Record<string, unknown>> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "json-required");
  const declared = request.headers["content-length"];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    request.resume();
    throw new HttpError(413, "body-too-large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maximum) {
      request.resume();
      throw new HttpError(413, "body-too-large");
    }
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid-json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid-json");
  return body as Record<string, unknown>;
}

export function sameToken(given: unknown, expected: string): boolean {
  const a = Buffer.from(typeof given === "string" ? given : "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Every value of the named cookie, in header order. */
export function cookies(request: IncomingMessage, wanted: string): string[] {
  return (request.headers.cookie ?? "").split(";").flatMap((part) => {
    const [name, ...value] = part.trim().split("=");
    return name === wanted ? [value.join("=")] : [];
  });
}

// Cookies are not port-scoped, so another local page may plant a same-named cookie; any match is enough.
export function hasSession(request: IncomingMessage, token: string): boolean {
  return cookies(request, SESSION_COOKIE).some((value) => sameToken(value, token));
}

/**
 * Loopback and same-origin only: blocks DNS rebinding (wrong Host) and cross-site requests
 * (wrong Origin or Sec-Fetch-Site). Returns false after answering the request itself.
 * A hosted instance also accepts its public origin, which the proxy in front of it serves.
 */
export function guard(
  request: IncomingMessage,
  response: ServerResponse,
  host: string,
  port: number,
  // CI uploads carry a bearer token and no Origin; a browser cannot send one cross-site without CORS.
  tokenUpload = false,
  publicOrigin?: string,
): boolean {
  const origin = "http://" + host + ":" + port;
  const origins = publicOrigin ? [origin, publicOrigin] : [origin];
  const hosts = publicOrigin ? [host + ":" + port, new URL(publicOrigin).host] : [host + ":" + port];
  if (!hosts.includes(request.headers.host ?? "")) {
    if (request.headers.host === "localhost:" + port && (request.method === "GET" || request.method === "HEAD")) {
      const url = new URL(request.url ?? "/", origin);
      response.writeHead(302, { Location: origin + url.pathname + url.search });
      response.end();
      return false;
    }
    error(response, 403, "local-origin-required");
    return false;
  }
  const site = request.headers["sec-fetch-site"];
  const unsafe = request.method !== "GET" && request.method !== "HEAD";
  if (
    (request.headers.origin !== undefined && !origins.includes(request.headers.origin)) ||
    (unsafe && !origins.includes(request.headers.origin ?? "") && !(tokenUpload && request.headers.origin === undefined)) ||
    (site !== undefined && site !== "same-origin" && site !== "none")
  ) {
    error(response, 403, "same-origin-required");
    return false;
  }
  return true;
}

/** A binary upload (case files, CI reports). */
export async function readBuffer(request: IncomingMessage, maximum: number): Promise<Buffer> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/octet-stream") throw new HttpError(415, "binary-required");
  const declared = request.headers["content-length"];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    request.resume();
    throw new HttpError(413, "body-too-large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maximum) {
      request.resume();
      throw new HttpError(413, "body-too-large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
