# 0043: Evidence retention, pin and quota are a project policy swept by the server process

Status: accepted
Ticket: TB-059

## Context
TB-059 slice d bounds the evidence store (criteria 63-74): per project "keep failed N days" and "keep passed N days"
(1-3650 or forever, `settings.manage`), a quota (hosted 5 GB by default, local none), a sweep at server start and every
24 hours, pin (`runs.start` or `manual.execute`), artifacts attached to a defect count as pinned, manual evidence is never
aged out (Q5), and a run never fails for size. Defaults (Q4, approved): hosted failed 90 days, passed 14, quota 5 GB,
sweep on; local everything off, only "storage used" shown. Rows exist since
[ADR 0026](0026-evidence-is-one-artifact-record-per-file-run-files-stay-where-the-run-wrote-them.md); only `tmp/`
scratch is swept today ([ADR 0012](0012-container-removal-is-confirmed-and-kept-scratch-is-swept-at-start.md)).
Runs made before TB-059 have files but no rows until their Evidence tab is opened; runs leave files the store does
not keep (other types), which nothing removes.

## Decision
- **Policy:** new nullable column `projects.evidence_policy`, JSON `{ keepFailedDays, keepPassedDays, quotaGb }` where
  null inside means forever or no quota. A null column means the mode's defaults: hosted 90 / 14 / 5; local off.
- **Pin:** new column `artifacts.pinned INTEGER NOT NULL DEFAULT 0`. A row in `artifact_defects` counts as a pin.
- **Sweep** in the server process (`setInterval`, unref'd, one at a time): at start and every 24 h, for each project with
  a policy (hosted: every project), delete run artifacts (`source = 'run'`) that are not pinned or attached and older
  than the limit of their result: failed or flaky results use "keep failed", passed ones "keep passed"; whole-run rows
  use the run's status. Rows go in batches inside a transaction, files after the commit through the contained check;
  a failure is logged by artifact id only. Manual and `auto` evidence is never aged out; it goes with its cycle.
- **Whole folders:** a finished run older than the project's longer limit and with no row left loses its
  `evidence/runs/<id>` and `artifacts/<id>` folders (stray and pre-TB-059 files included); a run marked `kept` keeps its
  `artifacts/<id>` folder (the operator's, as before).
- **Marks:** `runs.evidence` gains `expired` (result seq or `run` to the date) and `swept` (date the folders went), so
  the run page shows "Evidence expired <date>" and a swept run is not visited again.
- **Quota** (project, all sources): at run end, before the new rows are inserted, unpinned unattached run artifacts of
  other runs go, passed results first, oldest first, then failed ones, until the new files fit; if they still do not, the
  new run's videos, then traces are not stored (`notStored: quota`). A manual upload frees room the same way, then
  answers 413 `project-quota-exceeded` when it still does not fit. The quota check runs with the insert in one
  transaction.

## Consequences
- Easier: disk use is bounded per project on hosted; a lead keeps what matters by pin or defect link; no new process.
- Harder: the server deletes run files on its own schedule; a wrong policy loses evidence, so every change is audited
  (`artifacts.retention`) and only `settings.manage` sets it.
- Local mode: nothing is swept and no quota applies until a project sets a policy. Hosted mode: defaults apply at once
  after the upgrade, so the first sweep may remove much old evidence; `deploy/README.md` says so before the release.
- Migration: two columns with constant defaults, no row rewritten. Rollback: restore the pre-migration backup; files
  already swept are gone (backups of the volume are the recovery).
- Security: deletes follow ADR 0005 (contained, links never followed, ids validated); a queued, running or active run is
  never touched; logs carry ids, never paths.
- Watch: sweep time on large projects (batches, the `artifacts_project` index); TB-053 captures are not counted
  against the quota at capture time (the item and cycle caps bound them).

## Alternatives
- A separate sweep job (CLI under cron or a container): survives a busy server, but adds a deploy element and a second
  writer to the database the server owns.
- Columns per setting on `projects`: typed, but three columns for one object and a sentinel for "forever".
- Instance-wide settings only: simpler, but the spec makes retention a project lead's choice (criterion 63).
