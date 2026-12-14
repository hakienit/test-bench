import { execFile } from "node:child_process";
import { lstat, readFile, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";

/**
 * Finds a CLI on PATH. Node cannot spawn a Windows .cmd without a shell, so an npm shim is run
 * through its JavaScript entry instead; shim content is capped before it is read.
 * A relative PATH entry (`.`, `node_modules/.bin`) is skipped: it names whatever folder the process works in.
 */
export async function findCommand(name: string, path = process.env.PATH ?? ""): Promise<string[] | null> {
  for (const directory of path.split(delimiter).filter((entry) => entry && isAbsolute(entry))) {
    if (process.platform !== "win32") {
      const candidate = join(directory, name);
      if (await stat(candidate).then((s) => s.isFile(), () => false)) return [candidate];
      continue;
    }
    const exe = join(directory, name + ".exe");
    if (await stat(exe).then((s) => s.isFile(), () => false)) return [exe];
    const shim = join(directory, name + ".cmd");
    const info = await lstat(shim).catch(() => null);
    if (!info?.isFile() || info.size > 4096) continue;
    const entry = /"%dp0%\\([^"%]+\.[cm]?js)"/i.exec(await readFile(shim, "utf8"));
    if (!entry) continue;
    const script = resolve(directory, entry[1]!);
    if (await stat(script).then((s) => s.isFile(), () => false)) return [process.execPath, script];
  }
  return null;
}

/** Runs a short command and returns trimmed stdout, or null when it fails. */
export function probe(command: string[], args: string[], timeoutMs = 10_000): Promise<string | null> {
  return new Promise((done) =>
    execFile(command[0]!, [...command.slice(1), ...args], { timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (error, stdout) =>
      done(error ? null : stdout.replace(/\u0000/g, "").trim()),
    ),
  );
}
