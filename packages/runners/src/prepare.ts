// Operator command (docs/adr/0005, C10): prepares a hosted repository or the Playwright browsers in a run-like
// container, so no project code (install scripts, postinstall, playwright install) ever runs in `app`. Run it in
// the runner service: docker compose exec runner node /app/packages/runners/src/prepare.ts <mode> ...
//   repo <name> -- <command> [args...]   runs the command in /data/repos/<name> (created when missing)
//   browsers <name> [browser...]         installs that repository's Playwright browsers into /data/ms-playwright/<name>
import { join } from "node:path";
import {
  checkRepository,
  ensureFolder,
  inspectHost,
  installBrowsers,
  LauncherError,
  launcherOptions,
  REPOSITORY_NAME,
  step,
  type StepResult,
  type Steps,
  volumeMount,
} from "./launcher.ts";

/** A step's exit code; output went to this terminal. */
function exitCode(result: StepResult): number {
  if (result === "confinement-failed" || result === "out-of-memory") throw new LauncherError(500, result);
  return result === "aborted" ? 130 : result;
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
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop).once("SIGTERM", stop);
  const steps: Steps = {
    options,
    host,
    labels: { "test-bench.run-of": host.project, "test-bench.prepare": "1" },
    name: () => `${host.project}-prepare-${Date.now()}`,
    sink: (stream, text) => {
      const out = stream === "stdout" ? process.stdout : process.stderr;
      return out.write(text) ? undefined : new Promise<void>((done) => out.once("drain", done));
    },
    signal: controller.signal,
    // Capped like a repository job; override per command with `exec -e TB_JOB_MEMORY=4g runner ...`.
    memory: options.jobMemory,
  };
  try {
    if (mode === "repo") {
      await checkRepository(host, repository).catch(async () => {
        if (exitCode(await ensureFolder(steps, "mkdir", repository)) !== 0) throw new LauncherError(500, "mkdir-failed");
      });
      await checkRepository(host, repository);
      return exitCode(await step(steps, "repo", { mounts: [volumeMount(host, repository, false)], cmd: ["-", repository, ...command] }));
    }
    await checkRepository(host, repository);
    return exitCode(await installBrowsers(steps, repository, browsers.length ? browsers : ["chromium"]));
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
}

if (import.meta.main) {
  process.exitCode = await prepare(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`prepare: ${error instanceof LauncherError ? error.message : "runner-unavailable"}\n`);
    return 1;
  });
}
