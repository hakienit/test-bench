// Hosted PDF printing (docs/adr/0002): the `pdf` container runs this on a Unix socket shared with `app`,
// which posts the report HTML and gets the PDF back. Chromium runs here with its sandbox on, without
// network, data or secrets. Usage: node print-server.ts <socketPath>
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { htmlToPdf, ReportError } from "./pdf.ts";
import { REPORT_HEAD } from "./render.ts";

const MAX_HTML = 32 * 1024 * 1024;
const PARALLEL = 2;
// shortcut: the queue assumes prints of 40 s or less, so a queued request waits two rounds at most and
// still ends inside the app's 150 s limit (pdf.ts); slower prints can time the client out, upgrade to a
// deadline shared with the app. A request whose connection closes leaves the queue at once. Bodies are
// read before queueing, so memory is bounded near (PARALLEL + QUEUE) x 2 x MAX_HTML = 384 MiB, since a
// non-Latin-1 body is held as a UTF-16 string (container limit 2 GiB); upgrade to spooling bodies to disk if either constant grows.
const QUEUE = 4;
const SELF_CHECK = `${REPORT_HEAD}<title>check</title></head><body><p>Test Bench PDF check</p></body></html>`;

type Print = (html: string) => Promise<Buffer>;
const printHtml: Print = (html) => htmlToPdf(html, "/tmp/print", process.env, { scripts: false });

/** Prints one fixed page; throws when chromium cannot start, so the service fails loudly at boot. */
export async function selfCheck(print: Print = printHtml): Promise<void> {
  const pdf = await print(SELF_CHECK);
  if (pdf.subarray(0, 5).toString() !== "%PDF-") throw new ReportError("pdf-failed");
}

function reply(response: ServerResponse, status: number, code: string) {
  // The code only: the HTML is user text.
  process.stderr.write(`print-server: ${code}\n`);
  response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  response.end(JSON.stringify({ error: code }));
}

/** Answers without reading the rest of the body, then drops the connection. */
function refuse(request: IncomingMessage, response: ServerResponse, status: number, code: string) {
  response.on("finish", () => request.destroy());
  reply(response, status, code);
}

/** The body as text, or null once it passes MAX_HTML; rejects when the client goes away. */
function readHtml(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (request.destroyed) return reject(new Error("closed"));
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_HTML) return void chunks.push(chunk);
      request.pause();
      resolve(null);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
    request.on("close", () => reject(new Error("closed")));
  });
}

export function startPrintServer(socketPath: string, print: Print = printHtml): Server {
  let active = 0;
  let admitted = 0; // uploading, queued or printing
  const waiting: (() => void)[] = [];
  // A finished print hands its slot to the oldest waiting request.
  const release = () => (waiting.length ? waiting.shift()!() : active--);

  const server = createServer((request, response) => {
    void (async () => {
      if (request.url === "/healthz") {
        if (request.method !== "GET") return reply(response, 405, "method-not-allowed");
        response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return response.end("ok");
      }
      if (request.url !== "/pdf") return reply(response, 404, "not-found");
      if (request.method !== "POST") return reply(response, 405, "method-not-allowed");
      if (Number(request.headers["content-length"]) > MAX_HTML) return refuse(request, response, 413, "too-large");
      if (admitted >= PARALLEL + QUEUE) return refuse(request, response, 503, "busy");
      admitted++;
      try {
        // Read first, so requestTimeout bounds the upload only and a slow uploader never holds a slot.
        let html: string | null;
        try {
          html = await readHtml(request);
        } catch {
          return; // The client gave up; nobody to answer.
        }
        if (html === null) return refuse(request, response, 413, "too-large");
        // Only the app's own renderer sends reports; anything else never reaches chromium.
        // The renderer emits no meta or base tag after its head; a refresh or base there could navigate past the CSP.
        if (!html.startsWith(REPORT_HEAD) || /<(meta|base)\b/i.test(html.slice(REPORT_HEAD.length))) return reply(response, 400, "not-a-report");
        if (response.destroyed) return; // Left before it could queue: its close event is already gone.
        if (active < PARALLEL) active++;
        else {
          const turn = await new Promise<boolean>((go) => {
            const next = () => go(true);
            waiting.push(next);
            // The response is unfinished while queued, so its close means the client is gone.
            response.once("close", () => {
              const at = waiting.indexOf(next);
              if (at < 0) return;
              waiting.splice(at, 1);
              go(false);
            });
          });
          if (!turn) return;
        }
        try {
          let pdf: Buffer;
          try {
            pdf = await print(html);
          } catch (error) {
            return reply(response, 503, error instanceof ReportError ? error.message : "pdf-failed");
          }
          response.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length });
          response.end(pdf);
        } finally {
          release();
        }
      } finally {
        admitted--;
      }
    })();
  });
  // The app sends the body in one write; a slower sender is not a report.
  server.requestTimeout = 30_000;
  // A socket left by a killed process blocks listen; only a socket is removed, never another file.
  if (process.platform !== "win32" && lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socketPath);
  server.listen(socketPath, () => {
    if (process.platform !== "win32") chmodSync(socketPath, 0o600);
  });
  return server;
}

if (import.meta.main) {
  const socketPath = process.argv[2];
  if (!socketPath) {
    process.stderr.write("Usage: node print-server.ts <socketPath>\n");
    process.exit(2);
  }
  // Exit non-zero so the container restart-loops visibly when chromium cannot start its sandbox.
  await selfCheck().catch(() => {
    process.stderr.write("print-server: self-check-failed\n");
    process.exit(1);
  });
  const server = startPrintServer(socketPath);
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}
