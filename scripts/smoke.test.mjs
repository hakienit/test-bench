import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { smoke } from "./smoke.mjs";

const cli = fileURLToPath(new URL("./smoke.mjs", import.meta.url));
const fast = { retryMs: 150, timeoutMs: 300, intervalMs: 30 };
// Runs that must pass get a budget a loaded CI runner cannot miss; the short one is for runs that must fail.
const patient = { retryMs: 10_000, timeoutMs: 5_000, intervalMs: 30 };
const CANARY = "CANARY-7f3a91";

const GOOD = {
  "/healthz": () => json(200, { status: "ok" }),
  "/": () => html('<!doctype html><script src="/assets/app.js"></script>'),
  "/assets/app.js": () => ({ status: 200, type: "text/javascript", body: "1" }),
  "/api/v1/projects": () => json(401, { error: "login-required" }),
};
const json = (status, value, headers = {}) => ({ status, type: "application/json", body: JSON.stringify(value), headers });
const html = (body, status = 200) => ({ status, type: "text/html; charset=utf-8", body });

// Local server: `routes` maps a path to (req, n) => { status, type, body, headers, delay } where n counts hits on it.
// `requests` records what the client sent.
async function serve(routes) {
  const requests = [];
  const hits = {};
  const sockets = new Set();
  const server = createServer((req, res) => {
    const path = req.url;
    hits[path] = (hits[path] ?? 0) + 1;
    requests.push({
      path,
      method: req.method,
      cookie: req.headers.cookie,
      authorization: req.headers.authorization,
      contentLength: req.headers["content-length"],
      transferEncoding: req.headers["transfer-encoding"],
    });
    const route = routes[path]?.(req, hits[path]);
    if (!route) return res.writeHead(404).end();
    const answer = () => {
      if (res.destroyed) return; // the client gave up first
      res.writeHead(route.status, { "content-type": route.type ?? "text/plain", ...route.headers });
      res.end(route.body ?? "");
    };
    if (route.delay) setTimeout(answer, route.delay).unref();
    else answer();
  });
  server.on("connection", (s) => sockets.add(s));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    hits,
    close: () => new Promise((resolve) => (sockets.forEach((s) => s.destroy()), server.close(resolve))),
  };
}

// Runs fn with a server, closes it after.
async function withServer(routes, fn) {
  const srv = await serve(routes);
  try {
    return await fn(srv);
  } finally {
    await srv.close();
  }
}

async function run(routes, opts = fast) {
  const lines = [];
  const result = await withServer(routes, (srv) => smoke(srv.base, { ...opts, log: (l) => lines.push(l) }));
  return { result, lines };
}

// Runs the CLI as a child (async so the in-process servers keep answering).
function runCli(args, env) {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (k.startsWith("SMOKE_") || k.endsWith("_URL")) delete clean[k];
  return new Promise((resolve) =>
    execFile(process.execPath, [cli, ...args], { env: { ...clean, ...env }, timeout: 20000 }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }),
    ),
  );
}
const lastLine = (out) => out.trim().split("\n").at(-1);
const cliEnv = (base) => ({ SMOKE_URL: base, SMOKE_RETRY_SECONDS: "1", SMOKE_TIMEOUT_SECONDS: "1", SMOKE_INTERVAL_SECONDS: "1" });

async function freePort() {
  const srv = await serve({});
  const port = new URL(srv.base).port;
  await srv.close();
  return port;
}

test("AC4: all checks right gives ok and one log line per check", async () => {
  const { result, lines } = await run(GOOD, patient);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(lines, ["healthz 200", "page 200", "asset 200", "auth 401"]);
});

test("AC4: CLI exits 0 and the last line is SMOKE OK <origin>", async () => {
  await withServer(GOOD, async (srv) => {
    const out = await runCli(["SMOKE_URL"], cliEnv(srv.base + "/ignored/path"));
    assert.equal(out.code, 0, out.stdout + out.stderr);
    assert.equal(lastLine(out.stdout), `SMOKE OK ${srv.base}`);
  });
});

