// Fictional sample data so every report section has content: tests and previews. Reports built from it say "SAMPLE DATA".
import type { GateCheck } from "@test-bench/core/gate-check";
import type { HistoryMark, ReportData, ReportPlan, ReportRun } from "./model.ts";
const day = (offset: number) => {
  const d = new Date(Date.UTC(2026, 9, 21));
  d.setUTCDate(d.getUTCDate() - offset);
  return d.toISOString().slice(0, 10);
};

const SUITES = [
  { name: "Unit & component", kind: "vitest", base: 1240 },
  { name: "API contract", kind: "vitest", base: 310 },
  { name: "E2E · checkout", kind: "playwright", base: 96 },
  { name: "E2E · account", kind: "playwright", base: 64 },
  { name: "Visual regression", kind: "playwright", base: 40 },
  { name: "Performance", kind: "lighthouse", base: 6 },
];

// Deterministic pseudo-random so the sample never changes between builds.
let seed = 7;
const rand = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);

const runs: ReportRun[] = [];
for (let offset = 13; offset >= 0; offset--) {
  for (const suite of SUITES) {
    if (suite.kind === "lighthouse" && offset % 2) continue;
    const total = suite.base + Math.round(offset < 5 ? 0 : -offset);
    // Most runs are green; failures cluster in the first week, as a release stabilises.
    const failChance = suite.kind === "lighthouse" ? 0 : (suite.name.startsWith("E2E") ? 0.45 : 0.2) * (offset > 7 ? 1.4 : 0.6);
    const failed = rand() < failChance ? 1 + Math.floor(rand() * (suite.name.startsWith("E2E") ? 4 : 2)) : 0;
    const flaky = suite.kind === "playwright" && rand() < 0.4 ? 1 + Math.floor(rand() * 2) : 0;
    const skipped = suite.kind === "vitest" ? 4 : 0;
    runs.push({
      id: `RUN-${day(offset).replaceAll("-", "")}T0915-${(0x1a2b + offset * 97 + SUITES.indexOf(suite) * 1373).toString(16).toUpperCase().padStart(8, "0")}`,
      label: suite.name,
      suite: suite.name,
      target: null,
      kind: suite.kind,
      status: failed ? "failed" : "passed",
      createdAt: `${day(offset)}T0${2 + (SUITES.indexOf(suite) % 7)}:15:00Z`,
      durationMs: (suite.kind === "playwright" ? 360_000 : 90_000) + Math.round(rand() * 120_000),
      total,
      passed: total - failed - skipped,
      failed,
      flaky,
      skipped,
      environment: suite.kind === "vitest" ? "local" : "staging",
    });
  }
}

const failures = [
  { caseId: "CHK-014", title: "Applying an expired voucher shows the expiry date", suite: "E2E · checkout", message: "expect(locator).toHaveText(expected) — Expected: \"Expired on 30 Sep\" Received: \"Invalid code\"", signature: "Expected expired-voucher text, received generic error", category: "product" as const, retries: 2, tracked: true },
  { caseId: "CHK-021", title: "Card declined shows the bank's reason", suite: "E2E · checkout", message: "TimeoutError: locator('[data-testid=decline-reason]') not visible after 10000ms", signature: "TimeoutError: decline reason not visible after #ms", category: "environment" as const, retries: 2, tracked: false },
  { caseId: "CHK-022", title: "3-D Secure challenge returns to the order page", suite: "E2E · checkout", message: "TimeoutError: locator('[data-testid=decline-reason]') not visible after 10000ms", signature: "TimeoutError: decline reason not visible after #ms", category: "environment" as const, retries: 2, tracked: false },
  { caseId: "ACC-008", title: "Password reset link expires after 30 minutes", suite: "E2E · account", message: "expect(received).toBe(expected) — Expected: 410 Received: 200", signature: "Expired reset link still accepted (200 instead of 410)", category: "product" as const, retries: 1, tracked: true },
  { caseId: "API-117", title: "GET /orders paginates with a stable cursor", suite: "API contract", message: "Schema mismatch at $.next_cursor: expected string, received null", signature: "Schema mismatch at $.next_cursor", category: "investigate" as const, retries: 0, tracked: false },
  { caseId: "VIS-031", title: "Cart drawer · dark theme", suite: "Visual regression", message: "Screenshot differs by 2.4% (threshold 0.2%)", signature: "Screenshot differs above threshold", category: "test" as const, retries: 0, tracked: true },
];

