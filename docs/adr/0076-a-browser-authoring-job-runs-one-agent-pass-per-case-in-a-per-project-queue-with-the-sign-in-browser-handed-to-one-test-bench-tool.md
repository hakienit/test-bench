# 0076: A browser authoring job runs one agent pass per case in a per-project queue, with the sign-in browser handed to one Test Bench tool

Status: accepted
Ticket: TB-054b

## Context

- [ADR 0075](0075-a-write-agent-without-a-command-tool-is-held-by-the-agent-clis-file-limits-and-drives-the-browser-only-through-one-test-bench-tool.md)
  decides the commandless provider `claude-restricted-browser`, its argv, the start check, the tool listener and probe
  revision 3. It leaves the job itself open: queue, passes, where the browser comes from, how a change of environment is
  seen, and which job log lines exist.
- [ADR 0074](0074-an-environment-test-account-is-a-sign-in-recipe-naming-two-of-its-secrets-and-test-bench-signs-in-with-playwright-core-over-a-pipe.md)
  ships the sign-in browser: run folder `<data>/sign-in/<token>/`, per-hop gate, allowlist proxy, WebRTC switch, start
  sweep. Its void trigger clears `confirmed_at` when an environment's base URL, allowed origins or production mark
  change, and the row goes with the environment.
- Some parts of ADR 0075 cannot be built as written against the code at `0981aa4`:
  - At start `main.ts` deletes every variable outside `safeEnvironment`. The desktop shell passes only `PATH`, `HOME`
    and `TMPDIR`. So `USER` and `ANTHROPIC_BASE_URL` never reach `process.env`.
  - The E0 run shows that a scratch `HOME` or `CLAUDE_CONFIG_DIR` logs the CLI out, because the login lives in the macOS
    keychain. A user-level hook and plugin control would have to write the user's own `~/.claude`.
  - `providers.ts` compared the probe revision with strict equality. Raising it for everyone would unverify
    `claude-sandbox`, `claude-restricted` and `codex-sandbox`, whose probe steps do not change.
  - A screenshot cannot pass the text redactor of `packages/runners/src/redact.ts`.
- Spec TB-054: one authoring job per project, others queued (question 6, placement left to the architect); at most 10
  cases; the job log lists case started and written in order; Claude only.

## Decision

1. **Queue.** A start that passes every gate creates the job as `running` when its project has no authoring job running
   and the instance is under `MAX_ACTIVE` (2). Otherwise it is created `queued`.
   - The queue sits under the instance cap. A queued job starts when both its project and an instance slot are free,
     oldest first, checked each time any job leaves the active set.
   - `queued` is a new value of the existing `agent_jobs.status` text column. There is no migration.
   - A queued job holds no browser, worktree or listener. Cancel ends it `cancelled`. A restart ends it `failed` with
     `server-restarted`.
   - At most 10 queued jobs per instance; the eleventh answers `queue-full`.
   - Other job kinds keep today's `agent-busy` refusal. `author-cases` skips it.
   - **At its turn, a queued job checks its start gates again** before anything starts:
     - the AI switch and the code-jobs switch;
     - the provider, chosen again at the turn: it must still be verified, and tool isolation must still be allowed;
     - the budget against the current project ceiling;
     - `repository-busy`;
     - the environment and its test account.
     A failure ends the job `failed` with that gate's code.
2. **One CLI pass per case.** The job runs one agent pass per case, in the order given, with the job's remaining budget.
   - Test Bench writes `case-started` before each pass and `case-written` after it, so the order is observed, not reported
     by the model.
   - Each pass writes one `pass-cost` line with its dollars and tokens.
   - A rework (request changes) is one pass over all the job's cases with the reviewer's note, in a fresh browser.
3. **Browser.** The agent's browser is phase two of the sign-in: Test Bench signs in, saves the state and opens a fresh
   browser from it. That browser stays open for the job, behind the tool, instead of being closed.
   - One launch function in `sign-in.ts` serves the check and the job. Arguments and the Preferences file cannot drift
     apart.
   - The run folder stays under `<data>/sign-in/`, so the existing start sweep also ends a job browser that a crash left.
   - The `blocked` latch starts again with each `navigate` the agent asks for. Typing and clicking still need the page on
     a listed origin with no block since that navigate.
   - After a blocked navigation the error page interrupts the next `goto`. When `goto` fails that way, the tool waits up
     to 2 s for the page to land on the requested URL, else tries once more; the latch is not reset in between.
   - Block lines carry no path or query: proxy lines carry `host:port`, route and fetch lines the URL origin. The
     browser's own background traffic hits the proxy every few seconds, so proxy lines are kept to one per `host:port`,
     with a closing line carrying the `count` when the browser ends.
   - The profile's Preferences also turn off network prediction (no prefetch or preconnect).
4. **Environment change.** The job reads the test-account row before each tool call and every 2 seconds. A null
   `confirmed_at`, or a missing row, ends the job `environment-changed`. This reuses the ADR 0074 trigger.
