// Business flows (TB-061b, ADR 0047): flowFields' errors and order, the conflict check, mappings, F1-F4 and coverage.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkCase, type FlowContext } from "./case-checks.ts";
import { caseChecks, projectChecks } from "./case-review.ts";
import {
  ConflictError,
  createCase,
  createProject,
  createRequirement,
  getCase,
  InputError,
  listAudit,
  NotFoundError,
  openDb,
  prepareDataDir,
  updateCase,
  type Db,
} from "./index.ts";
import { clearFlowLink, createFlow, deleteFlow, flowCoverage, getFlow, getFlowLink, listFlows, MAX_FLOWS, requirementFlows, setFlowLink as saveLink, updateFlow } from "./flows.ts";

/** A mapping is saved for the case version the person saw (the fix round of TB-061b): the current one unless `input` says otherwise. */
const setFlowLink = (db: Db, caseId: string, input: Record<string, unknown>) => saveLink(db, caseId, { version: getCase(db, caseId).version, ...input });

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-flows-unit-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Flows" });
  return { base, db, project, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

const STATES = [{ name: "Start", initial: true }, { name: "Locked" }, { name: "Open" }, { name: "Island" }];
const TRANSITIONS = [
  { from: "start", action: "Fail three times", to: "locked", kind: "main" },
  { from: "Locked", action: "Reset", to: "Open", kind: "alternative" },
  { from: "Island", action: "Teleport", to: "Start", kind: "negative" },
];
const body = (extra: Record<string, unknown> = {}) => ({ name: "Sign in", states: STATES, transitions: TRANSITIONS, ...extra });

const refusal = (run: () => unknown): [string, string] => {
  try {
    run();
  } catch (error) {
    if (error instanceof InputError) return [error.field, error.code];
    throw error;
  }
  assert.fail("the call was accepted");
};

/** A mapping saved for the case version read just before, as the dialog does. */
const save = (db: Db, caseId: string, input: Record<string, unknown>) => setFlowLink(db, caseId, { version: getCase(db, caseId).version, ...input });

function caseWith(db: Db, projectId: string, key: string, steps = 3, extra: Record<string, unknown> = {}) {
  return createCase(db, projectId, {
    key,
    title: "Locked user cannot sign in",
    postconditions: ["The account stays locked"],
    steps: Array.from({ length: steps }, (_, index) => ({ action: `Do ${index + 1}`, expected: `See ${index + 1}` })),
    ...extra,
  });
}

test("flowFields: every FlowBody error, in the contract's order", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "Lock" });
    const create = (input: Record<string, unknown>) => refusal(() => createFlow(db, project.id, input));
    assert.deepEqual(create(body({ name: "" })), ["name", "required"]);
    assert.deepEqual(create(body({ name: "x".repeat(121) })), ["name", "too-long"]);
    assert.deepEqual(create(body({ name: "a\u0001b" })), ["name", "invalid"]);
    // name before requirement keys before states
    assert.deepEqual(create(body({ name: "", requirementKeys: ["FR-9"], states: [] })), ["name", "required"]);
    assert.deepEqual(create(body({ requirementKeys: "FR-1" })), ["requirementKeys", "invalid"]);
    assert.deepEqual(create(body({ requirementKeys: Array.from({ length: 51 }, (_, i) => "K-" + i) })), ["requirementKeys", "invalid"]);
    assert.deepEqual(create(body({ requirementKeys: [5] })), ["requirementKeys", "invalid"]);
    assert.deepEqual(create(body({ requirementKeys: ["x".repeat(61)] })), ["requirementKeys", "invalid"]);
    assert.deepEqual(create(body({ requirementKeys: ["FR-1", "FR-9"], states: [] })), ["requirementKeys", "unknown-requirement"]);
    assert.deepEqual(create(body({ states: undefined })), ["states", "required"]);
    assert.deepEqual(create(body({ states: [] })), ["states", "required"]);
    assert.deepEqual(create(body({ states: Array.from({ length: 51 }, (_, i) => ({ name: "S" + i, initial: i === 0 })) })), ["states", "too-many"]);
    assert.deepEqual(create(body({ states: [{ name: " ", initial: true }] })), ["states", "required"]);
    assert.deepEqual(create(body({ states: [{ name: "x".repeat(121), initial: true }] })), ["states", "too-long"]);
    // a bad name anywhere is reported before a bad `initial`
    assert.deepEqual(create(body({ states: [{ name: "A", initial: "yes" }, { name: "" }] })), ["states", "required"]);
    assert.deepEqual(create(body({ states: [{ name: "A", initial: "yes" }] })), ["states", "invalid"]);
    assert.deepEqual(create(body({ states: [{ name: "Locked", initial: true }, { name: "locked" }] })), ["states", "duplicate"]);
    assert.deepEqual(create(body({ states: [{ name: "A" }, { name: "B" }], transitions: [] })), ["states", "initial-state"]);
    assert.deepEqual(create(body({ states: [{ name: "A", initial: true }, { name: "B", initial: true }], transitions: [] })), ["states", "initial-state"]);
    assert.deepEqual(create(body({ transitions: {} })), ["transitions", "invalid"]);
    assert.deepEqual(create(body({ transitions: Array.from({ length: 201 }, () => TRANSITIONS[0]) })), ["transitions", "too-many"]);
    // unknown state before the texts before the kind
    assert.deepEqual(create(body({ transitions: [{ ...TRANSITIONS[0], kind: "x", action: "" }, { ...TRANSITIONS[1], to: "Nowhere" }] })), ["transitions", "unknown-state"]);
    assert.deepEqual(create(body({ transitions: [{ ...TRANSITIONS[0], kind: "x" }, { ...TRANSITIONS[1], action: "" }] })), ["transitions", "required"]);
    assert.deepEqual(create(body({ transitions: [{ ...TRANSITIONS[0], action: "x".repeat(301) }] })), ["transitions", "too-long"]);
    assert.deepEqual(create(body({ transitions: [{ ...TRANSITIONS[0], guard: "x".repeat(501) }] })), ["transitions", "too-long"]);
    assert.deepEqual(create(body({ transitions: [{ ...TRANSITIONS[0], anchor: "x".repeat(61) }] })), ["transitions", "too-long"]);
    assert.deepEqual(create(body({ transitions: [{ ...TRANSITIONS[0], guard: "a\u0007" }] })), ["transitions", "invalid"]);
    assert.deepEqual(create(body({ transitions: [{ ...TRANSITIONS[0], kind: "happy" }] })), ["transitions", "invalid"]);
    assert.deepEqual(create(body({ transitions: [{ ...TRANSITIONS[0], id: "00000000-0000-4000-8000-000000000000" }] })), ["transitions", "invalid"]);
    assert.equal(listFlows(db, project.id).length, 0, "nothing stored by a refused body");
  } finally {
    await close();
  }
});

