// TB-052a security round: names under the TEST_BENCH_ prefix belong to Test Bench's own run variables.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSuite, InputError, openDb, prepareDataDir, createProject, createRepository, secretName } from "./index.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const code = (expected: string) => (error: unknown) => error instanceof InputError && error.code === expected;

test("a secret name may not start with TEST_BENCH_; ordinary names still pass", () => {
  assert.equal(secretName("API_TOKEN"), "API_TOKEN");
  assert.equal(secretName("TEST_BENCHMARK_KEY"), "TEST_BENCHMARK_KEY");
  for (const name of ["TEST_BENCH_ENVIRONMENT", "TEST_BENCH_VERSION_URL", "TEST_BENCH_X"]) assert.throws(() => secretName(name), code("invalid-secret-name"), name);
});

test("a suite variable may not start with TEST_BENCH_ either", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tb-sec-"));
  const db = openDb(await prepareDataDir(dir));
  try {
    const project = createProject(db, { name: "Sec" });
    const repository = createRepository(db, project.id, { name: "r", location: dir });
    assert.throws(
      () => createSuite(db, project.id, { name: "S", kind: "playwright", repositoryId: repository.id, env: { TEST_BENCH_VERSION_URL: "https://x.test" } }),
      code("invalid-variable"),
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
