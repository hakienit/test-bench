import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createEnvironment, createProject, createSuite, listRuns, openDb, prepareDataDir } from "@test-bench/core";

// TB-071 criterion 5 (ADR 0055): `ingest --environment <name> --app-version <text> --commit <sha>` behaves as the API does:
// the run gets its environment, version and commit; a refusal exits 1, names the field and stores nothing.

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/test-bench.mjs");

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb071-cli-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const shop = createProject(db, { name: "Shop" });
  const staging = createEnvironment(db, shop.id, { name: "Staging", baseUrl: "https://staging.example.test" });
  createSuite(db, shop.id, { name: "Unit", kind: "vitest" });
  const other = createProject(db, { name: "Other" });
  createEnvironment(db, other.id, { name: "Elsewhere", baseUrl: "https://elsewhere.example.test" });
  db.close();
  const report = join(base, "junit.xml");
  await writeFile(report, '<testsuite><testcase name="A01 checkout" time="1"/><testcase name="A02 refund"><failure message="500"/></testcase></testsuite>');
  const ingest = (...flags: string[]) =>
    spawnSync(process.execPath, [BIN, "ingest", "--project", "shop", "--file", report, "--data-dir", dataDir, ...flags], { encoding: "utf8", timeout: 60_000 });
  /** Runs, results and audit rows: what a refusal must leave alone. */
  const counts = () => {
    const read = openDb(dataDir);
    try {
      const n = (table: string) => (read.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      return { runs: n("runs"), results: n("results"), audit: n("audit_log") };
    } finally {
      read.close();
    }
  };
  const runs = () => {
    const read = openDb(dataDir);
    try {
      return listRuns(read).items;
    } finally {
      read.close();
    }
  };
  return { base, ingest, counts, runs, staging };
}

test("AC5: --environment, --app-version and --commit store the environment snapshot, the version and the lower-cased commit", async () => {
  const { base, ingest, runs, staging } = await setup();
  try {
    const sha = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
    const done = ingest("--label", "Nightly", "--suite", "Unit", "--environment", "Staging", "--app-version", "2.4.0", "--commit", sha);
    assert.equal(done.status, 0, done.stderr);
    assert.match(done.stdout, /2 results \(junit\), 1 failed/);
    const [run] = runs();
    assert.equal(run!.environmentId, staging.id);
    assert.deepEqual(run!.record, {
      environment: { id: staging.id, name: "Staging", baseUrl: staging.baseUrl, production: false },
      appVersion: { version: "2.4.0", commit: null },
      testCommit: { sha: sha.toLowerCase(), dirty: null },
      notFound: [],
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("AC5: without the three flags the run is stored as before: environment_id null, record null", async () => {
  const { base, ingest, runs } = await setup();
  try {
    assert.equal(ingest("--label", "Plain").status, 0);
    const [run] = runs();
    assert.deepEqual([run!.environmentId, run!.record, run!.label], [null, null, "Plain"]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("AC5: a refused value exits 1, names the field, does not echo the value and stores no run, result or audit row", async () => {
  const { base, ingest, counts } = await setup();
  try {
    const before = counts();
    const refusals: Array<[flags: string[], field: RegExp, value: string]> = [
      [["--environment", "Nope"], /environment/i, "Nope"],
      [["--environment", "Elsewhere"], /environment/i, "Elsewhere"], // another project's environment
      [["--environment", "staging"], /environment/i, "staging"], // exact name
      [["--app-version", "v".repeat(81)], /app-?version/i, "v".repeat(81)],
      [["--commit", "a".repeat(39)], /commit/i, "a".repeat(39)],
      [["--commit", "a".repeat(41)], /commit/i, "a".repeat(41)],
      [["--commit", "g".repeat(40)], /commit/i, "g".repeat(40)],
      [["--environment", "Staging", "--commit", "zzzzzz"], /commit/i, "zzzzzz"], // a valid environment does not rescue a bad commit
    ];
    for (const [flags, field, value] of refusals) {
      const done = ingest(...flags);
      const shown = flags.join(" ");
      assert.equal(done.status, 1, `${shown}: exit code, stdout ${done.stdout}, stderr ${done.stderr}`);
      assert.match(done.stderr, field, shown);
      assert.doesNotMatch(done.stderr, /unknown option|unexpected argument|unrecognized/i, `${shown}: the flag exists, so the refusal is about its value`);
      assert.ok(!done.stderr.includes(value), `${shown}: the refused value is not echoed`);
      assert.equal(done.stdout, "", shown);
    }
    assert.deepEqual(counts(), before);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
