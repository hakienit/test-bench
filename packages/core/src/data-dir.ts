import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { type Db, holdLock } from "./db.ts";

/** The per-user data directory; every project, secret and run lives here, outside all repositories. */
export function defaultDataDir(): string {
  if (process.platform === "win32")
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "TestBench");
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Application Support", "TestBench");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "test-bench");
}

/** Test-only switches (fixed token, in-memory key) are honoured only for data dirs inside the OS temp folder. */
export function isTemporaryDir(dir: string): boolean {
  const base = resolve(tmpdir()) + sep;
  const target = resolve(dir) + sep;
  return process.platform === "win32"
    ? target.toLowerCase().startsWith(base.toLowerCase())
    : target.startsWith(base);
}

export class DataDirError extends Error {}

// Open for the life of the process (ADR 0017): the OS drops the lock however the process ends.
let instanceLock: Db | null = null;

/** One local server per data directory: throws `DataDirError` while another process holds `<dir>/instance.lock`. */
export function lockDataDir(dir: string): void {
  try {
    instanceLock = holdLock(join(dir, "instance.lock"));
  } catch (error) {
    if ((error as { errcode?: unknown }).errcode !== 5) throw error;
    throw new DataDirError("Another Test Bench is using this data directory: " + dir + ". Close it, then start again.");
  }
}

function system32(exe: string) {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);
}

function currentUserSid(): string {
  // CSV row: "DOMAIN\user","S-1-5-21-..."; SIDs do not change with the Windows display language.
  const row = execFileSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(row.trim())?.[1];
  if (!sid) throw new DataDirError("Cannot read the current Windows account SID");
  return sid;
}

// SYSTEM and local Administrators can read every file on the machine anyway; anyone else is a leak.
const WINDOWS_TRUSTEES = new Set(["SY", "S-1-5-18", "BA", "S-1-5-32-544"]);

/** Trustees of the allow ACEs in an SDDL string, e.g. `S-1-5-21-...`, `SY`, `BA`. */
export function allowedTrustees(sddl: string): string[] {
  const dacl = sddl.slice(sddl.indexOf("D:"));
  return [...dacl.matchAll(/\((?:A|OA);[^;]*;[^;]*;[^;]*;[^;]*;([^;)]+)\)/g)].map((match) => match[1]!);
}

async function windowsAclStrangers(path: string): Promise<string[]> {
  const scratch = await mkdtemp(join(tmpdir(), "tb-acl-"));
  try {
    const file = join(scratch, "acl");
    execFileSync(system32("icacls.exe"), [path, "/save", file], { windowsHide: true, stdio: "ignore" });
    const sddl = (await readFile(file, "utf16le")).split(/\r?\n/)[1] ?? "";
    const user = currentUserSid();
    return allowedTrustees(sddl).filter((sid) => sid !== user && !WINDOWS_TRUSTEES.has(sid));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Creates the directory owner-only and refuses to use one that is a link, a junction or
 * readable by other accounts. Throws `DataDirError`; the caller must not start.
 */
export async function prepareDataDir(dir: string): Promise<string> {
  const path = resolve(dir);
  const existed = await lstat(path).then(
    () => true,
    () => false,
  );
  if (!existed) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (process.platform === "win32")
      execFileSync(
        system32("icacls.exe"),
        [
          path,
          "/inheritance:r",
          "/grant:r",
          "*" + currentUserSid() + ":(OI)(CI)F",
          "*S-1-5-18:(OI)(CI)F",
          "*S-1-5-32-544:(OI)(CI)F",
        ],
        { windowsHide: true, stdio: "ignore" },
      );
    else await chmod(path, 0o700);
  }
  const details = await lstat(path);
  if (!details.isDirectory() || details.isSymbolicLink())
    throw new DataDirError("Data directory is not a plain directory: " + path);
  const real = await realpath(path);
  const same = process.platform === "win32" ? real.toLowerCase() === path.toLowerCase() : real === path;
  if (!same) throw new DataDirError("Data directory resolves elsewhere (link or junction): " + path);
  if (process.platform === "win32") {
    const strangers = await windowsAclStrangers(path);
    if (strangers.length)
      throw new DataDirError(
        "Data directory is shared with " + strangers.join(", ") + ". Restrict it to your account: " + path,
      );
  } else if ((details.mode & 0o077) !== 0 || details.uid !== process.getuid?.()) {
    throw new DataDirError("Data directory must be owned by you with mode 700: " + path);
  }
  return path;
}
