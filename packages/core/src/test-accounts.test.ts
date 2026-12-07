import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  aiBudgetCeiling,
  ConflictError,
  createEnvironment,
  createProject,
  type Db,
  deleteEnvironment,
  deleteTestAccount,
  getTestAccount,
  InputError,
  NotFoundError,
  openDb,
  prepareDataDir,
  setAiBudgetCeiling,
  setTestAccount,
  updateEnvironment,
} from "./index.ts";

// TB-054a, ADR 0074: the environment test account and the project AI budget ceiling, in core.

const CANARY = "CANARY-tb054a-value";

async function setup(work: (db: Db, projectId: string, environmentId: string) => void | Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "tb-test-account-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const projectId = createProject(db, { name: "Shop" }).id;
    const environmentId = createEnvironment(db, projectId, { name: "staging", baseUrl: "https://staging.example.test" }).id;
    await work(db, projectId, environmentId);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

function secret(db: Db, projectId: string, environmentId: string | null, name: string, kind = "env") {
  db.prepare("INSERT INTO secrets (id, project_id, environment_id, name, kind, version, sealed, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)").run(
    randomUUID(),
    projectId,
    environmentId,
    name,
    kind,
    Buffer.from(CANARY),
    new Date().toISOString(),
  );
}

const valid = () => ({
  signInPath: "/login",
  usernameField: "#user",
  passwordField: "#pass",
  submitButton: "button[type=submit]",
  signedInMarker: "#signed-in",
  usernameSecret: "TB_USER",
  passwordSecret: "TB_PASS",
  noPersonalData: true as unknown,
});

const refusal = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    if (error instanceof InputError) return `${error.field}/${error.code}`;
    if (error instanceof ConflictError) return `409/${error.message}`;
    if (error instanceof NotFoundError) return "404";
    throw error;
  }
  return "stored";
};

const auditRows = (db: Db, action: string) =>
  db.prepare("SELECT target, detail, actor_name FROM audit_log WHERE action = ? ORDER BY id").all(action) as Array<{ target: string; detail: string; actor_name: string }>;

test("TB-054a setTestAccount: stores the recipe with confirmedAt, audits names only, and GET reads it back", async () => {
  await setup((db, projectId, environmentId) => {
    secret(db, projectId, environmentId, "TB_USER");
    secret(db, projectId, environmentId, "TB_PASS");
    assert.equal(getTestAccount(db, environmentId), null);
    const saved = setTestAccount(db, environmentId, valid());
    assert.deepEqual({ ...saved, confirmedAt: typeof saved.confirmedAt, updatedAt: typeof saved.updatedAt }, {
      environmentId,
      signInPath: "/login",
      usernameField: "#user",
      passwordField: "#pass",
      submitButton: "button[type=submit]",
      signedInMarker: "#signed-in",
      usernameSecret: "TB_USER",
      passwordSecret: "TB_PASS",
      confirmedAt: "string",
      updatedAt: "string",
    });
    assert.deepEqual(getTestAccount(db, environmentId), saved);
    const rows = auditRows(db, "environment.test-account-set");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.target, environmentId);
    assert.deepEqual(JSON.parse(rows[0]!.detail), { projectId, environment: "staging", usernameSecret: "TB_USER", passwordSecret: "TB_PASS" });
    // A re-save replaces the row, not adds one.
    setTestAccount(db, environmentId, { ...valid(), signInPath: "/sign-in" });
    assert.equal(getTestAccount(db, environmentId)!.signInPath, "/sign-in");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM environment_test_accounts").get() as { n: number }).n, 1);
    // No secret value anywhere but the sealed secret rows.
    for (const table of ["environment_test_accounts", "audit_log"]) {
      assert.doesNotMatch(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()), new RegExp(CANARY), table);
    }
  });
});

