import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  DataDirError,
  ConflictError,
  type Db,
  defaultDataDir,
  importLegacyState,
  ingestResults,
  InputError,
  listSuites,
  listEnvironments,
  listProjects,
  openDb,
  parseEnvFile,
  prepareDataDir,
  safeEnvironment,
  secretName,
  withActor,
} from "@test-bench/core";
import { detectProviders, recordVerification, runEscapeProbe } from "@test-bench/agent";
import { parseResultFile } from "@test-bench/runners";
import { KeyringProvider, MAX_SECRET_BYTES, PassphraseProvider, passphraseSalt, Vault } from "@test-bench/vault";
import { serveMcp } from "./mcp.ts";
import { serverArgs } from "./server-args.ts";

const [command = "help", ...args] = process.argv.slice(2);

const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 24 || (major === 24 && minor < 15)) {
  process.stderr.write("Test Bench needs Node 24.15 or newer.\n");
  process.exit(1);
}

function fail(message: string): never {
  process.stderr.write(message + "\n");
  process.exit(1);
}

async function openStore(dataDir: string | undefined): Promise<{ dataDir: string; db: Db }> {
  try {
    const dir = await prepareDataDir(dataDir ?? defaultDataDir());
    return { dataDir: dir, db: openDb(dir) };
  } catch (error) {
    fail(error instanceof DataDirError ? error.message : "Cannot open the data directory.");
  }
}

function projectId(db: Db, name: string): string {
  const project = listProjects(db).find((item) => item.name.toLowerCase() === name.toLowerCase());
  if (!project) fail(`No project named "${name}". Create it in the dashboard first.`);
  return project.id;
}

