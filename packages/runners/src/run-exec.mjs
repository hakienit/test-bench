// Last step before a hosted run's command (docs/adr/0005, C9). deploy/run-entry.sh blocks the metadata
// routes as root, drops to uid 1000 and starts this under tini. It proves the drop, prints the sentinel the
// launcher waits for, loads the run's variables and secrets from the 0600 file app wrote, and replaces
// itself with the command. Usage: node run-exec.mjs <envFile|-> <cwd> <command> [args...]
// Plain JavaScript: it runs in every run container before anything else, without type stripping.
import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { delimiter, isAbsolute, join } from "node:path";

export const SENTINEL = "TEST_BENCH_CONFINED";
const UID = 1000;
const MAX_ENV_FILE = 1024 * 1024;
const BLOCKED = ["169.254.169.254", "168.63.129.16"];
/** What a prohibit route answers at once; a timeout means the address is not blocked. */
const REFUSED = new Set(["EACCES", "EPERM", "ENETUNREACH", "EHOSTUNREACH"]);

/** Problems with the process's own confinement, from /proc/self/status; empty when confined. */
export function statusProblems(status) {
  const field = (name) => new RegExp(`^${name}:\\s*(\\S+)`, "m").exec(status)?.[1];
  const problems = [];
  for (const name of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) if (!/^0+$/.test(field(name) ?? "")) problems.push(name.toLowerCase());
  if (field("NoNewPrivs") !== "1") problems.push("no-new-privs");
  // 2: a seccomp filter (Docker's default profile) is in force.
  if (field("Seccomp") !== "2") problems.push("seccomp");
  return problems;
}

/** `KEY=VALUE\0` entries as written by confined.ts; null when anything is malformed. */
export function parseEnv(buffer) {
  const text = buffer.toString("utf8");
  if (text && !text.endsWith("\0")) return null;
  const env = {};
  for (const entry of text.split("\0").slice(0, -1)) {
    const at = entry.indexOf("=");
    const key = entry.slice(0, at);
    if (at < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(env, key)) return null;
    env[key] = entry.slice(at + 1);
  }
  return env;
}

/** The env file must be the 0600 regular file of this uid; it is removed once read. */
export function readEnvFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > MAX_ENV_FILE) return null;
    return parseEnv(readFileSync(fd));
  } finally {
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      // The scratch folder is removed after the run anyway.
    }
  }
}

function blocked(address) {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port: 80, timeout: 1000 });
    socket.once("connect", () => (socket.destroy(), resolve(false)));
    socket.once("timeout", () => (socket.destroy(), resolve(false)));
    socket.once("error", (error) => resolve(REFUSED.has(error.code)));
  });
}

/** Every check of C9; returns the failed ones. */
export async function confinementProblems() {
  const problems = [];
  if (process.getuid() !== UID || process.geteuid() !== UID || process.getgid() !== UID || process.getegid() !== UID) problems.push("uid");
  if (!process.getgroups().every((group) => group === UID)) problems.push("groups");
  let status = "";
  try {
    status = readFileSync("/proc/self/status", "utf8");
  } catch {
    problems.push("proc");
  }
  if (status) problems.push(...statusProblems(status));
  for (const address of BLOCKED) if (!(await blocked(address))) problems.push("route-" + address);
  return problems;
}

function which(command, path) {
  if (command.includes("/")) return command;
  for (const dir of (path ?? "").split(delimiter)) {
    const file = join(dir, command);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not in this folder.
    }
  }
  return null;
}

function fail(code, exitCode) {
  process.stderr.write(`run-exec: ${code}\n`);
  process.exit(exitCode);
}

if (import.meta.main) {
  const [envFile, cwd, command, ...args] = process.argv.slice(2);
  if (!envFile || !cwd || !command || !isAbsolute(cwd)) fail("usage", 2);
  const problems = process.platform === "linux" ? await confinementProblems() : ["platform"];
  // No sentinel: the launcher ends the run confinement-failed and the command never starts.
  if (problems.length) fail("not-confined " + problems.join(","), 125);
  writeSync(1, SENTINEL + "\n");
  // The container's own PATH, HOME and TMPDIR (and prepare.ts's browsers folder), then the suite's variables and
  // secrets over them. Nothing else of the image's environment reaches the command.
  const base = Object.fromEntries(["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  let fileEnv = {};
  if (envFile !== "-") {
    try {
      fileEnv = readEnvFile(envFile);
    } catch {
      fileEnv = null;
    }
    if (!fileEnv) fail("env-file-invalid", 126);
  }
  const env = { ...base, ...fileEnv };
  try {
    process.chdir(cwd);
  } catch {
    fail("working-dir-missing", 126);
  }
  const file = which(command, env.PATH);
  if (!file) fail("command-not-found", 127);
  try {
    process.execve(file, [command, ...args], env);
  } catch {
    fail("exec-failed", 126);
  }
}