const groups = Object.values(
  failures.reduce<Record<string, { signature: string; category: string; cases: string[]; message: string; suite: string }>>((map, failure) => {
    const group = (map[failure.signature] ??= { signature: failure.signature, category: failure.category, cases: [], message: failure.message, suite: failure.suite });
    group.cases.push(failure.caseId);
    return map;
  }, {}),
);

const flaky = [
  { caseId: "CHK-030", title: "Shipping options update when the postcode changes", suite: "E2E · checkout", history: "PPFPPKPPFP", flips: 4 },
  { caseId: "ACC-002", title: "Session expires after idle timeout", suite: "E2E · account", history: "PPPKPPPPKP", flips: 2 },
  { caseId: "VIS-012", title: "Product grid · 3 columns", suite: "Visual regression", history: "PKPPPPKPPP", flips: 2 },
];

const slowest = [
  { caseId: "CHK-001", title: "Guest checkout end to end", suite: "E2E · checkout", durationMs: 48_200, previousMs: 39_900 },
  { caseId: "ACC-015", title: "Export my data as a ZIP", suite: "E2E · account", durationMs: 31_700, previousMs: 30_100 },
  { caseId: "CHK-019", title: "Split payment with gift card and card", suite: "E2E · checkout", durationMs: 27_400, previousMs: 27_900 },
  { caseId: "VIS-001", title: "Home page · full width", suite: "Visual regression", durationMs: 19_800, previousMs: 12_300 },
];

const modules = [
  { name: "Checkout", total: 212, passed: 196, failed: 9, flaky: 3, notRun: 4, manual: 38 },
  { name: "Account", total: 148, passed: 141, failed: 2, flaky: 1, notRun: 4, manual: 22 },
  { name: "Catalogue", total: 305, passed: 301, failed: 0, flaky: 2, notRun: 2, manual: 15 },
  { name: "Orders API", total: 310, passed: 306, failed: 1, flaky: 0, notRun: 3, manual: 0 },
  { name: "Search", total: 96, passed: 88, failed: 0, flaky: 0, notRun: 8, manual: 12 },
];

const requirements = [
  { key: "REQ-4.1", title: "Vouchers: expiry and single use", cases: 9, passed: 8, failed: 1, notRun: 0 },
  { key: "REQ-4.2", title: "Card payments and 3-D Secure", cases: 14, passed: 11, failed: 2, notRun: 1 },
  { key: "REQ-5.3", title: "Password reset", cases: 6, passed: 5, failed: 1, notRun: 0 },
  { key: "REQ-6.1", title: "Order history pagination", cases: 7, passed: 6, failed: 1, notRun: 0 },
  { key: "REQ-7.2", title: "Gift cards", cases: 0, passed: 0, failed: 0, notRun: 0 },
];

const manual = {
  cycle: "Sprint 42 regression",
  tester: "QC team",
  environment: "staging",
  counts: { passed: 68, failed: 7, blocked: 3, skipped: 2, untested: 7 },
  byModule: [
    { name: "Checkout", passed: 24, failed: 4, blocked: 2, skipped: 0, untested: 8 },
    { name: "Account", passed: 18, failed: 2, blocked: 0, skipped: 1, untested: 1 },
    { name: "Catalogue", passed: 14, failed: 0, blocked: 1, skipped: 0, untested: 0 },
    { name: "Search", passed: 12, failed: 1, blocked: 0, skipped: 1, untested: -2 },
  ].map((row) => ({ ...row, untested: Math.max(row.untested, 0) })),
  testers: [
    { name: "Tester A", executed: 41, failed: 4 },
    { name: "Tester B", executed: 39, failed: 3 },
  ],
  stepFailures: [
    { caseId: "CHK-M07", title: "Voucher and gift card together", step: 3, action: "Apply voucher SAVE10 after the gift card", expected: "Total drops by 10% of the remaining amount", actual: "Discount applied to the full amount before the gift card" },
    { caseId: "CHK-M12", title: "Delivery slot changes", step: 2, action: "Pick tomorrow 18:00-20:00", expected: "Slot shows on the summary", actual: "Summary keeps the old slot until reload" },
    { caseId: "ACC-M03", title: "Change e-mail address", step: 4, action: "Open the confirmation link", expected: "New address is active", actual: "Link opens the sign-in page, address unchanged" },
  ],
  blocked: [{ caseId: "CHK-M20", reason: "3-D Secure sandbox down on staging" }, { caseId: "CHK-M21", reason: "3-D Secure sandbox down on staging" }, { caseId: "CAT-M05", reason: "Waiting for product feed fixture" }],
};

