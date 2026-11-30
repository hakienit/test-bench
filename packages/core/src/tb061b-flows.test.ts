// TB-061 slice b, acceptance tests for the flow model, the case mapping and the flow checks F1-F4 (criteria 25-44, 46).
// 45 and 47 are in apps/web/e2e and apps/server/src/tb061b-flows.test.ts; 46 also in migrations.test.ts. ADR 0047 and the tasks file fix the rules.
// Each test makes its own database. Hints are asserted by outcome, step numbers and the quoted values, as the tasks file allows.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { caseChecks, checkCase, ConflictError, createCase, createProject, createRequirement, getCase, InputError, listAudit, NO_CONTEXT, NotFoundError, openDb, prepareDataDir, projectChecks, updateCase, withActor, type Db, type FlowContext } from "./index.ts";
import { clearFlowLink, createFlow, deleteFlow, flowCoverage, getFlow, getFlowLink, listFlows, MAX_FLOWS, MAX_LINK_STEPS, MAX_STATES, MAX_TRANSITIONS, requirementFlows, setFlowLink, updateFlow } from "./flows.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-tb061b-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Flows" });
  return { base, db, project, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

const refusal = (run: () => unknown): [string, string] => {
  try {
    run();
  } catch (error) {
    if (error instanceof InputError) return [error.field, error.code];
    throw error;
  }
  assert.fail("the call was accepted");
};
const count = (db: Db, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The sign-in flow used by most tests: seven transitions, all three kinds, one state no path reaches (Orphan). */
const STATES = [{ name: "Start", initial: true }, { name: "Login form", initial: false }, { name: "Locked", initial: false }, { name: "Home", initial: false }, { name: "Orphan", initial: false }, { name: "Review", initial: false }];
const TRANSITIONS = [
  { from: "Start", action: "Open sign-in", to: "Login form", kind: "main" },
  { from: "Login form", action: "Fail three times", to: "Locked", kind: "negative" },
  { from: "Locked", action: "Admin unlocks", to: "Login form", kind: "alternative" },
  { from: "Login form", action: "Sign in", to: "Home", kind: "main" },
  { from: "Orphan", action: "Orphan path", to: "Home", kind: "alternative" },
  { from: "Start", action: "Ask for review", to: "Review", kind: "alternative" },
  { from: "Review", action: "Approve", to: "Home", kind: "main" },
];
const body = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: "Sign-in",
  states: STATES.map((state) => ({ ...state })),
  transitions: TRANSITIONS.map((item) => ({ ...item })),
  ...extra,
});
const made = (db: Db, projectId: string, extra: Record<string, unknown> = {}): Json => createFlow(db, projectId, body(extra));
/** Transition id by its action label. */
const tid = (flow: Json, action: string): string => flow.transitions.find((item: Json) => item.action === action).id;

/** A case with `n` steps; the postconditions default to text naming the login form. */
function kase(db: Db, projectId: string, key: string, n: number, extra: Record<string, unknown> = {}) {
  return createCase(db, projectId, {
    key,
    title: "Locked user cannot sign in " + key,
    objective: "Prove that a locked user is refused.",
    preconditions: ["A registered user"],
    testData: ["user: locked.user"],
    postconditions: ["The page shows the login form"],
    steps: Array.from({ length: n }, (_, index) => ({ action: `Do thing ${index + 1}`, expected: `Result ${index + 1} shows` })),
    ...extra,
  });
}
/** The save of a mapping carries the case version the person saw (TB-061b fix round); `version` in `input` overrides it, `undefined` removes it. */
const saveLink = (db: Db, caseId: string, input: Record<string, unknown>) => setFlowLink(db, caseId, { version: getCase(db, caseId).version, ...input });
const link = (db: Db, caseId: string, flowId: string, pairs: Array<[number, string]>) => saveLink(db, caseId, { flowId, steps: pairs.map(([step, transitionId]) => ({ step, transitionId })) });
const check = (result: Json, id: string): Json => result.checks.find((item: Json) => item.id === id);

// ---------------------------------------------------------------- criteria 25-31: the flow body

test("AC25, AC26: a flow with four states, one initial, all three transition kinds, a 500-character guard and the anchor '§3.2.1' reads back unchanged; ids are server-made", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-2", title: "Two" });
    createRequirement(db, project.id, { key: "FR-1", title: "One" });
    const guard = "g".repeat(500);
    const input = {
      name: "Sign-in flow",
      requirementKeys: ["FR-2", "FR-1"],
      states: [{ name: "Start", initial: true }, { name: "Form" }, { name: "Locked", initial: false }, { name: "Home", initial: false }],
      transitions: [
        { from: "Start", action: "Open the form", to: "Form", kind: "main", guard: "", anchor: "§3.2.1" },
        { from: "Form", action: "Fail three times", to: "Locked", kind: "negative", guard, anchor: "x".repeat(60) },
        { from: "Locked", action: "Admin unlocks", to: "Form", kind: "alternative" },
        { from: "Form", action: "Sign in", to: "Home", kind: "main", guard: "valid credentials" },
      ],
    };
    const flow: Json = createFlow(db, project.id, input);
    assert.match(flow.id, UUID);
    assert.deepEqual([flow.projectId, flow.name, flow.revision], [project.id, "Sign-in flow", 1]);
    assert.deepEqual(flow.requirementKeys, ["FR-1", "FR-2"], "keys sorted");
    assert.deepEqual(flow.states, [{ name: "Start", initial: true }, { name: "Form", initial: false }, { name: "Locked", initial: false }, { name: "Home", initial: false }], "order as saved; initial defaults to false");
    assert.equal(flow.transitions.length, 4);
    for (const [index, item] of flow.transitions.entries()) {
      assert.match(item.id, UUID);
      const sent = input.transitions[index] as Json;
      assert.deepEqual({ from: item.from, action: item.action, to: item.to, kind: item.kind, guard: item.guard, anchor: item.anchor }, { from: sent.from, action: sent.action, to: sent.to, kind: sent.kind, guard: sent.guard ?? "", anchor: sent.anchor ?? "" }, "transition " + index);
    }
    assert.equal(new Set(flow.transitions.map((item: Json) => item.id)).size, 4);
    assert.equal(flow.transitions[1].guard.length, 500);
    assert.equal(flow.transitions[0].anchor, "§3.2.1");
    assert.equal(flow.transitions[1].anchor.length, 60);
    const { coverage, ...read } = getFlow(db, flow.id) as Json;
    assert.deepEqual(read, flow, "GET reads back what POST answered");
    assert.deepEqual(coverage.transitions.map((item: Json) => item.cases), [[], [], [], []]);
    assert.deepEqual(listFlows(db, project.id), [{ id: flow.id, name: "Sign-in flow", requirementKeys: ["FR-1", "FR-2"], states: 4, transitions: 4, revision: 1, updatedAt: flow.updatedAt }]);
  } finally {
    await close();
  }
});

test("AC25: a flow with no transitions and one initial state is valid; names are trimmed; a transition names its states ignoring case and keeps the state's own spelling", async () => {
  const { db, project, close } = await setup();
  try {
    const bare: Json = createFlow(db, project.id, { name: "  Only a state  ", states: [{ name: "  Start  ", initial: true }] });
    assert.deepEqual([bare.name, bare.states, bare.transitions, bare.requirementKeys], ["Only a state", [{ name: "Start", initial: true }], [], []]);
    const flow: Json = createFlow(db, project.id, { name: "Case", states: [{ name: "Start", initial: true }, { name: "Locked" }], transitions: [{ from: "start", action: "Lock", to: "LOCKED", kind: "main" }] });
    assert.deepEqual([flow.transitions[0].from, flow.transitions[0].to], ["Start", "Locked"]);
  } finally {
    await close();
  }
});

