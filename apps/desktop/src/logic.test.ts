import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { activeWork, debugRequested, devArgs, EXIT, externalUrl, keepTlsChecks, LOGIN_ENV_SCRIPT, parseLoginEnv, pickedFolder, sameOrigin, serverEnvironment, sshAuthSockArgs, startFailure, stopConfirmation } from "./logic.ts";

test("dev switches are read after the first --, and never from a packaged app", () => {
  const argv = ["electron", "app", "--user-data-dir=x", "--", "--data-dir", "d", "--insecure-memory-key", "--insecure-agent-scripts", "a", "--passphrase", "--release-source", "http://127.0.0.1:9/repos/hakienit/test-bench-releases"];
  assert.deepEqual(devArgs(argv, false), { dataDir: "d", memoryKey: true, agentScripts: "a", passphrase: true, releaseSource: "http://127.0.0.1:9/repos/hakienit/test-bench-releases" });
  assert.deepEqual(devArgs(argv, true), { memoryKey: false, passphrase: false });
  assert.deepEqual(devArgs(["electron", "app"], false), { memoryKey: false, passphrase: false });
});

test("TB-093b D1: the self-install seam needs both dev arguments, absolute, the target an .app, and never from a packaged app", () => {
  const seam = (...rest: string[]) => {
    const { updateTarget, updateTools } = devArgs(["electron", "app", "--", ...rest], false);
    return { updateTarget, updateTools };
  };
  const both = ["--update-target", "/s/Applications/Test Bench.app", "--update-tools", "/s/tools"];
  assert.deepEqual(seam(...both), { updateTarget: "/s/Applications/Test Bench.app", updateTools: "/s/tools" });
  assert.deepEqual(devArgs(["electron", "app", "--", ...both], true), { memoryKey: false, passphrase: false }, "packaged: ignored");
  const none = { updateTarget: undefined, updateTools: undefined };
  assert.deepEqual(seam("--update-target", "/s/Applications/Test Bench.app"), none, "target alone");
  assert.deepEqual(seam("--update-tools", "/s/tools"), none, "tools alone");
  assert.deepEqual(seam("--update-target", "Test Bench.app", "--update-tools", "/s/tools"), none, "relative target");
  assert.deepEqual(seam("--update-target", "/s/Applications/Test Bench", "--update-tools", "/s/tools"), none, "target not an .app");
  assert.deepEqual(seam("--update-target", "/s/Applications/Test Bench.app", "--update-tools", "tools"), none, "relative tools");
});

test("a DevTools endpoint is asked for by a Chromium switch or an argument, in any of its spellings", () => {
  const none = () => false;
  assert.equal(debugRequested(["app"], (name) => name === "remote-debugging-port"), true);
  assert.equal(debugRequested(["app"], (name) => name === "remote-debugging-pipe"), true);
  for (const arg of ["--remote-debugging-port=9222", "--remote-debugging-port", "-remote-debugging-port=0", "/Remote-Debugging-Port=1", "--remote-debugging-pipe"]) {
    assert.equal(debugRequested(["app", arg], none), true, arg);
  }
  for (const arg of ["--remote-debugging-address=127.0.0.1", "--remote-debugging-portal", "--inspect"]) assert.equal(debugRequested(["app", arg], none), false, arg);
});

test("NODE_TLS_REJECT_UNAUTHORIZED is removed; extra trust anchors stay", () => {
  const env: NodeJS.ProcessEnv = { NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_EXTRA_CA_CERTS: "/etc/company.pem", PATH: "/usr/bin" };
  keepTlsChecks(env);
  assert.deepEqual(env, { NODE_EXTRA_CA_CERTS: "/etc/company.pem", PATH: "/usr/bin" });
});

test("the server gets the safe variables only, and the login shell's PATH when there is one", () => {
  const source = { PATH: "/usr/bin", HOME: "/h", SECRET_TOKEN: "x", ELECTRON_RUN_AS_NODE: "1", SystemRoot: "C:\\Windows" };
  assert.deepEqual(serverEnvironment(source, "linux"), { PATH: "/usr/bin", HOME: "/h" });
  assert.deepEqual(serverEnvironment(source, "win32"), { PATH: "/usr/bin", HOME: "/h", SystemRoot: "C:\\Windows" });
  assert.equal(serverEnvironment(source, "darwin", "/opt/homebrew/bin:/usr/bin").PATH, "/opt/homebrew/bin:/usr/bin");
});