const defects = [
  { key: "SHOP-1182", title: "Expired voucher shows a generic error", severity: "Major", status: "Open", cases: ["CHK-014"] },
  { key: "SHOP-1185", title: "Expired password reset link is accepted", severity: "Critical", status: "In progress", cases: ["ACC-008"] },
  { key: "SHOP-1190", title: "Voucher applied before gift card", severity: "Major", status: "Open", cases: ["CHK-M07"] },
  { key: "SHOP-1191", title: "Delivery slot not refreshed on summary", severity: "Minor", status: "Open", cases: ["CHK-M12"] },
];

const SAMPLE = {
  sample: true,
  project: "Demo Shop web",
  release: "2.4.0",
  scope: "Release 2.4: vouchers, card payments, password reset, order history",
  environment: "staging · build 2.4.0-rc.3 (a91f3c2)",
  from: day(13),
  to: day(0),
  author: "QC lead",
  approvers: ["Product owner", "Engineering lead"],
  runs,
  suites: SUITES.map((suite) => {
    const own = runs.filter((run) => run.suite === suite.name);
    return { name: suite.name, kind: suite.kind, last: own.at(-1) ?? null, history: own.slice(-10).map((run): HistoryMark => (run.failed ? "F" : run.flaky ? "K" : "P")) };
  }),
  failures,
  groups,
  flaky,
  slowest,
  modules,
  requirements,
  manual,
  defects,
  lighthouse: { Performance: 89, Accessibility: 100, "Best practices": 100, SEO: 83 },
  deviations: [
    "Payments were tested against the provider sandbox, not production-like 3-D Secure; two cases were blocked by a sandbox outage.",
    "Search relevance was out of scope for this release and is covered by the search team's own suite.",
  ],
  risks: [
    { risk: "Expired password reset links accepted", likelihood: "High", impact: "High", mitigation: "Fix SHOP-1185 before release; re-run Account E2E" },
    { risk: "3-D Secure flows not executed end to end", likelihood: "Medium", impact: "High", mitigation: "Manual check on pre-production after deploy" },
    { risk: "Checkout flaky case CHK-030 hides a real failure", likelihood: "Low", impact: "Medium", mitigation: "Quarantined with owner; fix by sprint 43" },
  ],
};

