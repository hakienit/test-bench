import assert from "node:assert/strict";
import test from "node:test";
import { needOf } from "./access.ts";
import { routes } from "./api.ts";
import { accountRoutes } from "./routes-accounts.ts";
import { accessibilityRoutes } from "./routes-accessibility.ts";
import { agentRoutes } from "./routes-agent.ts";
import { artifactRoutes } from "./routes-artifacts.ts";
import { browserRoutes } from "./routes-browser.ts";
import { dashboardRoutes } from "./routes-dashboard.ts";
import { documentRoutes } from "./routes-documents.ts";
import { findingRoutes } from "./routes-findings.ts";
import { managementRoutes } from "./routes-management.ts";
import { notificationRoutes } from "./routes-notifications.ts";
import { reportRoutes } from "./routes-reports.ts";
import { reviewRoutes } from "./routes-review.ts";
import { scheduleRoutes } from "./routes-schedules.ts";
import { workbookRoutes } from "./routes-workbook.ts";

// One concrete path per route pattern, so every route the server has is checked against the policy.
function sample(pattern: RegExp): string {
  return pattern.source
    .replace(/^\^|\$$/g, "")
    .replaceAll("([0-9a-f-]{36})", "00000000-0000-4000-8000-000000000000")
    .replaceAll("(RUN-[0-9TZ]+-[A-F0-9]{8})", "RUN-20261021T000000Z-ABCDEF12")
    .replaceAll("([A-Za-z0-9-]{1,60})", "L01")
    .replaceAll("([0-9]{1,3})", "1")
    .replaceAll("([0-9]{1,5})", "1")
    .replaceAll("([0-9]{1,15})", "1")
    .replaceAll("([a-z-]{1,40})", "claude-text")
    .replaceAll("([0-9a-z-]{1,36})", "member")
    .replace(/\(([a-z-]+)\|[^)]*\)/g, "$1")
    .replaceAll("\\/", "/")
    .replace(/^\/api\/v1\//, "");
}

// Routes only admins may call. Everything else must be listed in access.ts explicitly.
const ADMIN = new Set([
  "POST projects",
  "DELETE projects/:id",
  "GET users",
  "POST users",
  "PATCH users/:id",
  "PUT users/:id/password",
  "POST roles",
  "PATCH roles/member",
  "DELETE roles/member",
  "GET audit",
  "PUT agent/settings",
  "POST agent/providers/claude-text/verify",
]);

