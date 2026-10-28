import assert from "node:assert/strict";
import { test } from "node:test";
import { folderName } from "@test-bench/core";
import { REPOSITORY_NAME } from "./launcher.ts";

// The server checks a connect's folder (core) and the launcher checks every repository path (here); a name one
// accepts and the other refuses ends as a confusing failure at run time, so this test fails when they drift.
// (TB-003 removed the web checklist's copy of the rule: it now reads `presence` from the server.)
const NAMES = [
  "web", "web-1.2_x", "a", "9", "A.b_c-d", "a".repeat(100), "a".repeat(101), "", ".", "..", ".hidden", "-dash", "_under", "sp ace", "a/b", "a\\b",
  "web\n", "é", "web;x", "a:b",
];

test("TB-003: the launcher's REPOSITORY_NAME and core's folder rule accept exactly the same names", () => {
  for (const name of NAMES) {
    let accepted = true;
    try {
      folderName(name);
    } catch {
      accepted = false;
    }
    assert.equal(REPOSITORY_NAME.test(name), accepted, JSON.stringify(name));
  }
});