test("AC27: a flow name that is empty, blank, missing or over 120 characters is refused on name; 120 is accepted; control characters are invalid", async () => {
  const { db, project, close } = await setup();
  try {
    const states = [{ name: "Start", initial: true }];
    for (const [name, code] of [["", "required"], ["   ", "required"], [undefined, "required"], [7, "required"], ["n".repeat(121), "too-long"], ["bad\u0001name", "invalid"]] as Array<[unknown, string]>)
      assert.deepEqual(refusal(() => createFlow(db, project.id, { name, states })), ["name", code], JSON.stringify(name));
    assert.equal((createFlow(db, project.id, { name: "n".repeat(120), states }) as Json).name.length, 120);
    assert.equal(count(db, "flows"), 1, "a refused flow is not written");
  } finally {
    await close();
  }
});

test("AC28: no initial state, or two, is refused with initial-state on states; an initial that is not a boolean is invalid", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = (states: unknown) => () => createFlow(db, project.id, { name: "F", states });
    assert.deepEqual(refusal(flow([{ name: "A" }, { name: "B", initial: false }])), ["states", "initial-state"]);
    assert.deepEqual(refusal(flow([{ name: "A", initial: true }, { name: "B", initial: true }])), ["states", "initial-state"]);
    assert.deepEqual(refusal(flow([{ name: "A", initial: "yes" }])), ["states", "invalid"]);
    assert.deepEqual(refusal(flow([{ name: "A", initial: 1 }])), ["states", "invalid"]);
    assert.ok(createFlow(db, project.id, { name: "F", states: [{ name: "A" }, { name: "B", initial: true }] }));
  } finally {
    await close();
  }
});

test("AC29: a transition naming a missing state is unknown-state on transitions; two states equal ignoring case are duplicate on states", async () => {
  const { db, project, close } = await setup();
  try {
    const states = [{ name: "Start", initial: true }, { name: "Locked" }];
    const move = (from: string, to: string) => () => createFlow(db, project.id, { name: "F", states, transitions: [{ from, action: "Go", to, kind: "main" }] });
    assert.deepEqual(refusal(move("Start", "Nowhere")), ["transitions", "unknown-state"]);
    assert.deepEqual(refusal(move("Nowhere", "Locked")), ["transitions", "unknown-state"]);
    assert.deepEqual(refusal(() => createFlow(db, project.id, { name: "F", states: [{ name: "Start", initial: true }, { name: "Locked" }, { name: "locked" }] })), ["states", "duplicate"]);
    assert.deepEqual(refusal(() => createFlow(db, project.id, { name: "F", states: [{ name: "Start", initial: true }, { name: " Start " }] })), ["states", "duplicate"], "names are compared trimmed");
    assert.ok(move("Start", "Locked")());
  } finally {
    await close();
  }
});

test("AC30: 50 states and 200 transitions are accepted, 51 and 201 are too-many (states, transitions); the 101st flow of a project is too-many (flows), another project is not affected", async () => {
  const { db, project, close } = await setup();
  try {
    assert.deepEqual([MAX_STATES, MAX_TRANSITIONS, MAX_FLOWS, MAX_LINK_STEPS], [50, 200, 100, 100]);
    const states = (n: number) => Array.from({ length: n }, (_, index) => ({ name: "S" + index, initial: index === 0 }));
    assert.equal((createFlow(db, project.id, { name: "Fifty", states: states(50) }) as Json).states.length, 50);
    assert.deepEqual(refusal(() => createFlow(db, project.id, { name: "F51", states: states(51) })), ["states", "too-many"]);
    const moves = (n: number) => Array.from({ length: n }, (_, index) => ({ from: "S0", action: "Go " + index, to: "S1", kind: "main" }));
    assert.equal((createFlow(db, project.id, { name: "TwoHundred", states: states(2), transitions: moves(200) }) as Json).transitions.length, 200);
    assert.deepEqual(refusal(() => createFlow(db, project.id, { name: "T201", states: states(2), transitions: moves(201) })), ["transitions", "too-many"]);
    // The caps come before the content checks: 51 states with an empty name is too-many, not required.
    assert.deepEqual(refusal(() => createFlow(db, project.id, { name: "F", states: [{ name: "", initial: true }, ...states(50)] })), ["states", "too-many"]);

    for (let index = 2; index < 100; index++) createFlow(db, project.id, { name: "Bulk " + index, states: [{ name: "Start", initial: true }] });
    assert.equal(count(db, "flows"), 100);
    assert.deepEqual(refusal(() => createFlow(db, project.id, { name: "One too many", states: [{ name: "Start", initial: true }] })), ["flows", "too-many"]);
    assert.equal(count(db, "flows"), 100);
    const other = createProject(db, { name: "Other" });
    assert.ok(createFlow(db, other.id, { name: "Fine", states: [{ name: "Start", initial: true }] }));
  } finally {
    await close();
  }
});

test("AC31: an unknown requirement key is unknown-requirement on requirementKeys; a key of another project is unknown too; a malformed list is invalid; the field is checked before states", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "One" });
    const other = createProject(db, { name: "Other" });
    createRequirement(db, other.id, { key: "FR-9", title: "Elsewhere" });
    const flow = (requirementKeys: unknown, extra: Record<string, unknown> = {}) => () => createFlow(db, project.id, { name: "F", states: [{ name: "Start", initial: true }], requirementKeys, ...extra });
    assert.deepEqual(refusal(flow(["FR-1", "FR-404"])), ["requirementKeys", "unknown-requirement"]);
    assert.deepEqual(refusal(flow(["FR-9"])), ["requirementKeys", "unknown-requirement"], "keys resolve within the project only");
    assert.deepEqual(refusal(flow("FR-1")), ["requirementKeys", "invalid"]);
    assert.deepEqual(refusal(flow([7])), ["requirementKeys", "invalid"]);
    assert.deepEqual(refusal(flow([""])), ["requirementKeys", "invalid"]);
    assert.deepEqual(refusal(flow(["K".repeat(61)])), ["requirementKeys", "invalid"]);
    assert.deepEqual(refusal(flow(Array.from({ length: 51 }, (_, index) => "FR-" + index))), ["requirementKeys", "invalid"], "over 50 keys");
    assert.deepEqual(refusal(flow(["FR-404"], { states: [] })), ["requirementKeys", "unknown-requirement"], "keys before states");
    assert.deepEqual(refusal(flow(["FR-1"], { name: "" })), ["name", "required"], "name before keys");
    assert.equal(count(db, "flows"), 0);
    assert.deepEqual((flow(["FR-1", "FR-1"])() as Json).requirementKeys, ["FR-1"], "a repeated key is one row");
  } finally {
    await close();
  }
});

test("AC25-AC31: the error order: name, requirementKeys, states (required, too-many, name, initial flag, duplicate, initial-state), then transitions (not an array, too-many, then the fields)", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = (extra: Record<string, unknown>) => () => createFlow(db, project.id, { name: "F", states: [{ name: "Start", initial: true }, { name: "End" }], ...extra });
    assert.deepEqual(refusal(flow({ states: undefined })), ["states", "required"]);
    assert.deepEqual(refusal(flow({ states: [] })), ["states", "required"]);
    assert.deepEqual(refusal(flow({ states: [{ name: "a".repeat(121), initial: true }] })), ["states", "too-long"]);
    assert.deepEqual(refusal(flow({ states: [{ name: "", initial: true }] })), ["states", "required"]);
    assert.deepEqual(refusal(flow({ states: [{ name: "a\u0007", initial: true }] })), ["states", "invalid"]);
    // duplicate is reported before initial-state
    assert.deepEqual(refusal(flow({ states: [{ name: "A" }, { name: "a" }] })), ["states", "duplicate"]);
    assert.deepEqual(refusal(flow({ transitions: "none" })), ["transitions", "invalid"]);
    assert.deepEqual(refusal(flow({ transitions: {} })), ["transitions", "invalid"]);
    // a state error comes before a transition error
    assert.deepEqual(refusal(flow({ states: [{ name: "A" }], transitions: [{ from: "x", action: "", to: "y", kind: "?" }] })), ["states", "initial-state"]);
    // the transition count comes before the content of a transition
    assert.deepEqual(refusal(flow({ transitions: Array.from({ length: 201 }, () => ({})) })), ["transitions", "too-many"]);
    // the unknown-state check comes before the action text
    assert.deepEqual(refusal(flow({ transitions: [{ from: "Start", action: "", to: "Nowhere", kind: "main" }] })), ["transitions", "unknown-state"]);
  } finally {
    await close();
  }
});