// Spot checks of the permission matrix in docs/architecture.md.
const EXPECTED: Record<string, string> = {
  "GET projects": "user",
  "GET roles": "internal",
  "GET projects/:id": "view",
  "GET projects/:id/members": "view-internal",
  "PUT projects/:id/members": "members.manage",
  "GET projects/:id/secrets": "secrets.manage",
  "GET projects/:id/repositories": "view-internal",
  // TB-003 (criterion 68): connect, change and disconnect need settings.manage, install again either permission,
  // and the state codes are for every member, external accounts included.
  "POST projects/:id/repositories/connect": "settings.manage",
  "PUT repositories/:id/git": "settings.manage",
  "DELETE repositories/:id/git": "settings.manage",
  "POST repositories/:id/git/jobs": "runs.start,settings.manage",
  "GET projects/:id/repository-states": "view",
  "GET projects/:id/ingest-tokens": "integrations.manage",
  "PATCH projects/:id": "settings.manage",
  "POST projects/:id/suites": "suites.manage",
  "POST suites/:id/runs": "runs.start",
  "POST runs/RUN/cancel": "runs.start",
  "GET runs/RUN/report": "view",
  "POST projects/:id/cases/import": "cases.write",
  "POST cycles/:id/results": "manual.execute",
  // TB-051b: one item with its history is a read for every member, external accounts included (names are nulled by the handler).
  "GET cycles/:id/items/:id": "view",
  "PUT projects/:id/quarantine": "quarantine.manage",
  // TB-079a: the marks on a failure row read both lists; they name owners and reasons, so external accounts never read them.
  "GET projects/:id/quarantine": "view-internal",
  "GET projects/:id/defects": "view-internal",
  "POST projects/:id/defects": "defects.write",
  "POST projects/:id/defects/create": "defects.write",
  "GET projects/:id/jobs": "ai.use",
  // TB-054b (criteria 3, 5): the environments the authoring job may use; local mode only, but the rule answers first (403 for an account without ai.use
  // and for an external account, 404 for a non-member) and the handler answers 404 on a hosted instance.
  "GET projects/:id/authoring-environments": "ai.use",
  "POST jobs/:id/push": "ai.deliver",
  // TB-032: the shared-folder routes are local-mode only; in hosted mode every signed-in account reaches the handler, which answers 404.
  "GET tester": "user",
  "PUT projects/:id/share": "user",
  "POST projects/:id/share/sync": "user",
  "POST share/join": "user",
  // TB-057: the sample project is local mode only; every signed-in account reaches the handler, which answers 404 on a hosted instance.
  "POST sample-project": "user",
  // TB-042: GitLab clone is local mode only; every account reaches the handler, which answers 404 on a hosted instance.
  "GET git-setup": "user",
  "POST folder-picker": "user",
  "POST projects/:id/repositories/clone": "user",
  "POST repositories/:id/clone/cancel": "user",
  // TB-095: the repository setup (install after a clone or update) is local mode only; every account reaches the handler, which answers 404 on a hosted instance.
  "POST repositories/:id/setup": "user",
  "POST repositories/:id/setup/cancel": "user",
  "GET settings/repository-setup": "user",
  "PUT settings/repository-setup": "user",
  // TB-074 AC39: starter tests are local mode only; every account reaches the handler, which answers 404 on a hosted instance.
  "POST environments/:id/starter-tests": "user",
  // TB-046: notifications are local mode only; every signed-in account reaches the handler, which answers 404 on a hosted instance.
  "GET notifications": "user",
  "GET notifications/settings": "user",
  "PUT notifications/settings": "user",
  "POST notifications/1/read": "user",
  "POST notifications/read-all": "user",
  // TB-078 AC10, AC11: schedules are local mode only; the rule is `user` (not suites.manage), so every account reaches the handler and a hosted
  // one gets 404 before any permission could answer 403.
  "GET suites/:id/schedule": "user",
  "PUT suites/:id/schedule": "user",
  // TB-054a (criteria 56, 61): the test account is local mode only too, but its rule is `settings.manage`, not `user` as in TB-078: the spec
  // wants 403 for a member without it and for an external account, so the rule answers first and the handler answers 404 on a hosted instance.
  "GET environments/:id/test-account": "settings.manage",
  "PUT environments/:id/test-account": "settings.manage",
  "DELETE environments/:id/test-account": "settings.manage",
  // TB-054a-2 (criteria 71, 72): the sign-in check is local mode only as well; same rule as the test account, for the same reason (403, then 404).
  "POST environments/:id/test-account/check": "settings.manage",
  // TB-054a (criteria 54-56): the AI budget ceiling is on both modes; the read is internal (the generic `view` rule would admit external accounts).
  "PUT projects/:id/ai-budget": "settings.manage",
  "GET projects/:id/ai-budget": "view-internal",
  // TB-059 AC22: evidence reads are for internal members; writes follow manual.execute and runs.start.
  "GET runs/RUN/artifacts": "view-internal",
  "DELETE runs/RUN/artifacts/:id": "runs.start",
  "POST cycles/:id/items/:id/artifacts": "manual.execute",
  "DELETE cycles/:id/artifacts/:id": "manual.execute",
  "GET artifacts/:id": "view-internal",
  "POST artifacts/:id/open": "view-internal",
  // TB-051c: the runner's list of one item's evidence is an internal read, so an external account gets 403 (child of the `view` item route).
  "GET cycles/:id/items/:id/artifacts": "view-internal",
  // TB-052 AC43 (052a part): the case page's automated steps need no new rule line; reading is `view`.
  "GET cases/:id/automated": "view",
  // TB-052 AC43 (052b part): the live picture is internal only, and the generic runs read rule above it still answers `view`.
  "GET runs/RUN/frame": "view-internal",
  "GET runs/RUN/results": "view",
  // TB-053: the manual browser is local and desktop only (every account reaches the handler, which answers 404); a capture needs manual.execute.
  "GET browser": "user",
  "POST browser": "user",
  "POST cycles/:id/items/:id/capture": "manual.execute",
  // TB-051d: adding cases, removing an unrun item and assigning items follow manual.execute (a Viewer or external account gets 403).
  "POST cycles/:id/items": "manual.execute",
  "DELETE cycles/:id/items/:id": "manual.execute",
  "PUT cycles/:id/assignee": "manual.execute",
  // TB-058a: loading a document and confirming its requirements follow cases.write; documents and requirement text are internal reads
  // (the generic requirement-list rule below stays `view`, so an external account gets blanked fields there and 403 here).
  "POST projects/:id/documents/extract": "cases.write",
  "PUT projects/:id/documents/previews/:id": "cases.write",
  "POST projects/:id/documents/previews/:id/confirm": "cases.write",
  "GET projects/:id/documents": "view-internal",
  "GET requirements/:id": "view-internal",
  // TB-058b: generating cases from a document and reading its proposals follow ai.use (the generic project-read rule would let any member, external accounts included, read proposals).
  "POST projects/:id/generations": "ai.use",
  "POST projects/:id/generations/estimate": "ai.use",
  "GET projects/:id/proposals": "ai.use",
  // TB-061a: the automatic case review reads case text and requirement text, so it is internal only (the generic `view` rules would admit external accounts).
  "GET cases/:id/checks": "view-internal",
  "GET projects/:id/checks": "view-internal",
  // TB-061b (ADR 0047): flows and a case's flow mapping name requirements and cases, so reads are internal only; writes follow cases.write.
  "GET projects/:id/flows": "view-internal",
  "POST projects/:id/flows": "cases.write",
  "GET flows/:id": "view-internal",
  "PUT flows/:id": "cases.write",
  "DELETE flows/:id": "cases.write",
  "GET cases/:id/flow-link": "view-internal",
  "PUT cases/:id/flow-link": "cases.write",
  "DELETE cases/:id/flow-link": "cases.write",
  // TB-058c (ADR 0050): accepting a draft writes a case, so it needs ai.use and cases.write (all of); rejecting and the report follow ai.use;
  // the matrix shows requirements and cases, so it is an internal read.
  "POST proposals/:id/accept": "all:ai.use,cases.write",
  "POST proposals/:id/reject": "ai.use",
  "POST projects/:id/proposals/accept-clean": "all:ai.use,cases.write",
  "GET jobs/:id/report": "ai.use",
  "GET projects/:id/documents/:id/coverage": "view-internal",
  // TB-058d (ADR 0051): a version upload and "still valid" write cases or requirements (cases.write); the flags name cases and requirements, so internal reads
  // (the generic project-read rule would let an external account see them).
  "POST projects/:id/documents/:id/versions/extract": "cases.write",
  "GET projects/:id/review-flags": "view-internal",
  "POST cases/:id/review-flags/clear": "cases.write",
  // TB-073 (ADR 0057) AC9: editing the gate rules is a settings write, overriding a failed gate follows quarantine.manage;
  // reading the gate and its rules stays `view` (external accounts read them, the handler nulls the names).
  "PUT projects/:id/gate-rules": "settings.manage",
  "POST runs/RUN/gate/override": "quarantine.manage",
  "GET runs/RUN/gate": "view",
  // TB-077 AC24: the Performance panel read is `view`, like the gate read next to it.
  "GET runs/RUN/performance": "view",
  // TB-082 AC14, AC38: importing a load summary follows runs.start (no new permission); the panel read is `view`.
  "POST runs/RUN/load": "runs.start",
  "GET runs/RUN/load": "view",
  // TB-080a AC18, AC29: importing an accessibility scan follows runs.start too; the panel read is `view`.
  "POST runs/RUN/accessibility": "runs.start",
  "GET runs/RUN/accessibility": "view",
  // TB-075 AC61: editing plan fields follows manual.execute, like creating and deleting a plan; reading one plan stays `view`.
  "PATCH plans/:id": "manual.execute",
  "GET plans/:id": "view",
  "POST projects/:id/plans": "manual.execute",
  "DELETE plans/:id": "manual.execute",
  // TB-075b AC61: freezing a baseline and creating a revision follow manual.execute; the baseline read stays `view` (external accounts read it, the handler nulls the name).
  "POST plans/:id/baseline": "manual.execute",
  "POST plans/:id/revisions": "manual.execute",
  "GET plans/:id/baseline": "view",
  // TB-075c AC61: the release decision follows quarantine.manage, like a gate override; the readiness read stays `view`.
  "POST plans/:id/decision": "quarantine.manage",
  "GET plans/:id/readiness": "view",
  // TB-059b: the case, project and defect evidence lists and the bundle are internal reads (the generic `view` rules would admit external
  // accounts); attaching evidence to a defect follows defects.write.
  "GET cases/:id/artifacts": "view-internal",
  "GET projects/:id/artifacts": "view-internal",
  "GET defects/:id/artifacts": "view-internal",
  "POST defects/:id/artifacts": "defects.write",
  "GET runs/RUN/results/1/bundle": "view-internal",
  // TB-059c (ADR 0064): accepting a visual baseline answers evidence bytes and records a decision, so it needs suites.manage.
  "POST runs/RUN/baselines": "suites.manage",
  // TB-083a AC20-22: the flaky rate reads are for every member, external accounts included; the generic project-read rule answers them.
  "GET projects/:id/flaky-rates": "view",
  "GET projects/:id/flaky-trend": "view",
  // TB-081a AC40: findings are uploader text, so reads are internal-only (not the generic `view`, which external accounts pass).
  "GET projects/:id/findings": "view-internal",
  "POST projects/:id/findings/import": "defects.write",
  "GET findings/:id": "view-internal",
  "PATCH findings/:id": "defects.write",
  "POST findings/:id/status": "defects.write",
  "POST findings/:id/accept-risk": "quarantine.manage",
  // TB-055a (ADR 0072): the workbook source is local mode only; the rule is `user`, so every account reaches the handler and a hosted
  // one gets 404 before any permission could answer 403.
  "GET projects/:id/workbook": "user",
  "PUT projects/:id/workbook": "user",
  "DELETE projects/:id/workbook": "user",
  "GET projects/:id/workbook/headers": "user",
  "PUT projects/:id/workbook/mapping": "user",
  "POST projects/:id/workbook/preview": "user",
  "POST projects/:id/workbook/picker": "user",
  // TB-055b (ADR 0073): apply is local mode only as well; the same rule.
  "POST projects/:id/workbook/apply": "user",
  // TB-080b (ADR 0071): the matrix, its detail and the evidence file are internal reads (the generic `view` rules would admit external
  // accounts); the pin follows settings.manage, results and evidence follow manual.execute; the report is `view` (the handler withholds names).
  "GET projects/:id/accessibility": "view-internal",
  "GET projects/:id/accessibility/detail": "view-internal",
  "GET projects/:id/accessibility/evidence/:id": "view-internal",
  "PUT projects/:id/accessibility/target": "settings.manage",
  "POST projects/:id/accessibility/results": "manual.execute",
  "POST projects/:id/accessibility/evidence": "manual.execute",
  "DELETE projects/:id/accessibility/evidence/:id": "manual.execute",
  "GET projects/:id/accessibility/report": "view",
};