test("createFlow: names, states and ends in the state's spelling, server-made ids, revision 1, audit; the per-project cap", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-2", title: "B" });
    createRequirement(db, project.id, { key: "FR-1", title: "A" });
    const flow = createFlow(db, project.id, body({ name: "  Sign in ", requirementKeys: ["FR-2", "FR-1", "FR-2"], transitions: [{ ...TRANSITIONS[0], guard: "g".repeat(500), anchor: "§3.2.1" }] }));
    assert.equal(flow.name, "Sign in");
    assert.deepEqual(flow.requirementKeys, ["FR-1", "FR-2"]);
    assert.deepEqual(flow.states, [{ name: "Start", initial: true }, { name: "Locked", initial: false }, { name: "Open", initial: false }, { name: "Island", initial: false }]);
    const [only] = flow.transitions;
    assert.deepEqual({ ...only, id: "" }, { id: "", from: "Start", action: "Fail three times", to: "Locked", kind: "main", guard: "g".repeat(500), anchor: "§3.2.1" });
    assert.match(only!.id, /^[0-9a-f-]{36}$/);
    assert.equal(flow.revision, 1);
    assert.deepEqual(getFlow(db, flow.id).transitions, flow.transitions);
    const entry = listAudit(db).find((item) => item.action === "flow.create")!;
    assert.deepEqual(entry.detail, { projectId: project.id, name: "Sign in", states: 4, transitions: 1 });
    assert.equal(entry.projectId, project.id);
    assert.deepEqual(listFlows(db, project.id), [
      { id: flow.id, name: "Sign in", requirementKeys: ["FR-1", "FR-2"], states: 4, transitions: 1, revision: 1, updatedAt: flow.updatedAt },
    ]);

    for (let index = 1; index < MAX_FLOWS; index++) createFlow(db, project.id, { name: "F" + index, states: [{ name: "S", initial: true }] });
    assert.deepEqual(refusal(() => createFlow(db, project.id, { name: "One more", states: [{ name: "S", initial: true }] })), ["flows", "too-many"]);
    assert.throws(() => createFlow(db, "0".repeat(36), body()), NotFoundError);
  } finally {
    await close();
  }
});

