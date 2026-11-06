// Trace viewer (ADR 0027): the project's own static viewer and one trace file, served on loopback under a random path
// prefix while the trace window is open. Nothing else on the disk is reachable through it.
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
  ".wasm": "application/wasm",
};

export interface ServedTrace {
  /** The page to open: `<prefix>index.html?trace=<prefix>trace.zip`. */
  url: string;
  /** `http://127.0.0.1:<port>/<32 hex>/`: every URL the window may load starts with it. */
  prefix: string;
  close(): Promise<void>;
}

/** A regular file whose real path is inside `root` (already a real path), or null. */
async function inside(root: string, wanted: string): Promise<string | null> {
  const file = resolve(root, "." + wanted);
  if (!file.startsWith(root + sep)) return null;
  // Links too: a served file must really live inside the viewer folder.
  const real = await realpath(file).catch(() => null);
  if (!real?.startsWith(root + sep)) return null;
  return (await stat(real).catch(() => null))?.isFile() ? real : null;
}

export async function serveTrace(viewerDir: string, traceFile: string): Promise<ServedTrace> {
  const root = await realpath(viewerDir);
  const path = "/" + randomBytes(16).toString("hex") + "/";
  let host = "";

  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    const end = (status: number) => {
      response.writeHead(status);
      response.end();
    };
    // Another page in the user's browser cannot guess the prefix; a wrong Host (DNS rebinding) is refused as well.
    const url = new URL(request.url ?? "/", "http://" + host);
    if (request.headers.host !== host || !url.pathname.startsWith(path)) return end(404);
    if (request.method !== "GET" && request.method !== "HEAD") return end(405);
    let wanted: string;
    try {
      wanted = decodeURIComponent(url.pathname.slice(path.length - 1));
    } catch {
      return end(404);
    }
    const file = wanted === "/trace.zip" ? traceFile : await inside(root, wanted);
    const type = wanted === "/trace.zip" ? "application/zip" : TYPES[extname(wanted)];
    const info = file && type ? await stat(file).catch(() => null) : null;
    if (!file || !type || !info?.isFile()) return end(404);
    response.writeHead(200, { "Content-Type": type, "Content-Length": info.size });
    if (request.method === "HEAD" || !info.size) return response.end();
    // Never more than the size just sent, even when the file grows meanwhile.
    await pipeline(createReadStream(file, { end: info.size - 1 }), response);
  };

  const server = createServer((request, response) => {
    answer(request, response).catch(() => {
      if (response.headersSent) return response.destroy();
      response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done());
  });
  host = "127.0.0.1:" + (server.address() as AddressInfo).port;
  const prefix = "http://" + host + path;
  return {
    url: prefix + "index.html?trace=" + encodeURIComponent(prefix + "trace.zip"),
    prefix,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
