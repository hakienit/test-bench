import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repositoryOrigin, runConfined, runnerReady } from "./confined.ts";
import { engine } from "./launcher.ts";

// A runner service restart (same socket path, new process) must not show up as `runner-unavailable`: a pooled
// keep-alive connection to the old launcher is dead, and the next request must not reuse it.
async function launcher(socket: string): Promise<Server> {
  rmSync(socket, { force: true });
  const server = createServer((request, response) => {
    request.resume();
    if (request.url === "/healthz") return void response.writeHead(200).end("ok");
    if (request.url?.startsWith("/repositories/")) return void response.writeHead(200, { "Content-Type": "application/json" }).end('{"present":true,"origin":null,"managed":false}');
    request.on("end", () => response.writeHead(200).end('{"exit":0}\n'));
  });
  await new Promise<void>((done) => server.listen(socket, done));
  return server;
}

async function restart(server: Server, socket: string): Promise<Server> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  return launcher(socket);
}

const run = (socket: string) =>
  runConfined({ socket, runId: "RUN-20261023T101500Z-0A1B2C3D", repository: "/data/repos/x", cwd: "/", argv: ["true"], timeoutMs: 5000, maxOutputBytes: 1000, signal: new AbortController().signal, onLine: () => {} });

for (const [name, call] of [
  ["runnerReady", async (socket: string) => assert.equal(await runnerReady(socket), true)],
  ["repositoryOrigin", async (socket: string) => assert.equal((await repositoryOrigin(socket, "x"))?.present, true)],
  ["launcher engine call", async (socket: string) => assert.equal((await engine(socket, "GET", "/healthz")).status, 200)],
  ["runConfined", async (socket: string) => assert.deepEqual([(await run(socket)).refused, (await run(socket)).exitCode], [null, 0])],
] as const) {
  test(`a restarted launcher on the same socket path is reachable at once: ${name}`, async () => {
    const base = await mkdtemp(join(tmpdir(), "tb-restart-"));
    const socket = process.platform === "win32" ? `\\\\.\\pipe\\tb-restart-${randomUUID()}` : join(base, "launcher.sock");
    let server = await launcher(socket);
    try {
      for (let round = 0; round < 20; round++) {
        await call(socket);
        server = await restart(server, socket);
      }
      await call(socket);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(base, { recursive: true, force: true });
    }
  });
}
