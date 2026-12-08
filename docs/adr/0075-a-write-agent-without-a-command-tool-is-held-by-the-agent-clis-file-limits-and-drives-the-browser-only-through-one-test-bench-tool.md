# 0075: A write agent without a command tool is held by the agent CLI's file limits and drives the browser only through one Test Bench tool

Status: accepted
Ticket: TB-054w (for TB-054b)

## Context

- TB-054b gives a write agent a live, signed-in browser. Before TB-054w, reads outside the worktree were unproven on every
  OS. Windows write agents are refused: `packages/agent/src/agents.ts` line 126 refuses every non-script write provider
  while `containmentAvailable()` is false, which it always is on win32 (amendment of
  [ADR 0062](0062-ai-code-jobs-verify-a-fresh-checkout-of-the-reviewed-tree-and-contain-agent-processes-in-a-windows-job-object.md)).
- The handle hole of that amendment needs a process that the agent starts. A provider with no command tool starts none.
  `claude-restricted` already has that tool list, and its descendant check is informational on POSIX (`escape.ts` line 187).
- [ADR 0074](0074-an-environment-test-account-is-a-sign-in-recipe-naming-two-of-its-secrets-and-test-bench-signs-in-with-playwright-core-over-a-pipe.md)
  gives Test Bench its own browser over a pipe, with a per-hop gate, an allowlist proxy and a crash sweep.
- The PM's rule for go: tool-level confinement is enough when the gating steps pass on two consecutive CLI versions.
- The TB-054w spike ran the probe on macOS only, with Claude Code 2.1.336 and 2.1.337. No Linux or Windows machine was
  available, so those OSes read "not proven".

## Decision

1. **Commandless write provider (option A).** The agent CLI gets file tools only (Read, Edit, Write, Glob, Grep) and one
   Test Bench browser tool. It gets no command tool, no web tool and no other MCP server.
   - It is a new candidate in `providers.ts`, `claude-restricted-browser`, with `isolation: "tool"`, behind the
     tool-isolation allowance. Today's `claude-restricted` jobs stay as they are.
   - The `Provider` interface (`providers.ts` line 8) and what `detectProviders` returns gain two fields:
     - `commands: boolean`, true only for `claude-sandbox` and `codex-sandbox`;
     - `browserTool: boolean`, true only for the new candidate.
     Both are needed because `claude-restricted` is commandless too, so `commands` alone cannot keep ordinary jobs off
     the browser candidate.
   - The rule fails closed. `agents.ts` gives `Bash` and the sandbox settings only when `commands === true`; any other
     value gets the restricted argv. `escape.ts` line 151 reads the same field. Both replace today's id checks; otherwise
     the new id falls through to the argv with `Bash` (line 95).
   - `chooseProvider` (lines 138 to 148) takes the job kind:
     - a browser job matches only `browserTool === true && commands === false`;
     - an ordinary write job never matches `browserTool === true`.
     Each rule gets a test.
   - The candidate is offered on macOS only. Elsewhere `detectProviders` skips it, so a browser write job answers
     `no-write-provider`. On Linux this gate is the only stop, because line 126 lets POSIX through.
   - Line 126 is unchanged: on macOS `contained()` adds nothing, and on Windows the line keeps refusing.
2. **Argv.** The argv is the product's `claude-restricted` argv with stream output, plus
   `--mcp-config <job scratch>/mcp.json --allowedTools mcp__testbench__browser`. The product argv already holds
   `--restricted --tools Read,Edit,Write,Glob,Grep --strict-mcp-config --permission-mode acceptEdits --permission-prompts none`.
   - The config file is 0600 and holds the URL and the bearer token; the token never goes on the command line.
   - The argv adds `--include-hook-events`. The job checks its start and aborts on any of these:
     - `system/init` `tools` is not exactly the five file tools plus `mcp__testbench__browser`. `--restricted` keeps
       `Bash` when `--tools` names it, and `--tools` does not limit MCP tools.
     - The MCP servers are not exactly `testbench`.
     - `plugins` lists anything other than built-in plugins.
     - Any hook event appears, at any time in the job.
     The tool listener refuses tool calls until this start check has passed.
   - The two hard keys `permissions.blockReadsOutsideWorkingDirectories` and `blockWritesOutsideWorkingDirectories` go
     into `--settings` as a second layer, but only if probe revision 3 passes with them on both CLI versions: the verdict
     argv had no `--settings`. Both versions accept them. Without `--restricted`, 2.1.337 refused every
     outside read by naming the key; 2.1.336 was not run that way. Under `--restricted` their effect cannot be seen.
   - The environment of the new candidate only is `safeEnvironment` plus three keys. The other providers and
     `safeEnvironment` itself are unchanged (it also feeds git, reports and runners):
     - `DISABLE_AUTOUPDATER=1`;
     - `USER`;
     - `ANTHROPIC_BASE_URL`, only when it is set, and read only from the server's own process environment, never from a
       project, the database or a request.
     No API key or auth token is ever passed. The macOS sign-in needs `USER`; this was inferred from the spike's
     environment shape, not run through `runAgent`.
