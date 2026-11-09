import {
  changePassword,
  createRole,
  createUser,
  deleteRole,
  listMembers,
  listRoles,
  listUsers,
  PERMISSIONS,
  projectAccess,
  removeMember,
  resetPassword,
  setMember,
  updateRole,
  updateUser,
} from "@test-bench/core";
import type { ApiContext, Handler, Route } from "./api.ts";
import { HttpError, readJson } from "./http.ts";

const ID = "([0-9a-f-]{36})";

/** Accounts exist only on a hosted instance; a local one answers these routes as unknown. */
const hosted =
  (handler: Handler): Handler =>
  (c, params, request) => {
    if (!c.user) throw new HttpError(404, "not-found");
    return handler(c, params, request);
  };

/** Who is signed in and what they may do: every project they belong to with its permissions. */
function me(c: ApiContext) {
  // manualBrowser: the desktop shell's view exists (TB-053); never on hosted instances or `pnpm start`.
  if (!c.user) return { mode: "local", user: null, projects: null, permissions: PERMISSIONS, manualBrowser: Boolean(c.browser) };
  const projects = Object.fromEntries([...projectAccess(c.db, c.user)].map(([id, granted]) => [id, [...granted]]));
  return { mode: "hosted", user: c.user, projects, permissions: PERMISSIONS, manualBrowser: false };
}

export const accountRoutes: Route[] = [
  ["GET", /^\/api\/v1\/me$/, (c) => me(c)],
  [
    "PUT",
    /^\/api\/v1\/me\/password$/,
    hosted(async (c, _, r) => {
      const body = await readJson(r);
      changePassword(c.db, c.user!.id, body.current, body.password, c.session!);
    }),
    204,
  ],

  // Admins: accounts and roles
  ["GET", /^\/api\/v1\/users$/, hosted((c) => listUsers(c.db))],
  ["POST", /^\/api\/v1\/users$/, hosted(async (c, _, r) => createUser(c.db, await readJson(r))), 201],
  ["PATCH", new RegExp(`^/api/v1/users/${ID}$`), hosted(async (c, [id], r) => updateUser(c.db, id!, await readJson(r)))],
  ["PUT", new RegExp(`^/api/v1/users/${ID}/password$`), hosted(async (c, [id], r) => resetPassword(c.db, id!, (await readJson(r)).password)), 204],
  ["GET", /^\/api\/v1\/roles$/, hosted((c) => ({ permissions: PERMISSIONS, roles: listRoles(c.db) }))],
  ["POST", /^\/api\/v1\/roles$/, hosted(async (c, _, r) => createRole(c.db, await readJson(r))), 201],
  ["PATCH", /^\/api\/v1\/roles\/([0-9a-z-]{1,36})$/, hosted(async (c, [id], r) => updateRole(c.db, id!, await readJson(r)))],
  ["DELETE", /^\/api\/v1\/roles\/([0-9a-z-]{1,36})$/, hosted((c, [id]) => deleteRole(c.db, id!)), 204],

  // Leads: project members
  ["GET", new RegExp(`^/api/v1/projects/${ID}/members$`), hosted((c, [id]) => listMembers(c.db, id!))],
  ["PUT", new RegExp(`^/api/v1/projects/${ID}/members$`), hosted(async (c, [id], r) => setMember(c.db, id!, await readJson(r)))],
  ["DELETE", new RegExp(`^/api/v1/projects/${ID}/members/${ID}$`), hosted((c, [id, userId]) => removeMember(c.db, id!, userId!)), 204],
];
