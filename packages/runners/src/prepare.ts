// Operator command (docs/adr/0005, C10): prepares a hosted repository or the Playwright browsers in a run-like
// container, so no project code (install scripts, postinstall, playwright install) ever runs in `app`. Run it in
// the runner service: docker compose exec runner node /app/packages/runners/src/prepare.ts <mode> ...
//   repo <name> -- <command> [args...]   runs the command in /data/repos/<name> (created when missing)
//   browsers <name> [browser...]         installs that repository's Playwright browsers into /data/ms-playwright/<name>
import { join } from "node:path";
import { resolveTool } from "./execute.ts";
import {
  checkRepository,
  type Host,
  inspectHost,
  LauncherError,
  launcherOptions,
  type LauncherOptions,
  RUN_ENV,
  REPOSITORY_NAME,
  removeContainer,
  runInContainer,
  runTemplate,
  volumeMount,
} from "./launcher.ts";

/** Runs one fixed command in the template; output goes to this terminal. Returns its exit code. */
async function inContainer(options: LauncherOptions, host: Host, input: Omit<Parameters<typeof runTemplate>[1], "labels">): Promise<number> {
  const config = runTemplate(host, { ...input, labels: { "test-bench.run-of": host.project, "test-bench.prepare": "1" } });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop).once("SIGTERM", stop);
  let id: string | null = null;
  try {
    const sink = (stream: "stdout" | "stderr", text: string) => {
      const out = stream === "stdout" ? process.stdout : process.stderr;
      return out.write(text) ? undefined : new Promise<void>((done) => out.once("drain", done));
    };
    const outcome = await runInContainer(options, config, `${host.project}-prepare-${Date.now()}`, sink, controller.signal, (started) => (id = started)).catch(
      (error) => {
        id = (error as { id?: string }).id ?? id;
        throw error;
      },
    );
    id = outcome.id;
    if (outcome.result === "confinement-failed") throw new LauncherError(500, "confinement-failed");
    return outcome.result === "aborted" ? 130 : outcome.result;
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    if (id) await removeContainer(options.docker, id);
  }
}

/** Creates a folder of the data volume as uid 1000 with a fixed command; nothing of a project runs here. */
async function ensureFolder(options: LauncherOptions, host: Host, path: string) {
  const code = await inContainer(options, host, {
    mounts: [volumeMount(host, host.volumeRoot, false)],
    cmd: ["-", host.volumeRoot, "/usr/bin/mkdir", "-p", "--", path],
  });
  if (code !== 0) throw new LauncherError(500, "mkdir-failed");
}

export async function prepare(args: string[]): Promise<number> {
  const split = args.indexOf("--");
  const { positionals, options } = launcherOptions(split === -1 ? args : args.slice(0, split));
  const [mode, name, ...browsers] = positionals;
  const command = split === -1 ? [] : args.slice(split + 1);
  if (!name || (mode === "repo" ? !command.length || browsers.length : mode !== "browsers" || split !== -1)) {
    process.stderr.write("Usage: prepare.ts repo <name> -- <command> [args...] | prepare.ts browsers <name> [browser...]\n");
    return 2;
  }
  // Before anything is created: `a/b` or `../x` must never reach mkdir.
  if (!REPOSITORY_NAME.test(name)) throw new LauncherError(400, "repository-not-allowed");
  const host = await inspectHost(options);
  const repository = join(host.volumeRoot, "repos", name);
  if (mode === "repo") {
    await checkRepository(host, repository).catch(() => ensureFolder(options, host, repository));
    await checkRepository(host, repository);
    return inContainer(options, host, { mounts: [volumeMount(host, repository, false)], cmd: ["-", repository, ...command] });
  }
  await checkRepository(host, repository);
  const tool = resolveTool("playwright", repository);
  if (!tool?.startsWith(repository + "/")) throw new LauncherError(400, "tool-not-installed");
  // One folder per repository, so no project can change the browsers another project's runs start; runs mount
  // their own folder read-only at the shared path (launcher.ts), which suites name in PLAYWRIGHT_BROWSERS_PATH.
  const shared = join(host.volumeRoot, "ms-playwright");
  const own = join(shared, name);
  await ensureFolder(options, host, own);
  return inContainer(options, host, {
    mounts: [volumeMount(host, repository, true), volumeMount(host, own, false, shared)],
    env: [...RUN_ENV, "PLAYWRIGHT_BROWSERS_PATH=" + shared],
    cmd: ["-", repository, process.execPath, tool, "install", ...(browsers.length ? browsers : ["chromium"])],
  });
}

if (import.meta.main) {
  process.exitCode = await prepare(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`prepare: ${error instanceof LauncherError ? error.message : "runner-unavailable"}\n`);
    return 1;
  });
}
