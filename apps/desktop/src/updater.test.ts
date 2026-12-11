import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { gzipSync } from "node:zlib";
import { keepTlsChecks } from "./logic.ts";
import {
  ALLOWED_HOSTS, check, clearFolder, download, holdsToken, loadSettings, markDownloaded, request, saveSettings, sha256, UpdateError, verify,
} from "./updater.ts";
import { parseTag } from "./updates.ts";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const servers: Pick<Server, "close" | "closeAllConnections">[] = [];
after(() => servers.forEach((server) => (server.closeAllConnections(), server.close())));

/** A local host; every request is recorded with its headers. */
async function host(handler: Handler) {
  const seen: IncomingMessage[] = [];
  const server = createServer((request, response) => (seen.push(request), handler(request, response)));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, source: `${origin}/repos/o/r`, seen };
}

const NAME = "test-bench-0.2.0-linux-x64.deb";
const BODY = Buffer.from("installer bytes ".repeat(1000));
const HASH = createHash("sha256").update(BODY).digest("hex");
const asset = (name: string) => ({ name, browser_download_url: "https://elsewhere.test/a", url: "https://elsewhere.test/b" });
const RELEASES = JSON.stringify([
  { tag_name: "v0.2.0", draft: false, prerelease: false, body: "New", html_url: "https://elsewhere.test/r", assets: [asset(NAME), asset("SHA256SUMS")] },
  { tag_name: "v0.1.5", draft: false, prerelease: false, body: null, html_url: "https://github.com/o/r/releases/tag/v0.1.5", assets: [] },
]);
const DOWNLOADS = "/o/r/releases/download/v0.2.0";

/** A release host with v0.2.0 for linux x64, its SHA256SUMS and installer. */
const github = (sums = `${HASH}  ${NAME}\n`): Handler => (request, response) => {
  const path = request.url ?? "";
  if (path === "/repos/o/r/releases?per_page=30") return void response.end(RELEASES);
  if (path === `${DOWNLOADS}/SHA256SUMS`) return void (sums ? response.end(sums) : response.writeHead(404).end());
  if (path === `${DOWNLOADS}/${NAME}`) return void response.writeHead(200, { "content-length": BODY.length }).end(BODY);
  response.writeHead(404).end();
};

const v = (label: string) => parseTag(`v${label}`)!;
const linux = { includePrerelease: false, suffix: "linux-x64.deb" };
const reason = (promise: Promise<unknown>) => promise.then(() => "resolved", (error: unknown) => (error instanceof UpdateError ? error.reason : String(error)));
const folder = () => mkdtempSync(join(tmpdir(), "tb-updates-"));
const options = (dir: string, signal = new AbortController().signal) => ({ label: "0.2.0", name: NAME, folder: dir, onProgress: () => undefined, signal });

test("a check reads the 30 newest releases and the candidate's SHA256SUMS, with no added header", async () => {
  const { source, seen } = await host(github());
  const result = await check({ source }, v("0.1.0"), linux);
  assert.equal(result.kind === "found" && `${result.label} ${result.name} ${result.notes}`, `0.2.0 ${NAME} New`);
  assert.equal(result.kind === "found" && result.releasePage, undefined, "a release page off github.com is dropped");
  assert.deepEqual(seen.map((r) => `${r.method} ${r.url}`), ["GET /repos/o/r/releases?per_page=30", `GET ${DOWNLOADS}/SHA256SUMS`]);
  for (const r of seen) {
    assert.equal(r.headers.cookie, undefined);
    assert.equal(r.headers.authorization, undefined);
    assert.deepEqual(Object.keys(r.headers).filter((name) => name.startsWith("x-")), []);
    assert.doesNotMatch(r.headers["user-agent"] ?? "", /0\.1\.0/);
  }
});

