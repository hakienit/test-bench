import assert from "node:assert/strict";
import test from "node:test";
import { allowed, disallowed } from "./licence-check.mjs";

test("reads SPDX OR and AND expressions", () => {
  assert.equal(allowed("(MIT OR GPL-3.0-or-later)"), true);
  assert.equal(allowed("(MIT AND Zlib)"), true);
  assert.equal(allowed("(MIT AND GPL-3.0)"), false);
  assert.equal(allowed("GPL-3.0 OR AGPL-3.0"), false);
  // Parentheses group: AND still needs the GPL part allowed.
  assert.equal(allowed("GPL-3.0 AND (MIT OR ISC)"), false);
  assert.equal(allowed("(MIT OR ISC) AND Zlib"), true);
  assert.equal(allowed("MIT OR (GPL-3.0 AND ISC)"), true);
  assert.equal(allowed("((GPL-3.0 OR MIT) AND (ISC OR AGPL-3.0))"), true);
  assert.equal(allowed("(GPL-3.0) OR (AGPL-3.0 AND MIT)"), false);
});

test("lists only packages outside the permissive allowlist", () => {
  assert.deepEqual(
    disallowed({
      MIT: [{ name: "react" }],
      "OFL-1.1": [{ name: "@fontsource-variable/inter" }],
      "GPL-3.0": [{ name: "copyleft-lib" }],
      Unknown: [{ name: "mystery" }],
    }),
    ["copyleft-lib (GPL-3.0)", "mystery (Unknown)"],
  );
});
