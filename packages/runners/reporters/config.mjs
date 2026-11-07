// Test Bench's wrapper config (ADR 0035), passed to Playwright as `--config`. A fixed file: the run's values reach it only
// through environment variables and are never written into code. Playwright loads it in the main process and in every
// worker; the version request runs in the main process only.
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { emit } from "./shared.mjs";

const NAMES = ["ts", "js", "mts", "mjs", "cts", "cjs"].map((ext) => "playwright.config." + ext);
const EVIDENCE = { trace: "retain-on-failure", screenshot: "only-on-failure", video: "retain-on-failure" };
const VERSION_BYTES = 64 * 1024;
const VERSION_CHARS = 100;

/** The project's config file as Playwright would find it: the given file, or the first default name in a folder. */
function baseConfigFile() {
  const given = process.env.TEST_BENCH_BASE_CONFIG;
  const target = given ? resolve(given) : process.cwd();
  // A missing given path throws, as Playwright does for a missing `--config`.
  if (given && !statSync(target).isDirectory()) return target;
  return NAMES.map((name) => join(target, name)).find((file) => existsSync(file)) ?? null;
}

const absolute = (dir, value) => (typeof value === "string" && value ? resolve(dir, value) : value);

/** As Playwright's own lookup: a file beside the config, else a package resolved from the config's folder. */
function script(dir, value) {
  if (typeof value !== "string" || !value) return value;
  const local = resolve(dir, value);
  if (existsSync(local)) return local;
  try {
    return createRequire(join(dir, "playwright.config.js")).resolve(value);
  } catch {
    return value;
  }
}

/** Path templates start relative to the config's folder unless they start with an absolute placeholder. */
const template = (dir, value) =>
  typeof value === "string" && value && !isAbsolute(value) && !/^\{.?(?:testDir|snapshotDir)\}/.test(value) ? join(dir, value) : value;

function expectPaths(dir, expect) {
  if (!expect || typeof expect !== "object") return expect;
  const screenshot = expect.toHaveScreenshot;
  const aria = expect.toMatchAriaSnapshot;
  return {
    ...expect,
    ...(screenshot && typeof screenshot === "object"
      ? {
          toHaveScreenshot: {
            ...screenshot,
            pathTemplate: template(dir, screenshot.pathTemplate),
            stylePath: Array.isArray(screenshot.stylePath) ? screenshot.stylePath.map((item) => absolute(dir, item)) : absolute(dir, screenshot.stylePath),
          },
        }
      : {}),
    ...(aria && typeof aria === "object" ? { toMatchAriaSnapshot: { ...aria, pathTemplate: template(dir, aria.pathTemplate) } } : {}),
  };
}

/** Fields Playwright resolves against the config's folder, which is now this file's folder: made absolute against the project's. */
function paths(dir, item, use) {
  const fixed = { ...item, use: { ...item.use, ...use } };
  for (const key of ["testDir", "snapshotDir", "outputDir"]) if (key in item) fixed[key] = absolute(dir, item[key]);
  if ("snapshotPathTemplate" in item) fixed.snapshotPathTemplate = template(dir, item.snapshotPathTemplate);
  if ("expect" in item) fixed.expect = expectPaths(dir, item.expect);
  return fixed;
}

function extend(config, dir) {
  const use = { ...EVIDENCE, ...(process.env.TEST_BENCH_BASE_URL ? { baseURL: process.env.TEST_BENCH_BASE_URL } : {}) };
  const top = paths(dir, config, use);
  top.testDir = absolute(dir, config.testDir ?? ".");
  for (const key of ["globalSetup", "globalTeardown"])
    if (key in config) top[key] = Array.isArray(config[key]) ? config[key].map((item) => script(dir, item)) : script(dir, config[key]);
  if ("tsconfig" in config) top.tsconfig = absolute(dir, config.tsconfig);
  if (config.webServer && typeof config.webServer === "object") {
    const server = (item) => (item && typeof item === "object" ? { ...item, cwd: absolute(dir, item.cwd ?? ".") } : item);
    top.webServer = Array.isArray(config.webServer) ? config.webServer.map(server) : server(config.webServer);
  }
  if (Array.isArray(config.projects)) top.projects = config.projects.map((project) => (project && typeof project === "object" ? paths(dir, project, use) : project));
  else if (process.env.TEST_BENCH_ENVIRONMENT) top.projects = [{ name: process.env.TEST_BENCH_ENVIRONMENT }];
  return top;
}

const line = (value) =>
  typeof value === "string" && value.trim() ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, VERSION_CHARS) : undefined;

/** One GET of the version URL: JSON `version`/`commit` or the first text line. Never throws; a failure reports unknown. */
async function readVersion(url) {
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000), headers: { accept: "application/json, text/plain" } });
    if (!response.ok || !response.body) throw new Error("version-unavailable");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > VERSION_BYTES) throw new Error("version-too-large");
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString("utf8");
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
    const found =
      parsed && typeof parsed === "object"
        ? { version: line(parsed.version), commit: line(parsed.commit) }
        : { version: line(body.split(/\r?\n/).find((text) => text.trim())) };
    if (!found.version && !found.commit) throw new Error("version-missing");
    emit({ code: "app-version", ...(found.version ? { version: found.version } : {}), ...(found.commit ? { commit: found.commit } : {}) });
  } catch {
    // The reason is not printed: the run only needs to know the version is unknown.
    emit({ code: "app-version", unknown: true });
  }
}

async function load() {
  let config;
  let dir = process.cwd();
  try {
    const file = baseConfigFile();
    if (file) {
      dir = resolve(file, "..");
      const module = await import(pathToFileURL(file).href);
      config = module && typeof module === "object" && "default" in module ? module.default : module;
      // A CommonJS file compiled from `export default` keeps its config one level down.
      if (config && typeof config === "object" && config.__esModule && "default" in config) config = config.default;
      if (!config || typeof config !== "object") throw new Error("Configuration file must export a single object");
    } else config = {};
  } catch (error) {
    emit({ code: "config-invalid" });
    throw error;
  }
  const extended = extend(config, dir);
  if (process.env.TEST_BENCH_VERSION_URL && process.env.TEST_WORKER_INDEX === undefined) await readVersion(process.env.TEST_BENCH_VERSION_URL);
  return extended;
}

export default await load();
