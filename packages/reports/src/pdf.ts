// PDF from the HTML report through a Chromium-family browser already on the computer (Chrome, Edge,
// Chromium, Brave), so the PDF looks exactly like the printed HTML. Nothing is downloaded or installed.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { safeEnvironment } from "@test-bench/core";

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

/**
 * Prints the HTML to PDF in a throw-away browser profile with networking blocked; the page size and
 * footer come from the report's own @page rules.
 */
export async function htmlToPdf(html: string, scratch: string, env: NodeJS.ProcessEnv = process.env): Promise<Buffer> {
  const browser = await findBrowser(env);
  if (!browser) throw new ReportError("pdf-browser-missing");
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, "report-"));
  try {
    const page = join(dir, "report.html");
    const output = join(dir, "report.pdf");
    await writeFile(page, html);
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
        { timeout: 90_000, windowsHide: true, env: safeEnvironment(env) },
        (error) => (error ? reject(new ReportError("pdf-failed")) : resolve()),
      ),
    );
    const pdf = await readFile(output).catch(() => null);
    if (!pdf || pdf.subarray(0, 5).toString() !== "%PDF-") throw new ReportError("pdf-failed");
    return pdf;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
