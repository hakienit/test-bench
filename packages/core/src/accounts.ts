import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { audit } from "./audit.ts";
import { transaction, type Db } from "./db.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { InputError, text } from "./validate.ts";

// Accounts exist only on a hosted instance (docs/architecture.md, "Accounts, roles and permissions").
// A local instance has one user, signed in by its per-start link, and never reads these tables.

/** What a project role can grant. Viewing the project is implied by any membership. */
export const PERMISSIONS = [
  "cases.write", // cases, requirements, case import
  "manual.execute", // plans, cycles, manual results
  "runs.start", // start, cancel and rerun runs
  "defects.write", // link and open defects
  "quarantine.manage",
  "suites.manage",
  "ai.use", // AI jobs and their proposals
  "ai.deliver", // verify, commit, push and merge requests of AI code jobs
  "settings.manage", // project details, environments, repositories, tracker
  "secrets.manage",
  "integrations.manage", // CI upload tokens
  "members.manage",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** Built-in roles. Lead holds every permission and Viewer none; both are locked so the rules that rely on them hold. */
export const LEAD = "lead";
export const VIEWER = "viewer";
const LOCKED = new Set([LEAD, VIEWER]);

export type UserKind = "internal" | "external";

export interface User {
  id: string;
  username: string;
  name: string;
  kind: UserKind;
  admin: boolean;
  disabled: boolean;
  /** External accounts end on this date (UTC, inclusive); internal accounts have none. */
  expiresAt: string | null;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface Role {
  id: string;
  name: string;
  permissions: Permission[];
  locked: boolean;
}

export interface Member {
  userId: string;
  username: string;
  name: string;
  kind: UserKind;
  roleId: string;
  roleName: string;
}

/** Absolute session lifetime; signing in again is the only way to extend it. */
export const SESSION_HOURS = 12;
const LOCK_AFTER = 5;
const LOCK_MINUTES = 15;
const USERNAME = /^[a-z0-9][a-z0-9._-]{2,39}$/;

// scrypt with N = 2^15 costs about 32 MiB and tens of milliseconds per guess.
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}

function verifyPassword(password: string, stored: string): boolean {
  const [scheme, n, r, p, salt, key] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64");
  const actual = scryptSync(password, Buffer.from(salt, "base64"), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return timingSafeEqual(actual, expected);
}

// Unknown usernames cost a hash too, so timing does not tell which accounts exist.
let dummy: string | undefined;

function password(value: unknown, field = "password"): string {
  if (typeof value !== "string" || value.length < 12) throw new InputError(field, "too-short");
  if (value.length > 200) throw new InputError(field, "too-long");
  return value;
}

function username(value: unknown): string {
  const name = text(value, "username", 40).toLowerCase();
  if (!USERNAME.test(name)) throw new InputError("username", "invalid-username");
  return name;
}

function kind(value: unknown): UserKind {
  if (value !== "internal" && value !== "external") throw new InputError("kind", "invalid");
  return value;
}

/** A `YYYY-MM-DD` date, stored as the end of that day in UTC. */
function expiry(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) throw new InputError("expiresAt", "invalid");
  const end = new Date(value + "T23:59:59.999Z");
  if (end.getTime() < Date.now()) throw new InputError("expiresAt", "in-the-past");
  return end.toISOString();
}

type Row = Record<string, unknown>;

const user = (row: Row): User => ({
  id: row.id as string,
  username: row.username as string,
  name: row.name as string,
  kind: row.kind as UserKind,
  admin: row.admin === 1,
  disabled: row.disabled === 1,
  expiresAt: (row.expires_at as string | null) ?? null,
  mustChangePassword: row.must_change_password === 1,
  createdAt: row.created_at as string,
  lastLoginAt: (row.last_login_at as string | null) ?? null,
});

// Lead's permissions come from the code, so a permission added later reaches every lead.
const granted = (id: string, stored: string): Permission[] => (id === LEAD ? [...PERMISSIONS] : JSON.parse(stored));

const role = (row: Row): Role => ({
  id: row.id as string,
  name: row.name as string,
  permissions: granted(row.id as string, row.permissions as string),
  locked: LOCKED.has(row.id as string),
});

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const now = () => new Date().toISOString();

// Users

export function countUsers(db: Db): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
}

export function listUsers(db: Db): User[] {
  return (db.prepare("SELECT * FROM users ORDER BY username").all() as Row[]).map(user);
}

