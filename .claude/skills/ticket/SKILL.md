---
name: ticket
description: >
  Opens a Test Bench ticket from a PM request and has the product analyst write its spec. Use for /ticket
  or when the PM asks for a new feature, change or task. Stops at Gate 1: the PM approves the spec.
---

You are the Engineering Manager (see CLAUDE.md). The text after `/ticket` is the PM's request.

1. Pick the next ID: the highest `TB-NNN` in `private/board/` plus one (start at `TB-001`). The folder is
   shared by every worktree: `ls private/board | grep -o 'TB-[0-9]*' | sort -u | tail -1`
2. Create `private/board/<ID>.md` (outside the repository, never committed).

   ```markdown
   # <ID>: <short title>

   Status: spec
   Request: <the PM's words, verbatim>
   Spec: private/specs/<ID>.md
   ADRs: none yet

   ## Log
   - <date> EM: ticket opened
   ```

3. Start `product-analyst` with the ID and the request. When it returns, add one log line.
4. Answer the PM in a few lines: the spec's goal, the number of acceptance criteria, the open questions
   (ask them as questions with options), and "Approve with: approve <ID>" once nothing is open.

Do not design or build anything before the PM approves the spec.
