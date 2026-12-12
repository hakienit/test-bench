import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

// TB-093b: the seam of the macOS self-install on a computer that is not a Mac (ADR 0081). The unpackaged shell is in self-install
// mode only with both dev arguments `--update-target <app>` and `--update-tools <dir>`: the fake app below is the bundle it
// replaces, and the stub folder is the only `PATH` of the tools and of the helper. Every stub logs `<name> <arguments>` to one
// file first and then acts, so a failed or held call is still in the log. The knobs (which call fails, which call holds) are
// written into the stub text by the test: nothing is read from the environment, which the app does not pass on.

export const APP_NAME = "Test Bench.app";
export const BUNDLE_ID = "dev.testbench.desktop";
export const STAGE_GLOB = /^\.test-bench-update-/;

export type StubName = "hdiutil" | "ditto" | "codesign" | "sleep" | "mv" | "rm" | "open";
export const STUBS: StubName[] = ["hdiutil", "ditto", "codesign", "sleep", "mv", "rm", "open"];

export interface Knobs {
  /** 1-based call numbers (of the tool, over the whole run) that exit 1 and do nothing. */
  fail?: Partial<Record<StubName, number[]>>;
  /** A call that waits, after it is logged, while the hold file `si.holdFile(name)` exists. `first` is the tool's first argument. */
  holds?: Array<{ tool: StubName; first?: string; name: string }>;
}

export interface SelfInstall {
  root: string;
  /** The folder the fake app is in: the parent of the bundle, where the stage folder appears. */
  applications: string;
  /** `--update-target`. */
  target: string;
  /** `--update-tools`. */
  tools: string;
  /** The log every stub appends to. */
  log: string;
  /** The tree the fake disk image holds, `<mountpoint>/Test Bench.app`. */
  image: string;
  /** The two dev arguments. */
  args(): string[];
  /** The log lines now. */
  lines(): string[];
  /** Rewrites the stubs with these knobs (the log and the counters stay). */
  write(knobs?: Knobs): void;
  holdFile(name: string): string;
  /** Creates the hold file: the stub of that name waits until `release`. */
  hold(name: string): void;
  release(name: string): void;
  releaseAll(): void;
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** A fake macOS app: XML Info.plist as Electron builds it, an arm64 Mach-O header and one more file. `marker` makes the trees differ. */
export function writeApp(dir: string, version: string, marker: string) {
  mkdirSync(join(dir, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(dir, "Contents", "Resources"), { recursive: true });
  const entry = (key: string, value: string) => `\t<key>${key}</key>\n\t<string>${value}</string>\n`;
  writeFileSync(
    join(dir, "Contents", "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n' +
      entry("CFBundleExecutable", "Test Bench") +
      entry("CFBundleIdentifier", BUNDLE_ID) +
      entry("CFBundleShortVersionString", version) +
      entry("CFBundleVersion", version) +
      "</dict>\n</plist>\n",
  );
  // cf fa ed fe (Mach-O 64) 0c 00 00 01 (cputype arm64), then padding.
  const executable = join(dir, "Contents", "MacOS", "Test Bench");
  writeFileSync(executable, Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]), Buffer.alloc(4096, marker)]));
  chmodSync(executable, 0o755);
  writeFileSync(join(dir, "Contents", "Resources", "marker.txt"), marker + "\n");
}

/** Relative path and content hash of every file under `dir`, sorted: two trees are equal when these lists are. */
export function snapshot(dir: string): string[] {
  const rows: string[] = [];
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        rows.push(relative(dir, path) + "/");
        walk(path);
      } else rows.push(relative(dir, path) + "\t" + createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  walk(dir);
  return rows.sort();
}

/** `installed` and `next` are the versions of the fake target and of the fake disk image. */
export function makeSelfInstall(scratch: string, installed: string, next: string): SelfInstall {
  const root = join(scratch, "self");
  const applications = join(root, "Applications");
  const target = join(applications, APP_NAME);
  const tools = join(root, "tools");
  const log = join(root, "tools.log");
  const image = join(root, "image", APP_NAME);
  const holds = join(root, "holds");
  const counts = join(root, "counts");
  for (const dir of [applications, tools, holds, counts]) mkdirSync(dir, { recursive: true });
  writeApp(target, installed, "installed");
  writeApp(image, next, "new");
  writeFileSync(log, "");

  const body = (name: StubName): string => {
    switch (name) {
      case "hdiutil":
        return `case "$1" in
  attach)
    mnt=""; prev=""; dmg=""
    for a in "$@"; do
      if [[ "$prev" == "-mountpoint" ]]; then mnt="$a"; fi
      prev="$a"; dmg="$a"
    done
    [[ -n "$mnt" && -f "$dmg" ]] || exit 1
    /bin/cp -R ${quote(image)} "$mnt/${APP_NAME}" || exit 1
    ;;
  detach)
    /bin/rm -rf "$2/${APP_NAME}"
    ;;
esac
exit 0`;
      case "ditto":
        return 'exec /bin/cp -R "$1" "$2"';
      case "codesign":
      case "open":
        return "exit 0";
      default:
        return `exec /bin/${name} "$@"`;
    }
  };

  const si: SelfInstall = {
    root,
    applications,
    target,
    tools,
    log,
    image,
    args: () => ["--update-target", target, "--update-tools", tools],
    lines: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    holdFile: (name) => join(holds, name),
    hold: (name) => writeFileSync(join(holds, name), ""),
    release: (name) => rmSync(join(holds, name), { force: true }),
    releaseAll: () => {
      for (const name of readdirSync(holds)) rmSync(join(holds, name), { force: true });
    },
    write(knobs = {}) {
      for (const name of STUBS) {
        const fails = (knobs.fail?.[name] ?? []).map((n) => ` ${n} `).join("");
        const waits = (knobs.holds ?? [])
          .filter((hold) => hold.tool === name)
          .map((hold) => `${hold.first === undefined ? "" : `if [[ "$1" == ${quote(hold.first)} ]]; then `}while [[ -e ${quote(join(holds, hold.name))} ]]; do /bin/sleep 0.1; done${hold.first === undefined ? "" : "; fi"}`)
          .join("\n");
        const text = `#!/bin/bash
n=0
if [[ -f ${quote(join(counts, name))} ]]; then read -r n < ${quote(join(counts, name))}; fi
n=$((n + 1))
printf '%s\\n' "$n" > ${quote(join(counts, name))}
printf '%s\\n' "${name} $*" >> ${quote(log)}
${waits}
if [[ ${quote(fails)} == *" $n "* ]]; then exit 1; fi
${body(name)}
`;
        writeFileSync(join(tools, name), text);
        chmodSync(join(tools, name), 0o755);
      }
    },
  };
  si.write();
  return si;
}

/** The log lines of one tool, optionally only those whose first argument is `first` (`hdiutil attach`). */
export const calls = (si: SelfInstall, tool: StubName, first?: string) =>
  si.lines().filter((line) => line === tool || line.startsWith(tool + " ")).filter((line) => first === undefined || line.split(" ")[1] === first);

/** Stage folders (`.test-bench-update-*`) beside the target now. */
export const stages = (si: SelfInstall) => (existsSync(si.applications) ? readdirSync(si.applications).filter((name) => STAGE_GLOB.test(name)) : []);

/** The log has a line that starts with `prefix`. */
export const logged = (si: SelfInstall, prefix: string) => si.lines().some((line) => line.startsWith(prefix));
