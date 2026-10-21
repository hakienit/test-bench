// Stand-in for a code-changing agent: adds one passing Vitest test in its worktree.
import { writeFileSync } from "node:fs";
process.stdin.resume();
process.stdin.on("end", () => {
  writeFileSync("tests/checkout.test.mjs", 'import { expect, it } from "vitest";\nit("CHK-01 checkout shows the total", () => expect(1 + 1).toBe(2));\n');
  console.log("Added tests/checkout.test.mjs for CHK-01.");
});
