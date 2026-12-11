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
  check, clearFolder, download, encryptToken, loadSettings, markDownloaded, request, saveSettings, sha256, storedToken, UpdateError, verify, type Host,
} from "./updater.ts";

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
  return { origin, source: `${origin}/api/v4/projects/7`, seen };
}

const NAME = "test-bench-0.2.0-linux-x64.deb";
const BODY = Buffer.from("installer bytes ".repeat(1000));
const HASH = createHash("sha256").update(BODY).digest("hex");
const RELEASES = JSON.stringify([
  { tag_name: "v0.2.0", description: "New", assets: { links: [{ name: NAME }] }, _links: { self: "https://elsewhere.test/r" } },
  { tag_name: "v0.1.5", assets: { links: [] } },
]);

/** A release host with v0.2.0 for linux x64, its SHA256SUMS and installer. */
const gitlab = (sums = `${HASH}  ${NAME}\n`): Handler => (request, response) => {
  const path = request.url ?? "";
  if (path === "/api/v4/projects/7/releases?per_page=100") return void response.end(RELEASES);
  if (path === "/api/v4/projects/7/packages/generic/test-bench-desktop/0.2.0/SHA256SUMS") return void (sums ? response.end(sums) : response.writeHead(404).end());
  if (path === `/api/v4/projects/7/packages/generic/test-bench-desktop/0.2.0/${NAME}`) return void response.writeHead(200, { "content-length": BODY.length }).end(BODY);
  response.writeHead(404).end();
};

const linux = { includePrerelease: false, suffix: "linux-x64.deb" };
const reason = (promise: Promise<unknown>) => promise.then(() => "resolved", (error: unknown) => (error instanceof UpdateError ? error.reason : String(error)));
const folder = () => mkdtempSync(join(tmpdir(), "tb-updates-"));

test("a check reads the releases and the candidate's SHA256SUMS, with the token as the only added header", async () => {
  const { source, seen } = await host(gitlab());
  const result = await check({ source, token: "glpat-secret" }, "0.1.0", linux);
  assert.equal(result.kind === "found" && `${result.label} ${result.name}`, `0.2.0 ${NAME}`);
  assert.equal(result.kind === "found" && result.releasePage, undefined, "release page on another host is dropped");
  assert.deepEqual(seen.map((r) => `${r.method} ${r.url}`), [
    "GET /api/v4/projects/7/releases?per_page=100",
    "GET /api/v4/projects/7/packages/generic/test-bench-desktop/0.2.0/SHA256SUMS",
  ]);
  for (const r of seen) {
    assert.equal(r.headers["private-token"], "glpat-secret");
    assert.equal(r.headers.cookie, undefined);
    assert.doesNotMatch(r.headers["user-agent"] ?? "", /0\.1\.0/);
  }
  const anonymous = await host(gitlab());
  await check({ source: anonymous.source }, "0.1.0", linux);
  assert.equal(anonymous.seen[0]!.headers["private-token"], undefined);
});

test("a release without a SUMS file or line has no installer; another computer gets the release without a name", async () => {
  const missing = await host(gitlab(""));
  assert.deepEqual(await check({ source: missing.source }, "0.1.0", linux), { kind: "no-installer", label: "0.2.0" });
  const noLine = await host(gitlab(`${HASH}  other.deb\n`));
  assert.deepEqual(await check({ source: noLine.source }, "0.1.0", linux), { kind: "no-installer", label: "0.2.0" });
  const intel = await host(gitlab());
  const result = await check({ source: intel.source }, "0.1.0", { ...linux, suffix: null });
  assert.equal(result.kind === "found" && result.name, undefined);
  assert.equal(intel.seen.length, 1, "no SUMS request without an installer");
  assert.deepEqual(await check({ source: intel.source }, "0.2.0", linux), { kind: "up-to-date" });
});

test("a redirect is followed on the same origin only; another port gets no request and no token", async () => {
  const other = await host((_request, response) => response.end("[]"));
  const redirecting = await host((request, response) => {
    if (request.url?.startsWith("/api/v4/projects/7/releases")) return void response.writeHead(302, { location: "/moved" }).end();
    if (request.url === "/moved") return void response.writeHead(307, { location: `${other.source}/releases` }).end();
    response.writeHead(404).end();
  });
  assert.equal(await reason(check({ source: redirecting.source, token: "glpat-secret" }, "0.1.0", linux)), "unexpected");
  assert.equal(redirecting.seen[1]?.url, "/moved");
  assert.equal(redirecting.seen[1]?.headers["private-token"], "glpat-secret");
  assert.equal(other.seen.length, 0);
  const loop = await host((_request, response) => response.writeHead(301, { location: "/again" }).end());
  assert.equal(await reason(request({ source: loop.source }, `${loop.source}/releases`)), "unexpected");
  assert.equal(loop.seen.length, 4, "the first request and three redirects");
});

