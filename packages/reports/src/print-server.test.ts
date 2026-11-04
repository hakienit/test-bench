import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { findBrowser, htmlToPdf, ReportError } from "./pdf.ts";
import { selfCheck, startPrintServer } from "./print-server.ts";
import { renderHtml, REPORT_HEAD } from "./render.ts";
import { SAMPLE_REPORT } from "./sample.ts";

const PDF = Buffer.from("%PDF-1.7 fake\n");
const unix = process.platform !== "win32";
const isPdfFailed = (e: unknown) => e instanceof ReportError && e.message === "pdf-failed";
/** The service only prints pages that start like the app's own renderer's. */
const report = (body = "<p>x</p>") => REPORT_HEAD + body;
const BUSY = { status: 503, body: '{"error":"busy"}' };

async function socketPath(t: TestContext): Promise<string> {
  if (!unix) return `\\\\.\\pipe\\tb-print-${randomBytes(8).toString("hex")}`;
  const dir = await mkdtemp(join(tmpdir(), "tb-print-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "print.sock");
}

async function start(t: TestContext, print: (html: string) => Promise<Buffer>): Promise<string> {
  const path = await socketPath(t);
  const server: Server = startPrintServer(path, print);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, "listening");
  return path;
}

/** A raw call; body null sends the headers only. */
function call(path: string, method: string, url: string, body?: string | null, headers: Record<string, string | number> = {}, signal?: AbortSignal) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest({ socketPath: path, method, path: url, headers, agent: false, signal }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    if (body === null) request.flushHeaders();
    else request.end(body);
  });
}

const health = (path: string) => call(path, "GET", "/healthz");

/**
 * Sends a print and returns its answer promise once the service has taken the request in: a health check
 * sent after it, on its own connection, comes back only after the service handled the earlier request.
 */
async function submit(path: string, signal?: AbortSignal) {
  const answer = call(path, "POST", "/pdf", report(), {}, signal);
  answer.catch(() => undefined);
  await health(path);
  return { answer };
}

/** A stand-in printer that waits on a gate; `reached(n)` resolves once n prints are running. */
function gated() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const watch: [number, () => void][] = [];
  const state = { running: 0, most: 0, started: 0, open, reached: (n: number) => new Promise<void>((resolve) => (state.started >= n ? resolve() : watch.push([n, resolve]))) };
  const print = async () => {
    state.most = Math.max(state.most, ++state.running);
    state.started++;
    for (const [n, resolve] of watch) if (state.started >= n) resolve();
    await gate;
    state.running--;
    return PDF;
  };
  return { state, print };
}

test("print service: health check, unknown paths and wrong methods", async (t) => {
  const path = await start(t, async () => PDF);
  assert.deepEqual(await health(path), { status: 200, body: "ok" });
  assert.deepEqual(await call(path, "GET", "/other"), { status: 404, body: '{"error":"not-found"}' });
  assert.deepEqual(await call(path, "GET", "/pdf"), { status: 405, body: '{"error":"method-not-allowed"}' });
  assert.deepEqual(await call(path, "POST", "/healthz", ""), { status: 405, body: '{"error":"method-not-allowed"}' });
});

test("print service: the client posts the HTML and never looks for a browser", async (t) => {
  const seen: string[] = [];
  const path = await start(t, async (html) => {
    seen.push(html);
    return PDF;
  });
  const noBrowser = { ...process.env, TEST_BENCH_BROWSER: join(tmpdir(), "no-browser-here.exe") };
  const html = report("<p>Ünïcode ✓</p>");
  assert.deepEqual(await htmlToPdf(html, join(tmpdir(), "unused"), noBrowser, { socket: path }), PDF);
  assert.deepEqual(seen, [html]);
  // The page the app really renders is accepted as it is.
  const page = renderHtml("gate", "formal", SAMPLE_REPORT, { print: true });
  assert.deepEqual(await htmlToPdf(page, tmpdir(), noBrowser, { socket: path }), PDF);
  assert.equal(seen[1], page);
});

test("print service: a body that is not a report is refused with 400 not-a-report and never printed", async (t) => {
  const seen: string[] = [];
  const path = await start(t, async (html) => {
    seen.push(html);
    return PDF;
  });
  const notAReport = { status: 400, body: '{"error":"not-a-report"}' };
  for (const body of ["", "<p>x</p>", "<script>alert(1)</script>", " " + report(), REPORT_HEAD.slice(0, -1), "%PDF-1.7", "<!doctype html><html><body>no csp</body></html>", REPORT_HEAD + `<meta http-equiv="refresh" content="0;url=file:///tmp/print/">`, REPORT_HEAD + `</head><BASE href="file:///">`]) {
    assert.deepEqual(await call(path, "POST", "/pdf", body), notAReport, JSON.stringify(body.slice(0, 40)));
  }
  assert.deepEqual(seen, [], "nothing reached the printer");
  // The client turns the refusal into pdf-failed.
  await assert.rejects(htmlToPdf("<p>x</p>", tmpdir(), process.env, { socket: path }), isPdfFailed);
  // The boundary: exactly the head is a report.
  assert.deepEqual(await call(path, "POST", "/pdf", REPORT_HEAD), { status: 200, body: PDF.toString() });
  assert.deepEqual(seen, [REPORT_HEAD]);
  assert.equal((await health(path)).status, 200, "a refusal does not hold a slot");
});