test("the login shell's PATH and agent socket are the lines after their markers, whatever the start-up files printed", () => {
  assert.deepEqual(parseLoginEnv("Welcome back\n__TEST_BENCH_PATH__\n/a:/b\n__TEST_BENCH_SSH_AUTH_SOCK__\n/tmp/agent.sock\n"), { path: "/a:/b", sshAuthSock: "/tmp/agent.sock" });
  assert.deepEqual(parseLoginEnv("__TEST_BENCH_PATH__\r\n/a:/b\r\n__TEST_BENCH_SSH_AUTH_SOCK__\r\n/s\r\n"), { path: "/a:/b", sshAuthSock: "/s" });
  // An unset variable prints nothing: the next line is the other marker, or the end.
  assert.deepEqual(parseLoginEnv("__TEST_BENCH_PATH__\n/a:/b\n__TEST_BENCH_SSH_AUTH_SOCK__\n"), { path: "/a:/b" });
  assert.deepEqual(parseLoginEnv("__TEST_BENCH_PATH__\n__TEST_BENCH_SSH_AUTH_SOCK__\n/s\n"), { sshAuthSock: "/s" });
  assert.deepEqual(parseLoginEnv("/a:/b\n"), {});
  assert.deepEqual(parseLoginEnv(""), {});
});

test("the login script prints both values through a real shell, and succeeds when the agent socket is unset", { skip: process.platform === "win32" }, () => {
  const run = (env: NodeJS.ProcessEnv) => parseLoginEnv(execFileSync("/bin/sh", ["-c", LOGIN_ENV_SCRIPT], { env, encoding: "utf8" }));
  assert.deepEqual(run({ PATH: "/usr/bin:/bin", SSH_AUTH_SOCK: "/tmp/agent.sock" }), { path: "/usr/bin:/bin", sshAuthSock: "/tmp/agent.sock" });
  assert.deepEqual(run({ PATH: "/usr/bin:/bin" }), { path: "/usr/bin:/bin" });
});

test("the agent socket goes to the server as one argument: the login shell's, else the app's own", () => {
  assert.deepEqual(sshAuthSockArgs("/login.sock", "/own.sock"), ["--ssh-auth-sock=/login.sock"]);
  assert.deepEqual(sshAuthSockArgs(undefined, "/own.sock"), ["--ssh-auth-sock=/own.sock"]);
  assert.deepEqual(sshAuthSockArgs(undefined, "-x"), ["--ssh-auth-sock=-x"], "a value like an option stays a value");
  assert.deepEqual(sshAuthSockArgs(undefined, undefined), []);
  assert.deepEqual(sshAuthSockArgs("", " "), []);
  // Never in the environment: the server's variables are the safe set only.
  assert.equal("SSH_AUTH_SOCK" in serverEnvironment({ PATH: "/usr/bin", SSH_AUTH_SOCK: "/own.sock" }, "darwin", "/a"), false);
});

test("a folder dialog's answer is its first absolute path, and null when cancelled or empty", () => {
  const absolute = process.platform === "win32" ? "C:\\work" : "/work";
  assert.equal(pickedFolder({ canceled: false, filePaths: [absolute, "/other"] }), absolute);
  assert.equal(pickedFolder({ canceled: true, filePaths: [absolute] }), null);
  assert.equal(pickedFolder({ canceled: false, filePaths: [] }), null);
  assert.equal(pickedFolder({ canceled: false, filePaths: ["relative/work"] }), null);
});

test("only http and https links go to the system browser", () => {
  assert.equal(externalUrl("https://tracker.example.test/ISSUE-42"), "https://tracker.example.test/ISSUE-42");
  assert.equal(externalUrl("http://127.0.0.1:4320/"), "http://127.0.0.1:4320/");
  for (const url of ["file:///etc/hosts", "javascript:void(0)", "tbtest-app://open/thing", "mailto:a@b.test", "not a url", ""]) assert.equal(externalUrl(url), null, url);
});

test("a page is inside when its origin is the instance's own, port included", () => {
  assert.equal(sameOrigin("http://127.0.0.1:4319/#/runs", "http://127.0.0.1:4319"), true);
  assert.equal(sameOrigin("http://127.0.0.1:4320/", "http://127.0.0.1:4319"), false);
  assert.equal(sameOrigin("https://127.0.0.1:4319/", "http://127.0.0.1:4319"), false);
  assert.equal(sameOrigin("javascript:void(0)", "http://127.0.0.1:4319"), false);
});

test("a one-line refusal from the server is shown as it is", () => {
  assert.deepEqual(startFailure(6, "Another Test Bench is using this data directory: C:\\x\n"), { screen: "error", kind: "data-dir", message: "Another Test Bench is using this data directory: C:\\x" });
  const withWarning = "(node:12) ExperimentalWarning: something\n(Use `node --trace-warnings ...` to show where)\nData directory is not a plain directory: d\n";
  assert.equal(startFailure(1, withWarning).message, "Data directory is not a plain directory: d");
});

test("a stack or an empty stderr gets a generic sentence and the text as details", () => {
  const stack = "node:internal/x\nError: boom\n    at run (file:///a/main.ts:3:1)\n";
  const failure = startFailure(1, stack);
  assert.match(failure.message, /^Test Bench could not start/);
  assert.doesNotMatch(failure.message, /boom|\.ts:\d/);
  assert.match(failure.detail ?? "", /Error: boom/);
  assert.match(startFailure(null, "").detail ?? "", /signal/);
  assert.match(startFailure(7, "").detail ?? "", /code 7/);
});

