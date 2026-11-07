// TB-052a security round: the run variables only Test Bench sets are not overridable by a vault secret.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { executeRun } from "./index.ts";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-runner-sec-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

test("a secret named like a Test Bench run variable cannot set it: the variables are fixed after the secrets are added", async () => {
  const project = join(base, "project");
  await mkdir(join(project, "node_modules", "@playwright", "test"), { recursive: true });
  await writeFile(
    join(project, "node_modules", "@playwright", "test", "cli.js"),
    `import { writeFileSync } from "node:fs";
console.log("environment=" + process.env.TEST_BENCH_ENVIRONMENT);
console.log("version=" + process.env.TEST_BENCH_VERSION_URL);
console.log("config=" + process.env.TEST_BENCH_BASE_CONFIG);
writeFileSync(process.env.TEST_BENCH_CTRF, JSON.stringify({ reportFormat: "CTRF", results: { tests: [] } }));
`,
  );
  await writeFile(join(project, "node_modules", "@playwright", "test", "package.json"), '{"type":"module"}');
  const secrets = ["TEST_BENCH_ENVIRONMENT", "TEST_BENCH_VERSION_URL", "TEST_BENCH_BASE_CONFIG"].map((name) => ({ name, kind: "env" as const, value: "planted-" + name.toLowerCase() }));
  const run = (name: string, environment?: { name: string; baseUrl: string; versionUrl: string | null }) =>
    executeRun({
      kind: "playwright",
      cwd: project,
      args: [],
      env: {},
      secrets,
      environment,
      artifactsDir: join(base, name, "artifacts"),
      scratchDir: join(base, name, "scratch"),
      timeoutMs: 60_000,
      signal: new AbortController().signal,
      onEvent: () => {},
    });
  // Secret values are redacted from the logs, so a planted value would read "[secret]".
  const none = await run("none");
  assert.equal(none.logs.stdout, "environment=undefined\nversion=undefined\nconfig=undefined\n");
  const set = await run("set", { name: "staging", baseUrl: "https://staging.example.test", versionUrl: "https://staging.example.test/version" });
  assert.equal(set.logs.stdout, "environment=staging\nversion=https://staging.example.test/version\nconfig=undefined\n");
});
