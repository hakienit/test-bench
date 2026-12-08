// Server entry. Start it through `test-bench start`, which spawns it with a credential-free environment.
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  bootstrapAdmin,
  CONTROL,
  type Db,
  countUsers,
  DataDirError,
  InputError,
  defaultDataDir,
  enableNotifications,
  gitHostList,
  isTemporaryDir,
  lockDataDir,
  markNotificationRead,
  notificationSettings,
  openDb,
  prepareDataDir,
  safeEnvironment,
  unreadCount,
  updatableClones,
} from "@test-bench/core";
import {
  type KeyProvider,
  KeyringProvider,
  MemoryProvider,
  PassphraseProvider,
  passphraseSalt,
  Vault,
  VaultError,
} from "@test-bench/vault";
import { sweepScratch } from "@test-bench/runners";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { Scheduler } from "./scheduler.ts";
import { BrowserRelay } from "./browser.ts";
import { recoverClones, shellFolderPicker, shellWorkbookPicker } from "./local-clone.ts";
import { createBenchServer, HOST } from "./server.ts";
import { syncAllShared } from "./share.ts";
import { stopSignIn, sweepSignIn } from "./sign-in.ts";

export const VERSION = "0.1.0";

// Exit codes (TB-030, contract with the desktop shell): 1 refusal or crash, 3 no keystore, 4 vault key mismatch, 5 port busy, 6 data directory in use.
function fail(message: string, code = 1): never {
  process.stderr.write(message + "\n");
  process.exit(code);
}

// Defence in depth: whatever started this process, nothing but the safe variables stays visible.
// Windows names ignore ASCII case only: an inherited SYSTEMROOT is the safe SystemRoot, and children need it.
const envName = (key: string) => (process.platform === "win32" ? key.replace(/[a-z]+/g, (s) => s.toUpperCase()) : key);
const safe = new Set(Object.keys(safeEnvironment(process.env)).map(envName));
for (const key of Object.keys(process.env)) if (!safe.has(envName(key))) delete process.env[key];