test("a release without a SUMS file or line has no installer; another computer gets the release without a name", async () => {
  const missing = await host(github(""));
  assert.deepEqual(await check({ source: missing.source }, v("0.1.0"), linux), { kind: "no-installer", label: "0.2.0" });
  const noLine = await host(github(`${HASH}  other.deb\n`));
  assert.deepEqual(await check({ source: noLine.source }, v("0.1.0"), linux), { kind: "no-installer", label: "0.2.0" });
  const intel = await host(github());
  const result = await check({ source: intel.source }, v("0.1.0"), { ...linux, suffix: null });
  assert.equal(result.kind === "found" && result.name, undefined);
  assert.equal(intel.seen.length, 1, "no SUMS request without an installer");
  assert.deepEqual(await check({ source: intel.source }, v("0.2.0"), linux), { kind: "up-to-date" });
});

test("with the loopback test source, a redirect to any 127.0.0.1 port is followed; localhost and a fourth hop are not", async () => {
  const other = await host((_request, response) => response.end("[]"));
  const redirecting = await host((request, response) => {
    if (request.url?.startsWith("/repos/o/r/releases")) return void response.writeHead(302, { location: "/moved" }).end();
    if (request.url === "/moved") return void response.writeHead(307, { location: `${other.source}/releases` }).end();
    response.writeHead(404).end();
  });
  assert.deepEqual(await check({ source: redirecting.source }, v("0.1.0"), linux), { kind: "up-to-date" });
  assert.equal(redirecting.seen[1]?.url, "/moved");
  assert.equal(other.seen[0]?.url, "/repos/o/r/releases");
  const away = await host((_request, response) => response.writeHead(302, { location: `http://localhost:${new URL(other.origin).port}/x` }).end());
  assert.equal(await reason(request({ source: away.source }, `${away.source}/releases`)), "unexpected");
  assert.equal(other.seen.length, 1, "localhost got no request");
  const loop = await host((_request, response) => response.writeHead(301, { location: "/again" }).end());
  assert.equal(await reason(request({ source: loop.source }, `${loop.source}/releases`)), "unexpected");
  assert.equal(loop.seen.length, 4, "the first request and three redirects");
});

test("failures map to the contract's reasons and never carry the address", async () => {
  const status = (code: number, headers: Record<string, string> = {}): Handler => (_request, response) => response.writeHead(code, headers).end("{}");
  const expectations: [Handler, string][] = [
    [status(429), "rate-limited"], [status(403, { "x-ratelimit-remaining": "0" }), "rate-limited"],
    [status(403), "unexpected"], [status(403, { "x-ratelimit-remaining": "12" }), "unexpected"], [status(401), "unexpected"],
    [status(404), "unexpected"], [status(500), "unexpected"], [status(503), "unexpected"],
    [(_request, response) => response.end("not json"), "unexpected"],
    [(_request, response) => response.end('{"message":"x"}'), "unexpected"],
    [(_request, response) => (response.write("[" + " ".repeat(1024 * 1024)), response.end("]")), "unexpected"],
  ];
  for (const [handler, expected] of expectations) {
    const { source } = await host(handler);
    const error = await check({ source }, v("0.1.0"), linux).catch((caught: unknown) => caught);
    assert.ok(error instanceof UpdateError);
    assert.equal(error.reason, expected);
    assert.doesNotMatch(`${error.message} ${error.stack}`, /127\.0\.0\.1|ratelimit/);
  }
  const slow = await host(() => undefined);
  assert.equal(await reason(request({ source: slow.source }, `${slow.source}/releases`, { timeoutMs: 100 })), "timeout");
  // Nothing listens on port 1.
  assert.equal(await reason(check({ source: "http://127.0.0.1:1/repos/o/r" }, v("0.1.0"), linux)), "offline");
});