test("updateFlow: ids kept, a foreign id refused, revision checked first, a stale save answers 409 and writes nothing", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "A" });
    const flow = createFlow(db, project.id, body());
    const other = createFlow(db, project.id, body({ name: "Other" }));
    const [t1, t2] = flow.transitions;
    assert.deepEqual(refusal(() => updateFlow(db, flow.id, { ...body(), name: "" })), ["revision", "invalid"]);
    assert.deepEqual(refusal(() => updateFlow(db, flow.id, { ...body(), revision: 0 })), ["revision", "invalid"]);
    assert.throws(() => updateFlow(db, "0".repeat(36), { ...body(), revision: 1 }), NotFoundError);
    assert.deepEqual(refusal(() => updateFlow(db, flow.id, { ...body({ transitions: [{ ...TRANSITIONS[0], id: other.transitions[0]!.id }] }), revision: 1 })), ["transitions", "invalid"]);
    assert.deepEqual(refusal(() => updateFlow(db, flow.id, { ...body({ transitions: [{ ...TRANSITIONS[0], id: t1!.id }, { ...TRANSITIONS[1], id: t1!.id }] }), revision: 1 })), [
      "transitions",
      "invalid",
    ]);

    // Save A keeps t1, drops t2 and the others, adds one; B, still at revision 1, sends t2 and is refused as a conflict.
    const saved = updateFlow(db, flow.id, { ...body({ name: "Renamed", requirementKeys: ["FR-1"], transitions: [{ ...TRANSITIONS[0], id: t1!.id, action: "Fail" }, TRANSITIONS[1]] }), revision: 1 });
    assert.equal(saved.revision, 2);
    assert.equal(saved.transitions[0]!.id, t1!.id);
    assert.equal(saved.transitions[0]!.action, "Fail");
    assert.notEqual(saved.transitions[1]!.id, t2!.id, "an omitted id is a new transition");
    assert.deepEqual(saved.requirementKeys, ["FR-1"]);
    assert.throws(() => updateFlow(db, flow.id, { ...body({ transitions: [{ ...TRANSITIONS[1], id: t2!.id }] }), revision: 1 }), (error) => error instanceof ConflictError && error.message === "flow-changed");
    assert.throws(() => updateFlow(db, flow.id, { ...body({ name: "B" }), revision: 1 }), ConflictError);
    const now = getFlow(db, flow.id);
    assert.equal(now.name, "Renamed");
    assert.equal(now.revision, 2);
    // A save that changes nothing still counts.
    assert.equal(updateFlow(db, flow.id, { ...now, revision: 2 }).revision, 3);
    assert.deepEqual(listAudit(db).find((item) => item.action === "flow.update")!.detail, { projectId: project.id, name: "Renamed", states: 4, transitions: 2 });
  } finally {
    await close();
  }
});