const badHealthz = {
  "500": () => json(500, { status: "ok" }),
  "200 with status down": () => json(200, { status: "down" }),
  "200 with a body that is not JSON": () => ({ status: 200, type: "text/plain", body: "ok" }),
  "200 with no status field": () => json(200, {}),
  "302": () => ({ status: 302, headers: { location: "/" } }),
};
for (const [name, answer] of Object.entries(badHealthz)) {
  test(`AC5: /healthz ${name} fails as healthz`, async () => {
    const { result } = await run({ ...GOOD, "/healthz": answer });
    assert.deepEqual(result, { ok: false, check: "healthz" });
  });
}

test("AC5: CLI prints SMOKE FAILED: healthz and exits 1", async () => {
  await withServer({ ...GOOD, "/healthz": badHealthz["500"] }, async (srv) => {
    const out = await runCli(["SMOKE_URL"], cliEnv(srv.base));
    assert.equal(out.code, 1);
    assert.equal(lastLine(out.stdout), "SMOKE FAILED: healthz");
  });
});

test("AC5: a failed healthz stops the run, later checks are not requested", async () => {
  await withServer({ ...GOOD, "/healthz": badHealthz["500"] }, async (srv) => {
    await smoke(srv.base, { ...fast, log() {} });
    assert.deepEqual([...new Set(srv.requests.map((r) => r.path))], ["/healthz"]);
  });
});

const badPage = {
  "404": () => html("nope", 404),
  "200 text/plain": () => ({ status: 200, type: "text/plain", body: "<script src=/a.js></script>" }),
  "200 application/json": () => json(200, {}),
  "302 (redirect is not followed)": () => ({ status: 302, headers: { location: "/login" } }),
};
for (const [name, answer] of Object.entries(badPage)) {
  test(`AC6: GET / ${name} fails as page`, async () => {
    const { result } = await run({ ...GOOD, "/": answer, "/login": GOOD["/"] });
    assert.deepEqual(result, { ok: false, check: "page" });
  });
}

test("AC6: a 302 from / is never followed", async () => {
  await withServer({ ...GOOD, "/": badPage["302 (redirect is not followed)"], "/login": GOOD["/"] }, async (srv) => {
    await smoke(srv.base, { ...fast, log() {} });
    assert.equal(srv.hits["/login"], undefined);
  });
});

const page = (body) => ({ ...GOOD, "/": () => html(body) });
const badAsset = {
  "404 script": page('<script src="/assets/app.js"></script>'),
  "302 script": page('<script src="/assets/app.js"></script>'),
  "page without script or stylesheet": page("<h1>hi</h1><link rel=\"icon\" href=\"/favicon.ico\">"),
  "404 stylesheet": page('<link rel="stylesheet" href="/assets/app.css">'),
};
badAsset["404 script"]["/assets/app.js"] = () => ({ status: 404 });
badAsset["302 script"]["/assets/app.js"] = () => ({ status: 302, headers: { location: "/healthz" } });
badAsset["404 stylesheet"]["/assets/app.css"] = () => ({ status: 404 });
for (const [name, routes] of Object.entries(badAsset)) {
  test(`AC7: ${name} fails as asset`, async () => {
    const { result } = await run(routes);
    assert.deepEqual(result, { ok: false, check: "asset" });
  });
}

test("AC7: an asset on another origin fails and is never fetched", async () => {
  await withServer({ "/x.js": () => ({ status: 200, body: "1" }) }, async (other) => {
    for (const src of [`${other.base}/x.js`, `//${new URL(other.base).host}/x.js`]) {
      const { result } = await run(page(`<script src="${src}"></script>`));
      assert.deepEqual(result, { ok: false, check: "asset" }, src);
    }
    assert.equal(other.requests.length, 0);
  });
});