// One run in detail (the latest checkout E2E run), a manual cycle with step results, and a case catalogue.
const checkoutRuns = runs.filter((run) => run.suite === "E2E · checkout");
const lastCheckout = { ...checkoutRuns.at(-1)!, failed: 3, flaky: 2, skipped: 1, status: "failed" };
lastCheckout.passed = lastCheckout.total - lastCheckout.failed - lastCheckout.skipped;
const titles = [
  "Guest checkout end to end", "Signed-in checkout with saved card", "Apply a valid voucher", "Applying an expired voucher shows the expiry date",
  "Remove the last item empties the cart", "Shipping options update when the postcode changes", "Card declined shows the bank's reason",
  "3-D Secure challenge returns to the order page", "Split payment with gift card and card", "Order confirmation e-mail is sent",
  "VAT is shown per line for business accounts", "Delivery slot can be changed before payment",
];
const results = Array.from({ length: lastCheckout.total }, (_, index) => {
  const caseId = "CHK-" + String(index + 1).padStart(3, "0");
  const failure = failures.find((item) => item.caseId === caseId);
  const flakyCase = flaky.find((item) => item.caseId === caseId);
  return {
    caseId,
    title: failure?.title ?? flakyCase?.title ?? titles[index % titles.length] + (index >= titles.length ? ` (${Math.floor(index / titles.length) + 1})` : ""),
    module: "Checkout",
    status: failure ? "failed" : index === 40 ? "skipped" : "passed",
    flaky: Boolean(flakyCase) || index === 57,
    retries: failure ? failure.retries : flakyCase || index === 57 ? 1 : 0,
    durationMs: slowest.find((item) => item.caseId === caseId)?.durationMs ?? 2_000 + ((index * 7919) % 9_000),
    message: failure?.message ?? null,
    caseKey: caseId,
    caseVersion: 3,
    steps: failure
      ? [
          { number: 1, title: "Open the checkout page", status: "passed", durationMs: 420 },
          { number: 2, title: "Submit the payment form", status: "failed", durationMs: 10_000, error: failure.message },
        ]
      : [],
  };
});
results.find((item) => item.caseId === "CHK-040")!.flaky = false;

const SAMPLE_RUN = {
  ...lastCheckout,
  target: "chromium",
  baseUrl: "https://staging.shop.example.test",
  production: false,
  appVersion: "2.4.0-rc.3 (a91f3c2)",
  testCommit: "7d3e9b1c0f5a4e2d8b6c1a9f3e7d5b2c4a8f6e10",
  notFound: [],
  previous: { passed: checkoutRuns.at(-2)!.passed, total: checkoutRuns.at(-2)!.total },
  results,
  newFailures: ["CHK-014"],
  recovered: ["CHK-009"],
  gate: { passed: false, blocking: 2, quarantined: 1 },
};

const step = (action: string, expected: string, status = "passed", actual = "") => ({ action, expected, status, actual });
const SAMPLE_CYCLE = {
  name: manual.cycle,
  tester: manual.tester,
  environment: manual.environment,
  createdAt: day(4),
  status: "open",
  counts: manual.counts,
  items: [
    { key: "CHK-M07", title: "Voucher and gift card together", module: "Checkout", priority: "high", status: "failed", executedAt: day(1), executedBy: "Tester A", evidence: ["chk-m07-step3.png"], defectKey: "SHOP-1190", note: "",
      steps: [step("Add two items to the cart", "Cart shows two items"), step("Pay part with gift card GC-50", "Remaining amount shown"), step("Apply voucher SAVE10 after the gift card", "Total drops by 10% of the remaining amount", "failed", "Discount applied to the full amount before the gift card")] },
    { key: "CHK-M12", title: "Delivery slot changes", module: "Checkout", priority: "medium", status: "failed", executedAt: day(1), executedBy: "Tester A", evidence: ["delivery-slot.png"], defectKey: "SHOP-1191", note: "",
      steps: [step("Open delivery options", "Slots for the next 7 days"), step("Pick tomorrow 18:00-20:00", "Slot shows on the summary", "failed", "Summary keeps the old slot until reload")] },
    { key: "CHK-M20", title: "3-D Secure with app approval", module: "Checkout", priority: "high", status: "blocked", executedAt: day(2), executedBy: "Tester B", evidence: [] as string[], defectKey: null, note: "3-D Secure sandbox down on staging",
      steps: [step("Pay with a 3-D Secure test card", "Approval screen opens", "blocked", "Sandbox returned 503")] },
    { key: "ACC-M03", title: "Change e-mail address", module: "Account", priority: "high", status: "failed", executedAt: day(0), executedBy: "Tester B", evidence: ["email-link.png"], defectKey: null, note: "",
      steps: [step("Open profile", "Profile form shows"), step("Enter a new address", "Confirmation e-mail sent"), step("Open the e-mail", "Link present"), step("Open the confirmation link", "New address is active", "failed", "Link opens the sign-in page, address unchanged")] },
    { key: "ACC-M01", title: "Sign in with a saved passkey", module: "Account", priority: "high", status: "passed", executedAt: day(2), executedBy: "Tester B", evidence: [], defectKey: null, note: "",
      steps: [step("Choose passkey sign-in", "Browser prompt opens"), step("Approve", "Workspace opens")] },
    { key: "CAT-M02", title: "Filter by size and colour", module: "Catalogue", priority: "medium", status: "passed", executedAt: day(3), executedBy: "Tester A", evidence: [], defectKey: null, note: "",
      steps: [step("Pick size M", "Grid shows size M only"), step("Add colour Navy", "Both filters apply")] },
    { key: "SRC-M04", title: "Search suggestions while typing", module: "Search", priority: "low", status: "untested", executedAt: null, executedBy: null, evidence: [], defectKey: null, note: "",
      steps: [step("Type 'jac'", "Suggestions include jackets", "untested")] },
  ],
};

