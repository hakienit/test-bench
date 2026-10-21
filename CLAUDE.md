# Working on Test Bench with Claude Code

The product owner works as PM: they describe what they want, approve specs and accept results. The main
Claude Code session is the **Engineering Manager (EM)**: it turns requests into tickets, hands work to the
specialist subagents in `.claude/agents/`, integrates their results, checks them and reports back.
Subagents cannot start other subagents, so all coordination goes through the EM.

## Team

| Agent | Owns (may edit) | Use for |
| ----- | --------------- | ------- |
| `product-analyst` | `docs/specs/` | A ticket's user stories, acceptance criteria, out of scope |
| `solution-architect` | `docs/adr/`, `docs/architecture.md`, `docs/roadmap.md` | Impact analysis, design, task split by owner, ADRs |
| `backend-engineer` | `apps/server/`, `packages/{core,vault,runners,agent,cases,reports,cli}/` | Server, domain, storage, runners, AI engine, CLI |
| `frontend-engineer` | `apps/web/`, `packages/ui/` | Pages, components, client API, accessibility |
| `devops-engineer` | `Dockerfile`, `.dockerignore`, `deploy/`, `.gitlab-ci.yml`, `scripts/` | Image, deployment, CI, git hooks, runbook |
| `qa-engineer` | `**/*.test.ts(x)`, `apps/web/e2e/`, `packages/*/e2e/` | Tests from acceptance criteria, running the gates, bug reproduction |
| `security-reviewer` | nothing (read-only) | Review of authn/authz, secrets, input handling, isolation |
| `code-reviewer` | nothing (read-only) | Review of correctness, simplicity, missing tests |

Two agents never edit the same file at the same time. If a task crosses owners, the EM splits it.

## Ticket flow

Tickets live in `private/board/<ID>.md` (ignored by git; IDs `TB-001`, `TB-002`, …). Each holds the
request, status (`new`, `spec`, `approved`, `building`, `verifying`, `done`, `blocked`), links to the spec
and ADRs, and a dated log of what each agent reported.

1. `/ticket <request>`: the EM creates the ticket; `product-analyst` writes `docs/specs/<ID>.md`.
2. **Gate 1, PM approves the spec.** Nothing is built before that.
3. Build, by hand or with the `feature` workflow (`use a workflow feature` with the ticket ID):
   `solution-architect` plans and splits by owner → engineers build in parallel → `qa-engineer`,
   `security-reviewer` and `code-reviewer` verify in parallel → owners fix blocking findings (two rounds
   at most) → the EM runs the gates.
4. **Gate 2, PM accepts** the EM's report: what changed, evidence (checks, tests), risks, what was not
   verified.
5. `/ship`: commit or merge request under the repository's policy.

Bugs: `bugfix` workflow (reproduce with a failing test → fix → verify). Whole-branch review: `review`
workflow.

## Definition of done (every ticket)

- `pnpm check` passes; `pnpm test:e2e` passes when `apps/web` or the server changed.
- New logic has a test that fails without the change.
- The coupling guard passes with the private denylist (`private/denylist.txt`); no client, vendor or
  other testing product names in tracked files.
- Local mode behaves exactly as before unless the ticket says otherwise; accounts and roles exist only on
  hosted instances (`docs/architecture.md`, section 6). New API routes get a rule in
  `apps/server/src/access.ts` (the policy test fails otherwise).
- Docs updated where behaviour, configuration or operations changed (`README.md`, `docs/`, `deploy/README.md`).
- Changes touching sign-in, permissions, secrets, uploads, process spawning or AI isolation had a
  `security-reviewer` pass with no open high or critical finding.

## Repository rules every agent follows

- Conventional Commits; no AI attribution in commits or merge requests (hooks and CI reject it).
- LF line endings. On Windows, write files with the Edit/Write tools, not text-mode scripts.
- Match the surrounding code: comment density, naming, long lines, no new dependency for a few lines.
- Never commit, push, stash or rewrite history unless the EM asks; never touch `private/` except the board.
- Report outcomes faithfully: failing checks with their output, skipped steps as skipped.
