---
name: adr
description: >
  Records an architecture decision as docs/adr/NNNN-<slug>.md with Context, Decision, Consequences and
  Alternatives. Use when the solution architect makes a decision with lasting consequences.
---

Purpose: write down why, so the next change does not undo a decision by accident.

## When an ADR is needed

- Schema or data model change, new migration strategy, storage format.
- New dependency, new process, new external service, new port or deployment element.
- Change to the access model, secrets handling, session or AI isolation rules.
- A public API shape clients will depend on, or a choice that is costly to reverse.

Not needed: a bug fix, a screen, a route that follows an existing pattern. Put those in the plan only.

## Steps

1. Pick the number: list `docs/adr/`. If it does not exist or is empty, the first file is `0001-<slug>.md`.
   Otherwise highest `NNNN` plus one, four digits. Check other branches too (`git ls-tree --name-only
   <branch> docs/adr/`) so two tickets do not take the same number.
2. File name `docs/adr/NNNN-<slug>.md`: slug is lower case words joined by `-`, from the decision, not
   the ticket ("session-cookie-hashing", not "tb-014").
3. Write the template below. Name the ticket in Context.
4. Weigh at least two options, including "do nothing" when it is real. Prefer the reversible one: it can be
   undone by a new migration or a config switch, without losing data. Say so when you pick the less
   reversible one and why it is worth it.
5. Add the path to the plan's `adrs` list and the ticket's ADRs line (the EM does the ticket).

## Template

```markdown
# NNNN: <decision as a short statement>

Status: accepted
Ticket: <ID>

## Context
<the forces: what the spec needs, constraints, what the code does today>

## Decision
<what we do, in present tense, specific enough to build>

## Consequences
<what gets easier, what gets harder, migration and rollback, security impact, what to watch>

## Alternatives
- <option>: <why not>
```

## Checklist

- Status is `accepted`, or `superseded by NNNN` on the old file when a new ADR replaces it.
- Consequences include data migration and rollback (`packages/core/src/db.ts`: new numbered migration).
- Consequences state the effect on local mode and on hosted mode separately.
- Under a page; link `docs/architecture.md` sections instead of copying them.

## Pitfalls

- Never edit an accepted ADR to change the decision; write a new one that supersedes it.
- A decision that is already in `docs/architecture.md` is not a new ADR; update the architecture doc.
- Alternatives that are straw men. List the one a reasonable engineer would have chosen.