// A need that every permission must meet is `{ all: [...] }`; a list stays any-of.
const shown = (need: unknown): string =>
  Array.isArray(need) ? need.join(",") : typeof need === "object" && need !== null ? "all:" + (need as { all: string[] }).all.join(",") : String(need);

test("every API route has an explicit rule; admin-only routes are exactly the listed ones", () => {
  const seen: string[] = [];
  for (const [method, pattern] of [...routes, ...accountRoutes, ...managementRoutes, ...agentRoutes, ...dashboardRoutes, ...reportRoutes, ...artifactRoutes, ...browserRoutes, ...documentRoutes, ...reviewRoutes, ...notificationRoutes, ...scheduleRoutes, ...findingRoutes, ...accessibilityRoutes, ...workbookRoutes]) {
    const path = sample(pattern);
    const name = method + " " + path.replaceAll("00000000-0000-4000-8000-000000000000", ":id").replace(/RUN-\w+-\w+/, "RUN");
    const need = needOf(method, path);
    seen.push(name);
    if (ADMIN.has(name)) assert.equal(need, "admin", name);
    else assert.notEqual(need, "admin", name + " falls through to admin-only: add a rule in access.ts");
    // A need that any of several permissions meets is a list; it is compared as "a,b".
    if (EXPECTED[name]) assert.equal(shown(need), EXPECTED[name], name);
  }
  for (const name of [...ADMIN, ...Object.keys(EXPECTED)]) assert.ok(seen.includes(name), name + " is not a route any more");
});

