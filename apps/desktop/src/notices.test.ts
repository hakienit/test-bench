// Unit tests beyond the contract acceptance in tb047-notices.test.ts: burst windows and idle, the overlay border, and the
// server.ts side of the channel.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Burst, overlayBitmap } from "./notices.ts";
import { Server } from "./server.ts";

test("each window that counted events gives one summary; a quiet window ends the burst and the timer may stop", () => {
  let now = 0;
  const burst = new Burst(() => now);
  assert.equal(burst.idle, true);
  for (let i = 0; i < 4; i++) burst.add();
  assert.equal(burst.idle, false);
  now = 10_000;
  assert.equal(burst.add().show, "none");
  assert.equal(burst.tick()?.body, "1 more event in Test Bench.");
  now = 20_000;
  assert.equal(burst.tick()?.body, "1 more event in Test Bench.");
  assert.equal(burst.idle, false, "the window after a counted one is still open");
  now = 30_000;
  assert.equal(burst.tick(), null);
  assert.equal(burst.idle, true);
  // The burst ended: the next event is single again.
  assert.equal(burst.add().show, "single");
  // A late tick (sleep) still summarises the closed window once, and the burst ends.
  burst.add(), burst.add(), burst.add(), burst.add();
  now = 95_000;
  assert.equal(burst.tick()?.body, "2 more events in Test Bench.");
  assert.equal(burst.idle, true);
  assert.equal(burst.add().show, "single");
});

test("the overlay is 16x16 RGBA with clear corners and white text inside the square", () => {
  for (const text of ["5", "42", "99+"]) {
    const image = overlayBitmap(text);
    assert.equal(image.length, 1024);
    assert.equal(image.readUInt32BE(0), 0);
    const white = [...Array(256).keys()].filter((pixel) => image.readUInt32BE(pixel * 4) === 0xffffffff);
    assert.ok(white.length > 5, text);
    // No glyph pixel on the border: the text fits.
    assert.ok(white.every((pixel) => pixel % 16 > 0 && pixel % 16 < 15 && pixel >= 16 && pixel < 240), text);
  }
  assert.notDeepEqual(overlayBitmap("8"), overlayBitmap("9"));
});

test("server.ts: a late subscriber still gets the message sent right after ready, then the later ones; a read reaches the server", { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tb047-notices-"));
  const script = join(dir, "server.mjs");
  writeFileSync(script, `
process.send({ type: "ready", origin: "http://127.0.0.1:1", token: "t", version: "0.1.0" });
process.send({ type: "notifications", unread: 1, desktop: true });
process.on("message", (m) => {
  if (m.type === "shutdown") process.exit(0);
  if (m.type === "go") process.send({ type: "notifications", unread: 2, desktop: true, created: { id: 5, kind: "run.passed", link: null } });
  if (m.type === "notification-read") process.send({ type: "echo", answer: m });
});
`);
  const server = new Server({ node: process.execPath, nodeArgs: [], script, args: [], env: {}, cwd: tmpdir() });
  try {
    await server.outcome;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const seen: unknown[] = [];
    const later = new Promise<void>((done) => server.onNotifications((message) => (seen.push((message as { unread?: unknown }).unread), (message as { unread?: unknown }).unread === 2 && done())));
    server.child.send({ type: "go" });
    await later;
    assert.deepEqual(seen, [1, 2]);
    const echoed = new Promise((done) => server.child.on("message", (m: { type?: string; answer?: unknown }) => m.type === "echo" && done(m.answer)));
    server.markRead(5);
    assert.deepEqual(await echoed, { type: "notification-read", id: 5 });
    await server.stop();
    assert.doesNotThrow(() => server.markRead(6), "a read after the end is dropped");
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
