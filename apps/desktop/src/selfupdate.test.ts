import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundleOf, InstallError, isArm64, readInfo, readResult, replaceable, RESULT_FILE, type RunTool, stage, STAGE_PREFIX, sweepStages } from "./selfupdate.ts";
import { installCommand } from "./updates.ts";

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "tb-selfupdate-"));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const plist = (entries: Record<string, string>) =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n' +
  Object.entries(entries).map(([key, value]) => `\t<key>${key}</key>\n\t<string>${value}</string>\n`).join("") +
  "</dict>\n</plist>\n";
const INFO = { CFBundleExecutable: "Test Bench", CFBundleIdentifier: "dev.testbench.desktop", CFBundleShortVersionString: "0.2.0" };

test("bundleOf: the .app three levels above the executable, nothing else", () => {
  assert.equal(bundleOf("/Applications/Test Bench.app/Contents/MacOS/Test Bench"), "/Applications/Test Bench.app");
  assert.equal(bundleOf("/Users/a/Applications/Test Bench.app/Contents/MacOS/Test Bench"), "/Users/a/Applications/Test Bench.app");
  for (const path of [
    "Test Bench.app/Contents/MacOS/Test Bench",
    "/Applications/Test Bench/Contents/MacOS/Test Bench",
    "/Applications/Test Bench.app/Contents/Resources/Test Bench",
    "/Applications/Test Bench.app/Other/MacOS/Test Bench",
    "/Applications/x/../Test Bench.app/Contents/MacOS/Test Bench",
    "/.app/Contents/MacOS/Test Bench",
    "/usr/bin/electron",
    "",
  ]) {
    assert.equal(bundleOf(path), undefined, path);
  }
});

test("TB-093 AC56: replaceable only when the bundle is an absolute .app and both it and its folder are writable", () => {
  const app = "/Applications/Test Bench.app";
  const only = (...paths: string[]) => (path: string) => paths.includes(path);
  assert.equal(replaceable(app, only("/Applications", app)), true);
  assert.equal(replaceable(app, only(app)), false, "folder not writable (a standard user and /Applications)");
  assert.equal(replaceable(app, only("/Applications")), false, "bundle not writable");
  assert.equal(replaceable(undefined, () => true), false, "no bundle (not a packaged .app)");
  assert.equal(replaceable("Test Bench.app", () => true), false, "relative");
  assert.equal(replaceable("/Applications/Test Bench", () => true), false, "not an .app");
});

test("TB-093 AC57: readInfo reads the three keys of an XML plist and fails closed on anything else", () => {
  assert.deepEqual(readInfo(plist(INFO)), { id: "dev.testbench.desktop", version: "0.2.0", executable: "Test Bench" });
  assert.deepEqual(readInfo("bplist00Ñ\u0001\u0002_\u0010\u0012CFBundleIdentifier"), {}, "a binary plist");
  assert.deepEqual(readInfo(""), {});
  assert.deepEqual(readInfo("junk <key>CFBundleIdentifier</key><string>dev.testbench.desktop</string>"), {}, "not XML");
  const twice = plist(INFO).replace("</dict>", "\t<key>CFBundleIdentifier</key>\n\t<string>other</string>\n</dict>");
  assert.equal(readInfo(twice).id, undefined, "a key given twice");
  assert.equal(readInfo(plist(INFO).replace("<string>0.2.0</string>", "<integer>2</integer>")).version, undefined, "not a string");
});

test("TB-093 AC57: isArm64 accepts a thin or fat arm64 header only", () => {
  const thin = (cpu: number[]) => Buffer.from([0xcf, 0xfa, 0xed, 0xfe, ...cpu, 0, 0, 0, 0]);
  assert.equal(isArm64(thin([0x0c, 0x00, 0x00, 0x01])), true, "arm64");
  assert.equal(isArm64(thin([0x07, 0x00, 0x00, 0x01])), false, "x86_64");
  const fat = (count: number, cpus: number[]) => {
    const buffer = Buffer.alloc(8 + cpus.length * 20);
    buffer.writeUInt32BE(0xcafebabe, 0);
    buffer.writeUInt32BE(count, 4);
    cpus.forEach((cpu, i) => buffer.writeUInt32BE(cpu, 8 + i * 20));
    return buffer;
  };
  assert.equal(isArm64(fat(2, [0x01000007, 0x0100000c])), true, "fat with an arm64 slice");
  assert.equal(isArm64(fat(1, [0x01000007])), false, "fat without one");
  assert.equal(isArm64(fat(0, [])), false, "no slice");
  assert.equal(isArm64(fat(1000, [0x0100000c])), false, "more slices than the header holds");
  assert.equal(isArm64(Buffer.from([0xcf, 0xfa, 0xed])), false, "short");
  assert.equal(isArm64(Buffer.from("#!/bin/sh\necho hi\n")), false, "a script");
});

