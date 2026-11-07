# 0034: An environment is marked production by one boolean; runs on it need a typed confirmation and AI runs never reach it

Status: accepted
Ticket: TB-052

## Context
TB-052 (Q1, Q6 approved) lets a lead mark an environment as production so that nobody runs tests against it by accident
and no AI job ever touches it. TB-053 (manual browser, recorder) and TB-054 (AI authoring) need the same mark: TB-053
must never show production, TB-054 offers only "dev or staging" and refuses production. TB-054's draft wording assumed
a kind `dev | staging | production`; TB-052's default is a boolean. One field must serve all three. Today an
environment is `name`, `base_url`, `allowed_origins` (`packages/core/src/projects.ts`), runs are queued by
`RunManager.enqueue` (`apps/server/src/runs.ts`) for people (`POST suites/:id/runs`, `POST runs/:id/rerun-failed`) and
for AI jobs (`agent.ts` `verify`, a run with a `worktree`), and `runs.environment_id` is `ON DELETE SET NULL`.

## Decision
- **One boolean `production`** on `environments` (`INTEGER NOT NULL DEFAULT 0`), set by `settings.manage` through
  `PATCH environments/:id` (and `POST`), audited in `environment.update` with `production`. It is the only production
  mark in Test Bench; TB-053 and TB-054 read it ("dev or staging" means `production: false`).
- **Guard at queue time** in `RunManager.enqueue`, for every run kind (Playwright, Vitest, Lighthouse): a run whose
  environment has `production` true is refused with `409 production-blocked-for-ai` when it is an AI run (`worktree`
  set), confirmed or not; otherwise with `409 production-confirmation-required` unless the request carries
  `confirmProduction` equal to the environment's id (a string, so the confirmation is tied to the environment the
  run resolves; boolean `true` no longer confirms a production run). Nothing is written when refused.
- **Guard again at the run's turn** (`execute`, before any update, install or secret): the environment is read again; a
  run whose environment was deleted while queued ends `error / environment-missing`; an AI run on an environment that
  became production ends `production-blocked-for-ai`; a person's run on an environment that became production after it
  was queued without confirmation ends `production-confirmation-required`. The queue-time snapshot (ADR 0036) tells
  which.
- `run.start` audit carries `production: true` for a production run. The typed name in the run dialog is a UI
  safeguard; the server contract is the explicit `confirmProduction` flag from an account with `runs.start`.
- No URL heuristics: the flag is the control.

## Consequences
- Easier: one check (`environment.production`) for three tickets; existing rows read `false` with no backfill; the
  create and update APIs stay compatible (the field is optional).
- Harder: dev and staging are not told apart. Nothing in TB-052/053/054 behaves differently between them; if a later
  ticket needs it, a migration adds `kind` and derives `production` rows from it (reversible, no data lost).
- Migration: one additive column with a constant default (same step as ADR 0036). Rollback: the previous build refuses
  the newer database (`database-newer-than-app`); restore the automatic backup. A production mark set after the upgrade
  is lost by that restore, so re-mark before running.
- Local mode: no accounts; the single user marks, confirms and is refused exactly as above (the guard is about the
  target, not the person). Hosted mode: marking needs `settings.manage`, confirming needs `runs.start`; Viewer,
  disabled, expired and non-member accounts are refused as today by `apps/server/src/access.ts` (no new route).
- Security: the AI refusal does not depend on the client; it keys on `worktree`, which only `AgentManager` sets. Any
  later path that queues an AI-driven run must go through `enqueue` with `worktree` (TB-054 must not bypass it).
- Watch: existing production environments are unmarked until a lead marks them; the release note says so.

## Alternatives
- A required `kind` (`dev | staging | production`) on every environment (TB-054 draft): richer, but a required field
  breaks the create API, the CLI-free import and every existing client, needs a default guess for old rows that is as
  wrong as `false`, and no criterion behaves differently for dev and staging.
- A per-feature switch per environment (TB-053's "allow manual browser" alone): fits one feature, but three tickets
  would each grow their own notion of "production"; TB-053 keeps its switch as an opt-in on top of this flag.
- Block production outright (Q6 alternative): simpler, but the PM chose confirmed runs.
