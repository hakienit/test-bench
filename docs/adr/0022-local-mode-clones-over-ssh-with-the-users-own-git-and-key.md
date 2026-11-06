# 0022: Local mode clones over SSH with the user's own git, configuration and key

Status: accepted
Ticket: TB-042 (TB-043 builds on it)

## Context
Local mode has never run git for a repository: the tester clones by hand and types the folder path. TB-042 lets the
desktop app and `pnpm start` clone a GitLab project over SSH into `<parent>/<repository name>`, with the user's own key
and agent, and never ask for, see, pass on or store a credential. TB-043 then fast-forwards the clone at app start
and before each run. The hosted clone (ADR 0007) does not carry over: it needs the `runner` service, `/data/repos`,
`--git-hosts` and a sealed token, and its update rewrites the checkout (`read-tree --reset`), which TB-043 forbids.
Four constraints shape this decision:
- The server process keeps only PATH, HOME and TMPDIR (plus the Windows system folders), so the agent socket
  (`SSH_AUTH_SOCK`) never reaches it, and every child (suites, AI agents) starts from the same safe set
  ([architecture, Security model](../architecture.md#7-security-model)).
- An app started from the Dock or Start menu may have a smaller PATH, and no agent socket, than the user's terminal.
- The dashboard window has no preload and no bridge (ADR 0016), and the browser cannot hand a page the absolute path of
  a folder.
- A repository and the user's global configuration can name commands: hooks, fsmonitor, LFS and other filters,
  submodule transports. SSH and git prompts would hang a job that nobody can answer.

## Decision
- **Who runs git.** The local server runs the system `git` found on its PATH, without a shell, with stdin closed and in
  its own process group. The calls are `git config --get core.sshCommand`, `git ls-remote`, `git clone`,
  `git rev-parse` (TB-043 adds `fetch`, `status`, `merge --ff-only`), plus `git --version` and `ssh -V` for the
  setup check. It never runs `push`, `ssh-add`, `ssh-keygen`, `glab` or a credential helper. The routes exist in
  local mode only; a hosted instance answers 404.
- **Configuration.** git reads the user's system and global configuration and `~/.ssh/config` as in a terminal. Every
  call also turns off what would run other commands, on the command line only:
  `-c core.hooksPath=<null device> -c core.fsmonitor=false -c protocol.allow=never -c protocol.ssh.allow=always
  -c submodule.recurse=false -c filter.lfs.smudge= -c filter.lfs.process= -c filter.lfs.required=false
  -c credential.helper=`. The clone also passes `--no-recurse-submodules`. Nothing is written to `.git/config`
  beyond what `git clone` writes itself.
- **No prompt.** The child environment is the safe set plus `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`,
  `GIT_SSH_COMMAND=<the user's core.sshCommand, or ssh> -o BatchMode=yes` and, when known, `SSH_AUTH_SOCK`. With
  `BatchMode` ssh fails instead of asking for a passphrase or a host key, so a missing key or an untrusted host ends
  the job `failed`; Test Bench never edits `known_hosts` or turns host-key checking off.
- **Agent socket.** It reaches the server as an argument, `--ssh-auth-sock <path>`, like other configuration. The
  desktop shell takes it from the user's login shell (the same call that already reads PATH), else from its own
  environment; `test-bench start` passes its own. The server keeps it out of `process.env` and gives it only to the
  git children of a clone (TB-043: of an update). Suites and AI agents never get it.
- **Read first, then write.** `ls-remote` checks access, the host key and the branch before anything is created.
  Only then the job creates the target folder (or checks again that the existing one is empty), records in the row
  what a failure must undo, and runs `git clone` into it. A failure or cancel removes what the clone wrote (the folder
  when the job created it, else only its contents; links are removed, never followed); a server that stopped
  mid-clone marks the row `failed: interrupted` and cleans at its next start. A row that never reached the write step
  cleans nothing, so a folder someone else filled in the meantime is never touched.
- **Folder picker.** The page asks the server (`POST /api/v1/folder-picker`); the server asks the shell over the
  existing IPC channel (`pick-folder` / `picked-folder`); the shell opens the native dialog on the dashboard window
  and answers with an absolute path or nothing. The page gets only a path the user could have typed. Without the
  shell (`pnpm start`) there is no picker and the user types the path.
- **State.** Migration 12 adds the local-only table `repository_clones` (address as typed, branch, state, reason,
  what a failed clone must clean, checked-out branch, commit, `updated_at`). Like `repository_git`, `state`
  has no CHECK, so TB-043 adds its update states without a migration. No credential column exists.

## Consequences
- Easier: a tester clones from the dashboard with the key that already works in a terminal; TB-043 reuses the same
  git runner, environment, error reasons and table.
- Harder: Test Bench's local behaviour now depends on the installed git and ssh and on the user's configuration.
  Error reasons come from parsing `LC_ALL=C` output of git, OpenSSH and GitLab, which can change wording between
  versions. A filter driver from the user's own configuration other than LFS may still run, and so can a
  `ProxyCommand` from `~/.ssh/config`: both are the user's own settings, run as in a terminal.
- Security: the server's environment stays credential-free; the agent socket is a path, not a secret, and only the
  clone and update children receive it. No key, passphrase or token passes through Test Bench, so none can reach
  the vault, the database, a response, the audit log or the server log. The new routes write to a path the user
  chose, so they never exist on a hosted instance. Removal after a failure is limited to the recorded target folder
  and refuses a target that is a link or not a folder.
- Local mode: projects with hand-made folders are unchanged and start no git process. Hosted mode: unchanged; the
  table stays empty and the routes answer 404.
- Migration 12 only creates a table; no row is rewritten. Rollback: an older version refuses a newer database
  (`database-newer-than-app`), so restore `backups/bench.db.v11-*.bak` or keep the table unused; clones on disk
  stay ordinary git checkouts.

## Amendment: the fast-forward update (TB-043)
Adds detail within the decision above; nothing in it changes.
- **When.** At server start (local mode) for every clone that ended with a commit, and in a run's turn before the
  suite of a cloned repository starts. Local git work of one repository (clone, start-up update, run's update) goes
  through one queue per repository in `RunManager`: one at a time, in arrival order. A run waits for its update, then
  starts on what is on disk whatever the outcome, with the outcome in `runs.code`.
- **What.** In the clone folder, with the clone's environment and the ceiling set to the folder's parent: read the
  branch and commit; stop (`update-skipped`) when the folder is not on the repository's default branch or `git status`
  (`GIT_OPTIONAL_LOCKS=0`, tracked files only) lists a change; `git fetch` from the address stored at clone time (not
  `remote.origin.url`) into `refs/remotes/origin/<branch>` only; `merge-base --is-ancestor` decides fast-forward, ahead
  (nothing to do) or diverged (`update-skipped`); then `git merge --ff-only --no-overwrite-ignore <commit id>`, so an
  untracked or ignored file (such as a tester's `.env`) in the way of an incoming file stops the update
  (`local-changes`) instead of being replaced. Nothing ever resets, rebases, stashes, cleans, checks out or pushes.
  A missing folder is reported, never created.
- **The clone's own config is not trusted.** Suite code runs in the folder and can write `.git/config`, so
  `GIT_ALLOW_PROTOCOL=ssh` overrides any `protocol.<name>.allow` there. A filter driver other than LFS named in that
  config can still run during `status` or the merge: accepted, since that code already runs as the same user.
- **Hardening added to every call:** `-c filter.lfs.clean=` (a status may otherwise run it), `-c merge.autoStash=false`,
  `-c gc.auto=0 -c maintenance.auto=false` (an automatic gc detaches from the process group).
- **Limits.** The fetch is stopped after 2 minutes and counts as a failed update (`timeout`); a cancelled run or a
  stop kills the update until the merge starts. The merge itself is never interrupted by a cancel (only by its own
  5-minute limit), so a checkout is not cut off half-way.

## Amendment (2026-11-06, TB-044): recovery, branch rule, quitting
Narrows and adds detail within the decisions above; the decision itself does not change.
- **Recovery removes less.** At start, an interrupted clone is marked `failed: interrupted` as before, but the folder
  is removed only when the clone job created it (`cleanup` `remove-folder`) and it is still the recorded folder:
  `folderIdentity` is `dev:ino:birthtimeNs`, and all three must match (an inode alone can be re-used by a new folder).
  A folder the user chose (`empty-folder`), an older two-part identity and a birthtime of 0 (a file system that keeps
  none) are left alone, contents included. A failure or cancel during a running job keeps the earlier rule
  (`empty-folder` removes its entries), since the job is still the one that wrote them.
- **Hardening added to every call:** `-c merge.verifySignatures=false`, so a `gpg.program` from any configuration is
  never called. A `.git/config` written by the same user can still name a filter driver, `core.sshCommand` or a
  `ProxyCommand`: accepted, the same user's code already runs.
- **Branch rule.** A branch typed for a clone that the repository branch rule refuses is rejected before anything is
  created (`400 invalid-branch`, field `branch`). A remote default branch the rule refuses (clone without a branch)
  ends the clone `failed` with `unsupported-branch`, instead of leaving a default branch of `main` that no update
  would follow.
- **Quitting.** The server's `status` reply to the shell also carries `localGit` (clones and updates in the queues)
  and `merging` (a fast-forward merge is running). The desktop quit dialog lists the local git work with runs and jobs.
  A running merge is not killed after the usual 45 seconds: the shell waits for it up to its 5-minute limit plus 30
  seconds, then stops the server. A reply without the new fields reads as none.
- **AI write jobs.** A job that writes to a repository with a clone, update or job queued or running
  (`runs.repositoryBusy`, local git work included) is refused with `409 repository-busy`, like a run, because its
  worktree is added at once in the repository's folder.

## Alternatives
- Reuse `repository_git` for local clones: it has the state columns and `gitReady`, but `token_version` and
  `token_sealed` are NOT NULL (a fake empty credential per row, or a table rebuild of hosted data), and every hosted
  path (`markGitInterrupted`, `repositoryStates`, the run's update turn) would start seeing local rows.
- Put `SSH_AUTH_SOCK` in the safe environment: one line, but every suite and AI agent could then use the user's keys
  to push to GitLab.
- Override the SSH command with a fixed `ssh -o BatchMode=yes` (or `-c core.sshCommand=...`): simpler, but drops a
  user's own `core.sshCommand` (a specific key, Windows OpenSSH, a vendor agent), so "works in my terminal" would fail
  in Test Bench.
- A preload with a folder-picker bridge on the dashboard window: reverses ADR 0016's no-preload rule for a page served
  over HTTP. `<input webkitdirectory>` gives no absolute path and reads every file of the folder.
- Bundle git, or use a JavaScript git with its own SSH: a new large dependency that would not read the user's
  `~/.ssh/config`, agent or `known_hosts` the way their terminal does.
