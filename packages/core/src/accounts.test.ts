import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  bootstrapAdmin,
  changePassword,
  createProject,
  createRole,
  createUser,
  deleteRole,
  InputError,
  LEAD,
  listMembers,
  openDb,
  PERMISSIONS,
  prepareDataDir,
  projectAccess,
  removeMember,
  resetPassword,
  sessionUser,
  setMember,
  signIn,
  signOut,
  updateRole,
  updateUser,
  VIEWER,
} from "./index.ts";

const code = (expected: string) => (error: unknown) => error instanceof InputError && error.code === expected;
const PASSWORD = "correct horse battery";
const inAWeek = () => new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-accounts-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db };
}

test("sign-in: temporary password, change, sessions, lockout and unknown accounts", async () => {
  const { base, db } = await setup();
  try {
    const admin = bootstrapAdmin(db, "Admin", PASSWORD)!;
    assert.deepEqual([admin.username, admin.admin, admin.mustChangePassword], ["admin", true, true]);
    assert.equal(bootstrapAdmin(db, "second", PASSWORD), null, "only the first start creates an admin");

    const { token, user } = signIn(db, " ADMIN ", PASSWORD);
    assert.equal(sessionUser(db, token)?.id, user.id);
    assert.throws(() => changePassword(db, user.id, "wrong", "a new long password", token), code("wrong-password"));
    assert.throws(() => changePassword(db, user.id, PASSWORD, "short", token), code("too-short"));
    const other = signIn(db, "admin", PASSWORD).token;
    changePassword(db, user.id, PASSWORD, "a new long password", token);
    assert.equal(sessionUser(db, token)?.mustChangePassword, false);
    assert.equal(sessionUser(db, other), null, "a password change ends the other sessions");
    signOut(db, token);
    assert.equal(sessionUser(db, token), null);

    assert.throws(() => signIn(db, "nobody", PASSWORD), code("invalid-credentials"));
    for (let i = 0; i < 5; i++) assert.throws(() => signIn(db, "admin", "wrong password!!"), code("invalid-credentials"));
    assert.throws(() => signIn(db, "admin", "a new long password"), code("invalid-credentials"), "five failures lock the account; the answer is that of any failure (TB-069)");
    resetPassword(db, user.id, "temporary password 2");
    assert.equal(signIn(db, "admin", "temporary password 2").user.mustChangePassword, true, "a reset unlocks and asks for a change");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("internal and external accounts: admins, end dates and the last admin", async () => {
  const { base, db } = await setup();
  try {
    const admin = createUser(db, { username: "boss", password: PASSWORD, admin: true });
    assert.throws(() => createUser(db, { username: "client.qa", password: PASSWORD, kind: "external" }), code("invalid"), "external needs an end date");
    assert.throws(() => createUser(db, { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: "2020-01-01" }), code("in-the-past"));
    assert.throws(
      () => createUser(db, { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: inAWeek(), admin: true }),
      code("external-not-admin"),
    );
    const client = createUser(db, { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: inAWeek() });
    assert.match(client.expiresAt!, /T23:59:59\.999Z$/);
    assert.throws(() => createUser(db, { username: "Client.QA", password: PASSWORD }), code("taken"));
    assert.throws(() => createUser(db, { username: "x", password: PASSWORD }), code("invalid-username"));

    const { token } = signIn(db, "client.qa", PASSWORD);
    db.prepare("UPDATE users SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), client.id);
    assert.equal(sessionUser(db, token), null, "an account past its end date loses its sessions");
    assert.throws(() => signIn(db, "client.qa", PASSWORD), code("invalid-credentials"));
    assert.equal(updateUser(db, client.id, { expiresAt: inAWeek() }).kind, "external");
    assert.throws(() => updateUser(db, client.id, { admin: true }), code("external-not-admin"));

    assert.throws(() => updateUser(db, admin.id, { admin: false }), code("last-admin"));
    assert.throws(() => updateUser(db, admin.id, { disabled: true }), code("last-admin"));
    const second = createUser(db, { username: "deputy", password: PASSWORD, admin: true });
    const session = signIn(db, "deputy", PASSWORD).token;
    updateUser(db, second.id, { disabled: true });
    assert.equal(sessionUser(db, session), null, "disabling ends the sessions");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("roles and members: custom roles, locked built-ins, one lead per project, externals only view", async () => {
  const { base, db } = await setup();
  try {
    const admin = createUser(db, { username: "boss", password: PASSWORD, admin: true });
    const lead = createUser(db, { username: "lead.one", password: PASSWORD });
    const tester = createUser(db, { username: "tester", password: PASSWORD });
    const client = createUser(db, { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: inAWeek() });
    const project = createProject(db, { name: "Shop" });

    assert.throws(() => updateRole(db, LEAD, { permissions: [] }), code("locked-role"));
    assert.throws(() => deleteRole(db, VIEWER), code("locked-role"));
    assert.throws(() => createRole(db, { name: "Bad", permissions: ["nope"] }), code("invalid"));
    assert.throws(() => createRole(db, { name: "viewer", permissions: [] }), code("taken"));
    const qa = createRole(db, { name: "QA tester", permissions: ["manual.execute", "cases.write"] });
    assert.deepEqual(qa.permissions, ["cases.write", "manual.execute"]);

    setMember(db, project.id, { username: "lead.one", roleId: LEAD });
    setMember(db, project.id, { username: "tester", roleId: qa.id });
    assert.throws(() => setMember(db, project.id, { username: "client.qa", roleId: qa.id }), code("external-viewer-only"));
    setMember(db, project.id, { username: "client.qa", roleId: VIEWER });
    assert.throws(() => setMember(db, project.id, { username: "ghost", roleId: VIEWER }), code("unknown-user"));
    assert.deepEqual(
      listMembers(db, project.id).map((m) => [m.username, m.roleName]),
      [["lead.one", "Lead"], ["tester", "QA tester"], ["client.qa", "Viewer"]],
    );

    assert.throws(() => setMember(db, project.id, { username: "lead.one", roleId: VIEWER }), code("last-lead"));
    assert.throws(() => removeMember(db, project.id, lead.id), code("last-lead"));
    assert.throws(() => deleteRole(db, qa.id), code("role-in-use"));
    assert.throws(() => updateUser(db, tester.id, { kind: "external", expiresAt: inAWeek() }), code("external-viewer-only"));

    assert.deepEqual([...projectAccess(db, lead).get(project.id)!], [...PERMISSIONS]);
    assert.deepEqual([...projectAccess(db, tester).get(project.id)!], ["cases.write", "manual.execute"]);
    assert.deepEqual([...projectAccess(db, client).get(project.id)!], []);
    assert.equal(projectAccess(db, admin).get(project.id)?.size, PERMISSIONS.length, "admins reach every project");
    updateRole(db, qa.id, { permissions: ["runs.start"] });
    assert.deepEqual([...projectAccess(db, tester).get(project.id)!], ["runs.start"], "a role change reaches its members at once");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