test("AC7: a stylesheet link and a relative src count as assets", async () => {
  const css = { ...page('<link rel="stylesheet" href="assets/app.css">'), "/assets/app.css": () => ({ status: 200, type: "text/css" }) };
  assert.deepEqual((await run(css, patient)).result, { ok: true });
  const rel = { ...page('<script src="app.js"></script>'), "/app.js": () => ({ status: 200 }) };
  assert.deepEqual((await run(rel, patient)).result, { ok: true });
});

test("AC7: only the first asset in document order is checked", async () => {
  const good = { ...page('<script src="/assets/app.js"></script><link rel="stylesheet" href="/missing.css">') };
  assert.deepEqual((await run(good, patient)).result, { ok: true });
  const bad = { ...page('<link rel="stylesheet" href="/missing.css"><script src="/assets/app.js"></script>') };
  assert.deepEqual((await run(bad)).result, { ok: false, check: "asset" });
});

test("AC7: data-src and data-href are not asset links, other attributes before src do not hide it", async () => {
  for (const tag of ['<script data-src="/x.js"></script>', '<link rel="stylesheet" data-href="/x.js">']) {
    const { result, lines } = await run({ ...page(tag), "/x.js": () => ({ status: 200 }) });
    assert.deepEqual(result, { ok: false, check: "asset" }, tag);
    assert.ok(lines.includes("asset no-link"), `${tag}: ${lines}`);
  }
  await withServer({ ...page('<script data-src="/x.js" data-x="1" src="/a.js"></script>'), "/a.js": () => ({ status: 200 }), "/x.js": () => ({ status: 200 }) }, async (srv) => {
    assert.deepEqual(await smoke(srv.base, { ...patient, log() {} }), { ok: true });
    assert.equal(srv.hits["/a.js"], 1);
    assert.equal(srv.hits["/x.js"], undefined);
  });
});

const badAuth = {
  "200 (data exposed)": () => json(200, [{ id: "p1" }]),
  "302 to a sign-in page": () => ({ status: 302, headers: { location: "/login" } }),
  "401 with another error code": () => json(401, { error: "forbidden" }),
  "401 with a body that is not JSON": () => ({ status: 401, body: "no" }),
  "403": () => json(403, { error: "login-required" }),
};
for (const [name, answer] of Object.entries(badAuth)) {
  test(`AC8: /api/v1/projects ${name} fails as auth`, async () => {
    const { result } = await run({ ...GOOD, "/api/v1/projects": answer, "/login": GOOD["/"] });
    assert.deepEqual(result, { ok: false, check: "auth" });
  });
}

// A run that must end is bounded by counting attempts, not by wall-clock: a loaded runner stretches time but
// cannot start an attempt earlier. Every attempt (a sleep of intervalMs, or a timeout) lasts at least `minMs`,
// so at most about retryMs / minMs start. `log` throws past the cap, so a loop that never stops fails fast
// instead of hanging; the test `timeout` is the fence for a request that never ends.
const FENCE = { timeout: 20000 };
const attemptCap = (retryMs, minMs) => Math.ceil(retryMs / (minMs - 1)); // -1: timers can fire 1 ms early
async function capped(base, opts, maxAttempts) {
  const lines = [];
  const log = (l) => {
    lines.push(l);
    if (lines.length > maxAttempts) throw new Error(`more than ${maxAttempts} attempts, the retries do not stop at the deadline`);
  };
  return { result: await smoke(base, { ...opts, log }), lines };
}

test("AC9: a refused connection stops retrying at the window and names healthz", FENCE, async () => {
  await run(GOOD); // warm up fetch: the first call in a process is slow, and a slow first attempt would end the window early
  const base = `http://127.0.0.1:${await freePort()}`;
  const opts = { retryMs: 1000, timeoutMs: 200, intervalMs: 50 };
  const { result, lines } = await capped(base, opts, attemptCap(opts.retryMs, opts.intervalMs));
  assert.deepEqual(result, { ok: false, check: "healthz" });
  assert.ok(lines.length >= 2, "retried at least once");
  for (const l of lines) assert.match(l, /^healthz \S+$/);
});