export function getUser(db: Db, id: string): User {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("user");
  return user(row);
}

function userByName(db: Db, name: string): Row | undefined {
  return db.prepare("SELECT * FROM users WHERE username = ?").get(name) as Row | undefined;
}

/**
 * An admin creates the account with a temporary password; the user must change it on first sign-in.
 * External accounts (clients, partners) need an end date and can never be admins.
 */
export function createUser(db: Db, input: Record<string, unknown>): User {
  const name = username(input.username);
  const type = kind(input.kind ?? "internal");
  const admin = input.admin === true;
  if (type === "external" && admin) throw new InputError("admin", "external-not-admin");
  const expiresAt = type === "external" ? expiry(input.expiresAt) : null;
  const id = randomUUID();
  try {
    db.prepare(
      "INSERT INTO users (id, username, name, kind, password_hash, admin, expires_at, must_change_password, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)",
    ).run(id, name, text(input.name ?? "", "name", 100, false), type, hashPassword(password(input.password)), admin ? 1 : 0, expiresAt, now());
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("username", "taken");
    throw error;
  }
  audit(db, "user.create", id, { username: name, kind: type, admin: admin ? "yes" : "no" });
  return getUser(db, id);
}

const activeAdmins = (db: Db) => (db.prepare("SELECT COUNT(*) AS n FROM users WHERE admin = 1 AND disabled = 0").get() as { n: number }).n;

/**
 * Name, the Admin role, disabling, the account kind and the end date. The last active admin keeps the
 * role; an account becomes external only when it is no admin and holds no role but Viewer.
 */
export function updateUser(db: Db, id: string, input: Record<string, unknown>): User {
  return transaction(db, () => {
    const current = getUser(db, id);
    const type = input.kind === undefined ? current.kind : kind(input.kind);
    const admin = typeof input.admin === "boolean" ? input.admin : current.admin;
    const disabled = typeof input.disabled === "boolean" ? input.disabled : current.disabled;
    if (current.admin && !current.disabled && (!admin || disabled) && activeAdmins(db) <= 1) throw new InputError("admin", "last-admin");
    if (type === "external" && admin) throw new InputError("admin", "external-not-admin");
    if (type === "external" && current.kind === "internal") {
      const roles = db.prepare("SELECT 1 FROM project_members WHERE user_id = ? AND role_id <> ?").get(id, VIEWER);
      if (roles) throw new InputError("kind", "external-viewer-only");
    }
    const expiresAt = type === "internal" ? null : input.expiresAt !== undefined || !current.expiresAt ? expiry(input.expiresAt) : current.expiresAt;
    const name = input.name === undefined ? current.name : text(input.name, "name", 100, false);
    db.prepare("UPDATE users SET name = ?, kind = ?, admin = ?, disabled = ?, expires_at = ? WHERE id = ?").run(name, type, admin ? 1 : 0, disabled ? 1 : 0, expiresAt, id);
    if (disabled) db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    audit(db, "user.update", id, { kind: type, admin: admin ? "yes" : "no", disabled: disabled ? "yes" : "no", expiresAt });
    return getUser(db, id);
  });
}

/** An admin's reset: a temporary password, every session ended, a change required on next sign-in. */
export function resetPassword(db: Db, id: string, value: unknown) {
  getUser(db, id);
  db.prepare("UPDATE users SET password_hash = ?, must_change_password = 1, failed_logins = 0, locked_until = NULL WHERE id = ?").run(hashPassword(password(value)), id);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
  audit(db, "user.password-reset", id);
}

/** The user's own change: needs the current password; other sessions end, this one stays. */
export function changePassword(db: Db, id: string, current: unknown, next: unknown, keepToken: string) {
  const row = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(id) as { password_hash: string } | undefined;
  if (!row) throw new NotFoundError("user");
  if (typeof current !== "string" || !verifyPassword(current, row.password_hash)) throw new InputError("current", "wrong-password");
  const value = password(next);
  if (value === current) throw new InputError("password", "unchanged");
  db.prepare("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?").run(hashPassword(value), id);
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?").run(id, tokenHash(keepToken));
  audit(db, "user.password-change", id);
}

const usable = (row: Row, at: Date) => row.disabled !== 1 && (!row.expires_at || new Date(row.expires_at as string) > at);

