---
name: task-split
description: >
  Splits an approved Test Bench spec into tasks with one owner each and disjoint files, writes API contracts
  in full, and rates each task's tier and the securityReview flag as .claude/workflows/feature.js expects.
  Use when the solution architect plans a build.
---

Purpose: every owner can start at once, on files nobody else touches, with the model that fits the risk.

## Steps

1. Read `private/specs/<ID>.md` and the code it touches. List the acceptance criteria by number.
2. Write the API contracts first (the `contracts` field), so backend, frontend, devops and QA start together.
3. Cut tasks by owner (CLAUDE.md table). Owners: `backend-engineer` (`apps/server/`,
   `packages/{core,vault,runners,agent,cases,reports,cli}/`), `frontend-engineer` (`apps/web/`,
   `packages/ui/`), `devops-engineer` (`Dockerfile`, `.dockerignore`, `deploy/`, `.gitlab-ci.yml`,
   `scripts/`), `qa-engineer` (`**/*.test.ts(x)`, `apps/web/e2e/`, `packages/*/e2e/`).
4. List the exact files per task. A file appears in one task only. Unit tests of new code belong to the
   engineer who writes the code; acceptance and e2e tests to `qa-engineer`. Docs (`README.md`, `docs/`)
   are not in an owner's folder: assign them to the architect's own output or flag them to the EM.
5. In `instructions` list the criteria numbers the task covers, the behaviour, and the existing code to reuse.
6. Rate `tier` per task and set `securityReview`. Name `risks` for the security reviewer.

## Contract format (one block per route)

```
POST /api/v1/projects/:id/example
Permission: cases.write            (rule to add in apps/server/src/access.ts)
Body: { "name": string 1-120, "tags"?: string[] }
200: { "id": string, "name": string }
Errors: 400 required|too-long|taken {field}, 403 forbidden, 404 not-found
```

Every new route needs its rule in `apps/server/src/access.ts`; the policy test fails otherwise. Say whether
local mode returns the same shape (it does, without the checks).

## Tier (feature.js)

- `mechanical`: copy, config, rename, a test that follows a neighbour (haiku).
- `standard`: normal feature work (sonnet).
- `critical`: sign-in, permissions, secrets, migrations of existing data, concurrency, process spawning,
  AI isolation (opus). The workflow runs a task owner at its highest tier among its tasks.
- `securityReview: true` when any critical area, uploads, CI or deploy is touched. When unsure, true.

## Checklist

- Each task: one owner from the enum `backend-engineer | frontend-engineer | devops-engineer | qa-engineer`.
- Every acceptance criterion is covered by a task and by a QA test.
- Schema change is a new migration in `packages/core/src/db.ts`, listed in a backend task.
- Frontend task uses only contract fields; no field is guessed.

## Pitfalls

- Two tasks on the same file (a shared test file, `access.ts`, a barrel `index.ts`): give it to one owner.
- Ordering tasks that do not depend on each other; the workflow builds all owners in parallel.
- Contract without the error codes or the permission.
- Marking a migration of existing data `standard`.