test("AC9: a server that never answers gives up at the timeout and stops retrying at the window", FENCE, async () => {
  const sockets = new Set();
  const server = createServer(() => {}); // never responds
  server.on("connection", (s) => sockets.add(s));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const opts = { retryMs: 1500, timeoutMs: 1000, intervalMs: 50 };
    const start = Date.now();
    const { result, lines } = await capped(`http://127.0.0.1:${server.address().port}`, opts, attemptCap(opts.retryMs, opts.timeoutMs + opts.intervalMs));
    const took = Date.now() - start;
    assert.deepEqual(result, { ok: false, check: "healthz" });
    assert.ok(lines.length >= 1);
    for (const l of lines) assert.equal(l, "healthz timeout");
    assert.ok(took >= opts.timeoutMs - 10, `gave up before the timeout: ${took} ms`); // timers can fire 1 ms early
    // Margin of a whole timeout: window plus one timeout is met, window plus two is not, however late the scheduler runs.
    assert.ok(took < opts.retryMs + 2 * opts.timeoutMs, `took ${took} ms`);
  } finally {
    sockets.forEach((s) => s.destroy());
    server.close();
  }
});

test("AC9: an asset attempt shares one timeout between the page and the asset", FENCE, async () => {
  // The page check (first hit on "/") answers at once. In the asset check each request takes 600 ms, under the
  // 1000 ms timeout, together over it. With one shared timeout the attempt is cut; with one per request it would pass.
  const routes = {
    ...GOOD,
    "/": (req, n) => ({ ...GOOD["/"](), delay: n === 1 ? 0 : 600 }),
    "/assets/app.js": () => ({ ...GOOD["/assets/app.js"](), delay: 600 }),
  };
  // retryMs below timeoutMs: the first asset attempt ends the run, exactly one attempt, whatever the scheduler does.
  const opts = { retryMs: 500, timeoutMs: 1000, intervalMs: 30 };
  await withServer(routes, async (srv) => {
    const { result, lines } = await capped(srv.base, opts, 3);
    assert.deepEqual(result, { ok: false, check: "asset" });
    assert.deepEqual(lines, ["healthz 200", "page 200", "asset timeout"]);
  });
});

test("AC9: CLI against a refused port exits 1 with a named check", async () => {
  const out = await runCli(["SMOKE_URL"], cliEnv(`http://127.0.0.1:${await freePort()}`));
  assert.equal(out.code, 1);
  assert.equal(lastLine(out.stdout), "SMOKE FAILED: healthz");
});

test("AC10: healthz fails twice then passes, the run is ok", async () => {
  const routes = { ...GOOD, "/healthz": (req, n) => (n <= 2 ? json(503, { status: "starting" }) : GOOD["/healthz"]()) };
  const { result, lines } = await run(routes, { retryMs: 3000, timeoutMs: 5_000, intervalMs: 20 });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(lines.slice(0, 4), ["healthz 503", "healthz 503", "healthz 200", "page 200"]);
});

test("AC10: a later check also retries (auth fails once then passes)", async () => {
  const routes = { ...GOOD, "/api/v1/projects": (req, n) => (n === 1 ? json(502, {}) : GOOD["/api/v1/projects"]()) };
  const { result } = await run(routes, { retryMs: 3000, timeoutMs: 5_000, intervalMs: 20 });
  assert.deepEqual(result, { ok: true });
});

test("AC10: a check that keeps failing stops retrying at the deadline", FENCE, async () => {
  await withServer({ ...GOOD, "/healthz": badHealthz["500"] }, async (srv) => {
    const opts = { retryMs: 600, timeoutMs: 300, intervalMs: 50 };
    const { result } = await capped(srv.base, opts, attemptCap(opts.retryMs, opts.intervalMs));
    assert.deepEqual(result, { ok: false, check: "healthz" });
    assert.ok(srv.hits["/healthz"] >= 2, `attempts: ${srv.hits["/healthz"]}`);
  });
});

