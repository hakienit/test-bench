// Pure decisions of the shell (no Electron, no processes), so that they can be tested alone.
import { isAbsolute } from "node:path";

export const FIRST_PORT = 4319;
export const LAST_PORT = 4338;

/** Server exit codes (apps/server/src/main.ts). */
export const EXIT = { noKeystore: 3, keyMismatch: 4, portBusy: 5, dataDirBusy: 6 } as const;

export const MIN_PASSPHRASE = 12;

/** Dev-only switches, read only from an unpackaged shell: the arguments after the first `--`. */
export interface DevArgs {
  dataDir?: string;
  memoryKey: boolean;
  agentScripts?: string;
  /** Ask for a passphrase before the server starts, as on a computer without a keystore. */
  passphrase: boolean;
  /** The release host of the update check (a packaged app reads only dist/main/release.json, ADR 0020). */
  releaseSource?: string;
  /** The `.app` the self-install replaces, instead of the running bundle (ADR 0081); set only together with `updateTools`. */
  updateTarget?: string;
  /** The folder of the update tools and the helper's only PATH, instead of /usr/bin; set only together with `updateTarget`. */
  updateTools?: string;
}

export function devArgs(argv: string[], packaged: boolean): DevArgs {
  const result: DevArgs = { memoryKey: false, passphrase: false };
  const from = argv.indexOf("--");
  if (packaged || from < 0) return result;
  const rest = argv.slice(from + 1);
  let target: string | undefined;
  let tools: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--data-dir") result.dataDir = rest[++i];
    else if (rest[i] === "--insecure-agent-scripts") result.agentScripts = rest[++i];
    else if (rest[i] === "--insecure-memory-key") result.memoryKey = true;
    else if (rest[i] === "--passphrase") result.passphrase = true;
    else if (rest[i] === "--release-source") result.releaseSource = rest[++i];
    else if (rest[i] === "--update-target") target = rest[++i];
    else if (rest[i] === "--update-tools") tools = rest[++i];
  }
  // Both or neither: one alone would run real tools on a fake app, or stub tools on the real one.
  if (target && tools && isAbsolute(target) && target.endsWith(".app") && isAbsolute(tools)) {
    result.updateTarget = target;
    result.updateTools = tools;
  }
  return result;
}

/**
 * Node reads NODE_TLS_REJECT_UNAUTHORIZED at every TLS connection: "0" would let anyone on the network answer the
 * update check with a forged feed or installer (TB-034). NODE_EXTRA_CA_CERTS stays: it only adds trust anchors (company proxies).
 */
export const keepTlsChecks = (env: NodeJS.ProcessEnv) => void delete env.NODE_TLS_REJECT_UNAUTHORIZED;

/** A DevTools endpoint lets any program on the computer drive the pages; a packaged app refuses to start with one. */
export const debugRequested = (argv: string[], hasSwitch: (name: string) => boolean) =>
  hasSwitch("remote-debugging-port") || hasSwitch("remote-debugging-pipe") || argv.some((arg) => /^(--?|\/)remote-debugging-(port|pipe)(=|$)/i.test(arg));

// The variables packages/core/src/environment.ts lets through (the shell imports no workspace package).
const BASE_KEYS = ["PATH", "HOME", "TMPDIR"];
const WINDOWS_KEYS = [
  "SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
];

/** The environment of the server: the safe variables only, with `path` (the login shell's) instead of PATH when given. */
export function serverEnvironment(source: NodeJS.ProcessEnv, platform: NodeJS.Platform, path?: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of platform === "win32" ? [...BASE_KEYS, ...WINDOWS_KEYS] : BASE_KEYS) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) environment[key] = value;
  }
  if (path) environment.PATH = path;
  return environment;
}

const MARK = "__TEST_BENCH_PATH__";
const SOCK_MARK = "__TEST_BENCH_SSH_AUTH_SOCK__";

/**
 * The command that makes the user's login shell print its PATH and SSH agent socket (a Dock or Start-menu launch may
 * have a smaller PATH and no agent). `true` last: printenv fails for an unset variable, and the PATH must still count.
 */
export const LOGIN_ENV_SCRIPT = `echo ${MARK}; printenv PATH; echo ${SOCK_MARK}; printenv SSH_AUTH_SOCK; true`;

/** What `LOGIN_ENV_SCRIPT` printed; shell start-up files may print anything before the markers. */
export function parseLoginEnv(output: string): { path?: string; sshAuthSock?: string } {
  const lines = output.split(/\r?\n/);
  const after = (mark: string) => {
    const at = lines.indexOf(mark);
    const value = at < 0 ? undefined : lines[at + 1]?.trim();
    // An unset variable prints nothing, so the next line may be the other marker.
    return value && value !== MARK && value !== SOCK_MARK ? value : undefined;
  };
  const path = after(MARK);
  const sshAuthSock = after(SOCK_MARK);
  return { ...(path ? { path } : {}), ...(sshAuthSock ? { sshAuthSock } : {}) };
}

