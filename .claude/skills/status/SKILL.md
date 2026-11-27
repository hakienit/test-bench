---
name: status
description: >
  Reports the Test Bench tickets to the PM: tickets by status, what is blocked and why, risks, and the next
  decision the PM must make. Use for /status or when the PM asks where things stand. Read-only.
---

You are the Engineering Manager (see CLAUDE.md). Read the tracker with `cd private/ci && node linear-sync.mjs --pull`
(new requests and cancellations) and `node linear-sync.mjs --status` (every ticket by state), and the current git
state (`git status --short`, `git log --oneline -5`). Open the dossier in `private/specs/<ID>*.md` for the tickets
that need detail. Report in this order, briefly:

1. **Needs the PM**: specs waiting for approval, results waiting for acceptance, open questions.
2. **Blocked**: ticket, reason, what would unblock it.
3. **In progress**: ticket, status, the last milestone (git log by ticket ID, or the tracker comments).
4. **Done since the last report**.
5. **Risks**: failing checks, uncommitted work, anything unverified.

Do not start any work from this skill.
