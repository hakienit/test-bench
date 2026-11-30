import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createEnvironment, createProject, createSuite, gateView, listRuns, openDb, overrideGate, prepareDataDir } from "@test-bench/core";

// TB-083c criteria 68-70 (ADR 0067): `ingest --run-key <text>` merges uploads of one key into one run, as the API does; a refusal
// exits 1, says what it is in the contract's words, never echoes the key and stores nothing.

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/test-bench.mjs");
const KEY = "pipeline-4711-secret";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb083c-cli-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const shop = createProject(db, { name: "Shop" });
  createEnvironment(db, shop.id, { name: "Staging", baseUrl: "https://staging.example.test" });
  createEnvironment(db, shop.id, { name: "Production", baseUrl: "https://shop.example.test" });
  createSuite(db, shop.id, { name: "Unit", kind: "vitest" });
  db.close();
  const reports = {
    one: join(base, "one.xml"),
    two: join(base, "two.xml"),
    failing: join(base, "failing.xml"),
  };
  await writeFile(reports.one, '<testsuite><testcase name="A01 checkout" time="1"/><testcase name="A02 refund" time="1"/></testsuite>');
  await writeFile(reports.two, '<testsuite><testcase name="A03 search" time="1"/><testcase name="A04 login"><failure message="500"/></testcase></testsuite>');
  await writeFile(reports.failing, '<testsuite><testcase name="A09 broken"><failure message="500"/></testcase></testsuite>');
  const ingest = (file: string, ...flags: string[]) =>
    spawnSync(process.execPath, [BIN, "ingest", "--project", "shop", "--file", file, "--data-dir", dataDir, ...flags], { encoding: "utf8", timeout: 60_000 });
  const read = <T>(work: (db: ReturnType<typeof openDb>) => T): T => {
    const handle = openDb(dataDir);
    try {
      return work(handle);
    } finally {
      handle.close();
    }
  };
  const counts = () =>
    read((db) => {
      const n = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      return { runs: n("runs"), results: n("results"), audit: n("audit_log"), keys: n("run_keys"), uploads: (db.prepare("SELECT COALESCE(SUM(uploads), 0) AS n FROM run_keys").get() as { n: number }).n };
    });
  return { base, dataDir, reports, ingest, read, counts };
}

const runId = (stdout: string) => /^(RUN-[A-Z0-9-]+): /.exec(stdout)?.[1];