/**
 * Checks a username and password and opens a session. Every failure looks the same to the caller and costs
 * one password hash, a locked account's too (TB-069); five failures in a row lock it for 15 minutes, and
 * tries while it is locked neither count nor extend the lock.
 */
export function signIn(db: Db, name: unknown, secret: unknown): { token: string; user: User } {
  const row = typeof name === "string" ? userByName(db, name.trim().toLowerCase()) : undefined;
  const given = typeof secret === "string" ? secret : "";
  const at = new Date();
  if (!row) {
    verifyPassword(given, (dummy ??= hashPassword(randomBytes(16).toString("hex"))));
    throw new InputError("credentials", "invalid-credentials");
  }
  const valid = verifyPassword(given, row.password_hash as string);
  if (row.locked_until && new Date(row.locked_until as string) > at) throw new InputError("credentials", "invalid-credentials");
  if (!valid || !usable(row, at)) {
    const failed = (row.failed_logins as number) + 1;
    const lock = failed >= LOCK_AFTER ? new Date(at.getTime() + LOCK_MINUTES * 60_000).toISOString() : null;
    db.prepare("UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?").run(lock ? 0 : failed, lock, row.id as string);
    if (lock) audit(db, "user.locked", row.id as string);
    throw new InputError("credentials", "invalid-credentials");
  }
  const token = randomBytes(32).toString("base64url");
  db.prepare("UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ? WHERE id = ?").run(at.toISOString(), row.id as string);
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(at.toISOString());
  db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
    tokenHash(token),
    row.id as string,
    at.toISOString(),
    new Date(at.getTime() + SESSION_HOURS * 3_600_000).toISOString(),
  );
  audit(db, "user.sign-in", row.id as string);
  return { token, user: getUser(db, row.id as string) };
}

/** The signed-in user of a session token, or null when it is unknown, expired, disabled or past its end date. */
export function sessionUser(db: Db, token: string): User | null {
  const at = new Date();
  const row = db
    .prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?")
    .get(tokenHash(token), at.toISOString()) as Row | undefined;
  return row && usable(row, at) ? user(row) : null;
}

export function signOut(db: Db, token: string) {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash(token));
}

/** First start of a hosted instance: the configured admin, with a password that must be changed. */
export function bootstrapAdmin(db: Db, name: string, secret: string): User | null {
  if (countUsers(db) > 0) return null;
  return createUser(db, { username: name, password: secret, admin: true, name: "Administrator" });
}

// Roles

export function listRoles(db: Db): Role[] {
  return (db.prepare("SELECT * FROM roles ORDER BY CASE id WHEN 'lead' THEN 0 WHEN 'viewer' THEN 2 ELSE 1 END, name").all() as Row[]).map(role);
}

