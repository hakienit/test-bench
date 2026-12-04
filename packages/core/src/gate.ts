// Release gate (TB-073, ADR 0057): rules are numbered versions per project; the gate is evaluated on read with the
// current version and the quarantine active now; an override is one row per run that keeps the evaluation it overrode.
import { createHash } from "node:crypto";
import { accessibilityNewSerious } from "./accessibility.ts";
import { audit, currentActor } from "./audit.ts";
import { type Db, transaction } from "./db.ts";
import { countOpenHighFindings } from "./findings.ts";
import { getProject } from "./projects.ts";
import { listQuarantine } from "./quality.ts";
import { getRun } from "./runs.ts";
import { ConflictError, InputError, multilineText } from "./validate.ts";

import type { GateCheck, GateRules } from "./gate-check.ts";

export type { GateCheck, GateRules };

export interface GateRuleVersion {
  version: number;
  rules: GateRules;
  note: string;
  createdAt: string | null;
  /** Null for version 0, for a save without a name, and for external accounts. */
  createdByName: string | null;
}

/** Version 0: no saved row, today's gate (no blocking failure). */
export const DEFAULT_GATE_RULES: Readonly<GateRules> = Object.freeze({ maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false });

type Row = Record<string, string | number | null>;
interface Options {
  /** An external account: who saved or overrode is withheld. */
  external?: boolean;
}

const baseKey = (caseId: string) => caseId.replace(/-[A-F0-9]{6}$/, "");

const toVersion = (row: Row, options: Options): GateRuleVersion => ({
  version: row.version as number,
  rules: JSON.parse(row.rules as string) as GateRules,
  note: row.note as string,
  createdAt: row.created_at as string,
  createdByName: options.external ? null : (row.created_by_name as string) || null,
});

export function gateRules(db: Db, projectId: string, options: Options = {}): GateRuleVersion {
  getProject(db, projectId);
  const row = db.prepare("SELECT * FROM gate_rules WHERE project_id = ? ORDER BY version DESC LIMIT 1").get(projectId) as Row | undefined;
  return row ? toVersion(row, options) : { version: 0, rules: { ...DEFAULT_GATE_RULES }, note: "", createdAt: null, createdByName: null };
}

/** One version by primary key (version 0 is the built-in default); null when the project never saved it. */
export function gateRuleVersion(db: Db, projectId: string, version: number, options: Options = {}): GateRuleVersion | null {
  if (version === 0) return { version: 0, rules: { ...DEFAULT_GATE_RULES }, note: "", createdAt: null, createdByName: null };
  const row = db.prepare("SELECT * FROM gate_rules WHERE project_id = ? AND version = ?").get(projectId, version) as Row | undefined;
  return row ? toVersion(row, options) : null;
}

/**
 * The rules of a pinned version (TB-075). A pin is checked against the project's versions when saved and versions are
 * never deleted, so a missing one cannot happen; if it ever does, the built-in default applies (the plan read does the same).
 */
export function pinnedGateRules(db: Db, projectId: string, version: number): { version: number; rules: GateRules } {
  return { version, rules: gateRuleVersion(db, projectId, version)?.rules ?? { ...DEFAULT_GATE_RULES } };
}

/** Saved versions, newest first, at most 100. */
export function gateRuleHistory(db: Db, projectId: string, options: Options = {}): GateRuleVersion[] {
  getProject(db, projectId);
  return (db.prepare("SELECT * FROM gate_rules WHERE project_id = ? ORDER BY version DESC LIMIT 100").all(projectId) as Row[]).map((row) => toVersion(row, options));
}

/** Text of `min` to `max` characters; every refusal answers `invalid`. */
export function boundedText(value: unknown, field: string, min: number, max: number): string {
  let clean: string;
  try {
    clean = multilineText(value, field, max, min > 0);
  } catch {
    throw new InputError(field, "invalid");
  }
  if (clean.length < min) throw new InputError(field, "invalid");
  return clean;
}

