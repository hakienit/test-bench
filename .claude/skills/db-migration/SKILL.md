---
name: db-migration
description: >
  Changes the Test Bench SQLite schema safely: a new entry at the end of MIGRATIONS, existing rows, indexes and an upgrade test.
  Use when a ticket adds or alters tables, columns or indexes in packages/core.
---

Purpose: an upgrade that keeps every existing database working, proven by a test.

1. Read the end of `MIGRATIONS` in `packages/core/src/db.ts`. Append a new template string as the last
   entry. Never edit or reorder an old one: `PRAGMA user_version` counts how many ran.
2. Write plain SQL for `db.exec`. `openDb` runs it inside `BEGIN IMMEDIATE`, sets `user_version` and
   commits; do not add your own transaction or `PRAGMA user_version`.
3. Existing rows: new columns need `NOT NULL DEFAULT ...` (or be nullable) so old rows stay valid. Backfill
   with `UPDATE` in the same entry. `ALTER TABLE` can add and drop columns; for anything else create a new
   table, copy, drop, rename. Keep `REFERENCES ... ON DELETE CASCADE` like the neighbours (`foreign_keys` is ON).
4. Indexes: add `CREATE INDEX` for every new lookup (filters, joins, `WHERE project_id = ?`). Check with
   `EXPLAIN QUERY PLAN <your query>` on a scratch db from `openDb` on a temp dir: expect
   `SEARCH ... USING INDEX`, not `SCAN`.
5. Code that reads the new shape goes in the matching `packages/core/src/*.ts`. The driver is `node:sqlite`
   (`DatabaseSync`, exported as `Db`): `db.prepare(...).get/all/run`; multi-statement writes use
   `transaction(db, ...)`.
6. Upgrade test in `packages/core/src/migrations.test.ts`: it builds a current db with data, undoes the
   newer steps (`DROP TABLE`, `ALTER TABLE ... DROP COLUMN`, `PRAGMA user_version = N`), reopens with
   `openDb` and asserts the defaults, `user_version === MIGRATIONS.length` and the backup
   `backups/bench.db.vN-<time>.bak`. Extend it, or add a test of the same shape, for your entry.
7. Update `docs/architecture.md` section 4 "Schema".
8. Run `pnpm --filter @test-bench/core test`, then `pnpm check`.

Checklist
- [ ] New entry appended last; old entries untouched
- [ ] Old rows get defaults or a backfill; the test shows it
- [ ] Index per new lookup, plan checked with `EXPLAIN QUERY PLAN`
- [ ] Upgrade test fails without the migration
- [ ] Schema docs updated

Pitfalls
- A db with a higher `user_version` is refused (`database-newer-than-app`): never lower or reuse a number.
- Dropping a column that an index or foreign key uses fails in SQLite; drop the index first.
- `openDb` already makes a `VACUUM INTO` backup before upgrading; do not add copy steps for safety.
- Keep direct `node:sqlite` imports in `db.ts` only (the module is renamed later, DEP0210).
- Read-only handles (`readOnly: true`, the MCP server) skip migrations: they must tolerate an older schema.
