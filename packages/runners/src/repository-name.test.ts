import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { REPOSITORY_NAME } from "./launcher.ts";

// The web setup checklist cannot import this package, so it copies the pattern; this test fails when they drift.
test("TB-002: the setup checklist's VM_REPOSITORY literal is /data/repos/ plus REPOSITORY_NAME", () => {
  const file = new URL("../../../apps/web/src/pages/setup-checklist.tsx", import.meta.url);
  const literal = /const VM_REPOSITORY = \/(.+)\/;/.exec(readFileSync(file, "utf8"));
  assert.ok(literal, "VM_REPOSITORY literal not found in setup-checklist.tsx");
  assert.equal(literal[1], "^\\/data\\/repos\\/" + REPOSITORY_NAME.source.slice(1));
});