test("AC25, AC26: transition text rules: action 1-300 (empty, 301 refused), guard up to 500 (501 refused), anchor up to 60 (61 refused), kind one of three, control characters invalid; all on transitions", async () => {
  const { db, project, close } = await setup();
  try {
    const states = [{ name: "Start", initial: true }, { name: "End" }];
    const one = (extra: Record<string, unknown>) => () => createFlow(db, project.id, { name: "F", states, transitions: [{ from: "Start", action: "Go", to: "End", kind: "main", ...extra }] });
    const flow = one({ action: "a".repeat(300), guard: "g".repeat(500), anchor: "x".repeat(60) })() as Json;
    assert.deepEqual([flow.transitions[0].action.length, flow.transitions[0].guard.length, flow.transitions[0].anchor.length], [300, 500, 60]);
    for (const extra of [{ action: "" }, { action: "   " }, { action: undefined }, { action: "a".repeat(301) }, { action: "a\u0000b" }, { guard: "g".repeat(501) }, { guard: "g\u001fh" }, { anchor: "x".repeat(61) }, { anchor: "x\u007fy" }, { guard: 5 }])
      assert.deepEqual(refusal(one(extra))[0], "transitions", JSON.stringify(extra));
    assert.deepEqual(refusal(one({ action: "a".repeat(301) })), ["transitions", "too-long"]);
    assert.deepEqual(refusal(one({ action: "" })), ["transitions", "required"]);
    assert.deepEqual(refusal(one({ guard: "g".repeat(501) })), ["transitions", "too-long"]);
    assert.deepEqual(refusal(one({ anchor: "x".repeat(61) })), ["transitions", "too-long"]);
    assert.deepEqual(refusal(one({ anchor: "x\u0001" })), ["transitions", "invalid"]);
    for (const kind of ["Main", "other", "", undefined, 1]) assert.deepEqual(refusal(one({ kind })), ["transitions", "invalid"], "kind " + String(kind));
    for (const kind of ["main", "alternative", "negative"]) assert.ok(one({ kind })());
    assert.deepEqual(refusal(one({ id: "00000000-0000-4000-8000-0000000000aa" })), ["transitions", "invalid"], "an id on create is not accepted: none exists yet");
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- criterion 32: conflict check on update

test("AC32: two updates from revision 1: the first saves and reads revision 2, the second is a flow-changed conflict and nothing of it is written", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const first = updateFlow(db, flow.id, body({ name: "First", revision: 1 })) as Json;
    assert.equal(first.revision, 2);
    assert.equal(first.name, "First");
    assert.throws(() => updateFlow(db, flow.id, body({ name: "Second", revision: 1, states: [{ name: "Only", initial: true }], transitions: [] })), (error: unknown) => error instanceof ConflictError && error.message === "flow-changed");
    const { coverage: _coverage, ...read } = getFlow(db, flow.id) as Json;
    assert.deepEqual(read, first, "only the first save's content is stored");
    assert.equal(read.states.length, STATES.length);
    assert.equal(read.transitions.length, TRANSITIONS.length);
    // From the new revision the next save goes through, and a save with no change still adds one.
    const same = updateFlow(db, flow.id, body({ name: "First", revision: 2 })) as Json;
    assert.equal(same.revision, 3);
    // A refused save does not use up a revision.
    assert.deepEqual(refusal(() => updateFlow(db, flow.id, body({ name: "", revision: 3 }))), ["name", "required"]);
    assert.equal((getFlow(db, flow.id) as Json).revision, 3);
  } finally {
    await close();
  }
});

test("AC32: revision is checked first: missing, zero, negative, fractional or non-numeric is invalid on revision even when the body is also wrong; an unknown flow is not-found", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    for (const revision of [undefined, 0, -1, 1.5, "1", null, true]) assert.deepEqual(refusal(() => updateFlow(db, flow.id, body({ revision, name: "" }))), ["revision", "invalid"], String(revision));
    assert.throws(() => updateFlow(db, "00000000-0000-4000-8000-0000000000aa", body({ revision: 1 })), (error: unknown) => error instanceof NotFoundError);
    assert.throws(() => getFlow(db, "00000000-0000-4000-8000-0000000000aa"), (error: unknown) => error instanceof NotFoundError);
    assert.equal((getFlow(db, flow.id) as Json).revision, 1);
  } finally {
    await close();
  }
});

test("AC32: a transition keeps its id across saves; a transition left out is removed; a new one gets a new id; a foreign or repeated id is invalid on transitions and nothing is written", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const other = createFlow(db, project.id, { name: "Other", states: [{ name: "Start", initial: true }, { name: "End" }], transitions: [{ from: "Start", action: "Elsewhere", to: "End", kind: "main" }] }) as Json;
    const kept = flow.transitions[3];
    const edited = updateFlow(db, flow.id, {
      ...body({ revision: 1 }),
      transitions: [{ ...kept, action: "Sign in again", guard: "now with a guard" }, { from: "Start", action: "A new one", to: "Home", kind: "negative" }],
    }) as Json;
    assert.equal(edited.transitions.length, 2);
    assert.equal(edited.transitions[0].id, kept.id, "the id is kept");
    assert.deepEqual([edited.transitions[0].action, edited.transitions[0].guard], ["Sign in again", "now with a guard"]);
    assert.match(edited.transitions[1].id, UUID);
    assert.ok(!flow.transitions.some((item: Json) => item.id === edited.transitions[1].id), "a new transition gets a new id");
    assert.ok(!edited.transitions.some((item: Json) => item.action === "Open sign-in"), "a transition left out is removed");

    const send = (transitions: unknown[]) => () => updateFlow(db, flow.id, { ...body({ revision: 2 }), transitions });
    const bad = { from: "Start", action: "Stolen", to: "Home", kind: "main" };
    assert.deepEqual(refusal(send([{ ...bad, id: other.transitions[0].id }])), ["transitions", "invalid"], "an id of another flow");
    assert.deepEqual(refusal(send([{ ...bad, id: "00000000-0000-4000-8000-0000000000bb" }])), ["transitions", "invalid"], "an id nobody has");
    assert.deepEqual(refusal(send([{ ...bad, id: kept.id }, { ...bad, id: kept.id }])), ["transitions", "invalid"], "a repeated id");
    assert.deepEqual(refusal(send([{ ...bad, id: 5 }])), ["transitions", "invalid"]);
    const stored = getFlow(db, flow.id) as Json;
    assert.equal(stored.revision, 2, "a refused save changes nothing");
    assert.deepEqual(stored.transitions.map((item: Json) => item.id), edited.transitions.map((item: Json) => item.id));
    assert.equal((getFlow(db, other.id) as Json).transitions[0].action, "Elsewhere");
  } finally {
    await close();
  }
});