test("AC11: every request is a GET with no cookie, authorization or body", async () => {
  const cookieEcho = { "set-cookie": "sid=abc; Path=/", "www-authenticate": "Bearer" };
  const routes = {
    ...GOOD,
    "/healthz": () => json(200, { status: "ok" }, cookieEcho),
    "/api/v1/projects": () => json(401, { error: "login-required" }, cookieEcho),
  };
  await withServer(routes, async (srv) => {
    assert.deepEqual(await smoke(srv.base, { ...patient, log() {} }), { ok: true });
    assert.deepEqual([...new Set(srv.requests.map((r) => r.path))], ["/healthz", "/", "/assets/app.js", "/api/v1/projects"]);
    for (const r of srv.requests) {
      assert.equal(r.method, "GET", r.path);
      assert.equal(r.cookie, undefined, r.path);
      assert.equal(r.authorization, undefined, r.path);
      assert.ok(r.contentLength === undefined || r.contentLength === "0", `${r.path} content-length ${r.contentLength}`);
      assert.equal(r.transferEncoding, undefined, r.path);
    }
  });
});

test("AC11: retried requests stay GET with no cookie after a set-cookie answer", async () => {
  const routes = {
    ...GOOD,
    "/healthz": (req, n) => (n === 1 ? json(503, {}, { "set-cookie": "sid=abc" }) : GOOD["/healthz"]()),
  };
  await withServer(routes, async (srv) => {
    await smoke(srv.base, { retryMs: 2000, timeoutMs: 300, intervalMs: 20, log() {} });
    assert.ok(srv.hits["/healthz"] >= 2);
    for (const r of srv.requests) assert.deepEqual([r.method, r.cookie, r.authorization], ["GET", undefined, undefined]);
  });
});

test("AC12: variable unset gives SMOKE FAILED naming it and exit 1", async () => {
  const out = await runCli(["STG_URL"], {});
  assert.equal(out.code, 1);
  assert.equal(lastLine(out.stdout), "SMOKE FAILED: STG_URL is not set");
});

test("AC12: variable empty gives SMOKE FAILED naming it and exit 1", async () => {
  const out = await runCli(["PROD_URL"], { PROD_URL: "" });
  assert.equal(out.code, 1);
  assert.equal(lastLine(out.stdout), "SMOKE FAILED: PROD_URL is not set");
});

test("AC12: no variable name given fails and does not pass", async () => {
  const out = await runCli([], {});
  assert.equal(out.code, 1);
  assert.match(lastLine(out.stdout), /^SMOKE FAILED: .*is not set$/);
});

test("AC14: no canary from bodies, headers, cookies or the environment appears in the output (pass run)", async () => {
  const leak = { "x-canary": CANARY, "set-cookie": `sid=${CANARY}` };
  const routes = {
    "/healthz": () => json(200, { status: "ok", secret: CANARY }, leak),
    "/": () => ({ status: 200, type: "text/html", headers: leak, body: `<!-- ${CANARY} --><script src="/a.js"></script>` }),
    "/a.js": () => ({ status: 200, headers: leak, body: CANARY }),
    "/api/v1/projects": () => json(401, { error: "login-required", detail: CANARY }, leak),
  };
  await withServer(routes, async (srv) => {
    const out = await runCli(["SMOKE_URL"], { ...cliEnv(srv.base), SMOKE_SECRET_TOKEN: CANARY });
    assert.equal(out.code, 0, out.stdout + out.stderr);
    assert.ok(!(out.stdout + out.stderr).includes(CANARY), out.stdout + out.stderr);
    for (const l of out.stdout.trim().split("\n")) {
      assert.match(l, /^((healthz|page|asset|auth) (\d{3}|[\w-]+)|SMOKE OK http:\/\/127\.0\.0\.1:\d+)$/);
    }
  });
});

