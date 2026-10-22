---
name: api-route
description: >
  Adds or changes a Test Bench API route end to end: handler, access rule, error codes, tests and docs.
  Use when a ticket needs a new or changed endpoint in apps/server.
---

Purpose: a route that is validated, classified in `access.ts`, tested with refusals and documented.

1. Pick the file by area: `routes-management.ts` (cases, plans, cycles, defects, quarantine, tracker, ingest),
   `routes-accounts.ts` (users, roles, members), `routes-agent.ts`, `routes-dashboard.ts`, `routes-reports.ts`,
   `api.ts` (projects, suites, runs, environments, repositories). Do not start a new file for one route.
2. Add a `Route` tuple `[method, regex, handler, status?]`. Patterns: `^/api/v1/...$` with the file's `ID`
   (`([0-9a-f-]{36})`), `RUN`, `KEY` constants. Handler: `(c: ApiContext, params, request)`. Status 201 for
   create, 204 for delete or no body. Body via `readJson(r)` (`readBuffer` for uploads); query via
   `query(r)`, `number()`, `isoDate()` from `api.ts`.
3. Put logic and SQL in `packages/core`, not in the route. Validate there with `text`, `multilineText` and
   `throw new InputError(field, code)`. Several writes, or a write plus `audit(db, action, target, detail)`,
   go in one `transaction(db, ...)`.
4. Errors: `InputError` answers 400 `{error: code, field}`; `HttpError(status, code)` answers that status;
   `NotFoundError` is for missing rows. Reuse existing codes where they fit. For a new code, report it in
   your contract (code, field, meaning, suggested wording): the `MESSAGES` map in `apps/web/src/api.ts`
   belongs to the frontend, so do not edit it. An unmapped code shows "The request failed (code)."
5. Access rule in `apps/server/src/access.ts` `RULES`: `[methods, regex on the path after /api/v1/, need]`.
   Need is `user`, `internal`, `admin`, `view`, `view-internal` or a `Permission` from `packages/core`.
   First match wins, so place it before a broader rule. A new resource table goes in `TABLES` so
   `projectOf` finds its project. A new permission also belongs to core's `PERMISSIONS` and the role docs.
6. Policy test `access.test.ts`: it samples every route and fails when one falls to admin-only. Admin-only on
   purpose: add `"METHOD path"` to `ADMIN`. Add the route to `EXPECTED` when it is sensitive.
7. Lists: take `limit` and `offset` through `number()`; core clamps them (runs max 200, results 500) and
   returns `{ items, ... }`. Lists across projects filter by `visibleProjects(c)` (null means all).
   A list inside one project is already guarded by `authorize`.
8. Tests: `server.test.ts` (hosted flow with `login`, `as(cookie)`, `call`) or `management.test.ts` (local).
   Cover success, a 400 per input code, and refusals: no session 401, member without the permission 403,
   non-member 404, external account on a `view-internal` route 403. The test must fail without your change.
9. Local versus hosted (`docs/architecture.md` section 6): `c.user` is unset locally and `authorize` skips.
   Account-only routes wrap the handler with `hosted(...)` (404 locally). Local behaviour stays unchanged.
10. Update the route count in `docs/architecture.md` ("Enforcement", 114 today) and any docs the route touches.

Checklist
- [ ] Rule in `access.ts`; `access.test.ts` passes and would fail without it
- [ ] Input validated in core; writes in `transaction`; `audit` for security-relevant changes
- [ ] Refused-permission tests (401, 403, 404); local mode tests unchanged
- [ ] New error codes listed in the contract for the frontend
- [ ] `pnpm check`; `pnpm test:e2e` when the web app consumes the route

Pitfalls
- No rule means admin-only: members get 403 and the feature looks broken.
- A too-weak need on a read leaks across projects; secrets, members and repositories are `view-internal` or stricter.
- Session and Origin checks live in `server.ts` and `guard()` in `http.ts`; routes never handle them.
- Never return or log secret values; vault reads stay in the handlers that need them.
