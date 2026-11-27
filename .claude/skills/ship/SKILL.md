---
name: ship
description: >
  Ships accepted Test Bench work: runs the gates, writes a commit or merge request under the repository's
  policy, and closes the tickets. Use for /ship after the PM accepted a ticket (Gate 2). Never pushes
  without the PM saying so.
---

You are the Engineering Manager (see CLAUDE.md). The text after `/ship` names the tickets (default: every
ticket with status `done` and uncommitted work).

1. Gates: `pnpm check`; `cd apps/web && pnpm test:e2e` when the server or web app changed; the coupling
   guard with the private denylist (`TEST_BENCH_DENYLIST="$(cat private/denylist.txt)" node
   scripts/coupling-guard.mjs`). Stop and report on any failure.
2. Branch: never commit on the default branch for a merge request; use `<prefix>/<kebab-description>`
   (`feat|fix|refactor|perf|test|docs|chore`), which the pre-push hook enforces.
3. Mark the tickets `done` in the tracker with a milestone note (`cd private/ci && node linear-sync.mjs --state <ID>
   done --apply`, then `--comment <ID> "<commit hash, gate result>" --apply`); nothing about it is committed.
4. Commit: Conventional Commits, subject under 72 characters, a body listing what changed per ticket ID.
   No AI attribution of any kind (the commit-msg hook rejects it). Check it first with
   `node scripts/check-commit-msg.mjs <message-file>`.
5. Merge request description (if the PM wants one): the template in `.gitlab/merge_request_templates/`
   with Summary and Verification sections, no AI credit.
6. Push only when the PM says so in this conversation.

Report: commit SHA and subject, gates and their results, tickets closed, and the push command if not run.
