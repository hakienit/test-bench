// TB-068 step 2: TS-SETUP-09. A restart on the same data directory with the same passphrase keeps the project, the case,
// the finished run and the stored secrets, and a run after the restart still receives the secret; a different passphrase
// is refused and changes nothing. The restart is made in this process (close the database, open it again, build a new
// vault, run manager and server) with a PassphraseProvider, so no OS keystore is touched and no app is started without
// its test key option; the process-level exit code 4 for the wrong passphrase is `main-desktop.test.ts`
// "a passphrase that does not open the vault exits 4".
// Alone: 4.5 s on a quiet laptop (two real vitest runs of the sample project); no test timeout is set.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Db, openDb, prepareDataDir } from "@test-bench/core";
import { PassphraseProvider, passphraseSalt, Vault, VaultError } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const PASSPHRASE = "restart check passphrase";
const WRONG = "another long passphrase";
// Made up, shorter than 32 characters so only the run's own redactor (mask "[secret]") can hide it.
const SECRET = "made-up-restart-secret-12345";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let base = "";
let dataDir = "";

interface Session {
  db: Db;
  runs: RunManager;
  call(method: string, path: string, json?: unknown): Promise<{ status: number; body: Json }>;
  stop(): Promise<void>;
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

/** One start of the app on the data directory: database, vault from the passphrase, run manager, server. */
async function start(passphrase: string): Promise<Session> {
  const db = openDb(dataDir);
  const vault = Vault.open(db, new PassphraseProvider(passphrase, passphraseSalt(db)));
  const runs = new RunManager(db, vault, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  return {
    db,
    runs,
    call: (method, path, json) =>
      new Promise((done, fail) => {
        const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
        const headers: Record<string, string> = {
          Host: `127.0.0.1:${port}`,
          Cookie: "test_bench_session=" + bench.token,
          ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        };
        // agent: false, as idle keep-alive sockets close after 5 s.
        const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => done({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
        });
        req.on("error", fail);
        req.end(body);
      }),
    // What the Ctrl+C of the real process does: the run manager first, then the server, then the database.
    stop: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-068-restart-"));
  dataDir = await prepareDataDir(join(base, "data"));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

test("TS-SETUP-09: a restart with the same passphrase keeps the project, case, run and secrets and the secret still reaches a run; a different passphrase is refused and changes nothing", async () => {
  // Step 1: create a project, a case, secrets and one finished run; stop.
  const first = await start(PASSPHRASE);
  let project: string;
  let suite: string;
  let finishedRun: string;
  try {
    const created = await first.call("POST", "/projects", { name: "Restart check" });
    assert.equal(created.status, 201);
    project = created.body.id;
    assert.equal((await first.call("POST", `/projects/${project}/cases`, { key: "RST-01", title: "Survives a restart", steps: [{ action: "Stop", expected: "Stopped" }] })).status, 201);
    assert.equal((await first.call("PUT", `/projects/${project}/secrets`, { name: "SAMPLE_TOKEN", value: SECRET })).status, 200);
    assert.equal((await first.call("PUT", `/projects/${project}/secrets`, { name: "SAMPLE_KEY_FILE", kind: "file", value: '{"ok":true}' })).status, 200);
    const repository = (await first.call("POST", `/projects/${project}/repositories`, { name: "sample", location: SAMPLE })).body.id;
    // The suite sets SAMPLE_LEAK, so a run that receives the secret fails ENV02 with the value in its message.
    const made = await first.call("POST", `/projects/${project}/suites`, { name: "Unit", kind: "vitest", repositoryId: repository, env: { SAMPLE_LEAK: "1" }, secretNames: ["SAMPLE_TOKEN", "SAMPLE_KEY_FILE"] });
    assert.equal(made.status, 201);
    suite = made.body.id;
    finishedRun = (await first.call("POST", `/suites/${suite}/runs`, {})).body.id;
    await first.runs.whenIdle();
    assert.equal((await first.call("GET", `/runs/${finishedRun}`)).body.status, "failed");
  } finally {
    await first.stop();
  }

  // Step 2: start again with the same passphrase.
  const second = await start(PASSPHRASE);
  try {
    assert.deepEqual((await second.call("GET", "/projects")).body.map((item: { name: string }) => item.name), ["Restart check"]);
    assert.deepEqual((await second.call("GET", `/projects/${project}/cases`)).body.map((item: { key: string }) => item.key), ["RST-01"]);
    const listed = await second.call("GET", `/projects/${project}/secrets`);
    assert.deepEqual(listed.body.map((item: { name: string }) => item.name).sort(), ["SAMPLE_KEY_FILE", "SAMPLE_TOKEN"]);
    assert.ok(!JSON.stringify(listed.body).includes(SECRET), "the secret list shows names, never the value");
    assert.equal((await second.call("GET", `/runs/${finishedRun}`)).body.status, "failed", "the run of the first start is still listed");
    assert.ok((await second.call("GET", `/runs?projectId=${project}`)).body.items.some((item: { id: string }) => item.id === finishedRun));
    // The stored secret is usable: the run's child got it (its failing message carries the mask where the value was), and
    // the key file was readable, so ENV01 passed. Without the secret the message would say `undefined`.
    const rerun = (await second.call("POST", `/suites/${suite}/runs`, {})).body.id;
    await second.runs.whenIdle();
    assert.equal((await second.call("GET", `/runs/${rerun}`)).body.status, "failed");
    const results = (await second.call("GET", `/runs/${rerun}/results`)).body.items as Array<{ caseId: string; status: string; message: string }>;
    assert.equal(results.find((item) => item.caseId === "ENV01")?.status, "passed", "the variable and the file secret reached the run");
    const leak = results.find((item) => item.caseId === "ENV02");
    assert.equal(leak?.status, "failed");
    assert.match(leak!.message, /\[secret\]/, "the secret value was decrypted for the run and then masked");
    assert.ok(!JSON.stringify(results).includes(SECRET));
  } finally {
    await second.stop();
  }

  // Step 3: a different passphrase is refused as a key mismatch, not as a missing key, and the data is as it was.
  const wrongDb = openDb(dataDir);
  try {
    assert.throws(() => Vault.open(wrongDb, new PassphraseProvider(WRONG, passphraseSalt(wrongDb))), (error: unknown) => error instanceof VaultError && error.message === "VAULT_KEY_WRONG");
    assert.throws(() => new PassphraseProvider("short", passphraseSalt(wrongDb)), /VAULT_PASSPHRASE_SHORT/);
  } finally {
    wrongDb.close();
  }
  const third = await start(PASSPHRASE);
  try {
    assert.deepEqual((await third.call("GET", `/projects/${project}/secrets`)).body.map((item: { name: string }) => item.name).sort(), ["SAMPLE_KEY_FILE", "SAMPLE_TOKEN"], "the refusal changed nothing");
    assert.equal((await third.call("GET", `/runs?projectId=${project}`)).body.items.length, 2, "both runs are listed");
  } finally {
    await third.stop();
  }
});