test("AC31, AC32: an update replaces the requirement keys (sorted on read); the list answer counts states and transitions", async () => {
  const { db, project, close } = await setup();
  try {
    for (const key of ["FR-1", "FR-2", "FR-3"]) createRequirement(db, project.id, { key, title: key });
    const flow = made(db, project.id, { requirementKeys: ["FR-3", "FR-1"] });
    assert.deepEqual(flow.requirementKeys, ["FR-1", "FR-3"]);
    const edited = updateFlow(db, flow.id, body({ revision: 1, requirementKeys: ["FR-2"] })) as Json;
    assert.deepEqual(edited.requirementKeys, ["FR-2"]);
    assert.equal(count(db, "flow_requirements"), 1);
    assert.deepEqual(refusal(() => updateFlow(db, flow.id, body({ revision: 2, requirementKeys: ["FR-9"] }))), ["requirementKeys", "unknown-requirement"]);
    assert.deepEqual((getFlow(db, flow.id) as Json).requirementKeys, ["FR-2"]);
    const none = updateFlow(db, flow.id, body({ revision: 2, requirementKeys: undefined })) as Json;
    assert.deepEqual(none.requirementKeys, [], "an omitted optional list is empty");
    // Order of the list: by name, then id.
    createFlow(db, project.id, { name: "Aardvark", states: [{ name: "Start", initial: true }] });
    assert.deepEqual(listFlows(db, project.id).map((item: Json) => item.name), ["Aardvark", "Sign-in"]);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- criteria 33-35: delete and mapping

test("AC33: deleting a flow removes its mappings and requirement rows; no case changes (version, updatedAt, versions); one flow.delete audit row counts the mappings", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "One" });
    const flow = made(db, project.id, { requirementKeys: ["FR-1"] });
    const keep = made(db, project.id, { name: "Other flow" });
    const one = kase(db, project.id, "TC-1", 2);
    const two = kase(db, project.id, "TC-2", 2);
    const third = kase(db, project.id, "TC-3", 2);
    link(db, one.id, flow.id, [[1, tid(flow, "Open sign-in")]]);
    link(db, two.id, flow.id, [[2, tid(flow, "Sign in")]]);
    link(db, third.id, keep.id, [[1, tid(keep, "Open sign-in")]]);
    const snapshot = () => [one, two, third].map((item) => ({ ...getCase(db, item.id) }));
    const before = { cases: snapshot(), versions: count(db, "case_versions") };
    assert.equal(count(db, "case_flow_links"), 3);

    deleteFlow(db, flow.id);
    assert.throws(() => getFlow(db, flow.id), (error: unknown) => error instanceof NotFoundError);
    assert.deepEqual([getFlowLink(db, one.id), getFlowLink(db, two.id)], [{ link: null }, { link: null }]);
    assert.equal((getFlowLink(db, third.id) as Json).link.flowId, keep.id, "another flow's mapping stays");
    assert.equal(count(db, "flow_requirements"), 0);
    assert.deepEqual(snapshot(), before.cases, "no case row changed: version, updatedAt, updatedBy, steps");
    assert.equal(count(db, "case_versions"), before.versions);
    const entries = listAudit(db, 500).filter((entry) => entry.action === "flow.delete");
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.target, flow.id);
    assert.equal(entries[0]!.projectId, project.id);
    assert.deepEqual(entries[0]!.detail, { projectId: project.id, name: "Sign-in", mappings: 2 });
    assert.throws(() => deleteFlow(db, flow.id), (error: unknown) => error instanceof NotFoundError, "a second delete is not-found");
    assert.equal(listAudit(db, 500).filter((entry) => entry.action === "flow.delete").length, 1);
  } finally {
    await close();
  }
});

test("AC34: saving a flow link reads back; forVersion is the case's version; the case row, version, updatedAt, updatedBy and versions are untouched; case.flow-link is audited with scalars", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 3);
    const before = { kase: { ...getCase(db, item.id) }, versions: count(db, "case_versions") };
    assert.deepEqual(getFlowLink(db, item.id), { link: null });
    const saved = link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [3, tid(flow, "Fail three times")]]) as Json;
    assert.equal(saved.link.flowId, flow.id);
    assert.equal(saved.link.flowName, "Sign-in");
    assert.equal(saved.link.forVersion, 1);
    assert.deepEqual(saved.link.steps, [{ step: 1, transitionId: tid(flow, "Open sign-in") }, { step: 3, transitionId: tid(flow, "Fail three times") }]);
    assert.deepEqual(getFlowLink(db, item.id), saved, "GET reads back what PUT answered");
    assert.deepEqual({ ...getCase(db, item.id) }, before.kase, "the case is not written");
    assert.equal(count(db, "case_versions"), before.versions);
    const entry = listAudit(db, 500).find((row) => row.action === "case.flow-link")!;
    assert.equal(entry.target, item.id);
    assert.deepEqual(entry.detail, { projectId: project.id, key: "TC-1", version: 1, flowId: flow.id, linked: true, steps: 2 });
    assert.equal(entry.projectId, project.id);
    // Unsorted steps are read back in step order.
    const again = link(db, item.id, flow.id, [[3, tid(flow, "Fail three times")], [1, tid(flow, "Open sign-in")]]) as Json;
    assert.deepEqual(again.link.steps.map((step: Json) => step.step), [1, 3]);
    // An empty mapping is allowed, and a new link replaces the old one (one flow per case).
    const second = made(db, project.id, { name: "Second" });
    const empty = saveLink(db, item.id, { flowId: second.id, steps: [] }) as Json;
    assert.deepEqual([empty.link.flowId, empty.link.steps], [second.id, []]);
    assert.equal(count(db, "case_flow_links"), 1);
    assert.throws(() => setFlowLink(db, "00000000-0000-4000-8000-0000000000aa", { flowId: flow.id, steps: [], version: 1 }), (error: unknown) => error instanceof NotFoundError);
  } finally {
    await close();
  }
});