test("failures map to the contract's reasons and never carry the token or the address", async () => {
  const status = (code: number) => (_request: IncomingMessage, response: ServerResponse) => response.writeHead(code).end("{}");
  const expectations: [Handler, string][] = [
    [status(401), "sign-in"], [status(403), "sign-in"], [status(404), "unexpected"], [status(500), "unexpected"], [status(503), "unexpected"],
    [(_request, response) => response.end("not json"), "unexpected"],
    [(_request, response) => response.end('{"message":"x"}'), "unexpected"],
    [(_request, response) => (response.write("[" + " ".repeat(1024 * 1024)), response.end("]")), "unexpected"],
  ];
  for (const [handler, expected] of expectations) {
    const { source } = await host(handler);
    const error = await check({ source, token: "glpat-secret" }, "0.1.0", linux).catch((caught: unknown) => caught);
    assert.ok(error instanceof UpdateError);
    assert.equal(error.reason, expected);
    assert.doesNotMatch(`${error.message} ${error.stack}`, /glpat|127\.0\.0\.1/);
  }
  const slow = await host(() => undefined);
  assert.equal(await reason(request({ source: slow.source }, `${slow.source}/releases`, { timeoutMs: 100 })), "timeout");
  // Nothing listens on port 1.
  assert.equal(await reason(check({ source: "http://127.0.0.1:1/api/v4/projects/7" }, "0.1.0", linux)), "offline");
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
  const server = createTlsServer({ key: TLS_KEY, cert: TLS_CERT }, (request, response) => (seen.push(request), gitlab()(request, response)));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const source = `https://127.0.0.1:${(server.address() as AddressInfo).port}/api/v4/projects/7`;
  const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try {
    keepTlsChecks(process.env);
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    assert.equal(await reason(check({ source, token: "glpat-secret" }, "0.1.0", linux)), "offline");
    assert.equal(seen.length, 0, "no request, so no token, reached the host");
  } finally {
    if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
  }
});

const options = (dir: string, signal = new AbortController().signal) => ({ label: "0.2.0", name: NAME, folder: dir, onProgress: () => undefined, signal });

test("a download is written as .part and renamed after the last byte", async () => {
  const { source } = await host(gitlab());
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
  const other = await host(gitlab());
  const away = await host((_request, response) => response.writeHead(302, { location: `${other.source}/x` }).end());
  assert.equal(await reason(download({ source: away.source, token: "glpat-secret" }, options(dir))), "interrupted");
  assert.equal(other.seen.length, 0);
  assert.deepEqual(readdirSync(dir), []);
});

test("more bytes than the cap or the stated length fail the download and leave no file", async () => {
  const dir = folder();
  const { source } = await host(gitlab());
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
  await markDownloaded(file, "https://gitlab.example.test/api/v4/projects/7?private_token=x", "win32", exec);
  assert.equal(readFileSync(`${file}:Zone.Identifier`, "utf8"), "[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://gitlab.example.test\r\n");
  if (process.platform === "win32") assert.deepEqual(readdirSync(dir), [NAME], "an NTFS stream, not another file");
  assert.equal(await sha256(file), HASH, "the stream is not part of the content the hash reads");
  await markDownloaded(file, "https://gitlab.example.test/api/v4/projects/7", "darwin", exec, () => 0x6a000000 * 1000 + 999);
  await markDownloaded(file, "https://gitlab.example.test/api/v4/projects/7", "linux", exec);
  assert.deepEqual(calls, [["/usr/bin/xattr", "-w", "com.apple.quarantine", "0081;6a000000;Test Bench;", file]], "macOS only; Linux gets no mark");
  await assert.rejects(markDownloaded(join(dir, "missing", NAME), "https://gitlab.example.test", "win32", exec));
  await assert.rejects(markDownloaded(file, "https://gitlab.example.test", "darwin", () => Promise.reject(new Error("xattr failed"))));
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

test("settings default when missing or broken, survive a save, and keep the token only as ciphertext", () => {
  const file = join(folder(), "settings.json");
  assert.deepEqual(loadSettings(file), { autoCheck: true, includePrerelease: false });
  writeFileSync(file, "{ broken");
  assert.deepEqual(loadSettings(file), { autoCheck: true, includePrerelease: false });
  writeFileSync(file, JSON.stringify({ updates: { autoCheck: "no", includePrerelease: true, lastAttempt: "x", skipped: 3 } }));
  assert.deepEqual(loadSettings(file), { autoCheck: true, includePrerelease: true });
  const encrypt = (plain: string) => Buffer.from([...plain].reverse().join(""));
  const decrypt = (cipher: Buffer) => [...cipher.toString()].reverse().join("");
  const settings = { autoCheck: false, includePrerelease: false, skipped: "0.2.0", lastAttempt: 5, token: encryptToken("glpat-secret", encrypt) };
  saveSettings(file, settings);
  assert.deepEqual(loadSettings(file), settings);
  assert.doesNotMatch(readFileSync(file, "utf8"), /glpat-secret/);
  assert.equal(storedToken(settings, decrypt), "glpat-secret");
  assert.equal(storedToken(settings, () => { throw new Error("other keystore"); }), undefined);
  assert.deepEqual(readdirSync(join(file, "..")), ["settings.json"], "no temporary file left");
});
