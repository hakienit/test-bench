// A server that ends on its own leaves the app open on the error screen (TB-030 AC28). main.ts imports electron, so the
// test reads its source: Electron emits window-all-closed inside `destroy()` of the last window, and that handler quits
// the app, so the launcher must exist before the dashboard is destroyed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./main.ts", import.meta.url), "utf8");

test("after an unexpected server end, the error screen opens before the dashboard is destroyed", () => {
  assert.match(source, /app\.on\("window-all-closed", \(\) => app\.quit\(\)\);/, "the last window closed quits the app");
  const from = source.indexOf("started.onExit(");
  assert.ok(from > 0, "opened() watches the server's end");
  const handler = source.slice(from, source.indexOf("\n  });", from));
  const shown = handler.indexOf("show(");
  const destroyed = handler.indexOf("dashboard?.destroy()");
  assert.ok(shown > 0 && destroyed > 0, handler);
  assert.ok(shown < destroyed, "show() creates the launcher window first");
});

test("TB-045 A4: the exit handler ignores a server that ends while the stopping screen shows", () => {
  const from = source.indexOf("started.onExit(");
  const handler = source.slice(from, source.indexOf("\n  });", from));
  const guard = handler.indexOf('state.screen === "stopping"');
  assert.ok(guard > 0, "the handler checks the stopping screen");
  assert.ok(guard < handler.indexOf("show("), "and returns before it shows an error");
});

test("TB-045 A4: a quit shows the stopping screen before it stops the server, and Try again is honoured only from the launcher on the error screen", () => {
  const quit = source.slice(source.indexOf("function beforeQuit"));
  assert.ok(quit.indexOf('show({ screen: "stopping" })') > 0, "the quit shows the stopping screen");
  assert.ok(quit.indexOf('show({ screen: "stopping" })') < quit.indexOf("await server?.stop()"), "before the server is stopped");
  const retry = source.split("\n").find((line) => line.includes('"launcher:retry"')) ?? "";
  assert.match(retry, /fromLauncher\(event\.sender\)/);
  assert.match(retry, /state\.screen === "error"/);
});