test("flow links: no case write, same 400 for unknown and foreign flows, step checks, replace, delete and cascades", async () => {
  const { db, project, close } = await setup();
  try {
    const away = createProject(db, { name: "Away" });
    const flow = createFlow(db, project.id, body());
    const foreign = createFlow(db, away.id, body());
    const second = createFlow(db, project.id, body({ name: "Second" }));
    const [t1, t2] = flow.transitions.map((item) => item.id);
    const item = caseWith(db, project.id, "TC-1");
    const versions = () => (db.prepare("SELECT COUNT(*) AS n FROM case_versions WHERE case_id = ?").get(item.id) as { n: number }).n;
    const before = { ...getCase(db, item.id), versions: versions() };

    assert.deepEqual(getFlowLink(db, item.id), { link: null });
    assert.throws(() => getFlowLink(db, "0".repeat(36)), NotFoundError);
    assert.throws(() => setFlowLink(db, "0".repeat(36), { flowId: flow.id, steps: [] }), NotFoundError);
    const link = (input: Record<string, unknown>) => refusal(() => setFlowLink(db, item.id, { version: 1, ...input }));
    // The version the client read: missing or not an integer is 400, another one is 409 before the flow is looked at.
    assert.deepEqual(link({ version: undefined, flowId: 5, steps: [] }), ["version", "invalid"]);
    assert.deepEqual(link({ version: "1", flowId: flow.id, steps: [] }), ["version", "invalid"]);
    assert.deepEqual(link({ version: 1.5, flowId: flow.id, steps: [] }), ["version", "invalid"]);
    assert.throws(() => setFlowLink(db, item.id, { version: 2, flowId: 5, steps: [] }), (error) => error instanceof ConflictError && error.message === "case-changed");
    assert.deepEqual(link({ flowId: 5, steps: [] }), ["flowId", "invalid"]);
    assert.deepEqual(link({ flowId: "0".repeat(36), steps: [] }), ["flowId", "invalid"]);
    assert.deepEqual(link({ flowId: foreign.id, steps: [] }), ["flowId", "invalid"]);
    assert.deepEqual(link({ flowId: flow.id, steps: "1" }), ["steps", "invalid"]);
    assert.deepEqual(link({ flowId: flow.id, steps: Array.from({ length: 101 }, () => ({ step: 1, transitionId: t1 })) }), ["steps", "invalid"]);
    assert.deepEqual(link({ flowId: flow.id, steps: [{ step: 0, transitionId: t1 }] }), ["steps", "invalid"]);
    assert.deepEqual(link({ flowId: flow.id, steps: [{ step: 1.5, transitionId: t1 }] }), ["steps", "invalid"]);
    assert.deepEqual(link({ flowId: flow.id, steps: [{ step: 4, transitionId: t1 }] }), ["steps", "invalid"]);
    assert.deepEqual(link({ flowId: flow.id, steps: [{ step: 1, transitionId: t1 }, { step: 1, transitionId: t2 }] }), ["steps", "invalid"]);
    assert.deepEqual(link({ flowId: flow.id, steps: [{ step: 1, transitionId: second.transitions[0]!.id }] }), ["steps", "invalid"]);
    assert.equal(listAudit(db).filter((entry) => entry.action === "case.flow-link").length, 0);

    const saved = save(db, item.id,{ flowId: flow.id, steps: [{ step: 2, transitionId: t2 }, { step: 1, transitionId: t1 }] }).link;
    assert.deepEqual({ ...saved, updatedAt: "" }, { flowId: flow.id, flowName: "Sign in", forVersion: 1, steps: [{ step: 1, transitionId: t1 }, { step: 2, transitionId: t2 }], updatedAt: "" });
    assert.deepEqual(getFlowLink(db, item.id).link, saved);
    const after = getCase(db, item.id);
    assert.deepEqual([after.version, after.updatedAt, after.updatedBy, versions()], [before.version, before.updatedAt, before.updatedBy, before.versions]);
    assert.deepEqual(listAudit(db).find((entry) => entry.action === "case.flow-link")!.detail, { projectId: project.id, key: "TC-1", version: 1, flowId: flow.id, linked: true, steps: 2 });

    // One flow per case: a second save replaces the first.
    save(db,item.id, { flowId: second.id, steps: [] });
    assert.equal(getFlowLink(db, item.id).link!.flowId, second.id);
    clearFlowLink(db, item.id);
    clearFlowLink(db, item.id);
    const cleared = listAudit(db).filter((entry) => entry.action === "case.flow-link");
    assert.equal(cleared.length, 3, "two saves and one removal; removing nothing leaves no row");
    assert.deepEqual(cleared[0]!.detail, { projectId: project.id, key: "TC-1", version: 1, flowId: second.id, linked: false, steps: 0 });

    // Deleting a flow removes its links and changes no case.
    const other = caseWith(db, project.id, "TC-2");
    save(db,item.id, { flowId: flow.id, steps: [{ step: 1, transitionId: t1 }] });
    save(db,other.id, { flowId: flow.id, steps: [] });
    deleteFlow(db, flow.id);
    assert.deepEqual([getFlowLink(db, item.id).link, getFlowLink(db, other.id).link], [null, null]);
    assert.equal(getCase(db, item.id).updatedAt, before.updatedAt);
    assert.deepEqual(listAudit(db).find((entry) => entry.action === "flow.delete")!.detail, { projectId: project.id, name: "Sign in", mappings: 2 });
    assert.throws(() => deleteFlow(db, flow.id), NotFoundError);
    assert.throws(() => getFlow(db, flow.id), NotFoundError);

    // Cascades from the case and the requirement.
    createRequirement(db, project.id, { key: "FR-1", title: "A" });
    const linked = createFlow(db, project.id, body({ name: "Linked", requirementKeys: ["FR-1"] }));
    save(db,other.id, { flowId: linked.id, steps: [] });
    db.prepare("DELETE FROM cases WHERE id = ?").run(other.id);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM case_flow_links WHERE case_id = ?").get(other.id)!.n, 0);
    db.prepare("DELETE FROM requirements WHERE project_id = ? AND key = 'FR-1'").run(project.id);
    assert.deepEqual(getFlow(db, linked.id).requirementKeys, []);
  } finally {
    await close();
  }
});

