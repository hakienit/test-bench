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
