import { lstat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { findCommand } from "@test-bench/agent";
import {
  auditSetup,
  autoSetupEnabled,
  CONTROL,
  type Db,
  getRepository,
  getRepositoryClone,
  getRepositorySetup,
  getSuite,
  InputError,
  type Run,
  safeEnvironment,
  setAutoSetup,
  type SetupProgress,
  type SetupTrigger,
  type SetupView,
  setupView,
  transaction,
  writeRepositorySetup,
} from "@test-bench/core";
import { redactor, runProcess } from "@test-bench/runners";
import type { Vault } from "@test-bench/vault";
import type { ApiContext } from "./api.ts";
import { HttpError, readJson } from "./http.ts";
import { groupsGone } from "./local-clone.ts";
import { gitEnvironment, HARDENING, LS_REMOTE_TIMEOUT_MS, run } from "./local-git.ts";
import { localShape } from "./repositories.ts";
import { localOnly } from "./share.ts";

// Local repository setup (TB-095, ADR 0085): the user's own pnpm or npm installs the lockfile at the repository root,
// without dependency scripts unless one request says `scripts: true`, then the repository's own Playwright installs
// chromium. No shell, stdin closed, own process group, the safe environment plus fixed non-interactive variables.
// Test Bench never moves or deletes node_modules itself. A hosted instance answers 404 before anything is read.

export const SETUP_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LINES = 50;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];
const UNSUPPORTED = ["yarn.lock", "bun.lock", "bun.lockb"];
/**
 * The fixed variables (AC16): nothing waits for an answer, prints colours or looks for a newer version; pnpm runs as
 * found instead of switching to the version the repository's `packageManager` names; corepack reads no `.corepack.env`
 * of the repository (registry, custom URLs, integrity keys).
 */
const QUIET = {
  CI: "true",
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  COREPACK_ENV_FILE: "0",
  NO_COLOR: "1",
  npm_config_update_notifier: "false",
  npm_config_manage_package_manager_versions: "false",
};
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const CONTROLS = new RegExp(CONTROL, "g");

type End = Parameters<typeof writeRepositorySetup>[2];

export interface SetupInput {
  db: Db;
  vault: Vault;
  repositoryId: string;
  /** The user confirmed "Run install scripts" in this one request; never stored. */
  scripts: boolean;
  trigger: SetupTrigger;
  timeoutMs?: number;
  /** Where PATH, HOME and TMPDIR come from; the server's own by default. */
  environment?: NodeJS.ProcessEnv;
}

/** Every secret value of the project, each scope (as `storedOutput` in repositories.ts reads them). */
function secretValues(vault: Vault, projectId: string): string[] {
  const secrets = vault.list(projectId);
  const names = [...new Set(secrets.map((secret) => secret.name))];
  if (!names.length) return [];
  return [...new Set(secrets.map((secret) => secret.environmentId))].flatMap((scope) => [...vault.resolve(projectId, scope, names).values()].map((secret) => secret.value));
}

/** The project's secrets, then npm's credential forms and the password of a `user:password@` address, as `[redacted]`. */
export function setupRedactor(values: string[]): (line: string) => string {
  const secrets = redactor(values, "[redacted]");
  return (line) =>
    secrets(line)
      .replace(/(_authToken|:_auth|_password)=\S+/g, "$1=[redacted]")
      .replace(/(\/\/[^\s/:@]+):[^\s/@]+@/g, "$1:[redacted]@");
}

const isFile = async (path: string) => (await lstat(path).catch(() => null))?.isFile() === true;

/**
 * One setup: dependencies from the root lockfile, then Playwright chromium when the repository has its own
 * `@playwright/test`. Writes `setting-up` before its first await, so the request that started it shows it and a stale
 * `installed` never outlives a failed install. Abort reason "cancelled" ends `cancelled`, "interrupted" (stop) ends
 * `failed: interrupted`; the process group is gone before the outcome is written. One audit entry.
 */