// F1-F4 read only the flow context, so they are checked through checkCase with a built context.
const FLOW_STATES = [
  { name: "Start", initial: true },
  { name: "Locked", initial: false },
  { name: "Open", initial: false },
  { name: "Island", initial: false },
];
const FLOW_TRANSITIONS = [
  { id: "a", from: "Start", to: "Locked" },
  { id: "b", from: "Locked", to: "Open" },
  { id: "c", from: "Open", to: "Start" },
  { id: "d", from: "Island", to: "Open" },
  { id: "e", from: "Start", to: "Open" }, // an alternative path
];
const context = (steps: Array<[number, string]>, forVersion = 1): FlowContext => ({
  states: FLOW_STATES,
  transitions: FLOW_TRANSITIONS,
  forVersion,
  steps: steps.map(([step, transitionId]) => ({ step, transitionId })),
});

function flowChecks(stepCount: number, steps: Array<[number, string]>, options: { forVersion?: number; version?: number; postconditions?: string[] } = {}) {
  const c = {
    key: "TC-1",
    title: "Locked user cannot sign in",
    objective: "",
    preconditions: [],
    steps: Array.from({ length: stepCount }, (_, index) => ({ number: index + 1, action: "Do", expected: "See", data: "" })),
    testData: [],
    postconditions: options.postconditions ?? ["The account is OPEN again"],
    requirementKeys: [],
    riskKeys: [],
    status: "draft",
    version: options.version ?? 1,
    executionType: "manual",
  };
  const results = checkCase(c as never, { requirementTexts: null, otherCaseKeys: new Set(), similar: [], requirementChanged: null, flow: context(steps, options.forVersion) });
  return Object.fromEntries(results.filter((item) => item.group === "flow").map((item) => [item.id, { outcome: item.outcome, hint: item.hint, steps: item.steps }]));
}