// A mistyped option answers one line, not a stack trace (TB-067e); the message names the option, never a value.
const argsError = (error: unknown): never => {
  const code = (error as { code?: string } | null)?.code;
  const message = error instanceof Error ? error.message : "";
  const option = /'(-{1,2}[\w-]{1,60})/.exec(message)?.[1] ?? "";
  const hint = " Run test-bench start --help.";
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") return fail(`Unknown option '${option}'.` + hint);
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") return fail(`Option '${option}' needs a value, or takes none.` + hint);
  if (code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") return fail("Unexpected argument." + hint);
  throw error;
};

const { values } = (() => {
  try {
    return parseArgs({
      options: {
        "data-dir": { type: "string" },
        port: { type: "string", default: "4319" },
        "web-dist": { type: "string" },
        "passphrase-stdin": { type: "boolean", default: false },
        // Hosted (docs/architecture.md): the public HTTPS origin, and the admin account created on first start.
        "public-origin": { type: "string" },
        "bootstrap-admin": { type: "string" },
        "bootstrap-password-file": { type: "string" },
        // Hosted: print PDFs in the `pdf` container through this socket (ADR 0002). An argument, as variables are cleared above.
        "pdf-socket": { type: "string" },
        // Hosted: run suites in a container per run through the `runner` service's socket (ADR 0005).
        "run-socket": { type: "string" },
        // Hosted: hosts a GitLab token may be sent to (TB-003, VM setting TB_GIT_HOSTS); "" refuses every connect.
        "git-hosts": { type: "string" },
        // Local: the user's SSH agent socket, given only to the git children of a clone (TB-042, ADR 0022). Never put into
        // process.env, so suites and agents never see it.
        "ssh-auth-sock": { type: "string" },
        "insecure-memory-key": { type: "boolean", default: false },
        "insecure-token": { type: "string" },
        // Tests: text-agent.mjs and write-agent.mjs in this folder stand in for real agent CLIs.
        "insecure-agent-scripts": { type: "string" },
      },
    });
  } catch (error) {
    return argsError(error);
  }
})();

const port = Number(values.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) fail("--port must be between 1024 and 65535.");
const publicOrigin = values["public-origin"];
if (publicOrigin !== undefined && (!URL.canParse(publicOrigin) || new URL(publicOrigin).protocol !== "https:" || new URL(publicOrigin).origin !== publicOrigin))
  fail("--public-origin must be an HTTPS origin such as https://test-bench.example.com, without a path.");
if (publicOrigin === undefined && (values["bootstrap-admin"] !== undefined || values["bootstrap-password-file"] !== undefined))
  fail("--bootstrap-admin is for hosted instances: it needs --public-origin.");

const gitHosts = gitHostList(values["git-hosts"] ?? "") ?? fail("--git-hosts must be host names such as gitlab.example.com.");
// Ignored (no failure) unless an absolute path without control characters, and on hosted instances.
const sshSocket = values["ssh-auth-sock"];
const sshAuthSock =
  publicOrigin === undefined && sshSocket && sshSocket.length <= 1024 && isAbsolute(sshSocket) && !CONTROL.test(sshSocket) ? sshSocket : undefined;

let dataDir: string;
try {
  dataDir = await prepareDataDir(values["data-dir"] ?? defaultDataDir());
} catch (error) {
  fail(error instanceof DataDirError ? error.message : "Cannot prepare the data directory.");
}
const insecure = values["insecure-memory-key"] || values["insecure-token"] !== undefined || values["insecure-agent-scripts"] !== undefined;
if (insecure && !isTemporaryDir(dataDir))
  fail("--insecure-* options are for tests and only work with a data directory inside the OS temp folder.");

// One local server per data directory (ADR 0017); a hosted container owns its volume alone.
if (publicOrigin === undefined) {
  try {
    lockDataDir(dataDir);
  } catch (error) {
    fail(error instanceof DataDirError ? error.message : "Cannot prepare the data directory.", error instanceof DataDirError ? 6 : 1);
  }
}

let db: Db;
try {
  db = openDb(dataDir);
} catch (error) {
  if (error instanceof Error && error.message === "database-newer-than-app")
    fail("This data directory was written by a newer Test Bench. Install that version or newer to open it: " + dataDir);
  throw error;
}
// Notifications exist in local mode only (ADR 0023); recovery in the managers below writes them, so enable first.
// Started by the desktop shell, the server also tells it about each change (TB-047, ADR 0024), but only after `ready`: entries
// of an earlier session, and those written by the recovery above, never raise an OS notice.
let readySent = false;
const tellShell = (created: { id: number; kind: string; link: string | null } | null) => {
  if (!readySent || !process.send || !process.connected) return;
  const message = { type: "notifications", unread: unreadCount(db), desktop: notificationSettings(db).desktop, ...(created ? { created } : {}) };
  // The callback keeps a channel that closes under this send from becoming an unhandled 'error' event; a lost shell ends the server anyway.
  process.send(message, undefined, undefined, () => {});
};
if (publicOrigin === undefined) enableNotifications(db, { changed: tellShell });

// A hosted instance without accounts creates its first admin; the password must be changed at first sign-in.
if (publicOrigin && countUsers(db) === 0) {
  const name = values["bootstrap-admin"];
  const file = values["bootstrap-password-file"];
  if (!name || !file) fail("This hosted instance has no accounts yet: start it with --bootstrap-admin <username> --bootstrap-password-file <file>.");
  const secret = (await readFile(file, "utf8").catch(() => fail("Cannot read " + file + "."))).trim();
  try {
    bootstrapAdmin(db, name, secret);
  } catch (error) {
    fail(error instanceof InputError ? `The first admin's ${error.field} is not valid (${error.code}).` : "Cannot create the first admin.");
  }
}

async function readPassphrase(): Promise<string> {
  const lines = createInterface({ input: process.stdin, terminal: false });
  // stdin can close without a line; fail then instead of waiting forever.
  const line = await new Promise<string>((done) => {
    lines.once("line", done);
    lines.once("close", () => done(""));
  });
  lines.close();
  return line;
}

let keys: KeyProvider;
if (values["insecure-memory-key"]) keys = new MemoryProvider();
else if (values["passphrase-stdin"]) {
  try {
    keys = new PassphraseProvider(await readPassphrase(), passphraseSalt(db));
  } catch {
    fail("The passphrase must have at least 12 characters.");
  }
} else if (KeyringProvider.available()) keys = new KeyringProvider(dataDir);
else fail("No OS keystore is available. Start with --passphrase-stdin and pipe the passphrase in.", 3);

let vault: Vault;
try {
  vault = Vault.open(db, keys);
} catch (error) {
  if (error instanceof VaultError && error.message === "VAULT_KEY_MISSING")
    fail("The vault key for this data directory is missing from the OS keystore; secrets cannot be read.");
  fail("The vault key does not match this data directory.", 4);
}

const here = dirname(fileURLToPath(import.meta.url));
// A hosted instance never runs project code in its own container: without the launcher, runs end runner-unavailable.
const runs = new RunManager(db, vault, dataDir, {
  socket: values["run-socket"],
  required: publicOrigin !== undefined,
  // Connections exist only on hosted instances.
  gitHosts: publicOrigin ? gitHosts : [],
  sshAuthSock,
});
// Hosted: scratch folders kept by an earlier process (ADR 0012). Listed now, before any request can start a run or job.
if (publicOrigin && values["run-socket"]) void sweepScratch(values["run-socket"], join(dataDir, "tmp"));
// Local: clones cut off by a stop end failed/interrupted now; their folders are cleaned in the background (TB-042).
if (publicOrigin === undefined) {
  void recoverClones(db);
  // Then every clone that ended with a commit is brought up to date, each in its repository's queue (TB-043).
  for (const id of updatableClones(db)) void runs.updateClone(id);
}
// Local, started by the desktop shell: its native folder dialog over the IPC channel (TB-042).
const picker = publicOrigin === undefined && process.send ? shellFolderPicker((message) => process.connected && (process.send!(message), true)) : null;
// Local, started by the desktop shell: its native open-file dialog for a workbook (TB-055a).
const workbookPicker = publicOrigin === undefined && process.send ? shellWorkbookPicker((message) => process.connected && (process.send!(message), true)) : null;
// Local, started by the desktop shell: the shell opens a trace in the project's own viewer (ADR 0027); no answer comes back.
const openTrace =
  publicOrigin === undefined && process.send ? (viewer: string, trace: string) => process.connected && (process.send!({ type: "open-trace", viewer, trace }), true) : undefined;
// Local, started by the desktop shell: the manual browser view in the dashboard window (TB-053, ADR 0037).
const browser = publicOrigin === undefined && process.send ? new BrowserRelay((message) => process.connected && (process.send!(message), true)) : undefined;
const agent = new AgentManager(db, vault, runs, dataDir);
// Hosted: the authoring job answers code-jobs-off whatever the switch says (TB-054b criterion 30).
agent.hosted = publicOrigin !== undefined;
// Scheduled runs (TB-078, ADR 0065), local mode only: a hosted instance has no timer. Started once the server listens.
const scheduler = publicOrigin === undefined ? new Scheduler(db, runs) : null;
if (values["insecure-agent-scripts"]) {
  const dir = resolve(values["insecure-agent-scripts"]);
  const script = (id: string, capability: "text" | "write", file: string) => ({
    id,
    label: "Test script (" + capability + ")",
    agent: "script" as const,
    capability,
    isolation: "os" as const,
    available: true,
    version: "test",
    verified: true,
    detail: "Test stand-in for an agent CLI.",
    command: [process.execPath, join(dir, file)],
  });
  agent.providerSource = async () => [script("script-write", "write", "write-agent.mjs"), script("script-text", "text", "text-agent.mjs")];
}
const { server, token, origin } = createBenchServer({
  db,
  vault,
  runs,
  agent,
  dataDir,
  version: VERSION,
  port,
  webDist: values["web-dist"] ? resolve(values["web-dist"]) : resolve(here, "../../web/dist"),
  token: values["insecure-token"],
  publicOrigin,
  pdfSocket: values["pdf-socket"],
  // Connections exist only on hosted instances.
  gitHosts: publicOrigin ? gitHosts : [],
  sshAuthSock,
  pickFolder: picker ? () => picker.pick() : undefined,
  pickWorkbook: workbookPicker ? (folder) => workbookPicker.pick(folder) : undefined,
  openTrace,
  browser,
});

// Local: a sign-in check's run folder left by a crash (TB-054a, ADR 0074); its browser is killed and the folder removed
// before any request can start a check. A failure only leaves a line on stderr.
if (publicOrigin === undefined) await sweepSignIn(dataDir);

server.on("error", () => fail(`Port ${port} is busy or unavailable.`, 5));
server.listen(port, HOST, () => {
  const open = publicOrigin ? publicOrigin + " (sign in with a Test Bench account)" : `${origin}/?token=${token}`;
  process.stdout.write(`Test Bench ${VERSION}\nData: ${dataDir}\nOpen: ${open}\n`);
  // The desktop shell (TB-030) starts the server with an IPC channel; the sign-in token travels only over it.
  if (process.send && process.connected) {
    process.send({ type: "ready", origin, token, version: VERSION });
    // Local only: one message with the count for the badge and the switch, and nothing to show (ADR 0024).
    if (publicOrigin === undefined) {
      readySent = true;
      tellShell(null);
    }
  }
  // Shared folders (TB-032), local mode only: after listen, so the app opens at once and the project page shows the result.
  if (publicOrigin === undefined) void syncAllShared(db);
  scheduler?.start();
});

// One query each, through the primary key, in the order given (oldest first).
const names = (table: "runs" | "agent_jobs", column: "label" | "title", ids: string[]) =>
  (db.prepare(`SELECT t.${column} AS name FROM json_each(?) AS j JOIN ${table} AS t ON t.id = j.value ORDER BY j.key`).all(JSON.stringify(ids)) as Array<{ name: string }>).map(
    (row) => row.name,
  );

let stopping = false;
if (process.send) {
  process.on("message", (message: { type?: unknown } | null) => {
    if (message?.type === "shutdown") shutdown();
    else if (message?.type === "picked-folder") void picker?.answer(message as { id?: unknown; path?: unknown });
    else if (message?.type === "picked-workbook") void workbookPicker?.answer(message as { id?: unknown; path?: unknown });
    // A click on an OS notification (TB-047): the change hook then sends the new count. Anything but a known id is ignored.
    else if (message?.type === "notification-read" && publicOrigin === undefined) {
      const id = (message as { id?: unknown }).id;
      if (typeof id === "number" && Number.isSafeInteger(id) && id >= 1)
        try {
          markNotificationRead(db, id);
        } catch {
          // An unknown id, or the database already closed by a stop.
        }
    }
    else if (message?.type === "browser-state" || message?.type === "browser-captured" || message?.type === "browser-ended") browser?.receive(message);
    // Also answered while stopping: the shell asks then whether a merge still runs, and waits for it (TB-044).
    else if (message?.type === "status" && process.connected)
      process.send!({
        type: "status",
        runs: names("runs", "label", runs.pending().slice(0, 20)),
        jobs: names("agent_jobs", "title", agent.running()),
        localGit: runs.localGit(),
        merging: runs.merging(),
      });
  });
  // The shell is gone (quit or crash): nothing may outlive it.
  process.on("disconnect", () => {
    picker?.lost();
    workbookPicker?.lost();
    browser?.lost();
    shutdown();
  });
  // The channel may have closed during the start's awaits, before the listener existed; the event fires only once.
  if (!process.connected) shutdown();
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  // TB-084: each stage of the stop on stderr with the milliseconds since it began; stage names and numbers only.
  // A shell that is gone (disconnect) closed the pipe: the write error must not end the stop early.
  process.stderr.on("error", () => undefined);
  const began = performance.now();
  const stage = (name: string, done?: () => void) => process.stderr.write(`[shutdown] ${name} ${Math.floor(performance.now() - began)} ms\n`, done);
  process.stderr.write("[shutdown] begin 0 ms\n");
  // Final: nothing scheduled may be queued once the runs stop, even when the listen callback comes later.
  scheduler?.stop();
  // Cancel the active run and every agent first so their process trees end before Test Bench does. No deadline here:
  // agent.stop() waits for every authoring browser to close (each close is bounded) before the database closes (TB-054b).
  // A sign-in check (TB-054a) is closed with its browsers and folder; its line only when one ran.
  void Promise.all([
    runs.stop().then(() => stage("runs")),
    agent.stop().then(() => stage("agents")),
    stopSignIn().then((stopped) => stopped && stage("signin")),
  ]).then(() =>
    server.close(() => {
      stage("closed");
      // A reader that never drains a full pipe would hold the write callback, and the server, forever: exit anyway.
      setTimeout(() => process.exit(0), 2000).unref();
      // Exits once the line is handed to the pipe, or the write failed: the last line is not lost on any platform.
      // The database closes there too: a `status` message handled while the write waits still reads it.
      stage("exit", () => (db.close(), process.exit(0)));
    }),
  );
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
