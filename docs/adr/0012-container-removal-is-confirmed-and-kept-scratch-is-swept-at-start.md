# 0012: A run container counts as removed only when the Engine confirms it; kept scratch folders are swept at the next start

Status: accepted
Ticket: TB-011

## Context
[ADR 0005](0005-hosted-runs-in-a-container-per-run.md) has `app` wait for the launcher's `GET /idle` after a hang-up
before it reads or removes a run's scratch folder (`run.env`, file secrets), and keep the folder when removal is not
confirmed. Today `removeContainer` ignores every Engine error, so `/idle` answers 200 after a failed `DELETE`;
`/idle` waits for whatever request is current, so another run's work can make `app` time out (30 s) and keep a folder
needlessly; and a kept folder (`runner: scratch-kept`) stays on the VM until an operator deletes it. Repository job
folders (`tmp/JOB-*`) hold a GitLab token the same way. The browsers install mounts `ms-playwright/<name>` read-write
without checking it is a real folder. The launcher keeps its state in memory and can restart without `app`.

## Decision
- **Confirmed removal.** A container is removed when `DELETE /containers/<id>?force=true` answers 204, or 404
  (already gone); the answer to `stop` does not count. Otherwise the step fails with `removal-failed` (503) and the
  container ID joins an in-memory set. Every `ready()` (each `/healthz`, `/idle`, `/run`, `/job`, `/repositories`)
  first retries `DELETE` for the IDs in that set and answers 503 `removal-failed` while any remain, so no new
  container is created beside one that may still run. The leftover sweep at launcher start follows the same rule; a
  launcher restart forgets the set, and that sweep finds the same containers by label.
- **`/idle` per request.** `GET /idle?run=<id>` (a run or job ID) waits only for the request that carried that ID,
  removal of its containers included; `GET /idle` waits for the current request as before. Both then call `ready()`:
  200 when it succeeds, otherwise 503 with its code. An ID the launcher never saw, or whose request has ended, answers
  at once; a value that is not a run or job ID answers 400 `invalid`. `app` asks for its own run's or job's ID, and a
  `removal-failed` refusal is never taken as "nothing to wait for". The wait is an option (default 30 s), so tests
  can shorten it.
- **Startup sweep.** On a hosted start with `--run-socket`, the server lists the entries of `tmp` named like a run or
  job ID before it accepts any request. The previous process's runs and jobs are already ended (`server-restarted`,
  interrupted), so no listed folder can belong to an active run or job, and a run or job started later is not in the
  list. Once `/healthz` answers (polled for up to 60 s), it asks `/idle?run=<id>` for each folder; on 200 it gives the
  owner back every directory without following links and removes the folder (links are removed, never followed),
  logging `runner: scratch-swept <id>`. On the first failure it stops, logs `runner: sweep-skipped`, and leaves the
  rest for the next start. Local mode never sweeps.
- **Browsers folder.** The install refuses `repository-not-allowed` before any container when `ms-playwright` or
  `ms-playwright/<name>` exists and is not a link-free real folder, and checks both again after creating them.

## Consequences
- A Docker fault can no longer make `app` touch a folder a live container holds; secret files left by such a fault
  live until the next server start that finds the launcher healthy, not for ever.
- While a removal stays unconfirmed, the launcher answers 503 and hosted runs and jobs end `runner-unavailable`; the
  `runner` health check turns unhealthy. The next request after the Engine recovers clears it; restarting `runner`
  also does. Operators see `launcher: removal-failed` (`deploy/README.md`).
- The sweep deletes the evidence of a kept job folder; the `scratch-kept JOB-...` log line stays the signal to rotate
  the token.
- Protocol: `app` and `runner` ship in one image. An older `app` against this launcher still gets `/idle` as before;
  this `app` against an older launcher gets 404 for `/idle?run=`, which it treats as not confirmed (folder kept).
- No schema or data change; old runs open. Rollback: deploy the previous image; folders kept meanwhile stay until
  removed by hand, as before.
- Local mode: unchanged (no launcher, no sweep). Hosted: as above.

## Alternatives
- Retry `DELETE` with a backoff inside the request: every hang-up under a fault waits longer, and the request still
  needs an answer when the retries run out. The next `ready()` retries anyway.
- Report the failure and keep serving: a container that may still run would sit beside the next one, against the
  one-container rule of ADR 0005.
- Sweep in the run manager, skipping the IDs it knows are active: job IDs live only in the repository jobs, and a
  check-then-remove has a window. Listing before serving needs no shared state.
- Sweep in the launcher: its data mount is read-only; it would need a container to remove files.
- Sweep periodically while the server runs: out of scope (TB-011); the next start is enough.
