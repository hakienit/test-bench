// Business flows (TB-061b, ADR 0047): a flow is one project row with its states and transitions as JSON and a revision for
// the conflict check; a case maps its steps to one flow's transitions in case_flow_links, outside the versioned case.
import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import type { FlowContext } from "./case-checks.ts";
import { getCase } from "./cases.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { CONTROL, ConflictError, InputError, text } from "./validate.ts";

export const MAX_FLOWS = 100;
export const MAX_STATES = 50;
export const MAX_TRANSITIONS = 200;
export const MAX_LINK_STEPS = 100;
const MAX_REQUIREMENTS = 50;

export const FLOW_KINDS = ["main", "alternative", "negative"] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];

export interface FlowState {
  name: string;
  initial: boolean;
}

export interface FlowTransition {
  /** Server-made; kept across saves. */
  id: string;
  /** State names, in the state's own spelling. */
  from: string;
  action: string;
  to: string;
  kind: FlowKind;
  guard: string;
  anchor: string;
}

export interface FlowModel {
  states: FlowState[];
  transitions: FlowTransition[];
}

export interface Flow extends FlowModel {
  id: string;
  projectId: string;
  name: string;
  /** Sorted. */
  requirementKeys: string[];
  /** 1 when made; plus one on every save. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface FlowSummary {
  id: string;
  name: string;
  requirementKeys: string[];
  states: number;
  transitions: number;
  revision: number;
  updatedAt: string;
}

export interface FlowCoverage {
  /** Per transition, the keys of the non-deprecated cases that walk it, sorted; [] when none. */
  transitions: Array<{ id: string; cases: string[] }>;
  summary: Record<FlowKind | "all", { covered: number; total: number }>;
}

export interface FlowLink {
  flowId: string;
  flowName: string;
  forVersion: number;
  steps: Array<{ step: number; transitionId: string }>;
  updatedAt: string;
}

/** C2 at requirement level: every transition of every flow naming the requirement is walked by a case. */
export interface RequirementFlows {
  key: string;
  c2: { outcome: "met" | "not-met" | "not-applicable"; hint: string };
  flows: Array<{ flowId: string; name: string; covered: number; total: number }>;
}

type Row = Record<string, string | number | null>;

const invalid = (field: string) => new InputError(field, "invalid");
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const optional = (value: unknown) => (value === null ? undefined : value);

/**
 * The one validation of a flow body for create, update and the TB-061d accept (ADR 0047), in the contract's error order.
 * `existingIds` are the flow's current transition ids: a sent id must be one of them, an omitted one is made here.
 */
