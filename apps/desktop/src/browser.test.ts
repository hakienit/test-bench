import assert from "node:assert/strict";
import test from "node:test";
import {
  addHidingStyle, allowedTop, blockedOrigin, browserCommand, Buffers, fitJpeg, HIDE_PASSWORDS, type Image, loadError, MAX_JPEG, MAX_REQUEST_URL, placeBounds,
  REMOVE_HIDING_STYLE, testBenchRequest,
} from "./browser.ts";

const session = "0b4c8f8e-2f4a-4c55-9a43-5d1c8e0f6a11";
const environment = { name: "Staging", baseUrl: "https://app.example.test/start", allowedOrigins: ["https://app.example.test", "https://id.example.test"] };

test("TB-053: each server message is a command only with every field valid", () => {
  assert.deepEqual(browserCommand({ type: "browser-open", session, environment }), { type: "browser-open", session, environment });
  assert.deepEqual(browserCommand({ type: "browser-navigate", session, url: "http://other.test/a?b=1" }), { type: "browser-navigate", session, url: "http://other.test/a?b=1" });
  assert.deepEqual(browserCommand({ type: "browser-reload", session }), { type: "browser-reload", session });
  assert.deepEqual(browserCommand({ type: "browser-layout", session, bounds: null }), { type: "browser-layout", session, bounds: null });
  const rect = { x: 0, y: 10, width: 800, height: 20_000 };
  assert.deepEqual(browserCommand({ type: "browser-layout", session, bounds: rect }), { type: "browser-layout", session, bounds: rect });
  assert.deepEqual(browserCommand({ type: "browser-end" }), { type: "browser-end" });
  assert.deepEqual(browserCommand({ type: "browser-capture", id: 7, session }), { type: "browser-capture", id: 7, session });
  // Extra fields are dropped: the shell keeps only what it checked.
  const open = browserCommand({ type: "browser-open", session, environment: { ...environment, secret: "x" }, cycleId: "c" });
  assert.deepEqual(open, { type: "browser-open", session, environment });

  const refused: unknown[] = [
    null, "browser-end", 1, {}, { type: "browser-unknown", session }, { type: "pick-folder", id: 1 },
    { type: "browser-reload" }, { type: "browser-reload", session: "not-a-uuid" }, { type: "browser-reload", session: session.toUpperCase() },
    { type: "browser-open", session }, { type: "browser-open", session, environment: null },
    { type: "browser-open", session, environment: { ...environment, name: "" } },
    { type: "browser-open", session, environment: { ...environment, name: "n".repeat(41) } },
    { type: "browser-open", session, environment: { ...environment, baseUrl: "file:///etc/passwd" } },
    { type: "browser-open", session, environment: { ...environment, baseUrl: "https://a.test/" + "a".repeat(2000) } },
    { type: "browser-open", session, environment: { ...environment, allowedOrigins: [] } },
    { type: "browser-open", session, environment: { ...environment, allowedOrigins: Array.from({ length: 51 }, (_, i) => `https://h${i}.test`) } },
    { type: "browser-open", session, environment: { ...environment, allowedOrigins: ["https://app.example.test/"] } },
    { type: "browser-open", session, environment: { ...environment, allowedOrigins: ["https://APP.example.test"] } },
    { type: "browser-open", session, environment: { ...environment, allowedOrigins: ["data:text/html,x"] } },
    { type: "browser-open", session, environment: { ...environment, allowedOrigins: "https://app.example.test" } },
    { type: "browser-navigate", session, url: "javascript:alert(1)" }, { type: "browser-navigate", session, url: "app.example.test" },
    { type: "browser-navigate", session, url: 5 }, { type: "browser-navigate", session, url: "https://a.test/" + "a".repeat(2000) },
    { type: "browser-layout", session }, { type: "browser-layout", session, bounds: { x: 0, y: 0, width: 1 } },
    { type: "browser-layout", session, bounds: { ...rect, x: -1 } }, { type: "browser-layout", session, bounds: { ...rect, width: 20_001 } },
    { type: "browser-layout", session, bounds: { ...rect, y: 1.5 } }, { type: "browser-layout", session, bounds: { ...rect, height: "10" } },
    { type: "browser-capture", session }, { type: "browser-capture", id: "7", session }, { type: "browser-capture", id: 1.5, session },
    { type: "browser-capture", id: 2 ** 53, session }, { type: "browser-capture", id: 7 },
  ];
  for (const message of refused) assert.equal(browserCommand(message), null, JSON.stringify(message));
});

