import { type Permission, projectAccess } from "@test-bench/core";
import type { ApiContext } from "./api.ts";
import { HttpError } from "./http.ts";

/**
 * Who may call which API route on a hosted instance (docs/architecture.md, "Accounts, roles and
 * permissions"). A local instance has no user and skips all of this.
 *
 * - user: any signed-in account; the handler shows only the projects it may see
 * - internal: any internal account
 * - admin: accounts with the Admin role
 * - view: any member of the route's project
 * - view-internal: internal members of the route's project (external accounts never see it)
 * - a permission: members whose project role grants it
 * - a list of permissions: members whose project role grants any of them
 * - { all: permissions }: members whose project role grants every one of them
 *
 * Rules are checked in order on the path after /api/v1/. A route that matches none is for admins only,
 * so a new route stays closed until it is listed here.
 */
type Need = "user" | "internal" | "admin" | "view" | "view-internal" | Permission | Permission[] | { all: Permission[] };

const ID = "[0-9a-f-]{36}";
const RUN = "RUN-[0-9TZ]+-[A-F0-9]{8}";
const P = `projects/${ID}`;

const RULES: Array<[methods: string, path: RegExp, need: Need]> = [
  // Whole instance
  ["GET", /^(health|me|projects|overview|runs|queue|live|case-template|agent\/settings)$/, "user"],
  ["PUT", /^me\/password$/, "user"],
  ["GET", /^(agent\/providers|roles)$/, "internal"],
  ["POST", /^extract-text$/, "internal"],
  ["POST", /^projects$/, "admin"],
  // Shared folders (TB-032) are local mode only: every account reaches the handler, which answers 404.
  ["GET PUT", /^tester$/, "user"],
  ["POST", /^share\/join$/, "user"],
  // TB-057, local only; the handler answers 404 on hosted.
  ["POST", /^sample-project$/, "user"],
  ["GET PUT DELETE", new RegExp(`^${P}/share$`), "user"],
  ["POST", new RegExp(`^${P}/share/(sync|resolve)$`), "user"],
  // TB-042: GitLab clone is local mode only; every account reaches the handler, which answers 404.
  ["GET", /^git-setup$/, "user"],
  ["POST", /^folder-picker$/, "user"],
  // TB-053: the manual browser exists on local servers started by the desktop shell only; the handler answers 404.
  ["GET POST", /^browser$/, "user"],
  ["POST", new RegExp(`^${P}/repositories/clone$`), "user"],
  ["POST", new RegExp(`^repositories/${ID}/clone/cancel$`), "user"],
  // TB-095: repository setup is local mode only; every account reaches the handler, which answers 404.
  ["POST", new RegExp(`^repositories/${ID}/setup$`), "user"],
  ["POST", new RegExp(`^repositories/${ID}/setup/cancel$`), "user"],
  ["GET PUT", /^settings\/repository-setup$/, "user"],
  // TB-074: starter tests are local mode only; every account reaches the handler, which answers 404.
  ["POST", new RegExp(`^environments/${ID}/starter-tests$`), "user"],
  // TB-046: notifications are local mode only; every account reaches the handler, which answers 404.
  ["GET", /^notifications(\/settings)?$/, "user"],
  ["PUT", /^notifications\/settings$/, "user"],
  ["POST", /^notifications\/([0-9]{1,15}\/read|read-all)$/, "user"],
  // TB-078: scheduled runs are local mode only; every account reaches the handler, which answers 404.
  ["GET PUT", new RegExp(`^suites/${ID}/schedule$`), "user"],
  // TB-055a: the workbook source is local mode only; every account reaches the handler, which answers 404.
  ["GET PUT DELETE", new RegExp(`^${P}/workbook$`), "user"],
  ["GET", new RegExp(`^${P}/workbook/headers$`), "user"],
  ["PUT", new RegExp(`^${P}/workbook/mapping$`), "user"],
  // TB-055b: apply writes cases, still local only; the handler answers 404 on a hosted instance.
  ["POST", new RegExp(`^${P}/workbook/(preview|picker|apply)$`), "user"],
  ["DELETE", new RegExp(`^${P}$`), "admin"],

  // Project settings, secrets and integrations
  ["PATCH", new RegExp(`^${P}$`), "settings.manage"],
  ["GET", new RegExp(`^${P}/(export|tracker)$`), "settings.manage"],
  ["PUT DELETE", new RegExp(`^${P}/tracker$`), "settings.manage"],
  ["POST", new RegExp(`^${P}/(environments|repositories)$`), "settings.manage"],
  ["PATCH DELETE", new RegExp(`^environments/${ID}$`), "settings.manage"],
  ["DELETE", new RegExp(`^repositories/${ID}$`), "settings.manage"],
  ["GET PUT", new RegExp(`^repositories/${ID}/remote$`), "settings.manage"],
  ["GET", new RegExp(`^${P}/repositories$`), "view-internal"],
  // TB-054a: the test account is local mode only, yet not a "user" rule like TB-078's: a member without settings.manage
  // and an external account get 403, a non-member 404 (criteria 61, 72); only then does the handler answer 404 on hosted.
  ["GET PUT DELETE", new RegExp(`^environments/${ID}/test-account$`), "settings.manage"],
  ["POST", new RegExp(`^environments/${ID}/test-account/check$`), "settings.manage"],
  // The AI budget ceiling works on both modes; internal members read it, before the "view" rules below.
  ["PUT", new RegExp(`^${P}/ai-budget$`), "settings.manage"],
  ["GET", new RegExp(`^${P}/ai-budget$`), "view-internal"],
  // GitLab connections (TB-003): connect and change by settings.manage; "Try again" and "Install again" also by
  // runs.start; the state codes (no name, address or output) by every member, external accounts included.
  ["POST", new RegExp(`^${P}/repositories/connect$`), "settings.manage"],
  ["PUT DELETE", new RegExp(`^repositories/${ID}/git$`), "settings.manage"],
  ["POST", new RegExp(`^repositories/${ID}/git/jobs$`), ["runs.start", "settings.manage"]],
  ["GET", new RegExp(`^${P}/repository-states$`), "view"],
  ["GET PUT", new RegExp(`^${P}/secrets$`), "secrets.manage"],
  ["DELETE", new RegExp(`^secrets/${ID}$`), "secrets.manage"],
  ["GET POST", new RegExp(`^${P}/ingest-tokens$`), "integrations.manage"],
  ["DELETE", new RegExp(`^ingest-tokens/${ID}$`), "integrations.manage"],
  // External accounts see the project, not who works on it.
  ["GET", new RegExp(`^${P}/members$`), "view-internal"],
  ["PUT", new RegExp(`^${P}/members$`), "members.manage"],
  ["DELETE", new RegExp(`^${P}/members/${ID}$`), "members.manage"],

  // Suites and runs
  ["POST", new RegExp(`^${P}/suites$`), "suites.manage"],
  ["PATCH DELETE", new RegExp(`^suites/${ID}$`), "suites.manage"],
  ["POST", new RegExp(`^suites/${ID}/runs$`), "runs.start"],
  // TB-080, ADR 0070: accessibility imports and reads sit with the load ones.
  ["POST", new RegExp(`^runs/${RUN}/(cancel|rerun-failed|load|accessibility)$`), "runs.start"],
  ["PUT", new RegExp(`^${P}/quarantine$`), "quarantine.manage"],
  ["DELETE", new RegExp(`^${P}/quarantine/[^/]+$`), "quarantine.manage"],
  // TB-079a: the lists carry quarantine owners and reasons and tracker URLs; internal members only, before the "view" rules below.
  ["GET", new RegExp(`^${P}/(quarantine|defects)$`), "view-internal"],

  // Test management
  ["POST", new RegExp(`^${P}/(cases|cases/import|requirements)$`), "cases.write"],
  ["PATCH DELETE", new RegExp(`^cases/${ID}$`), "cases.write"],
  ["DELETE", new RegExp(`^requirements/${ID}$`), "cases.write"],
  // TB-058: requirement documents; documents and requirement text are internal, before the "view" rules below (ADR 0039).
  ["POST", new RegExp(`^${P}/documents/extract$`), "cases.write"],
  ["PUT", new RegExp(`^${P}/documents/previews/${ID}$`), "cases.write"],
  ["POST", new RegExp(`^${P}/documents/previews/${ID}/confirm$`), "cases.write"],
  ["GET", new RegExp(`^${P}/documents$`), "view-internal"],
  ["GET", new RegExp(`^requirements/${ID}$`), "view-internal"],
  // TB-058d (ADR 0051): a new version of a document, the cases to review and "still valid".
  ["POST", new RegExp(`^${P}/documents/${ID}/versions/extract$`), "cases.write"],
  ["GET", new RegExp(`^${P}/review-flags$`), "view-internal"],
  ["POST", new RegExp(`^cases/${ID}/review-flags/clear$`), "cases.write"],
  // TB-061: the automatic case review reads requirement text and other cases; internal members only, before the "view" rules below.
  ["GET", new RegExp(`^cases/${ID}/checks$`), "view-internal"],
  ["GET", new RegExp(`^${P}/checks$`), "view-internal"],
  // TB-061b (ADR 0047): business flows and a case's step mapping; internal members read, before the "view" rules below.
  ["GET", new RegExp(`^${P}/flows$`), "view-internal"],
  ["POST", new RegExp(`^${P}/flows$`), "cases.write"],
  ["GET", new RegExp(`^flows/${ID}$`), "view-internal"],
  ["PUT DELETE", new RegExp(`^flows/${ID}$`), "cases.write"],
  ["GET", new RegExp(`^cases/${ID}/flow-link$`), "view-internal"],
  ["PUT DELETE", new RegExp(`^cases/${ID}/flow-link$`), "cases.write"],
  ["POST", new RegExp(`^${P}/(plans|cycles)$`), "manual.execute"],
  ["DELETE", new RegExp(`^(plans|cycles)/${ID}$`), "manual.execute"],
  ["PATCH", new RegExp(`^plans/${ID}$`), "manual.execute"], // TB-075: plan fields
  ["POST", new RegExp(`^plans/${ID}/(baseline|revisions)$`), "manual.execute"], // TB-075: freeze a baseline, create a revision
  ["POST", new RegExp(`^plans/${ID}/decision$`), "quarantine.manage"], // TB-075: the go/no-go record, like a gate override
  ["POST", new RegExp(`^cycles/${ID}/(results|close)$`), "manual.execute"],
  ["GET", new RegExp(`^cycles/${ID}/items/${ID}/artifacts$`), "view-internal"], // an item's evidence list (TB-051c), not the "view" item rule below
  ["GET", new RegExp(`^cycles/${ID}/items/${ID}$`), "view"],
  ["POST", new RegExp(`^cycles/${ID}/items$`), "manual.execute"], // TB-051d: add cases, remove an unrun item, assign items
  ["DELETE", new RegExp(`^cycles/${ID}/items/${ID}$`), "manual.execute"],
  ["PUT", new RegExp(`^cycles/${ID}/assignee$`), "manual.execute"],
  ["POST", new RegExp(`^${P}/(defects|defects/create)$`), "defects.write"],
  ["DELETE", new RegExp(`^defects/${ID}$`), "defects.write"],

  // Evidence (TB-059): internal members read; external accounts see no artifact, list or file.
  ["GET", new RegExp(`^runs/${RUN}/artifacts$`), "view-internal"],
  ["GET", new RegExp(`^runs/${RUN}/frame$`), "view-internal"], // TB-052: the live picture of the active run
  ["DELETE", new RegExp(`^runs/${RUN}/artifacts/${ID}$`), "runs.start"],
  ["POST", new RegExp(`^cycles/${ID}/items/${ID}/artifacts$`), "manual.execute"],
  ["POST", new RegExp(`^cycles/${ID}/items/${ID}/capture$`), "manual.execute"], // TB-053: the manual browser's capture per marked step
  ["DELETE", new RegExp(`^cycles/${ID}/artifacts/${ID}$`), "manual.execute"],
  ["GET", new RegExp(`^artifacts/${ID}$`), "view-internal"],
  ["POST", new RegExp(`^artifacts/${ID}/open$`), "view-internal"],
  // TB-059b: case evidence, the gallery, a result's bundle and a defect's evidence; before the "view" rules below.
  ["GET", new RegExp(`^cases/${ID}/artifacts$`), "view-internal"],
  ["GET", new RegExp(`^${P}/artifacts$`), "view-internal"],
  ["GET", new RegExp(`^runs/${RUN}/results/[0-9]{1,5}/bundle$`), "view-internal"],
  ["GET", new RegExp(`^defects/${ID}/artifacts$`), "view-internal"],
  // The answer lists evidence: external accounts never pass, as they are never admins and hold only the Viewer role, which has no permission (accounts.ts).
  ["POST", new RegExp(`^defects/${ID}/artifacts$`), "defects.write"],
  // TB-059c (ADR 0064): accepting a visual baseline answers the image bytes; external accounts never pass, as above (Viewer role only).
  ["POST", new RegExp(`^runs/${RUN}/baselines$`), "suites.manage"],

  // AI workbench
  ["POST", new RegExp(`^jobs/${ID}/(verify|commit|push|merge-request)$`), "ai.deliver"],
  ["GET POST", new RegExp(`^${P}/jobs$`), "ai.use"],
  // TB-054b: the authoring job's environments; the handler is localOnly after this rule, so hosted members get 403 or 404 first.
  ["GET", new RegExp(`^${P}/authoring-environments$`), "ai.use"],
  ["GET", new RegExp(`^jobs/${ID}(/diff)?$`), "ai.use"],
  ["POST", new RegExp(`^jobs/${ID}/(cancel|accept|acknowledge|reject|revert-hunks|request-changes)$`), "ai.use"],
  // TB-058b: generation from a document and its proposals (ADR 0040); before the "view" rules below.
  ["POST", new RegExp(`^${P}/generations(/estimate)?$`), "ai.use"],
  ["GET", new RegExp(`^${P}/proposals$`), "ai.use"],
  // TB-058c (ADR 0050): accepting writes a case, so it needs cases.write as well; the matrix shows requirements and cases (internal).
  ["POST", new RegExp(`^proposals/${ID}/accept$`), { all: ["ai.use", "cases.write"] }],
  ["POST", new RegExp(`^proposals/${ID}/reject$`), "ai.use"],
  ["POST", new RegExp(`^${P}/proposals/accept-clean$`), { all: ["ai.use", "cases.write"] }],
  ["GET", new RegExp(`^jobs/${ID}/report$`), "ai.use"],
  ["GET", new RegExp(`^${P}/documents/${ID}/coverage$`), "view-internal"],

  // Release gate (TB-073, ADR 0057): rules by settings.manage; an override by quarantine.manage, which already excuses failures.
  ["GET", new RegExp(`^${P}/gate-rules(/history)?$`), "view"],
  ["PUT", new RegExp(`^${P}/gate-rules$`), "settings.manage"],
  ["POST", new RegExp(`^runs/${RUN}/gate/override$`), "quarantine.manage"],

  // Security findings (TB-081, ADR 0068): uploader text, internal members only, before the "view" rules below. Accepting a
  // risk excuses a finding, like a gate override. The CI token path `ingest/findings` never reaches this policy.
  ["GET", new RegExp(`^${P}/findings$`), "view-internal"],
  ["POST", new RegExp(`^${P}/findings/import$`), "defects.write"],
  ["GET", new RegExp(`^findings/${ID}$`), "view-internal"],
  ["PATCH", new RegExp(`^findings/${ID}$`), "defects.write"],
  ["POST", new RegExp(`^findings/${ID}/status$`), "defects.write"],
  ["POST", new RegExp(`^findings/${ID}/accept-risk$`), "quarantine.manage"],

  // Accessibility matrix (TB-080b, ADR 0071): the matrix, a criterion's detail and its evidence files are internal, before
  // the "view" rules below; the conformance report goes to every member, external accounts without names.
  ["GET", new RegExp(`^${P}/accessibility(/(detail|evidence/${ID}))?$`), "view-internal"],
  ["PUT", new RegExp(`^${P}/accessibility/target$`), "settings.manage"],
  ["POST", new RegExp(`^${P}/accessibility/(results|evidence)$`), "manual.execute"],
  ["DELETE", new RegExp(`^${P}/accessibility/evidence/${ID}$`), "manual.execute"],
  ["GET", new RegExp(`^${P}/accessibility/report$`), "view"],

  // Everything else a member reads
  ["GET", new RegExp(`^${P}(/[a-z-]+(/[a-z-]+)?)?$`), "view"],
  ["GET", new RegExp(`^(environments|suites|cases|requirements|plans|cycles|defects)/${ID}(/[a-z]+)?$`), "view"],
  ["GET", new RegExp(`^runs/${RUN}(/(results|events|compare|gate|report|performance|load|accessibility))?$`), "view"],
];

