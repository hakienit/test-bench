# 0072: A workbook source is read through a private copy in the import worker and previewed in memory by case key

Status: accepted
Ticket: TB-055

## Context
TB-055a lets a tester in local mode point a project at a team `.xlsx` (usually a synced file), map its columns to case
fields and see which rows are new or different. It writes nothing to cases or to the file. TB-055b applies a preview
later and needs a stable identity per row.

The file comes from a teammate, so its content is untrusted. The import worker
([architecture section 5, Case import](../architecture.md#case-import)) reads uploads from stdin in a 256 MiB,
no-network, permission-restricted process, and its xlsx preflight refuses every formula cell. `read-excel-file` returns
a formula without a cached value, and a cached error, as an empty cell. Its memory grows with the highest row number
times the widest column. Shared folders (ADR 0018) set the rules for a user-chosen path; document previews (ADR 0039)
set the in-memory preview.

## Decision
- **Source.** A new numbered migration adds the table `workbook_sources`, with one row per project: real path, sheet,
  header row, steps layout, the mapping (case field to header text) and the value map, the last two as JSON. The source
  is local mode only. Changing the path keeps the mapping, and removing the source deletes the row.
- **Copy and read.** The file is checked as shared folders check a folder, but it must be a regular file that is not a
  link itself. It is opened read-only and checked on the handle, as `readRegular` does.
  - Outside Windows, the handle's device and inode must equal those of the earlier `lstat`, or the read answers
    `workbook-invalid`. A file swapped between the check and the open is never read.
  - Each read copies at most 25 MiB from that handle into a new `mkdtemp` folder in the OS temporary directory.
  - The copy goes to the worker on stdin, and the folder is removed in a `finally`.
  - One 15 s budget covers the copy and the worker, and the server never parses workbook bytes.
  - Node cannot cancel a blocked read, for example of an online-only file that is still downloading. A read that runs
    past the deadline puts its real path in a server-wide set. Until that stuck call returns, a new read of the same
    path answers `workbook-timeout` without opening the file again.
- **Workbook mode** in the worker:
  - It keeps the archive checks and the active-content refusals, and adds external data connections. It does not
    refuse formulas.
  - The parser never reads the original archive. The worker builds a new uncompressed zip in memory from only the
    entries the preflight inflated itself: `xl/workbook.xml`, its relationships, the chosen sheet, the shared strings
    and the styles. The scan and the parser therefore read the same bytes. An entry missing from the central directory
    is ignored, so a local header that disagrees with the central directory cannot reach the parser.
  - `xl/workbook.xml`, its relationships and the chosen sheet must be plain XML. Any `<` after the XML declaration that
    does not start a plain tag gives `workbook-format`: a comment, CDATA, DOCTYPE, a processing instruction or a `<`
    inside an attribute. A sheet with more than one `sheetData` is refused the same way.
  - It scans the chosen sheet's XML. The scan finds the warnings (no cached value, cached error) and bounds row
    numbers, the highest value row and the widest value column. It fails closed when it cannot find the sheet's XML.
  - Cells become text in the worker. Only the columns whose header matches a mapped header leave it, under a text cap.
  - The case-file and document modes do not change (see Consequences, follow-up).
  - The limits are listed in the [section 7 row](../architecture.md#7-security-model).
- **Mapping and preview.**
  - Headers match by one key in core and in the worker: trimmed, lower case, with every run of whitespace (line breaks
    included) turned into one space. Header texts and value-map words may hold a tab, a line feed or a carriage
    return; other control characters are refused. The sheet name is used as written, never trimmed.
  - The mapping is one pure module in core. It reuses `caseFields` for the cases API's codes and checks requirement
    keys with a read.
  - A preview is kept in memory, one per project, for 30 minutes. A new preview, a path or mapping change, or removing
    the source drops it.
  - The trimmed case key is the row's identity. A key that appears in two rows or groups makes all of them invalid.
  - Per row, the record keeps the key, the sheet row, the normalised input, a SHA-256 of the mapped content, and the
    matched case id and version. 055b applies from it and adds the link state that `changed`, `edited-here` and
    `missing` need.
  - One read per project runs at a time.

## Consequences
- Easier: 055b builds on the preview record without reading the file again.
- Harder: every read costs one worker run and a temporary copy. A restart loses the preview: the tester checks again.
- Limits: the 40 MiB expanded cap stays. The estimated peak heap is under 256 MiB, and a test at the caps must prove
  it; if it fails, workbook mode lowers its own expanded cap rather than raising the heap. A text-only workbook is
  refused at about 4 to 8 MiB on disk; 25 MiB is reachable only with images.
- Migration: one additive table, which cascades with its project. No row is rewritten. Rollback: the previous build
  refuses the newer database, so restore the automatic pre-migration backup (workbook settings saved since are lost).
- Local mode: a new project tab and routes; nothing that exists changes. Hosted mode: the routes answer 404 for every
  account, and the tab is hidden.
- Security: the original file is never written. A killed server can leave a copy in the OS temporary directory, an
  accepted residual (the user's own synced file). Cell text is never logged or audited. A stuck read keeps its handle
  and its path stays refused until the read returns.
- Follow-up, not part of TB-055a: the case import (`importCases`) and the document modes still let `read-excel-file`
  read the original archive. The parser can therefore inflate entries the preflight never checked, because the central
  directory and the local headers disagree. In review, a crafted 1 MB file peaked at about 2.3 GB, and on a hosted
  instance any `cases.write` account can upload one. A separate bugfix ticket gives those modes the same rebuilt zip.

## Alternatives
- Read the original straight into memory: one step less and the same snapshot, but criterion 20 asks for a private copy.
- Let the worker read the copy (`--allow-fs-read`) instead of stdin: no gain over the tested stdin path.
- Replace `read-excel-file` with our own XML reader: one pass, but date formats and shared and inline strings would be
  new code on a security path. The rebuilt zip gives the same guarantee, that the parser reads only bytes we checked,
  with far less code.
- Map columns inside the worker: smaller output, but the mapping errors would need a detail protocol and the rules
  would be split across two processes.
- Store the preview in a table: it would survive a restart, but it would write unconfirmed workbook text to disk.