test("TB-045 A4: the error kind follows the server's exit code: 5 port, 6 data-dir, 4 keystore, anything else generic", () => {
  assert.deepEqual([EXIT.keyMismatch, EXIT.portBusy, EXIT.dataDirBusy], [4, 5, 6]);
  const line = "A plain refusal of the server.";
  for (const [code, kind] of [[5, "port"], [6, "data-dir"], [4, "keystore"], [1, "generic"], [3, "generic"], [null, "generic"], [137, "generic"]] as const) {
    assert.equal(startFailure(code, line + "\n").kind, kind, `exit ${code}, one line`);
    // The cause stays the line itself, and the kind does not depend on whether the text is a stack.
    assert.equal(startFailure(code, line + "\n").message, line, `exit ${code}: #error-message begins with the cause`);
    assert.equal(startFailure(code, "Error: boom\n    at run (file:///a/main.ts:3:1)\n").kind, kind, `exit ${code}, stack`);
    assert.equal(startFailure(code, "").kind, kind, `exit ${code}, no text`);
  }
  assert.equal(startFailure(6, "x\ny\n").detail, "x\ny", "two lines are details, with the generic sentence as message");
});

test("TB-045 A4: a server that stopped by itself is shown as kind stopped, and the screen types allow the stopping screen", () => {
  const source = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
  assert.match(source, /show\(\{ \.\.\.startFailure\(code, stderr\), kind: "stopped", message: "Test Bench stopped unexpectedly\." \}\)/);
  const logic = readFileSync(new URL("./logic.ts", import.meta.url), "utf8");
  assert.match(logic, /\{ screen: "stopping" \}/);
  assert.match(logic, /kind: "port" \| "data-dir" \| "keystore" \| "stopped" \| "generic"/);
});

test("the quit confirmation names every active run and job", () => {
  assert.equal(activeWork({ runs: [], jobs: [] }), "");
  assert.equal(activeWork({ runs: ["Nightly", "Smoke"], jobs: ["Draft cases"] }), "Test run: Nightly\nTest run: Smoke\nAI job: Draft cases");
});

test("TB-044 B1: a quit or install while a clone, update or setup of a repository is running or waiting is confirmed, and names how many", () => {
  assert.equal(activeWork({ runs: [], jobs: [], localGit: 0 }), "", "none counts as nothing");
  const text = activeWork({ runs: ["Nightly"], jobs: [], localGit: 2 });
  assert.ok(text.startsWith("Test run: Nightly\n"), text);
  assert.match(text.split("\n")[1]!, /clone, update or setup.*\b2\b/i, "the count of local git work is named");
  for (const action of ["quit", "install"] as const) {
    const ask = stopConfirmation({ runs: [], jobs: [], localGit: 1 }, action);
    assert.ok(ask, action + ": local git work alone is work");
    assert.match(ask.detail, /clone, update or setup/i);
    assert.deepEqual(ask.buttons.length, 2, "stop or keep running");
    assert.equal(stopConfirmation({ runs: [], jobs: [], localGit: 0 }, action), null, action + ": nothing active, nothing asked");
  }
});

test("quit and install ask when work is active or the status could not be read, never when nothing is active", () => {
  assert.equal(stopConfirmation({ runs: [], jobs: [] }, "quit"), null);
  assert.equal(stopConfirmation({ runs: [], jobs: [] }, "install"), null);
  const install = stopConfirmation({ runs: ["Nightly"], jobs: [] }, "install");
  assert.deepEqual(install, {
    type: "warning", title: "Install the update?", message: "Test Bench is still working.",
    detail: "Test run: Nightly\n\nIf you install now, this work is stopped and recorded as cancelled.",
    buttons: ["Stop and install", "Keep running"], defaultId: 1, cancelId: 1,
  });
  const quit = stopConfirmation(undefined, "quit");
  assert.equal(quit?.title, "Quit Test Bench?");
  assert.equal(quit?.message, "Test Bench could not check for active work.");
  assert.equal(quit?.detail, "Test Bench could not check whether a test run or AI job is active.\n\nIf you quit, this work is stopped and recorded as cancelled.");
  assert.deepEqual(quit?.buttons, ["Stop and quit", "Keep running"]);
  assert.equal(stopConfirmation(undefined, "install")?.message, "Test Bench could not check for active work.");
});

test("TB-093 AC55: the self-update asks with its own words, only when work is active or unknown", () => {
  assert.equal(stopConfirmation({ runs: [], jobs: [] }, "update"), null);
  assert.deepEqual(stopConfirmation({ runs: [], jobs: ["Draft cases"] }, "update"), {
    type: "warning", title: "Update Test Bench?", message: "Test Bench is still working.",
    detail: "AI job: Draft cases\n\nIf you update now, this work is stopped and recorded as cancelled.",
    buttons: ["Stop and update", "Keep running"], defaultId: 1, cancelId: 1,
  });
  const unknown = stopConfirmation(undefined, "update");
  assert.equal(unknown?.message, "Test Bench could not check for active work.");
  assert.ok(unknown?.detail.endsWith("If you update now, this work is stopped and recorded as cancelled."));
});