test("AC68: ingest --run-key twice with two files prints the same run id; the run holds both files' results and two uploads", async () => {
  const { base, reports, ingest, read, counts } = await setup();
  try {
    const first = ingest(reports.one, "--run-key", KEY);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /^RUN-\S+: 2 results \(junit\), 0 failed\.\n$/);
    const second = ingest(reports.two, "--run-key", KEY);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(runId(first.stdout), first.stdout);
    assert.equal(runId(second.stdout), runId(first.stdout), "the same run id");
    assert.match(second.stdout, /: 4 results \(junit\), 1 failed\.\n$/, "the merged run's counts");
    assert.deepEqual([counts().runs, counts().results, counts().keys, counts().uploads], [1, 4, 1, 2]);
    read((db) => {
      const [run] = listRuns(db).items;
      assert.deepEqual([run!.status, run!.total, run!.failed], ["failed", 4, 1]);
      const actions = (db.prepare("SELECT action, detail FROM audit_log WHERE target = ? ORDER BY id").all(run!.id) as Array<{ action: string; detail: string }>).map((entry) => entry.action);
      assert.deepEqual(actions, ["run.ingest", "run.merge"]);
      assert.ok(!JSON.stringify(db.prepare("SELECT * FROM audit_log").all()).includes(KEY), "no key text in the audit log");
    });
    // The same file again leaves the same results.
    const again = ingest(reports.two, "--run-key", KEY);
    assert.match(again.stdout, /: 4 results \(junit\), 1 failed\.\n$/);
    assert.equal(counts().results, 4);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("AC63: without --run-key every ingest is a new run and no key row is written; the usage and help name the flag", async () => {
  const { base, reports, ingest, counts } = await setup();
  try {
    assert.equal(ingest(reports.one).status, 0);
    assert.equal(ingest(reports.one).status, 0);
    assert.deepEqual([counts().runs, counts().keys], [2, 0]);
    const usage = spawnSync(process.execPath, [BIN, "ingest", "--project", "shop"], { encoding: "utf8", timeout: 60_000 }); // no --file: the usage
    assert.equal(usage.status, 1);
    assert.match(usage.stderr, /--run-key <text>/, "the usage string names --run-key");
    const help = spawnSync(process.execPath, [BIN, "help"], { encoding: "utf8", timeout: 60_000 });
    assert.match(help.stdout, /--run-key <text>/);
    assert.match(help.stdout, /same run key within 24 hours\s+merge into one run/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("AC69: an invalid --run-key exits 1 with `Refused: runKey is invalid.`, does not echo the value and stores nothing", async () => {
  const { base, reports, ingest, counts } = await setup();
  try {
    const before = counts();
    for (const value of ["", "   ", "k".repeat(81), "bad\u0007key", "a‮b", "a​b"]) {
      const done = ingest(reports.one, "--run-key", value);
      const shown = JSON.stringify(value);
      assert.equal(done.status, 1, `${shown}: exit code, stdout ${done.stdout}, stderr ${done.stderr}`);
      assert.match(done.stderr, /Refused: runKey is invalid\./, shown);
      assert.equal(done.stdout, "", shown);
      if (value.trim()) assert.ok(!done.stderr.includes(value), `${shown}: the value is not echoed`);
    }
    assert.deepEqual(counts(), before);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("AC70: a second ingest naming another environment exits 1 with `Refused: environment differs from the run with this run key.` and stores nothing; the same one, or none, merges", async () => {
  const { base, reports, ingest, counts } = await setup();
  try {
    assert.equal(ingest(reports.one, "--run-key", KEY, "--environment", "Staging").status, 0);
    const before = counts();
    const other = ingest(reports.two, "--run-key", KEY, "--environment", "Production");
    assert.equal(other.status, 1, other.stdout + other.stderr);
    assert.match(other.stderr, /Refused: environment differs from the run with this run key\./);
    assert.equal(other.stdout, "");
    assert.ok(!other.stderr.includes(KEY));
    assert.deepEqual(counts(), before);
    // Another field the run has no value for is a conflict too, and names its field.
    const version = ingest(reports.two, "--run-key", KEY, "--app-version", "9.9");
    assert.equal(version.status, 1);
    assert.match(version.stderr, /Refused: appVersion differs from the run with this run key\./);
    assert.deepEqual(counts(), before);
    assert.equal(ingest(reports.two, "--run-key", KEY, "--environment", "Staging").status, 0, "the same environment merges");
    assert.equal(ingest(reports.failing, "--run-key", KEY).status, 0, "no environment named merges");
    assert.equal(counts().runs, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("AC53, AC54, AC56: a closed, full or judged run key exits 1 with the contract's words and stores nothing", async () => {
  const { base, reports, ingest, read, counts } = await setup();
  try {
    const first = ingest(reports.failing, "--run-key", KEY);
    assert.equal(first.status, 0, first.stderr);
    const id = runId(first.stdout)!;
    const refused = (text: RegExp) => {
      const before = counts();
      const done = ingest(reports.one, "--run-key", KEY);
      assert.equal(done.status, 1, done.stdout + done.stderr);
      assert.match(done.stderr, text);
      assert.equal(done.stdout, "");
      assert.ok(!done.stderr.includes(KEY));
      assert.deepEqual(counts(), before);
    };
    const key = (set: string, ...values: Array<string | number>) => read((db) => db.prepare(`UPDATE run_keys SET ${set} WHERE run_id = ?`).run(...values, id));
    key("created_at = ?", new Date(Date.now() - (24 * 60 + 1) * 60_000).toISOString());
    refused(/Refused: the run with this run key is closed \(first upload over 24 hours ago\)\./);
    key("created_at = ?, uploads = 100", new Date().toISOString());
    refused(/Refused: the run with this run key is full \(100 uploads or 100,000 results\)\./);
    key("uploads = 1");
    read((db) => overrideGate(db, id, { reason: "Release approved by the product owner", fingerprint: gateView(db, id).fingerprint }));
    refused(/Refused: the run with this run key has a gate override or a release decision\./);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// Alone: about 6 s (the child waits out the 5 s busy timeout before it gives up).
test("TB-083c: while another handle holds the write lock (BEGIN IMMEDIATE) an ingest --run-key waits out the busy timeout, exits non-zero and stores nothing", async () => {
  const { base, dataDir, reports, ingest, counts } = await setup();
  const holder = openDb(dataDir);
  try {
    const before = counts();
    holder.exec("BEGIN IMMEDIATE");
    const done = ingest(reports.one, "--run-key", KEY);
    holder.exec("ROLLBACK");
    assert.notEqual(done.status, 0, "the ingest failed: " + done.stdout);
    assert.equal(done.stdout, "");
    assert.ok(!done.stderr.includes(KEY), "the key is not in the error");
    assert.deepEqual(counts(), before, "nothing stored");
    // Released, the same upload goes through.
    assert.equal(ingest(reports.one, "--run-key", KEY).status, 0);
  } finally {
    if (holder.isOpen) holder.close();
    await rm(base, { recursive: true, force: true });
  }
});