export async function setupJob(input: SetupInput, signal: AbortSignal, progress: (value: SetupProgress) => void): Promise<SetupView["state"]> {
  const { db, repositoryId, scripts } = input;
  writeRepositorySetup(db, repositoryId, { state: "setting-up" });
  const source = input.environment ?? process.env;
  const pids: number[] = [];
  const aborted = (): End => (signal.reason === "interrupted" ? { state: "failed", reason: "interrupted" } : { state: "cancelled" });

  const steps = async (): Promise<End> => {
    const { location, projectId } = getRepository(db, repositoryId);
    // A link is not the folder the row names.
    if (!isAbsolute(location) || !(await lstat(location).catch(() => null))?.isDirectory()) return { state: "failed", reason: "folder-missing" };
    let tool: "pnpm" | "npm";
    if (await isFile(join(location, "pnpm-lock.yaml"))) tool = "pnpm";
    else if (await isFile(join(location, "package-lock.json"))) tool = "npm";
    else {
      for (const file of UNSUPPORTED) if (await isFile(join(location, file))) return { state: "manual", reason: "unsupported-lockfile", detail: file };
      return { state: "manual", reason: "no-lockfile" };
    }
    // Absolute entries only: an empty, `.` or relative entry would find a command inside the repository.
    const path = (source.PATH ?? "").split(delimiter).filter((entry) => entry && isAbsolute(entry)).join(delimiter);
    const command =
      tool === "pnpm"
        ? ((await findCommand("pnpm", path)) ?? (await findCommand("corepack", path).then((corepack) => corepack && [...corepack, "pnpm"])))
        : await findCommand("npm", path);
    if (!command) return { state: "failed", reason: "package-manager-not-found", detail: tool };
    if (signal.aborted) return aborted();

    const redact = setupRedactor(secretValues(input.vault, projectId));
    const env = { ...safeEnvironment({ ...source, PATH: path }), ...QUIET };
    const step = async (argv: string[], name: "dependencies" | "browsers", shownTool: "pnpm" | "npm" | null) => {
      const lines: string[] = [];
      progress({ step: name, tool: shownTool, line: null });
      const ran = await runProcess({
        argv,
        cwd: location,
        env,
        timeoutMs: input.timeoutMs ?? SETUP_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        signal,
        splitCarriageReturn: true,
        onSpawn: (pid) => void pids.push(pid),
        onLine: (raw) => {
          const line = redact(raw.replace(ANSI, "").replace(CONTROLS, "").trim());
          if (!line) return;
          lines.push(line.slice(0, 500));
          if (lines.length > OUTPUT_LINES) lines.shift();
          progress({ step: name, tool: shownTool, line: line.slice(0, 200) });
        },
      });
      return { ...ran, lines };
    };

    const flags = scripts ? [] : tool === "pnpm" ? ["--ignore-scripts", "--ignore-pnpmfile"] : ["--ignore-scripts"];
    // npm: the user's own git, never a `git=` of the repository's .npmrc. Without consent no git dependency at all (npm
    // would build one with its own install, scripts included) and no `node-options` of the .npmrc in any node child.
    const npmGit = tool === "npm" ? ["--git=" + ((await findCommand("git", path))?.[0] ?? "git"), ...(scripts ? [] : ["--allow-git=none", "--node-options="])] : [];
    if (signal.aborted) return aborted();
    const install = await step(tool === "pnpm" ? [...command, "install", "--frozen-lockfile", ...flags] : [...command, "ci", ...npmGit, ...flags], "dependencies", tool);
    if (signal.aborted) return aborted();
    if (install.timedOut) return { state: "failed", reason: "timeout", output: install.lines };
    if (install.exitCode !== 0) return { state: "failed", reason: "install-failed", output: install.lines };
    const cli = join(location, "node_modules", "@playwright", "test", "cli.js");
    if (!(await isFile(cli))) return { state: "installed", scripts };
    // The repository's own Playwright program runs only with the user's consent ("Run install scripts").
    if (!scripts) return { state: "installed", scripts, warning: "browsers-skipped" };
    if (signal.aborted) return aborted();
    const browsers = await step([process.execPath, cli, "install", "chromium"], "browsers", null);
    if (signal.aborted) return aborted();
    if (browsers.timedOut || browsers.exitCode !== 0) return { state: "installed", scripts, warning: "browsers-failed", output: browsers.lines };
    return { state: "installed", scripts };
  };

  let end: End;
  try {
    end = await steps();
  } catch {
    end = signal.aborted ? aborted() : { state: "failed", reason: "setup-failed" };
  }
  await groupsGone(pids);
  transaction(db, () => {
    writeRepositorySetup(db, repositoryId, end);
    auditSetup(db, repositoryId, end.reason ?? end.warning ?? end.state, { trigger: input.trigger, scripts });
  });
  progress(null);
  return end.state;
}

