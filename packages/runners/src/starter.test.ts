import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { httpUrl } from "@test-bench/core";
import { STARTER_INSTALL_COMMAND, STARTER_VERSIONS, starterFiles } from "./index.ts";

const A = "https://example.com/app/";
const B = "http://localhost:4100/other";
const TITLES = ["page loads with a 2xx status", "page has a title", "page has no console errors", "key landmarks are visible", "page screenshot is saved"];
const require = createRequire(import.meta.url);
let base: string;
let count = 0;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-starter-"));
});
after(() => rm(base, { recursive: true, force: true }));

const file = (url: string, path: string) => starterFiles(url).find((item) => item.path === path)!.content;

/** Writes the files into a fresh folder with a stub `@playwright/test`, so the real generated files are loaded. */
async function folder(url: string) {
  const dir = join(base, `f${count++}`);
  await mkdir(join(dir, "tests"), { recursive: true });
  await mkdir(join(dir, "node_modules", "@playwright", "test"), { recursive: true });
  await writeFile(join(dir, "node_modules", "@playwright", "test", "package.json"), JSON.stringify({ name: "@playwright/test", main: "index.js" }));
  await writeFile(join(dir, "node_modules", "@playwright", "test", "index.js"), "exports.defineConfig = (config) => config;\n");
  for (const { path, content } of starterFiles(url)) await writeFile(join(dir, path), content);
  return dir;
}

async function playwrightConfig(url: string, env?: string) {
  const dir = await folder(url);
  const previous = process.env.TEST_BENCH_BASE_URL;
  if (env === undefined) delete process.env.TEST_BENCH_BASE_URL;
  else process.env.TEST_BENCH_BASE_URL = env;
  try {
    return (await import(pathToFileURL(join(dir, "playwright.config.ts")).href)).default;
  } finally {
    if (previous === undefined) delete process.env.TEST_BENCH_BASE_URL;
    else process.env.TEST_BENCH_BASE_URL = previous;
  }
}

async function lighthouseConfig(url: string, env?: string) {
  const dir = await folder(url);
  const previous = process.env.TEST_BENCH_BASE_URL;
  if (env === undefined) delete process.env.TEST_BENCH_BASE_URL;
  else process.env.TEST_BENCH_BASE_URL = env;
  try {
    return require(join(dir, "lighthouserc.js"));
  } finally {
    if (previous === undefined) delete process.env.TEST_BENCH_BASE_URL;
    else process.env.TEST_BENCH_BASE_URL = previous;
  }
}

test("AC1: exactly four files, in writing order, for any valid URL", () => {
  assert.deepEqual(starterFiles(A).map((item) => item.path), ["package.json", "playwright.config.ts", "tests/smoke.spec.ts", "lighthouserc.js"]);
  assert.equal(STARTER_INSTALL_COMMAND, "npm install");
  for (const version of Object.values(STARTER_VERSIONS)) assert.match(version, /^\d+\.\d+\.\d+$/);
});

test("package.json: private, the two exact dev dependencies, no scripts, no type, no URL", () => {
  const content = file(A, "package.json");
  assert.ok(content.endsWith("}\n"));
  assert.deepEqual(JSON.parse(content), { name: "starter-tests", private: true, devDependencies: { ...STARTER_VERSIONS } });
  assert.equal(content.includes("example.com"), false);
});