// The table that tells which project a resource belongs to, by the first path segment.
const TABLES: Record<string, string> = {
  environments: "environments",
  repositories: "repositories",
  secrets: "secrets",
  suites: "suites",
  runs: "runs",
  cases: "cases",
  requirements: "requirements",
  plans: "plans",
  cycles: "cycles",
  defects: "defects",
  "ingest-tokens": "ingest_tokens",
  jobs: "agent_jobs",
  artifacts: "artifacts",
  proposals: "case_proposals",
  flows: "flows",
  findings: "findings",
};

function projectOf(c: ApiContext, path: string): string | null {
  const [segment, id] = path.split("/");
  if (!id) return null;
  if (segment === "projects") return id;
  const table = TABLES[segment!];
  if (!table) return null;
  return (c.db.prepare(`SELECT project_id FROM ${table} WHERE id = ?`).get(id) as { project_id: string } | undefined)?.project_id ?? null;
}

/** What a call needs; exported for the policy test. */
export function needOf(method: string, path: string): Need {
  return RULES.find(([methods, pattern]) => methods.split(" ").includes(method) && pattern.test(path))?.[2] ?? "admin";
}

/** Throws 403, or 404 for a project the user is no member of (its existence stays hidden). */
export function authorize(c: ApiContext, method: string, fullPath: string) {
  const user = c.user;
  if (!user) return;
  const path = fullPath.replace(/^\/api\/v1\//, "");
  const need = needOf(method, path);
  if (need === "user") return;
  if (need === "internal") {
    if (user.kind !== "internal") throw new HttpError(403, "forbidden");
    return;
  }
  if (need === "admin") {
    if (!user.admin) throw new HttpError(403, "forbidden");
    return;
  }
  const projectId = projectOf(c, path);
  const granted = projectId ? projectAccess(c.db, user).get(projectId) : undefined;
  if (!granted) throw new HttpError(404, "not-found");
  if (need === "view") return;
  const has = (permission: Permission) => granted.has(permission);
  const allowed =
    need === "view-internal" ? user.kind === "internal" : Array.isArray(need) ? need.some(has) : typeof need === "object" ? need.all.length > 0 && need.all.every(has) : has(need);
  if (!allowed) throw new HttpError(403, "forbidden");
}

/** The projects a list may show: null for everything (local instance or admin). */
export function visibleProjects(c: ApiContext): Set<string> | null {
  if (!c.user || c.user.admin) return null;
  return new Set(projectAccess(c.db, c.user).keys());
}