test("TB-053 13-16: the top frame stays on an allowed http(s) origin", () => {
  const origins = environment.allowedOrigins;
  assert.equal(allowedTop("https://app.example.test/a/b?c#d", origins), true);
  assert.equal(allowedTop("https://APP.example.test:443/", origins), true, "the origin is compared after normalising");
  assert.equal(allowedTop("https://id.example.test/login", origins), true);
  for (const url of [
    "http://app.example.test/", "https://app.example.test:8443/", "https://evil.test/", "https://app.example.test.evil.test/",
    "file:///C:/Windows/win.ini", "data:text/html,<p>x", "javascript:alert(1)", "blob:https://app.example.test/1", "about:blank",
    "chrome://gpu", "devtools://devtools/", "custom-app://open", "not a url", "",
  ]) assert.equal(allowedTop(url, origins), false, url);
  assert.equal(blockedOrigin("https://evil.test/path?q=1"), "https://evil.test");
  assert.equal(blockedOrigin("data:text/html,x"), null);
  assert.equal(blockedOrigin("nonsense"), null);
});

test("TB-053: every loopback name of the Test Bench port is the Test Bench, other ports are not", () => {
  const origin = "http://127.0.0.1:4319";
  for (const url of ["http://127.0.0.1:4319/api/v1/me", "http://localhost:4319/", "http://LOCALHOST:4319/", "http://127.1:4319/", "http://2130706433:4319/",
    "http://[::1]:4319/", "http://0.0.0.0:4319/", "http://a.localhost:4319/", "http://127.0.0.2:4319/", "ws://127.0.0.1:4319/",
    "http://localhost.:4319/", "http://127.0.0.1.:4319/", "http://a.localhost.:4319/", "http://[::]:4319/", "http://[::ffff:127.0.0.1]:4319/",
    "http://[::ffff:7f00:1]:4319/", "http://[::FFFF:127.1.2.3]:4319/"]) {
    assert.equal(testBenchRequest(url, origin), true, url);
  }
  for (const url of ["http://[::ffff:128.0.0.1]:4319/", "http://[::ffff:127.0.0.1]:4320/", "http://[::2]:4319/", "http://localhost..:4319/",
    "http://127.0.0.1:4320/", "http://localhost/", "http://example.test:4319/", "data:x", "x"]) assert.equal(testBenchRequest(url, origin), false, url);
});

test("TB-053 8: the page's rectangle is scaled by the zoom factor, rounded and kept inside the window", () => {
  const content = { width: 1360, height: 860 };
  assert.deepEqual(placeBounds({ x: 600, y: 100, width: 700, height: 700 }, 1, content), { x: 600, y: 100, width: 700, height: 700 });
  assert.deepEqual(placeBounds({ x: 600, y: 100, width: 500, height: 500 }, 1.25, content), { x: 750, y: 125, width: 610, height: 625 });
  assert.deepEqual(placeBounds({ x: 101, y: 101, width: 101, height: 101 }, 0.333, content), { x: 34, y: 34, width: 34, height: 34 });
  assert.deepEqual(placeBounds({ x: 2000, y: 2000, width: 50, height: 50 }, 1, content), { x: 1360, y: 860, width: 0, height: 0 });
  assert.deepEqual(placeBounds({ x: 0, y: 0, width: 20_000, height: 20_000 }, 1, content), { x: 0, y: 0, width: 1360, height: 860 });
  assert.deepEqual(placeBounds({ x: 10, y: 10, width: 10, height: 10 }, Number.NaN, content), { x: 10, y: 10, width: 10, height: 10 });
});

test("TB-053 17: a failed top-frame load is named by its Chromium error, except aborts and the lock's own refusals", () => {
  assert.equal(loadError(-202, "ERR_CERT_AUTHORITY_INVALID"), "ERR_CERT_AUTHORITY_INVALID");
  assert.equal(loadError(-105, "ERR_NAME_NOT_RESOLVED"), "ERR_NAME_NOT_RESOLVED");
  assert.equal(loadError(-2, "something <b>odd</b>"), "ERR_FAILED");
  assert.equal(loadError(-3, "ERR_ABORTED"), null);
  assert.equal(loadError(-20, "ERR_BLOCKED_BY_CLIENT"), null);
});

