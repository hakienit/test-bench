---
name: threat-model
description: >
  Short STRIDE pass for each new or changed trust boundary in Test Bench, with the OWASP ASVS level 2 and
  OWASP Top 10 for LLM applications checks that apply, mapped to code. Use when reviewing a change that
  touches sign-in, permissions, secrets, uploads, process spawning or AI agents.
---

Used by security-reviewer. Rank findings with `.claude/skills/severity-rubric/SKILL.md`.

1. List the boundaries the diff touches (table below) and `git diff` the files named for each.
2. For each, ask S, T, R, I, D, E in one line: the attacker, the asset, the control present in code, or the gap.
3. Run the matching checks below; open the code, do not trust the docs. Prove each finding with the file and line.
4. Report per boundary: threats, findings (ranked), controls verified, not checked.

## Boundaries and where the control lives

| Boundary | Check |
| -------- | ----- |
| Browser to server | `apps/server/src/http.ts`: Host, Origin, Sec-Fetch-Site guard (`local-origin-required`, `same-origin-required`), CSP, body limits (`body-too-large`) |
| CI upload token | `apps/server/src/ingest.ts`, `projectForToken` and token creation in `packages/core/src/quality.ts`: token picks the project only; stored hashed? bounded body, parsed safely |
| Hosted accounts and roles | `apps/server/src/access.ts` (one rule per route, default admin-only, `access.test.ts`), `visibleProjects`, 404 for non-members; `packages/core/src/accounts.ts` |
| External accounts | view only; never see members, repositories, secrets, tokens, AI, users, roles; end date enforced at sign-in and per request |
| Vault secrets | `packages/vault/src/` (AES-256-GCM, `keys.ts` scrypt passphrase), `packages/runners/src/redact.ts`; secrets absent from responses, logs, exports, audit |
| Runner child processes | `packages/runners/src/process.ts` (`shell: false`, tree kill), `execute.ts` (`safeEnvironment` from `packages/core/src/environment.ts` plus the suite's own secrets only) |
| Import and uploads | `packages/cases/import/worker-process.mjs` (`--permission`, read-only roots, memory and output caps), `import-limits.mjs`, `network-guard.mjs` |
| AI agent jobs | `packages/agent/src/agents.ts` (env, sandbox flags, no settings files), `git.ts` (hooks off via `core.hooksPath`, `git clean -fdx`, node_modules link removed first), `escape.ts` (`runEscapeProbe`), `providers.ts` (`isolation: os` vs `tool`), `apps/server/src/agent.ts` |

## ASVS level 2 items that apply

- V2/V3 Authentication, sessions: scrypt hashes with `timingSafeEqual`; lockout 5 failures for 15 min;
  session token stored as sha256, `HttpOnly; Secure; SameSite=Strict`, 12 h (`SESSION_HOURS`); password
  reset, disable and change end other sessions; no username enumeration (disabled, expired and wrong look alike).
- V4 Access control: new route has a rule in `access.ts`; object-level check by project; no IDOR through
  `jobs/<id>`, `runs/<id>`, `ingest-tokens/<id>` (resolve the project from the object, not the request).
- V5 Input: path traversal and symlinks in repository paths, import file names, worktrees; SQL uses
  prepared statements only; CSV, HTML and PDF report injection (`packages/reports`, `report-data.ts`).
- V6 Cryptography: no home-made primitives; nonce per encryption; passphrase never logged.
- V7/V8 Logging and data protection: audit entries and logs hold codes, not values; redaction applied to run output.
- V12 Files: uploads parsed in the restricted worker with size limits.
- V13/V14 API and config: state-changing calls rejected cross-origin; security headers; pinned images; no secret in build args.

## OWASP Top 10 for LLM applications (the AI agent)

- LLM01 Prompt injection: repository files, issues and test output are untrusted input to the agent;
  its output is never executed or merged without the human gates (`ai.deliver`, accept, verify).
- LLM02 Sensitive information disclosure: agent env is credential-free; no vault secrets in prompts; capability env only.
- LLM05 Insecure output handling: agent diff and text are rendered escaped; patches exclude sensitive paths (`EXCLUDE` in `git.ts`); commit uses `--no-gpg-sign` with hooks off.
- LLM06 Excessive agency: write jobs only in their worktree, network off, commands sandboxed, `allowUnsandboxedCommands: false`; `tool` isolation off unless allowed (`toolIsolationAllowed`); hosted instances run AI off.

## Checklist

- [ ] Every new route classified; policy test still walks all routes
- [ ] No secret reaches a child process that does not need it
- [ ] Every new file or path input confined to its root
- [ ] Every finding has file:line, a concrete attack and a fix

## Pitfalls

- A route missing from `access.ts` is admin-only (safe) but a mis-matched regex may open it; read the pattern.
- Local mode has no accounts and skips the policy; judge hosted-only controls only for hosted mode.
- `Secure` cookie is absent on the local-link cookie (`server.ts` first-start link); that is intended for loopback.
- Windows junction for `node_modules` in worktrees: check `unlinkModules` runs before any clean.