test("TB-058c: the all-of need is an object with both permissions; lists elsewhere stay any-of, and the proposal rules come before the generic project reads", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.deepEqual(needOf("POST", `proposals/${id}/accept`), { all: ["ai.use", "cases.write"] });
  assert.deepEqual(needOf("POST", `projects/${id}/proposals/accept-clean`), { all: ["ai.use", "cases.write"] });
  assert.deepEqual(needOf("POST", `repositories/${id}/git/jobs`), ["runs.start", "settings.manage"]);
  // The matrix would otherwise fall to the generic `view` GET rule, which admits external accounts.
  assert.equal(needOf("GET", `projects/${id}/documents/${id}/coverage`), "view-internal");
  assert.equal(needOf("GET", `jobs/${id}/report`), "ai.use");
  // TB-058d: the flags and the clear rule come before the generic project and case rules.
  assert.equal(needOf("GET", `projects/${id}/review-flags`), "view-internal");
  assert.equal(needOf("POST", `cases/${id}/review-flags/clear`), "cases.write");
  assert.equal(needOf("POST", `projects/${id}/documents/${id}/versions/extract`), "cases.write");
  assert.equal(needOf("GET", `cases/${id}/review-flags/clear`), "admin", "another method is not opened");
  assert.equal(needOf("GET", `projects/${id}/documents/${id}/versions/extract`), "admin");
  // Other methods on the same paths are not opened by these rules.
  assert.equal(needOf("GET", `proposals/${id}/accept`), "admin");
  assert.equal(needOf("DELETE", `proposals/${id}/reject`), "admin");
  assert.equal(needOf("POST", `jobs/${id}/report`), "admin");
});

test("TB-073 AC9: gate rules and the override have their own rules, ahead of the generic reads; other methods are not opened", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const run = "RUN-20261021T000000Z-ABCDEF12";
  assert.equal(needOf("GET", `projects/${id}/gate-rules`), "view");
  assert.equal(needOf("GET", `projects/${id}/gate-rules/history`), "view");
  assert.equal(needOf("PUT", `projects/${id}/gate-rules`), "settings.manage");
  assert.equal(needOf("POST", `runs/${run}/gate/override`), "quarantine.manage");
  assert.equal(needOf("GET", `runs/${run}/gate`), "view");
  // No other method on these paths: a PATCH, DELETE or POST of the rules, a GET, PUT or DELETE of the override fall to admin-only.
  assert.equal(needOf("POST", `projects/${id}/gate-rules`), "admin");
  assert.equal(needOf("PATCH", `projects/${id}/gate-rules`), "admin");
  assert.equal(needOf("DELETE", `projects/${id}/gate-rules`), "admin");
  assert.equal(needOf("PUT", `projects/${id}/gate-rules/history`), "admin");
  assert.equal(needOf("GET", `runs/${run}/gate/override`), "admin");
  assert.equal(needOf("PUT", `runs/${run}/gate/override`), "admin");
  assert.equal(needOf("DELETE", `runs/${run}/gate/override`), "admin");
});

test("TB-075 AC61: a PATCH of a plan needs manual.execute; the plan reads stay `view`; the other methods and paths are not opened by it", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(needOf("PATCH", `plans/${id}`), "manual.execute");
  assert.equal(needOf("GET", `plans/${id}`), "view");
  assert.equal(needOf("DELETE", `plans/${id}`), "manual.execute");
  assert.equal(needOf("GET", `projects/${id}/plans`), "view");
  assert.equal(needOf("POST", `projects/${id}/plans`), "manual.execute");
  // Another method or a longer path falls to admin-only until its own rule exists.
  assert.equal(needOf("PUT", `plans/${id}`), "admin");
  assert.equal(needOf("PATCH", `projects/${id}/plans`), "admin");
  assert.equal(needOf("PATCH", `plans/${id}/extra`), "admin");
  assert.equal(needOf("PATCH", `cycles/${id}`), "admin", "the rule is for plans only");
});

