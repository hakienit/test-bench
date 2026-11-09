# 0038: An environment opts in to the manual browser by its own boolean, never on production

Status: accepted
Ticket: TB-053

## Context
TB-053 criteria 1-7 need an off-by-default switch per environment, "Allow manual browser and recording", set by
`settings.manage`, which decides which environments the manual browser (and later the recorder) may load.
[ADR 0034](0034-an-environment-is-marked-production-by-one-boolean-runs-on-it-need-a-typed-confirmation-and-ai-runs-never-reach-it.md)
made `production` the only production mark and kept TB-053's switch as an opt-in on top of it. Environments today:
`name`, `base_url`, `allowed_origins`, `production`, `version_url` (`packages/core/src/projects.ts`).

## Decision
- A new numbered migration adds `environments.manual_browser INTEGER NOT NULL DEFAULT 0`; the API field is
  `manualBrowser: boolean`, optional on create (false) and on `PATCH environments/:id` (unchanged when omitted),
  returned on every environment. Audit `environment.create` and `environment.update` carry `manualBrowser`.
- Core refuses the pair `manualBrowser` and `production` both true after merging the request with the stored row:
  400 `production-not-allowed` (field `manualBrowser`), whichever of the two the request turns on. A lead switches the
  manual browser off before marking an environment production.
- The browser and capture routes read the environment again on every call; a switch turned off, a production mark or a
  deleted environment ends the open view.

## Consequences
- Easier: one explicit opt-in that both TB-053 slices and TB-054's "dev or staging" can read beside `production`.
- Harder: marking production now fails while the switch is on (one extra click, said in the error message).
- Migration: one additive column with a constant default; no row rewritten, so every existing environment reads off
  (criterion 2). Rollback: the previous build refuses the newer database (`database-newer-than-app`); restore the
  automatic backup taken before the migration. Switches set after the upgrade are lost by that restore.
- Local mode: the single user sets the switch. Hosted mode: `settings.manage` through the existing environment rules
  (403 without it, 404 for a non-member); the switch has no effect there because the view exists only in the desktop app.

## Alternatives
- Derive eligibility from `production` alone ("every non-production environment"): no migration, but an environment
  becomes a browser target by default, against criterion 1 and open question 1.
- Turn the switch off silently when production is set: one click less, but a lead's choice changes without a word; the
  explicit refusal is easier to reason about and to undo.
