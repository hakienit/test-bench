import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { executeRun, type RunSpec, starterFiles } from "./index.ts";

// TB-074 acceptance view of the generator (AC1-AC10, loaded for real in child processes) and of the generated tests run
// with the installed Chrome (AC50-AC54). AC55 (a run-level environment through RunManager) lives in
// apps/server/src/tb074-starter.test.ts, because RunManager is the server's. AC54 needs a Lighthouse CI install and runs
// only when TB074_LHCI_DIR names a folder where `npm install` of a generated package.json ran.

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const TITLES = ["page loads with a 2xx status", "page has a title", "page has no console errors", "key landmarks are visible", "page screenshot is saved"];
const PATHS = ["package.json", "playwright.config.ts", "tests/smoke.spec.ts", "lighthouserc.js"];
const A = "https://example.com/app/";
const B = "http://localhost:4100/other";
const NO_ENV = Symbol("unset");
let base = "";
let count = 0;

const file = (url: string, path: string) => starterFiles(url).find((item) => item.path === path)!.content;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tbq074-gen-"));
});
after(() => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

/** Writes the generated files into a fresh folder; `@playwright/test` is a stub that returns the config it is given. */
async function written(url: string, stub = true): Promise<string> {
  const dir = join(base, "g" + count++);
  await mkdir(join(dir, "tests"), { recursive: true });
  for (const { path, content } of starterFiles(url)) await writeFile(join(dir, path), content);
  if (stub) {
    const pkg = join(dir, "node_modules", "@playwright", "test");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@playwright/test", main: "index.js" }));
    await writeFile(join(pkg, "index.js"), "exports.defineConfig = (config) => config;\n");
  }
  return dir;
}

function childEnv(variable: string | typeof NO_ENV): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.TEST_BENCH_BASE_URL;
  if (variable !== NO_ENV) env.TEST_BENCH_BASE_URL = variable as string;
  return env;
}

