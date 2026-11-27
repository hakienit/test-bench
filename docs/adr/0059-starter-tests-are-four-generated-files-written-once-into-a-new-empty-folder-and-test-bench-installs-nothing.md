# 0059: Starter tests are four generated files written once into a new empty folder, and Test Bench installs nothing

Status: accepted
Ticket: TB-074

## Context
A site owner with no test code has nothing to run: a suite starts only the project's own installed tool
(`resolveTool`, `tool-not-installed` otherwise). TB-074 asks Test Bench to write a Playwright smoke test and a
Lighthouse CI config for an environment's base URL, add the repository and two suites, and show the one install
command. This is the first time the server writes source files that a person later runs, with a value (the stored
base URL) inside them. Writing into folders is today limited to the local GitLab clone (ADR 0022), which already
has the folder rules this needs: local only, absent or empty real folder, not in the data directory, not a folder
another repository uses, created folders undone on failure.

## Decision
- **Local mode only.** `POST environments/:id/starter-tests` sits behind `localOnly`: a hosted instance answers 404
  before the body, the disk or the database is touched; its `access.ts` rule is `"user"`, like the clone routes.
- **Generator.** A pure function `starterFiles(baseUrl)` in `packages/runners/src/starter.ts` returns exactly
  `package.json`, `playwright.config.ts`, `tests/smoke.spec.ts` and `lighthouserc.js`. It lives beside
  `executeRun` because the files are the runner's input contract (tool packages, `TEST_BENCH_BASE_URL`,
  `.lighthouseci/manifest.json`, result titles); a change to one breaks a test in the same package. It reads no
  disk and no network and re-validates the URL with core's `httpUrl` (`invalid-url`, `credentials-in-url`).
- **The URL in code.** It appears only as one `JSON.stringify` string literal assigned to a constant, never in a
  comment, template literal or the spec file. The spec uses Playwright's `baseURL` fixture; both configs prefer
  `TEST_BENCH_BASE_URL` (set by every run to the run's environment) and fall back to the constant.
- **Tools.** Exact versions, no ranges: `@playwright/test` as the repository uses (1.63.0) and one pinned
  `@lhci/cli`, both in one constant, bumped through the `dependency-update` skill. Playwright drives the installed
  Google Chrome (`channel: "chrome"`), so `npm install` is the only command. The tests only open pages. Lighthouse
  runs once, uploads to `filesystem` in `.lighthouseci`, has no assertions and no start command.
- **Folder rules.** The folder is absent with a writable parent, or an empty real folder; never a link, inside or
  around another repository's folder, below a `.git`, or in the data directory. Checks run before any write; a
  per-process set of folders in progress, a non-recursive `mkdir` and exclusive (`wx`) file writes make one of two
  concurrent requests win.
- **Write, then record.** Files are written first; the repository, both suites and the audit row
  `starter-tests.create` are inserted afterwards in one transaction. A failure removes only the files it wrote
  (one by one) and folders it created (non-recursive `rmdir`), so nothing of the person's is ever deleted, and no
  row (the audit log is append-only) needs undoing.
- **Nothing runs.** The action starts no process and makes no request. Install and all later edits are the person's;
  Test Bench never regenerates or updates the files.

## Consequences
- No migration: repository and suite rows have every field needed. Rollback is removing the route; written folders
  and rows stay as ordinary repositories and suites the person may delete.
- Local mode gains one action; everything else is unchanged. Hosted mode is unchanged (404).
- Security: the server writes executable code that the person later runs with their rights. The exposure is bounded
  by the URL escaping rule, the fixed templates, the folder rules and the absence of any process or request.
  Reviewers check the escaping and the path checks (symlinks, case folding, ancestors with `.git`).
- Third-party scripts on a live site may fail "page has no console errors"; the person edits the file.
- Watch: the pinned `@lhci/cli` must not apply default assertions in `autorun` without an `assert` key; if it does,
  this ADR is superseded with the smallest config that turns them off.

## Alternatives
- Generator in `packages/core`: core holds the validation, but no tool file format; the runner contract would then
  live in two packages.
- Run `npm install` (or `npx playwright install`) for the person: one fewer step, but Test Bench would spawn package
  scripts from the network, the one thing local mode never does on its own.
- Write into an existing repository: fits teams with code, but risks overwriting their files and changes their
  history; refused, a new folder is cheap.
- Records first, then files: simpler race handling through `folderInUse`, but a failed write would leave rows and
  audit lines that cannot be deleted.