test("AC34: the link is valid for the version it was written for: forVersion follows the case when the mapping is saved again; removing a link audits linked false only when one existed", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 2);
    updateCase(db, item.id, { title: "A different title for version two" });
    assert.equal((link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")]]) as Json).link.forVersion, 2);
    updateCase(db, item.id, { title: "A different title for version three" });
    assert.equal((getFlowLink(db, item.id) as Json).link.forVersion, 2, "a case edit does not move the mapping");
    assert.equal((link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")]]) as Json).link.forVersion, 3);
    clearFlowLink(db, item.id);
    assert.deepEqual(getFlowLink(db, item.id), { link: null });
    const removed = listAudit(db, 500).filter((row) => row.action === "case.flow-link" && row.detail.linked === false);
    assert.equal(removed.length, 1);
    assert.deepEqual(removed[0]!.detail, { projectId: project.id, key: "TC-1", version: 3, flowId: flow.id, linked: false, steps: 0 });
    clearFlowLink(db, item.id);
    assert.equal(listAudit(db, 500).filter((row) => row.action === "case.flow-link" && row.detail.linked === false).length, 1, "no link removed, no audit row");
    assert.throws(() => clearFlowLink(db, "00000000-0000-4000-8000-0000000000aa"), (error: unknown) => error instanceof NotFoundError);
  } finally {
    await close();
  }
});

test("AC35: a step above the case's step count, a transition of another flow, a flow of another project, an unknown flow are 400 (steps, steps, flowId, flowId) and the old link stays", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const sibling = made(db, project.id, { name: "Sibling" });
    const other = createProject(db, { name: "Other" });
    const foreign = createFlow(db, other.id, { name: "Foreign", states: [{ name: "Start", initial: true }, { name: "End" }], transitions: [{ from: "Start", action: "Go", to: "End", kind: "main" }] }) as Json;
    const item = kase(db, project.id, "TC-1", 3);
    const good = link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")]]);
    const t1 = tid(flow, "Open sign-in");
    const put = (input: Record<string, unknown>) => () => saveLink(db, item.id, input);
    assert.deepEqual(refusal(put({ flowId: flow.id, steps: [{ step: 9, transitionId: t1 }] })), ["steps", "invalid"], "step 9 of 3");
    assert.deepEqual(refusal(put({ flowId: flow.id, steps: [{ step: 4, transitionId: t1 }] })), ["steps", "invalid"], "the first step above the count");
    assert.ok(put({ flowId: flow.id, steps: [{ step: 3, transitionId: t1 }] })(), "the last step is allowed");
    assert.deepEqual(refusal(put({ flowId: flow.id, steps: [{ step: 1, transitionId: tid(sibling, "Open sign-in") }] })), ["steps", "invalid"], "a transition of another flow");
    assert.deepEqual(refusal(put({ flowId: flow.id, steps: [{ step: 1, transitionId: "00000000-0000-4000-8000-0000000000aa" }] })), ["steps", "invalid"], "a transition nobody has");
    assert.deepEqual(refusal(put({ flowId: foreign.id, steps: [] })), ["flowId", "invalid"], "a flow of another project: invalid, never not-found");
    assert.deepEqual(refusal(put({ flowId: foreign.id, steps: [{ step: 1, transitionId: foreign.transitions[0].id }] })), ["flowId", "invalid"], "the flow is checked before the steps");
    assert.deepEqual(refusal(put({ flowId: "00000000-0000-4000-8000-0000000000aa", steps: [] })), ["flowId", "invalid"], "an unknown flow");
    for (const flowId of [undefined, 7, null, {}]) assert.deepEqual(refusal(put({ flowId, steps: [] })), ["flowId", "invalid"], "flowId " + JSON.stringify(flowId));
    for (const steps of [undefined, "none", {}, [{ step: 0, transitionId: t1 }], [{ step: -1, transitionId: t1 }], [{ step: 1.5, transitionId: t1 }], [{ step: "1", transitionId: t1 }], [{ step: 1 }], [{ step: 1, transitionId: 5 }], [null], [{ step: 1, transitionId: t1 }, { step: 1, transitionId: t1 }]])
      assert.deepEqual(refusal(put({ flowId: flow.id, steps })), ["steps", "invalid"], "steps " + JSON.stringify(steps));
    // A case holds at most 100 steps, so 100 entries is the largest honest mapping and a 101st entry is refused.
    const big = kase(db, project.id, "TC-BIG", 100);
    const many = (n: number) => Array.from({ length: n }, (_, index) => ({ step: index + 1, transitionId: t1 }));
    assert.deepEqual(refusal(() => saveLink(db, big.id, { flowId: flow.id, steps: many(101) })), ["steps", "invalid"], "over 100 mapped steps");
    assert.equal(((saveLink(db, big.id, { flowId: flow.id, steps: many(100) }) as Json).link.steps as unknown[]).length, 100);
    // Whatever was refused, the earlier link is still there; the case was not written.
    assert.equal((getFlowLink(db, item.id) as Json).link.steps.length, 1);
    assert.equal((getFlowLink(db, item.id) as Json).link.steps[0].step, 3, "the last accepted save is the one read back");
    assert.notDeepEqual(good, getFlowLink(db, item.id));
    assert.equal(getCase(db, item.id).version, 1);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- criteria 36-42: the flow checks

test("AC36: a mapping written for v3 and a case now at v5 makes F1 not met 'mapping written for v3, case is v5'; saving the mapping again makes it met", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 2);
    updateCase(db, item.id, { title: "Second version of the title" });
    updateCase(db, item.id, { title: "Third version of the title" });
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")]]);
    assert.equal(check(caseChecks(db, item.id), "F1").outcome, "met");
    updateCase(db, item.id, { title: "Fourth version of the title" });
    updateCase(db, item.id, { title: "Fifth version of the title" });
    const result: Json = caseChecks(db, item.id);
    const f1 = check(result, "F1");
    assert.equal(result.version, 5);
    assert.equal(f1.outcome, "not-met");
    assert.equal(f1.hint, "mapping written for v3, case is v5");
    assert.deepEqual(result.flow, { flowId: flow.id, name: "Sign-in", forVersion: 3 });
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")]]);
    assert.equal(check(caseChecks(db, item.id), "F1").outcome, "met");
  } finally {
    await close();
  }
});

test("AC37: a case with no flow link has F1-F4 not applicable 'no flow linked', flow null, and the same review before and after flows exist (another case's link does not leak)", async () => {
  const { db, project, close } = await setup();
  try {
    const item = kase(db, project.id, "TC-1", 2);
    const before: Json = caseChecks(db, item.id);
    assert.equal(before.flow, null);
    for (const id of ["F1", "F2", "F3", "F4"]) assert.deepEqual([check(before, id).outcome, check(before, id).hint], ["not-applicable", "no flow linked"], id);
    assert.equal(before.groupScores.flow, null);
    const flow = made(db, project.id);
    const mapped = kase(db, project.id, "TC-2", 2);
    link(db, mapped.id, flow.id, [[1, tid(flow, "Open sign-in")]]);
    assert.deepEqual(caseChecks(db, item.id), before, "the same review of the same case after a flow exists and another case is mapped");
    const all: Json = projectChecks(db, project.id);
    assert.equal(all.cases.find((row: Json) => row.key === "TC-1").flow, null);
    assert.equal(all.cases.find((row: Json) => row.key === "TC-2").flow.flowId, flow.id);
    // A link that is removed returns the case to 'no flow linked'.
    clearFlowLink(db, mapped.id);
    assert.equal(check(caseChecks(db, mapped.id), "F2").hint, "no flow linked");
  } finally {
    await close();
  }
});

test("AC38: steps 1, 2, 3 mapped to transitions that chain make F2 met; F3 and F4 met too, and the flow group scores 100", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 3, { postconditions: ["The Login form is shown again"] });
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")], [3, tid(flow, "Admin unlocks")]]);
    const result: Json = caseChecks(db, item.id);
    for (const id of ["F1", "F2", "F3", "F4"]) assert.equal(check(result, id).outcome, "met", id + ": " + check(result, id).hint);
    assert.equal(check(result, "F2").hint, check(result, "F2").title, "no suffix when every step is mapped");
    assert.equal(result.groupScores.flow, 100);
  } finally {
    await close();
  }
});

test("AC39: step 2 mapped to a transition that does not start where step 1's ended makes F2 not met naming steps 1 and 2; every broken pair is named; a gap of unmapped steps may chain", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 4);
    // 1 ends in "Login form"; 2 starts at "Locked": broken.
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Admin unlocks")]]);
    const f2 = check(caseChecks(db, item.id), "F2");
    assert.equal(f2.outcome, "not-met");
    assert.deepEqual(f2.steps, [1, 2]);
    assert.match(f2.hint, /steps 1 and 2 do not chain/);
    // Several broken pairs: (1,2) and (2,3); the steps are their union.
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Admin unlocks")], [3, tid(flow, "Open sign-in")]]);
    const several = check(caseChecks(db, item.id), "F2");
    assert.deepEqual([several.outcome, several.steps], ["not-met", [1, 2, 3]]);
    assert.match(several.hint, /1 and 2/);
    assert.match(several.hint, /2 and 3/);
    // A gap: steps 1 and 3 chain (Login form, then Login form -> Locked); step 2 is simply not mapped.
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [3, tid(flow, "Fail three times")]]);
    const gap = check(caseChecks(db, item.id), "F2");
    assert.equal(gap.outcome, "met");
    assert.match(gap.hint, /; 2 steps not mapped$/);
    // Mapped out of order in the request: the steps are judged in step order.
    link(db, item.id, flow.id, [[3, tid(flow, "Fail three times")], [1, tid(flow, "Open sign-in")]]);
    assert.equal(check(caseChecks(db, item.id), "F2").outcome, "met");
  } finally {
    await close();
  }
});

