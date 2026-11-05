import assert from "node:assert/strict";
import test from "node:test";
import { activeWork, debugRequested, devArgs, externalUrl, keepTlsChecks, parseLoginPath, sameOrigin, serverEnvironment, startFailure, stopConfirmation } from "./logic.ts";

test("dev switches are read after the first --, and never from a packaged app", () => {
  const argv = ["electron", "app", "--user-data-dir=x", "--", "--data-dir", "d", "--insecure-memory-key", "--insecure-agent-scripts", "a", "--passphrase", "--release-source", "http://127.0.0.1:9/api/v4/projects/1"];
  assert.deepEqual(devArgs(argv, false), { dataDir: "d", memoryKey: true, agentScripts: "a", passphrase: true, releaseSource: "http://127.0.0.1:9/api/v4/projects/1" });
  assert.deepEqual(devArgs(argv, true), { memoryKey: false, passphrase: false });
  assert.deepEqual(devArgs(["electron", "app"], false), { memoryKey: false, passphrase: false });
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

test("the login shell's PATH is the line after the marker, whatever the start-up files printed", () => {
  assert.equal(parseLoginPath("Welcome back\n__TEST_BENCH_PATH__\n/a:/b\n"), "/a:/b");
  assert.equal(parseLoginPath("__TEST_BENCH_PATH__\r\n/a:/b\r\n"), "/a:/b");
  assert.equal(parseLoginPath("/a:/b\n"), undefined);
  assert.equal(parseLoginPath("__TEST_BENCH_PATH__\n"), undefined);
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
  assert.deepEqual(startFailure(6, "Another Test Bench is using this data directory: C:\\x\n"), { screen: "error", message: "Another Test Bench is using this data directory: C:\\x" });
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

test("the quit confirmation names every active run and job", () => {
  assert.equal(activeWork({ runs: [], jobs: [] }), "");
  assert.equal(activeWork({ runs: ["Nightly", "Smoke"], jobs: ["Draft cases"] }), "Test run: Nightly\nTest run: Smoke\nAI job: Draft cases");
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