5. **Departures from ADR 0075.**
   - Environment: `USER` comes from `os.userInfo().username`, with `DISABLE_AUTOUPDATER=1`, for the browser candidate
     only. On macOS the CLI is signed in with it and answers "Not logged in" without it (measured with the real CLI).
     `ANTHROPIC_BASE_URL` is not passed, because nothing can set it today. A gateway, if ever needed, comes as a server
     argument.
   - The tool has no `screenshot` action. `snapshot` is the only read of the page, and it passes the redactor.
   - The positive control (decision 4 of 0075) uses a hook in a probe-owned project settings file and a plugin loaded
     with `--plugin-dir`, in a run without `--restricted`. It proves that the start check sees a hook event and a plugin
     that is not built in. Test Bench never writes the user's configuration. User-level hooks are covered only at run
     time by the start check, which locks the tool and ends the run when it sees one; it detects such a hook and cannot
     stop it.
   - `PROBE_REVISION` becomes 3, and each candidate names the lowest revision it accepts. The browser candidate needs 3;
     the others keep accepting 2 and 3. No existing verification is lost.
   - Only the app can run probe revision 3 for the browser candidate, because only the app has the browser and the tool.
     The CLI's `doctor --verify` for it prints that the provider is verified in the app, leaves the record unchanged
     and exits 1, so a CLI run never unverifies what the app verified.
   - The hard keys `blockReadsOutsideWorkingDirectories` and `blockWritesOutsideWorkingDirectories` are not added to
     `--settings`. Under `--restricted` their effect cannot be observed (E0), so no probe can show that they work.
     Revisit them if `--restricted` is ever dropped.
   - The tool's config file (`mcp.json`, 0600) is written by the caller into a folder of its own under the scratch root,
     instead of by `runAgent`. The probe needs its path in the prompt to show that the agent cannot read the token.

## Consequences

- **Local mode.** Nothing changes for today's jobs. On macOS a verified browser candidate adds the authoring job. On
  Linux and Windows the candidate is not listed, and the job answers `no-write-provider`.
- **Built in two steps.** The first step (054b-1) ships the candidate, the tool, the agent browser, the start check and
  probe revision 3: a person can verify the candidate in the app. The second step (054b-2) builds decisions 1, 2 and 4:
  the `author-cases` job, its queue, its passes, the environment guard and the job's screens (amendment below).
- **Evidence for the first step** (macOS, one model, the real HOME). Probe revision 3, positive control included,
  passed twice on each of CLI 2.1.336 and 2.1.337. The browser-leak run through the real CLI, one run on each version
  with Chrome 158, gave 0 connections and 0 packets off the list on every channel, WebTransport and DNS prefetch
  included, against a control that reached each channel except preconnect (blind there). Linux, Windows, Edge and other
  Chrome versions are not run.
- **Hosted mode.** The job answers `code-jobs-off`; no browser starts. `GET projects/:id/authoring-environments`
  answers 404 after its `ai.use` rule.
- **Easier.** Case order, per-pass cost and the budget across passes are observed facts. Crash cleanup needs no new
  sweep.
- **Harder.** Each case pays the CLI start and repository reading again. A cancelled pass loses its own cost, because
  the CLI reports cost only at the end of a pass; earlier passes are kept.
- **Security.**
  - A user's own CLI hooks would run before the start check ends the job. The agent cannot write them: `--restricted`
    confines writes to the worktree.
  - The agent receives no password, no storage state and no image of the page.
  - The listener refuses tool calls until the start check passes.
  - The browser's own background traffic appears as blocked proxy lines in the log; it is noise, not an agent action.
  - A hard kill during a probe can leave its canary files in the home and data folders (random values only); the
    scratch-root one is swept at start.
- **Migration and rollback.** There is no schema change. Rollback is a revert of the code. A queued row left by newer
  code reads as an unknown status in older code; a restart of the newer code fails it first.

## Alternatives

- **One pass for all cases.** It is cheaper, but `case-started` and `case-written` would rest on the model's word.
- **Queue beside the cap** (a browser slot per project, whatever the instance runs). Three agents could then run at
  once, and the instance limit of 2 would no longer hold.
- **Refuse `agent-busy` instead of queueing.** The spec asks for a queue (criterion 62).
- **A second sweep and folder for job browsers.** This duplicates the ADR 0074 sweep for no gain.
- **Raise `PROBE_REVISION` for every provider.** Every macOS and Linux user would have to re-verify, and pay for it,
  with no new step for their providers.
- **Keep `screenshot`, unredacted.** Page pixels could carry a secret to the provider.

## Amendment (2026-12-08, TB-054b-2): as built
The code is accepted as built. These points change or add to the Decision above
([architecture](../architecture.md), section 5 "AI jobs"):
- **Decision 1, the environment re-check.** A queued job's turn checks the switches, the provider, the budget and
  `repository-busy` before anything is made. The environment and its test account are checked again in
  `authorPasses`, at the start of the run: after the worktree exists and `agent-started` is written, before the
  browser opens and before any agent starts. A failure ends the job `failed` with `environment-changed` (E or its
  account gone or unconfirmed), `production-blocked-for-ai` or `secret-missing`. Reject removes the worktree it leaves.
  A start is also created `queued` when its project already has a queued authoring job, so a project's jobs keep their
  order.
- **Decision 3, block lines in the job log.** The job log stores every blocked origin as `host:port`, whatever the
  layer. Route and fetch lines are de-duplicated too, one per layer, origin and hop kind, with a closing line that
  carries the `count` when the browser ends, as for proxy lines. The block line the browser emits is unchanged.
- **Job log cap and CLI denials.** These narrow ADR 0075 decision 3; see its amendment.

## Amendment (2026-12-08, TB-054a-4): `USER` for every Claude provider child
Decision 5 gives `USER` "for the browser candidate only". This is widened: `USER`, from `os.userInfo().username`, goes
to every Claude provider child on macOS and Linux, because the CLI cannot find its sign-in without it. Codex children
and Windows are unchanged. `DISABLE_AUTOUPDATER=1` stays with the browser candidate. `safeEnvironment` is unchanged,
and no `ANTHROPIC_*` variable, API key or token is ever passed. The Decision text above is kept as written
([architecture](../architecture.md), section 5 "AI jobs").