export function flowFields(db: Db, projectId: string, input: Record<string, unknown>, existingIds: Set<string>): { name: string; requirementIds: string[]; model: FlowModel } {
  const name = text(input.name, "name", 120);

  const keys = input.requirementKeys ?? [];
  if (!Array.isArray(keys) || keys.length > MAX_REQUIREMENTS) throw invalid("requirementKeys");
  const wanted = [
    ...new Set(
      keys.map((item) => {
        const key = typeof item === "string" ? item.trim() : "";
        if (!key || key.length > 60 || CONTROL.test(key)) throw invalid("requirementKeys");
        return key;
      }),
    ),
  ];
  const requirementIds = wanted.length
    ? (db.prepare("SELECT id FROM requirements WHERE project_id = ? AND key IN (SELECT value FROM json_each(?))").all(projectId, JSON.stringify(wanted)) as Row[]).map(
        (row) => row.id as string,
      )
    : [];
  if (requirementIds.length !== wanted.length) throw new InputError("requirementKeys", "unknown-requirement");

  const rawStates = input.states;
  if (!Array.isArray(rawStates) || !rawStates.length) throw new InputError("states", "required");
  if (rawStates.length > MAX_STATES) throw new InputError("states", "too-many");
  if (!rawStates.every(isObject)) throw invalid("states");
  const names = rawStates.map((item) => text(item.name, "states", 120));
  const states = rawStates.map((item, index): FlowState => {
    const initial = item.initial ?? false;
    if (typeof initial !== "boolean") throw invalid("states");
    return { name: names[index]!, initial };
  });
  const byName = new Map(states.map((state) => [state.name.toLowerCase(), state.name]));
  if (byName.size !== states.length) throw new InputError("states", "duplicate");
  if (states.filter((state) => state.initial).length !== 1) throw new InputError("states", "initial-state");

  const rawTransitions = input.transitions ?? [];
  if (!Array.isArray(rawTransitions)) throw invalid("transitions");
  if (rawTransitions.length > MAX_TRANSITIONS) throw new InputError("transitions", "too-many");
  if (!rawTransitions.every(isObject)) throw invalid("transitions");
  const stateOf = (value: unknown) => {
    const found = typeof value === "string" ? byName.get(value.trim().toLowerCase()) : undefined;
    if (found === undefined) throw new InputError("transitions", "unknown-state");
    return found;
  };
  const ends = rawTransitions.map((item) => ({ from: stateOf(item.from), to: stateOf(item.to) }));
  const texts = rawTransitions.map((item) => ({
    action: text(item.action, "transitions", 300),
    guard: text(optional(item.guard), "transitions", 500, false),
    anchor: text(optional(item.anchor), "transitions", 60, false),
  }));
  const seen = new Set<string>();
  const transitions = rawTransitions.map((item, index): FlowTransition => {
    if (!(FLOW_KINDS as readonly unknown[]).includes(item.kind)) throw invalid("transitions");
    let id: string = randomUUID();
    if (item.id !== undefined) {
      if (typeof item.id !== "string" || !existingIds.has(item.id) || seen.has(item.id)) throw invalid("transitions");
      seen.add((id = item.id));
    }
    const { from, to } = ends[index]!;
    const { action, guard, anchor } = texts[index]!;
    return { id, from, action, to, kind: item.kind as FlowKind, guard, anchor };
  });
  return { name, requirementIds, model: { states, transitions } };
}

const parseModel = (value: string) => JSON.parse(value) as FlowModel;

function requirementKeysOf(db: Db, where: string, value: string): Map<string, string[]> {
  const keys = new Map<string, string[]>();
  for (const row of db
    .prepare(`SELECT fr.flow_id, r.key FROM flow_requirements fr JOIN requirements r ON r.id = fr.requirement_id WHERE ${where} ORDER BY r.key`)
    .all(value) as Row[])
    keys.set(row.flow_id as string, [...(keys.get(row.flow_id as string) ?? []), row.key as string]);
  return keys;
}

/** The project's flows by name, then id; counts only (at most MAX_FLOWS, so no paging). */
export function listFlows(db: Db, projectId: string): FlowSummary[] {
  getProject(db, projectId);
  const keys = requirementKeysOf(db, "fr.flow_id IN (SELECT id FROM flows WHERE project_id = ?)", projectId);
  return (
    db
      .prepare(
        "SELECT id, name, json_array_length(model, '$.states') AS states, json_array_length(model, '$.transitions') AS transitions, revision, updated_at FROM flows WHERE project_id = ? ORDER BY name, id",
      )
      .all(projectId) as Row[]
  ).map((row) => ({
    id: row.id as string,
    name: row.name as string,
    requirementKeys: keys.get(row.id as string) ?? [],
    states: row.states as number,
    transitions: row.transitions as number,
    revision: row.revision as number,
    updatedAt: row.updated_at as string,
  }));
}