/** A fake fetch for the real source: answers from `routes` by address, records every call with its init. */
function fakeFetch(routes: Record<string, () => Response>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return routes[url]?.() ?? new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const PRODUCTION = "https://api.github.com/repos/hakienit/test-bench-releases";
const INSTALLER = `https://github.com/hakienit/test-bench-releases/releases/download/v0.2.0/${NAME}`;
const moved = (location: string) => () => new Response(null, { status: 302, headers: { location } });

test("the real source: a 302 from github.com to the asset host is followed, and no request carries a header", async () => {
  assert.deepEqual(ALLOWED_HOSTS, ["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
  const asset = "https://release-assets.githubusercontent.com/x?sig=1";
  const { fetch, calls } = fakeFetch({ [INSTALLER]: moved(asset), [asset]: () => new Response(BODY, { headers: { "content-length": String(BODY.length) } }) });
  const dir = folder();
  const path = await download({ source: PRODUCTION, fetch }, options(dir));
  assert.deepEqual(readFileSync(path), BODY);
  assert.deepEqual(calls.map((call) => call.url), [INSTALLER, asset]);
  for (const call of calls) assert.equal(call.init && "headers" in call.init, false, call.url);
});

test("the real source: a redirect off the list, to http, to another port, with credentials or a fourth hop gets no request", async () => {
  for (const target of ["http://release-assets.githubusercontent.com/x", "https://evil.test/x", "https://github.com:8443/x", "https://u:p@release-assets.githubusercontent.com/x", "http://127.0.0.1:8080/x"]) {
    const { fetch, calls } = fakeFetch({ [INSTALLER]: moved(target), [target]: () => new Response(BODY) });
    assert.equal(await reason(request({ source: PRODUCTION, fetch }, INSTALLER)), "unexpected", target);
    assert.deepEqual(calls.map((call) => call.url), [INSTALLER], target);
    assert.equal(await reason(download({ source: PRODUCTION, fetch }, options(folder()))), "interrupted", target);
  }
  const hops = ["https://objects.githubusercontent.com/1", "https://release-assets.githubusercontent.com/2", "https://github.com/3", "https://release-assets.githubusercontent.com/4"];
  const { fetch, calls } = fakeFetch({ [INSTALLER]: moved(hops[0]!), [hops[0]!]: moved(hops[1]!), [hops[1]!]: moved(hops[2]!), [hops[2]!]: moved(hops[3]!), [hops[3]!]: () => new Response(BODY) });
  assert.equal(await reason(request({ source: PRODUCTION, fetch }, INSTALLER)), "unexpected");
  assert.deepEqual(calls.map((call) => call.url), [INSTALLER, ...hops.slice(0, 3)], "three redirects followed, the fourth target never asked");
});

test("the real source: the list and the SUMS go to api.github.com and github.com", async () => {
  const list = `${PRODUCTION}/releases?per_page=30`;
  const sums = "https://github.com/hakienit/test-bench-releases/releases/download/v0.2.0/SHA256SUMS";
  const { fetch, calls } = fakeFetch({ [list]: () => new Response(RELEASES), [sums]: () => new Response(`${HASH}  ${NAME}\n`) });
  const result = await check({ source: PRODUCTION, fetch }, v("0.1.0"), linux);
  assert.equal(result.kind, "found");
  assert.deepEqual(calls.map((call) => call.url), [list, sums]);
  for (const call of calls) assert.equal(call.init && "headers" in call.init, false, call.url);
});

// A throwaway self-signed certificate for 127.0.0.1, made for this test only (openssl req -x509, P-256, 100 years).
const TLS_KEY = `${["-----BEGIN", "PRIVATE KEY-----"].join(" ")}
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg+YbgeWp1rJM5OuWW
wjsamJCA+tjTnvw/WpXObtCtQ22hRANCAASbAvO5Sp/A68viQHWbdDeTbLnglRKu
f4s+PgrfGzGpQSprYfRRSE7pOF0szhSZTSVtPpcwWIBC+ZzN2EDsqyTy
-----END PRIVATE KEY-----
`;
const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBkDCCATagAwIBAgIUCOPgdUm4iMB7BmTNSJDtKxCkiZ8wCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTEwNTEzNTkyNloYDzIxMjYxMDEy
MTM1OTI2WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAASbAvO5Sp/A68viQHWbdDeTbLnglRKuf4s+PgrfGzGpQSprYfRRSE7p
OF0szhSZTSVtPpcwWIBC+ZzN2EDsqyTyo2QwYjAdBgNVHQ4EFgQUXuSQFYDfdAnD
Of/y0IMPYxgf+kswHwYDVR0jBBgwFoAUXuSQFYDfdAnDOf/y0IMPYxgf+kswDwYD
VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0gAMEUC
IQDGIBOm+GBASGBDJkeJ54dXT3DfBM/Gp29PQg2vYwlrCgIgHybKZGLDLY5/iK5J
k90lWpYqP+DoE4PQG+nmXoIZs0Q=
-----END CERTIFICATE-----
`;

test("NODE_TLS_REJECT_UNAUTHORIZED=0 from the user's environment does not turn off the check of the host's certificate", async () => {
  const seen: IncomingMessage[] = [];
  const server = createTlsServer({ key: TLS_KEY, cert: TLS_CERT }, (request, response) => (seen.push(request), github()(request, response)));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const source = `https://127.0.0.1:${(server.address() as AddressInfo).port}/repos/o/r`;
  const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try {
    keepTlsChecks(process.env);
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    assert.equal(await reason(check({ source }, v("0.1.0"), linux)), "offline");
    assert.equal(seen.length, 0, "no request reached the host");
  } finally {
    if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
  }
});

test("a download is written as .part and renamed after the last byte", async () => {
  const { source } = await host(github());
  const dir = folder();
  const updates: number[] = [];
  const path = await download({ source }, { ...options(dir), onProgress: (progress) => updates.push(progress.received) });
  assert.equal(path, join(dir, NAME));
  assert.deepEqual(readFileSync(path), BODY);
  assert.deepEqual(readdirSync(dir), [NAME]);
  assert.ok(updates.length >= 1);
  assert.deepEqual(await verify(path, NAME, `${HASH.toUpperCase()} *${NAME}\n`), { ok: true, hash: HASH });
});

/** A host that sends some bytes of the installer and then nothing more. */
const hanging = (): Handler => (_request, response) => {
  response.writeHead(200, { "content-length": BODY.length * 2 });
  response.write(BODY);
};

test("a cancel stops the download at once and deletes the partial file", async () => {
  const { source } = await host(hanging());
  const dir = folder();
  const controller = new AbortController();
  const started = Date.now();
  const running = reason(download({ source }, { ...options(dir, controller.signal), onProgress: () => controller.abort() }));
  assert.equal(await running, "cancelled");
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(readdirSync(dir), []);
});

test("no data for the stall time, a dropped connection or a refused redirect fail the download and leave no file", async () => {
  const stall = await host(hanging());
  const dir = folder();
  assert.equal(await reason(download({ source: stall.source }, { ...options(dir), stallMs: 200 })), "stalled");
  const drop = await host((_request, response) => {
    response.writeHead(200, { "content-length": BODY.length * 2 });
    response.write(BODY, () => response.destroy());
  });
  assert.equal(await reason(download({ source: drop.source }, options(dir))), "interrupted");
  const other = await host(github());
  const away = await host((_request, response) => response.writeHead(302, { location: `http://localhost:${new URL(other.origin).port}/x` }).end());
  assert.equal(await reason(download({ source: away.source }, options(dir))), "interrupted");
  assert.equal(other.seen.length, 0);
  assert.deepEqual(readdirSync(dir), []);
});

test("more bytes than the cap or the stated length fail the download and leave no file", async () => {
  const dir = folder();
  const { source } = await host(github());
  assert.equal(await reason(download({ source }, { ...options(dir), maxBytes: 100 })), "interrupted");
  const chunked = await host((_request, response) => response.end(BODY));
  assert.equal(await reason(download({ source: chunked.source }, { ...options(dir), maxBytes: BODY.length - 1 })), "interrupted");
  assert.ok(await download({ source: chunked.source }, { ...options(dir), maxBytes: BODY.length }), "exactly the cap is accepted");
  // The stated length counts the compressed bytes; the decoded body is longer than the host said.
  const packed = gzipSync(BODY);
  const longer = await host((_request, response) => response.writeHead(200, { "content-encoding": "gzip", "content-length": packed.length }).end(packed));
  const other = folder();
  assert.equal(await reason(download({ source: longer.source }, options(other))), "interrupted");
  assert.deepEqual(readdirSync(dir), [NAME], "only the download at the cap");
  assert.deepEqual(readdirSync(other), []);
});

test("the installer is marked as downloaded from the internet without changing its content", async () => {
  const dir = folder();
  const file = join(dir, NAME);
  writeFileSync(file, BODY);
  const calls: string[][] = [];
  const exec = async (command: string, args: string[]) => void calls.push([command, ...args]);
  await markDownloaded(file, `https://github.com/o/r/releases/download/v0.2.0/${NAME}?x=1`, "win32", exec);
  assert.equal(readFileSync(`${file}:Zone.Identifier`, "utf8"), "[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://github.com\r\n");
  if (process.platform === "win32") assert.deepEqual(readdirSync(dir), [NAME], "an NTFS stream, not another file");
  assert.equal(await sha256(file), HASH, "the stream is not part of the content the hash reads");
  await markDownloaded(file, "https://github.com/o/r", "darwin", exec, () => 0x6a000000 * 1000 + 999);
  await markDownloaded(file, "https://github.com/o/r", "linux", exec);
  assert.deepEqual(calls, [["/usr/bin/xattr", "-w", "com.apple.quarantine", "0081;6a000000;Test Bench;", file]], "macOS only; Linux gets no mark");
  await assert.rejects(markDownloaded(join(dir, "missing", NAME), "https://github.com", "win32", exec));
  await assert.rejects(markDownloaded(file, "https://github.com", "darwin", () => Promise.reject(new Error("xattr failed"))));
});

test("a file that does not match, or has no SUMS line, is deleted", async () => {
  const dir = folder();
  const file = join(dir, NAME);
  writeFileSync(file, "swapped");
  assert.deepEqual(await verify(file, NAME, `${HASH}  ${NAME}\n`), { ok: false, reason: "mismatch" });
  assert.equal(existsSync(file), false);
  writeFileSync(file, BODY);
  assert.deepEqual(await verify(file, NAME, `${HASH}  other.deb\n`), { ok: false, reason: "unchecked" });
  assert.equal(existsSync(file), false);
  writeFileSync(file, BODY);
  assert.deepEqual(await verify(file, NAME, undefined), { ok: false, reason: "unchecked" });
  assert.deepEqual(await verify(join(dir, "gone"), "gone", `${HASH}  gone\n`), { ok: false, reason: "mismatch" });
});

test("the updates folder is emptied at start", () => {
  const dir = join(folder(), "updates");
  clearFolder(dir);
  writeFileSync(join(dir, `${NAME}.part`), "left over");
  clearFolder(dir);
  assert.deepEqual(readdirSync(dir), []);
});

test("settings default when missing or broken, survive a save with the failure fields, and never keep an older token", () => {
  const file = join(folder(), "settings.json");
  assert.deepEqual(loadSettings(file), { autoCheck: true, includePrerelease: false });
  assert.equal(holdsToken(file), false);
  writeFileSync(file, "{ broken");
  assert.deepEqual(loadSettings(file), { autoCheck: true, includePrerelease: false });
  writeFileSync(file, JSON.stringify({ updates: { autoCheck: "no", includePrerelease: true, lastAttempt: "x", skipped: 3, failingSince: "1", failureNotified: 1 } }));
  assert.deepEqual(loadSettings(file), { autoCheck: true, includePrerelease: true });
  const settings = { autoCheck: false, includePrerelease: false, skipped: "0.2.0", lastAttempt: 5, failingSince: 4, failureNotified: true };
  saveSettings(file, settings);
  assert.deepEqual(loadSettings(file), settings);
  assert.deepEqual(readdirSync(join(file, "..")), ["settings.json"], "no temporary file left");
  // A value shaped like an old token, built from parts.
  const old = ["glpat", "x".repeat(20)].join("-");
  writeFileSync(file, JSON.stringify({ updates: { ...settings, token: old } }));
  assert.equal(holdsToken(file), true);
  const loaded = loadSettings(file);
  assert.deepEqual(loaded, settings, "the token is not read");
  saveSettings(file, loaded);
  assert.equal(holdsToken(file), false);
  assert.doesNotMatch(readFileSync(file, "utf8"), /token|glpat/);
});
