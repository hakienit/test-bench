import { randomBytes } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { extname, resolve, sep } from "node:path";
import { type Actor, ConflictError, InputError, NotFoundError, SESSION_HOURS, sessionUser, signIn, signOut, withActor } from "@test-bench/core";
import { handleApi, type ApiContext } from "./api.ts";
import { handleIngest } from "./ingest.ts";
import { handleLoadIngest } from "./load.ts";
import { handleAccessibilityIngest } from "./accessibility.ts";
import { handleFindingsIngest } from "./routes-findings.ts";
import { cookies, error, guard, hasSession, HttpError, json, readJson, SESSION_COOKIE, sameToken, securityHeaders } from "./http.ts";

export const HOST = "127.0.0.1";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export interface BenchServerOptions extends ApiContext {
  port: number;
  /** Built web app; unset in API-only tests. */
  webDist?: string;
  /** Per-start session token; generated when unset. */
  token?: string;
  /**
   * Hosted: the HTTPS origin the proxy in front serves this instance on. Accounts with a username and
   * password replace the per-start link (docs/architecture.md, "Accounts, roles and permissions").
   */
  publicOrigin?: string;
}

// Sign-in and sign-out act before any session exists; the account is the audit entry's target (ADR 0056).
const ANONYMOUS: Actor = { kind: "anonymous", id: null, name: "" };

// The token upload paths (ADR 0067, ADR 0068, ADR 0070), matched exactly and for POST only.
const TOKEN_PATHS = new Map([
  ["/api/v1/ingest", handleIngest],
  ["/api/v1/ingest/load", handleLoadIngest],
  ["/api/v1/ingest/findings", handleFindingsIngest],
  ["/api/v1/ingest/accessibility", handleAccessibilityIngest],
]);

// While a temporary password is in use, only these calls work: who am I, change it, sign out.
const WHILE_CHANGING = new Set(["GET /api/v1/me", "PUT /api/v1/me/password", "POST /api/v1/auth/logout"]);

async function serveStatic(webDist: string, pathname: string): Promise<{ body: Buffer; type: string } | null> {
  const root = await realpath(webDist).catch(() => null);
  if (!root) return null;
  let wanted: string;
  try {
    wanted = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
  } catch {
    return null;
  }
  const type = TYPES[extname(wanted)];
  const file = resolve(root, "." + wanted);
  if (!type || !file.startsWith(root + sep)) return null;
  // Resolve links too: a served file must really live inside the build folder.
  const real = await realpath(file).catch(() => null);
  if (!real || !real.startsWith(root + sep) || !(await stat(real)).isFile()) return null;
  return { body: await readFile(real), type };
}

export function createBenchServer(options: BenchServerOptions): { server: Server; token: string; origin: string } {
  const token = options.token ?? randomBytes(32).toString("hex");
  const origin = "http://" + HOST + ":" + options.port;

  const server = createServer((request, response) => {
    void (async () => {
      securityHeaders(response);
      const url = new URL(request.url ?? "/", origin);
      const bearer = /^Bearer (tbi_[A-Za-z0-9_-]{32})$/.exec(request.headers.authorization ?? "")?.[1];
      // Exactly four token paths: results (TB-071), a load summary (TB-082), security findings (TB-081) and accessibility
      // scans (TB-080); no other path skips the Origin check. A missing or malformed token reaches the handler too and answers 401 token-invalid (TB-083c);
      // a foreign Origin is still refused.
      const handler = request.method === "POST" ? TOKEN_PATHS.get(url.pathname) : undefined;
      const upload = handler !== undefined;
      if (!guard(request, response, HOST, options.port, upload, options.publicOrigin)) return;
      // Container health checks: no session, no data beyond "the database answers".
      if (request.method === "GET" && url.pathname === "/healthz") {
        options.db.prepare("SELECT 1").get();
        return json(response, 200, { status: "ok" });
      }
      if (upload) {
        try {
          await handler(options, request, response, url, bearer ?? "");
        } catch (failure) {
          if (failure instanceof InputError) return error(response, 400, failure.code, failure.field);
          if (failure instanceof ConflictError) return error(response, 409, failure.message, failure.field);
          if (failure instanceof HttpError) return error(response, failure.status, failure.message);
          throw failure;
        }
        return;
      }
      // The printed link signs the browser in; the redirect drops the token from the address bar.
      if (!options.publicOrigin && request.method === "GET" && url.pathname === "/" && url.searchParams.has("token")) {
        if (sameToken(url.searchParams.get("token"), token))
          response.setHeader("Set-Cookie", `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`);
        response.writeHead(302, { Location: "/" });
        response.end();
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        if (!options.publicOrigin && !hasSession(request, token)) return error(response, 401, "session-required");
        try {
          let context: ApiContext = options;
          if (options.publicOrigin) {
            const call = request.method + " " + url.pathname;
            if (call === "POST /api/v1/auth/login") {
              const body = await readJson(request);
              const signed = withActor(ANONYMOUS, () => signIn(options.db, body.username, body.password));
              response.setHeader("Set-Cookie", `${SESSION_COOKIE}=${signed.token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}`);
              return json(response, 200, { user: signed.user });
            }
            // Cookies are not port-scoped, so a same-named cookie may come first; any valid session counts.
            const session = cookies(request, SESSION_COOKIE).find((value) => sessionUser(options.db, value));
            const user = session ? sessionUser(options.db, session) : null;
            if (call === "POST /api/v1/auth/logout") {
              if (session) withActor(ANONYMOUS, () => signOut(options.db, session));
              response.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`);
              response.writeHead(204);
              return response.end();
            }
            if (!user) return error(response, 401, "login-required");
            if (user.mustChangePassword && !WHILE_CHANGING.has(call)) return error(response, 403, "password-change-required");
            context = { ...options, user, session };
          }
          await handleApi(context, request, response, url.pathname);
        } catch (failure) {
          if (failure instanceof InputError) return error(response, 400, failure.code, failure.field);
          if (failure instanceof NotFoundError) return error(response, 404, "not-found");
          if (failure instanceof ConflictError) return error(response, 409, failure.message, failure.field);
          if (failure instanceof HttpError) return error(response, failure.status, failure.message);
          throw failure;
        }
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD") && options.webDist) {
        const file = await serveStatic(options.webDist, url.pathname);
        if (file) {
          response.writeHead(200, { "Content-Type": file.type });
          response.end(request.method === "HEAD" ? undefined : file.body);
          return;
        }
      }
      error(response, 404, "not-found");
    })().catch(() => {
      // Never echo internal errors: they may quote input.
      if (!response.headersSent) error(response, 500, "request-failed");
      else response.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return { server, token, origin };
}