test("TB-054a setTestAccount: every refusal of the contract, in its order, and nothing stored after any of them", async () => {
  await setup((db, projectId, environmentId) => {
    secret(db, projectId, environmentId, "TB_USER");
    secret(db, projectId, environmentId, "TB_PASS");
    secret(db, projectId, null, "WIDE_USER"); // project-wide: does not count
    secret(db, projectId, environmentId, "FILE_USER", "file"); // file kind: does not count
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...valid(), signInPath: undefined }, "signInPath/required"],
      [{ ...valid(), signInPath: "/" + "a".repeat(500) }, "signInPath/too-long"],
      [{ ...valid(), signInPath: "/lo\u0007gin" }, "signInPath/invalid"],
      [{ ...valid(), signInPath: "login" }, "signInPath/invalid"],
      [{ ...valid(), signInPath: "//evil.test/login" }, "signInPath/invalid"],
      [{ ...valid(), signInPath: "https://x/login" }, "signInPath/invalid"],
      [{ ...valid(), signInPath: "\\login" }, "signInPath/invalid"],
      [{ ...valid(), signInPath: "/\\evil.test/login" }, "signInPath/invalid"],
      [{ ...valid(), usernameField: "" }, "usernameField/required"],
      [{ ...valid(), passwordField: "x".repeat(301) }, "passwordField/too-long"],
      [{ ...valid(), submitButton: 5 }, "submitButton/required"],
      [{ ...valid(), signedInMarker: "#a\u0000" }, "signedInMarker/invalid"],
      // Selectors that enter an iframe or chain frames.
      [{ ...valid(), usernameField: "internal:control=enter-frame >> #u" }, "usernameField/invalid"],
      [{ ...valid(), passwordField: "iframe >> #p" }, "passwordField/invalid"],
      [{ ...valid(), submitButton: "internal:role=button" }, "submitButton/invalid"],
      [{ ...valid(), signedInMarker: "#a>>#b" }, "signedInMarker/invalid"],
      [{ ...valid(), usernameSecret: "lower" }, "usernameSecret/invalid-secret-name"],
      [{ ...valid(), passwordSecret: "TEST_BENCH_X" }, "passwordSecret/invalid-secret-name"],
      [{ ...valid(), passwordSecret: "TB_USER" }, "passwordSecret/invalid"],
      [{ ...valid(), noPersonalData: undefined }, "noPersonalData/confirmation-required"],
      [{ ...valid(), noPersonalData: false }, "noPersonalData/confirmation-required"],
      [{ ...valid(), noPersonalData: "true" }, "noPersonalData/confirmation-required"],
      [{ ...valid(), usernameSecret: "WIDE_USER" }, "usernameSecret/secret-missing"],
      [{ ...valid(), usernameSecret: "FILE_USER" }, "usernameSecret/secret-missing"],
      [{ ...valid(), passwordSecret: "NOPE" }, "passwordSecret/secret-missing"],
      // Order: the path before the fields, the fields before the names, the confirmation before the secret lookup.
      [{ ...valid(), signInPath: "//x", usernameField: "" }, "signInPath/invalid"],
      [{ ...valid(), signedInMarker: "", usernameSecret: "bad" }, "signedInMarker/required"],
      [{ ...valid(), passwordSecret: "TB_USER", noPersonalData: false }, "passwordSecret/invalid"],
      [{ ...valid(), noPersonalData: false, usernameSecret: "NOPE" }, "noPersonalData/confirmation-required"],
      [{ ...valid(), usernameSecret: "NOPE", passwordSecret: "NOPE2" }, "usernameSecret/secret-missing"],
    ];
    for (const [input, expected] of cases) assert.equal(refusal(() => setTestAccount(db, environmentId, input)), expected, JSON.stringify(input));
    assert.equal(getTestAccount(db, environmentId), null);
    assert.equal(auditRows(db, "environment.test-account-set").length, 0);

    // A stored account stays as it was after a refused re-save.
    const stored = setTestAccount(db, environmentId, valid());
    assert.equal(refusal(() => setTestAccount(db, environmentId, { ...valid(), signInPath: "/other", noPersonalData: false })), "noPersonalData/confirmation-required");
    assert.deepEqual(getTestAccount(db, environmentId), stored);
    assert.equal(auditRows(db, "environment.test-account-set").length, 1);

    // Production comes before any field check; an unknown environment is 404.
    updateEnvironment(db, environmentId, { production: true });
    assert.equal(refusal(() => setTestAccount(db, environmentId, { ...valid(), signInPath: "//x", noPersonalData: false })), "409/production-blocked-for-ai");
    assert.equal(refusal(() => setTestAccount(db, randomUUID(), valid())), "404");
    assert.equal(refusal(() => getTestAccount(db, randomUUID())), "404");
  });
});

