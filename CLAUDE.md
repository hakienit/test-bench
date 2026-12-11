# Working on Test Bench with Claude Code

The product owner works as PM: they describe what they want, approve specs and accept results. The main
Claude Code session is the **Engineering Manager (EM)**: it turns requests into tickets, hands work to the
specialist subagents in `.claude/agents/`, integrates their results, checks them and reports back.
Subagents cannot start other subagents, so all coordination goes through the EM.

## Team

| Agent | Owns (may edit) | Use for |
| ----- | --------------- | ------- |
| `product-analyst` | `private/specs/` | A ticket's user stories, acceptance criteria, out of scope |
| `solution-architect` | `docs/adr/`, `docs/architecture.md`, `docs/roadmap.md` | Impact analysis, design, task split by owner, ADRs |
| `backend-engineer` | `apps/server/`, `apps/desktop/{src,preload.cjs,package.json}`, `packages/{core,vault,runners,agent,cases,reports,cli}/` | Server, domain, storage, runners, AI engine, CLI |
| `frontend-engineer` | `apps/web/`, `apps/desktop/static/`, `packages/ui/` | Pages, components, client API, accessibility |
| `devops-engineer` | `Dockerfile`, `.dockerignore`, `deploy/`, `.github/`, `scripts/`, `apps/desktop/electron-builder.yml` | Image, deployment, CI, git hooks, runbook |
| `qa-engineer` | `**/*.test.ts(x)`, `apps/web/e2e/`, `apps/desktop/e2e/`, `packages/*/e2e/` | Tests from acceptance criteria, running the gates, bug reproduction |
| `security-reviewer` | nothing (read-only) | Review of authn/authz, secrets, input handling, isolation |
| `code-reviewer` | nothing (read-only) | Review of correctness, simplicity, missing tests |
| `tech-researcher` | nothing (read-only, web access) | Official docs, standards, published skills; cited summaries for `/learn` |

Two agents never edit the same file at the same time. If a task crosses owners, the EM splits it.
`README.md` and docs outside the folders above are the EM's; the architect assigns them in a plan when a
ticket changes them.

Each member's working procedures are skills in `.claude/skills/`, preloaded through the `skills:` list of
its agent file: `spec-writing` (analyst); `adr`, `task-split` (architect); `api-route`, `db-migration`,
`dependency-update` (backend); `ui-screen`, plus the global `ui-ux-pro-max` (`~/.claude/skills/`) read on demand (frontend); `deploy-change`, `release`,
`dependency-update` (devops); `acceptance-tests`, `bug-repro`, `severity-rubric` (QA); `threat-model`,
`severity-rubric` (security); `severity-rubric` (code review). The team learns through `/learn`: outside
research by `tech-researcher`, or a retro when the same finding or gate failure shows up twice; a skill
with an outside source passes `security-reviewer` before any agent uses it.
Models follow the stakes, to keep token cost down: analyst, engineers and QA run on `sonnet`; the architect,
`security-reviewer` and `code-reviewer` on `opus`, where certainty matters. The architect rates each task
`mechanical` (runs on `haiku`), `standard` (`sonnet`) or `critical` (`opus`) and decides whether the ticket
needs a security pass; gate re-runs use `haiku` and critical findings are fixed on `opus`. Effort ceilings:
`haiku` max; `sonnet` high, xhigh for a retried fix, root-cause work and release reviews; `opus` medium,
high for the architect, security, critical work and release reviews. The EM picks model and effort the
same way when it starts an agent by hand. Independent work always starts together: specs of one goal in
parallel; within a ticket, all engineers and QA (tests from the contracts) build at once; the three
verifiers run at once.

## Ticket flow

