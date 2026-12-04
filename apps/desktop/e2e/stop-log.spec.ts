import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { endSession, type Session } from "./fixtures/launch";

// TB-084 criterion 12: the end of a session prints its `[shutdown]` and `[stop]` lines to the test console, which the
// list reporter forwards to the `desktop-e2e` job log. No Electron: `endSession` gets a dummy process.

/** Runs `endSession` on a dummy process and a session whose output is `text`; returns what it printed with `console.log`. */
async function printedFor(text: string): Promise<string[]> {
  const folders = await Promise.all(["scratch", "user-data", "data"].map((name) => mkdtemp(join(tmpdir(), `tb-stop-log-${name}-`))));
  const dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
  const exited = new Promise<void>((done) => dummy.once("exit", () => done()));
  const printed: string[] = [];
  const original = console.log;
  try {
    const [scratch, userData, dataDir] = folders as [string, string, string];
    const session = { app: undefined, pid: dummy.pid!, dataDir, userData, scratch, output: { text }, closed: Promise.resolve(true as const) } as unknown as Session;
    console.log = (...args: unknown[]) => void printed.push(args.join(" "));
    await endSession(session);
    // Inside the try: the `finally` below also kills the dummy, so a check after it would prove nothing about `endSession`.
    await expect.poll(() => dummy.signalCode ?? dummy.exitCode, { message: "endSession ended the dummy process", timeout: 10_000 }).not.toBeNull();
    expect(dummy.signalCode, "killed by endSession, not exited by itself").toBe("SIGKILL");
  } finally {
    console.log = original;
    dummy.kill("SIGKILL");
    await exited;
    await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
  }
  return printed;
}

test("TB-084 AC12: a session that ends prints exactly its [shutdown] and [stop] lines, in order, and nothing else", async () => {
  const printed = await printedFor(
    [
      "some electron noise",
      "[shutdown] begin 0 ms",
      "/Users/someone/data/bench.db",
      "[shutdown] runs 3 ms",
      "  [shutdown] indented 1 ms",
      "[shutdown]no-space 1 ms",
      "[shutdown] exit 9 ms",
      "[stop] ended 12 ms",
      "[stoppage] ended 1 ms",
      "[stop] ended 5 ms /secret/path",
      "[stop] ended 5 ms ",
      "[stop] done 5 ms",
      "[shutdown] begin 0 ms extra",
      "[shutdown] /tmp/x 3 ms",
      "[shutdown] other 3 ms",
      "[shutdown] begin 12345678901 ms",
      "",
    ].join("\n"),
  );
  expect(printed).toEqual(["[shutdown] begin 0 ms", "[shutdown] runs 3 ms", "[shutdown] exit 9 ms", "[stop] ended 12 ms"]);
});

test("TB-084 AC12: lines that end in CRLF print without the carriage return, and a session with no such line prints nothing", async () => {
  expect(await printedFor("[stop] killed 45012 ms\r\nother\r\n")).toEqual(["[stop] killed 45012 ms"]);
  expect(await printedFor("only other output\nnothing to see\n")).toEqual([]);
});
