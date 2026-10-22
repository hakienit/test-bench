---
name: severity-rubric
description: >
  Defines critical, high, medium and low for Test Bench findings, with examples from this product, and the
  finding format. Use when qa-engineer, security-reviewer or code-reviewer report a finding.
---

Purpose: one scale for all reviewers, so the workflow blocks on the right findings.

## Rule

`critical` and `high` block a ticket (`blocking` in `.claude/workflows/feature.js`): the owner fixes them,
two rounds at most, then the EM decides. `medium` and `low` are reported, never block.

## Scale

- **critical**: data or secrets exposed or destroyed, or a boundary broken, with no special setup.
  Examples: a route with no rule in `apps/server/src/access.ts` that lets an external account read secrets;
  a secret value returned by the API or stored unredacted in a log or run result; a CI upload token usable
  across projects; an AI agent job that runs with server credentials or escapes its workspace; a migration
  that drops existing project data; sessions that survive sign-out.
- **high**: a feature fails or a permission is wrong in a common case.
  Examples: a Member refused something the Member role grants, or a Viewer allowed to write; a hosted-only
  check that also runs in local mode (local must behave as before); a failing `pnpm check` or e2e test;
  a new route answering 403 where the project must stay hidden (404); an acceptance criterion with no
  working code; a race that double-starts a run.
- **medium**: wrong in a rare case or costly to maintain.
  Examples: a missing edge-case test (empty or maximum input); an unclear error message; a missing audit
  entry for a low-risk action; duplicated logic that will drift; docs not updated.
- **low**: no behaviour impact. Naming, comment density, small simplification, style the formatter misses.

When unsure between two levels, take the higher one if data, secrets or access are involved.

## Finding format

One finding per problem, in this order:

1. `file:line` (the line where the fix goes).
2. Problem: what the code does wrong, one sentence.
3. Scenario: the failure or attack, with the account kind or role and the steps.
4. Fix: the smallest change that closes it.
5. Owner: the one of `backend-engineer`, `frontend-engineer`, `devops-engineer`, `qa-engineer` who owns the
   file (CLAUDE.md table). A test-only fix belongs to `qa-engineer`.

Workflow schema fields: `severity`, `file`, `problem`, `fix`, `owner`. Put the scenario inside `problem`.

## Checklist

- Verified by reading the code or running the test, not by guessing.
- Severity matches the scenario, not the reviewer's worry.
- No finding without a fix and an owner.
- A failing gate or test is a `high` finding owned by the engineer whose code must change.

## Pitfalls

- Inflating style issues to `high` blocks the ticket for nothing.
- Rating a missing hosted check as `low` because local mode works.
- Reporting the same root cause in three files as three findings; report once, list the files.
- Quoting a secret or token value in the finding; name the place, not the value.
