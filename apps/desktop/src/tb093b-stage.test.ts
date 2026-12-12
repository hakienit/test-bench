import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { InstallError, STAGE_PREFIX, stage, type InstallReason, type RunTool, type Tool } from "./selfupdate.ts";

// TB-093 criteria 57 and 58, the part that runs in the shell before the app closes (private/specs/TB-093b-plan.md D3): `stage()` with a fake `run`
// that copies fixture trees and fails on demand. The real hdiutil, ditto and codesign run only in the hand checks (093c). Each failure must end as an
// InstallError with its reason, leave the bundle as it was, and leave no stage folder and no mnt-* folder.

const VERSION = "0.2.0";
const BUNDLE_ID = "dev.testbench.desktop";
const ARM64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
const X86_64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]);
/** A fat header (big endian): `ca fe ba be`, the slice count, then 20 bytes for each slice. */
const fat = (...cpuTypes: number[]) => {
  const head = Buffer.alloc(8 + 20 * cpuTypes.length);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(cpuTypes.length, 4);
  cpuTypes.forEach((cpu, i) => head.writeUInt32BE(cpu, 8 + 20 * i));
  return head;
};
const CPU_ARM64 = 0x0100000c;
const CPU_X86_64 = 0x01000007;

interface AppOptions { id?: string; version?: string; executable?: string; header?: Buffer; plist?: "xml" | "binary" | "missing" }

function writeApp(app: string, options: AppOptions = {}): void {
  const { id = BUNDLE_ID, version = VERSION, executable = "Test Bench", header = ARM64, plist = "xml" } = options;
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents/Resources"), { recursive: true });
  if (plist === "xml") {
    writeFileSync(
      join(app, "Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>CFBundleExecutable</key>\n\t<string>${executable}</string>\n\t<key>CFBundleIdentifier</key>\n\t<string>${id}</string>\n\t<key>CFBundleShortVersionString</key>\n\t<string>${version}</string>\n</dict>\n</plist>\n`,
    );
  } else if (plist === "binary") writeFileSync(join(app, "Contents/Info.plist"), Buffer.concat([Buffer.from("bplist00"), Buffer.from([0xd3, 0x01, 0x02, 0x03]), Buffer.from(`${id}${version}${executable}`)]));
  if (!executable.includes("/")) writeFileSync(join(app, "Contents/MacOS", executable), Buffer.concat([header, Buffer.alloc(64)]));
  writeFileSync(join(app, "Contents/Resources/app.asar"), "asar\n");
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (path: string, rel: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const key = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        out[key] = "dir";
        walk(join(path, entry.name), key);
      } else out[key] = `${statSync(join(path, entry.name)).size}:${readFileSync(join(path, entry.name)).toString("hex")}`;
    }
  };
  walk(dir, "");
  return out;
}

interface Plan {
  app?: AppOptions;
  /** What the mount holds: the app, nothing, or a link named Test Bench.app. */
  mount?: "app" | "empty" | "link";
  failAttach?: boolean;
  failDitto?: boolean;
  failCodesign?: boolean;
  /** The first detach fails (the retry with -force works), or every detach fails. */
  failDetach?: "first" | "all";
}

function sandbox(t: TestContext, plan: Plan = {}) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "tb-stage-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const apps = join(work, "Applications");
  const bundle = join(apps, "Test Bench.app");
  const updatesDir = join(work, "userData", "updates");
  const dmg = join(updatesDir, `test-bench-${VERSION}-macos-arm64.dmg`);
  mkdirSync(updatesDir, { recursive: true });
  writeApp(bundle, { version: "0.1.0" });
  writeFileSync(dmg, "disk image bytes");
  const calls: Array<{ tool: Tool; args: string[] }> = [];
  /** The mount points that attach made. */
  const mounted: string[] = [];
  let detaches = 0;
  const run: RunTool = async (tool, args) => {
    calls.push({ tool, args });
    if (tool === "hdiutil" && args[0] === "attach") {
      if (plan.failAttach) throw new Error("hdiutil: attach failed");
      const mnt = args[args.indexOf("-mountpoint") + 1]!;
      mkdirSync(mnt, { recursive: true });
      mounted.push(mnt);
      if (plan.mount === "empty") return;
      if (plan.mount === "link") symlinkSync(join(work, "elsewhere.app"), join(mnt, "Test Bench.app"));
      else writeApp(join(mnt, "Test Bench.app"), plan.app);
      return;
    }
    if (tool === "hdiutil" && args[0] === "detach") {
      detaches += 1;
      if (plan.failDetach === "all" || (plan.failDetach === "first" && detaches === 1)) throw new Error("hdiutil: detach failed");
      rmSync(join(args[1]!, "Test Bench.app"), { recursive: true, force: true });
      return;
    }
    if (tool === "ditto") {
      if (plan.failDitto) {
        mkdirSync(join(args[1]!, "Contents"), { recursive: true });
        writeFileSync(join(args[1]!, "Contents/partial"), "half a copy");
        throw new Error("ditto: No space left on device");
      }
      cpSync(args[0]!, args[1]!, { recursive: true });
      return;
    }
    if (tool === "codesign" && plan.failCodesign) throw new Error("codesign: a sealed resource is missing or invalid");
  };
  return {
    work,
    apps,
    bundle,
    updatesDir,
    dmg,
    calls,
    mounted,
    run,
    start: () => stage({ dmg, bundle, updatesDir, version: VERSION, run }),
    /** The call list of one tool. */
    of: (tool: Tool) => calls.filter((call) => call.tool === tool),
  };
}
type Box = ReturnType<typeof sandbox>;