const SAMPLE_CASES = [
  ...SAMPLE_CYCLE.items.map(({ key, title, module, priority, steps }) => ({ key, title, module, priority, owner: module === "Checkout" ? "Tester A" : "Tester B", type: "Manual", last: steps.some((s) => s.status === "failed") ? "failed" : steps[0]!.status === "untested" ? null : "passed", steps: steps.map(({ action, expected }) => ({ action, expected })), requirements: module === "Checkout" ? ["REQ-4.1"] : ["REQ-5.3"] })),
  ...results.slice(0, 14).map((item) => ({ key: item.caseId, title: item.title, module: "Checkout", priority: item.caseId === "CHK-014" ? "high" : "medium", owner: "Tester A", type: "Automated", last: item.flaky ? "flaky" : item.status, steps: [{ action: "Covered by e2e/checkout/" + item.caseId.toLowerCase() + ".spec.ts", expected: "Spec assertions pass" }], requirements: ["REQ-4.2"] })),
];

const check = (rule: GateCheck["rule"], limit: number | boolean | null, actual: number | string | null, met: boolean): GateCheck => ({ rule, limit, actual, met });
const checkoutLast = runs.filter((run) => run.suite === "E2E · checkout").at(-1)!;
/** A decided release plan (go despite a failed gate), for previews and tests of the decision section. */
export const SAMPLE_PLAN: ReportPlan = {
  name: "Release 2.4.0",
  environment: "staging",
  startDate: day(13),
  endDate: day(0),
  ruleVersion: 2,
  currentRuleVersion: 3,
  baseline: { count: SAMPLE_CYCLE.items.length, items: SAMPLE_CYCLE.items.map((item) => ({ key: item.key, version: 3 })) },
  decision: {
    decision: "go",
    at: `${day(0)}T10:30:00Z`,
    byName: "QC lead",
    reason: "Checkout failures are known payment sandbox issues; the fix ships in 2.4.1.",
    gatePassed: false,
    evaluations: [
      {
        suite: "E2E · checkout",
        runId: checkoutLast.id,
        ruleVersion: 2,
        decision: "overridden",
        checks: [check("maxFailed", 0, 2, false), check("minPassRate", 95, 97.9, true)],
        override: { reason: "Sandbox outage, tracked as SHOP-1190.", byName: "QC lead", at: `${day(0)}T10:20:00Z`, ruleVersion: 2, checks: [check("maxFailed", 0, 2, false), check("minPassRate", 95, 97.9, true)] },
      },
    ],
    noRun: ["Performance"],
    runs: [
      { suite: "E2E · checkout", runId: checkoutLast.id, source: "native", target: "all", total: checkoutLast.total },
      { suite: "Performance", runId: null, source: null, target: null, total: null },
    ],
    cycles: [{ name: SAMPLE_CYCLE.name, status: SAMPLE_CYCLE.status, counts: SAMPLE_CYCLE.counts }],
  },
};

/** Fictional report data with every section filled (the plan undecided; SAMPLE_PLAN is decided); generatedAt is fixed so output is stable. */
export const SAMPLE_REPORT = { ...SAMPLE, generatedAt: "2026-10-21 10:50", run: SAMPLE_RUN, cycle: SAMPLE_CYCLE, cases: SAMPLE_CASES, plan: { ...SAMPLE_PLAN, decision: null } } as unknown as ReportData;