test("AC40: F3: a first mapped transition that starts at the initial state, at a state reachable from it (also only through an alternative transition) is met; at an unreachable state it is not met naming step 1", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 2);
    const f3 = (action: string) => {
      link(db, item.id, flow.id, [[1, tid(flow, action)]]);
      return check(caseChecks(db, item.id), "F3");
    };
    assert.equal(f3("Open sign-in").outcome, "met", "starts at the initial state");
    assert.equal(f3("Admin unlocks").outcome, "met", "Locked is reachable through a negative transition");
    assert.equal(f3("Approve").outcome, "met", "Review is reachable only through an alternative transition");
    const bad = f3("Orphan path");
    assert.equal(bad.outcome, "not-met");
    assert.deepEqual(bad.steps, [1]);
    assert.ok(bad.hint.includes('"Orphan"') && bad.hint.includes('"Start"'), bad.hint);
    assert.equal(check(caseChecks(db, item.id), "F2").outcome, "met", "one mapped step has nothing to chain with");
    // F3 judges the first mapped step, whichever number it has.
    link(db, item.id, flow.id, [[2, tid(flow, "Orphan path")]]);
    assert.deepEqual(check(caseChecks(db, item.id), "F3").steps, [2]);
  } finally {
    await close();
  }
});

test("AC41: F4: a last mapped transition ending in 'Locked' with postconditions that lack it is not met naming the last step; with 'Locked' (any case) it is met; 'Unlocked' does not match", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 2, { postconditions: ["The page shows the login form"] });
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")]]);
    const f4 = (postconditions: string[]) => {
      updateCase(db, item.id, { postconditions });
      link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")]]);
      return check(caseChecks(db, item.id), "F4");
    };
    const bad = f4(["The page shows the login form"]);
    assert.equal(bad.outcome, "not-met");
    assert.deepEqual(bad.steps, [2]);
    assert.ok(bad.hint.includes('"Locked"'), bad.hint);
    assert.equal(f4(["The account is Locked"]).outcome, "met");
    assert.equal(f4(["the account is locked"]).outcome, "met", "case-insensitive");
    assert.equal(f4(["The account is locked."]).outcome, "met", "punctuation after the word");
    assert.equal(f4(["Something else", "The account is locked"]).outcome, "met", "any postcondition line");
    assert.equal(f4(["The account is unlocked"]).outcome, "not-met", "'Locked' is not found in 'unlocked'");
    assert.equal(f4(["The account is   LOCKED   now"]).outcome, "met", "whitespace-normalised");
    assert.equal(f4([]).outcome, "not-met", "no postconditions");
  } finally {
    await close();
  }
});

test("AC42: with steps left unmapped F2-F4 consider only mapped steps and say how many were not mapped (singular and plural); an empty mapping is 'no step mapped'", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 5, { postconditions: ["The Login form is shown again"] });
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")], [3, tid(flow, "Admin unlocks")]]);
    let result: Json = caseChecks(db, item.id);
    for (const id of ["F2", "F3", "F4"]) {
      assert.equal(check(result, id).outcome, "met", id + ": " + check(result, id).hint);
      assert.match(check(result, id).hint, /; 2 steps not mapped$/, id);
    }
    assert.equal(check(result, "F1").outcome, "met");
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")], [3, tid(flow, "Admin unlocks")], [4, tid(flow, "Sign in")]]);
    result = caseChecks(db, item.id);
    for (const id of ["F2", "F3", "F4"]) assert.match(check(result, id).hint, /; 1 step not mapped$/, id + " singular");
    // A not-met hint carries the count too.
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [3, tid(flow, "Admin unlocks")]]);
    const broken = check(caseChecks(db, item.id), "F2");
    assert.equal(broken.outcome, "not-met");
    assert.match(broken.hint, /; 3 steps not mapped$/);
    // Nothing mapped.
    saveLink(db, item.id, { flowId: flow.id, steps: [] });
    result = caseChecks(db, item.id);
    assert.equal(check(result, "F1").outcome, "met");
    for (const id of ["F2", "F3", "F4"]) assert.deepEqual([check(result, id).outcome, check(result, id).hint.startsWith("no step mapped")], ["not-applicable", true], id);
  } finally {
    await close();
  }
});

test("AC36, AC42: stale entries: a step above the case's step count, a removed transition and an older version make F1 not met naming them; stale entries leave F2-F4 and count as unmapped; never an error", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const item = kase(db, project.id, "TC-1", 3, { postconditions: ["The Login form is shown again"] });
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")], [3, tid(flow, "Admin unlocks")]]);
    // Step 3 disappears: the case now has two steps (and a new version).
    updateCase(db, item.id, { steps: [{ action: "Do thing 1", expected: "Result 1 shows" }, { action: "Do thing 2", expected: "Result 2 shows" }] });
    let result: Json = caseChecks(db, item.id);
    assert.equal(check(result, "F1").outcome, "not-met");
    assert.match(check(result, "F1").hint, /mapping names step 3, case has 2/);
    assert.match(check(result, "F1").hint, /mapping written for v1, case is v2/);
    assert.ok(check(result, "F1").steps.includes(3));
    // F2-F4 judge steps 1-2: the last mapped transition now ends in "Locked", which the postconditions lack.
    assert.equal(check(result, "F2").outcome, "met");
    assert.deepEqual([check(result, "F4").outcome, check(result, "F4").steps], ["not-met", [2]]);
    // A transition removed from the flow: its entry is stale, the other entries stay valid.
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")], [2, tid(flow, "Fail three times")]]);
    const edited = updateFlow(db, flow.id, { ...body({ revision: 1 }), transitions: flow.transitions.filter((item: Json) => item.action !== "Fail three times") }) as Json;
    assert.equal(edited.transitions.length, TRANSITIONS.length - 1);
    result = caseChecks(db, item.id);
    assert.equal(check(result, "F1").outcome, "not-met");
    assert.match(check(result, "F1").hint, /removed transition/);
    assert.deepEqual(check(result, "F1").steps, [2]);
    assert.equal(check(result, "F2").outcome, "met", "only step 1 is valid: nothing to chain");
    assert.match(check(result, "F2").hint, /; 1 step not mapped$/);
    // Every entry stale: F2-F4 have nothing to judge.
    link(db, item.id, flow.id, [[2, tid(flow, "Open sign-in")]]);
    updateFlow(db, flow.id, { ...body({ revision: 2 }), transitions: [] });
    result = caseChecks(db, item.id);
    assert.equal(check(result, "F1").outcome, "not-met");
    for (const id of ["F2", "F3", "F4"]) assert.equal(check(result, id).outcome, "not-applicable", id);
    assert.ok(check(result, "F2").hint.startsWith("no step mapped"));
  } finally {
    await close();
  }
});

