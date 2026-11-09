// TB-051d (ADR 0033): drafts left out of new cycles, add and remove items in an open cycle, assignee as a hosted hint.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  addArtifact,
  addCycleItems,
  assignCycleItems,
  closeCycle,
  ConflictError,
  createCase,
  createCycle,
  createProject,
  createRole,
  createUser,
  cycleItems,
  type Db,
  InputError,
  listAudit,
  NotFoundError,
  openDb,
  prepareDataDir,
  recordResults,
  removeCycleItem,
  setMember,
  updateCase,
  updateUser,
} from "./index.ts";

let base: string;
let db: Db;
const PASSWORD = "correct horse battery";
const code = (field: string, value: string) => (error: unknown) => error instanceof InputError && error.field === field && error.code === value;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-cycle-scope-"));
  db = openDb(await prepareDataDir(join(base, "data")));
});

after(async () => {
  db.close();
  await rm(base, { recursive: true, force: true });
});

function setup(name: string) {
  const project = createProject(db, { name });
  const make = (key: string, status = "ready") => createCase(db, project.id, { key, title: key, status });
  return { project, make };
}

test("drafts stay out of a new cycle unless asked, deprecated never", () => {
  const { project, make } = setup("Drafts");
  const ready = make("R01");
  const draft = make("D01", "draft");
  make("X01", "deprecated");
  const ids = (cycleId: string) => cycleItems(db, cycleId).map((item) => item.caseId);
  assert.deepEqual(ids(createCycle(db, project.id, { name: "Default" }).id), [ready.id]);
  assert.deepEqual(ids(createCycle(db, project.id, { name: "Off", includeDrafts: false }).id), [ready.id]);
  assert.deepEqual(ids(createCycle(db, project.id, { name: "On", includeDrafts: true }).id).sort(), [draft.id, ready.id].sort(), "ready and draft, not deprecated");
  assert.throws(() => createCycle(db, project.id, { name: "Bad", includeDrafts: "yes" }), code("includeDrafts", "invalid"));
});

test("add: current version, request order after the last item, present cases skipped, counts and audit", () => {
  const { project, make } = setup("Add");
  const [a, b, c, d] = [make("A01"), make("A02"), make("A03"), make("A04")];
  const cycle = createCycle(db, project.id, { name: "Sprint", caseIds: [a.id, b.id] });
  updateCase(db, c.id, { title: "A03 edited" });
  const result = addCycleItems(db, cycle.id, [d.id, a.id, c.id, d.id]);
  assert.deepEqual([result.added, result.skipped, result.cycle.counts.untested], [2, 1, 4]);
  const items = cycleItems(db, cycle.id);
  assert.deepEqual(items.map((item) => [item.seq, item.case.key, item.caseVersion, item.status]), [[0, "A01", 1, "untested"], [1, "A02", 1, "untested"], [2, "A04", 1, "untested"], [3, "A03", 2, "untested"]]);
  assert.deepEqual(addCycleItems(db, cycle.id, [a.id]).added, 0);
  assert.deepEqual(listAudit(db).find((entry) => entry.action === "cycle.items-add")?.detail, { projectId: project.id, added: 0, skipped: 1 });
  assert.ok(listAudit(db, 10).some((entry) => entry.action === "cycle.items-add" && entry.detail.added === 2 && entry.detail.skipped === 1));
});

test("add refuses a bad request and changes nothing", () => {
  const { project, make } = setup("AddBad");
  const other = createCase(db, createProject(db, { name: "Other" }).id, { key: "O01", title: "O" });
  const a = make("A01");
  const old = make("A02");
  const cycle = createCycle(db, project.id, { name: "Sprint", caseIds: [a.id] });
  const dead = make("A03");
  updateCase(db, dead.id, { status: "deprecated" });
  for (const bad of [undefined, "x", [], [1], ["no-such-case"], [old.id, other.id]]) assert.throws(() => addCycleItems(db, cycle.id, bad), code("caseIds", "invalid"));
  assert.throws(() => addCycleItems(db, cycle.id, [old.id, dead.id]), code("caseIds", "case-deprecated"));
  assert.throws(() => addCycleItems(db, cycle.id, Array.from({ length: 2001 }, (_, index) => String(index))), code("caseIds", "too-many"));
  assert.equal(cycleItems(db, cycle.id).length, 1);
  assert.throws(() => addCycleItems(db, "00000000-0000-4000-8000-000000000000", [a.id]), (error) => error instanceof NotFoundError);
  closeCycle(db, cycle.id);
  assert.throws(() => addCycleItems(db, cycle.id, [old.id]), code("cycle", "cycle-closed"));
});

test("add passes 2000 items: refused whole, nothing added", () => {
  const { project, make } = setup("Cap");
  const first = make("CAP-0000");
  const cycle = createCycle(db, project.id, { name: "Full", caseIds: [first.id] });
  const many = Array.from({ length: 1999 }, (_, index) => make("CAP-" + String(index + 1).padStart(4, "0")).id);
  assert.equal(addCycleItems(db, cycle.id, many).cycle.counts.untested, 2000);
  const extra = make("CAP-9999");
  assert.throws(() => addCycleItems(db, cycle.id, [extra.id]), code("caseIds", "too-many"));
  assert.deepEqual(addCycleItems(db, cycle.id, [first.id]).added, 0, "a present case is skipped, not counted again");
  assert.equal(cycleItems(db, cycle.id).length, 2000);
});