for (const [name, routes] of Object.entries({
  "healthz 500": { ...GOOD, "/healthz": () => ({ status: 500, headers: { "x-canary": CANARY }, body: CANARY }) },
  "auth 200": { ...GOOD, "/api/v1/projects": () => json(200, [{ name: CANARY }], { "set-cookie": `sid=${CANARY}` }) },
})) {
  test(`AC14: no canary in the output of a failing run (${name})`, async () => {
    await withServer(routes, async (srv) => {
      const lines = [];
      await smoke(srv.base, { ...fast, log: (l) => lines.push(l) });
      assert.ok(!lines.join("\n").includes(CANARY));
      const out = await runCli(["SMOKE_URL"], { ...cliEnv(srv.base), AZURE_CLIENT_SECRET: CANARY });
      assert.equal(out.code, 1);
      assert.ok(!(out.stdout + out.stderr).includes(CANARY), out.stdout + out.stderr);
    });
  });
}

test("AC14: the unset-variable message holds no environment value", async () => {
  const out = await runCli(["STG_URL"], { AZURE_CLIENT_SECRET: CANARY });
  assert.ok(!(out.stdout + out.stderr).includes(CANARY));
});

// TB-016: started through a symlink, by its real path (a Mac tmpdir is itself a symlink), or imported. No server is involved.
const bareEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
/** Copies the script to <root>/real/scripts and links <root>/link to <root>/real; the fn gets the real, linked and importer paths. */
async function withCopy(fn) {
  const root = await mkdtemp(join(tmpdir(), "smoke-"));
  try {
    await mkdir(join(root, "real", "scripts"), { recursive: true });
    const real = join(root, "real", "scripts", "smoke.mjs");
    await copyFile(cli, real);
    await symlink(join(root, "real"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const importer = join(root, "real", "importer.mjs");
    await writeFile(importer, `import ${JSON.stringify(pathToFileURL(real).href)};\n`);
    return await fn({ real, link: join(root, "link", "scripts", "smoke.mjs"), importer });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const startScript = (args, env = {}) => spawnSync(process.execPath, args, { env: { ...bareEnv, ...env }, encoding: "utf8" });
const unlistened = async () => ({ SMOKE_URL: `http://127.0.0.1:${await freePort()}`, SMOKE_RETRY_SECONDS: "1" });

test("TB-016 AC4: started through a symlinked path with no variable name, it fails and exits 1", async () => {
  // Without realpath the main block was skipped and the script exited 0 having checked nothing.
  await withCopy(({ link }) => {
    const result = startScript([link]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout.trim(), "SMOKE FAILED: variable name is not set");
  });
});

test("TB-016 AC4b: with --preserve-symlinks-main the symlinked start still checks and exits 1", async () => {
  // The flag keeps the symlinked path in import.meta.url; a one-sided realpath made the sides differ and skipped main.
  await withCopy(({ link }) => {
    const result = startScript(["--preserve-symlinks-main", link]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout.trim(), "SMOKE FAILED: variable name is not set");
  });
});

test("TB-016 AC5: started through a symlinked path against an address nothing listens on, it fails on healthz", async () => {
  // Without realpath the main block was skipped and the script exited 0 having checked nothing.
  const env = await unlistened();
  await withCopy(({ link }) => {
    const result = startScript([link, "SMOKE_URL"], env);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(lastLine(result.stdout), "SMOKE FAILED: healthz");
  });
});

test("TB-016 AC6: started by its real path against an address nothing listens on, it fails on healthz", async () => {
  const env = await unlistened();
  await withCopy(({ real }) => {
    const result = startScript([real, "SMOKE_URL"], env);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(lastLine(result.stdout), "SMOKE FAILED: healthz");
  });
});

test("TB-016 AC7: a module that imports the script prints nothing and exits 0", async () => {
  await withCopy(({ importer }) => {
    const result = startScript([importer]);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  });
});