test("F1-F4: met when chained, reachable and ending in the postconditions", () => {
  const f = flowChecks(3, [[1, "a"], [2, "b"]]);
  assert.deepEqual(f.F1, { outcome: "met", hint: "Case is linked to a flow and its mapping is current", steps: [] });
  assert.deepEqual(f.F2, { outcome: "met", hint: "Mapped steps follow the flow in order; 1 step not mapped", steps: [] });
  assert.deepEqual(f.F3, { outcome: "met", hint: "Start is reachable; 1 step not mapped", steps: [] });
  assert.deepEqual(f.F4, { outcome: "met", hint: "End state matches the postconditions; 1 step not mapped", steps: [] }, "case-insensitive");
  assert.equal(flowChecks(2, [[1, "a"], [2, "b"]]).F2!.hint, "Mapped steps follow the flow in order", "no suffix when every step is mapped");
});

test("F2: a gap of unmapped steps still chains; every broken pair is named", () => {
  assert.equal(flowChecks(5, [[1, "a"], [4, "b"]]).F2!.outcome, "met");
  assert.deepEqual(flowChecks(4, [[1, "a"], [2, "c"], [3, "e"], [4, "b"]]).F2, {
    outcome: "not-met",
    hint: "steps 1 and 2, 3 and 4 do not chain",
    steps: [1, 2, 3, 4],
  });
  assert.deepEqual(flowChecks(5, [[1, "a"], [2, "c"]]).F2, { outcome: "not-met", hint: "steps 1 and 2 do not chain; 3 steps not mapped", steps: [1, 2] });
});

test("F3: the initial state itself, a state reached through an alternative transition, an unreachable one", () => {
  assert.equal(flowChecks(1, [[1, "a"]]).F3!.outcome, "met");
  assert.equal(flowChecks(1, [[1, "c"]]).F3!.outcome, "met", "Open is reached through e");
  assert.deepEqual(flowChecks(1, [[1, "d"]]).F3, { outcome: "not-met", hint: 'step 1 starts at "Island", not reachable from "Start"', steps: [1] });
});

test("F4: the end state as a whole word, ignoring case", () => {
  assert.deepEqual(flowChecks(1, [[1, "a"]], { postconditions: ["The account is Unlocked"] }).F4, { outcome: "not-met", hint: 'ends in "Locked", not in the postconditions', steps: [1] });
  assert.equal(flowChecks(1, [[1, "a"]], { postconditions: ["Account", "stays  LOCKED."] }).F4!.outcome, "met");
  // A state name with pattern characters is matched as text.
  for (const name of ["Locked (2FA)?", "<script>alert(1)</script>", "a.*b"]) {
    const c = { key: "TC-1", title: "Title of the case", objective: "", preconditions: [], testData: [], requirementKeys: [], riskKeys: [], status: "draft", version: 1, executionType: "manual" };
    const run = (postconditions: string[]) =>
      checkCase({ ...c, postconditions, steps: [{ number: 1, action: "Do", expected: "See", data: "" }] } as never, {
        requirementTexts: null,
        otherCaseKeys: new Set(),
        similar: [],
        requirementChanged: null,
        flow: { states: [{ name: "Start", initial: true }, { name, initial: false }], transitions: [{ id: "x", from: "Start", to: name }], forVersion: 1, steps: [{ step: 1, transitionId: "x" }] },
      }).find((item) => item.id === "F4")!.outcome;
    assert.equal(run([`It ends in ${name.toUpperCase()} now`]), "met", name);
    assert.equal(run(["axxb Locked 2FA"]), "not-met", name);
  }
});