test("TB-075b AC61: the baseline and revision routes have their own rules; the baseline read stays `view`; other methods and paths are not opened", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(needOf("POST", `plans/${id}/baseline`), "manual.execute");
  assert.equal(needOf("POST", `plans/${id}/revisions`), "manual.execute");
  assert.equal(needOf("GET", `plans/${id}/baseline`), "view");
  // No way to change or remove a baseline: these fall to admin-only, so no role holds them.
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `plans/${id}/baseline`), "admin", method + " baseline");
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `plans/${id}/revisions`), "admin", method + " revisions");
  assert.equal(needOf("POST", `plans/${id}/baseline/extra`), "admin");
  assert.equal(needOf("POST", `cycles/${id}/baseline`), "admin", "the rules are for plans only");
});

test("TB-075c AC61: the decision route needs quarantine.manage and nothing weaker; the readiness read stays `view`; no method changes or removes a decision; other paths are not opened", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(needOf("POST", `plans/${id}/decision`), "quarantine.manage");
  assert.equal(needOf("GET", `plans/${id}/readiness`), "view");
  // A decision is never changed or removed: these fall to admin-only, so no role holds them.
  // (A GET matches the generic plan read and has no handler: it answers 404.)
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `plans/${id}/decision`), "admin", method + " decision");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `plans/${id}/readiness`), "admin", method + " readiness");
  assert.equal(needOf("POST", `plans/${id}/decision/extra`), "admin");
  assert.equal(needOf("POST", `cycles/${id}/decision`), "admin", "the rule is for plans only");
  assert.notEqual(needOf("POST", `plans/${id}/decision`), "manual.execute", "a Member (manual.execute) does not decide");
});

test("TB-077 AC24, AC24a: the performance read needs `view` and nothing weaker; no other method opens it; the run reads keep their rules", () => {
  const run = "RUN-20261021T000000Z-ABCDEF12";
  assert.equal(needOf("GET", `runs/${run}/performance`), "view");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `runs/${run}/performance`), "admin", method + " performance");
  assert.equal(needOf("GET", `runs/${run}/performance/extra`), "admin");
  for (const tail of ["", "/results", "/events", "/compare", "/gate", "/report"]) assert.equal(needOf("GET", `runs/${run}${tail}`), "view", "GET runs/RUN" + tail);
  assert.equal(needOf("POST", `runs/${run}/cancel`), "runs.start");
});

test("TB-082 AC14, AC22, AC38: the load import needs runs.start and the read needs view, nothing weaker; no other method opens them; the neighbours and the token path keep their rules", () => {
  const run = "RUN-20261021T000000Z-ABCDEF12";
  assert.equal(needOf("POST", `runs/${run}/load`), "runs.start");
  assert.equal(needOf("GET", `runs/${run}/load`), "view");
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `runs/${run}/load`), "admin", method + " load");
  assert.equal(needOf("GET", `runs/${run}/load/extra`), "admin");
  assert.equal(needOf("POST", `runs/${run}/loads`), "admin");
  assert.equal(needOf("POST", `runs/${run}/cancel`), "runs.start");
  assert.equal(needOf("POST", `runs/${run}/rerun-failed`), "runs.start");
  assert.equal(needOf("GET", `runs/${run}/performance`), "view");
  // The token path never reaches handleApi; a session asking for it falls to the admin-only rule, so no member permission opens it.
  assert.equal(needOf("POST", "ingest/load"), "admin");
  // The gate-rule save keeps settings.manage (AC22): the new key adds no route and no rule.
  assert.equal(needOf("PUT", "projects/00000000-0000-4000-8000-000000000000/gate-rules"), "settings.manage");
});

test("TB-080a AC18, AC29: the accessibility import needs runs.start and the read needs view, nothing weaker; no other method opens them; the neighbours and the fourth token path keep their rules", () => {
  const run = "RUN-20261021T000000Z-ABCDEF12";
  assert.equal(needOf("POST", `runs/${run}/accessibility`), "runs.start");
  assert.equal(needOf("GET", `runs/${run}/accessibility`), "view");
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `runs/${run}/accessibility`), "admin", method + " accessibility");
  assert.equal(needOf("GET", `runs/${run}/accessibility/extra`), "admin");
  assert.equal(needOf("POST", `runs/${run}/accessibilities`), "admin");
  assert.equal(needOf("POST", `runs/${run}/load`), "runs.start");
  assert.equal(needOf("GET", `runs/${run}/load`), "view");
  assert.equal(needOf("POST", `runs/${run}/cancel`), "runs.start");
  // The token path never reaches handleApi; a session asking for it falls to the admin-only rule, so no member permission opens it.
  assert.equal(needOf("POST", "ingest/accessibility"), "admin");
  assert.equal(needOf("GET", "ingest/accessibility"), "admin");
  for (const path of ["ingest", "ingest/load", "ingest/findings"]) assert.equal(needOf("POST", path), "admin", path);
  // The gate-rule save keeps settings.manage: the new key adds no route and no rule.
  assert.equal(needOf("PUT", "projects/00000000-0000-4000-8000-000000000000/gate-rules"), "settings.manage");
});

