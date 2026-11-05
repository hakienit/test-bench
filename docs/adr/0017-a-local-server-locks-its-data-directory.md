# 0017: A local server holds an exclusive lock on its data directory

Status: accepted
Ticket: TB-030

## Context
Nothing stops two servers from opening one data directory today. Each would run its own run queue and AI jobs, mark
the other's running work `server-restarted` at start, and both would write runs and artifacts. With the desktop app
(ADR 0016) and `pnpm start` sharing the default data directory, this becomes likely. The PM chose that both refuse
(TB-030, Q4). `test-bench ingest`, `mcp` and `secrets import` must keep working beside a running server.

## Decision
- `packages/core` gets `lockDataDir(dir)`: it opens `<dir>/instance.lock` with `node:sqlite`, sets
  `busy_timeout = 0` and `locking_mode = EXCLUSIVE`, runs `BEGIN EXCLUSIVE` and keeps the handle open for the life of
  the process. A second process gets `SQLITE_BUSY` and `lockDataDir` throws a `DataDirError` that names the directory.
- `apps/server/src/main.ts` takes the lock in local mode (no `--public-origin`) right after `prepareDataDir`, before
  `openDb`; a refusal exits with code 6 and the message. The CLI commands other than `start` never take it.
- The OS releases the lock when the process ends, however it ends; there is no stale lock to clean up.

## Consequences
- A second `pnpm start` or app start on the same directory stops with a plain message instead of corrupting the
  queue. Ingest, MCP and secret import are unaffected (they do not touch `instance.lock`).
- Local mode: one new file in the data directory and one refusal case; nothing else changes. Hosted mode: unchanged;
  one container owns the volume.
- Watch: a data directory on a network share may not honour SQLite locks; it was never supported.
- No migration and no schema change. Rollback: remove the call in `main.ts`; the leftover file is harmless.

## Alternatives
- A PID file: a crash leaves it behind and a reused PID makes it look alive, so it needs cleanup rules that can be wrong.
- `locking_mode = EXCLUSIVE` on `bench.db` itself: blocks `ingest`, `mcp` and `secrets import` (TB-030 criterion 14).
- Only the app refuses (Q4 option a): leaves `pnpm start` able to open a directory the app already uses.