test("AC38-AC41: the checks on a FlowContext (the browser-safe input): chain, reachability over every transition, whole-word end state, an old mapping, no mapping, no flow", async () => {
  const { db, project, close } = await setup();
  try {
    const item = kase(db, project.id, "TC-1", 3);
    updateCase(db, item.id, { title: "Second version of the title" });
    const current = getCase(db, item.id);
    const states = [{ name: "Start", initial: true }, { name: "Form", initial: false }, { name: "Locked out", initial: false }, { name: "Island", initial: false }];
    const transitions = [
      { id: "t1", from: "Start", to: "Form" },
      { id: "t2", from: "Form", to: "Locked out" },
      { id: "t3", from: "Island", to: "Form" },
    ];
    const sample = (flow: Partial<FlowContext>, postconditions: string[]) => checkCase({ ...current, postconditions }, { ...NO_CONTEXT, flow: { states, transitions, forVersion: 2, steps: [], ...flow } });
    const out = (results: Json[], id: string) => results.find((row) => row.id === id)!;
    const walk = [{ step: 1, transitionId: "t1" }, { step: 2, transitionId: "t2" }];
    const chained = sample({ steps: walk }, ["The user is locked out"]);
    for (const id of ["F1", "F2", "F3", "F4"]) assert.equal(out(chained, id).outcome, "met", id + ": " + out(chained, id).hint);
    assert.match(out(chained, "F2").hint, /; 1 step not mapped$/);
    assert.equal(out(sample({ steps: walk }, ["The user is locked"]), "F4").outcome, "not-met", "a longer state name must appear whole");
    const orphan = out(sample({ steps: [{ step: 2, transitionId: "t3" }] }, ["x"]), "F3");
    assert.deepEqual([orphan.outcome, orphan.steps], ["not-met", [2]]);
    const old = out(sample({ forVersion: 1, steps: [{ step: 1, transitionId: "t1" }] }, ["x"]), "F1");
    assert.equal(old.outcome, "not-met");
    assert.match(old.hint, /mapping written for v1, case is v2/);
    const none = sample({ steps: [] }, ["x"]);
    assert.deepEqual(["F2", "F3", "F4"].map((id) => out(none, id).outcome), ["not-applicable", "not-applicable", "not-applicable"]);
    const unlinked = checkCase(current, NO_CONTEXT);
    for (const id of ["F1", "F2", "F3", "F4"]) assert.deepEqual([out(unlinked, id).outcome, out(unlinked, id).hint], ["not-applicable", "no flow linked"], id);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- criterion 43 and 44: coverage

function coverageFlow(db: Db, projectId: string, requirementKeys: string[] = []) {
  return createFlow(db, projectId, {
    name: "Coverage flow",
    requirementKeys,
    states: [{ name: "A", initial: true }, { name: "B" }, { name: "C" }],
    transitions: [
      { from: "A", action: "t1", to: "B", kind: "main" },
      { from: "B", action: "t2", to: "C", kind: "alternative" },
      { from: "C", action: "t3", to: "A", kind: "negative" },
      { from: "B", action: "t4", to: "A", kind: "negative" },
    ],
  }) as Json;
}

test("AC43: a negative transition mapped only by a deprecated case is not covered; the summary counts covered of total by kind and overall; older-version mappings count, steps above the count do not", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = coverageFlow(db, project.id);
    const [t1, t2, t3, t4] = ["t1", "t2", "t3", "t4"].map((action) => tid(flow, action)) as [string, string, string, string];
    const first = kase(db, project.id, "TC-1", 2);
    const second = kase(db, project.id, "TC-2", 2, { status: "draft" });
    const retired = kase(db, project.id, "TC-3", 2, { status: "deprecated" });
    link(db, first.id, flow.id, [[1, t1], [2, t2]]);
    link(db, second.id, flow.id, [[1, t1]]);
    link(db, retired.id, flow.id, [[1, t3], [2, t4]]);
    const view = getFlow(db, flow.id) as Json;
    const casesOf = (coverage: Json, id: string) => coverage.transitions.find((item: Json) => item.id === id).cases;
    assert.deepEqual(casesOf(view.coverage, t1), ["TC-1", "TC-2"], "sorted keys; a draft counts");
    assert.deepEqual(casesOf(view.coverage, t2), ["TC-1"]);
    assert.deepEqual(casesOf(view.coverage, t3), [], "only a deprecated case maps it: not covered");
    assert.deepEqual(casesOf(view.coverage, t4), []);
    assert.deepEqual(view.coverage.summary, { main: { covered: 1, total: 1 }, alternative: { covered: 1, total: 1 }, negative: { covered: 0, total: 2 }, all: { covered: 2, total: 4 } });
    assert.deepEqual(flowCoverage(db, flow.id), view.coverage);
    assert.deepEqual(view.coverage.transitions.map((item: Json) => item.id), [t1, t2, t3, t4], "transition order of the flow");

    // A mapping for an older version still counts (staleness shows in F1 on the case).
    updateCase(db, first.id, { title: "TC-1 renamed to make version two" });
    assert.equal(casesOf(flowCoverage(db, flow.id), t2).length, 1);
    // A step above the case's current step count does not cover.
    const shrinking = kase(db, project.id, "TC-4", 3);
    link(db, shrinking.id, flow.id, [[3, t4]]);
    assert.deepEqual(casesOf(flowCoverage(db, flow.id), t4), ["TC-4"]);
    updateCase(db, shrinking.id, { steps: [{ action: "Do thing 1", expected: "Result 1 shows" }, { action: "Do thing 2", expected: "Result 2 shows" }] });
    assert.deepEqual(casesOf(flowCoverage(db, flow.id), t4), [], "step 3 is gone");
    // A case set to deprecated later stops covering.
    updateCase(db, first.id, { status: "deprecated" });
    assert.deepEqual(casesOf(flowCoverage(db, flow.id), t2), []);
    assert.deepEqual(casesOf(flowCoverage(db, flow.id), t1), ["TC-2"]);
  } finally {
    await close();
  }
});

test("AC44: a requirement whose flow is fully mapped has C2 met; one unmapped transition makes it not met '1 of 4 transitions not covered'; a requirement with no flow, or an unknown key, is not applicable", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "One" });
    createRequirement(db, project.id, { key: "FR-2", title: "Two" });
    const flow = coverageFlow(db, project.id, ["FR-1"]);
    const ids = ["t1", "t2", "t3", "t4"].map((action) => tid(flow, action));
    const item = kase(db, project.id, "TC-1", 4);
    link(db, item.id, flow.id, ids.map((id, index) => [index + 1, id] as [number, string]));
    const met = requirementFlows(db, project.id, "FR-1") as Json;
    assert.deepEqual([met.key, met.c2.outcome, met.c2.hint], ["FR-1", "met", "Every flow transition is walked by a case"]);
    assert.deepEqual(met.flows, [{ flowId: flow.id, name: "Coverage flow", covered: 4, total: 4 }]);
    link(db, item.id, flow.id, ids.slice(0, 3).map((id, index) => [index + 1, id] as [number, string]));
    const notMet = requirementFlows(db, project.id, "FR-1") as Json;
    assert.deepEqual([notMet.c2.outcome, notMet.c2.hint], ["not-met", "1 of 4 transitions not covered"]);
    assert.deepEqual(notMet.flows, [{ flowId: flow.id, name: "Coverage flow", covered: 3, total: 4 }]);
    const none = requirementFlows(db, project.id, "FR-2") as Json;
    assert.deepEqual([none.c2.outcome, none.c2.hint, none.flows], ["not-applicable", "no flow linked", []]);
    assert.equal((requirementFlows(db, project.id, "FR-404") as Json).c2.outcome, "not-applicable", "an unknown key answers n/a, not an error");
    // The same block on the project review, only when the requirement is asked for.
    assert.deepEqual((projectChecks(db, project.id, { requirement: "FR-1" }) as Json).requirement, notMet);
    assert.equal((projectChecks(db, project.id) as Json).requirement ?? null, null);
  } finally {
    await close();
  }
});

test("AC44: C2 counts over every flow that names the requirement (2 of 5 not covered), the flows are listed by name, a deleted flow drops out", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "One" });
    const full = createFlow(db, project.id, { name: "B flow", requirementKeys: ["FR-1"], states: [{ name: "A", initial: true }, { name: "B" }], transitions: [{ from: "A", action: "go", to: "B", kind: "main" }, { from: "B", action: "back", to: "A", kind: "alternative" }] }) as Json;
    const wide = createFlow(db, project.id, { name: "A flow", requirementKeys: ["FR-1"], states: [{ name: "A", initial: true }, { name: "B" }], transitions: ["a", "b", "c"].map((action) => ({ from: "A", action, to: "B", kind: "main" })) }) as Json;
    const one = kase(db, project.id, "TC-1", 2);
    const two = kase(db, project.id, "TC-2", 1);
    link(db, one.id, full.id, [[1, tid(full, "go")], [2, tid(full, "back")]]);
    link(db, two.id, wide.id, [[1, tid(wide, "a")]]);
    const block = requirementFlows(db, project.id, "FR-1") as Json;
    assert.deepEqual([block.c2.outcome, block.c2.hint], ["not-met", "2 of 5 transitions not covered"]);
    assert.deepEqual(block.flows.map((row: Json) => [row.name, row.covered, row.total]), [["A flow", 1, 3], ["B flow", 2, 2]]);
    deleteFlow(db, wide.id);
    assert.equal((requirementFlows(db, project.id, "FR-1") as Json).c2.outcome, "met");
    deleteFlow(db, full.id);
    assert.equal((requirementFlows(db, project.id, "FR-1") as Json).c2.outcome, "not-applicable");
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- audit, actor, isolation