export function getRole(db: Db, id: string): Role {
  const row = db.prepare("SELECT * FROM roles WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("role");
  return role(row);
}

function permissions(value: unknown): Permission[] {
  if (!Array.isArray(value) || value.some((item) => !PERMISSIONS.includes(item as Permission))) throw new InputError("permissions", "invalid");
  return PERMISSIONS.filter((item) => value.includes(item));
}

function roleName(db: Db, value: unknown, except?: string): string {
  const name = text(value, "name", 60);
  const taken = db.prepare("SELECT id FROM roles WHERE lower(name) = lower(?)").get(name) as { id: string } | undefined;
  if (taken && taken.id !== except) throw new InputError("name", "taken");
  return name;
}

export function createRole(db: Db, input: Record<string, unknown>): Role {
  const id = randomUUID();
  db.prepare("INSERT INTO roles (id, name, permissions, created_at) VALUES (?, ?, ?, ?)").run(id, roleName(db, input.name), JSON.stringify(permissions(input.permissions)), now());
  audit(db, "role.create", id);
  return getRole(db, id);
}

export function updateRole(db: Db, id: string, input: Record<string, unknown>): Role {
  const current = getRole(db, id);
  if (current.locked) throw new InputError("role", "locked-role");
  const name = input.name === undefined ? current.name : roleName(db, input.name, id);
  const list = input.permissions === undefined ? current.permissions : permissions(input.permissions);
  db.prepare("UPDATE roles SET name = ?, permissions = ? WHERE id = ?").run(name, JSON.stringify(list), id);
  audit(db, "role.update", id, { permissions: list.join(",") });
  return getRole(db, id);
}

export function deleteRole(db: Db, id: string) {
  if (getRole(db, id).locked) throw new InputError("role", "locked-role");
  if (db.prepare("SELECT 1 FROM project_members WHERE role_id = ?").get(id)) throw new InputError("role", "role-in-use");
  db.prepare("DELETE FROM roles WHERE id = ?").run(id);
  audit(db, "role.delete", id);
}

// Project members

export function listMembers(db: Db, projectId: string): Member[] {
  getProject(db, projectId);
  return (
    db
      .prepare(
        `SELECT u.id, u.username, u.name, u.kind, r.id AS role_id, r.name AS role_name FROM project_members m
           JOIN users u ON u.id = m.user_id JOIN roles r ON r.id = m.role_id
          WHERE m.project_id = ? ORDER BY CASE r.id WHEN 'lead' THEN 0 WHEN 'viewer' THEN 2 ELSE 1 END, u.username`,
      )
      .all(projectId) as Row[]
  ).map((row) => ({
    userId: row.id as string,
    username: row.username as string,
    name: row.name as string,
    kind: row.kind as UserKind,
    roleId: row.role_id as string,
    roleName: row.role_name as string,
  }));
}

const leads = (db: Db, projectId: string) =>
  (db.prepare("SELECT COUNT(*) AS n FROM project_members WHERE project_id = ? AND role_id = ?").get(projectId, LEAD) as { n: number }).n;

export function memberRole(db: Db, projectId: string, userId: string): string | null {
  return (db.prepare("SELECT role_id FROM project_members WHERE project_id = ? AND user_id = ?").get(projectId, userId) as { role_id: string } | undefined)?.role_id ?? null;
}

/** Adds an account to the project or changes its role. A project always keeps one lead; external accounts only view. */
export function setMember(db: Db, projectId: string, input: Record<string, unknown>): Member[] {
  return transaction(db, () => {
    getProject(db, projectId);
    const row = userByName(db, typeof input.username === "string" ? input.username.trim().toLowerCase() : "");
    if (!row) throw new InputError("username", "unknown-user");
    const roleId = getRole(db, typeof input.roleId === "string" ? input.roleId : "").id;
    if (row.kind === "external" && roleId !== VIEWER) throw new InputError("roleId", "external-viewer-only");
    if (memberRole(db, projectId, row.id as string) === LEAD && roleId !== LEAD && leads(db, projectId) <= 1) throw new InputError("roleId", "last-lead");
    db.prepare(
      "INSERT INTO project_members (project_id, user_id, role_id, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (project_id, user_id) DO UPDATE SET role_id = excluded.role_id",
    ).run(projectId, row.id as string, roleId, now());
    audit(db, "project.member-set", projectId, { username: row.username as string, role: roleId });
    return listMembers(db, projectId);
  });
}

export function removeMember(db: Db, projectId: string, userId: string) {
  transaction(db, () => {
    const current = memberRole(db, projectId, userId);
    if (!current) throw new NotFoundError("member");
    if (current === LEAD && leads(db, projectId) <= 1) throw new InputError("roleId", "last-lead");
    db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = ?").run(projectId, userId);
    audit(db, "project.member-remove", projectId, { userId });
  });
}

/** What the user may do in each project: project ID to its role's permissions (admins: every project, every permission). */
export function projectAccess(db: Db, viewer: User): Map<string, Set<Permission>> {
  if (viewer.admin) return new Map((db.prepare("SELECT id FROM projects").all() as Array<{ id: string }>).map((row) => [row.id, new Set(PERMISSIONS)]));
  const rows = db
    .prepare("SELECT m.project_id, r.id, r.permissions FROM project_members m JOIN roles r ON r.id = m.role_id WHERE m.user_id = ?")
    .all(viewer.id) as Array<{ project_id: string; id: string; permissions: string }>;
  return new Map(rows.map((row) => [row.project_id, new Set(granted(row.id, row.permissions))]));
}

/** The account a cycle item may be assigned to: active, internal and holding manual.execute on the project (admins do); else null. */
export function assignableUser(db: Db, projectId: string, username: unknown): User | null {
  const row = typeof username === "string" ? userByName(db, username.trim().toLowerCase()) : undefined;
  if (!row || row.kind !== "internal" || !usable(row, new Date())) return null;
  const found = user(row);
  return found.admin || projectAccess(db, found).get(projectId)?.has("manual.execute") ? found : null;
}
