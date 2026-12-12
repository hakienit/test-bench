// The macOS self-install of the update (TB-093b, ADR 0081): the steps the shell runs while the app is still open.
// No Electron: the tools are passed in as `run`, so tests stage fake bundles with stub tools. The swap itself is the
// helper's (update-helper.sh), after the app has quit.
import { closeSync, lstatSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { lstat, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

export const BUNDLE_ID = "dev.testbench.desktop";
/** The stage folder beside the bundle: same volume, so the helper's swap is a rename. */
export const STAGE_PREFIX = ".test-bench-update-";
/** The helper's copy in `<userData>/updates`. */
export const HELPER_FILE = "update-helper.sh";
/** What the helper writes there when it failed; read at the next start. */
export const RESULT_FILE = "update-result";
const APP_NAME = "Test Bench.app";

export type InstallReason = "mount" | "copy" | "check" | "swap" | "launch" | "stuck" | "helper";

export class InstallError extends Error {
  readonly reason: InstallReason;

  constructor(reason: InstallReason) {
    super(reason);
    this.reason = reason;
  }
}

export type Tool = "hdiutil" | "ditto" | "codesign";
/** Runs a tool by its fixed path with these arguments; rejects on a non-zero exit, or after 5 minutes. */
export type RunTool = (tool: Tool, args: string[]) => Promise<void>;

/** The `.app` that holds this executable (`<bundle>/Contents/MacOS/<name>`), or undefined for any other path. */
export function bundleOf(execPath: string): string | undefined {
  if (!isAbsolute(execPath) || normalize(execPath) !== execPath) return undefined;
  const macos = dirname(execPath);
  const contents = dirname(macos);
  const bundle = dirname(contents);
  if (basename(macos) !== "MacOS" || basename(contents) !== "Contents" || !bundle.endsWith(".app") || basename(bundle) === ".app") return undefined;
  return bundle;
}

/** Update may replace the bundle only when this user can write both the bundle and its folder (criterion 56). */
export function replaceable(bundle: string | undefined, writable: (path: string) => boolean): boolean {
  return bundle !== undefined && isAbsolute(bundle) && bundle.endsWith(".app") && writable(dirname(bundle)) && writable(bundle);
}

const INFO_KEYS = { id: "CFBundleIdentifier", version: "CFBundleShortVersionString", executable: "CFBundleExecutable" } as const;

/**
 * Three keys of an XML Info.plist. A binary plist, anything that is not XML, a key given twice or a value that is
 * not a plain `<string>` gives no value for it, so the check that follows fails closed.
 */
export function readInfo(plist: string): { id?: string; version?: string; executable?: string } {
  const info: { id?: string; version?: string; executable?: string } = {};
  if (!/^﻿?\s*<(\?xml|!DOCTYPE|plist)\b/.test(plist)) return info;
  for (const [field, key] of Object.entries(INFO_KEYS) as [keyof typeof INFO_KEYS, string][]) {
    // ponytail: the first <key> of that name anywhere, not a real plist parser; Electron's plist has these keys once, at the top.
    const found = [...plist.matchAll(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, "g"))];
    const mentions = plist.split(`<key>${key}</key>`).length - 1;
    if (found.length === 1 && mentions === 1) info[field] = found[0]![1]!;
  }
  return info;
}

const ARM64 = 0x0100000c;

/** A 64-bit Mach-O header for arm64, or a fat header with an arm64 slice; false for anything short or odd. */
export function isArm64(header: Buffer): boolean {
  if (header.length < 8) return false;
  if (header.readUInt32BE(0) === 0xcffaedfe) return header.readUInt32LE(4) === ARM64;
  if (header.readUInt32BE(0) !== 0xcafebabe) return false;
  const slices = header.readUInt32BE(4);
  // fat_arch is 20 bytes; its cputype comes first. A count the header cannot hold is refused, not read past.
  if (slices === 0 || 8 + slices * 20 > header.length) return false;
  for (let i = 0; i < slices; i++) if (header.readUInt32BE(8 + i * 20) === ARM64) return true;
  return false;
}

/** Runs `work`; any failure becomes `InstallError(reason)` (an InstallError keeps its own). */
async function step<T>(reason: InstallReason, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof InstallError ? error : new InstallError(reason);
  }
}

