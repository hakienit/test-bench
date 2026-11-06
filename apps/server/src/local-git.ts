import { devNull, tmpdir } from "node:os";
import { findCommand } from "@test-bench/agent";
import { CONTROL, safeEnvironment } from "@test-bench/core";
import { type ProcessResult, runProcess } from "@test-bench/runners";

// The local git runner (TB-042, ADR 0022): the user's own git, configuration, ssh and agent, without a shell, with stdin
// closed and in its own process group. Everything that would run another command is turned off on the command line
// only; nothing is written to the user's or the clone's configuration. Output is parsed here and never stored or logged.

/** Before every git call: hooks, fsmonitor, LFS filters, submodules, credential helpers and every transport but ssh off. */
export const HARDENING = [
  "-c", "core.hooksPath=" + devNull,
  "-c", "core.fsmonitor=false",
  "-c", "protocol.allow=never",
  "-c", "protocol.ssh.allow=always",
  "-c", "submodule.recurse=false",
  "-c", "filter.lfs.smudge=",
  "-c", "filter.lfs.process=",
  "-c", "filter.lfs.required=false",
  "-c", "credential.helper=",
  "-c", "transfer.fsckObjects=true",
  "-c", "core.longpaths=true",
];

const PROBE_TIMEOUT_MS = 10_000;
export const LS_REMOTE_TIMEOUT_MS = 60_000;
export const CLONE_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KEPT_LINES = 200;

export interface GitResult extends ProcessResult {
  stdout: string[];
  /** The last lines only; enough for the message git and ssh end with. */
  stderr: string[];
}

/** Runs `argv` (no shell); `onStderr` sees each `\r` or line-break segment as it comes. */
export async function run(
  argv: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number; signal: AbortSignal; onStderr?: (segment: string) => void; onSpawn?: (pid: number) => void },
): Promise<GitResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const result = await runProcess({
    argv,
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    signal: options.signal,
    splitCarriageReturn: true,
    onSpawn: options.onSpawn,
    onLine: (line, stream) => {
      if (!line) return;
      const lines = stream === "stdout" ? stdout : stderr;
      lines.push(line);
      if (lines.length > KEPT_LINES) lines.shift();
      if (stream === "stderr") options.onStderr?.(line);
    },
  });
  return { ...result, stdout, stderr };
}

export interface Setup {
  git: { found: boolean; version: string | null };
  ssh: { found: boolean; version: string | null };
  /** git's absolute path (findCommand's argv) when found. */
  gitCommand: string[] | null;
}

const shown = (value: string | undefined) => (value ? value.replace(new RegExp(CONTROL, "g"), "").slice(0, 100) || null : null);

async function version(name: string, args: string[], parse: (output: string[]) => string | undefined) {
  const command = await findCommand(name);
  if (!command) return { found: false, version: null, command: null };
  const result = await run([...command, ...args], { cwd: tmpdir(), env: safeEnvironment(process.env), timeoutMs: PROBE_TIMEOUT_MS, signal: new AbortController().signal });
  if (result.exitCode !== 0) return { found: false, version: null, command: null };
  return { found: true, version: shown(parse([...result.stdout, ...result.stderr])), command };
}

/** `git --version` and `ssh -V` (it prints to stderr), each found on the server's PATH and answering within 10 s. */
export async function probeSetup(): Promise<Setup> {
  const [git, ssh] = await Promise.all([
    version("git", ["--version"], (output) => output.map((line) => /^git version (.+)$/.exec(line)?.[1]).find(Boolean)),
    version("ssh", ["-V"], (output) => output[0]?.split(/\s/)[0]?.replace(/,$/, "")),
  ]);
  return { git: { found: git.found, version: git.version }, ssh: { found: ssh.found, version: ssh.version }, gitCommand: git.command };
}

/**
 * The environment of every clone git call, exactly: the safe set, no prompt, C messages (the classification reads
 * them), the user's own ssh command with `BatchMode=yes` appended, and the agent socket when known. Without
 * `withSshCommand` (the `config --get` call itself) there is no `GIT_SSH_COMMAND`. `ceiling`: the folder above the
 * job's private working folder, so git never finds a repository (and its config) above it (CVE-2022-24765 class).
 */
export function gitEnvironment(options: { sshCommand?: string | null; withSshCommand: boolean; sshAuthSock?: string; ceiling?: string }): Record<string, string> {
  return {
    ...safeEnvironment(process.env),
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...(options.ceiling ? { GIT_CEILING_DIRECTORIES: options.ceiling } : {}),
    ...(options.withSshCommand ? { GIT_SSH_COMMAND: `${options.sshCommand ?? "ssh"} -o BatchMode=yes` } : {}),
    ...(options.sshAuthSock ? { SSH_AUTH_SOCK: options.sshAuthSock } : {}),
  };
}

/**
 * The user's own `core.sshCommand` (a specific key, another ssh), read in the job's private folder `cwd`, outside any
 * repository; null when unset or odd.
 */
export async function userSshCommand(git: string[], signal: AbortSignal, options: { cwd: string; ceiling: string; sshAuthSock?: string }): Promise<string | null> {
  const result = await run([...git, ...HARDENING, "config", "--get", "core.sshCommand"], {
    cwd: options.cwd,
    env: gitEnvironment({ withSshCommand: false, sshAuthSock: options.sshAuthSock, ceiling: options.ceiling }),
    timeoutMs: PROBE_TIMEOUT_MS,
    signal,
  });
  const value = result.exitCode === 0 && result.stdout.length === 1 ? result.stdout[0]!.trim() : "";
  return value && !/[\r\n]/.test(value) ? value : null;
}

/** The argv of each clone step; `--` keeps the address from ever being read as an option. */
export const gitArgs = {
  lsRemote: (url: string, branch: string | null) => [...HARDENING, "ls-remote", "--symref", "--", url, "HEAD", ...(branch ? ["refs/heads/" + branch] : [])],
  clone: (url: string, branch: string | null, target: string) => [...HARDENING, "clone", "--progress", "--no-recurse-submodules", ...(branch ? ["--branch", branch] : []), "--", url, target],
  branch: () => [...HARDENING, "rev-parse", "--abbrev-ref", "HEAD"],
  commit: () => [...HARDENING, "rev-parse", "HEAD"],
};

// First match wins. Messages of OpenSSH and GitLab under LC_ALL=C; anything unknown is clone-failed, never success.
const REASONS: Array<[RegExp, string]> = [
  [/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/, "host-key-changed"],
  [/Host key verification failed|No \S+ host key is known for/, "host-key-unknown"],
  [/Permission denied \(publickey|Too many authentication failures/, "ssh-key-missing"],
  [/could not be found or you don't have permission|Repository not found/i, "repository-not-found"],
  [/Could not resolve hostname|Connection timed out|Operation timed out|Connection refused|Network is unreachable|No route to host|Connection closed by|Connection reset|kex_exchange_identification/, "network-failed"],
  [/Remote branch .* not found/, "branch-not-found"],
];

/** The failed reason a git call's stderr names. */
export function classify(stderr: string[]): string {
  const text = stderr.join("\n");
  return REASONS.find(([pattern]) => pattern.test(text))?.[1] ?? "clone-failed";
}

/** "Receiving objects 42%" from one progress segment of git's stderr; null for any other line. */
export function progressOf(segment: string): string | null {
  const match = /^(?:remote: )?([A-Za-z][A-Za-z ]*?):\s+(\d{1,3})%/.exec(segment);
  return match ? `${match[1]} ${match[2]}%` : null;
}