test("TB-081a AC40: findings reads are view-internal (never the generic view), the writes need defects.write and quarantine.manage; no other method opens them; the token path stays admin-only", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(needOf("GET", `projects/${id}/findings`), "view-internal", "not the generic `view` that external accounts pass");
  assert.equal(needOf("GET", `findings/${id}`), "view-internal");
  assert.equal(needOf("POST", `projects/${id}/findings/import`), "defects.write");
  assert.equal(needOf("PATCH", `findings/${id}`), "defects.write");
  assert.equal(needOf("POST", `findings/${id}/status`), "defects.write");
  assert.equal(needOf("POST", `findings/${id}/accept-risk`), "quarantine.manage");
  assert.notEqual(needOf("POST", `findings/${id}/accept-risk`), "defects.write", "defects.write does not accept a risk");
  // No way to delete, replace or create a finding by hand, and no other method on these paths: they fall to admin-only.
  for (const method of ["PUT", "DELETE", "POST"]) assert.equal(needOf(method, `findings/${id}`), "admin", method + " finding");
  for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
    assert.equal(needOf(method, `findings/${id}/status`), "admin", method + " status");
    assert.equal(needOf(method, `findings/${id}/accept-risk`), "admin", method + " accept-risk");
  }
  // (A GET of the import path matches the generic project read and has no handler: it answers 404, as for the plan decision.)
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `projects/${id}/findings/import`), "admin", method + " import");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `projects/${id}/findings`), "admin", method + " list");
  assert.equal(needOf("GET", `findings/${id}/history`), "admin");
  assert.equal(needOf("POST", `findings/${id}/status/extra`), "admin");
  assert.equal(needOf("GET", `findings`), "admin");
  // The CI token path never reaches handleApi; a session asking for it falls to the admin-only rule.
  assert.equal(needOf("POST", "ingest/findings"), "admin");
  assert.equal(needOf("GET", "ingest/findings"), "admin");
  assert.equal(needOf("POST", "ingest/load"), "admin");
  // A neighbour keeps its rule: the generic reads still admit external accounts.
  assert.equal(needOf("GET", `projects/${id}/gate-rules`), "view");
  assert.equal(needOf("GET", `projects/${id}/flaky-rates`), "view");
});

test("TB-080b B4, B10, B15, B25: the matrix rules come before the generic project reads; the report stays `view`; no other method opens a matrix path", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const base = `projects/${id}/accessibility`;
  // The generic `GET projects/:id/<word>/<word>` rule would answer `view` and open the matrix to external accounts.
  assert.equal(needOf("GET", base), "view-internal", "matrix");
  assert.equal(needOf("GET", `${base}/detail`), "view-internal", "detail");
  assert.equal(needOf("GET", `${base}/evidence/${id}`), "view-internal", "evidence file");
  assert.notEqual(needOf("GET", base), needOf("GET", `projects/${id}/gate-rules`), "the matrix is not the generic project read");
  assert.equal(needOf("GET", `${base}/report`), "view", "the report is the one matrix read an external account has");
  assert.equal(needOf("PUT", `${base}/target`), "settings.manage");
  assert.equal(needOf("POST", `${base}/results`), "manual.execute");
  assert.equal(needOf("POST", `${base}/evidence`), "manual.execute");
  assert.equal(needOf("DELETE", `${base}/evidence/${id}`), "manual.execute");
  // The matrix path takes no write; other methods on the sub paths are not opened (they fall to admin-only, so no role holds them).
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, base), "admin", method + " matrix");
  for (const method of ["POST", "PATCH", "DELETE"]) assert.equal(needOf(method, `${base}/target`), "admin", method + " target");
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `${base}/results`), "admin", method + " results");
  // (A GET of the target, results or upload path matches the generic project read and has no handler: it answers 404, as for the findings import.)
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `${base}/evidence`), "admin", method + " evidence upload path");
  for (const method of ["POST", "PUT", "PATCH"]) assert.equal(needOf(method, `${base}/evidence/${id}`), "admin", method + " evidence file");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(needOf(method, `${base}/report`), "admin", method + " report");
    assert.equal(needOf(method, `${base}/detail`), "admin", method + " detail");
  }
  // No weaker permission opens the writes, and the neighbours keep their rules.
  assert.notEqual(needOf("PUT", `${base}/target`), "manual.execute", "recording does not pin");
  assert.equal(needOf("GET", `projects/${id}/gate-rules`), "view");
  assert.equal(needOf("GET", `projects/${id}/findings`), "view-internal");
});

test("TB-046: the notification routes have their own rules, open to every account (the handler answers 404 on hosted); other methods and paths fall to admin-only", () => {
  assert.equal(needOf("GET", "notifications"), "user");
  assert.equal(needOf("GET", "notifications/settings"), "user");
  assert.equal(needOf("PUT", "notifications/settings"), "user");
  assert.equal(needOf("POST", "notifications/12/read"), "user");
  assert.equal(needOf("POST", "notifications/read-all"), "user");
  // No way to create, delete or edit a notification by hand; ids are digits only and at most 15.
  for (const [method, path] of [["POST", "notifications"], ["DELETE", "notifications"], ["DELETE", "notifications/1"], ["PUT", "notifications/1/read"], ["GET", "notifications/1/read"], ["POST", "notifications/settings"],
    ["DELETE", "notifications/settings"], ["GET", "notifications/read-all"], ["PUT", "notifications/read-all"], ["POST", "notifications/x/read"], ["POST", "notifications/1234567890123456/read"], ["POST", "notifications/1/read/extra"]] as const)
    assert.equal(needOf(method, path), "admin", method + " " + path);
});