/** Loads a generated config in its own process, so each environment state is a fresh load. */
function load(dir: string, name: "playwright.config.ts" | "lighthouserc.js", variable: string | typeof NO_ENV = NO_ENV): any {
  const url = pathToFileURL(join(dir, name)).href;
  const script = name === "lighthouserc.js" ? `console.log(JSON.stringify(require(${JSON.stringify(join(dir, name))})))` : `import(${JSON.stringify(url)}).then((m) => console.log(JSON.stringify(m.default)))`;
  const out = execFileSync(process.execPath, ["-e", script], { cwd: dir, env: childEnv(variable), encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

// ---------------------------------------------------------------- AC1-AC10

test("AC1: base URL https://example.com/app/ gives exactly four files, in the order they are written", () => {
  assert.deepEqual(starterFiles(A).map((item) => item.path), PATHS);
  assert.ok(starterFiles(A).every((item) => item.content.length > 0));
});

test("AC2: the smoke spec declares exactly the five titles, in order, for any valid base URL", () => {
  for (const url of [A, B, "https://example.com", "http://127.0.0.1:3000/x?y=1"]) {
    const spec = file(url, "tests/smoke.spec.ts");
    const declared = [...spec.matchAll(/^test\(\s*"([^"]+)"/gm)].map((match) => match[1]);
    assert.deepEqual(declared, TITLES, url);
    assert.equal([...spec.matchAll(/\btest\(/g)].length, 5, "no other test( call: " + url);
  }
});

test("AC3: the smoke spec holds no URL literal and none of the write or click calls", () => {
  const spec = file(A, "tests/smoke.spec.ts");
  for (const token of [".click(", ".fill(", ".type(", ".press(", ".route(", ".setInputFiles(", ".post(", ".put(", ".patch(", ".delete(", "toHaveScreenshot"]) assert.ok(!spec.includes(token), "forbidden: " + token);
  assert.ok(!/https?:\/\//i.test(spec), "no URL literal");
  assert.ok(!spec.includes("example.com"), "the base URL is not in the spec");
  assert.equal(spec, file(B, "tests/smoke.spec.ts"), "the spec does not depend on the URL");
});

test("AC4: with TEST_BENCH_BASE_URL unset the loaded playwright config has use.baseURL equal to the base URL; the variable wins when set", async () => {
  const dir = await written(A);
  assert.equal(load(dir, "playwright.config.ts").use.baseURL, A);
  assert.equal(load(dir, "playwright.config.ts", B).use.baseURL, B);
});

test("AC5: the loaded playwright config launches the installed Chrome", async () => {
  const dir = await written(A);
  assert.equal(load(dir, "playwright.config.ts").use.channel, "chrome");
});

test("AC6: the lighthouse config collects [B] when TEST_BENCH_BASE_URL is B and [A] when it is unset", async () => {
  const dir = await written(A);
  assert.deepEqual(load(dir, "lighthouserc.js", B).ci.collect.url, [B]);
  assert.deepEqual(load(dir, "lighthouserc.js").ci.collect.url, [A]);
});

test("AC7: the lighthouse config uploads to the filesystem target in .lighthouseci and has no assert and no startServerCommand", async () => {
  const config = load(await written(A), "lighthouserc.js");
  assert.equal(config.ci.upload.target, "filesystem");
  assert.equal(config.ci.upload.outputDir, ".lighthouseci");
  assert.ok(!("assert" in config.ci) && !("assert" in config), "no assert key");
  assert.ok(!("startServerCommand" in config.ci.collect) && !("startServerCommand" in config.ci), "no startServerCommand key");
  assert.ok(!/assert|startServerCommand/.test(file(A, "lighthouserc.js").replace(/^\/\/.*$/gm, "")), "not even as text");
});

test("AC8: a URL with quotes, a backtick, ${x}, a backslash, </script> or */ is a JSON-quoted string in the configs and changes nothing else", async () => {
  const hostile = ["'", '"', "`", "${x}", "\\", "</script>", "*/"].map((token) => `https://example.com/p?q=a${token}b`).concat("https://example.com/p?q='\"`${x}\\</script>*/#frag'`");
  // Non-vacuous: the normalised form still holds the characters that break a quote, a template or a comment.
  const joined = hostile.map((url) => new URL(url).href).join("\n");
  for (const raw of ["${x}", "\\", "*/"]) assert.ok(joined.includes(raw), "fixture keeps " + raw);
  const plain = await written("https://example.com/p?q=plain");
  const plainPlaywright = load(plain, "playwright.config.ts");
  const plainLighthouse = load(plain, "lighthouserc.js");
  for (const url of hostile) {
    const href = new URL(url).href;
    const dir = await written(url);
    for (const name of ["playwright.config.ts", "lighthouserc.js"]) {
      const text = readFileSync(join(dir, name), "utf8");
      assert.ok(text.includes(`const BASE_URL = ${JSON.stringify(href)};`), `${name}: JSON-quoted constant for ${url}`);
      assert.equal(text.split(JSON.stringify(href).slice(1, -1)).length - 1, 1, `${name}: the URL appears once, as the constant`);
    }
    for (const name of ["package.json", "tests/smoke.spec.ts"]) assert.ok(!readFileSync(join(dir, name), "utf8").includes(JSON.stringify(href).slice(1, -1)), name + " holds no URL");
    const playwright = load(dir, "playwright.config.ts");
    assert.equal(playwright.use.baseURL, href);
    assert.deepEqual({ ...playwright, use: { ...playwright.use, baseURL: "" } }, { ...plainPlaywright, use: { ...plainPlaywright.use, baseURL: "" } }, "no other key of the playwright config changed");
    const lighthouse = load(dir, "lighthouserc.js");
    assert.deepEqual(lighthouse.ci.collect.url, [href]);
    assert.deepEqual({ ...lighthouse, ci: { ...lighthouse.ci, collect: { ...lighthouse.ci.collect, url: [] } } }, { ...plainLighthouse, ci: { ...plainLighthouse.ci, collect: { ...plainLighthouse.ci.collect, url: [] } } }, "no other key of the lighthouse config changed");
  }
});

test("AC9: file:, javascript:, ftp:, data: and protocol-relative base URLs are refused with invalid-url", () => {
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "ftp://h/", "data:text/html,x", "//h/", "not a url"])
    assert.throws(() => starterFiles(url), (error: any) => error.code === "invalid-url" && error.field === "baseUrl", url);
});

test("AC10: a base URL with credentials is refused with credentials-in-url", () => {
  for (const url of ["https://user:pw@example.com/", "http://user@example.com/"]) assert.throws(() => starterFiles(url), (error: any) => error.code === "credentials-in-url" && error.field === "baseUrl", url);
});

// ---------------------------------------------------------------- AC50-AC54 (installed Chrome)

const sampleRequire = createRequire(join(SAMPLE, "package.json"));
const playwright = sampleRequire(sampleRequire.resolve("playwright", { paths: [dirname(sampleRequire.resolve("@playwright/test"))] }));
const chrome: boolean = await playwright.chromium.launch({ channel: "chrome" }).then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);
const NO_CHROME = "Google Chrome is not installed on this computer (channel chrome)";

interface Site {
  server: Server;
  origin: string;
  requests: Array<{ method: string; url: string }>;
}

async function site(answer: (url: string) => { status: number; body: string }): Promise<Site> {
  const requests: Site["requests"] = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method ?? "", url: request.url ?? "" });
    const { status, body } = answer(request.url ?? "");
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests };
}
const close = (s: Site) => new Promise((done) => s.server.close(done));
const GOOD = `<!doctype html><html><head><title>Shop</title></head><body><main><h1>Shop</h1></main></body></html>`;

