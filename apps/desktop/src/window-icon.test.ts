// TB-037 AC14: the launcher, dashboard, updates and trace windows are created with the app icon. main.ts imports electron,
// so the test reads its source: a window without `icon` shows the default icon on Windows and Linux.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("..", import.meta.url));
const source = readFileSync(join(desktop, "src", "main.ts"), "utf8");

/** The text between the parentheses of each `new BrowserWindow(...)` call. */
function windowOptions(): string[] {
  const calls: string[] = [];
  for (let at = source.indexOf("new BrowserWindow("); at !== -1; at = source.indexOf("new BrowserWindow(", at + 1)) {
    let depth = 0;
    const start = at + "new BrowserWindow".length;
    for (let i = start; i < source.length; i++) {
      if (source[i] === "(") depth++;
      if (source[i] === ")" && --depth === 0) {
        calls.push(source.slice(start + 1, i));
        break;
      }
    }
  }
  return calls;
}

test("AC14: the app icon is static/icon.png under the app path, and that file is a packaged PNG", () => {
  assert.match(source, /^const icon = join\(root, "static", "icon\.png"\);$/m);
  const file = join(desktop, "static", "icon.png");
  assert.ok(existsSync(file), "apps/desktop/static/icon.png exists");
  assert.equal(readFileSync(file).subarray(1, 4).toString("latin1"), "PNG");
  assert.match(readFileSync(join(desktop, "electron-builder.yml"), "utf8"), /^ {2}- static\/\*\*$/m, "static/** is packaged");
});

test("AC14: launcher, dashboard, updates and trace windows are created with the icon option", () => {
  const windows = windowOptions();
  assert.equal(windows.length, 4, "four BrowserWindow calls: launcher, dashboard, updates, trace");
  for (const options of windows) assert.match(options, /(?:^|[\s{,])icon\s*(?:,|:\s*icon\b|\s*\})/, options.slice(0, 80));
});