test("remove: an untested item with no history or file goes; a result, history or evidence stays (409 has-result)", () => {
  const { project, make } = setup("Remove");
  const [a, b, c, d] = [make("R01"), make("R02"), make("R03"), make("R04")];
  const cycle = createCycle(db, project.id, { name: "Sprint", caseIds: [a.id, b.id, c.id, d.id] });
  const refused = (caseId: string) => assert.throws(() => removeIt(caseId), (error) => error instanceof ConflictError && error.message === "has-result");
  recordResults(db, cycle.id, [{ caseId: a.id, status: "passed" }, { caseId: b.id, status: "failed" }]);
  recordResults(db, cycle.id, [{ caseId: b.id, status: "untested" }]);
  addArtifact(db, { projectId: project.id, source: "manual", kind: "file", cycleId: cycle.id, caseId: c.id, name: "x.txt", type: "text/plain; charset=utf-8", size: 1, path: "evidence/cycles/x/x.txt" });
  refused(a.id);
  refused(b.id);
  refused(c.id);
  assert.equal(cycleItems(db, cycle.id).length, 4);
  removeIt(d.id);
  assert.deepEqual(cycleItems(db, cycle.id).map((item) => item.case.key), ["R01", "R02", "R03"]);
  assert.deepEqual(listAudit(db, 5).find((entry) => entry.action === "cycle.items-remove")?.detail, { projectId: project.id, removed: 1, caseKey: "R04" });
  assert.throws(() => removeIt(d.id), (error) => error instanceof NotFoundError);
  closeCycle(db, cycle.id);
  assert.throws(() => removeIt(c.id), code("cycle", "cycle-closed"));

  function removeIt(caseId: string) {
    return removeCycleItem(db, cycle.id, caseId);
  }
});

test("assign: only an active internal account with manual.execute (admins too); null clears; items must be in the cycle", () => {
  const { project, make } = setup("Assign");
  const [a, b] = [make("S01"), make("S02")];
  const outside = make("S03");
  const cycle = createCycle(db, project.id, { name: "Sprint", caseIds: [a.id, b.id] });
  const user = (username: string, extra: Record<string, unknown> = {}) => createUser(db, { username, password: PASSWORD, name: username === "tess" ? "Tess T" : "", ...extra });
  const tess = user("tess");
  const viewer = user("vera");
  user("nomember");
  const lead = user("lena");
  user("boss", { admin: true });
  const client = user("client", { kind: "external", expiresAt: "2099-01-01" });
  const gone = user("gone");
  const nobody = createRole(db, { name: "Reader", permissions: ["cases.write"] });
  const testerRole = createRole(db, { name: "Tester", permissions: ["manual.execute"] });
  for (const [who, roleId] of [[tess, testerRole.id], [viewer, "viewer"], [lead, "lead"], [client, "viewer"], [gone, testerRole.id]] as const) setMember(db, project.id, { username: who.username, roleId });
  setMember(db, project.id, { username: "nomember", roleId: nobody.id });
  updateUser(db, gone.id, { disabled: true });

  for (const bad of ["vera", "nomember", "client", "gone", "nobody-at-all", "", undefined, 7]) assert.throws(() => assignCycleItems(db, cycle.id, [a.id], bad), code("assignee", "invalid-assignee"), String(bad));
  assert.throws(() => assignCycleItems(db, cycle.id, [a.id, outside.id], "tess"), code("caseIds", "not-in-cycle"));
  for (const bad of [undefined, [], [3]]) assert.throws(() => assignCycleItems(db, cycle.id, bad, "tess"), code("caseIds", "invalid"));
  assert.ok(cycleItems(db, cycle.id).every((item) => item.assignee === null), "a refused request assigns nothing");

  assert.equal(assignCycleItems(db, cycle.id, [a.id, b.id, a.id], " Tess ").assigned, 2);
  assert.deepEqual(cycleItems(db, cycle.id).map((item) => item.assignee), [{ username: "tess", name: "Tess T" }, { username: "tess", name: "Tess T" }]);
  assignCycleItems(db, cycle.id, [b.id], "lena");
  assignCycleItems(db, cycle.id, [a.id], "boss");
  assert.deepEqual(cycleItems(db, cycle.id).map((item) => item.assignee?.username), ["boss", "lena"]);
  assert.deepEqual(cycleItems(db, cycle.id)[1]!.assignee, { username: "lena", name: "lena" }, "no name: the username");
  // A save ignores the assignee (a hint, not a lock) and keeps it.
  recordResults(db, cycle.id, [{ caseId: a.id, status: "passed" }]);
  assert.equal(cycleItems(db, cycle.id)[0]!.assignee?.username, "boss");
  assert.equal(assignCycleItems(db, cycle.id, [a.id, b.id], null).assigned, 2);
  assert.ok(cycleItems(db, cycle.id).every((item) => item.assignee === null));
  assert.ok(listAudit(db, 10).some((entry) => entry.action === "cycle.assign" && entry.detail.assignee === "tess" && entry.detail.assigned === 2));
  assert.equal(listAudit(db, 1)[0]!.detail.assignee, null);
  closeCycle(db, cycle.id);
  assert.throws(() => assignCycleItems(db, cycle.id, [a.id], "tess"), code("cycle", "cycle-closed"));
});