/**
 * Stages the new app beside the bundle (contract D3): mounts the verified image read-only, copies the app into
 * `<parent>/.test-bench-update-XXXXXX/new.app`, detaches, and checks the copy (codesign, id, version, arm64).
 * Returns the stage folder. Any failure removes what it made and throws InstallError; the bundle is never touched.
 * `version` is the X.Y.Z of the offered label.
 */
export async function stage(options: { dmg: string; bundle: string; updatesDir: string; version: string; run: RunTool }): Promise<string> {
  const { dmg, bundle, updatesDir, version, run } = options;
  const folder = await step("copy", () => mkdtemp(join(dirname(bundle), STAGE_PREFIX)));
  const app = join(folder, "new.app");
  try {
    const mnt = await step("mount", () => mkdtemp(join(updatesDir, "mnt-")));
    try {
      await step("mount", () => run("hdiutil", ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mnt, dmg]));
      const source = join(mnt, APP_NAME);
      const found = await lstat(source).catch(() => undefined);
      if (!found?.isDirectory() || found.isSymbolicLink()) throw new InstallError("check");
      await step("copy", () => run("ditto", [source, app]));
    } finally {
      // Also after a failed attach: a timed-out attach may still have mounted the image.
      await run("hdiutil", ["detach", mnt, "-quiet"]).catch(() => run("hdiutil", ["detach", mnt, "-quiet", "-force"])).catch(() => undefined);
      await rm(mnt, { recursive: true, force: true }).catch(() => undefined);
    }
    await step("check", async () => {
      await run("codesign", ["--verify", "--deep", "--strict", app]);
      const info = readInfo(await readFile(join(app, "Contents", "Info.plist"), "utf8"));
      const executable = info.executable;
      if (info.id !== BUNDLE_ID || info.version !== version || !executable || executable.includes("/") || executable === "." || executable === "..") {
        throw new InstallError("check");
      }
      const file = await open(join(app, "Contents", "MacOS", executable), "r");
      try {
        const header = Buffer.alloc(4096);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        if (!isArm64(header.subarray(0, bytesRead))) throw new InstallError("check");
      } finally {
        await file.close();
      }
    });
    return folder;
  } catch (error) {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    throw error instanceof InstallError ? error : new InstallError("copy");
  }
}

/**
 * The reason the helper left at its last run, at most 64 bytes: `swap`, `launch` or `stuck` as written; anything
 * else (the shell's own `helper`, or text it never writes) is `helper`. Undefined when there is no file.
 */
export function readResult(updatesDir: string): InstallReason | undefined {
  let fd: number;
  try {
    fd = openSync(join(updatesDir, RESULT_FILE), "r");
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(64);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, 64, 0)).toString("utf8").trim();
    return text === "swap" || text === "launch" || text === "stuck" ? text : "helper";
  } catch {
    return "helper";
  } finally {
    closeSync(fd);
  }
}

/**
 * Removes the stage folders an earlier start left beside the bundle (a crash during staging, a quit at the question,
 * a helper ended after the swap). A folder that holds `old.app` stays only while no complete app is at the bundle path:
 * then it is the only copy, and the install command or the user puts it back. Errors are ignored.
 */
export function sweepStages(bundle: string) {
  const parent = dirname(bundle);
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  // Complete enough to run from: a real folder (not a link) with its Info.plist.
  const present = (() => {
    try {
      return lstatSync(bundle).isDirectory() && lstatSync(join(bundle, "Contents", "Info.plist")).isFile();
    } catch {
      return false;
    }
  })();
  for (const name of names) {
    if (!name.startsWith(STAGE_PREFIX) || name.length === STAGE_PREFIX.length) continue;
    const folder = join(parent, name);
    try {
      if (!lstatSync(folder).isDirectory() || (!present && lstatSync(join(folder, "old.app"), { throwIfNoEntry: false }))) continue;
      rmSync(folder, { recursive: true, force: true });
    } catch {
      // Not ours to fight over: the next start tries again.
    }
  }
}
