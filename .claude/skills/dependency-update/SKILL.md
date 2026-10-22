---
name: dependency-update
description: >
  Upgrades or adds a dependency in the Test Bench pnpm workspace with the licence, notices and quality gates.
  Use when a ticket bumps a package or proposes a new one.
---

Purpose: a dependency change that is justified, compatible, permissively licensed and fully gated.

1. Need first: CLAUDE.md says no new dependency for a few lines. A new one needs a reason a few lines of
   code cannot meet; otherwise write the lines. Check what is installed: `pnpm -r list <name>`.
2. Find the owner package and its users: `pnpm why <name> -r`.
3. Read the changelog or release notes between the old and new version for breaking changes, the Node
   requirement (root `engines.node` is `>=24.15`) and licence changes. Name what you read in your report.
4. Change one package: `pnpm --filter <workspace-name> up <name>@<version>` or
   `pnpm --filter <workspace-name> add <name>@<version>` (`-D` for dev only). The workspace name is the
   `name` in its `package.json` (`@test-bench/...`). Pin the way that `package.json` already does for
   similar packages (for example Playwright is exact, others use `^`). Commit `pnpm-lock.yaml` with it.
   The package manager is `pnpm@9.15.9`, pinned with its `+sha512` hash in `packageManager`: a pnpm version
   change needs the new hash in the same commit (`deploy/README.md` section 1 step 6).
5. `pnpm licences` (`scripts/licence-check.mjs`) fails when a production dependency, direct or transitive,
   has a licence outside `ALLOWED` (MIT, ISC, Apache-2.0, BSD, 0BSD, ...). Do not widen `ALLOWED`
   yourself; report it to the EM for a PM decision.
6. `pnpm notices` regenerates `THIRD_PARTY_NOTICES.md` (`scripts/third-party-notices.mjs`). Include the
   result; `pnpm check` runs `pnpm notices --check` and fails when the file is stale.
7. Fix breakage in your own area only; a change that crosses owners goes back to the EM.
8. Run `pnpm check` (guard, licences, notices, typecheck, test, build). Run `pnpm test:e2e` when the
   change touches `apps/web`, `packages/ui`, the server, Playwright or the bundler.
9. Packages for auth, crypto, upload parsing, process spawning or the vault need a `security-reviewer`
   pass. Dev-only bumps skip it.

Checklist
- [ ] Reason stated; changelog read; breaking changes handled
- [ ] Version pinned per local convention; lockfile changed with it
- [ ] `pnpm licences` and `pnpm notices` pass; notices file updated
- [ ] `pnpm check` green; e2e run, or its skip explained
- [ ] No client, vendor or other testing product names added to tracked files

Pitfalls
- Run the scripts through pnpm (`pnpm licences`), not `node`: `licence-check.mjs` needs `npm_execpath`.
- Only production dependencies appear in the licence check and notices; moving a package between
  `dependencies` and `devDependencies` changes both.
- A Playwright bump may need a browser reinstall before `pnpm test:e2e`.
- `node:sqlite` is built in: never add a SQLite package.
- One dependency per change; no bulk `pnpm up -r --latest`.
