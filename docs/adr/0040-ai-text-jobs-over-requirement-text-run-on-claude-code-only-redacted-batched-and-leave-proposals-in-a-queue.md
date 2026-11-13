# 0040: AI text jobs over requirement text run on Claude Code only, redacted and batched, and leave proposals in a queue

Status: accepted
Ticket: TB-058

## Context
TB-058b sends requirement text taken from a customer document to a model to propose test cases by technique; TB-061d
sends the same text, plus case and flow text, to review cases. Both specs ask for the same controls: only the user's
own Claude subscription receives the text, a notice ticked per start, pattern redaction on by default, neutralised data
markers, strict output parsing with evidence quotes, a budget, cancel, and job records and audit entries with counts and
hashes only. Today text jobs (`apps/server/src/agent.ts`) store their whole input (including requirement text) in
`agent_jobs.input`, keep proposals in `agent_jobs.output`, are accepted all at once by index, run in an OS temp folder,
and may use Codex. `scenarios.ts` breaks up `</data` but not `<data name=`. The workspace switches are `ai.enabled` and
`ai.codeJobs` (metadata keys).

## Decision
- A job over requirement text runs only on the verified `claude-text` provider (tools off, no settings sources, strict
  empty MCP config, no session persistence, 3 turns, JSON schema, budget); a request naming another agent is refused.
  Its empty working folder is created under `<data>/tmp/` and removed when the call ends; leftovers are swept at start.
- Gate, in order after input checks: notice confirmed per start, `ai.enabled`, and on hosted instances a new
  admin-only metadata switch `ai.documents` (off by default; API field `documents` on `agent/settings`). Local mode has
  no switch, only the notice. TB-061d uses the same switch.
- Before the prompt is built, the text is redacted by pattern (email, phone, Luhn card, private key block,
  `password=`, `token=`, `api_key=` values, common token formats) into `[REDACTED:<kind>-<n>]`; only counts per kind
  are kept. A person may switch redaction off for one start, which the audit entry records. Data blocks neutralise both
  the opening and the closing marker text.
- The selection is split into model calls of at most 30,000 characters and 5 requirements, 300,000 characters in total;
  calls run one after another, stop when the budget is spent or the job is cancelled, and each call's output is parsed
  strictly on its own (a failed call is `output-invalid`, the others keep their result).
- Proposals go to a new `case_proposals` table, one row per proposal, never into `agent_jobs`. Deciding one is a
  conditional update from `pending`, so two reviewers end with one outcome; the content is nulled once decided and the
  row keeps requirement, technique and a hash of the normalised title, so a rejected proposal is not queued again. The
  job row keeps document id, requirement keys with text hashes, techniques, estimate, redaction counts and per-call
  counts: never the prompt, the text or model output.
- The pure parts (redaction, instruction-like and secret-like detectors, quote check, batching, call loop with budget
  and cancel) live in `packages/agent/src/text-guard.ts` and `apps/server/src/text-batches.ts` for TB-061d to reuse;
  each feature keeps its own result table.

## Consequences
- Easier: one reviewed security path for every job that sends requirement or case text; per-proposal accept, reject
  and dedupe without rewriting job JSON.
- Harder: more calls per selection (5 requirements each) cost more prompt overhead; redaction can mask real test values
  such as a phone number a requirement specifies (the opt-out exists for that).
- Migration: one new table and an index; nothing existing is rewritten. Rollback: the previous build refuses the newer
  database; restore the automatic backup (pending proposals made after the upgrade are lost). The existing text jobs
  keep their behaviour except that their scratch folder moves under the data directory.
- Local mode: notice only, the user's own Claude login. Hosted mode: the server host's Claude login is shared by all
  users behind the admin switch, and the notice says so; `ai.use` starts and reads, accept also needs `cases.write`.
- Security: the Claude CLI's tool switch remains the boundary for text jobs (as today); the working folder now sits
  inside the data directory, so a CLI that ignored `--tools ""` would sit next to the database. The escape probe per
  CLI version stays the guard.
- Watch: the `unsupported` flag only checks that a proposal's basis appears in the text as sent. Text a reader cannot see
  (white or off-page PDF text) is part of that text, so a proposal planted through it can quote it and pass unflagged;
  the person who reviews each proposal is the control, not the flag.

## Alternatives
- Reuse `POST projects/:id/jobs` and keep proposals in `agent_jobs.output`: no migration, but the job would hold
  document text and output, per-proposal decisions would rewrite one JSON value under concurrency, and there would be
  nowhere to remember rejections.
- Allow Codex as today: more choice, but the spec sends documents only to the user's own Claude subscription (Q14).
- One call for the whole selection: fewer calls, but 50 requirements times 15 proposals do not fit one answer, and one
  bad answer would lose everything.