test("AC2, AC3: the smoke spec has the five titles in order, no URL, and only read actions", async () => {
  const spec = file(A, "tests/smoke.spec.ts");
  assert.deepEqual([...spec.matchAll(/^test\("([^"]+)"/gm)].map((match) => match[1]), TITLES);
  assert.equal(spec, file(B, "tests/smoke.spec.ts"));
  assert.doesNotMatch(spec, /https?:|\/\/\w|example\.com/);
  for (const token of [".click(", ".fill(", ".type(", ".press(", ".route(", ".setInputFiles(", ".post(", ".put(", ".patch(", ".delete(", "toHaveScreenshot"]) {
    assert.equal(spec.includes(token), false, token);
  }
  assert.equal([...spec.matchAll(/page\.goto\(baseURL!/g)].length, 5);
  // The reporter records only attachments that have a file path.
  assert.match(spec, /page\.screenshot\(\{ path \}\)[\s\S]*testInfo\.attach\("page", \{ path, contentType: "image\/png" \}\)/);
  assert.doesNotMatch(spec, /body:/);
  // A failure shows the status; landmarks must be visible, not just present; the console test says why it may be noisy.
  assert.match(spec, /expect\(status\)\.toBeGreaterThanOrEqual\(200\);\s+expect\(status\)\.toBeLessThan\(300\);/);
  assert.match(spec, /landmarks\.filter\(\{ visible: true \}\)\.first\(\)/);
  assert.match(spec, /\/\/ Console errors from third-party scripts can make this test fail/);
  for (const { path, content } of starterFiles(A)) {
    if (path.endsWith(".ts")) assert.doesNotThrow(() => stripTypeScriptTypes(content), path);
  }
});

test("AC4, AC5: playwright.config.ts falls back to the stored URL and drives the installed Chrome", async () => {
  const config = await playwrightConfig(A);
  assert.equal(config.use.baseURL, new URL(A).href);
  assert.equal(config.use.channel, "chrome");
  assert.equal(config.testDir, "tests");
  assert.equal(config.retries, 0);
  assert.equal((await playwrightConfig(A, "http://staging.invalid/")).use.baseURL, "http://staging.invalid/");
  assert.equal((await playwrightConfig(A, "")).use.baseURL, new URL(A).href);
});

test("AC6, AC7: Lighthouse config follows TEST_BENCH_BASE_URL, uploads to the filesystem, asserts and serves nothing", async () => {
  assert.deepEqual((await lighthouseConfig(A, B)).ci.collect.url, [B]);
  const config = await lighthouseConfig(A);
  assert.deepEqual(config.ci.collect.url, [A]);
  assert.deepEqual(config, { ci: { collect: { url: [A], numberOfRuns: 1 }, upload: { target: "filesystem", outputDir: ".lighthouseci" } } });
  assert.equal("assert" in config.ci, false);
  assert.equal("startServerCommand" in config.ci.collect, false);
});

test("AC8: a hostile URL is one JSON string constant and changes nothing else", async () => {
  const plain = "https://example.com/p?q=x";
  for (const hostile of ["'", '"', "`", "${x}", "\\", "</script>", "*/", " ", "'};process.exit(1);//"]) {
    const url = `https://example.com/p?q=${hostile}`;
    const href = httpUrl(url, "baseUrl");
    for (const path of ["playwright.config.ts", "lighthouserc.js"]) {
      const content = file(url, path);
      assert.equal(content.split(JSON.stringify(href)).length, 2, `${path} holds the JSON literal once`);
      assert.match(content, new RegExp(`^const BASE_URL = ${JSON.stringify(href).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")};$`, "m"));
      // Replacing the literal by the plain one gives the plain file: no other statement moved.
      assert.equal(content.replace(JSON.stringify(href), JSON.stringify(httpUrl(plain, "baseUrl"))), file(plain, path));
    }
    for (const path of ["package.json", "tests/smoke.spec.ts"]) assert.equal(file(url, path), file(plain, path));
    assert.equal((await playwrightConfig(url)).use.baseURL, href);
    assert.deepEqual((await lighthouseConfig(url)).ci.collect.url, [href]);
  }
});

test("AC9, AC10: stored URLs that are not plain http(s), or hold credentials, are refused", () => {
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "ftp://h/", "data:text/html,x", "//h/", "not a url"]) {
    assert.throws(() => starterFiles(url), { field: "baseUrl", code: "invalid-url" }, url);
  }
  assert.throws(() => starterFiles("https://user:pw@example.com/"), { field: "baseUrl", code: "credentials-in-url" });
  assert.throws(() => starterFiles("https://:pw@example.com/"), { field: "baseUrl", code: "credentials-in-url" });
});