/** The generated files in a fresh folder whose node_modules is the sample project's (Playwright 1.63.0). */
async function folderWithPlaywright(url: string): Promise<string> {
  const dir = await written(url, false);
  await symlink(join(SAMPLE, "node_modules"), join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  return dir;
}

function spec(dir: string, name: string, env: Record<string, string>, kind: RunSpec["kind"] = "playwright"): RunSpec {
  return { kind, cwd: dir, args: [], env, secrets: [], artifactsDir: join(dir, "..", name + "-artifacts"), scratchDir: join(dir, "..", name + "-scratch"), timeoutMs: 110_000, signal: new AbortController().signal, onEvent: () => {} };
}

// Each of these runs the real generated spec in Chrome: about 6 to 10 s alone; 120 s is the cap under load.
// AC50 and AC51 read the same run.
let good: Promise<{ outcome: Awaited<ReturnType<typeof executeRun>>; requests: Site["requests"]; dir: string }> | undefined;
function goodRun() {
  good ??= (async () => {
    const s = await site(() => ({ status: 200, body: GOOD }));
    try {
      const dir = await folderWithPlaywright("https://example.com/app/");
      return { outcome: await executeRun(spec(dir, "ok", { TEST_BENCH_BASE_URL: s.origin + "/app/" })), requests: s.requests, dir };
    } finally {
      await close(s);
    }
  })();
  return good;
}

test("AC50: against a good page at /app/ the five tests pass, only GETs reach the site and the first is for /app/", { timeout: 120_000 }, async (t) => {
  if (!chrome) return t.skip(NO_CHROME);
  const { outcome, requests } = await goodRun();
  assert.equal(outcome.status, "passed", JSON.stringify(outcome.results.map((r) => [r.title, r.status, r.message])) + outcome.logs.stderr);
  assert.deepEqual(outcome.results.map((r) => r.title).sort(), [...TITLES].sort());
  assert.ok(outcome.results.every((r) => r.status === "passed"));
  assert.ok(requests.every((r) => r.method === "GET"), "only GET: " + JSON.stringify(requests));
  assert.equal(requests[0]?.url, "/app/");
});

test("AC51: in that run the test 'page screenshot is saved' lists a png attachment inside the artifacts folder", { timeout: 120_000 }, async (t) => {
  if (!chrome) return t.skip(NO_CHROME);
  const { outcome, dir } = await goodRun();
  const shot = outcome.results.find((r) => r.title === "page screenshot is saved")!;
  const png = shot.attempts?.flatMap((a) => a.attachments).find((a) => a.contentType === "image/png");
  assert.ok(png, "a png attachment: " + JSON.stringify(shot.attempts));
  assert.ok(!png.path.startsWith("/") && !png.path.includes(".."));
  assert.ok(existsSync(join(dir, "..", "ok-artifacts", png.path)), "the file is in the artifacts folder");
});

test("AC52: against a page answering 404 the test 'page loads with a 2xx status' fails", { timeout: 120_000 }, async (t) => {
  if (!chrome) return t.skip(NO_CHROME);
  const s = await site(() => ({ status: 404, body: GOOD }));
  try {
    const dir = await folderWithPlaywright("https://example.com/app/");
    const outcome = await executeRun(spec(dir, "notfound", { TEST_BENCH_BASE_URL: s.origin + "/app/" }));
    assert.equal(outcome.status, "failed", JSON.stringify(outcome));
    assert.equal(outcome.results.find((r) => r.title === "page loads with a 2xx status")?.status, "failed");
  } finally {
    await close(s);
  }
});

test("AC53: against a page that calls console.error the test 'page has no console errors' fails and the others pass", { timeout: 120_000 }, async (t) => {
  if (!chrome) return t.skip(NO_CHROME);
  const s = await site(() => ({ status: 200, body: GOOD.replace("</body>", "<script>console.error('boom')</script></body>") }));
  try {
    const dir = await folderWithPlaywright("https://example.com/app/");
    const outcome = await executeRun(spec(dir, "console", { TEST_BENCH_BASE_URL: s.origin + "/app/" }));
    assert.equal(outcome.status, "failed", JSON.stringify(outcome));
    const status = Object.fromEntries(outcome.results.map((r) => [r.title, r.status]));
    assert.equal(status["page has no console errors"], "failed");
    for (const title of TITLES.filter((t) => t !== "page has no console errors")) assert.equal(status[title], "passed", title);
  } finally {
    await close(s);
  }
});

test("AC54: the Lighthouse suite run by Test Bench has LH-PERFORMANCE, LH-ACCESSIBILITY, LH-BESTPRACTICES and LH-SEO and passes (needs TB074_LHCI_DIR)", { timeout: 300_000 }, async (t) => {
  const installed = process.env.TB074_LHCI_DIR;
  if (!installed) return t.skip("TB074_LHCI_DIR is not set: no @lhci/cli install to run (the EM runs this once by hand for Gate 2)");
  if (!chrome) return t.skip(NO_CHROME);
  if (!existsSync(join(installed, "node_modules", "@lhci", "cli", "src", "cli.js"))) return t.skip("TB074_LHCI_DIR holds no node_modules/@lhci/cli");
  const s = await site(() => ({ status: 200, body: GOOD }));
  try {
    const dir = await written("https://example.com/app/", false);
    await symlink(join(installed, "node_modules"), join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    const outcome = await executeRun(spec(dir, "lh", { TEST_BENCH_BASE_URL: s.origin + "/app/" }, "lighthouse"));
    assert.equal(outcome.status, "passed", JSON.stringify(outcome) + outcome.logs.stderr);
    assert.deepEqual(outcome.results.map((r) => r.caseId).sort(), ["LH-ACCESSIBILITY", "LH-BESTPRACTICES", "LH-PERFORMANCE", "LH-SEO"]);
  } finally {
    await close(s);
  }
});

test("AC2 and AC3, round 2: the status test shows the status with two expects, the landmark check looks at visible landmarks, and the console test says third-party scripts can fail it", () => {
  const spec = file(A, "tests/smoke.spec.ts");
  const status = spec.slice(spec.indexOf('test("page loads with a 2xx status"'), spec.indexOf('test("page has a title"'));
  assert.ok(/expect\(status\)\.toBeGreaterThanOrEqual\(200\)/.test(status) && /expect\(status\)\.toBeLessThan\(300\)/.test(status), "two expects on the status number: a failure shows it");
  assert.ok(!/toBe\(true\)/.test(status), "no bare boolean");
  const landmarks = spec.slice(spec.indexOf('test("key landmarks are visible"'), spec.indexOf('test("page screenshot is saved"'));
  assert.ok(/filter\(\{\s*visible:\s*true\s*\}\)/.test(landmarks), "only visible landmarks count");
  const before = spec.slice(0, spec.indexOf('test("page has no console errors"'));
  assert.ok(/\/\/[^\n]*third-party[^\n]*\n$/.test(before), "a comment on the line above the console test names third-party scripts");
});
