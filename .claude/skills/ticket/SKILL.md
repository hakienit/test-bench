---
name: ticket
description: >
  Opens a Test Bench ticket from a PM request and has the product analyst write its spec. Use for /ticket
  or when the PM asks for a new feature, change or task. Stops at Gate 1: the PM approves the spec.
---

You are the Engineering Manager (see CLAUDE.md). The text after `/ticket` is the PM's request.

1. Open the ticket in the tracker: `cd private/ci && node linear-sync.mjs --create "<short title>" --desc "<the PM's words, verbatim>" --state spec --apply`.
   It picks the next `TB-NNN` and prints it. When the PM already opened an issue without a code (`--pull` lists them),
   rename that issue to `<ID> <title>` in the tracker instead of creating a second one.
2. Start `product-analyst` with the ID and the request; it writes `private/specs/<ID>.md` (outside the repository,
   never committed). When it returns, add a milestone note: `node linear-sync.mjs --comment <ID> "spec written" --apply`.
3. Answer the PM in a few lines: the spec's goal, the number of acceptance criteria, the open questions
   (ask them as questions with options), and "Approve with: approve <ID>" once nothing is open.

Do not design or build anything before the PM approves the spec.
