// Release readiness and the go/no-go record (TB-075, ADR 0060). Imports run one way: this module reads plans.ts, cycles.ts
// and gate.ts, and none of them imports it.
import { createHash } from "node:crypto";
import { audit, currentActor } from "./audit.ts";
import { ITEM_STATUSES, type ItemStatus } from "./cycles.ts";
import { type Db, transaction } from "./db.ts";
import { boundedText, gateView } from "./gate.ts";
import { type CycleSnapshot, type Evaluation, gatePassed, getPlan, type Plan, type PlanReadOptions, planDecided, planFrozen } from "./plans.ts";
import { NotFoundError } from "./projects.ts";
import { listQuarantine } from "./quality.ts";
import { environmentKeySql } from "./runs.ts";
import { ConflictError, InputError } from "./validate.ts";

/** The plan's gate now, as a decision would freeze it. `fingerprint` names it without its time (409 evaluation-changed). */
export interface Readiness {
  /** The version the evaluations use: the pinned one, or the project's current one. */
  ruleVersion: number;
  currentRuleVersion: number;
  environmentName: string | null;
  startDate: string | null;
  evaluations: Evaluation[];
  cycles: CycleSnapshot[];
  gatePassed: boolean;
  fingerprint: string;
}

type Row = Record<string, string | number | null>;

/** The cycles of the plan with their counts, in one grouped read. */
function cycleSnapshots(db: Db, planId: string): CycleSnapshot[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.name, c.status, i.status AS item, COUNT(i.case_id) AS n FROM cycles c LEFT JOIN cycle_items i ON i.cycle_id = c.id
        WHERE c.plan_id = ? GROUP BY c.id, i.status ORDER BY c.created_at, c.id`,
    )
    .all(planId) as Row[];
  const cycles = new Map<string, CycleSnapshot>();
  for (const row of rows) {
    const id = row.id as string;
    if (!cycles.has(id))
      cycles.set(id, { cycleId: id, name: row.name as string, status: row.status as CycleSnapshot["status"], counts: Object.fromEntries(ITEM_STATUSES.map((status) => [status, 0])) as CycleSnapshot["counts"] });
    if (row.item !== null) cycles.get(id)!.counts[row.item as ItemStatus] = row.n as number;
  }
  return [...cycles.values()];
}

/**
 * Per suite of the project, the newest finished full run (no case filter) whose environment key is the plan's, from the
 * start day's local midnight on, evaluated at the plan's rule version with the quarantine active now. A native run counts
 * only on the suite's full-run target (its first, as previousRun compares like with like); an uploaded run counts as it
 * is. When the newest counted run has no result the suite is "no-run": it tested nothing, and no older run stands in.
 * The rules and the quarantine are read once; per suite one run read, the run's failed case ids and one aggregate
 * (passed result rows are not loaded).
 */
export function planReadiness(db: Db, planId: string, options: PlanReadOptions = {}): Readiness {
  const plan = getPlan(db, planId, options);
  const ruleVersion = plan.exitCriteria.version;
  const context = { rules: plan.exitCriteria, quarantined: listQuarantine(db, plan.projectId, true).map((item) => item.caseKey) };
  const latest = db.prepare(
    `SELECT id, source, target, total FROM runs WHERE suite_id = ? AND status IN ('passed', 'failed') AND case_filter IS NULL AND (source <> 'native' OR target = ?)
        AND ${environmentKeySql()} = ? AND created_at >= ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  // Reports count days from local midnight; without a start day every run counts.
  const from = plan.startDate ? new Date(plan.startDate + "T00:00:00").toISOString() : "";
  const suites = db.prepare("SELECT id, name, json_extract(targets, '$[0].id') AS full_target FROM suites WHERE project_id = ? ORDER BY name, id").all(plan.projectId) as Row[];
  const read = suites.map((suite) => {
    const suiteId = suite.id as string;
    const run = plan.environmentId === null ? undefined : (latest.get(suiteId, suite.full_target ?? null, plan.environmentId, from) as Row | undefined);
    // The newest counted run tested nothing: no older run stands in for it.
    if (!run || !run.total) {
      const evaluation: Evaluation = { suiteId, suite: suite.name as string, runId: null, source: null, target: null, total: null, ruleVersion, checks: [], quarantined: [], decision: "no-run", override: null };
      return { evaluation, gate: null };
    }
    const gate = gateView(db, run.id as string, { external: options.external, context });
    const evaluation: Evaluation = {
      suiteId,
      suite: suite.name as string,
      runId: run.id as string,
      source: run.source as Evaluation["source"],
      target: run.target as string,
      total: run.total as number,
      ruleVersion: gate.ruleVersion,
      checks: gate.checks,
      quarantined: gate.quarantined,
      decision: gate.decision,
      override: gate.override,
    };
    return { evaluation, gate: gate.fingerprint };
  });
  const evaluations = read.map((item) => item.evaluation);
  // What the person saw: rule version, environment and, per suite by id, the run, its gate and whether it was overridden.
  // Cycle counts stay out: testers save while the lead decides, and the decision freezes them anyway.
  const suitesById = [...read].sort((a, b) => (a.evaluation.suiteId < b.evaluation.suiteId ? -1 : 1));
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([ruleVersion, plan.environmentId, suitesById.map((item) => [item.evaluation.suiteId, item.evaluation.runId, item.gate, item.evaluation.override !== null])]))
    .digest("hex");
  return {
    ruleVersion,
    currentRuleVersion: plan.currentRuleVersion,
    environmentName: plan.environmentName,
    startDate: plan.startDate,
    evaluations,
    cycles: cycleSnapshots(db, plan.id),
    gatePassed: gatePassed(evaluations),
    fingerprint,
  };
}