/** The bundle is as before, and the parent folder, the updates folder and the mount hold nothing the function made. */
function assertClean(box: Box, before: Record<string, string>): void {
  assert.deepEqual(snapshot(box.bundle), before, "the bundle is tree-identical to before");
  assert.deepEqual(readdirSync(box.apps).sort(), ["Test Bench.app"], "no stage folder remains next to the bundle");
  assert.deepEqual(readdirSync(box.updatesDir).filter((name) => name.startsWith("mnt-")), [], "no mnt-* folder remains");
  for (const mnt of box.mounted) {
    const attach = box.calls.findIndex((call) => call.tool === "hdiutil" && call.args[0] === "attach" && call.args.includes(mnt));
    const detach = box.calls.findIndex((call) => call.tool === "hdiutil" && call.args[0] === "detach" && call.args[1] === mnt);
    assert.ok(detach > attach, `the mount ${mnt} is detached after it is attached`);
  }
}

async function assertFails(box: Box, reason: InstallReason): Promise<void> {
  const before = snapshot(box.bundle);
  await assert.rejects(box.start(), (error: unknown) => {
    assert.ok(error instanceof InstallError, `an InstallError, got: ${error}`);
    assert.equal(error.reason, reason, `the reason of ${error.message}`);
    return true;
  });
  assertClean(box, before);
}

test("TB-093 AC57: a good image gives a stage beside the bundle that holds new.app, with the mount detached and removed", async (t) => {
  const box = sandbox(t);
  const folder = await box.start();
  assert.equal(dirname(folder), box.apps, "the stage is in the bundle's parent folder");
  assert.ok(basename(folder).startsWith(STAGE_PREFIX) && basename(folder).length > STAGE_PREFIX.length, `the stage name: ${basename(folder)}`);
  const copied = snapshot(join(folder, "new.app"));
  assert.ok(Object.keys(copied).includes("/Contents/Info.plist") && Object.keys(copied).includes("/Contents/MacOS/Test Bench"), "new.app holds the copied tree");
  assert.deepEqual(readdirSync(box.apps).sort(), ["Test Bench.app", basename(folder)].sort(), "the bundle and the stage");
  assert.equal(readFileSync(join(folder, "new.app/Contents/Info.plist"), "utf8").includes(`<string>${VERSION}</string>`), true, "the copy is the offered version");
  assert.deepEqual(readdirSync(box.updatesDir).filter((name) => name.startsWith("mnt-")), [], "the mount point is removed");
  assert.ok(readFileSync(join(box.bundle, "Contents/Info.plist"), "utf8").includes("<string>0.1.0</string>"), "the installed app is untouched");
});

test("TB-093 AC61: stage() runs only hdiutil, ditto and codesign, with arguments the shell built, in the order attach, ditto, detach, codesign", async (t) => {
  const box = sandbox(t);
  const folder = await box.start();
  const [attach] = box.of("hdiutil");
  const mnt = attach!.args[attach!.args.indexOf("-mountpoint") + 1]!;
  assert.equal(dirname(mnt), box.updatesDir, "the mount point is in the updates folder");
  assert.ok(basename(mnt).startsWith("mnt-"));
  assert.deepEqual(attach!.args, ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mnt, box.dmg]);
  assert.deepEqual(box.of("ditto").map((call) => call.args), [[join(mnt, "Test Bench.app"), join(folder, "new.app")]]);
  assert.deepEqual(box.of("codesign").map((call) => call.args), [["--verify", "--deep", "--strict", join(folder, "new.app")]]);
  assert.deepEqual(
    box.calls.map((call) => `${call.tool} ${call.args[0]!.startsWith("-") ? "verify" : call.args[0]}`.replace(/^ditto .*/, "ditto").replace(/^codesign .*/, "codesign")),
    ["hdiutil attach", "ditto", "hdiutil detach", "codesign"],
  );
  assert.deepEqual(box.of("hdiutil")[1]!.args.slice(0, 2), ["detach", mnt]);
});