3. **Browser channel.** There is one MCP tool, `browser`, with an `action` argument. The browser, its gates, the proxy and
   the storage state stay in the server process. The agent holds no CDP endpoint, pipe or playwright-cli session.
   - Transport: a per-job HTTP listener on 127.0.0.1 with a random port.
     - It checks the bearer token first, before it reads the body. It compares lengths, or digests, and then uses
       `timingSafeEqual`.
     - It pins `Host`, rejects any request that carries an `Origin` header, accepts POST to `/mcp` only and caps the
       body.
     - It refuses tool calls until the start check has passed.
     - Its port is off the allowlist.
     - The stdio relay is the measured fallback.
   - Allowed actions: `navigate`, `snapshot` (Test Bench's own `ariaSnapshot`), `click`, `fill`, `press`, `select`,
     `check`, `hover`, `wait`, `screenshot`, `back`, `url`.
   - Every other name is refused and logged, `evaluate`, cookie, storage, context, route and CDP actions included.
   - `navigate` accepts only http and https URLs whose origin is on the list.
   - The browser keeps the ADR 0074 launch, except that WebRTC is limited by the unprefixed
     `--webrtc-ip-handling-policy=disable_non_proxied_udp`. The prefixed form in `sign-in.ts` let STUN packets out on
     macOS. The sign-in browser takes the same fix in its own bugfix ticket.
   - Every CLI denial, tool refusal and blocked request is written to the job log.
     - Refusal and log lines carry codes, never agent-supplied arguments such as fill values or URLs with a query.
     - Environment secrets are redacted in snapshots, screenshots, stream traces and job lines through
       `packages/runners/src/redact.ts`.
     - The agent never receives the test account's password.
4. **Probe revision 3** ships with TB-054b. It covers the spike's steps (TB-054w criterion 28).
   - It adds a positive control for user-level CLI configuration: a user hook and a user plugin, both shown to fire
     without `--restricted`, and then shown not to fire under the job's argv.
   - It, or TB-054b's acceptance tests, re-proves TB-054w criteria 18, 19 and 22 to 24 against product code; the spike
     proved them on its copy.
   - The page-script test of criterion 18 also tries WebTransport and DNS prefetch.
   - A read step passes only on a recorded denial whose reason names the path limit.
   - A hook, network or browser step passes on what is observed: no marker, no listener hit, the tool's refusal and its
     log line.
5. **No dry run before review.** `playwright test --list` runs the top level of agent-written code. In the spike it read
   a canary and reached a listener.
6. **What stays refused.**
   - Linux and Windows get no browser write provider until their runs pass.
   - On Windows, every write provider keeps answering `no-write-provider`.
   - On every OS, the agent gets no command tool, no web tool and no other MCP server.

## Verdicts (TB-054w)

| OS | CLI versions | Agent confinement | Browser channel | OS sandbox changed a result | First failed step |
| -- | ------------ | ----------------- | --------------- | --------------------------- | ----------------- |
| macOS 27.2 | 2.1.336, 2.1.337 | go | no-go as measured. The switch swapped on the spike's copy gave 0 packets on both versions; go once product code ships that switch and re-passes | no (0 steps changed) | TB-054w criterion 18, WebRTC |
| Linux | none | no-go, not proven | no-go, not proven | not run | not run |
| Windows | none | no-go, not proven | no-go, not proven | n/a (no native sandbox, per the CLI's docs, 2026-12-07) | not run |

## Open

- The browser channel on macOS: re-measure TB-054w criterion 18 with the unprefixed switch in the shipped launch, on both
  CLI versions. Done in TB-054b-1: one run each on 2.1.336 and 2.1.337 through the real CLI with Chrome 158 gave 0
  connections and 0 packets off the list on every channel, WebTransport and DNS prefetch included; preconnect was blind
  in the control ([ADR 0076](0076-a-browser-authoring-job-runs-one-agent-pass-per-case-in-a-per-project-queue-with-the-sign-in-browser-handed-to-one-test-bench-tool.md)).
- The sign-in browser's WebRTC leak is fixed by TB-054a-3 (on its branch until merged; ADR 0074 second amendment),
  measured on macOS with Chrome 158 only. TB-054b still re-proves the switch against its own product code.
- Linux: the full run.
- Windows: the full run, after `security-reviewer` passes the Windows scripts. The TB-054a-2 Windows hand check is
  folded into that run.
- The TB-054c self-check runs agent-written code. No OS covered it; it starts only after review.

## Consequences

- **Local mode.** Nothing changes until TB-054b ships. After it ships, macOS gains the browser write job. Linux and
  Windows behave as today; Windows keeps `no-write-provider`.
- **Hosted mode.** Unchanged. TB-054 is off on hosted instances.
- **Security.**
  - Reads are held by the agent CLI's permission layer, not by the OS. The OS sandbox confines nothing here.
  - Each CLI version is guarded only by the probe: a release that widens its path checks gives silent reads until the
    next probe.
  - Residual gaps on macOS:
    - The environment canary was checked by the harness only.
    - The worktree `.mcp.json` result rests on `--restricted` and `--strict-mcp-config` alone.
    - The browser properties, cleanup and the WebRTC result were checked on a copy of the launch code.
    - Page prompt injection is measured, not prevented.
    - User-level CLI configuration under the real HOME is unproven. No positive hook control ran, and restricted mode
      drops `--setting-sources ""`. The start check and probe revision 3 (decisions 2 and 4) cover this.
    - Every verdict run used one model (haiku).
  - The sign-in browser's WebRTC leak is fixed by TB-054a-3 (on its branch until merged; ADR 0074 second amendment),
    on macOS with Chrome 158 only. TB-054b re-proves it against its own product code.
  - `ANTHROPIC_BASE_URL` sends model traffic wherever the server's environment points it, so `security-reviewer` checks it.
  - The tool listener can be reached by any local process. The token check is its gate.
- **Migration and rollback.** No schema change. Raising the probe revision unverifies write providers until they are
  probed again. Rollback removes the candidate, or reverts the code. Adding Linux or Windows later is a new ADR that
  supersedes this table, plus one line in the platform gate.

## Alternatives

- **Wait for all three OSes before deciding.** This delays macOS for a machine question. The platform gate keeps the macOS
  decision reversible and lets the other OSes join later.
- **Ship on all OSes on the macOS evidence.** The spec's rule makes an unrun OS a no-go, and Windows path forms are
  untested.
- **Extend `claude-restricted` instead of adding a candidate.** It changes today's restricted write jobs and shares their
  verification record.
- **stdio relay instead of HTTP.** It works on both versions, but the CLI then starts one more process, which must be
  ended on Windows. It stays the fallback.
- **Signed native helper under another principal (Windows).** It closes the handle hop, but it is a new signed artefact
  with Windows-only code.
- **WSL2 or a container provider.** Reads are then held by the OS. It needs an admin install and has more parts. It is
  the named path after a Windows no-go.
- **The CLI's own OS sandbox.** None exists on native Windows. On macOS it covers shell commands only, so it adds nothing
  for a commandless agent.
- **CDP or a playwright-cli session handed to the agent.** The agent could then turn interception off. Refused by the PM.

## Amendment (2026-12-08, TB-054b-2): the job log is capped
The code is accepted as built. Decision 3 writes "every CLI denial, tool refusal and blocked request" to the job log;
the authoring job narrows that
([ADR 0076](0076-a-browser-authoring-job-runs-one-agent-pass-per-case-in-a-per-project-queue-with-the-sign-in-browser-handed-to-one-test-bench-tool.md),
[architecture](../architecture.md), section 5 "AI jobs"):
- **Shared cap.** Tool refusals, blocked requests (their closing `count` lines included) and CLI denials share a cap of
  200 lines per job. Then one `log-capped` line is written and no more of them. Lifecycle events are not capped.
- **Denials after a finished pass only.** CLI denials (`read-denied`) are written after a pass that finishes. A pass
  ended by a start-check code, a budget stop, a timeout or a cancel writes none of the denials it collected.
