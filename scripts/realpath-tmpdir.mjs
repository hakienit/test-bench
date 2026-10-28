// Test runs only: macOS's temp folder (/var/folders/...) is a link into /private/var, and prepareDataDir
// rightly refuses a data directory that resolves elsewhere. Children inherit the real path through TMPDIR.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
if (process.platform !== "win32") {
  const real = realpathSync(tmpdir());
  if (real !== tmpdir()) process.env.TMPDIR = real;
}