test("TB-074 AC39: the starter-tests route has its own rule, open to every account (the handler answers 404 on hosted); other methods and paths fall to admin-only", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(needOf("POST", `environments/${id}/starter-tests`), "user");
  // Without the rule the route would fall to the admin-only default; these show that default still applies around it.
  assert.equal(needOf("GET", `environments/${id}/starter-tests`), "admin");
  assert.equal(needOf("DELETE", `environments/${id}/starter-tests`), "admin");
  assert.equal(needOf("POST", `environments/${id}/starter-tests/extra`), "admin");
});

test("TB-059b AC22: the evidence list, gallery, defect and bundle routes are view-internal, never the generic `view`; attach needs defects.write; other methods and paths are not opened", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const run = "RUN-20261021T000000Z-ABCDEF12";
  for (const path of [`cases/${id}/artifacts`, `projects/${id}/artifacts`, `defects/${id}/artifacts`, `runs/${run}/results/0/bundle`, `runs/${run}/results/99999/bundle`])
    assert.equal(needOf("GET", path), "view-internal", "GET " + path);
  assert.equal(needOf("POST", `defects/${id}/artifacts`), "defects.write");
  // The generic reads beside them stay `view`: the new rules are what make these internal.
  assert.equal(needOf("GET", `cases/${id}`), "view");
  assert.equal(needOf("GET", `defects/${id}`), "view");
  assert.equal(needOf("GET", `projects/${id}/cases`), "view");
  // No other method, and no longer seq than the contract's five digits, is opened.
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(needOf(method, `cases/${id}/artifacts`), "admin", method + " case list");
    assert.equal(needOf(method, `projects/${id}/artifacts`), "admin", method + " gallery");
    assert.equal(needOf(method, `runs/${run}/results/1/bundle`), "admin", method + " bundle");
  }
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `defects/${id}/artifacts`), "admin", method + " defect evidence (no detach route)");
  assert.equal(needOf("GET", `runs/${run}/results/100000/bundle`), "admin", "six digits");
  assert.equal(needOf("GET", `runs/${run}/results/x/bundle`), "admin");
  assert.equal(needOf("GET", `runs/${run}/results/1/bundle/extra`), "admin");
  assert.equal(needOf("GET", `cases/${id}/artifacts/extra`), "admin");
});

test("TB-079a: the quarantine and defect lists are view-internal; the writes keep their permissions; the single-defect read stays `view`; other methods are not opened", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(needOf("GET", `projects/${id}/quarantine`), "view-internal");
  assert.equal(needOf("GET", `projects/${id}/defects`), "view-internal");
  assert.equal(needOf("PUT", `projects/${id}/quarantine`), "quarantine.manage");
  assert.equal(needOf("DELETE", `projects/${id}/quarantine/L01`), "quarantine.manage");
  assert.equal(needOf("POST", `projects/${id}/defects`), "defects.write");
  assert.equal(needOf("POST", `projects/${id}/defects/create`), "defects.write");
  assert.equal(needOf("GET", `defects/${id}`), "view");
  for (const method of ["POST", "PATCH", "DELETE"]) assert.equal(needOf(method, `projects/${id}/quarantine`), "admin", method + " quarantine list");
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `projects/${id}/defects`), "admin", method + " defect list");
});

test("TB-061b AC47: the flow rules sit ahead of the generic reads (an external account must not read a flow); other methods and longer paths stay admin-only", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  // Without the rule order, GET projects/:id/flows would match the generic project read, which admits external accounts.
  assert.equal(needOf("GET", `projects/${id}/flows`), "view-internal");
  assert.equal(needOf("GET", `flows/${id}`), "view-internal");
  assert.equal(needOf("GET", `cases/${id}/flow-link`), "view-internal");
  assert.equal(needOf("POST", `projects/${id}/flows`), "cases.write");
  for (const method of ["PUT", "DELETE"]) {
    assert.equal(needOf(method, `flows/${id}`), "cases.write", method + " flow");
    assert.equal(needOf(method, `cases/${id}/flow-link`), "cases.write", method + " link");
  }
  // The generic case read beside the new one stays `view`: the new rule is what makes the link internal.
  assert.equal(needOf("GET", `cases/${id}`), "view");
  assert.notEqual(needOf("GET", `cases/${id}/flow-link`), "admin");
  // No other method and no longer path is opened.
  for (const path of [`flows/${id}`, `cases/${id}/flow-link`, `projects/${id}/flows`]) {
    assert.equal(needOf("PATCH", path), "admin", "PATCH " + path);
  }
  assert.equal(needOf("POST", `flows/${id}`), "admin");
  assert.equal(needOf("POST", `cases/${id}/flow-link`), "admin");
  assert.equal(needOf("PUT", `projects/${id}/flows`), "admin");
  assert.equal(needOf("DELETE", `projects/${id}/flows`), "admin");
  assert.equal(needOf("GET", `flows/${id}/x`), "admin");
  assert.equal(needOf("GET", `cases/${id}/flow-link/x`), "admin");
  assert.equal(needOf("GET", `projects/${id}/flows/${id}`), "admin");
});

