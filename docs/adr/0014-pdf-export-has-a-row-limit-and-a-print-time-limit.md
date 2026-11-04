# 0014: PDF export refuses reports above 1000 rows and stops a print after 60 s

Status: accepted
Ticket: TB-024

## Context
A PDF is one browser print of the whole report ([architecture, Reports](../architecture.md#reports)). Its cost grows
with the page count: the formal cases layout writes a heading and two tables per case and numbers every page, and the
hosted `pdf` container (`mem_limit: 2g`, [ADR 0002](0002-chromium-sandbox-seccomp-profile.md)) peaked near 1.9 GiB at
1000 cases. A large report runs into the 90 s kill or the memory limit, and every failure reaches the user as
`pdf-failed`. The PM set the promise: up to 1000 rows (cases, run results or cycle items) print within 60 s; above
that the export is refused at once. Summary and gate cap their lists at 40, so their size does not grow.

## Decision
- **Row limit.** `packages/reports/src/model.ts` holds `PDF_ROW_LIMIT = 1000` and `PDF_SECONDS = 60`, shared by
  server and web. `pdfRows(kind, data)` counts run results, cycle items or cases; summary and gate count 0. The
  report route answers 503 `pdf-too-large` when the count is above the limit, after the access check and before any
  print starts, locally and hosted.
- **Time limit.** `htmlToPdf` stops the browser after `PDF_SECONDS` (was 90 s) and a stop for time is
  `pdf-timeout`; a crash or a missing PDF stays `pdf-failed`. The `pdf` service already forwards the code; its client
  turns a 503 `pdf-timeout` into `pdf-timeout` and every other refusal into `pdf-failed`, as before.
- **Hosted wait.** The app waits 200 s for the print service (was 150 s): two queued rounds of 60 s plus its own
  print, so a queued export within the limit is not cut off by the app.

## Consequences
- A large report fails in milliseconds with a text that names the limit and the other formats, instead of minutes.
- Local mode: reports within 1000 rows behave as before (same file name and type), except that a print still running
  after 60 s now stops (was 90 s) with `pdf-timeout`. Hosted mode: the same, plus the longer app wait.
- The count is a proxy for pages: a report of 1000 rows with very long steps can still pass 60 s or 2 GiB; then
  `pdf-timeout` or `pdf-failed` is the backstop. Memory near the limit is the thing to watch (measured in TB-024).
- No new route, permission, request key or process; no migration. Rollback: change the two constants or deploy
  the previous image; nothing is stored.

## Alternatives
- Rely on the time and memory kills only, with clearer texts: the user still waits up to a minute for a known no,
  and a memory kill cannot be told apart from a crash.
- Limit by HTML size: the 32 MiB cap is far away and bytes do not track pages (a dense table versus a page per case).
- Split large reports into several PDFs or print in a background job: changes what is delivered; out of scope (PM).