const KEYS = ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"] as const;
const count = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100_000;
/** Budget keys (TB-077) in stored order, each with its range; null or absent means off. */
const BUDGETS = [
  ["maxLcpMs", (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 600_000],
  ["maxTbtMs", (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 600_000],
  ["maxCls", (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 10 && Math.round(v * 1000) / 1000 === v],
  ["minPerformanceScore", (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100],
] as const;

/** Optional on-or-off keys in stored order (TB-082, TB-081): stored last and only when true. */
const SWITCHES = ["loadThresholds", "noOpenHighFindings"] as const;

/** The four keys required, the budget keys, the switches and `maxNewSerious` optional, no other key: a later rule kind comes with code and a default, not with stored data. */
export function parseGateRules(value: unknown): GateRules {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError("rules", "invalid");
  const input = value as Record<string, unknown>;
  // The field names the key only when it looks like one, so no arbitrary input comes back.
  const unknown = Object.keys(input).find(
    (key) => !(KEYS as readonly string[]).includes(key) && !BUDGETS.some(([name]) => name === key) && !(SWITCHES as readonly string[]).includes(key) && key !== "maxNewSerious",
  );
  if (unknown !== undefined) throw new InputError(/^[A-Za-z]{1,40}$/.test(unknown) ? `rules.${unknown}` : "rules", "invalid");
  const rate = input.minPassRate;
  const checks: Record<(typeof KEYS)[number], boolean> = {
    maxFailed: count(input.maxFailed),
    minPassRate: rate === null || (typeof rate === "number" && rate >= 0 && rate <= 100 && Math.round(rate * 10) / 10 === rate),
    maxFlaky: input.maxFlaky === null || count(input.maxFlaky),
    requireEnvironment: typeof input.requireEnvironment === "boolean",
  };
  const bad = KEYS.find((key) => !(key in input) || !checks[key]);
  if (bad) throw new InputError(`rules.${bad}`, "invalid");
  const rules: GateRules = { maxFailed: input.maxFailed as number, minPassRate: rate as number | null, maxFlaky: input.maxFlaky as number | null, requireEnvironment: input.requireEnvironment as boolean };
  for (const [name, valid] of BUDGETS) {
    const budget = input[name];
    if (budget === undefined || budget === null) continue;
    if (!valid(budget)) throw new InputError(`rules.${name}`, "invalid");
    (rules as unknown as Record<string, number>)[name] = budget as number;
  }
  // Stored last and only when true, so a save without them stores today's exact JSON.
  for (const name of SWITCHES) {
    const on = input[name];
    if (on !== undefined && on !== null && typeof on !== "boolean") throw new InputError(`rules.${name}`, "invalid");
    if (on === true) rules[name] = true;
  }
  // TB-080 (ADR 0070): stored after the switches when given; 0 is on, null or absent stores nothing.
  const newSerious = input.maxNewSerious;
  if (newSerious !== undefined && newSerious !== null) {
    if (!count(newSerious)) throw new InputError("rules.maxNewSerious", "invalid");
    rules.maxNewSerious = newSerious as number;
  }
  return rules;
}

/** Writes version n+1 when the current version is still `baseVersion`; another save in between answers 409. */
export function saveGateRules(db: Db, projectId: string, input: Record<string, unknown>): GateRuleVersion {
  getProject(db, projectId);
  const base = input.baseVersion;
  if (!Number.isSafeInteger(base) || (base as number) < 0) throw new InputError("baseVersion", "invalid");
  const rules = parseGateRules(input.rules);
  const note = boundedText(input.note ?? "", "note", 0, 500);
  return transaction(db, () => {
    const { current } = db.prepare("SELECT COALESCE(MAX(version), 0) AS current FROM gate_rules WHERE project_id = ?").get(projectId) as { current: number };
    if (current !== base) throw new ConflictError("version-changed");
    const actor = currentActor();
    try {
      db.prepare("INSERT INTO gate_rules (project_id, version, rules, note, created_by, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        projectId,
        current + 1,
        JSON.stringify(rules),
        note,
        actor.id,
        actor.name,
        new Date().toISOString(),
      );
    } catch (error) {
      // Another process saved the same version first.
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("version-changed");
      throw error;
    }
    audit(db, "gate.rules", projectId, { projectId, version: current + 1 });
    return gateRules(db, projectId);
  });
}

const finished = (status: string) => status === "passed" || status === "failed";

/** What one read of several runs shares (TB-075 readiness): the rules and the active quarantine, read once. */
export interface GateContext {
  rules?: { version: number; rules: GateRules };
  /** Case keys under active quarantine. */
  quarantined?: string[];
}

/**
 * Budget checks (TB-077, ADR 0061) of a finished Lighthouse run, after the four: the worst URL decides. No stored row, or a
 * null value, is not met, unless another URL already breaches (then that value shows). Empty when no budget is on or the run
 * is not a native run of a Lighthouse suite (or one with stored metric rows).
 */
function budgetChecks(db: Db, run: ReturnType<typeof getRun>, rules: GateRules): GateCheck[] {
  const on = [rules.maxLcpMs, rules.maxTbtMs, rules.maxCls, rules.minPerformanceScore].some((limit) => limit !== undefined && limit !== null);
  if (!on || run.source !== "native") return [];
  const a = db
    .prepare(
      `SELECT COUNT(*) AS n, MAX(lcp_ms) AS lcp, COALESCE(SUM(lcp_ms IS NULL), 0) AS lcpNull, MAX(tbt_ms) AS tbt, COALESCE(SUM(tbt_ms IS NULL), 0) AS tbtNull,
              MAX(cls) AS cls, COALESCE(SUM(cls IS NULL), 0) AS clsNull, MIN(performance) AS perf, COALESCE(SUM(performance IS NULL), 0) AS perfNull
         FROM run_metrics WHERE run_id = ?`,
    )
    .get(run.id) as Record<"n" | "lcp" | "lcpNull" | "tbt" | "tbtNull" | "cls" | "clsNull" | "perf" | "perfNull", number | null>;
  // A run that stored metric rows is a Lighthouse run even if its suite was later changed to another kind.
  if (!a.n && (!run.suiteId || (db.prepare("SELECT kind FROM suites WHERE id = ?").get(run.suiteId) as { kind: string } | undefined)?.kind !== "lighthouse")) return [];
  const check = (rule: GateCheck["rule"], limit: number | undefined, worst: number | null, nulls: number | null, low = false): GateCheck[] => {
    if (limit === undefined || limit === null) return [];
    if (!a.n) return [{ rule, limit, actual: null, met: false }];
    if (worst !== null && (low ? worst < limit : worst > limit)) return [{ rule, limit, actual: worst, met: false }];
    if (nulls || worst === null) return [{ rule, limit, actual: null, met: false }];
    return [{ rule, limit, actual: worst, met: true }];
  };
  return [
    ...check("maxLcpMs", rules.maxLcpMs, a.lcp, a.lcpNull),
    ...check("maxTbtMs", rules.maxTbtMs, a.tbt, a.tbtNull),
    ...check("maxCls", rules.maxCls, a.cls, a.clsNull),
    ...check("minPerformanceScore", rules.minPerformanceScore, a.perf, a.perfNull, true),
  ];
}

/**
 * The load check (TB-082, ADR 0066) of a finished run of any source, after the others: limit 0 breached thresholds over the
 * run's summary. Empty when the rule is off (no query, so older versions stay byte-identical) or the run has no summary; a
 * summary without thresholds is not met with a null actual. Reads load_scenarios itself (gate.ts never imports load.ts).
 */
function loadCheck(db: Db, runId: string, rules: GateRules): GateCheck[] {
  if (rules.loadThresholds !== true) return [];
  const a = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(threshold_count), 0) AS t, COALESCE(SUM(breached), 0) AS b FROM load_scenarios WHERE run_id = ?").get(runId) as Record<"n" | "t" | "b", number>;
  if (!a.n) return [];
  if (!a.t) return [{ rule: "loadThresholds", limit: 0, actual: null, met: false }];
  return [{ rule: "loadThresholds", limit: 0, actual: a.b, met: a.b === 0 }];
}

/**
 * The findings check (TB-081, ADR 0069) of a finished run, after the load check: the project's live register, limit 0
 * open high or critical findings. Empty when the rule is off (no query, so older versions stay byte-identical).
 * shortcut: counted once per gate read, so readiness counts once per suite; pass it through GateContext if a PERF test nears its limit.
 */
function findingsCheck(db: Db, projectId: string, rules: GateRules): GateCheck[] {
  if (rules.noOpenHighFindings !== true) return [];
  const n = countOpenHighFindings(db, projectId);
  return [{ rule: "noOpenHighFindings", limit: 0, actual: n, met: n === 0 }];
}

/**
 * The accessibility check (TB-080, ADR 0070) of a finished run, after the findings check: new serious or critical rules
 * summed over the run's URLs, at most the limit. Empty when the rule is off (no query, so older versions stay
 * byte-identical) or the run has no scan.
 */
function newSeriousCheck(db: Db, runId: string, rules: GateRules): GateCheck[] {
  const limit = rules.maxNewSerious;
  if (limit === undefined || limit === null) return [];
  const n = accessibilityNewSerious(db, runId);
  if (n === null) return [];
  return [{ rule: "maxNewSerious", limit, actual: n, met: n <= limit }];
}

/**
 * The gate of a run now: the project's current rules (or the given version), the quarantine active now, the run's failed case
 * ids and one aggregate of its results (passed rows are not loaded). Writes nothing. An unfinished (or errored, cancelled)
 * run has one check, `completed`, not met. `fingerprint` names the answer without its time, for an override's precondition.
 */
export function evaluateGate(db: Db, runId: string, ruleVersion?: number, context: GateContext = {}) {
  const run = getRun(db, runId);
  const { version, rules } = context.rules ?? (ruleVersion === undefined ? gateRules(db, run.projectId) : pinnedGateRules(db, run.projectId, ruleVersion));
  const quarantined = new Set(context.quarantined ?? listQuarantine(db, run.projectId, true).map((item) => item.caseKey));
  const failed = (db.prepare("SELECT case_id FROM results WHERE run_id = ? AND status = 'failed'").all(runId) as Array<{ case_id: string }>).map((row) => row.case_id);
  const blocking = failed.filter((caseId) => !quarantined.has(caseId) && !quarantined.has(baseKey(caseId))).length;
  const quarantinedFailures = failed.length - blocking;
  let checks: GateCheck[];
  if (!finished(run.status)) checks = [{ rule: "completed", limit: true, actual: run.status, met: false }];
  else {
    const counts = db
      .prepare(
        "SELECT COUNT(*) AS total, COALESCE(SUM(status = 'passed'), 0) AS passed, COALESCE(SUM(status = 'skipped'), 0) AS skipped, COALESCE(SUM(status = 'passed' AND flaky = 1), 0) AS flaky FROM results WHERE run_id = ?",
      )
      .get(runId) as { total: number; passed: number; skipped: number; flaky: number };
    const divisor = counts.total - counts.skipped - quarantinedFailures;
    const passRate = divisor > 0 ? Math.round((counts.passed * 1000) / divisor) / 10 : null;
    const flaky = counts.flaky;
    const environment = run.record?.environment?.name ?? null;
    checks = [
      { rule: "maxFailed", limit: rules.maxFailed, actual: blocking, met: blocking <= rules.maxFailed },
      { rule: "minPassRate", limit: rules.minPassRate, actual: passRate, met: rules.minPassRate === null || passRate === null || passRate >= rules.minPassRate },
      { rule: "maxFlaky", limit: rules.maxFlaky, actual: flaky, met: rules.maxFlaky === null || flaky <= rules.maxFlaky },
      { rule: "requireEnvironment", limit: rules.requireEnvironment, actual: environment, met: !rules.requireEnvironment || environment !== null },
    ];
    checks.push(...budgetChecks(db, run, rules), ...loadCheck(db, runId, rules), ...findingsCheck(db, run.projectId, rules), ...newSeriousCheck(db, runId, rules));
  }
  const frozen = { ruleVersion: version, checks, quarantined: [...quarantined] };
  return {
    passed: checks.every((check) => check.met),
    blockingFailures: blocking,
    quarantinedFailures,
    quarantined: frozen.quarantined,
    ruleVersion: version,
    evaluatedAt: new Date().toISOString(),
    checks,
    fingerprint: createHash("sha256").update(JSON.stringify(frozen)).digest("hex"),
  };
}

export type GateEvaluation = ReturnType<typeof evaluateGate>;

export interface GateOverride {
  reason: string;
  /** Null for external accounts and when no name was recorded. */
  byName: string | null;
  at: string;
  /** What the person overrode, as it was then. */
  evaluation: { ruleVersion: number; checks: GateCheck[]; quarantined: string[] };
}

export type GateView = GateEvaluation & { decision: "passed" | "failed" | "overridden"; override: GateOverride | null };

/**
 * The live gate plus the override, if any: an override never reads as passed, and a later live pass wins. It reads failed
 * when a failing load check was not failing in the override (a summary imported after it, TB-082), or when a failing
 * findings check (ADR 0069) or new-serious accessibility check (ADR 0070) counts more than the override froze failing for
 * that rule, 0 if none. Every other check keeps TB-073.
 */
export function gateView(db: Db, runId: string, options: Options & { ruleVersion?: number; context?: GateContext } = {}): GateView {
  const live = evaluateGate(db, runId, options.ruleVersion, options.context);
  const row = db.prepare("SELECT * FROM gate_overrides WHERE run_id = ?").get(runId) as Row | undefined;
  const override: GateOverride | null = row
    ? { reason: row.reason as string, byName: options.external ? null : (row.by_name as string) || null, at: row.at as string, evaluation: JSON.parse(row.evaluation as string) }
    : null;
  const failing = (checks: GateCheck[], rule: GateCheck["rule"]) => checks.find((check) => check.rule === rule && !check.met);
  const over = (checks: GateCheck[], rule: GateCheck["rule"]) => (failing(checks, rule)?.actual as number | undefined) ?? 0;
  const unseen =
    override !== null &&
    ((failing(live.checks, "loadThresholds") !== undefined && failing(override.evaluation.checks, "loadThresholds") === undefined) ||
      (["noOpenHighFindings", "maxNewSerious"] as const).some((rule) => over(live.checks, rule) > over(override.evaluation.checks, rule)));
  return { ...live, decision: live.passed ? "passed" : override && !unseen ? "overridden" : "failed", override };
}

/**
 * Records that a person released despite a failed gate, with the evaluation they saw. One per run, never changed.
 * Only a passed or failed run; `fingerprint`, when given, must still be the live one (the person saw this answer).
 */
export function overrideGate(db: Db, runId: string, input: Record<string, unknown>, options: Options = {}): GateView {
  const reason = boundedText(input.reason, "reason", 10, 500);
  const seen = input.fingerprint ?? null;
  if (seen !== null && typeof seen !== "string") throw new InputError("fingerprint", "invalid");
  return transaction(db, () => {
    const run = getRun(db, runId);
    if (!finished(run.status)) throw new ConflictError("run-not-finished");
    const live = evaluateGate(db, runId);
    if (live.passed) throw new ConflictError("gate-passed");
    if (db.prepare("SELECT 1 FROM gate_overrides WHERE run_id = ?").get(runId)) throw new ConflictError("already-overridden");
    if (seen !== null && seen !== live.fingerprint) throw new ConflictError("gate-changed");
    const actor = currentActor();
    try {
      db.prepare("INSERT INTO gate_overrides (run_id, rule_version, evaluation, reason, by_id, by_name, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        runId,
        live.ruleVersion,
        JSON.stringify({ ruleVersion: live.ruleVersion, checks: live.checks, quarantined: live.quarantined }),
        reason,
        actor.id,
        actor.name,
        new Date().toISOString(),
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("already-overridden");
      throw error;
    }
    // Names and IDs only: the reason stays out of the audit log.
    audit(db, "gate.override", runId, { projectId: run.projectId, runId });
    return gateView(db, runId, options);
  });
}