test("F1: stale version, removed transition and step above the count; stale entries leave F2-F4 and count as unmapped", () => {
  assert.deepEqual(flowChecks(2, [[1, "a"]], { forVersion: 3, version: 5 }).F1, { outcome: "not-met", hint: "mapping written for v3, case is v5", steps: [] });
  const f = flowChecks(3, [[1, "gone"], [2, "a"], [4, "b"], [7, "c"]]);
  assert.deepEqual(f.F1, { outcome: "not-met", hint: "mapping names a removed transition; mapping names steps 4, 7, case has 3", steps: [1, 4, 7] });
  assert.equal(flowChecks(3, [[5, "a"]]).F1!.hint, "mapping names step 5, case has 3");
  assert.deepEqual(f.F2, { outcome: "met", hint: "Mapped steps follow the flow in order; 2 steps not mapped", steps: [] });
  assert.deepEqual(f.F4, { outcome: "not-met", hint: 'ends in "Locked", not in the postconditions; 2 steps not mapped', steps: [2] });
  const none = flowChecks(3, [[1, "gone"]]);
  assert.equal(none.F1!.outcome, "not-met");
  for (const id of ["F2", "F3", "F4"]) assert.deepEqual(none[id], { outcome: "not-applicable", hint: "no step mapped", steps: [] });
  assert.deepEqual(flowChecks(3, []).F2, { outcome: "not-applicable", hint: "no step mapped", steps: [] });
});

test("the loader: the number of statements does not grow with the cases of the scope (1 case and 3 linked cases prepare the same statements)", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = createFlow(db, project.id, body());
    const t1 = flow.transitions[0]!.id;
    const make = (key: string, folder: string) => {
      const item = caseWith(db, project.id, key, 3, { folder });
      setFlowLink(db, item.id, { flowId: flow.id, steps: [{ step: 1, transitionId: t1 }] });
    };
    make("ONE-1", "One");
    for (const key of ["MANY-1", "MANY-2", "MANY-3"]) make(key, "Many");
    // db.prepare is wrapped for the duration of one call; every statement a request makes is counted.
    const prepared = (run: () => unknown) => {
      const handle = db as unknown as { prepare: (sql: string) => unknown };
      const original = handle.prepare.bind(db);
      let calls = 0;
      handle.prepare = (sql: string) => (calls++, original(sql));
      try {
        run();
      } finally {
        delete (handle as { prepare?: unknown }).prepare;
      }
      return calls;
    };
    const one = prepared(() => projectChecks(db, project.id, { folder: "One" }));
    const three = prepared(() => projectChecks(db, project.id, { folder: "Many" }));
    assert.ok(one > 0, "the wrapper counted the statements of the request");
    assert.equal(three, one, "no statement per case");
    assert.equal(projectChecks(db, project.id, { folder: "Many" }).cases.filter((entry) => entry.flow).length, 3, "all three cases read their flow");
  } finally {
    await close();
  }
});

test("the loader: CaseChecks.flow and F1-F4 from a link; no link leaves them not applicable", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = createFlow(db, project.id, body());
    const [t1] = flow.transitions;
    const item = caseWith(db, project.id, "TC-1");
    const plain = caseWith(db, project.id, "TC-2");
    const before = caseChecks(db, plain.id);
    assert.equal(before.flow, null);
    for (const id of ["F1", "F2", "F3", "F4"]) assert.equal(before.checks.find((check) => check.id === id)!.hint, "no flow linked");

    save(db,item.id, { flowId: flow.id, steps: [{ step: 1, transitionId: t1!.id }] });
    updateCase(db, item.id, { title: "Locked user cannot sign in again" });
    updateCase(db, item.id, { title: "Locked user cannot sign in, ever" });
    const read = caseChecks(db, item.id);
    assert.deepEqual(read.flow, { flowId: flow.id, name: "Sign in", forVersion: 1 });
    const byId = (id: string) => read.checks.find((check) => check.id === id)!;
    assert.equal(byId("F1").hint, "mapping written for v1, case is v3");
    assert.deepEqual([byId("F2").outcome, byId("F3").outcome, byId("F4").outcome], ["met", "met", "met"]);
    assert.equal(byId("F2").hint, "Mapped steps follow the flow in order; 2 steps not mapped");

    const listed = projectChecks(db, project.id);
    assert.equal(listed.requirement, null);
    assert.deepEqual(listed.cases.find((entry) => entry.key === "TC-1")!.flow, read.flow);
    assert.deepEqual(caseChecks(db, plain.id), before, "an unlinked case reads the same once flows exist");

    updateCase(db, item.id, { status: "deprecated" });
    assert.equal(caseChecks(db, item.id).flow, null, "skipped cases carry no flow");
  } finally {
    await close();
  }
});