test("TB-053 27, 28: the buffers keep 50 lines of each kind, cut long fields, count the rest and start empty after a drain", () => {
  const buffers = new Buffers();
  for (let i = 0; i < 53; i++) buffers.addConsole(i === 0 ? "e".repeat(5000) : `error ${i}`, i === 1 ? "" : "https://app.test/a.js", i === 2 ? -1 : i);
  for (let i = 0; i < 51; i++) buffers.addRequest(i === 0 ? "M".repeat(20) : "GET", "https://app.test/" + "u".repeat(i === 0 ? 5000 : 1), i === 1 ? 0.5 : 404, i === 0 ? "r".repeat(40) : "xhr", i === 0 ? "net::" + "E".repeat(200) : null);
  const drained = buffers.drain();
  assert.equal(drained.console.lines.length, 50);
  assert.equal(drained.console.more, 3);
  assert.equal(drained.console.lines[0]!.text.length, 4000);
  assert.deepEqual(drained.console.lines[1], { text: "error 1", source: null, line: 1 });
  assert.deepEqual(drained.console.lines[2], { text: "error 2", source: "https://app.test/a.js", line: null });
  assert.equal(drained.requests.lines.length, 50);
  assert.equal(drained.requests.more, 1);
  const first = drained.requests.lines[0]!;
  assert.deepEqual([first.method.length, first.url.length, first.resourceType.length, first.error!.length], [16, "https://app.test/".length + 5000, 32, 100], "the address is not cut here: the server redacts first and cuts after");
  assert.equal(drained.requests.lines[1]!.status, null);
  assert.deepEqual(drained.requests.lines[2], { method: "GET", url: "https://app.test/u", status: 404, resourceType: "xhr", error: null });
  assert.deepEqual(buffers.drain(), { console: { lines: [], more: 0 }, requests: { lines: [], more: 0 } });
});

test("TB-053: an address beyond the server's bound only counts as one of the more; the rest is not cut", () => {
  const buffers = new Buffers();
  buffers.addRequest("GET", "https://a.test/?token=" + "s".repeat(MAX_REQUEST_URL), 500, "xhr", null);
  buffers.addRequest("GET", "https://a.test/?x=" + "a".repeat(5000), 500, "xhr", null);
  const { requests } = buffers.drain();
  assert.equal(requests.more, 1);
  assert.equal(requests.lines.length, 1);
  assert.equal(requests.lines[0]!.url.length, "https://a.test/?x=".length + 5000);
});

test("TB-053: the hiding style covers password fields and text fields that declare a password, and is added to a frame by script", () => {
  for (const part of ['input[type="password"]', 'input[autocomplete~="current-password" i]', 'input[autocomplete~="new-password" i]']) assert.ok(HIDE_PASSWORDS.includes(part), part);
  const script = addHidingStyle(HIDE_PASSWORDS);
  assert.ok(script.includes(JSON.stringify(HIDE_PASSWORDS)) && script.includes("data-tb-hide"));
  assert.ok(REMOVE_HIDING_STYLE.includes("style[data-tb-hide]"));
  assert.doesNotThrow(() => new Function(script));
  assert.doesNotThrow(() => new Function(REMOVE_HIDING_STYLE));
});

/** A stand-in image: its JPEG size is width x height x quality / `density` bytes. */
function image(width: number, height: number, density: number, calls: string[] = []): Image {
  return {
    isEmpty: () => width === 0,
    getSize: () => ({ width, height }),
    resize: ({ width: next }) => (calls.push(`resize ${next}`), image(next, Math.round((height * next) / width), density, calls)),
    toJPEG: (quality) => (calls.push(`jpeg ${width} ${quality}`), Buffer.alloc(Math.round((width * height * quality) / density))),
  };
}

test("TB-053 25: the screenshot is JPEG at most 1600 px wide and 1 MB, lowering quality, then width, then giving up", () => {
  const small: string[] = [];
  assert.equal(fitJpeg(image(1200, 800, 100, small))!.length, 1200 * 8 * 80);
  assert.deepEqual(small, ["jpeg 1200 80"], "a small page keeps its width and the first quality");

  const wide: string[] = [];
  assert.ok(fitJpeg(image(3200, 1800, 100, wide))!.length <= MAX_JPEG);
  assert.deepEqual(wide, ["resize 1600", "jpeg 1600 80", "jpeg 1600 65"]);

  const dense: string[] = [];
  const last = fitJpeg(image(1600, 1000, 25, dense));
  assert.deepEqual(dense, ["jpeg 1600 80", "jpeg 1600 65", "jpeg 1600 50", "jpeg 1600 35", "jpeg 1600 20", "resize 1024", "jpeg 1024 20"]);
  assert.ok(last!.length <= MAX_JPEG);

  assert.equal(fitJpeg(image(1600, 1000, 1)), null, "still too large at 1024 px: nothing");
  assert.equal(fitJpeg(image(0, 0, 1)), null, "a hidden view's empty image: nothing");
});