function readFlow(db: Db, id: string): Flow {
  const row = db.prepare("SELECT * FROM flows WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("flow");
  const model = parseModel(row.model as string);
  return {
    id,
    projectId: row.project_id as string,
    name: row.name as string,
    requirementKeys: requirementKeysOf(db, "fr.flow_id = ?", id).get(id) ?? [],
    states: model.states,
    transitions: model.transitions,
    revision: row.revision as number,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

/**
 * Coverage of several flows from one query: a transition is covered when a non-deprecated case's link maps a step number
 * not above the case's current step count to it. The link's `forVersion` is not looked at (F1 shows staleness on the case).
 */
function coverageOf(db: Db, flows: Array<{ id: string; transitions: Array<{ id: string; kind: FlowKind }> }>): Map<string, FlowCoverage> {
  const walked = new Map<string, Set<string>>(); // transition id -> case keys
  for (const row of db
    .prepare(
      `SELECT l.steps, c.key, json_array_length(c.steps) AS count FROM case_flow_links l JOIN cases c ON c.id = l.case_id
       WHERE l.flow_id IN (SELECT value FROM json_each(?)) AND c.status <> 'deprecated'`,
    )
    .all(JSON.stringify(flows.map((flow) => flow.id))) as Row[])
    for (const entry of JSON.parse(row.steps as string) as FlowLink["steps"])
      if (entry.step <= (row.count as number)) walked.set(entry.transitionId, (walked.get(entry.transitionId) ?? new Set()).add(row.key as string));
  const out = new Map<string, FlowCoverage>();
  for (const flow of flows) {
    const summary = Object.fromEntries([...FLOW_KINDS, "all"].map((kind) => [kind, { covered: 0, total: 0 }])) as FlowCoverage["summary"];
    const transitions = flow.transitions.map((item) => {
      const cases = [...(walked.get(item.id) ?? [])].sort();
      for (const kind of [item.kind, "all"] as const) {
        summary[kind].total++;
        if (cases.length) summary[kind].covered++;
      }
      return { id: item.id, cases };
    });
    out.set(flow.id, { transitions, summary });
  }
  return out;
}

export function flowCoverage(db: Db, flowId: string): FlowCoverage {
  const row = db.prepare("SELECT model FROM flows WHERE id = ?").get(flowId) as Row | undefined;
  if (!row) throw new NotFoundError("flow");
  return coverageOf(db, [{ id: flowId, transitions: parseModel(row.model as string).transitions }]).get(flowId)!;
}

export function getFlow(db: Db, id: string): Flow & { coverage: FlowCoverage } {
  const flow = readFlow(db, id);
  return { ...flow, coverage: coverageOf(db, [flow]).get(id)! };
}

const counts = (model: FlowModel) => ({ states: model.states.length, transitions: model.transitions.length });

function linkRequirementRows(db: Db, flowId: string, requirementIds: string[]) {
  db.prepare("DELETE FROM flow_requirements WHERE flow_id = ?").run(flowId);
  const insert = db.prepare("INSERT INTO flow_requirements (flow_id, requirement_id) VALUES (?, ?)");
  for (const requirementId of requirementIds) insert.run(flowId, requirementId);
}

export function createFlow(db: Db, projectId: string, input: Record<string, unknown>): Flow {
  getProject(db, projectId);
  const id = randomUUID();
  transaction(db, () => {
    const fields = flowFields(db, projectId, input, new Set());
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM flows WHERE project_id = ?").get(projectId) as { n: number };
    if (n >= MAX_FLOWS) throw new InputError("flows", "too-many");
    const now = new Date().toISOString();
    db.prepare("INSERT INTO flows (id, project_id, name, model, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)").run(
      id,
      projectId,
      fields.name,
      JSON.stringify(fields.model),
      now,
      now,
    );
    linkRequirementRows(db, id, fields.requirementIds);
    audit(db, "flow.create", id, { projectId, name: fields.name, ...counts(fields.model) });
  });
  return readFlow(db, id);
}

/**
 * A save sends the whole flow and the revision it read. A flow saved since answers 409 flow-changed before the body is
 * validated (its transition ids may have changed), and the UPDATE is conditional on the revision, so nothing is lost.
 */
export function updateFlow(db: Db, id: string, input: Record<string, unknown>): Flow {
  const revision = input.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) throw invalid("revision");
  transaction(db, () => {
    const row = db.prepare("SELECT project_id, model, revision FROM flows WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError("flow");
    if (row.revision !== revision) throw new ConflictError("flow-changed");
    const projectId = row.project_id as string;
    const fields = flowFields(db, projectId, input, new Set(parseModel(row.model as string).transitions.map((item) => item.id)));
    const changed = db
      .prepare("UPDATE flows SET name = ?, model = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?")
      .run(fields.name, JSON.stringify(fields.model), new Date().toISOString(), id, revision);
    if (!changed.changes) throw new ConflictError("flow-changed");
    linkRequirementRows(db, id, fields.requirementIds);
    audit(db, "flow.update", id, { projectId, name: fields.name, ...counts(fields.model) });
  });
  return readFlow(db, id);
}

/** Removes the flow, its requirement rows and every case mapping to it; no case row changes. */
export function deleteFlow(db: Db, id: string) {
  transaction(db, () => {
    const row = db.prepare("SELECT project_id, name FROM flows WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError("flow");
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM case_flow_links WHERE flow_id = ?").get(id) as { n: number };
    db.prepare("DELETE FROM flows WHERE id = ?").run(id);
    audit(db, "flow.delete", id, { projectId: row.project_id as string, name: row.name as string, mappings: n });
  });
}

export function getFlowLink(db: Db, caseId: string): { link: FlowLink | null } {
  if (!db.prepare("SELECT 1 FROM cases WHERE id = ?").get(caseId)) throw new NotFoundError("case");
  const row = db
    .prepare("SELECT l.flow_id, f.name, l.for_version, l.steps, l.updated_at FROM case_flow_links l JOIN flows f ON f.id = l.flow_id WHERE l.case_id = ?")
    .get(caseId) as Row | undefined;
  return {
    link: row
      ? {
          flowId: row.flow_id as string,
          flowName: row.name as string,
          forVersion: row.for_version as number,
          steps: JSON.parse(row.steps as string) as FlowLink["steps"],
          updatedAt: row.updated_at as string,
        }
      : null,
  };
}

/**
 * Maps the case's steps to one flow of its project, for the case version the client read (`version`; a case changed since
 * answers 409 case-changed); replaces any earlier link. Writes neither `cases` nor `case_versions`. An unknown flow and
 * another project's flow give the same 400 (no name leaked).
 */
export function setFlowLink(db: Db, caseId: string, input: Record<string, unknown>): { link: FlowLink } {
  transaction(db, () => {
    const item = getCase(db, caseId);
    if (typeof input.version !== "number" || !Number.isSafeInteger(input.version)) throw invalid("version");
    if (input.version !== item.version) throw new ConflictError("case-changed");
    const flowId = input.flowId;
    const flow =
      typeof flowId === "string" ? (db.prepare("SELECT model FROM flows WHERE id = ? AND project_id = ?").get(flowId, item.projectId) as Row | undefined) : undefined;
    if (!flow) throw invalid("flowId");
    const ids = new Set(parseModel(flow.model as string).transitions.map((transition) => transition.id));
    const raw = input.steps;
    if (!Array.isArray(raw) || raw.length > MAX_LINK_STEPS) throw invalid("steps");
    const taken = new Set<number>();
    const steps = raw.map((entry) => {
      const step = isObject(entry) ? entry.step : undefined;
      const transitionId = isObject(entry) ? entry.transitionId : undefined;
      if (typeof step !== "number" || !Number.isSafeInteger(step) || step < 1 || step > item.steps.length || taken.has(step)) throw invalid("steps");
      if (typeof transitionId !== "string" || !ids.has(transitionId)) throw invalid("steps");
      taken.add(step);
      return { step, transitionId };
    });
    steps.sort((a, b) => a.step - b.step);
    db.prepare(
      `INSERT INTO case_flow_links (case_id, flow_id, for_version, steps, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (case_id) DO UPDATE SET flow_id = excluded.flow_id, for_version = excluded.for_version, steps = excluded.steps, updated_at = excluded.updated_at`,
    ).run(caseId, flowId as string, item.version, JSON.stringify(steps), new Date().toISOString());
    audit(db, "case.flow-link", caseId, { projectId: item.projectId, key: item.key, version: item.version, flowId: flowId as string, linked: true, steps: steps.length });
  });
  return getFlowLink(db, caseId) as { link: FlowLink };
}

/** Removes the case's link; nothing to remove is not an error and leaves no audit row. */
export function clearFlowLink(db: Db, caseId: string) {
  transaction(db, () => {
    const item = db.prepare("SELECT project_id, key, version FROM cases WHERE id = ?").get(caseId) as Row | undefined;
    if (!item) throw new NotFoundError("case");
    const link = db.prepare("DELETE FROM case_flow_links WHERE case_id = ? RETURNING flow_id").get(caseId) as Row | undefined;
    if (link)
      audit(db, "case.flow-link", caseId, {
        projectId: item.project_id as string,
        key: item.key as string,
        version: item.version as number,
        flowId: link.flow_id as string,
        linked: false,
        steps: 0,
      });
  });
}

/** The context F1-F4 read for each link: one query for the links of the cases, one for their flows, each model parsed once. */
export function flowContexts(db: Db, caseIds: string[]): Map<string, { flowId: string; name: string; context: FlowContext }> {
  const links = db
    .prepare("SELECT case_id, flow_id, for_version, steps FROM case_flow_links WHERE case_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(caseIds)) as Row[];
  const flows = new Map<string, { name: string; model: FlowModel }>();
  if (links.length)
    for (const row of db.prepare("SELECT id, name, model FROM flows WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...new Set(links.map((link) => link.flow_id))])) as Row[])
      flows.set(row.id as string, { name: row.name as string, model: parseModel(row.model as string) });
  const out = new Map<string, { flowId: string; name: string; context: FlowContext }>();
  for (const link of links) {
    const flow = flows.get(link.flow_id as string)!;
    out.set(link.case_id as string, {
      flowId: link.flow_id as string,
      name: flow.name,
      context: {
        states: flow.model.states,
        transitions: flow.model.transitions,
        forVersion: link.for_version as number,
        steps: JSON.parse(link.steps as string) as FlowContext["steps"],
      },
    });
  }
  return out;
}

/** C2 for one requirement key of the project (TB-061b criterion 44; the 061e report reuses it). An unknown key is not applicable. */
export function requirementFlows(db: Db, projectId: string, key: string): RequirementFlows {
  const flows = (
    db
      .prepare(
        `SELECT f.id, f.name, f.model FROM flows f JOIN flow_requirements fr ON fr.flow_id = f.id JOIN requirements r ON r.id = fr.requirement_id
         WHERE r.project_id = ? AND r.key = ? ORDER BY f.name, f.id`,
      )
      .all(projectId, key) as Row[]
  ).map((row) => ({ id: row.id as string, name: row.name as string, transitions: parseModel(row.model as string).transitions }));
  if (!flows.length) return { key, c2: { outcome: "not-applicable", hint: "no flow linked" }, flows: [] };
  const coverage = coverageOf(db, flows);
  const list = flows.map((flow) => ({ flowId: flow.id, name: flow.name, ...coverage.get(flow.id)!.summary.all }));
  const total = list.reduce((sum, flow) => sum + flow.total, 0);
  const missing = total - list.reduce((sum, flow) => sum + flow.covered, 0);
  let c2: RequirementFlows["c2"] = { outcome: "met", hint: "Every flow transition is walked by a case" };
  if (!total) c2 = { outcome: "not-applicable", hint: "flow has no transitions" };
  else if (missing) c2 = { outcome: "not-met", hint: `${missing} of ${total} transitions not covered` };
  return { key, c2, flows: list };
}
