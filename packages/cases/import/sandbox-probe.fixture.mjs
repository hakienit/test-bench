import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

if (process.argv[2] === "hang") {
  await new Promise((resolve) => setTimeout(resolve, 30_000));
} else if (process.argv[2] === "slow") {
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  process.stdout.write(JSON.stringify({ ok: true }));
} else if (process.argv[2] === "escape") {
  const path = join(tmpdir(), "tb-sandbox-probe-" + process.pid);
  let write = false;
  let spawn = false;
  let worker = false;
  let read = false;
  try {
    writeFileSync(path, "probe");
    write = true;
    rmSync(path);
  } catch {
    /* Blocked by the permission model. */
  }
  try {
    execFileSync(process.execPath, ["-e", ""]);
    spawn = true;
  } catch {
    /* Blocked by the permission model. */
  }
  try {
    await new Worker("", { eval: true }).terminate();
    worker = true;
  } catch {
    /* Blocked by the permission model. */
  }
  try {
    // The package manifest sits one folder above the readable import folder.
    readFileSync(join(process.cwd(), "..", "package.json"));
    read = true;
  } catch {
    /* Blocked by the permission model. */
  }
  process.stdout.write(JSON.stringify({ write, spawn, worker, read }));
} else {
  process.stdout.write(
    JSON.stringify({
      execArgv: process.execArgv,
      keys: Object.keys(process.env),
    }),
  );
}