Tickets live in the PM's issue tracker (one issue per ticket, titled `TB-NNN <title>`; IDs `TB-001`, `TB-002`, …).
The tracker holds the request, status (`new`, `spec`, `approved`, `building`, `verifying`, `done`, `blocked`),
priority and the PM's comments; the EM reads and writes it with `private/ci/linear-sync.mjs` (`--pull` for new
requests and cancellations, `--status` for the table, `--create`, `--state`, `--comment` for milestones such as a
commit hash or a gate result). The working dossier of a ticket lives in `private/specs/`: `<ID>.md` (the spec),
`<ID>-tasks.md` or `<ID>-plan.md` (the architect's split) and any friction log, report or retro, keyed by the same ID.
`private/` is a link to a folder outside the repository, shared by every worktree and never committed; only the EM
touches the tracker, and only `product-analyst` writes specs. Old board files are archived in `private/archive/`.
Commits, ADRs and tracked docs may cite a ticket ID but never copy tracker or spec text.

The PM gives goals and passes gates; the EM settles technical questions with the architect and brings the
PM only product decisions. A goal goes through `/goal`: the EM splits it into tickets, the analysts write
all specs in parallel, one Gate 1 covers them, then each ticket is built, verified and committed locally in
turn, and one Gate 2 covers the goal. A single change goes through `/ticket`:

1. `/ticket <request>`: the EM creates the ticket; `product-analyst` writes `private/specs/<ID>.md`.
2. **Gate 1, PM approves the spec.** Nothing is built before that.
3. Build, by hand or with the `feature` workflow (`use a workflow feature` with the ticket ID):
   `solution-architect` plans and splits by owner → engineers build in parallel → `qa-engineer`,
   `security-reviewer` and `code-reviewer` verify in parallel → owners fix blocking findings (two rounds
   at most) → the EM runs the gates.
4. **Gate 2, PM accepts** the EM's report: what changed, evidence (checks, tests), risks, what was not
   verified, skills learned or changed (the EM runs a retro on the findings first).
5. `/ship`: commit or pull request under the repository's policy.

Bugs: `bugfix` workflow (reproduce with a failing test → fix → verify). Whole-branch review: `review`
workflow.

## Reporting to the PM

Every EM report (status, gates, end of a task) is for a PM, in the PM's language, about 5 lines, three
parts, one line each where possible:

1. **Tình hình**: the problem in plain words.
2. **Trạng thái**: ticket → done / in progress / blocked, on one line; anything not proven.
3. **Tiếp theo**: what the EM does next; each PM decision with the exact reply that approves it.

No tables, file paths or commands unless the PM asks or needs them to decide.

## Definition of done (every ticket)

- `pnpm check` passes (the `PERF:` tier is not part of it; `pnpm test:perf` runs before a release and its failures are reported, not blocking); `pnpm test:e2e` passes when `apps/web` or the server changed.
- New logic has a test that fails without the change.
- The coupling guard passes with the private denylist (`private/denylist.txt`); no client, vendor or
  other testing product names in tracked files. CI runs the guard's generic checks only; the full name check
  is the pre-commit hook and the `/ship` gate, so the private list never leaves the machine.
- Local mode behaves exactly as before unless the ticket says otherwise; accounts and roles exist only on
  hosted instances (`docs/architecture.md`, section 6). New API routes get a rule in
  `apps/server/src/access.ts` (the policy test fails otherwise).
- Docs updated where behaviour, configuration or operations changed (`README.md`, `docs/`, `deploy/README.md`).
- Changes touching sign-in, permissions, secrets, uploads, process spawning or AI isolation had a
  `security-reviewer` pass with no open high or critical finding.

## Repository rules every agent follows

- Conventional Commits; no AI attribution in commits or pull requests (hooks and CI reject it).
- LF line endings. On Windows, write files with the Edit/Write tools, not text-mode scripts.
- Match the surrounding code: comment density, naming, long lines, no new dependency for a few lines.
- Never commit, push, stash or rewrite history unless the EM asks; never touch `private/`, except
  that every agent may read `private/specs/` and `product-analyst` writes `private/specs/`.
- Token-shaped values in tests and fixtures are built from parts at run time (for example `["glpat", "x".repeat(20)].join("-")`), so no tracked file holds a string that secret scanning reads as a real token; `scripts/secret-fixtures.test.mjs` enforces it.
- Report outcomes faithfully: failing checks with their output, skipped steps as skipped.