/**
 * Records go or no-go once per plan, with the evaluations and cycle totals computed in the same transaction. Needs a
 * baseline and an environment; `fingerprint`, when sent, must still be the live one (the person saw this answer).
 */
export function recordDecision(db: Db, planId: string, input: Record<string, unknown>, options: PlanReadOptions = {}): Plan {
  const decision = input.decision;
  if (decision !== "go" && decision !== "no-go") throw new InputError("decision", "invalid");
  const reason = boundedText(input.reason, "reason", 10, 500);
  const seen = input.fingerprint ?? null;
  if (seen !== null && typeof seen !== "string") throw new InputError("fingerprint", "invalid");
  transaction(db, () => {
    const row = db.prepare("SELECT project_id, environment_id FROM plans WHERE id = ?").get(planId) as Row | undefined;
    if (!row) throw new NotFoundError("plan");
    if (planDecided(db, planId)) throw new ConflictError("already-decided");
    if (!planFrozen(db, planId)) throw new ConflictError("baseline-missing");
    if (row.environment_id === null) throw new ConflictError("environment-missing");
    // Names are stored and withheld on read (ADR 0060), so the evaluation is read as an internal account.
    const live = planReadiness(db, planId);
    if (seen !== null && seen !== live.fingerprint) throw new ConflictError("evaluation-changed");
    const actor = currentActor();
    try {
      db.prepare(
        `INSERT INTO plan_decisions (plan_id, decision, reason, rule_version, current_rule_version, environment_id, environment_name, evaluations, cycles, by_id, by_name, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        planId,
        decision,
        reason,
        live.ruleVersion,
        live.currentRuleVersion,
        row.environment_id as string,
        live.environmentName ?? "",
        JSON.stringify(live.evaluations),
        JSON.stringify(live.cycles),
        actor.id,
        actor.name,
        new Date().toISOString(),
      );
    } catch (error) {
      // Another decision got there first (the primary key on plan_id).
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("already-decided");
      throw error;
    }
    // IDs and the value only: the reason stays out of the audit log.
    audit(db, "plan.decide", planId, { projectId: row.project_id as string, planId, decision });
  });
  return getPlan(db, planId, options);
}