test("TB-054a the void trigger clears confirmedAt on a base URL, origins or production change, and keeps it otherwise", async () => {
  await setup((db, projectId, environmentId) => {
    secret(db, projectId, environmentId, "TB_USER");
    secret(db, projectId, environmentId, "TB_PASS");
    const confirmed = () => getTestAccount(db, environmentId)!.confirmedAt;
    const changes: Array<[Record<string, unknown>, boolean]> = [
      [{ name: "staging-2" }, true],
      [{ manualBrowser: true }, true],
      [{ manualBrowser: false }, true],
      [{ versionUrl: "https://staging.example.test/version" }, true],
      [{ versionUrl: null }, true],
      [{ baseUrl: "https://other.example.test" }, false],
      [{ allowedOrigins: ["https://sso.example.test"] }, false],
      [{ production: true }, false],
    ];
    for (const [change, kept] of changes) {
      setTestAccount(db, environmentId, valid());
      assert.ok(confirmed(), "confirmed before " + JSON.stringify(change));
      updateEnvironment(db, environmentId, change);
      assert.equal(confirmed() !== null, kept, JSON.stringify(change));
    }
    // production back off does not confirm again.
    updateEnvironment(db, environmentId, { production: false });
    assert.equal(confirmed(), null);
  });
});

test("TB-054a deleteTestAccount audits only a real removal, and deleting the environment removes the row", async () => {
  await setup((db, projectId, environmentId) => {
    secret(db, projectId, environmentId, "TB_USER");
    secret(db, projectId, environmentId, "TB_PASS");
    assert.equal(deleteTestAccount(db, environmentId), false);
    assert.equal(auditRows(db, "environment.test-account-remove").length, 0);
    setTestAccount(db, environmentId, valid());
    assert.equal(deleteTestAccount(db, environmentId), true);
    assert.equal(getTestAccount(db, environmentId), null);
    const rows = auditRows(db, "environment.test-account-remove");
    assert.deepEqual(rows.map((row) => [row.target, JSON.parse(row.detail)]), [[environmentId, { projectId, environment: "staging" }]]);
    assert.equal(refusal(() => deleteTestAccount(db, randomUUID())), "404");

    setTestAccount(db, environmentId, valid());
    deleteEnvironment(db, environmentId);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM environment_test_accounts").get() as { n: number }).n, 0);
  });
});

test("TB-054a AI budget ceiling: 50 by default, 0.5 to 50 numbers only, audited, nothing stored on a refusal", async () => {
  await setup((db, projectId) => {
    assert.equal(aiBudgetCeiling(db, projectId), 50);
    for (const value of [0.49, 50.01, "5", null, undefined, Number.NaN, Number.POSITIVE_INFINITY, "NaN", true, [5]]) {
      assert.equal(refusal(() => setAiBudgetCeiling(db, projectId, value)), "ceiling/invalid", String(value));
    }
    assert.equal(aiBudgetCeiling(db, projectId), 50);
    assert.equal(auditRows(db, "project.ai-budget-ceiling").length, 0);
    for (const value of [0.5, 2, 50, 7.25]) assert.equal(setAiBudgetCeiling(db, projectId, value), value);
    assert.equal(aiBudgetCeiling(db, projectId), 7.25);
    const rows = auditRows(db, "project.ai-budget-ceiling");
    assert.deepEqual(rows.map((row) => [row.target, JSON.parse(row.detail)]), [0.5, 2, 50, 7.25].map((ceiling) => [projectId, { projectId, ceiling }]));
    assert.equal(refusal(() => setAiBudgetCeiling(db, randomUUID(), 5)), "404");
    // Another project keeps the default.
    assert.equal(aiBudgetCeiling(db, createProject(db, { name: "Other" }).id), 50);
    // The project's deletion removes its ceiling.
    db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM project_ai_budgets").get() as { n: number }).n, 0);
  });
});