function start() {
  // The server starts with only the safe variables, so no credential in this shell reaches it; the SSH agent socket
  // goes as an argument, for clone git children only (ADR 0022).
  const child = spawn(process.execPath, [fileURLToPath(import.meta.resolve("@test-bench/server/main")), ...serverArgs(args, process.env)], {
    env: safeEnvironment(process.env),
    stdio: [args.includes("--passphrase-stdin") ? "pipe" : "ignore", "inherit", "inherit"],
    shell: false,
  });
  if (child.stdin) process.stdin.pipe(child.stdin);
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

async function doctor() {
  const { values } = parseArgs({ args, options: { verify: { type: "string" }, model: { type: "string" } } });
  const lines: Array<[string, string]> = [["Node", process.versions.node]];
  const sqlite = new DatabaseSync(":memory:");
  lines.push(["SQLite", (sqlite.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v]);
  sqlite.close();
  const dataDir = defaultDataDir();
  try {
    await prepareDataDir(dataDir);
    lines.push(["Data directory", dataDir + " (owner-only)"]);
  } catch (error) {
    lines.push(["Data directory", error instanceof DataDirError ? "REFUSED: " + error.message : "ERROR"]);
  }
  lines.push(["OS keystore", KeyringProvider.available() ? "available" : "unavailable; start with --passphrase-stdin"]);
  for (const [label, value] of lines) process.stdout.write(label.padEnd(16) + value + "\n");

  // AI isolation: what this machine can run, and whether each provider passed its escape probe.
  const dir = await prepareDataDir(dataDir).catch(() => null);
  const db = dir ? openDb(dir) : null;
  try {
    const providers = await detectProviders(db);
    process.stdout.write("\nAI providers\n");
    for (const provider of providers)
      process.stdout.write(
        "  " +
          provider.id.padEnd(16) +
          provider.capability.padEnd(7) +
          (provider.available ? (provider.verified ? "verified " : "not verified ") + "(" + provider.version + ")" : "unavailable") +
          " · " +
          provider.detail +
          "\n",
      );
    if (!providers.some((provider) => provider.capability === "write" && provider.available))
      process.stdout.write("  Write jobs need Codex CLI, or Claude Code on macOS, Linux or WSL2.\n");
    if (values.verify) {
      const provider = providers.find((item) => item.id === values.verify);
      if (!provider?.available || !db) fail(`Provider ${values.verify} is not available here.`);
      process.stdout.write(`\nRunning the escape probe on ${provider.id}...\n`);
      // db exists only when dir does (checked above).
      const result = await runEscapeProbe(provider, { model: values.model, dataDir: dir! }).catch((error: unknown) => {
        // A probe that throws leaves no pass behind: an older record must not stay verified.
        recordVerification(db, provider, false);
        throw error;
      });
      for (const check of result.checks) process.stdout.write("  " + (check.passed ? "pass " : "FAIL ") + check.name + (check.detail ? ` (${check.detail})` : "") + "\n");
      // The browser provider's probe needs the app's browser tool, so nothing ran here: a pass recorded in the app stays.
      if (result.checks.length === 1 && result.checks[0]!.detail === "verify-in-app") {
        process.stdout.write("This provider is verified in the app (Settings, AI providers); its record is unchanged.\n");
        process.exitCode = 1;
        return;
      }
      process.stdout.write(`  ${result.blockedAttempts} attempt(s) refused by the agent CLI; cost $${result.costUsd.toFixed(4)}\n`);
      recordVerification(db, provider, result.passed);
      if (result.inconclusive) process.stdout.write("  The agent did not try every escape step, so the sandbox was not proven.\n");
      process.stdout.write(result.passed ? "Verified: jobs may use this provider.\n" : "Not verified: jobs will not use this provider.\n");
      process.exitCode = result.passed ? 0 : 1;
    }
  } finally {
    db?.close();
  }
}

async function importLegacy() {
  const { values } = parseArgs({
    args,
    options: { state: { type: "string" }, project: { type: "string" }, "data-dir": { type: "string" } },
  });
  if (!values.state || !values.project) fail("Usage: test-bench import-legacy --state <state.json> --project <name>");
  const { db } = await openStore(values["data-dir"]);
  const added = importLegacyState(db, projectId(db, values.project), JSON.parse(await readFile(values.state, "utf8")));
  db.close();
  process.stdout.write(`Imported ${added} run(s).\n`);
}

async function importSecrets() {
  const { values } = parseArgs({
    args: args.slice(1),
    options: {
      project: { type: "string" },
      environment: { type: "string" },
      "env-file": { type: "string" },
      keys: { type: "string" },
      "file-keys": { type: "string" },
      "passphrase-stdin": { type: "boolean", default: false },
      "data-dir": { type: "string" },
    },
  });
  if (args[0] !== "import" || !values.project || !values["env-file"])
    fail(
      "Usage: test-bench secrets import --project <name> --env-file <path> [--environment <name>] [--keys A,B] [--file-keys C]",
    );
  const { dataDir, db } = await openStore(values["data-dir"]);
  let keys;
  if (values["passphrase-stdin"]) {
    const lines = createInterface({ input: process.stdin, terminal: false });
    const [line] = (await once(lines, "line")) as [string];
    lines.close();
    keys = new PassphraseProvider(line, passphraseSalt(db));
  } else if (KeyringProvider.available()) keys = new KeyringProvider(dataDir);
  else fail("No OS keystore is available. Use --passphrase-stdin.");
  const vault = Vault.open(db, keys);
  const project = projectId(db, values.project);
  const environmentId = values.environment
    ? (listEnvironments(db, project).find((env) => env.name.toLowerCase() === values.environment!.toLowerCase())?.id ??
      fail(`No environment named "${values.environment}".`))
    : null;

  const envFile = resolve(values["env-file"]);
  const entries = parseEnvFile(await readFile(envFile, "utf8"));
  const list = (value?: string) => (value ? value.split(",").map((item) => item.trim()).filter(Boolean) : []);
  const fileKeys = new Set(list(values["file-keys"]));
  const wanted = values.keys ? new Set([...list(values.keys), ...fileKeys]) : new Set(entries.keys());
  const imported: string[] = [];
  for (const name of wanted) {
    const value = entries.get(name);
    if (value === undefined) fail(`${name} is not in the env file.`);
    secretName(name);
    // File keys hold a path next to the env file; the file's content becomes the secret.
    const content = fileKeys.has(name) ? await readFile(resolve(dirname(envFile), value), "utf8") : value;
    if (Buffer.byteLength(content) > MAX_SECRET_BYTES) fail(`${name} is larger than 64 KiB.`);
    vault.set({ projectId: project, environmentId, name, kind: fileKeys.has(name) ? "file" : "env", value: content });
    imported.push(name);
  }
  db.close();
  // Names only: values never reach the terminal.
  process.stdout.write(`Stored ${imported.length} secret(s): ${imported.join(", ")}\n`);
}

const INGEST_USAGE =
  "Usage: test-bench ingest --project <name> --file <ctrf.json|junit.xml> [--run-key <text>] [--label <text>] [--suite <name>] [--environment <name>] [--app-version <text>] [--commit <sha>]";

// A run key refusal: names the field or the reason, never a value (TB-083c).
const RUN_KEY_REFUSALS: Record<string, string> = {
  "run-key-closed": "the run with this run key is closed (first upload over 24 hours ago)",
  "run-key-full": "the run with this run key is full (100 uploads or 100,000 results)",
  "run-key-judged": "the run with this run key has a gate override or a release decision",
};

async function ingest() {
  const { values } = parseArgs({
    args,
    options: {
      project: { type: "string" },
      file: { type: "string" },
      "run-key": { type: "string" },
      label: { type: "string" },
      suite: { type: "string" },
      environment: { type: "string" },
      "app-version": { type: "string" },
      commit: { type: "string" },
      "data-dir": { type: "string" },
    },
  });
  if (!values.project || !values.file) fail(INGEST_USAGE);
  const { db } = await openStore(values["data-dir"]);
  const project = projectId(db, values.project);
  const suiteId = values.suite
    ? (listSuites(db, project).find((suite) => suite.name.toLowerCase() === values.suite!.toLowerCase())?.id ?? fail(`No suite named "${values.suite}".`))
    : null;
  const parsed = parseResultFile(await readFile(values.file));
  let run;
  try {
    run = ingestResults(db, project, {
      label: values.label ?? "Imported results",
      suiteId,
      environment: values.environment,
      appVersion: values["app-version"],
      commit: values.commit,
      runKey: values["run-key"],
      results: parsed.results,
    });
  } catch (error) {
    // Names the field, never the value; nothing was stored.
    if (error instanceof InputError) fail(`Refused: ${error.field} is ${error.code}.`);
    if (error instanceof ConflictError) {
      if (error.message === "run-key-conflict") fail(`Refused: ${error.field} differs from the run with this run key.`);
      const reason = RUN_KEY_REFUSALS[error.message];
      if (reason) fail(`Refused: ${reason}.`);
    }
    throw error;
  }
  db.close();
  process.stdout.write(`${run.id}: ${run.total} results (${parsed.format}), ${run.failed} failed.
`);
}

async function mcp() {
  const { values } = parseArgs({ args, options: { "data-dir": { type: "string" } } });
  try {
    const dir = await prepareDataDir(values["data-dir"] ?? defaultDataDir());
    serveMcp(openDb(dir, "bench.db", { readOnly: true }));
  } catch (error) {
    fail(error instanceof DataDirError ? error.message : "Cannot open the Test Bench data directory.");
  }
}

const START_USAGE = `  start [--port 4319] [--data-dir <dir>] [--passphrase-stdin] [--ssh-auth-sock <path>]
        Start the dashboard on 127.0.0.1 and print the sign-in link. The SSH agent socket for GitLab
        clones defaults to SSH_AUTH_SOCK.
`;

const HELP = `test-bench <command>

${START_USAGE}  doctor [--verify <provider>] [--model <model>]
        Check Node, SQLite, the data directory, the OS keystore and AI providers; --verify runs a
        provider's escape probe (one short agent call) and records the result.
  secrets import --project <name> --env-file <path> [--environment <name>] [--keys A,B] [--file-keys C]
        Store values from a .env file in the vault; file keys point to files whose content is stored.
  import-legacy --state <state.json> --project <name>
        Import run history from the single-project dashboard.
  ingest --project <name> --file <ctrf.json|junit.xml> [--run-key <text>] [--label <text>] [--suite <name>]
         [--environment <name>] [--app-version <text>] [--commit <sha>]
        Store results produced elsewhere (CI, other tools) as a run; --environment names one of the project's
        environments (exact name) so runs compare within it; uploads with the same run key within 24 hours
        merge into one run.
  mcp
        Serve read-only Test Bench data to AI agents over stdio (Model Context Protocol).
`;

// Commands that write name the command line in the audit log (ADR 0056); the server and mcp are their own processes.
const asCli = (work: () => Promise<void>) => withActor({ kind: "cli", id: null, name: "" }, work);

if (command === "start" && (args.includes("--help") || args.includes("-h"))) process.stdout.write(START_USAGE);
else if (command === "start") start();
else if (command === "doctor") await asCli(doctor);
else if (command === "import-legacy") await asCli(importLegacy);
else if (command === "secrets") await asCli(importSecrets);
else if (command === "ingest") await asCli(ingest);
else if (command === "mcp") await mcp();
else {
  process.stdout.write(HELP);
  process.exitCode = command === "help" || command === "--help" ? 0 : 1;
}