test("AC25, AC32, AC33: flow audit rows carry ids, counts and the flow name only (scalars, at most 120 characters), the project, and the actor of the call; no guard, action or anchor text", async () => {
  const { db, project, close } = await setup();
  try {
    const actor = { kind: "account" as const, id: "u-1", name: "alice" };
    const secret = "guard-text-that-must-not-be-logged";
    const flow = withActor(actor, () => createFlow(db, project.id, { name: "n".repeat(120), states: [{ name: "Start", initial: true }, { name: "End" }], transitions: [{ from: "Start", action: "do-not-log-action", to: "End", kind: "main", guard: secret, anchor: "§9" }] })) as Json;
    withActor(actor, () => updateFlow(db, flow.id, { name: "Renamed", states: [{ name: "Start", initial: true }], revision: 1 }));
    withActor(actor, () => deleteFlow(db, flow.id));
    const rows = listAudit(db, 500).filter((row) => row.action.startsWith("flow.")).reverse();
    assert.deepEqual(rows.map((row) => row.action), ["flow.create", "flow.update", "flow.delete"]);
    assert.deepEqual(rows.map((row) => row.target), [flow.id, flow.id, flow.id]);
    assert.deepEqual(rows[0]!.detail, { projectId: project.id, name: "n".repeat(120), states: 2, transitions: 1 });
    assert.deepEqual(rows[1]!.detail, { projectId: project.id, name: "Renamed", states: 1, transitions: 0 });
    assert.deepEqual(rows[2]!.detail, { projectId: project.id, name: "Renamed", mappings: 0 });
    for (const row of rows) {
      assert.deepEqual([row.actor?.kind, row.actor?.name, row.projectId], ["account", "alice", project.id]);
      for (const [key, value] of Object.entries(row.detail)) {
        assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null, key + " is a scalar");
        if (typeof value === "string") assert.ok(value.length <= 120, key);
      }
      assert.ok(!JSON.stringify(row).includes(secret) && !JSON.stringify(row).includes("do-not-log-action") && !JSON.stringify(row).includes("§9"));
    }
    // A refused save writes no audit row.
    const before = listAudit(db, 500).length;
    assert.deepEqual(refusal(() => createFlow(db, project.id, { name: "", states: [] })), ["name", "required"]);
    assert.equal(listAudit(db, 500).length, before);
  } finally {
    await close();
  }
});

test("AC25: user text is stored as given: markup in names, states, actions, guards and anchors is data, never changed or interpreted", async () => {
  const { db, project, close } = await setup();
  try {
    const markup = "<script>alert(1)</script>";
    const flow = createFlow(db, project.id, { name: markup, states: [{ name: markup, initial: true }, { name: "End" }], transitions: [{ from: markup, action: markup, to: "End", kind: "main", guard: markup, anchor: "<b>x</b>" }] }) as Json;
    const read = getFlow(db, flow.id) as Json;
    assert.deepEqual([read.name, read.states[0].name, read.transitions[0].from, read.transitions[0].action, read.transitions[0].guard, read.transitions[0].anchor], [markup, markup, markup, markup, markup, "<b>x</b>"]);
  } finally {
    await close();
  }
});

test("AC33: deleting a requirement, a case or a project removes only the rows that hang off it; a flow of another project and its mapping are untouched", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "One" });
    const flow = made(db, project.id, { requirementKeys: ["FR-1"] });
    const item = kase(db, project.id, "TC-1", 1);
    link(db, item.id, flow.id, [[1, tid(flow, "Open sign-in")]]);
    const other = createProject(db, { name: "Other" });
    const theirs = made(db, other.id);
    const theirCase = kase(db, other.id, "TC-1", 1);
    link(db, theirCase.id, theirs.id, [[1, tid(theirs, "Open sign-in")]]);
    db.prepare("DELETE FROM cases WHERE id = ?").run(item.id);
    assert.equal(count(db, "case_flow_links"), 1, "the case took its own mapping");
    assert.equal((getFlow(db, flow.id) as Json).id, flow.id);
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    assert.deepEqual([count(db, "flows"), count(db, "flow_requirements"), count(db, "case_flow_links")], [1, 0, 1]);
    assert.equal((getFlowLink(db, theirCase.id) as Json).link.flowId, theirs.id);
  } finally {
    await close();
  }
});

test("AC34: a mapping is saved for the case version the person saw: a missing or non-integer version is 400 invalid on version, a version the case has left is a case-changed conflict that writes nothing", async () => {
  const { db, project, close } = await setup();
  try {
    const flow = made(db, project.id);
    const t1 = tid(flow, "Open sign-in");
    const item = kase(db, project.id, "TC-1", 2);
    const send = (version: unknown) => () => setFlowLink(db, item.id, { flowId: flow.id, steps: steps(1, t1), version });
    function steps(step: number, transitionId: string) {
      return [{ step, transitionId }];
    }
    for (const version of [undefined, null, "1", 1.5, true, {}, Number.NaN]) assert.deepEqual(refusal(send(version)), ["version", "invalid"], "version " + String(version));
    assert.deepEqual(getFlowLink(db, item.id), { link: null }, "a refused save writes nothing");
    const saved = send(1)() as Json;
    assert.equal(saved.link.forVersion, 1);

    // The case changes while a dialog is open on version 1: the save is refused and the stored link stays as it was.
    updateCase(db, item.id, { title: "A second version of the title" });
    const audits = listAudit(db, 500).filter((row) => row.action === "case.flow-link").length;
    const conflict = (version: number) => assert.throws(send(version), (error: unknown) => error instanceof ConflictError && error.message === "case-changed", "version " + version);
    conflict(1);
    conflict(3);
    assert.deepEqual(getFlowLink(db, item.id), saved, "the old link is untouched");
    assert.equal(listAudit(db, 500).filter((row) => row.action === "case.flow-link").length, audits, "a conflict writes no audit row");
    assert.equal(getCase(db, item.id).version, 2);
    const again = send(2)() as Json;
    assert.equal(again.link.forVersion, 2, "saved again for the version now current");
    assert.throws(() => setFlowLink(db, "00000000-0000-4000-8000-0000000000aa", { flowId: flow.id, steps: [], version: 1 }), (error: unknown) => error instanceof NotFoundError);
  } finally {
    await close();
  }
});

test("AC44: a requirement whose flows have no transition is C2 not applicable 'flow has no transitions', not 'met'; one transition makes it count", async () => {
  const { db, project, close } = await setup();
  try {
    createRequirement(db, project.id, { key: "FR-1", title: "One" });
    const flow = createFlow(db, project.id, { name: "Empty flow", requirementKeys: ["FR-1"], states: [{ name: "Start", initial: true }] }) as Json;
    const empty = requirementFlows(db, project.id, "FR-1") as Json;
    assert.deepEqual([empty.c2.outcome, empty.c2.hint], ["not-applicable", "flow has no transitions"]);
    assert.equal(empty.flows.length, 1, "the flow is still listed");
    assert.deepEqual(empty.flows[0], { flowId: flow.id, name: "Empty flow", covered: 0, total: 0 });
    updateFlow(db, flow.id, { name: "Empty flow", requirementKeys: ["FR-1"], states: [{ name: "Start", initial: true }, { name: "End" }], transitions: [{ from: "Start", action: "Go", to: "End", kind: "main" }], revision: 1 });
    const one = requirementFlows(db, project.id, "FR-1") as Json;
    assert.deepEqual([one.c2.outcome, one.c2.hint], ["not-met", "1 of 1 transitions not covered"]);
  } finally {
    await close();
  }
});
