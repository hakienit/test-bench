# 0054: The sample project is demo data written by the core create functions and marked by one meta key

Status: accepted
Ticket: TB-057

## Context
TB-057 lets a new local user try a sample project in the first minutes. The installed desktop app ships neither
`examples/sample-project` nor any test tool, so nothing can be run. The schema already allows a run without a suite:
`runs.suite_id` is nullable, `results.case_id` is plain text with no foreign key, and `ingestResults` in
`packages/core/src/quality.ts` writes a finished run with its results in-process (the CI upload path, without its
token). Every table the sample needs cascades from `projects` (`foreign_keys` is on). The web must know which
project is the sample even after a rename, and a double click must not create two.

## Decision
- `POST /api/v1/sample-project` (local mode only; hosted answers 404) runs one synchronous `transaction` that calls
  the existing core functions: `createProject`, `createEnvironment`, `createRequirement` x3, `createCase` x2 (source
  `manual`, status `ready`, linked to two requirements), `createCycle` (the two cases), and `ingestResults` with
  `suiteId: null` (6 results, 1 failed). No suite, repository, secret, artifact file or process.
- The project id is stored in `meta` under `sample_project`. The route answers 200 with that id while the project
  exists, else creates a new one and answers 201. A stale id (project deleted) counts as none.
- The name is "Sample project", or "Sample project 2", "3", ... when the name is taken.
- `GET /api/v1/projects` adds `"sample": true` to that one project in local mode; no other shape changes.
- The route writes one audit entry `sample-project.create` with `{ projectId }`; the entries the core functions
  write themselves stay as they are.
- Removing the sample is the ordinary project delete; the `meta` row is left and ignored.

## Consequences
- Easier: no migration, no new table, no packaging change; every page shows the sample through the code it already
  has (a suite-less ingest run already hides "Rerun failed"). Deleting it removes every row it created.
- Harder: the sample run has no suite, so it shows only in Recent runs and Run history, not in the per-suite cards;
  the audit log shows the individual creates next to the sample entry.
- Migration and rollback: none. Rolling back the code leaves sample projects as ordinary projects.
- Local mode: one new route and a `sample` flag on the project list. Hosted mode: unchanged; the route answers 404 for
  every account and the flag never appears (TB-057 Q3).
- Security: no input is read (the body is ignored), no path, secret or network is involved; the route is `user` in
  `access.ts` like the other local-only routes and refuses on hosted inside the handler.

## Alternatives
- Ship `examples/sample-project` with Vitest in the installer and run it: real results, but a larger installer, a
  writable copy and a runnable suite to maintain (TB-057 Q1 option b, a separate ticket).
- A `projects.sample` column: survives everything, but needs a migration for one flag that one row ever carries.
- Mark the sample by its name or description: no storage, but a rename or a user project with the same name breaks it.
- Insert the rows with dedicated SQL and a single audit row: fewer audit lines, but a second copy of the validation
  that the core create functions already own.