test("TB-093 AC60: readResult names the helper's reason, any other text is helper, no file is nothing", () => {
  const dir = folder();
  assert.equal(readResult(dir), undefined);
  for (const [text, reason] of [["swap\n", "swap"], ["launch\n", "launch"], ["stuck", "stuck"], ["helper\n", "helper"], ["copy\n", "helper"], ["", "helper"], ["x".repeat(500), "helper"]]) {
    writeFileSync(join(dir, RESULT_FILE), text!);
    assert.equal(readResult(dir), reason, JSON.stringify(text).slice(0, 20));
  }
  assert.equal(readResult(join(dir, "missing")), undefined);
});

test("TB-093 AC56: the install command names the source's repository, also for the loopback test host", () => {
  const command = "curl -fsSL https://raw.githubusercontent.com/o/r/main/install.sh | bash";
  assert.equal(installCommand("https://api.github.com/repos/o/r"), command);
  assert.equal(installCommand("http://127.0.0.1:4100/repos/o/r"), command);
});

/** A folder with stage leftovers beside `Test Bench.app`; `app` says what is at the bundle path. */
function leftovers(app: "complete" | "empty" | "missing") {
  const parent = folder();
  const bundle = join(parent, "Test Bench.app");
  if (app !== "missing") mkdirSync(join(bundle, "Contents"), { recursive: true });
  if (app === "complete") writeFileSync(join(bundle, "Contents", "Info.plist"), plist(INFO));
  mkdirSync(join(parent, STAGE_PREFIX + "aaa", "new.app"), { recursive: true });
  mkdirSync(join(parent, STAGE_PREFIX + "bbb", "old.app"), { recursive: true });
  mkdirSync(join(parent, "other"));
  writeFileSync(join(parent, STAGE_PREFIX + "file"), "");
  sweepStages(bundle);
  return readdirSync(parent).sort();
}

test("a start removes every stage folder beside a complete bundle, old.app included", () => {
  assert.deepEqual(leftovers("complete"), [STAGE_PREFIX + "file", "Test Bench.app", "other"]);
});

test("a start keeps a stage that holds old.app while no complete app is at the bundle path: it is the only copy", () => {
  assert.deepEqual(leftovers("missing"), [STAGE_PREFIX + "bbb", STAGE_PREFIX + "file", "other"]);
  assert.deepEqual(leftovers("empty"), [STAGE_PREFIX + "bbb", STAGE_PREFIX + "file", "Test Bench.app", "other"], "a folder with no Info.plist is not complete");
  sweepStages(join(folder(), "missing", "Test Bench.app"));
});

// main.ts imports electron, so the quit and install race is checked on its source (as server-exit.test.ts does).
test("TB-093b review: a quit in progress is never overtaken by an install, and a quit during the update question wins", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
  const install = source.slice(source.indexOf("async function install()"));
  assert.match(install.split("\n").find((line) => line.includes('view.screen !== "ready"')) ?? "", /\|\| asking \|\| leaving\) return;/, "install() refuses during a quit");
  const self = source.slice(source.indexOf("async function selfInstall("), source.indexOf("async function dropStage("));
  const asked = self.indexOf('await confirmStop("update")');
  const left = self.indexOf("await leaveDashboard()");
  const helper = self.indexOf('spawn("/bin/bash"');
  assert.ok(asked > 0 && left > asked && helper > left, "question, leave, helper in this order");
  assert.match(self, /const quitStarted = \(\) => asking \|\| stageDir !== staged;/);
  assert.match(self.slice(asked, helper), /const left = confirmed && !quitStarted\(\) && !leaving && \(await leaveDashboard\(\)\);/, "no leave once a quit began");
  const after = self.slice(left, helper);
  assert.match(after, /if \(!left \|\| quitStarted\(\)\) \{\s*\/\/[^\n]*\n\s*await dropStage\(\);\s*return setView\(\{ screen: "ready", version \}\);/, "a quit that began during the leave drops the stage");
  assert.match(source, /timeout: 300_000, killSignal: "SIGKILL"/, "a tool past its time is killed outright");
});

