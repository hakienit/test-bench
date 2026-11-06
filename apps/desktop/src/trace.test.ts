// TB-059 criterion 32 (ADR 0027): the trace listener serves the viewer folder and the one trace, nothing else.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type ServedTrace, serveTrace } from "./trace.ts";

let base: string;
let served: ServedTrace;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-trace-"));
  const viewer = join(base, "viewer");
  await mkdir(join(viewer, "assets"), { recursive: true });
  await writeFile(join(viewer, "index.html"), "<!doctype html><title>viewer</title>");
  await writeFile(join(viewer, "assets", "app.js"), "export {};");
  await writeFile(join(viewer, "notes.txt"), "no type for this");
  await writeFile(join(base, "secret.js"), "outside");
  await writeFile(join(base, "run.zip"), "PK\u0003\u0004trace");
  // A link out of the viewer folder (needs the privilege on Windows; skipped there when refused).
  await symlink(join(base, "secret.js"), join(viewer, "link.js")).catch(() => undefined);
  served = await serveTrace(viewer, join(base, "run.zip"));
});

after(async () => {
  await served.close();
  await rm(base, { recursive: true, force: true });
});

/** A raw request, so the path reaches the server exactly as written. */
function call(path: string, method = "GET", host?: string): Promise<{ status: number; type?: string; body: string }> {
  const url = new URL(served.prefix);
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port: url.port, path, method, headers: host ? { host } : {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, type: res.headers["content-type"], body }));
    });
    req.on("error", fail);
    req.end();
  });
}

const prefix = () => new URL(served.prefix).pathname;

test("TB-059 32: the listener is on loopback, under a random 32-hex prefix, and the page loads the trace from it", () => {
  const url = new URL(served.url);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(prefix(), /^\/[0-9a-f]{32}\/$/);
  assert.equal(url.pathname, prefix() + "index.html");
  assert.equal(url.searchParams.get("trace"), served.prefix + "trace.zip");
});

test("TB-059 32: the viewer's files and the trace are served under the prefix", async () => {
  const page = await call(prefix() + "index.html");
  assert.equal(page.status, 200);
  assert.equal(page.type, "text/html; charset=utf-8");
  assert.equal((await call(prefix() + "assets/app.js")).body, "export {};");
  const trace = await call(prefix() + "trace.zip");
  assert.equal(trace.status, 200);
  assert.equal(trace.type, "application/zip");
  assert.equal((await call(prefix() + "trace.zip", "HEAD")).status, 200);
});

test("TB-059 32: a wrong prefix, an escape, an unknown type or a link out of the folder is 404", async () => {
  assert.equal((await call("/index.html")).status, 404, "no prefix");
  assert.equal((await call("/" + "0".repeat(32) + "/index.html")).status, 404, "wrong prefix");
  assert.equal((await call(prefix() + "../secret.js")).status, 404, "dot segments");
  assert.equal((await call(prefix() + "%2e%2e/secret.js")).status, 404, "encoded dots");
  assert.equal((await call(prefix() + "..%2fsecret.js")).status, 404, "encoded slash");
  assert.equal((await call(prefix() + "..%5csecret.js")).status, 404, "encoded backslash");
  assert.equal((await call(prefix() + "%E0%A4%A")).status, 404, "bad encoding");
  assert.equal((await call(prefix() + "notes.txt")).status, 404, "type outside the list");
  assert.equal((await call(prefix() + "missing.js")).status, 404);
  assert.equal((await call(prefix() + "link.js")).status, 404, "link out of the viewer folder");
});

test("TB-059 32: only GET and HEAD; a foreign Host is refused", async () => {
  assert.equal((await call(prefix() + "index.html", "POST")).status, 405);
  assert.equal((await call(prefix() + "trace.zip", "PUT")).status, 405);
  assert.equal((await call(prefix() + "index.html", "GET", "evil.example:80")).status, 404);
});

// main.ts imports electron, so the test reads its source (as window-icon.test.ts does).
test("TB-059 32: the trace window's links open nothing, not even the system browser; the app's own windows keep theirs", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
  assert.match(source, /lock\(window, \(url\) => url\.startsWith\(served\.prefix\), false\);/, "the trace window opts out");
  assert.match(source, /lock\(window, \(url\) => sameOrigin\(url, info\.origin\)\);/, "the dashboard keeps the default");
  assert.match(source, /const target = external \? externalUrl\(url\) : null;/, "lock asks for the external target only when allowed");
});