test("print service: a request has 30 s to arrive complete", async (t) => {
  const server = startPrintServer(await socketPath(t), async () => PDF);
  t.after(() => void server.close());
  await once(server, "listening");
  assert.equal(server.requestTimeout, 30_000);
});

test("print service: print failures answer 503 with their code", async (t) => {
  let failure: Error = new ReportError("pdf-browser-missing");
  const path = await start(t, async () => {
    throw failure;
  });
  assert.deepEqual(await call(path, "POST", "/pdf", report()), { status: 503, body: '{"error":"pdf-browser-missing"}' });
  failure = new Error("anything else");
  assert.deepEqual(await call(path, "POST", "/pdf", report()), { status: 503, body: '{"error":"pdf-failed"}' });
  // The client turns every refusal into pdf-failed.
  await assert.rejects(htmlToPdf(report(), tmpdir(), process.env, { socket: path }), isPdfFailed);
});

test("AC7: a print that passes the limit answers 503 pdf-timeout and the client rejects pdf-timeout as soon as it hears", { timeout: 15_000 }, async (t) => {
  const path = await start(t, () => new Promise<Buffer>((_, reject) => setTimeout(() => reject(new ReportError("pdf-timeout")), 200)));
  assert.deepEqual(await call(path, "POST", "/pdf", report()), { status: 503, body: '{"error":"pdf-timeout"}' });
  const started = Date.now();
  await assert.rejects(htmlToPdf(report(), tmpdir(), process.env, { socket: path }), (e: unknown) => e instanceof ReportError && e.message === "pdf-timeout");
  assert.ok(Date.now() - started < 5000, "answered by the service, not by the client's own wait");
  assert.equal((await health(path)).status, 200, "the slot is given back");
});

test("AC7: busy, not-a-report and a bad body stay pdf-failed for the client", async (t) => {
  const { state, print } = gated();
  const path = await start(t, print);
  t.after(() => state.open());
  // Not a report: refused by the service, never printed.
  await assert.rejects(htmlToPdf("<p>x</p>", tmpdir(), process.env, { socket: path }), isPdfFailed);
  assert.equal(state.started, 0);
  // Busy: two running, four waiting, the seventh is refused with 503 busy.
  const held = [call(path, "POST", "/pdf", report()), call(path, "POST", "/pdf", report())];
  held.forEach((request) => request.catch(() => undefined));
  await state.reached(2);
  for (let n = 0; n < 4; n++) held.push((await submit(path)).answer);
  assert.deepEqual(await call(path, "POST", "/pdf", report()), BUSY);
  await assert.rejects(htmlToPdf(report(), tmpdir(), process.env, { socket: path }), isPdfFailed);
  state.open();
  assert.deepEqual((await Promise.all(held)).map((r) => r.status), Array(6).fill(200));
});

test("print service: HTML over 32 MiB is refused unread", async (t) => {
  let calls = 0;
  const path = await start(t, async () => {
    calls++;
    return PDF;
  });
  // Announced size: answered before any byte of the body.
  assert.deepEqual(await call(path, "POST", "/pdf", null, { "Content-Length": 32 * 1024 * 1024 + 1 }), { status: 413, body: '{"error":"too-large"}' });
  // Streamed without a size: the server stops reading once past the limit.
  const outcome = await new Promise<string>((resolve) => {
    const request = httpRequest({ socketPath: path, method: "POST", path: "/pdf", agent: false }, (response) => resolve(String(response.statusCode)));
    request.on("error", () => resolve("closed"));
    const chunk = Buffer.alloc(1024 * 1024, "a");
    let sent = 0;
    const pump = () => {
      while (sent++ < 34) if (!request.write(chunk)) return void request.once("drain", pump);
      request.end();
    };
    pump();
  });
  assert.ok(outcome === "413" || outcome === "closed", outcome);
  await assert.rejects(htmlToPdf(report("a".repeat(32 * 1024 * 1024)), tmpdir(), process.env, { socket: path }), isPdfFailed);
  assert.equal(calls, 0);
  assert.equal((await health(path)).status, 200);
});

test("print service: two prints at once, four waiting, then busy", { timeout: 15_000 }, async (t) => {
  const { state, print } = gated();
  const path = await start(t, print);
  const calls = Array.from({ length: 7 }, () => call(path, "POST", "/pdf", report()));
  // Only the refused one can finish while the gate is shut.
  assert.deepEqual(await Promise.race(calls), BUSY);
  state.open();
  const statuses = (await Promise.all(calls)).map((r) => r.status).sort();
  assert.deepEqual(statuses, [...Array(6).fill(200), 503]);
  assert.equal(state.most, 2);
  assert.equal((await call(path, "POST", "/pdf", report())).status, 200, "slots are given back");
});