/** A fake image tree and tools that copy it: `fail` names the tool and first argument that exit non-zero. */
function fakeTools(image: string, fail?: string) {
  const calls: string[] = [];
  const run: RunTool = async (tool, args) => {
    calls.push([tool, ...args].join(" "));
    if (fail && `${tool} ${args[0]}`.startsWith(fail)) throw new Error("exit 1");
    if (tool === "hdiutil" && args[0] === "attach") cpSync(image, join(args[args.indexOf("-mountpoint") + 1]!, "Test Bench.app"), { recursive: true });
    if (tool === "hdiutil" && args[0] === "detach") rmSync(join(args[1]!, "Test Bench.app"), { recursive: true, force: true });
    if (tool === "ditto") cpSync(args[0]!, args[1]!, { recursive: true });
  };
  return { run, calls };
}

function scene() {
  const root = folder();
  const image = join(root, "image", "Test Bench.app");
  mkdirSync(join(image, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(image, "Contents", "Info.plist"), plist(INFO));
  writeFileSync(join(image, "Contents", "MacOS", "Test Bench"), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01, 0, 0]));
  const apps = join(root, "Applications");
  const bundle = join(apps, "Test Bench.app");
  mkdirSync(bundle, { recursive: true });
  const updatesDir = join(root, "updates");
  mkdirSync(updatesDir);
  return { image, apps, bundle, updatesDir, dmg: join(updatesDir, "test-bench-0.2.0-macos-arm64.dmg") };
}

test("TB-093 AC57: stage copies the checked app beside the bundle, detaches and leaves no mount folder", async () => {
  const s = scene();
  const { run, calls } = fakeTools(s.image);
  const folderMade = await stage({ dmg: s.dmg, bundle: s.bundle, updatesDir: s.updatesDir, version: "0.2.0", run });
  assert.ok(folderMade.startsWith(join(s.apps, STAGE_PREFIX)));
  assert.ok(existsSync(join(folderMade, "new.app", "Contents", "Info.plist")));
  assert.deepEqual(calls.map((line) => line.split(" ").slice(0, 2)[0]), ["hdiutil", "ditto", "hdiutil", "codesign"]);
  assert.ok(calls[0]!.startsWith("hdiutil attach -nobrowse -readonly -noautoopen -mountpoint ") && calls[0]!.endsWith(" " + s.dmg), calls[0]);
  assert.ok(calls[2]!.startsWith("hdiutil detach ") && calls[3] === `codesign --verify --deep --strict ${folderMade}/new.app`, calls.join("\n"));
  assert.deepEqual(readdirSync(s.updatesDir), [], "no mnt- folder");
});

test("TB-093 AC57/58: stage failures throw their reason and leave no stage and no mount folder", async () => {
  for (const [fail, version, reason] of [["hdiutil attach", "0.2.0", "mount"], ["ditto", "0.2.0", "copy"], ["codesign", "0.2.0", "check"], [undefined, "0.3.0", "check"]] as const) {
    const s = scene();
    const { run, calls } = fakeTools(s.image, fail);
    await assert.rejects(stage({ dmg: s.dmg, bundle: s.bundle, updatesDir: s.updatesDir, version, run }), (error: unknown) => error instanceof InstallError && error.reason === reason, `${fail ?? version}`);
    assert.deepEqual(readdirSync(s.apps), ["Test Bench.app"], `${reason}: no stage`);
    assert.deepEqual(readdirSync(s.updatesDir), [], `${reason}: no mount folder`);
    assert.ok(calls.some((line) => line.startsWith("hdiutil detach")), `${reason}: detached`);
  }
});
