// PDF from the HTML report through a Chromium-family browser already on the computer (Chrome, Edge,
// Chromium, Brave), so the PDF looks exactly like the printed HTML. Nothing is downloaded or installed.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { delimiter, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { safeEnvironment } from "@test-bench/core";
import { PDF_SECONDS } from "./model.ts";

export class ReportError extends Error {}

const WINDOWS = [
  ["PROGRAMFILES(X86)", "Microsoft/Edge/Application/msedge.exe"],
  ["PROGRAMFILES", "Microsoft/Edge/Application/msedge.exe"],
  ["PROGRAMFILES", "Google/Chrome/Application/chrome.exe"],
  ["PROGRAMFILES(X86)", "Google/Chrome/Application/chrome.exe"],
  ["LOCALAPPDATA", "Google/Chrome/Application/chrome.exe"],
  ["PROGRAMFILES", "BraveSoftware/Brave-Browser/Application/brave.exe"],
] as const;
const MAC = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];
const LINUX = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable", "brave-browser"];

const isFile = (path: string) => stat(path).then((s) => s.isFile(), () => false);

/** TEST_BENCH_BROWSER wins; otherwise the usual install places, then PATH. */
export async function findBrowser(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (env.TEST_BENCH_BROWSER) return (await isFile(env.TEST_BENCH_BROWSER)) ? env.TEST_BENCH_BROWSER : null;
  const candidates =
    process.platform === "win32"
      ? WINDOWS.flatMap(([variable, rest]) => (env[variable] ? [join(env[variable]!, rest)] : []))
      : process.platform === "darwin"
        ? MAC
        : // Relative PATH entries (".", "") would resolve against the server's cwd.
          LINUX.flatMap((name) => (env.PATH ?? "").split(delimiter).filter(isAbsolute).map((directory) => join(directory, name)));
  for (const candidate of candidates) if (await isFile(candidate)) return candidate;
  return null;
}

const MAX_PDF = 64 * 1024 * 1024;

/**
 * Hosted: the `pdf` container prints (print-server.ts, ADR 0002). Its 503 pdf-timeout stays pdf-timeout;
 * every other failure is pdf-failed.
 */
function printThrough(socket: string, html: string): Promise<Buffer> {
  const body = Buffer.from(html, "utf8");
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      socketPath: socket,
      method: "POST",
      path: "/pdf",
      headers: { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length },
      agent: false,
    });
    const fail = (code = "pdf-failed") => {
      clearTimeout(timer);
      request.destroy();
      reject(new ReportError(code));
    };
    // Whole exchange: two queued rounds of PDF_SECONDS (print-server.ts) plus this request's own print.
    const timer = setTimeout(fail, 200_000);
    request.on("error", () => fail());
    request.on("response", (response) => {
      if (response.statusCode === 503) {
        // Only the service's pdf-timeout keeps its code; the body is tiny JSON, so 1 KiB is plenty.
        let answer = "";
        response.on("data", (chunk: Buffer) => {
          if (answer.length <= 1024) answer += chunk.toString("utf8");
        });
        response.on("end", () => {
          let code: unknown;
          try {
            code = answer.length <= 1024 ? JSON.parse(answer)?.error : undefined;
          } catch {}
          fail(code === "pdf-timeout" ? "pdf-timeout" : "pdf-failed");
        });
        response.on("error", () => fail());
        response.on("close", () => response.complete || fail());
        return;
      }
      if (response.statusCode !== 200) return fail();
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_PDF) fail();
        else chunks.push(chunk);
      });
      response.on("end", () => {
        const pdf = Buffer.concat(chunks);
        if (pdf.subarray(0, 5).toString() !== "%PDF-") return fail();
        clearTimeout(timer);
        resolve(pdf);
      });
      response.on("error", () => fail());
      response.on("close", () => response.complete || fail());
    });
    request.end(body);
  });
}

/**
 * Prints the HTML to PDF in a throw-away browser profile with networking blocked; the page size and
 * footer come from the report's own @page rules. With `socket`, the hosted `pdf` container prints instead.
 * `scripts: false` (the print service) also turns JavaScript off; reports are CSS only. A print that
 * passes `timeout` (ms) is stopped and rejects pdf-timeout.
 */
export async function htmlToPdf(html: string, scratch: string, env: NodeJS.ProcessEnv = process.env, { socket, scripts = true, timeout = PDF_SECONDS * 1000 }: { socket?: string; scripts?: boolean; timeout?: number } = {}): Promise<Buffer> {
  if (socket !== undefined) return printThrough(socket, html);
  const browser = await findBrowser(env);
  if (!browser) throw new ReportError("pdf-browser-missing");
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "report-"));
  try {
    const page = join(dir, "report.html");
    const output = join(dir, "report.pdf");
    await writeFile(page, html);
    // The profile's content setting, not --blink-settings=scriptEnabled=false: with that switch headless
    // chromium exits 0 without writing the PDF.
    if (!scripts) {
      await mkdir(join(dir, "profile", "Default"), { recursive: true });
      await writeFile(join(dir, "profile", "Default", "Preferences"), JSON.stringify({ profile: { default_content_setting_values: { javascript: 2 } } }));
    }
    await new Promise<void>((resolve, reject) =>
      execFile(
        browser,
        [
          "--headless=new",
          "--disable-gpu",
          "--disable-extensions",
          "--no-first-run",
          "--no-default-browser-check",
          "--no-pdf-header-footer",
          "--host-resolver-rules=MAP * ~NOTFOUND",
          `--user-data-dir=${join(dir, "profile")}`,
          `--print-to-pdf=${output}`,
          pathToFileURL(page).href,
        ],
        { timeout, windowsHide: true, env: safeEnvironment(env) },
        // killed: node stopped the browser for the timeout.
        (error) => (error ? reject(new ReportError(error.killed ? "pdf-timeout" : "pdf-failed")) : resolve()),
      ),
    );
    const pdf = await readFile(output).catch(() => null);
    if (!pdf || pdf.subarray(0, 5).toString() !== "%PDF-") throw new ReportError("pdf-failed");
    return pdf;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