test("print service: a queued request whose client leaves gives its place back", { timeout: 15_000 }, async (t) => {
  const { state, print } = gated();
  const path = await start(t, print);
  const running = [call(path, "POST", "/pdf", report()), call(path, "POST", "/pdf", report())];
  await state.reached(2);
  const leaver = new AbortController();
  const { answer: leaving } = await submit(path, leaver.signal);
  const queued = [(await submit(path)).answer, (await submit(path)).answer, (await submit(path)).answer];
  assert.deepEqual(await call(path, "POST", "/pdf", report()), BUSY, "four are waiting: the queue is full");
  leaver.abort();
  await assert.rejects(leaving, { name: "AbortError" });
  // The service learns of the close a moment later; a new request is let in once it has.
  let accepted: Promise<{ status: number; body: string }> | undefined;
  for (let attempt = 0; attempt < 50 && !accepted; attempt++) {
    const probe = call(path, "POST", "/pdf", report());
    probe.catch(() => undefined);
    const first = await Promise.race([probe, health(path)]);
    if (first.body !== BUSY.body) accepted = probe;
  }
  assert.ok(accepted, "the place of the closed request was never given back");
  state.open();
  const answers = await Promise.all([...running, ...queued, accepted]);
  assert.deepEqual(answers.map((r) => r.status), Array(6).fill(200));
  assert.equal(state.started, 6, "the closed request was never printed");
});

test("print service client: every failure is pdf-failed", async (t) => {
  await assert.rejects(htmlToPdf(report(), tmpdir(), process.env, { socket: await socketPath(t) }), isPdfFailed, "nothing listening");
  let answer = Buffer.from("not a pdf");
  const path = await start(t, async () => answer);
  await assert.rejects(htmlToPdf(report(), tmpdir(), process.env, { socket: path }), isPdfFailed, "not a PDF");
  answer = Buffer.concat([PDF, Buffer.alloc(64 * 1024 * 1024)]);
  await assert.rejects(htmlToPdf(report(), tmpdir(), process.env, { socket: path }), isPdfFailed, "over 64 MiB");
});

test("print service client: gives up after 200 s", async (t) => {
  let reached!: () => void;
  const printing = new Promise<void>((resolve) => (reached = resolve));
  const path = await start(t, () => {
    reached();
    return new Promise<Buffer>(() => undefined);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = htmlToPdf(report(), tmpdir(), process.env, { socket: path });
  await printing;
  t.mock.timers.tick(199_999);
  t.mock.timers.tick(1);
  await assert.rejects(result, isPdfFailed);
});

test("print service: the startup self-check prints one report page and fails when it cannot", async () => {
  const seen: string[] = [];
  await selfCheck(async (html) => (seen.push(html), PDF));
  assert.equal(seen.length, 1);
  assert.ok(seen[0]!.startsWith(REPORT_HEAD), "the check goes through the same gate as a real report");
  await assert.rejects(selfCheck(() => Promise.reject(new ReportError("pdf-failed"))), isPdfFailed);
  await assert.rejects(selfCheck(async () => Buffer.from("not a pdf")), isPdfFailed);
});

test("print service: when chromium cannot print, the process exits 1 before it listens", async (t) => {
  const path = await socketPath(t);
  const env = { ...process.env, TEST_BENCH_BROWSER: join(tmpdir(), "no-browser-here.exe") };
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./print-server.ts", import.meta.url)), path], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /print-server: self-check-failed/);
  assert.equal(existsSync(path), false, "no socket was opened");
});

test("print service: a stale socket is replaced and the new one is owner-only", { skip: !unix && "Unix sockets only" }, async (t) => {
  const path = await socketPath(t);
  // A process that exits without closing its server leaves the socket file behind.
  spawnSync(process.execPath, ["-e", "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", path]);
  assert.ok(lstatSync(path).isSocket());
  const server = startPrintServer(path, async () => PDF);
  t.after(() => server.close());
  await once(server, "listening");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal((await health(path)).status, 200);
});

test("print service: a file that is not a socket is left alone", { skip: !unix && "Unix sockets only" }, async (t) => {
  const path = await socketPath(t);
  writeFileSync(path, "keep me");
  const server = startPrintServer(path, async () => PDF);
  await once(server, "error");
  assert.ok(existsSync(path) && lstatSync(path).isFile());
});

test("print service: chromium prints with JavaScript off", async (t) => {
  if (!(await findBrowser())) return t.skip("no Chromium-family browser on this computer");
  const scratch = await mkdtemp(join(tmpdir(), "tb-print-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  // A script would switch the page to A5; CSS alone keeps A4.
  const html = `<!doctype html><style>@page { size: A4 }</style><script>document.head.insertAdjacentHTML("beforeend", "<style>@page { size: A5 }</style>")</script><p>Report</p>`;
  const a4 = /\/MediaBox \[0 0 594\.9\d* 841\.9\d*\]/;
  const withScripts = await htmlToPdf(html, scratch);
  assert.doesNotMatch(withScripts.toString("latin1"), a4, "the probe script runs when scripts are on");
  const without = await htmlToPdf(html, scratch, process.env, { scripts: false });
  assert.equal(without.subarray(0, 5).toString(), "%PDF-");
  assert.match(without.toString("latin1"), a4);
});