test("TB-059c AC62: accepting a baseline needs suites.manage and nothing weaker; no other method or path is opened; the run reads keep their rules", () => {
  const run = "RUN-20261021T000000Z-ABCDEF12";
  assert.equal(needOf("POST", `runs/${run}/baselines`), "suites.manage");
  // Not the run-start permission a Member holds, and not the evidence read.
  assert.notEqual(needOf("POST", `runs/${run}/baselines`), "runs.start");
  assert.notEqual(needOf("POST", `runs/${run}/baselines`), "view-internal");
  // No read, change or removal of a baseline set: these fall to admin-only, so no role holds them.
  for (const method of ["GET", "PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `runs/${run}/baselines`), "admin", method + " baselines");
  assert.equal(needOf("POST", `runs/${run}/baselines/extra`), "admin");
  assert.equal(needOf("POST", `runs/${run}/results/1/baselines`), "admin");
  assert.equal(needOf("GET", `runs/${run}/artifacts`), "view-internal", "the run evidence read is unchanged");
  assert.equal(needOf("POST", `runs/${run}/cancel`), "runs.start");
});

test("TB-078 AC10, AC11: both schedule methods are `user` (so a hosted account reaches the 404 handler, never a 403), ahead of the generic suite read", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(needOf("GET", `suites/${id}/schedule`), "user");
  assert.equal(needOf("PUT", `suites/${id}/schedule`), "user");
  assert.notEqual(needOf("GET", `suites/${id}/schedule`), "view", "the generic suite read must not answer first");
  assert.equal(needOf("POST", `suites/${id}/schedule`), "admin", "no other method is opened");
});

test("TB-055a AC57: every workbook method is `user` (a hosted account reaches the 404 handler, never a 403), ahead of the generic project rules; no other method is opened", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  const base = `projects/${id}/workbook`;
  for (const method of ["GET", "PUT", "DELETE"]) assert.equal(needOf(method, base), "user", method + " source");
  assert.equal(needOf("GET", `${base}/headers`), "user");
  assert.equal(needOf("PUT", `${base}/mapping`), "user");
  assert.equal(needOf("POST", `${base}/preview`), "user");
  assert.equal(needOf("POST", `${base}/picker`), "user");
  assert.equal(needOf("POST", `${base}/apply`), "user", "TB-055b: apply");
  // The generic `GET projects/:id/<word>` read would admit every account (and an external one) before the local-only handler answers.
  assert.notEqual(needOf("GET", base), "view", "the generic project read must not answer first");
  assert.notEqual(needOf("GET", `${base}/headers`), "view", "the generic project read must not answer first");
  for (const method of ["POST", "PATCH"]) assert.equal(needOf(method, base), "admin", method + " source");
  // (A GET of mapping or picker matches the generic project read and has no handler: it answers 404.)
  for (const method of ["POST", "PATCH", "DELETE"]) assert.equal(needOf(method, `${base}/mapping`), "admin", method + " mapping");
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `${base}/preview`), "admin", method + " preview");
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `${base}/picker`), "admin", method + " picker");
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `${base}/apply`), "admin", method + " apply");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `${base}/headers`), "admin", method + " headers");
});

test("TB-054a AC56, AC61: the test account needs settings.manage on all three methods (not `user`), the ceiling read is view-internal and its write settings.manage; no other method or path is opened", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  for (const method of ["GET", "PUT", "DELETE"]) assert.equal(needOf(method, `environments/${id}/test-account`), "settings.manage", method + " test account");
  assert.equal(needOf("GET", `projects/${id}/ai-budget`), "view-internal");
  assert.equal(needOf("PUT", `projects/${id}/ai-budget`), "settings.manage");
  // The generic `GET projects/:id/<word>` read would admit an external account.
  assert.notEqual(needOf("GET", `projects/${id}/ai-budget`), "view", "the generic project read must not answer first");
  for (const method of ["POST", "PATCH"]) assert.equal(needOf(method, `environments/${id}/test-account`), "admin", method + " test account");
  for (const method of ["POST", "PATCH", "DELETE"]) assert.equal(needOf(method, `projects/${id}/ai-budget`), "admin", method + " ceiling");
  assert.equal(needOf("PUT", `environments/${id}/test-account/extra`), "admin");
});

test("TB-054a-2 AC72: the sign-in check needs settings.manage (not `user`, not `admin`), on POST only; no other method or neighbouring path is opened", () => {
  const id = "00000000-0000-4000-8000-000000000000";
  assert.equal(needOf("POST", `environments/${id}/test-account/check`), "settings.manage");
  for (const method of ["GET", "PUT", "PATCH", "DELETE"]) assert.equal(needOf(method, `environments/${id}/test-account/check`), "admin", method + " check");
  assert.equal(needOf("POST", `environments/${id}/test-account/check/extra`), "admin");
});
