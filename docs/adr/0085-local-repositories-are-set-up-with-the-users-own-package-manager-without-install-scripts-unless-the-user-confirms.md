# 0085: Local repositories are set up with the user's own package manager, without install scripts unless the user confirms

Status: accepted
Ticket: TB-095

## Context
A suite run in local mode ends `tool-not-installed` when the repository has no `node_modules`, and local mode installs
nothing after a clone or an update ([architecture](../architecture.md), "Repository from GitLab (local)"). A hosted
instance already installs after a clone and after an update that changes a lockfile, but inside a locked-down job
container ([ADR 0008](0008-hosted-repository-update-syncs-from-the-last-good-commit-inside-the-run-turn.md) and the launcher). Local mode has no
container: an install runs as the user, with their HOME, keys and other projects in reach. Dependency lifecycle
scripts are third-party code; an automatic install after a clone or a fast-forward would run them before the user
pressed anything. This repository's own CI and image builds already install with `--ignore-scripts`.

## Decision
- **What "set up" is.** At the repository root only: `pnpm-lock.yaml` selects pnpm, else `package-lock.json` selects npm;
  both present, pnpm. No lockfile, or only `yarn.lock`/`bun.lock`/`bun.lockb`: state `manual`, no process. `pnpm` comes
  from the PATH, else `corepack pnpm`; `npm` from the PATH. The tool lookup and the child's PATH keep only absolute
  entries, so no folder named relative to the repository supplies a program.
- **Without the user's consent** (every automatic setup and every plain **Set up**):
  - pnpm: `install --frozen-lockfile --ignore-scripts --ignore-pnpmfile` (no `.pnpmfile.cjs` is loaded);
  - npm: `ci --git=<absolute git> --allow-git=none --node-options= --ignore-scripts`. npm otherwise takes `git=` and
    `node-options=` from the repository's `.npmrc`, and both run code.
- **With consent.** Only `POST repositories/:id/setup` with `scripts: true`, sent after a confirm dialog that names the
  risk: pnpm `install --frozen-lockfile`, npm `ci --git=<absolute git>`. The consent applies to that one setup and is not
  stored; the next automatic setup is without scripts again. The consent covers the dependencies' install scripts, the
  repository's own root lifecycle scripts, its pnpmfile and config plugins, `.npmrc` `node-options` and `script-shell`,
  and the Playwright browser installer; the confirm dialog says so.
- **Playwright chromium only with consent.** After a successful install with `scripts: true`, when
  `<root>/node_modules/@playwright/test/cli.js` exists, `install chromium` runs with the server's Node into Playwright's
  default per-user cache; a failure is the warning `browsers-failed`. Without consent the step does not run and the
  setup ends `installed` with the warning `browsers-skipped`. Lockfile and realpath checks cannot prove that file is the
  published installer and not the repository's own program: a `node_modules` tree committed to the repository survives a
  frozen install.
- **Where it runs.** One more entry kind (`setup`) in the existing per-repository local queue ([ADR 0022](0022-local-mode-clones-over-ssh-with-the-users-own-git-and-key.md),
  TB-043): it makes the repository busy, counts as local git work for the quit dialog, is cancelled by abort and killed
  as a process group, with a 10-minute limit per process. An automatic setup runs inside the entry that triggered it (the
  clone, or the update that fast-forwarded across a lockfile change), so no other work slips in between.
- **When automatically.** Only for a clone Test Bench made, right after it ends `cloned`, and after an update whose
  fast-forward changed a root lockfile (`git diff --name-only <old> <new>`); only while the meta switch
  `repositories.autoSetup` is not `"false"` (default on). A typed folder, or a clone from before this change, is set up by
  the button only. A failed setup does not run again by itself.
- **Update order.** Merge, read the new commit, compute the lockfile diff while the row is still `updating`, then write
  `setting-up` and install. A cancel after HEAD moved ends the setup row `cancelled` (or `failed`), so it cannot stay
  `installed` for code whose lockfile changed. With the switch off, an update that moves HEAD across a lockfile change
  removes the existing setup row, so the state reads `none` and not a stale `installed`.
- **Child process.** No shell, stdin closed, own process group, working directory the repository root, environment
  `safeEnvironment()` (PATH reduced to absolute entries) plus exactly six fixed variables: `CI=true`,
  `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, `COREPACK_ENV_FILE=0` (a repository `.corepack.env` could set download URLs, the
  registry and integrity keys), `NO_COLOR=1`, `npm_config_update_notifier=false`,
  `npm_config_manage_package_manager_versions=false` (the installed pnpm does not hand off to the version the repository's
  `packageManager` names). No agent socket, project secret or Test Bench variable.
- **State.** A new table `repository_setups`, one row per repository (no row is `none`), local mode only; output kept only
  for a failure or a warning: the last 50 lines, 500 characters each, with the project's secrets and npm credential
  forms replaced by `[redacted]`. A setup cut off by a stop ends `failed: interrupted` at the next start, and does not run
  again by itself.
- **`npm ci` removes `node_modules` first.** Accepted. Test Bench leaves `node_modules` to the package manager and does not
  move or copy it; after a lockfile change the old folder no longer matches the code anyway. The state is written
  `setting-up` before the process starts, so a stale `installed` does not survive a failed, cancelled or interrupted
  install, and the run page says which reason and to press **Set up** again.

## Consequences
- Local mode: the first run after a clone finds its tool without a terminal, for projects whose test tool needs no
  native build script. One that does, or a Playwright suite that needs chromium in the cache, needs **Run install
  scripts** once. Hosted mode: unchanged; the new routes answer 404 and the table stays empty.
- Residual risks. Corepack still downloads and runs the pnpm version the repository's `packageManager` pins. The
  repository's `.npmrc` or `pnpm-workspace.yaml` chooses the registry. A `pnpm` found on PATH can be a corepack shim
  (Homebrew's is); then the pnpm version the repository pins runs, even though pnpm was found, and an old version may
  treat `--ignore-scripts` differently. An older npm ignores `--allow-git` with a warning,
  and how it handles `--node-options` is untested. HOME stays, so `~/.npmrc` tokens reach that registry; output redaction
  covers their forms. The installed packages' own code runs later anyway, when a run executes the test tool: the consent
  covers install scripts only. Not reviewed: Windows, pnpm older than 12, and the npmrc keys `prefix`, `globalconfig` and
  `userconfig`.
- A hard kill of the server (not a stop) leaves the detached install alive; the next start only marks it interrupted.
- Migration: one new numbered migration creating `repository_setups`; existing rows untouched. Rollback: turn the switch
  off; an older build ignores the table.

## Alternatives
- Run the project's own install as is (hosted parity, one step): rejected by the PM; unreviewed third-party code with
  the user's rights, started by a clone or an upstream push.
- Never install, only show a better message: leaves the terminal step the ticket removes.
- Run Playwright's installer without consent when the lockfile names it from a registry with an integrity hash: rejected,
  a committed `node_modules` tree can still put the repository's own `cli.js` in its place.
- Move `node_modules` aside before `npm ci` and put it back on failure: Test Bench would move the user's files, double
  the disk use and still fail on a stop mid-way; rejected for the accept-and-say-so above.
- Store the state on `repository_clones`: typed folders have no clone row but get the button.
