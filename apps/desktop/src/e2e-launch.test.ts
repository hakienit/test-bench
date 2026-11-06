// TB-038: the e2e launch arguments carry Chromium's mock keychain switch, or macOS shows the keychain prompt of the installed app.
// The fixture is imported by URL: a literal import would pull the e2e folder (DOM-typed page callbacks) into this package's typecheck.
import assert from "node:assert/strict";
import test from "node:test";

const { appArgs } = (await import(new URL("../e2e/fixtures/launch.ts", import.meta.url).href)) as {
  appArgs: (scratch: string, options?: { passphrase?: boolean; defaultDataDir?: boolean }) => string[];
};

test("TB-038: appArgs starts Electron with --use-mock-keychain before the app arguments", () => {
  for (const options of [{}, { passphrase: true }, { defaultDataDir: true }]) {
    const args = appArgs("/scratch", options);
    const mock = args.indexOf("--use-mock-keychain");
    assert.ok(mock !== -1, `--use-mock-keychain missing in ${JSON.stringify(args)}`);
    assert.ok(mock < args.indexOf("--"), "the switch must come before the -- separator");
  }
});