test("TB-093 AC57: a fat executable with an arm64 slice passes", async (t) => {
  const box = sandbox(t, { app: { header: fat(CPU_X86_64, CPU_ARM64) } });
  assert.ok(await box.start());
});

test("TB-093 AC57: a wrong bundle id stops the update with check, and the old app is untouched", async (t) => {
  await assertFails(sandbox(t, { app: { id: "dev.example.other" } }), "check");
});

test("TB-093 AC57: a wrong version stops the update with check", async (t) => {
  await assertFails(sandbox(t, { app: { version: "0.2.1" } }), "check");
});

test("TB-093 AC57: an x86_64 executable stops the update with check", async (t) => {
  await assertFails(sandbox(t, { app: { header: X86_64 } }), "check");
});

test("TB-093 AC57: a fat executable with no arm64 slice stops the update with check", async (t) => {
  await assertFails(sandbox(t, { app: { header: fat(CPU_X86_64) } }), "check");
});

test("TB-093 AC57: an executable shorter than a Mach-O header stops the update with check", async (t) => {
  await assertFails(sandbox(t, { app: { header: Buffer.from([0xcf, 0xfa]) } }), "check");
});

test("TB-093 AC57: a binary Info.plist stops the update with check (the reader fails closed)", async (t) => {
  await assertFails(sandbox(t, { app: { plist: "binary" } }), "check");
});

test("TB-093 AC57: a missing Info.plist stops the update with check", async (t) => {
  await assertFails(sandbox(t, { app: { plist: "missing" } }), "check");
});

test("TB-093 AC57: an executable name with a slash stops the update with check", async (t) => {
  await assertFails(sandbox(t, { app: { executable: "../../Resources/app.asar" } }), "check");
});

test("TB-093 AC57: codesign failing stops the update with check, and the stage is removed", async (t) => {
  const box = sandbox(t, { failCodesign: true });
  await assertFails(box, "check");
  assert.equal(box.of("codesign").length, 1, "codesign ran on the copy");
});

test("TB-093 AC57: an image with no Test Bench.app stops the update with check", async (t) => {
  await assertFails(sandbox(t, { mount: "empty" }), "check");
});

test("TB-093 AC57: a link named Test Bench.app on the image stops the update with check, and ditto is not called", async (t) => {
  const box = sandbox(t, { mount: "link" });
  await assertFails(box, "check");
  assert.equal(box.of("ditto").length, 0, "nothing was copied from a link");
});

test("TB-093 AC58: ditto failing gives copy, and the partial copy, the stage and the mount are removed", async (t) => {
  const box = sandbox(t, { failDitto: true });
  await assertFails(box, "copy");
  assert.equal(box.of("codesign").length, 0, "the copy was not checked");
});

test("TB-093 AC58: hdiutil attach failing gives mount, and the stage is removed", async (t) => {
  const box = sandbox(t, { failAttach: true });
  await assertFails(box, "mount");
  assert.equal(box.of("ditto").length, 0, "nothing was copied");
});

test("TB-093 AC58: a stage that cannot be made beside the bundle gives copy, and no tool runs", async (t) => {
  const box = sandbox(t);
  rmSync(box.bundle, { recursive: true });
  rmSync(box.apps, { recursive: true });
  await assert.rejects(box.start(), (error: unknown) => error instanceof InstallError && error.reason === "copy");
  assert.deepEqual(box.calls, [], "no tool ran");
  assert.deepEqual(readdirSync(box.updatesDir).filter((name) => name.startsWith("mnt-")), [], "no mount point was left");
  assert.equal(existsSync(box.apps), false, "nothing was made");
});

test("TB-093 AC58: a detach that fails is tried again with -force, and the update goes on", async (t) => {
  const box = sandbox(t, { failDetach: "first" });
  assert.ok(await box.start());
  const detaches = box.of("hdiutil").filter((call) => call.args[0] === "detach");
  assert.equal(detaches.length, 2);
  assert.ok(!detaches[0]!.args.includes("-force"));
  assert.ok(detaches[1]!.args.includes("-force"));
  assert.equal(detaches[0]!.args[1], detaches[1]!.args[1], "the same mount point");
});

test("TB-093 AC58: a detach that fails twice is ignored, the mount point is removed, and the update goes on", async (t) => {
  const box = sandbox(t, { failDetach: "all" });
  assert.ok(await box.start());
  assert.deepEqual(readdirSync(box.updatesDir).filter((name) => name.startsWith("mnt-")), [], "the mount point is removed");
});

test("TB-093 AC58: a check failure after a detach failure still removes the stage and the mount point", async (t) => {
  await assertFails(sandbox(t, { failDetach: "all", app: { id: "dev.example.other" } }), "check");
});
