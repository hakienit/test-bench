---
name: spec-writing
description: >
  Writes a Test Bench spec at private/specs/<ID>.md: template, Given/When/Then criteria that one automated test
  each can prove, and an edge-case checklist. Use when the product analyst turns a ticket into a spec.
---

Purpose: a spec engineers and QA can build and test without asking the PM again. One page, not a novel.

## Template

```markdown
# <ID>: <title>

## Goal
<one or two sentences: the user's problem>

## Users and roles
<local mode / hosted mode; internal or external account; admin or project role; permission needed>

## Stories
1. As a <role>, I want <action>, so that <benefit>.

## Acceptance criteria
1. Given <state>, when <one action>, then <one observable result>.

## Out of scope
- <what a reader might expect but is not built>

## Open questions
- <question for the PM, with options>
```

## Steps

1. Read README, `docs/architecture.md` (section 6 for accounts and roles) and the routes and pages touched.
2. Use the real names. Account kinds: internal, external (Viewer only, end date). Roles: Lead, Member, Viewer,
   custom. Permissions (`PERMISSIONS` in `packages/core/src/accounts.ts`): `cases.write`, `manual.execute`,
   `runs.start`, `defects.write`, `quarantine.manage`, `suites.manage`, `ai.use`, `ai.deliver`,
   `settings.manage`, `secrets.manage`, `integrations.manage`, `members.manage`. Admin is an account flag.
3. Write criteria, then walk the checklist, then add what is missing.
4. A product decision you cannot read from the code goes under Open questions. Never invent the answer.
5. Bigger than one shippable ticket: say how to split it.

## Criteria rules

- One `when`, one `then`: a single automated test proves it. "And" in the `then` means two criteria.
- Observable: a status code, an error code, text on screen, a stored value. Not "works well".
- Number them; QA names tests after the numbers.
- Every write route gets a refusal criterion: who gets 403, and who gets 404 (a project the account is no
  member of answers 404, `apps/server/src/access.ts`).

## Edge-case checklist

- Empty input, maximum length or count, invalid characters, duplicates.
- Two people edit or start the same thing at once; double submit.
- Existing data: projects, cases or runs created before this change still work.
- Local mode (no user, no checks) versus hosted mode; local must behave as before.
- Each role: admin, Lead, Member, Viewer, custom role without the permission, external account (must not
  see members, repositories, secrets, CI tokens, tracker, AI jobs), disabled or expired account.
- Non-functional where it matters: speed on large lists, keyboard and screen-reader use, audit entry for
  sensitive actions, secrets never shown or logged.

## Pitfalls

- Naming a permission that does not exist, or a new one without saying so: a new permission is a design
  decision, put it under Open questions.
- Writing the design ("add a column") instead of the behaviour; that is the architect's job.
- Client, vendor or other product names: the coupling guard rejects them; write "the pilot client".
- Criteria only for the happy path.