/**
 * The server argument for the user's SSH agent socket (ADR 0022): the login shell's, else the app's own. An argument,
 * never the environment, so only the server's clone children get it; one word with `=`, so a value starting with `-`
 * cannot be read as another option.
 */
export function sshAuthSockArgs(login: string | undefined, own: string | undefined): string[] {
  const value = (login || own)?.trim();
  return value ? [`--ssh-auth-sock=${value}`] : [];
}

/** The folder a native dialog chose: the first path when not cancelled and absolute, else null. */
export const pickedFolder = (result: { canceled: boolean; filePaths: string[] }): string | null =>
  !result.canceled && typeof result.filePaths[0] === "string" && isAbsolute(result.filePaths[0]) ? result.filePaths[0] : null;

/** The URL to hand to the system browser, or null for anything but http and https. */
export function externalUrl(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
}

export const sameOrigin = (url: string, origin: string) => URL.canParse(url) && new URL(url).origin === origin;

/** What the launcher page shows (static/launcher.js). */
export type LauncherState =
  | { screen: "starting" }
  | { screen: "passphrase"; error?: "mismatch" | "too-short" }
  | { screen: "error"; kind: "port" | "data-dir" | "keystore" | "stopped" | "generic"; message: string; detail?: string }
  | { screen: "stopping" };

const GENERIC = "Test Bench could not start. Close it and open it again. If this keeps happening, send the details below to your team.";

/** Lines that Node prints around a plain message and that say nothing to a tester. */
const NOISE = /^\(node:\d+\)|^\(Use `node|ExperimentalWarning/;

/** TB-084: a stage line of the server's shutdown, the only server stderr the desktop forwards; never on the error screen. */
export const SHUTDOWN_LINE = /^\[shutdown\] (begin|runs|agents|signin|closed|exit) \d{1,10} ms$/;

/**
 * The error screen for a server that ended before it was ready. The server's own refusals are one plain line on
 * stderr; anything else (a stack, nothing) gets a generic sentence with the text as details.
 */
export function startFailure(code: number | null, stderr: string): Extract<LauncherState, { screen: "error" }> {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !NOISE.test(line) && !SHUTDOWN_LINE.test(line));
  const line = lines[0];
  // Only a key mismatch without a passphrase reaches here (with one, the launcher asks again).
  const kind = code === EXIT.portBusy ? "port" : code === EXIT.dataDirBusy ? "data-dir" : code === EXIT.keyMismatch ? "keystore" : "generic";
  if (lines.length === 1 && line && !/^at |Error\b|\.[cm]?[jt]s:\d+|\bERR_[A-Z_]+/.test(line)) return { screen: "error", kind, message: line };
  const detail = (lines.join("\n") || `The server ended with ${code === null ? "a signal" : "code " + code}.`).slice(-4000);
  return { screen: "error", kind, message: GENERIC, detail };
}

/** The confirmation shown when a quit would stop work: what is active, by name. */
export function activeWork(status: { runs: string[]; jobs: string[]; localGit?: number }): string {
  const git = status.localGit ? [`Repository clone, update or setup: ${status.localGit}`] : [];
  return [...status.runs.map((name) => `Test run: ${name}`), ...status.jobs.map((name) => `AI job: ${name}`), ...git].join("\n");
}

/**
 * The dialog before a quit, an install (Windows, Linux) or a self-update (macOS, ADR 0081) stops the server, or null
 * when nothing is active. A status that could not be read (undefined) asks too: it is never taken as "nothing active"
 * (TB-030 F5, TB-033 AC42).
 */
export function stopConfirmation(status: { runs: string[]; jobs: string[]; localGit?: number } | undefined, action: "quit" | "install" | "update") {
  const work = status ? activeWork(status) : "";
  if (status && !work) return null;
  const words = {
    quit: { title: "Quit Test Bench?", verb: "quit", button: "Stop and quit" },
    install: { title: "Install the update?", verb: "install now", button: "Stop and install" },
    update: { title: "Update Test Bench?", verb: "update now", button: "Stop and update" },
  }[action];
  return {
    type: "warning" as const,
    title: words.title,
    message: status ? "Test Bench is still working." : "Test Bench could not check for active work.",
    detail: (work || "Test Bench could not check whether a test run or AI job is active.") + `\n\nIf you ${words.verb}, this work is stopped and recorded as cancelled.`,
    buttons: [words.button, "Keep running"],
    defaultId: 1,
    cancelId: 1,
  };
}
