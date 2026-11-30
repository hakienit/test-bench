import assert from "node:assert/strict";
import { test } from "node:test";
import { contained, containmentAvailable } from "./index.ts";

// TB-037 C0 returned NO-GO: Windows has no Job Object helper, so containment is refused there and nothing is started.
test("containment is available on POSIX only", async () => {
  assert.equal(await containmentAvailable(), process.platform !== "win32");
});

test("contained keeps every argument exact, empty ones included, and adds no environment", () => {
  // An empty argument dropped turns settings files or tools back on (--setting-sources "", --tools "").
  const argv = ["claude", "-p", "--setting-sources", "", "--tools", "", 'a "q" b', "C:\\x\\", '{"k":"v\\\\"}', "Ünïcode ✓"];
  const result = contained(argv);
  assert.deepEqual(result, { argv, env: {} });
});
