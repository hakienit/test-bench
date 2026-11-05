import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { it } from "vitest";

// A suite that stays active with a process tree: the test process and one child of its own.
// TREE_PIDS_FILE (a suite variable) receives both process IDs so a test can check that neither survives a quit.
it("TREE01 holds a process tree until it is ended", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(process.env.TREE_PIDS_FILE, JSON.stringify({ worker: process.pid, child: child.pid }));
  await new Promise((done) => setTimeout(done, 300_000));
}, 330_000);