test("coverage: deprecated cases and steps above the count do not cover; an older-version link does; C2 per requirement", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "A" });
    createRequirement(db, project.id, { key: "FR-2", title: "B" });
    const flow = createFlow(db, project.id, body({ requirementKeys: ["FR-1"] }));
    const [t1, t2, t3] = flow.transitions.map((item) => item.id);
    const old = caseWith(db, project.id, "TC-2");
    const fresh = caseWith(db, project.id, "TC-1");
    const retired = caseWith(db, project.id, "TC-3");
    save(db,old.id, { flowId: flow.id, steps: [{ step: 1, transitionId: t1 }, { step: 3, transitionId: t2 }] });
    updateCase(db, old.id, { steps: [{ action: "Only", expected: "One" }, { action: "Two", expected: "Two" }] }); // step 3 is gone; the link is for v1
    save(db,fresh.id, { flowId: flow.id, steps: [{ step: 1, transitionId: t1 }] });
    save(db,retired.id, { flowId: flow.id, steps: [{ step: 1, transitionId: t3 }] });
    updateCase(db, retired.id, { status: "deprecated" });

    const coverage = flowCoverage(db, flow.id);
    assert.deepEqual(coverage.transitions, [
      { id: t1, cases: ["TC-1", "TC-2"] },
      { id: t2, cases: [] },
      { id: t3, cases: [] },
    ]);
    assert.deepEqual(coverage.summary, { main: { covered: 1, total: 1 }, alternative: { covered: 0, total: 1 }, negative: { covered: 0, total: 1 }, all: { covered: 1, total: 3 } });
    assert.deepEqual(getFlow(db, flow.id).coverage, coverage);
    assert.throws(() => flowCoverage(db, "0".repeat(36)), NotFoundError);

    assert.deepEqual(requirementFlows(db, project.id, "FR-1"), {
      key: "FR-1",
      c2: { outcome: "not-met", hint: "2 of 3 transitions not covered" },
      flows: [{ flowId: flow.id, name: "Sign in", covered: 1, total: 3 }],
    });
    assert.deepEqual(projectChecks(db, project.id, { requirement: "FR-2" }).requirement, { key: "FR-2", c2: { outcome: "not-applicable", hint: "no flow linked" }, flows: [] });
    assert.equal(requirementFlows(db, project.id, "NOPE").c2.outcome, "not-applicable");
    const empty = createFlow(db, project.id, { name: "Empty", requirementKeys: ["FR-2"], states: [{ name: "S", initial: true }] });
    assert.deepEqual(requirementFlows(db, project.id, "FR-2"), {
      key: "FR-2",
      c2: { outcome: "not-applicable", hint: "flow has no transitions" },
      flows: [{ flowId: empty.id, name: "Empty", covered: 0, total: 0 }],
    });
    save(db,fresh.id, { flowId: flow.id, steps: [{ step: 1, transitionId: t1 }, { step: 2, transitionId: t2 }, { step: 3, transitionId: t3 }] });
    assert.deepEqual(requirementFlows(db, project.id, "FR-1").c2, { outcome: "met", hint: "Every flow transition is walked by a case" });
  } finally {
    await close();
  }
});

test("the new lookups use their indexes", async () => {
  const { db, close } = await setup();
  try {
    const plan = (sql: string) => (db.prepare("EXPLAIN QUERY PLAN " + sql).all() as Array<{ detail: string }>).map((row) => row.detail).join(" | ");
    assert.match(plan("SELECT id FROM flows WHERE project_id = 'p'"), /USING (COVERING )?INDEX flows_project/);
    assert.match(plan("SELECT case_id FROM case_flow_links WHERE flow_id = 'f'"), /USING (COVERING )?INDEX case_flow_links_flow/);
    assert.match(plan("SELECT flow_id FROM flow_requirements WHERE requirement_id = 'r'"), /USING (COVERING )?INDEX flow_requirements_requirement/);
  } finally {
    await close();
  }
});
