import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeRun } from "./index.ts";

// TB-008 criterion 15: a confined Playwright run. The run's artifacts folder is a mount point inside its container, and
// Playwright empties and removes its `--output` folder at the start (rmdir on a mount point fails: EROFS or EBUSY, the
// run ends runner-failed with no tests). Found by hosted-runs.mjs --suites on test-bench:tb008.
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");

test("TB-008 AC15: a confined Playwright run writes into a folder below the artifacts mount, not onto the mount itself", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-confined-pw-"));
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\tb-pw-${randomUUID()}` : join(base, "launcher.sock");
  const bodies: Array<{ argv: string[] }> = [];
  const launcher = createServer((request, response) => {
    if (request.url === "/healthz") return void response.writeHead(200).end("ok");
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(body));
      response.writeHead(200, { "Content-Type": "application/x-ndjson" }).end('{"exit":0}\n');
    });
  });
  await new Promise<void>((done) => launcher.listen(socket, done));
  try {
    const artifactsDir = join(base, "artifacts", "RUN-20261023T101500Z-0A1B2C3D");
    await executeRun({
      kind: "playwright",
      cwd: SAMPLE,
      args: [],
      env: {},
      secrets: [],
      artifactsDir,
      scratchDir: join(base, "tmp", "RUN-20261023T101500Z-0A1B2C3D"),
      timeoutMs: 30_000,
      signal: new AbortController().signal,
      onEvent: () => {},
      confinement: { socket, runId: "RUN-20261023T101500Z-0A1B2C3D", repository: SAMPLE },
    });
    assert.equal(bodies.length, 1);
    const argv = bodies[0]!.argv;
    const output = argv[argv.indexOf("--output") + 1]!;
    assert.ok(output.startsWith(artifactsDir + sep), `--output is ${output}, the mount point itself (${artifactsDir})`);
  } finally {
    await new Promise((done) => launcher.close(done));
    await rm(base, { recursive: true, force: true });
  }
});
