// TB-092a data safety: a store write refused for lack of space answers a plain code (criterion 70), the database passes
// integrity_check at the next start with no half-written row (71), and a newer database is refused byte for byte
// unchanged (63). The "full" is real: SQLite refuses the page it would need once max_page_count is reached.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { type Db, MIGRATIONS, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

useTestDeadline();

interface Reply {
  status: number;
  body: any;
  text: string;
}

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

function send(port: number, token: string, method: string, path: string, json?: unknown): Promise<Reply> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Cookie: `test_bench_session=${token}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  };
  return new Promise((done, fail) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        done({ status: res.statusCode ?? 0, body: parsed, text });
      });
    });
    req.on("error", fail);
    req.end(body);
  });
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

test("TB-092 AC70 and AC71: a save refused for lack of space answers a plain request-failed, the server keeps answering and the database reopens intact", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-tb092a-full-"));
  let db: Db | undefined;
  let server: ReturnType<typeof createBenchServer>["server"] | undefined;
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    db = openDb(dataDir);
    const vault = Vault.open(db, new MemoryProvider());
    const runs = new RunManager(db, vault, dataDir);
    const port = await freePort();
    const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
    server = bench.server;
    await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
    const call = (method: string, path: string, json?: unknown) => send(port, bench.token, method, path, json);

    const project = (await call("POST", "/api/v1/projects", { name: "Full disk" })).body.id as string;
    const control = await call("POST", `/api/v1/projects/${project}/cases`, { key: "CTL-1", title: "Control", steps: [{ action: "Open the page", expected: "It loads" }] });
    assert.equal(control.status, 201, "the write path works before the fake: " + control.text);

    // The database may not grow from now on: the next write that needs a new page is refused by SQLite itself.
    const { page_count: pages } = db.prepare("PRAGMA page_count").get() as { page_count: number };
    db.exec(`PRAGMA max_page_count = ${pages}`);
    // 40 steps of 3000 characters: about 120 KB of text, inside the input limits (100 steps, 2000 characters a field).
    const steps = Array.from({ length: 40 }, (_, at) => ({ action: `Step ${at} ` + "a".repeat(1400), expected: "e".repeat(1500), data: "d".repeat(100) }));
    const refused = await call("POST", `/api/v1/projects/${project}/cases`, { key: "BIG-1", title: "Refused", steps });
    assert.equal(refused.status, 500, "answer: " + refused.text.slice(0, 300));
    assert.deepEqual(refused.body, { error: "request-failed" });
    assert.equal(refused.text.trim(), '{"error":"request-failed"}');
    for (const leak of [/\bat\s+\S+/, /SQLITE/i, /database or disk is full/i, /\.ts\b|\.js\b/, /node_modules/]) assert.doesNotMatch(refused.text, leak);
    assert.ok(!refused.text.includes(base) && !refused.text.includes(dataDir), "no data directory path in the body");

    // The server keeps answering, and the refused case left no row.
    const projects = await call("GET", "/api/v1/projects");
    assert.equal(projects.status, 200);
    assert.ok((projects.body as Array<{ id: string }>).some((entry) => entry.id === project));
    const listed = await call("GET", `/api/v1/projects/${project}/cases`);
    assert.equal(listed.status, 200);
    assert.deepEqual((listed.body as Array<{ key: string }>).map((entry) => entry.key), ["CTL-1"]);

    // Criterion 71: a new connection, as at the next app start.
    await new Promise((done) => bench.server.close(done));
    server = undefined;
    db.close();
    db = undefined;
    const reopened = openDb(dataDir);
    try {
      assert.deepEqual((reopened.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>).map((row) => row.integrity_check), ["ok"]);
      const keys = reopened.prepare("SELECT key FROM cases WHERE project_id = ? ORDER BY key").all(project) as Array<{ key: string }>;
      assert.deepEqual(keys.map((row) => row.key), ["CTL-1"], "the control case is there and the refused one is not");
    } finally {
      reopened.close();
    }
  } finally {
    if (server?.listening) await new Promise((done) => server!.close(done));
    db?.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-092 AC63: a database written by a newer version is refused and bench.db keeps the same bytes, version and no backup", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-tb092a-newer-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    const newer = MIGRATIONS.length + 1;
    // As the real app keeps it: WAL mode. Checked from bench.db alone; a -wal file may appear or vanish on open and close.
    const fixture = openDb(dataDir);
    fixture.exec(`PRAGMA user_version = ${newer}`);
    fixture.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    fixture.close();
    const file = join(dataDir, "bench.db");
    const before = sha256(file);

    assert.throws(() => openDb(dataDir), { message: "database-newer-than-app" });

    assert.equal(sha256(file), before, "bench.db is unchanged");
    const check = openDb(dataDir, "bench.db", { readOnly: true });
    try {
      assert.equal((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, newer, "not migrated or downgraded");
    } finally {
      check.close();
    }
    assert.equal(existsSync(join(dataDir, "backups")), false, "no migration was attempted");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