/** Whether `from..to` changed a lockfile at the root. A diff that fails or is cut off counts as changed (as hosted): never skipped by mistake. */
export async function lockfileChanged(git: string[], cwd: string, env: Record<string, string>, from: string, to: string, signal: AbortSignal): Promise<boolean> {
  const ran = await run([...git, ...HARDENING, "diff", "--name-only", "--no-ext-diff", "--no-textconv", from, to, "--", ...LOCKFILES], { cwd, env, timeoutMs: LS_REMOTE_TIMEOUT_MS, signal });
  return signal.aborted || ran.exitCode !== 0 || ran.stdout.some((line) => LOCKFILES.includes(line.trim()));
}

/**
 * An update stand-in (tests) that says nothing about the lockfile: the git on PATH compares the two commits, with no ssh.
 * The real update compares them itself, before it records its outcome (localUpdateJob).
 */
export async function movedLockfile(db: Db, repositoryId: string, moved: { from: string; to: string }, signal: AbortSignal): Promise<boolean> {
  const git = await findCommand("git");
  if (!git) return true;
  const { location } = getRepository(db, repositoryId);
  return lockfileChanged(git, location, gitEnvironment({ withSshCommand: false, ceiling: dirname(location) }), moved.from, moved.to, signal);
}

const withSetup = (c: ApiContext, repositoryId: string) => {
  const repository = getRepository(c.db, repositoryId);
  return localShape(c, repository.projectId, [repository])[0]!;
};

/** POST repositories/:id/setup: `{}` or `{ "scripts": true }` (after the confirm dialog). */
export const startSetup = localOnly(async (c, [id], request) => {
  const input = await readJson(request);
  const unknown = Object.keys(input).find((key) => key !== "scripts");
  if (unknown !== undefined) throw new InputError(unknown.slice(0, 100), "unknown-field");
  if (input.scripts !== undefined && typeof input.scripts !== "boolean") throw new InputError("scripts", "invalid");
  const repository = getRepository(c.db, id!);
  if (!isAbsolute(repository.location)) throw new HttpError(400, "not-local");
  // No await from here to the queue: of two presses, exactly one starts.
  if (c.agent.repositoryWriting(repository.id)) throw new HttpError(409, "repository-busy");
  c.runs.startSetup(repository.id, input.scripts === true, "manual");
  return withSetup(c, repository.id);
});

/** POST repositories/:id/setup/cancel: the job ends `cancelled` once its process group is gone. */
export const cancelSetup = localOnly((c, [id]) => {
  getRepository(c.db, id!);
  if (!c.runs.cancelSetup(id!)) throw new HttpError(409, "not-setting-up");
  return withSetup(c, id!);
});

export const getSetupSettings = localOnly((c) => ({ autoSetup: autoSetupEnabled(c.db) }));

export const putSetupSettings = localOnly(async (c, _, request) => {
  const input = await readJson(request);
  if (typeof input.autoSetup !== "boolean") throw new InputError("autoSetup", "invalid");
  setAutoSetup(c.db, input.autoSetup);
  return { autoSetup: autoSetupEnabled(c.db) };
});

/** `GET runs/:id`, local: the setup of the run's suite repository, or null without one. */
export function runRepositorySetup(c: ApiContext, run: Run): SetupView | null {
  try {
    const repositoryId = run.suiteId ? getSuite(c.db, run.suiteId).repositoryId : null;
    if (!repositoryId || !isAbsolute(getRepository(c.db, repositoryId).location)) return null;
    const automatic = autoSetupEnabled(c.db) && getRepositoryClone(c.db, repositoryId) !== null;
    return setupView(getRepositorySetup(c.db, repositoryId), c.runs.setupProgress(repositoryId), automatic);
  } catch {
    // The suite or repository is gone.
    return null;
  }
}
